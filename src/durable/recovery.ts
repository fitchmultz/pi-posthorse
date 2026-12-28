import type { Message } from "@earendil-works/pi-ai";
import type {
	CompactionHooks,
	EntryRecord,
	HookApi,
	HookRegistration,
} from "@earendil-works/pi-durable";
import {
	AUTO_HANDOFF_PREFIX,
	formatCount,
	isRecord,
	stripDurableSummaryEnvelope,
} from "../core-contracts.ts";
import type { NegotiatedPosthorseComposition, PosthorseHostKind } from "../peer-contract.ts";
import type {
	NoteIndexEntry,
	NotesIndexState,
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurablePrimitives,
} from "./types.ts";

export const DURABLE_RECOVERY_MAX_CHARS = 6_000;
const MAX_NOTE_POINTERS = 20;
const MAX_NOTES_PREVIEW_CHARS = 1_200;
const MAX_INPUT_PREVIEW_CHARS = 800;

const ROAM_INPUT_ENTRY_KIND = "pi.harness.input";
const ROAM_SENDER_TAG_RE = /^<sender\b[^>]*\bkind="([^"]+)"[^>]*\/>(?:\s*)/u;
const POST_CUT_SCAN_PAGE_SIZE = 200;
const MAX_POST_CUT_SCAN_PAGES = 20;

