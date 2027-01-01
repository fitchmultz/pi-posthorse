import type { Models } from "@earendil-works/pi-ai";
import type {
	CompactionHooks,
	EntryRecord,
	HookApi,
	HookRegistration,
} from "@earendil-works/pi-durable";
import {
	AUTO_HANDOFF_PREFIX,
	EMPTY_HANDOFF,
	MAX_AUTOMATIC_HANDOFF_CHARS,
	MAX_RECOVERY_RECORD_CHARS,
	automaticHandoffCap,
	formatCount,
	isRecord,
	stripDurableSummaryEnvelope,
} from "../core-contracts.ts";
import { messageOrigin, UNKNOWN_ORIGIN, type MessageOrigin } from "../message-origin.ts";
import {
	createDefaultPeerCapabilities,
	type NegotiatedPosthorseComposition,
	type PosthorseHostKind,
	type PosthorsePeerCapabilitiesV1,
} from "../peer-contract.ts";
import { codePointBoundary } from "../text-boundaries.ts";
import {
	durableBudget,
	durableToolStatus,
	formatDurableToolReference,
	isProviderSummaryRequest,
	resolveAgentCompaction,
	resolveAgentModel,
	resolveContextWindow,
	resolveDurableModels,
	withDefaultCompactionReserve,
	type DurableBudget,
	type DurableCompactionResolution,
	type DurableToolStatus,
	type ProviderSummaryRequest,
} from "./host.ts";
import { analyzeDurableRichContext } from "./recovery-context.ts";
import { compareNoteIndexEntries, formatBytes, messageText } from "./tool-support.ts";
import type {
	DurableMessage,
	NoteIndexEntry,
	NotesIndexState,
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	RoamInputHelpers,
} from "./types.ts";

const POST_CUT_SCAN_PAGE_SIZE = 200;

export interface DurableRecoveryBuildInput {
	readonly messages: readonly DurableMessage[];
	readonly entries: readonly EntryRecord[];
	readonly postCutEntries?: readonly EntryRecord[];
	readonly notesIndex: Readonly<NotesIndexState> | undefined;
	readonly notesToolName?: string;
	readonly notesToolStatus?: DurableToolStatus;
	readonly historyPointer: string;
	readonly historyAvailable?: boolean;
	readonly hostKind?: PosthorseHostKind;
	readonly roamInputHelpers?: RoamInputHelpers | undefined;
	readonly maxChars?: number;
}

export type DurableBeforeCompactOptions = {
	readonly peer?: PosthorsePeerCapabilitiesV1;
	readonly models?: Models | (() => Models);
	readonly compaction?: PosthorseDurableOptions["compaction"];
	readonly claimManualRollover?: PosthorseDurableOptions["claimManualRollover"];
};

export type RecoveryComposition = {
	readonly contextWindow: number | undefined;
	readonly compaction: DurableCompactionResolution;
	readonly budget: DurableBudget;
	readonly notesAvailable: boolean;
	readonly notesToolStatus: DurableToolStatus;
	readonly historyPointer: string;
	readonly historyAvailable: boolean;
};

const RECOVERY_DIRECTIVE =
	"This record preserves inputs and touched state, not current progress. Restore relevant notes and verify live state before continuing stateful or external work.";

const GENERATED_RECOVERY_PREFIXES = [
	`${AUTO_HANDOFF_PREFIX}\n${RECOVERY_DIRECTIVE}`,
	`${AUTO_HANDOFF_PREFIX}\n\nRecovery tools:\n`,
	`${AUTO_HANDOFF_PREFIX}\nThe previous window may already have finished its work.`,
	`${AUTO_HANDOFF_PREFIX}\nContext rolled over after entry `,
] as const;

function sliceWithinBudget(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	if (maxChars <= 0) {
		return "";
	}
	return text.slice(0, codePointBoundary(text, maxChars));
}

function isSyntheticWrapperText(text: string): boolean {
	const trimmed = text.trimStart();
	return (
		stripDurableSummaryEnvelope(trimmed).wrapped ||
		GENERATED_RECOVERY_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
	);
}

