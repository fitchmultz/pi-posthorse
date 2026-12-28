import type { Message } from "@earendil-works/pi-ai";
import type {
	CompactionHooks,
	EntryRecord,
	HookApi,
	HookRegistration,
} from "@earendil-works/pi-durable";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_AUTOMATIC_HANDOFF_CHARS,
	MAX_RECOVERY_RECORD_CHARS,
	formatCount,
	isRecord,
	stripDurableSummaryEnvelope,
} from "../core-contracts.ts";
import type { NegotiatedPosthorseComposition, PosthorseHostKind } from "../peer-contract.ts";
import { isProviderSummaryRequest, type ProviderSummaryRequest } from "./host.ts";
import type {
	NoteIndexEntry,
	NotesIndexState,
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurablePrimitives,
	RoamInputHelpers,
} from "./types.ts";

const POST_CUT_SCAN_PAGE_SIZE = 200;

export interface DurableRecoveryBuildInput {
	readonly messages: readonly Message[];
	readonly entries: readonly EntryRecord[];
	readonly postCutEntries?: readonly EntryRecord[];
	readonly notesIndex: Readonly<NotesIndexState> | undefined;
	readonly notesToolName?: string;
	readonly historyPointer: string;
	readonly historyAvailable?: boolean;
	readonly hostKind?: PosthorseHostKind;
	readonly roamInputHelpers?: RoamInputHelpers | undefined;
	readonly maxChars?: number;
}

function messageText(
	content: string | readonly { readonly type: string; readonly text?: string }[],
): string {
	if (typeof content === "string") {
		return content;
	}
	return content
		.flatMap((part) =>
			part.type === "text" && typeof part.text === "string" ? [part.text] : [],
		)
		.join("\n");
}

function isSyntheticWrapperText(text: string): boolean {
	const trimmed = text.trimStart();
	return trimmed.startsWith(AUTO_HANDOFF_PREFIX) || stripDurableSummaryEnvelope(trimmed).wrapped;
}

function syntheticMessageKey(timestamp: number, text: string): string {
	return `${String(timestamp)}\0${text}`;
}

type MatchedEntry = {
	readonly entry: EntryRecord;
	readonly replaced: boolean;
};

function collectEditsByTarget(
	entries: readonly EntryRecord[],
	postCutEntries: readonly EntryRecord[],
): Map<number, NonNullable<EntryRecord["edits"]>[number]> {
	const editsByTarget = new Map<number, NonNullable<EntryRecord["edits"]>[number]>();
	for (const group of [entries, postCutEntries]) {
		for (const entry of group) {
			for (const edit of entry.edits ?? []) {
				editsByTarget.set(edit.target, edit);
			}
		}
	}
	return editsByTarget;
}

function enqueueEntryUserMessages(
	queues: Map<string, MatchedEntry[]>,
	entry: EntryRecord,
	edit: NonNullable<EntryRecord["edits"]>[number] | undefined,
): void {
	if (edit?.action === "omit") {
		return;
	}
	const replaced = edit?.action === "replace";
	const contributed = replaced ? edit.messages : (entry.model ?? []);
	for (const message of contributed) {
		if (message.role !== "user") {
			continue;
		}
		const normalized = messageText(message.content).trim();
		if (normalized.length === 0) {
			continue;
		}
		const key = syntheticMessageKey(message.timestamp, normalized);
		const list = queues.get(key);
		if (list === undefined) {
			queues.set(key, [{ entry, replaced }]);
		} else {
			list.push({ entry, replaced });
		}
	}
}

function collectEntryUserQueues(
	entries: readonly EntryRecord[],
	postCutEntries: readonly EntryRecord[],
): Map<string, MatchedEntry[]> {
	const editsByTarget = collectEditsByTarget(entries, postCutEntries);
	const queues = new Map<string, MatchedEntry[]>();
	for (const entry of entries) {
		enqueueEntryUserMessages(queues, entry, editsByTarget.get(entry.id));
	}
	return queues;
}

function resolveOwnerInputText(
	message: Message,
	rawText: string,
	matched: MatchedEntry | undefined,
	roam: RoamInputHelpers | undefined,
	roamMode: boolean,
): string | undefined {
	if (matched === undefined) {
		return roamMode ? undefined : rawText;
	}
	const { entry, replaced } = matched;
	if (roam === undefined) {
		return !roamMode && entry.kind === "pi.user" ? rawText : undefined;
	}
	const author = roam.drawnInput(entry)?.author ?? roam.inputAuthor(entry);
	if (author?.kind !== "person" || message.role !== "user") {
		return undefined;
	}
	// Context edits replace the original envelope, but not its author's identity.
	return replaced || typeof message.content === "string"
		? rawText
		: messageText(roam.saidParts(message.content, entry)).trim();
}