export interface DurableRecoveryBuildInput {
	readonly messages: readonly Message[];
	readonly entries: readonly EntryRecord[];
	readonly postCutEntries?: readonly EntryRecord[];
	readonly notesIndex: Readonly<NotesIndexState> | undefined;
	readonly notesToolName?: string;
	readonly historyPointer: string;
	readonly historyAvailable?: boolean;
	readonly hostKind?: PosthorseHostKind;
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

function isRoamDrawnData(data: unknown): data is Readonly<Record<string, unknown>> {
	return isRecord(data) && data.harness === "drawn";
}

function isRoamInputEntry(entry: EntryRecord): boolean {
	return entry.kind === ROAM_INPUT_ENTRY_KIND || isRoamDrawnData(entry.data);
}

function roamInputAuthorKind(entry: EntryRecord): string | undefined {
	if (!isRoamInputEntry(entry) || !isRecord(entry.data) || !isRecord(entry.data.author)) {
		return undefined;
	}
	return typeof entry.data.author.kind === "string" ? entry.data.author.kind : undefined;
}

function roamMentionExpansionBlocks(entry: EntryRecord): number {
	if (
		entry.kind !== ROAM_INPUT_ENTRY_KIND ||
		!isRecord(entry.data) ||
		!Array.isArray(entry.data.mentions)
	) {
		return 0;
	}
	let total = 0;
	for (const mention of entry.data.mentions) {
		if (
			isRecord(mention) &&
			typeof mention.blocks === "number" &&
			Number.isInteger(mention.blocks) &&
			mention.blocks > 0
		) {
			total += mention.blocks;
		}
	}
	return total;
}

function extractRoamSaidText(message: Message, entry: EntryRecord): string {
	if (message.role !== "user") {
		return "";
	}
	if (typeof message.content === "string") {
		return message.content.trim();
	}
	const parts = message.content;
	if (entry.kind === ROAM_INPUT_ENTRY_KIND) {
		const start = isRecord(entry.data) && isRecord(entry.data.chat) ? 2 : 1;
		const expansions = roamMentionExpansionBlocks(entry);
		const end = Math.max(start, parts.length - expansions);
		return messageText(parts.slice(start, end)).trim();
	}
	if (isRoamDrawnData(entry.data)) {
		return messageText(parts.slice(1)).trim();
	}
	return messageText(parts).trim();
}

function parseRoamSenderTag(
	text: string,
): { readonly kind: string; readonly rest: string } | undefined {
	const match = ROAM_SENDER_TAG_RE.exec(text);
	if (match?.[1] === undefined) {
		return undefined;
	}
	return { kind: match[1], rest: text.slice(match[0].length).trim() };
}

function filterRoamSenderTagText(text: string): string | undefined {
	const sender = parseRoamSenderTag(text);
	if (sender === undefined) {
		return text;
	}
	return sender.kind === "person" ? sender.rest : undefined;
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
	roamMode: boolean,
	parseRoamTags: boolean,
): string | undefined {
	if (matched === undefined) {
		if (!parseRoamTags) {
			return rawText;
		}
		if (isSyntheticWrapperText(rawText)) {
			return undefined;
		}
		return filterRoamSenderTagText(rawText);
	}
	const { entry, replaced } = matched;
	if (entry.kind === "pi.compaction" || entry.kind === "pi.reset") {
		return undefined;
	}
	if (isRoamInputEntry(entry)) {
		if (roamInputAuthorKind(entry) !== "person") {
			return undefined;
		}
		return replaced ? filterRoamSenderTagText(rawText) : extractRoamSaidText(message, entry);
	}
	if (entry.kind === "pi.user") {
		return roamMode ? undefined : rawText;
	}
	return undefined;
}

function clipInputPreview(text: string): string {
	const normalized = text.replaceAll("\n", " ");
	const marker = " … middle omitted … ";
	if (normalized.length <= MAX_INPUT_PREVIEW_CHARS) {
		return normalized;
	}
	const budget = Math.max(0, MAX_INPUT_PREVIEW_CHARS - marker.length);
	const headLen = Math.ceil(budget / 2);
	const tailLen = budget - headLen;
	return `${normalized.slice(0, headLen)}${marker}${normalized.slice(normalized.length - tailLen)}`;
}

function extractOwnerInputs(
	messages: readonly Message[],
	entries: readonly EntryRecord[],
	postCutEntries: readonly EntryRecord[],
	hostKind?: PosthorseHostKind,
): readonly string[] {
	const useEnvelopeFallback = entries.length === 0;
	const parseRoamTags = hostKind === "roam";
	const roamMode = parseRoamTags || entries.some(isRoamInputEntry);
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
		if (useEnvelopeFallback) {
			if (isSyntheticWrapperText(rawText)) {
				continue;
			}
			const ownerText = parseRoamTags ? filterRoamSenderTagText(rawText) : rawText;
			if (ownerText !== undefined && ownerText.length > 0) {
				inputs.push(clipInputPreview(ownerText));
			}
			continue;
		}
		const key = syntheticMessageKey(message.timestamp, rawText);
		const queue = entryQueues.get(key);
		const matched = queue?.shift();
		if (queue !== undefined && queue.length === 0) {
			entryQueues.delete(key);
		}
		const ownerText = resolveOwnerInputText(message, rawText, matched, roamMode, parseRoamTags);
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
	for (let index = 0; index < sorted.length && index < MAX_NOTE_POINTERS; index++) {
		const entry = sorted[index];
		if (entry === undefined) {
			continue;
		}
		const line = `- ${entry.path} (v${entry.version}, ${formatCount(entry.bytes)} bytes)`;
		const remainingCount = sorted.length - index;
		const moreLine = `- (+${formatCount(remainingCount)} more note(s))`;
		const separator = lines.length > 0 ? 1 : 0;
		const reserveMore = index + 1 < sorted.length ? 1 + moreLine.length : 0;
		if (usedChars + separator + line.length + reserveMore > MAX_NOTES_PREVIEW_CHARS) {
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
	const maxChars = input.maxChars ?? DURABLE_RECOVERY_MAX_CHARS;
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
		for (let pageIndex = 0; pageIndex < MAX_POST_CUT_SCAN_PAGES; pageIndex++) {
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
	});
	return api.memo<string>(memoKey, candidate, context);
}

/** Register a memoized, zero-model-call `CompactionTask.beforeCompact` hook. */
export function createBeforeCompactHook(
	primitives: PosthorseDurablePrimitives,
	docs: PosthorseDurableNoteDocs,
	negotiated: NegotiatedPosthorseComposition,
): HookRegistration {
	return primitives.hook(primitives.CompactionTask, {
		async beforeCompact(compaction, api, context) {
			if (!shouldInterceptCompaction(compaction.reason, negotiated)) {
				return;
			}
			try {
				const summary = await resolveRecoverySummary(
					compaction,
					api,
					docs,
					negotiated,
					context,
				);
				return { kind: "summary", summary };
			} catch {
				// Never return undefined on a claimed compaction: Durable treats undefined as
				// permission to invoke its native LLM summarizer.
				return { kind: "decline" };
			}
		},
	});
}