function messageKey(timestamp: number, text: string, origin: MessageOrigin | undefined): string {
	return `${JSON.stringify([timestamp, origin?.kind, origin?.name])}\0${text}`;
}

type MatchedEntry = {
	readonly entry: EntryRecord;
	readonly replaced: boolean;
	readonly origin: MessageOrigin | undefined;
};

function replacementFallbackOrigin(
	original: readonly DurableMessage[],
	replacements: number,
): MessageOrigin | undefined {
	if (original.length === 1 && replacements === 1) {
		return messageOrigin(original[0]);
	}
	// An array replacement without per-message metadata cannot inherit one member's authority.
	return original.some((message) => messageOrigin(message) !== undefined)
		? UNKNOWN_ORIGIN
		: undefined;
}

function collectEditsByTarget(
	entries: readonly EntryRecord[],
	postCutEntries: readonly EntryRecord[],
): Map<number, NonNullable<EntryRecord["edits"]>[number]> {
	const byId = new Map<number, EntryRecord>();
	for (const group of [entries, postCutEntries]) {
		for (const entry of group) {
			if (entry.edits !== undefined && entry.edits.length > 0 && !byId.has(entry.id)) {
				byId.set(entry.id, entry);
			}
		}
	}
	const ordered = [...byId.values()].toSorted((left, right) => left.id - right.id);
	const editsByTarget = new Map<number, NonNullable<EntryRecord["edits"]>[number]>();
	for (const entry of ordered) {
		for (const edit of entry.edits ?? []) {
			editsByTarget.set(edit.target, edit);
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
	const original = replaced
		? replacementFallbackOrigin(entry.model ?? [], contributed.length)
		: undefined;
	for (const message of contributed) {
		if (message.role !== "user") {
			continue;
		}
		const normalized = messageText(message.content).trim();
		if (normalized.length === 0) {
			continue;
		}
		const origin = messageOrigin(message);
		const key = messageKey(message.timestamp, normalized, origin);
		const match = { entry, replaced, origin: origin ?? original };
		const list = queues.get(key);
		if (list === undefined) {
			queues.set(key, [match]);
		} else {
			list.push(match);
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

type UserInputMessage = Extract<DurableMessage, { role: "user" }>;

function roamOwnerInputText(
	message: UserInputMessage,
	rawText: string,
	{ entry, replaced }: MatchedEntry,
	typedHuman: boolean,
	roam: RoamInputHelpers,
): string | undefined {
	const author = roam.drawnInput(entry)?.author ?? roam.inputAuthor(entry);
	if (!typedHuman && author?.kind !== "person") {
		return undefined;
	}
	return replaced || author === undefined || typeof message.content === "string"
		? rawText
		: messageText(roam.saidParts(message.content, entry)).trim();
}

function resolveOwnerInputText(
	message: UserInputMessage,
	rawText: string,
	matched: MatchedEntry | undefined,
	origin: MessageOrigin | undefined,
	roam: RoamInputHelpers | undefined,
	roamMode: boolean,
): string | undefined {
	const sender = matched?.origin ?? origin;
	if (sender === undefined ? isSyntheticWrapperText(rawText) : sender.kind !== "human") {
		return undefined;
	}
	if (matched === undefined) {
		return sender !== undefined || !roamMode ? rawText : undefined;
	}
	const { entry } = matched;
	if (entry.kind === "pi.compaction" || entry.kind === "pi.reset") {
		return undefined;
	}
	if (roam === undefined) {
		return sender !== undefined || (!roamMode && entry.kind === "pi.user")
			? rawText
			: undefined;
	}
	return roamOwnerInputText(message, rawText, matched, sender !== undefined, roam);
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
	const headEnd = codePointBoundary(normalized, headLen);
	let tailStart = normalized.length - tailLen;
	if (tailStart < normalized.length && codePointBoundary(normalized, tailStart) < tailStart) {
		tailStart += 1;
	}
	return `${normalized.slice(0, headEnd)}${marker}${normalized.slice(tailStart)}`;
}

function extractOwnerInputs(
	messages: readonly DurableMessage[],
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
		const origin = messageOrigin(message);
		const key = messageKey(message.timestamp, rawText, origin);
		const queue = entryQueues.get(key);
		const matched = queue?.shift();
		if (queue !== undefined && queue.length === 0) {
			entryQueues.delete(key);
		}
		const ownerText = resolveOwnerInputText(message, rawText, matched, origin, roam, roamMode);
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
		typeof value["path"] === "string" &&
		typeof value["updatedAt"] === "number" &&
		Number.isFinite(value["updatedAt"]) &&
		typeof value["bytes"] === "number" &&
		Number.isFinite(value["bytes"]) &&
		typeof value["version"] === "number" &&
		Number.isFinite(value["version"])
	);
}

function sanitizeNotesIndex(value: unknown): Readonly<NotesIndexState> | undefined {
	if (!isRecord(value) || !Array.isArray(value["entries"])) {
		return undefined;
	}
	return { entries: value["entries"].filter(isNoteIndexEntry) };
}

function pluralCount(count: number, singular: string): string {
	return `${formatCount(count)} ${singular}${count === 1 ? "" : "s"}`;
}

function formatNoteLines(notesIndex: Readonly<NotesIndexState> | undefined): readonly string[] {
	const sanitized = sanitizeNotesIndex(notesIndex);
	if (sanitized === undefined || sanitized.entries.length === 0) {
		return [];
	}
	const sorted = sanitized.entries.toSorted(compareNoteIndexEntries);
	const lines: string[] = [];
	let usedChars = 0;
	for (let index = 0; index < sorted.length; index++) {
		const entry = sorted[index];
		if (entry === undefined) {
			continue;
		}
		const line = `- ${entry.path} (v${entry.version}, ${formatBytes(entry.bytes)})`;
		const remainingAfter = sorted.length - lines.length - 1;
		const moreLine =
			remainingAfter > 0 ? `- (+${pluralCount(remainingAfter, "more note")})` : "";
		const separator = lines.length > 0 ? 1 : 0;
		const reserveMore = remainingAfter > 0 ? 1 + moreLine.length : 0;
		if (usedChars + separator + line.length + reserveMore > MAX_RECOVERY_RECORD_CHARS) {
			continue;
		}
		lines.push(line);
		usedChars += separator + line.length;
	}
	if (lines.length < sorted.length) {
		lines.push(`- (+${pluralCount(sorted.length - lines.length, "more note")})`);
	}
	return lines;
}

/**
 * Build a bounded clean-reset handoff carrying active task-note pointers, or `undefined`
 * when no notes exist so the host can write a plain reset entry.
 */
export function buildFreshContextHandoff(
	notesIndex: Readonly<NotesIndexState> | undefined,
): string | undefined {
	const noteLines = formatNoteLines(notesIndex);
	if (noteLines.length === 0) {
		return undefined;
	}
	return `${EMPTY_HANDOFF}\n\nActive task notes:\n${noteLines.join("\n")}`;
}

function omissionLineFor(count: number, historyAvailable: boolean): string {
	const label = `${pluralCount(count, "earlier input")} omitted`;
	return historyAvailable ? `(${label}; inspect history)` : `(${label})`;
}

function fitInputsWithinBudget(
	header: string,
	inputs: readonly string[],
	maxChars: number,
	historyAvailable: boolean,
): string {
	if (inputs.length === 0) {
		return sliceWithinBudget(header, maxChars);
	}
	const sectionPrefix = `${header}\n\nRecent owner inputs (oldest first):\n`;
	const prefixLen = sectionPrefix.length;
	const keptReversed: string[] = [];
	let keptChars = 0;
	let omitted = 0;
	for (let index = inputs.length - 1; index >= 0; index--) {
		const item = inputs[index];
		if (item === undefined) {
			continue;
		}
		const line = `${index + 1}. ${item}`;
		const nextKeptChars = keptReversed.length === 0 ? line.length : line.length + 1 + keptChars;
		const omissionChars = index > 0 ? omissionLineFor(index, historyAvailable).length + 1 : 0;
		if (prefixLen + omissionChars + nextKeptChars > maxChars) {
			omitted = index + 1;
			break;
		}
		keptReversed.push(line);
		keptChars = nextKeptChars;
	}
	if (keptReversed.length === 0) {
		const fallback = `${header}\n\n${omissionLineFor(inputs.length, historyAvailable)}`;
		return sliceWithinBudget(fallback, maxChars);
	}
	keptReversed.reverse();
	const prefix = omitted > 0 ? [omissionLineFor(omitted, historyAvailable)] : [];
	const body = `${sectionPrefix}${[...prefix, ...keptReversed].join("\n")}`;
	return sliceWithinBudget(body, maxChars);
}

function notesPointer(name: string, status: DurableToolStatus | undefined): string {
	return formatDurableToolReference(name, status, "list/read");
}

const MAX_WORKING_SET_CHARS = 1_200;
const MAX_TOOL_OUTCOMES_CHARS = 1_500;
const MAX_RICH_CONTEXT_RESERVE = 2_800;

function appendSection(base: string, section: string | undefined, maxChars: number): string {
	if (section === undefined || section === "" || base.length + 2 + section.length > maxChars) {
		return base;
	}
	return `${base}\n\n${section}`;
}

function sectionCost(text: string | undefined): number {
	return text === undefined || text === "" ? 0 : text.length + 2;
}

function packWithErrorFloor(
	rich: ReturnType<typeof analyzeDurableRichContext>,
	remaining: number,
	errorFloor: number,
): readonly string[] {
	const afterErrors = Math.max(0, remaining - errorFloor);
	const wsCap = Math.min(afterErrors, Math.floor(remaining / 2));
	const wsBudget = Math.min(MAX_WORKING_SET_CHARS, Math.max(0, wsCap - 2));
	const initialWs = wsBudget > 0 ? rich.packWorkingSet(wsBudget) : undefined;
	const outBudget = Math.min(
		MAX_TOOL_OUTCOMES_CHARS,
		Math.max(0, remaining - sectionCost(initialWs) - 2),
	);
	const finalOut = outBudget > 0 ? rich.packToolOutcomes(outBudget) : undefined;
	const finalWsBudget = Math.min(
		MAX_WORKING_SET_CHARS,
		Math.max(0, remaining - sectionCost(finalOut) - 2),
	);
	const finalWs = finalWsBudget > 0 ? rich.packWorkingSet(finalWsBudget) : initialWs;
	return [finalWs, finalOut].filter((value): value is string => value !== undefined);
}

function packWorkingSetAndOutcomes(
	rich: ReturnType<typeof analyzeDurableRichContext>,
	remaining: number,
	errorFloor: number,
): readonly string[] {
	if (remaining <= 2 || (!rich.hasFiles && !rich.hasOutcomes)) {
		return [];
	}
	const fullWs = rich.hasFiles
		? rich.packWorkingSet(Math.min(MAX_WORKING_SET_CHARS, remaining - 2))
		: undefined;
	const fullOut = rich.hasOutcomes
		? rich.packToolOutcomes(Math.min(MAX_TOOL_OUTCOMES_CHARS, remaining - 2))
		: undefined;
	const wsCost = sectionCost(fullWs);
	const outCost = sectionCost(fullOut);
	if (wsCost + outCost <= remaining) {
		return [fullWs, fullOut].filter((value): value is string => value !== undefined);
	}
	const half = Math.floor(remaining / 2);
	if (outCost <= half) {
		const wsBudget = Math.min(MAX_WORKING_SET_CHARS, Math.max(0, remaining - outCost - 2));
		const ws = wsBudget > 0 ? rich.packWorkingSet(wsBudget) : undefined;
		return [ws, fullOut].filter((value): value is string => value !== undefined);
	}
	if (wsCost <= half && remaining - wsCost >= errorFloor) {
		const outBudget = Math.min(MAX_TOOL_OUTCOMES_CHARS, Math.max(0, remaining - wsCost - 2));
		const out = outBudget > 0 ? rich.packToolOutcomes(outBudget) : undefined;
		return [fullWs, out].filter((value): value is string => value !== undefined);
	}
	return packWithErrorFloor(rich, remaining, errorFloor);
}

function packRichSections(
	rich: ReturnType<typeof analyzeDurableRichContext>,
	budgetChars: number,
): { readonly sections: readonly string[]; readonly totalChars: number } {
	const sections: string[] = [];
	let used = 0;
	const fullErrors =
		rich.toolErrors > 0 && budgetChars > 2
			? rich.packErrorOutcomes(Math.min(MAX_TOOL_OUTCOMES_CHARS, budgetChars - 2))
			: undefined;
	const errorFloor = sectionCost(fullErrors);
	if (
		rich.scopeLine !== undefined &&
		sectionCost(rich.scopeLine) <= Math.max(0, budgetChars - errorFloor)
	) {
		sections.push(rich.scopeLine);
		used += sectionCost(rich.scopeLine);
	}
	for (const section of packWorkingSetAndOutcomes(
		rich,
		Math.max(0, budgetChars - used),
		errorFloor,
	)) {
		const cost = sectionCost(section);
		if (used + cost <= budgetChars) {
			sections.push(section);
			used += cost;
		}
	}
	return { sections, totalChars: used };
}

function appendRichContext(
	base: string,
	rich: ReturnType<typeof analyzeDurableRichContext>,
	maxChars: number,
	precomputed?: { readonly budgetChars: number; readonly sections: readonly string[] },
): string {
	let output = base;
	const available = Math.max(0, maxChars - output.length);
	const sections =
		precomputed !== undefined && precomputed.budgetChars === available
			? precomputed.sections
			: packRichSections(rich, available).sections;
	for (const section of sections) {
		output = appendSection(output, section, maxChars);
	}
	return sliceWithinBudget(output, maxChars);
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
			: `- Task notes: use ${notesPointer(input.notesToolName, input.notesToolStatus)} to restore saved state`;
	const headerParts = [
		AUTO_HANDOFF_PREFIX,
		RECOVERY_DIRECTIVE,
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
	const rich = analyzeDurableRichContext(input.messages, input.entries, inputs.length);
	const remainingAfterHeader = Math.max(0, maxChars - header.length);
	const maxReserve = Math.min(MAX_RICH_CONTEXT_RESERVE, Math.floor(remainingAfterHeader / 3));
	const reservedRich = packRichSections(rich, maxReserve);
	const withInputs = fitInputsWithinBudget(
		header,
		inputs,
		Math.max(header.length, maxChars - reservedRich.totalChars),
		input.historyAvailable ?? true,
	);
	return appendRichContext(withInputs, rich, maxChars, {
		budgetChars: maxReserve,
		sections: reservedRich.sections,
	});
}

function historyPointerFor(
	negotiated: NegotiatedPosthorseComposition,
	agent: Awaited<ReturnType<HookApi["agent"]>>,
): { readonly pointer: string; readonly available: boolean } {
	if (negotiated.historyDelegateTools.length > 0) {
		const available = negotiated.historyDelegateTools.flatMap((name) => {
			const status = durableToolStatus(agent, name);
			return status === "unavailable" ? [] : [formatDurableToolReference(name, status)];
		});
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
	if (!negotiated.registerHistoryTool) {
		return {
			pointer: "no history tool is available in this conversation",
			available: false,
		};
	}
	const status = durableToolStatus(agent, negotiated.historyToolName);
	if (status === "unavailable") {
		return {
			pointer: "no history tool is available in this conversation",
			available: false,
		};
	}
	return {
		pointer: `use ${formatDurableToolReference(negotiated.historyToolName, status, "search/read")} to inspect earlier entries`,
		available: true,
	};
}

export function shouldInterceptCompaction(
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

export function isAbortError(error: unknown, context: PosthorseContext): boolean {
	return (
		context.abortSignal?.aborted === true ||
		(error instanceof Error && error.name === "AbortError")
	);
}

export async function loadNotesIndexSnapshot(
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
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		// Ignore incompatible or unreadable historical notes index versions.
	}
	try {
		return sanitizeNotesIndex(await api.snapshot(docs.index, api.conversationId, context));
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		return undefined;
	}
}

async function loadPostCutEditEntries(
	api: HookApi,
	firstKept: Parameters<CompactionHooks["beforeCompact"]>[0]["firstKept"],
	context: PosthorseContext,
): Promise<{ readonly entries: readonly EntryRecord[]; readonly verified: boolean }> {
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
		return { entries: edits, verified: true };
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		return { entries: [], verified: false };
	}
}

export async function resolveRecoveryComposition(
	primitives: PosthorseDurablePrimitives,
	holder: unknown,
	api: HookApi,
	negotiated: NegotiatedPosthorseComposition,
	options: DurableBeforeCompactOptions | undefined,
	context: PosthorseContext,
): Promise<RecoveryComposition> {
	const agent = await api.agent(context);
	const models = resolveDurableModels(options?.models, api.models);
	const model = resolveAgentModel(models, agent);
	const peer = options?.peer ?? createDefaultPeerCapabilities(negotiated.hostKind);
	const compaction = withDefaultCompactionReserve(
		resolveAgentCompaction(
			isRecord(holder) && Reflect.get(holder, "policy") !== undefined ? holder : api,
			agent,
			peer,
			negotiated,
			options?.compaction,
			primitives.supportsAutoProviderSummary,
		),
		primitives.DEFAULT_COMPACTION_POLICY?.reserveTokens,
	);
	const contextWindow = resolveContextWindow(peer, model);
	const budget = durableBudget(compaction, contextWindow);
	const notesToolStatus = durableToolStatus(agent, negotiated.notesToolName);
	const history = historyPointerFor(negotiated, agent);
	return {
		contextWindow,
		compaction,
		budget,
		notesAvailable: notesToolStatus !== "unavailable",
		notesToolStatus,
		historyPointer: history.pointer,
		historyAvailable: history.available,
	};
}

function editScanStart(
	entries: readonly EntryRecord[],
	firstKept: Parameters<CompactionHooks["beforeCompact"]>[0]["firstKept"],
): Parameters<CompactionHooks["beforeCompact"]>[0]["firstKept"] {
	const first = entries[0];
	if (first === undefined) {
		return firstKept;
	}
	const candidate = first.head ?? first.id;
	return candidate < firstKept ? candidate : firstKept;
}

async function resolveRecoverySummary(
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0],
	api: HookApi,
	docs: PosthorseDurableNoteDocs,
	negotiated: NegotiatedPosthorseComposition,
	context: PosthorseContext,
	roamInputHelpers: RoamInputHelpers | undefined,
	composition: RecoveryComposition | undefined,
): Promise<string> {
	const memoKey = `posthorse:rollover:${String(compaction.firstKept)}:${compaction.reason}`;
	const memo = await readRecoveryMemo(api, memoKey, context);
	if (memo.ok && typeof memo.value === "string") {
		return memo.value;
	}
	const [notesIndex, postCut] = await Promise.all([
		composition?.notesAvailable === true && negotiated.registerNotesTool
			? loadNotesIndexSnapshot(api, docs, compaction.firstKept, context)
			: Promise.resolve(undefined),
		loadPostCutEditEntries(
			api,
			editScanStart(compaction.entries, compaction.firstKept),
			context,
		),
	]);
	const candidate = buildDurableRecoveryRecord({
		messages: compaction.messages,
		entries: compaction.entries,
		postCutEntries: postCut.entries,
		notesIndex,
		...(composition?.notesAvailable === true
			? {
					notesToolName: negotiated.notesToolName,
					notesToolStatus: composition.notesToolStatus,
				}
			: {}),
		...recoveryHistory(composition),
		hostKind: negotiated.hostKind,
		roamInputHelpers,
		maxChars: automaticHandoffCap(composition?.contextWindow),
	});
	if (!postCut.verified || !memo.ok) {
		// Unverified post-cut reads and unreadable memo stores must not persist a candidate.
		return candidate;
	}
	return writeRecoveryMemo(api, memoKey, candidate, context);
}

function recoveryHistory(composition: RecoveryComposition | undefined): {
	readonly historyPointer: string;
	readonly historyAvailable: boolean;
} {
	return {
		historyPointer:
			composition?.historyPointer ?? "check the available tools for conversation history",
		historyAvailable: composition?.historyAvailable ?? false,
	};
}

async function readRecoveryMemo(
	api: HookApi,
	memoKey: string,
	context: PosthorseContext,
): Promise<{ readonly ok: true; readonly value: string | undefined } | { readonly ok: false }> {
	try {
		return { ok: true, value: await api.memo<string>(memoKey, context) };
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		return { ok: false };
	}
}

async function writeRecoveryMemo(
	api: HookApi,
	memoKey: string,
	candidate: string,
	context: PosthorseContext,
): Promise<string> {
	try {
		return await api.memo<string>(memoKey, candidate, context);
	} catch (error) {
		if (isAbortError(error, context)) {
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
	negotiated: NegotiatedPosthorseComposition,
	composition: RecoveryComposition | undefined,
): string {
	const build = (helpers: RoamInputHelpers | undefined) =>
		buildDurableRecoveryRecord({
			messages: compaction.messages,
			entries: compaction.entries,
			postCutEntries: [],
			notesIndex: undefined,
			...(composition?.notesAvailable === true
				? {
						notesToolName: negotiated.notesToolName,
						notesToolStatus: composition.notesToolStatus,
					}
				: {}),
			roamInputHelpers: helpers,
			hostKind,
			...recoveryHistory(composition),
			maxChars: automaticHandoffCap(composition?.contextWindow),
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

function isClaimedManualRollover(
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0],
	api: HookApi,
	options: DurableBeforeCompactOptions | undefined,
): boolean {
	return (
		compaction.reason === "manual" && options?.claimManualRollover?.(compaction, api) === true
	);
}

/** Register a memoized, zero-model-call `CompactionTask.beforeCompact` hook. */
export function createBeforeCompactHook(
	primitives: PosthorseDurablePrimitives,
	docs: PosthorseDurableNoteDocs,
	negotiated: NegotiatedPosthorseComposition,
	roamInputHelpers?: RoamInputHelpers,
	options?: DurableBeforeCompactOptions,
): HookRegistration {
	return primitives.hook(primitives.CompactionTask, {
		async beforeCompact(compaction, api, context) {
			const claimedManual = isClaimedManualRollover(compaction, api, options);
			if (
				!claimedManual &&
				(!shouldInterceptCompaction(compaction.reason, negotiated) ||
					hostProviderSummaryRequest(compaction) !== undefined)
			) {
				return;
			}
			context.abortSignal?.throwIfAborted();
			let composition: RecoveryComposition | undefined;
			try {
				composition = await resolveRecoveryComposition(
					primitives,
					compaction,
					api,
					negotiated,
					options,
					context,
				);
			} catch (error) {
				if (isAbortError(error, context)) {
					throw error;
				}
				composition = undefined;
			}
			context.abortSignal?.throwIfAborted();
			if (composition?.budget.state === "unsupported") {
				return claimedManual ? { kind: "decline" } : undefined;
			}
			try {
				const summary = await resolveRecoverySummary(
					compaction,
					api,
					docs,
					negotiated,
					context,
					roamInputHelpers,
					composition,
				);
				context.abortSignal?.throwIfAborted();
				return { kind: "summary", summary };
			} catch (error) {
				if (isAbortError(error, context)) {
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
						negotiated,
						composition,
					),
				};
			}
		},
	});
}