function clipInputPreview(text: string): string {
	const normalized = text.replaceAll("\n", " ");
	const marker = " … middle omitted … ";
	if (normalized.length <= MAX_RECOVERY_RECORD_CHARS) {
		return normalized;
	}
	const budget = Math.max(0, MAX_RECOVERY_RECORD_CHARS - marker.length);
	const headLen = Math.ceil(budget / 2);
	const tailLen = budget - headLen;
	return `${normalized.slice(0, headLen)}${marker}${normalized.slice(normalized.length - tailLen)}`;
}

function extractOwnerInputs(
	messages: readonly Message[],
	entries: readonly EntryRecord[],
	postCutEntries: readonly EntryRecord[],
	hostKind: PosthorseHostKind | undefined,
	roam: RoamInputHelpers | undefined,
): readonly string[] {
	const roamMode = roam !== undefined || hostKind === "roam";
	const entryQueues = collectEntryUserQueues(entries, postCutEntries);
	const inputs: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") {
			continue;
		}
		const rawText = messageText(message.content).trim();
		if (rawText.length === 0) {
			continue;
		}
		if (entries.length === 0 && isSyntheticWrapperText(rawText)) {
			continue;
		}
		const key = syntheticMessageKey(message.timestamp, rawText);
		const queue = entryQueues.get(key);
		const matched = queue?.shift();
		if (queue !== undefined && queue.length === 0) {
			entryQueues.delete(key);
		}
		const ownerText = resolveOwnerInputText(message, rawText, matched, roam, roamMode);
		if (ownerText === undefined || ownerText.length === 0) {
			continue;
		}
		inputs.push(clipInputPreview(ownerText));
	}
	return inputs;
}

function isNoteIndexEntry(value: unknown): value is NoteIndexEntry {
	return (
		isRecord(value) &&
		typeof value.path === "string" &&
		typeof value.updatedAt === "number" &&
		Number.isFinite(value.updatedAt) &&
		typeof value.bytes === "number" &&
		Number.isFinite(value.bytes) &&
		typeof value.version === "number" &&
		Number.isFinite(value.version)
	);
}

function sanitizeNotesIndex(value: unknown): Readonly<NotesIndexState> | undefined {
	if (!isRecord(value) || !Array.isArray(value.entries)) {
		return undefined;
	}
	return { entries: value.entries.filter(isNoteIndexEntry) };
}

function formatNoteLines(notesIndex: Readonly<NotesIndexState> | undefined): readonly string[] {
	const sanitized = sanitizeNotesIndex(notesIndex);
	if (sanitized === undefined || sanitized.entries.length === 0) {
		return [];
	}
	const sorted = sanitized.entries.toSorted((left, right) => {
		if (right.updatedAt !== left.updatedAt) {
			return right.updatedAt - left.updatedAt;
		}
		return left.path.localeCompare(right.path);
	});
	const lines: string[] = [];
	let usedChars = 0;
	for (let index = 0; index < sorted.length; index++) {
		const entry = sorted[index];
		if (entry === undefined) {
			continue;
		}
		const line = `- ${entry.path} (v${entry.version}, ${formatCount(entry.bytes)} bytes)`;
		const remainingCount = sorted.length - index;
		const moreLine = `- (+${formatCount(remainingCount)} more note(s))`;
		const separator = lines.length > 0 ? 1 : 0;
		const reserveMore = index + 1 < sorted.length ? 1 + moreLine.length : 0;
		if (usedChars + separator + line.length + reserveMore > MAX_RECOVERY_RECORD_CHARS) {
			break;
		}
		lines.push(line);
		usedChars += separator + line.length;
	}
	if (lines.length < sorted.length) {
		lines.push(`- (+${formatCount(sorted.length - lines.length)} more note(s))`);
	}
	return lines;
}

function omissionLineFor(count: number, historyAvailable: boolean): string {
	return historyAvailable
		? `(${formatCount(count)} earlier input(s) omitted; inspect history)`
		: `(${formatCount(count)} earlier input(s) omitted)`;
}

function fitInputsWithinBudget(
	header: string,
	inputs: readonly string[],
	maxChars: number,
	historyAvailable: boolean,
): string {
	if (inputs.length === 0) {
		return header.length <= maxChars ? header : header.slice(0, maxChars);
	}
	const kept: string[] = [];
	let omitted = 0;
	for (let index = inputs.length - 1; index >= 0; index--) {
		const item = inputs[index];
		if (item === undefined) {
			continue;
		}
		const line = `${index + 1}. ${item}`;
		const candidate = [line, ...kept];
		const omissionLine = index > 0 ? [omissionLineFor(index, historyAvailable)] : [];
		const assembled = `${header}\n\nRecent owner inputs (oldest first):\n${[...omissionLine, ...candidate].join("\n")}`;
		if (assembled.length > maxChars) {
			omitted = index + 1;
			break;
		}
		kept.unshift(line);
	}
	if (kept.length === 0) {
		const fallback = `${header}\n\n${omissionLineFor(inputs.length, historyAvailable)}`;
		return fallback.length <= maxChars ? fallback : fallback.slice(0, maxChars);
	}
	const prefix = omitted > 0 ? [omissionLineFor(omitted, historyAvailable)] : [];
	const body = `${header}\n\nRecent owner inputs (oldest first):\n${[...prefix, ...kept].join("\n")}`;
	return body.length <= maxChars ? body : body.slice(0, maxChars);
}

/**
 * Pure, deterministic, bounded recovery record builder for Durable compactions.
 * Never requests a provider summary and skips prior synthetic compaction/reset wrappers.
 */
export function buildDurableRecoveryRecord(input: DurableRecoveryBuildInput): string {
	const maxChars = input.maxChars ?? MAX_AUTOMATIC_HANDOFF_CHARS;
	const notesLine =
		input.notesToolName === undefined
			? "- Task notes: unavailable in this composition"
			: `- Task notes: use ${input.notesToolName} (list/read) to restore saved state`;
	const headerParts = [
		AUTO_HANDOFF_PREFIX,
		"",
		"Recovery tools:",
		`- Earlier conversation: ${input.historyPointer}`,
		notesLine,
	];
	const noteLines = formatNoteLines(input.notesIndex);
	if (noteLines.length > 0) {
		headerParts.push("", "Active task notes:", ...noteLines);
	}
	const header = headerParts.join("\n");
	const inputs = extractOwnerInputs(
		input.messages,
		input.entries,
		input.postCutEntries ?? [],
		input.hostKind,
		input.roamInputHelpers,
	);
	return fitInputsWithinBudget(header, inputs, maxChars, input.historyAvailable ?? true);
}

function historyPointerFor(
	negotiated: NegotiatedPosthorseComposition,
	activeTools: ReadonlySet<string>,
): { readonly pointer: string; readonly available: boolean } {
	if (negotiated.historyDelegateTools.length > 0) {
		const available = negotiated.historyDelegateTools.filter((name) => activeTools.has(name));
		return available.length > 0
			? {
					pointer: `use ${available.join(" and ")} to inspect earlier entries`,
					available: true,
				}
			: {
					pointer: "no history tool is available in this conversation",
					available: false,
				};
	}
	return negotiated.registerHistoryTool && activeTools.has(negotiated.historyToolName)
		? {
				pointer: `use ${negotiated.historyToolName} (search/read) to inspect earlier entries`,
				available: true,
			}
		: {
				pointer: "no history tool is available in this conversation",
				available: false,
			};
}

function shouldInterceptCompaction(
	reason: "manual" | "threshold" | "overflow",
	negotiated: NegotiatedPosthorseComposition,
): boolean {
	if (negotiated.compactionMode === "off") {
		return false;
	}
	if (reason === "manual" && negotiated.compactionMode !== "all") {
		return false;
	}
	return true;
}

async function loadNotesIndexSnapshot(
	api: HookApi,
	docs: PosthorseDurableNoteDocs,
	firstKept: Parameters<CompactionHooks["beforeCompact"]>[0]["firstKept"],
	context: PosthorseContext,
): Promise<Readonly<NotesIndexState> | undefined> {
	try {
		const historical = await api.snapshotAsOf(
			docs.index,
			api.conversationId,
			firstKept,
			context,
		);
		const sanitized = sanitizeNotesIndex(historical);
		if (sanitized !== undefined) {
			return sanitized;
		}
	} catch {
		// Ignore incompatible or unreadable historical notes index versions.
	}
	try {
		return sanitizeNotesIndex(await api.snapshot(docs.index, api.conversationId, context));
	} catch {
		return undefined;
	}
}

async function loadPostCutEditEntries(
	api: HookApi,
	firstKept: Parameters<CompactionHooks["beforeCompact"]>[0]["firstKept"],
	context: PosthorseContext,
): Promise<readonly EntryRecord[]> {
	try {
		const edits: EntryRecord[] = [];
		let cursor: Parameters<HookApi["entries"]>[2];
		for (;;) {
			const page = await api.entries(
				{ order: "ascending", minEntryId: firstKept },
				POST_CUT_SCAN_PAGE_SIZE,
				cursor,
				context,
			);
			for (const entry of page.items) {
				if (entry.edits !== undefined && entry.edits.length > 0) {
					edits.push(entry);
				}
			}
			if (page.next === undefined) {
				break;
			}
			cursor = page.next;
		}
		return edits;
	} catch {
		return [];
	}
}

async function resolveRecoverySummary(
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0],
	api: HookApi,
	docs: PosthorseDurableNoteDocs,
	negotiated: NegotiatedPosthorseComposition,
	context: PosthorseContext,
	roamInputHelpers: RoamInputHelpers | undefined,
): Promise<string> {
	const memoKey = `posthorse:rollover:${String(compaction.firstKept)}:${compaction.reason}`;
	const existing = await api.memo<string>(memoKey, context);
	if (typeof existing === "string") {
		return existing;
	}
	const resolvedAgent = await api.agent(context);
	const offeredToolNames = new Set(resolvedAgent.tools.map((tool) => tool.name));
	const activeTools = offeredToolNames.has("codemode")
		? new Set([...offeredToolNames, ...resolvedAgent.callable.map((tool) => tool.name)])
		: offeredToolNames;
	const notesAvailable = activeTools.has(negotiated.notesToolName);
	const [notesIndex, postCutEntries] = await Promise.all([
		negotiated.registerNotesTool && notesAvailable
			? loadNotesIndexSnapshot(api, docs, compaction.firstKept, context)
			: Promise.resolve(undefined),
		loadPostCutEditEntries(api, compaction.firstKept, context),
	]);
	const historyInfo = historyPointerFor(negotiated, activeTools);
	const candidate = buildDurableRecoveryRecord({
		messages: compaction.messages,
		entries: compaction.entries,
		postCutEntries,
		notesIndex,
		...(notesAvailable ? { notesToolName: negotiated.notesToolName } : {}),
		historyPointer: historyInfo.pointer,
		historyAvailable: historyInfo.available,
		hostKind: negotiated.hostKind,
		roamInputHelpers,
	});
	try {
		return await api.memo<string>(memoKey, candidate, context);
	} catch (error) {
		if (context.abortSignal?.aborted === true) {
			throw error;
		}
		// A failed memo write doesn't invalidate the notes, edits, or authors already read.
		return candidate;
	}
}

function inMemoryRecovery(
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0],
	hostKind: PosthorseHostKind,
	roamInputHelpers: RoamInputHelpers | undefined,
): string {
	const build = (helpers: RoamInputHelpers | undefined) =>
		buildDurableRecoveryRecord({
			messages: compaction.messages,
			entries: compaction.entries,
			postCutEntries: [],
			notesIndex: undefined,
			roamInputHelpers: helpers,
			hostKind,
			historyPointer: "check the available tools for conversation history",
			historyAvailable: false,
		});
	if (roamInputHelpers !== undefined) {
		try {
			return build(roamInputHelpers);
		} catch {
			// A broken author helper must not turn an unverified envelope into owner text.
		}
	}
	try {
		return build(undefined);
	} catch {
		return AUTO_HANDOFF_PREFIX;
	}
}

/** Only a concrete native request, not a configured preference, delegates this cut. */
export function hostProviderSummaryRequest(
	compaction: unknown,
): ProviderSummaryRequest | undefined {
	const request: unknown = isRecord(compaction)
		? Reflect.get(compaction, "providerSummary")
		: undefined;
	return isProviderSummaryRequest(request) ? request : undefined;
}

/** Register a memoized, zero-model-call `CompactionTask.beforeCompact` hook. */
export function createBeforeCompactHook(
	primitives: PosthorseDurablePrimitives,
	docs: PosthorseDurableNoteDocs,
	negotiated: NegotiatedPosthorseComposition,
	roamInputHelpers?: RoamInputHelpers,
): HookRegistration {
	return primitives.hook(primitives.CompactionTask, {
		async beforeCompact(compaction, api, context) {
			if (
				!shouldInterceptCompaction(compaction.reason, negotiated) ||
				hostProviderSummaryRequest(compaction) !== undefined
			) {
				return;
			}
			context.abortSignal?.throwIfAborted();
			try {
				const summary = await resolveRecoverySummary(
					compaction,
					api,
					docs,
					negotiated,
					context,
					roamInputHelpers,
				);
				context.abortSignal?.throwIfAborted();
				return { kind: "summary", summary };
			} catch (error) {
				if (context.abortSignal?.aborted === true) {
					throw error;
				}
				// Durable completes a decline without advancing the context head. A claimed
				// rollover must place a record even when the memo store is unavailable.
				return {
					kind: "summary",
					// Without Roam's author helpers, omit unverified sender envelopes.
					summary: inMemoryRecovery(
						compaction,
						roamInputHelpers === undefined ? negotiated.hostKind : "roam",
						roamInputHelpers,
					),
				};
			}
		},
	});
}
