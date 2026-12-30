import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TranscriptMessages } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import {
	ALL_GUIDANCE_TOOLS,
	budgetGuidanceKey,
	buildGuidance,
	type GuidanceEstimate,
	type GuidanceToolAvailability,
	type GuidanceTools,
} from "./budget.ts";
import {
	isRecord,
	presentText,
	type EntryLike,
	type PolicyContext,
	type SnapshotReader,
} from "./contracts.ts";
import { startsFreshGuidanceEpoch } from "./boundary.ts";
import {
	createEpochCache,
	type EpochValue,
	type ProjectionCache,
	type SessionContext,
} from "./epoch-cache.ts";
import {
	guidanceUpdateMessage,
	pruneReplayedGuidancePatches,
	resolveGuidancePlacement,
	unwrapGuidanceSection,
	wrapGuidanceSection,
	type GuidancePlacement,
	type GuidancePlan,
	type GuidanceUpdate,
} from "./guidance-placement.ts";
import {
	type BorrowedMessage,
	isToolOnlyHost,
	onReadOnlyContext,
	sessionEntry,
	sessionBranchMetadata,
	sessionMessages,
	toolFacts,
	type SessionHost,
	type SessionIdentity,
	type SystemPromptOptionsLike,
	type ToolRegistry,
} from "./host.ts";

export const WINDOW_GUIDANCE_TYPE = "posthorse-window-guidance";
const FORCED_START_TYPE = "posthorse-forced-start";
const guidanceToolAvailabilitySchema = Type.Union([Type.Boolean(), Type.Literal("deferred")]);
const guidanceRecordSchema = Type.Object({
	version: Type.Union([Type.Literal(1), Type.Literal(2)]),
	budgetKey: Type.String(),
	text: Type.String(),
	tools: Type.Object({
		newContext: guidanceToolAvailabilitySchema,
		getContextRemaining: guidanceToolAvailabilitySchema,
	}),
});
type WindowGuidanceRecord = Static<typeof guidanceRecordSchema>;
type GuidanceTimeline = {
	readonly byBudget: ReadonlyMap<string, string>;
	readonly tools: GuidanceTools | undefined;
	readonly leadingText: string | undefined;
	readonly activeText: string | undefined;
	/** Undefined until the first completed assistant reply locks the leading prompt. */
	readonly measuredUpdates: number | undefined;
	readonly hasMessageSinceLastUpdate: boolean;
	readonly updates: readonly GuidanceUpdate[];
};
type PendingMemoryRecord = {
	readonly afterLeafId: string | null;
	readonly record: WindowGuidanceRecord;
};
type MemoryEpoch = {
	readonly byBudget: Map<string, string>;
	tools: GuidanceTools | undefined;
	leadingText: string | undefined;
	activeText: string | undefined;
	readonly pending: PendingMemoryRecord[];
};
type GuidanceEpoch = GuidanceTimeline & {
	readonly anchorKey: string;
	readonly anchorId: string | undefined;
	readonly firstPostAnchorId: string | undefined;
};
export type WindowGuidance = {
	/** Only the session manager is read; the same context the epoch cache accepts. */
	readonly resolve: (ctx: SessionContext, host: PolicyContext) => GuidanceEstimate;
	/** Side-effect-free leading text for the current epoch and budget. */
	readonly leading: (ctx: SessionContext, host: PolicyContext) => string;
	readonly plan: (ctx: SessionContext, host: PolicyContext) => GuidancePlan;
	readonly reset: () => void;
};

function toolAvailability(
	name: string,
	activeUnnamespaced: ReadonlySet<string>,
	deferredUnnamespaced: ReadonlySet<string>,
): GuidanceToolAvailability {
	if (activeUnnamespaced.has(name)) {
		return true;
	}
	return deferredUnnamespaced.has(name) ? "deferred" : false;
}
export function activeGuidanceTools(pi: ToolRegistry): GuidanceTools {
	const { activeUnnamespaced, deferredUnnamespaced } = toolFacts(pi);
	return {
		newContext: toolAvailability("new_context", activeUnnamespaced, deferredUnnamespaced),
		getContextRemaining: toolAvailability(
			"get_context_remaining",
			activeUnnamespaced,
			deferredUnnamespaced,
		),
	};
}
function recordVersion(tools: GuidanceTools): 1 | 2 {
	return typeof tools.newContext === "boolean" && typeof tools.getContextRemaining === "boolean"
		? 1
		: 2;
}
function isCompletedAssistantEntry(entry: EntryLike): boolean {
	return (
		entry.type === "message" &&
		entry.message?.role === "assistant" &&
		entry.message.stopReason !== "error" &&
		entry.message.stopReason !== "aborted"
	);
}
function isMessageProducingEntry(entry: EntryLike): boolean {
	if (entry.type === "message") {
		return entry.message?.role !== "system" && entry.message?.excludeFromContext !== true;
	}
	if (entry.type === "branch_summary") {
		return presentText(entry.summary) !== undefined;
	}
	return entry.type === "custom_message" || entry.type === "compaction";
}
function nextUpdates(
	state: GuidanceTimeline,
	entryId: string | undefined,
	text: string,
): readonly GuidanceUpdate[] {
	if (!state.hasMessageSinceLastUpdate && state.updates.length > 0) {
		const priorText = state.updates.at(-2)?.text ?? state.leadingText;
		if (text === priorText) {
			return state.updates.slice(0, -1);
		}
		return [...state.updates.slice(0, -1), { entryId, text }];
	}
	return [...state.updates, { entryId, text }];
}
function applyGuidanceRecord(
	state: GuidanceTimeline,
	entryId: string | undefined,
	record: WindowGuidanceRecord,
): GuidanceTimeline {
	const byBudget = new Map(state.byBudget);
	byBudget.set(record.budgetKey, record.text);
	const tools = state.tools ?? record.tools;
	if (state.leadingText === undefined || state.measuredUpdates === undefined) {
		return {
			...state,
			byBudget,
			tools,
			leadingText: record.text,
			activeText: record.text,
		};
	}
	if (record.text === state.activeText) {
		return { ...state, byBudget, tools };
	}
	return {
		...state,
		byBudget,
		tools,
		activeText: record.text,
		hasMessageSinceLastUpdate: false,
		updates: nextUpdates(state, entryId, record.text),
	};
}
function stepNonGuidanceEntry(state: GuidanceTimeline, entry: EntryLike): GuidanceTimeline {
	const measuredUpdates =
		state.leadingText !== undefined && isCompletedAssistantEntry(entry)
			? state.updates.length
			: state.measuredUpdates;
	const hasMessageSinceLastUpdate =
		state.hasMessageSinceLastUpdate || isMessageProducingEntry(entry);
	if (
		measuredUpdates === state.measuredUpdates &&
		hasMessageSinceLastUpdate === state.hasMessageSinceLastUpdate
	) {
		return state;
	}
	return { ...state, measuredUpdates, hasMessageSinceLastUpdate };
}
function emptyTimeline(): GuidanceTimeline {
	return {
		byBudget: new Map<string, string>(),
		tools: undefined,
		leadingText: undefined,
		activeText: undefined,
		measuredUpdates: undefined,
		hasMessageSinceLastUpdate: false,
		updates: [],
	};
}
/**
 * Replay oldest first: the last text per budget wins, the first record fixes epoch tools, and once
 * a completed assistant reply follows the initial delivery, later text changes become mid-window
 * updates anchored to their journal entries so the leading system message stays immutable.
 */
function stepGuidanceEntry(state: GuidanceTimeline, entry: EntryLike): GuidanceTimeline {
	if (
		entry.type === "custom" &&
		entry.customType === WINDOW_GUIDANCE_TYPE &&
		Check(guidanceRecordSchema, entry.data)
	) {
		return applyGuidanceRecord(state, entry.id, entry.data);
	}
	return stepNonGuidanceEntry(state, entry);
}
function applyPendingList(
	state: GuidanceTimeline,
	records: readonly WindowGuidanceRecord[] | undefined,
): GuidanceTimeline {
	if (records === undefined) {
		return state;
	}
	let next = state;
	for (const record of records) {
		next = applyGuidanceRecord(next, undefined, record);
	}
	return next;
}
function indexPendingMemory(
	memory: MemoryEpoch | undefined,
): Map<string | null, WindowGuidanceRecord[]> | undefined {
	if (memory === undefined || memory.pending.length === 0) {
		return undefined;
	}
	const byLeaf = new Map<string | null, WindowGuidanceRecord[]>();
	for (const item of memory.pending) {
		const bucket = byLeaf.get(item.afterLeafId);
		if (bucket === undefined) {
			byLeaf.set(item.afterLeafId, [item.record]);
		} else {
			bucket.push(item.record);
		}
	}
	return byLeaf;
}
/**
 * Replay oldest first: the last text per budget wins, the first record fixes epoch tools, and once
 * a completed assistant reply follows the initial delivery, later text changes become mid-window
 * updates anchored to their journal entries so the leading system message stays immutable.
 */
function collectGuidanceEntries(
	entries: readonly EntryLike[],
	base?: GuidanceTimeline,
	pendingByLeaf?: Map<string | null, WindowGuidanceRecord[]>,
	anchorLeafId?: string | null,
): GuidanceTimeline {
	let state = base ?? emptyTimeline();
	if (pendingByLeaf !== undefined) {
		const initialKey = anchorLeafId ?? null;
		state = applyPendingList(state, pendingByLeaf.get(initialKey));
		pendingByLeaf.delete(initialKey);
	}
	for (const entry of entries) {
		state = stepGuidanceEntry(state, entry);
		if (pendingByLeaf !== undefined && entry.id !== undefined) {
			state = applyPendingList(state, pendingByLeaf.get(entry.id));
			pendingByLeaf.delete(entry.id);
		}
	}
	if (pendingByLeaf !== undefined) {
		for (const records of pendingByLeaf.values()) {
			state = applyPendingList(state, records);
		}
	}
	return state;
}
function withMemoryEpoch(
	collected: GuidanceTimeline,
	memory: MemoryEpoch | undefined,
): GuidanceTimeline {
	if (memory === undefined) {
		return collected;
	}
	const merged = new Map(collected.byBudget);
	for (const [key, text] of memory.byBudget) {
		if (!merged.has(key)) {
			merged.set(key, text);
		}
	}
	return {
		...collected,
		byBudget: merged,
		tools: collected.tools ?? memory.tools,
		leadingText: collected.leadingText ?? memory.leadingText,
		activeText: collected.activeText ?? memory.activeText,
	};
}
function extendPreviousEpoch(previous: GuidanceEpoch, tail: readonly EntryLike[]): GuidanceEpoch {
	const collected = collectGuidanceEntries(tail, previous);
	return {
		...collected,
		anchorKey: previous.anchorKey,
		anchorId: previous.anchorId,
		firstPostAnchorId: previous.firstPostAnchorId ?? tail[0]?.id,
	};
}
function scanGuidanceEpoch(
	manager: SessionHost,
	identity: SessionIdentity,
	previous: EpochValue<GuidanceEpoch> | undefined,
	memoryByEpoch: ReadonlyMap<string, MemoryEpoch> | undefined,
): GuidanceEpoch {
	const reversed: EntryLike[] = [];
	let anchor: EntryLike | undefined;
	for (
		let entry = identity.leaf;
		entry !== undefined;
		entry = sessionEntry(manager, entry.parentId)
	) {
		if (previous !== undefined && previous.identity.leaf === entry) {
			return extendPreviousEpoch(previous.value, reversed.reverse());
		}
		if (startsFreshGuidanceEpoch(entry)) {
			anchor = entry;
			break;
		}
		reversed.push(entry);
	}
	const ordered = reversed.reverse();
	const anchorKey =
		anchor === undefined
			? `${identity.sessionId}:root`
			: `${identity.sessionId}:${anchor.id ?? "boundary"}`;
	const memory = memoryByEpoch?.get(anchorKey);
	const collected = collectGuidanceEntries(
		ordered,
		undefined,
		indexPendingMemory(memory),
		anchor?.id ?? null,
	);
	return {
		anchorKey,
		anchorId: anchor?.id,
		firstPostAnchorId: ordered[0]?.id,
		...withMemoryEpoch(collected, memory),
	};
}
/**
 * A fresh anchor retires every earlier one on this branch: nothing reads an old epoch again
 * without /tree, which resets all memory. Keep only the current anchor's delivered text.
 */
function pruneRetiredEpochs(
	memoryByManager: WeakMap<object, Map<string, MemoryEpoch>>,
	manager: object,
	anchorKey: string,
): void {
	const byEpoch = memoryByManager.get(manager);
	if (byEpoch === undefined) {
		return;
	}
	for (const key of byEpoch.keys()) {
		if (key !== anchorKey) {
			byEpoch.delete(key);
		}
	}
}
function recordMemoryEpoch(
	memoryByManager: WeakMap<object, Map<string, MemoryEpoch>>,
	manager: object,
	anchorKey: string,
	record: WindowGuidanceRecord,
	persisted: boolean,
	afterLeafId: string | null,
): void {
	let byEpoch = memoryByManager.get(manager);
	if (byEpoch === undefined) {
		byEpoch = new Map();
		memoryByManager.set(manager, byEpoch);
	}
	let memory = byEpoch.get(anchorKey);
	if (memory === undefined) {
		memory = {
			byBudget: new Map(),
			tools: record.tools,
			leadingText: record.text,
			activeText: record.text,
			pending: [],
		};
		byEpoch.set(anchorKey, memory);
	}
	memory.byBudget.set(record.budgetKey, record.text);
	memory.tools ??= record.tools;
	memory.leadingText ??= record.text;
	memory.activeText = record.text;
	if (!persisted) {
		const last = memory.pending.at(-1);
		if (
			last === undefined ||
			last.afterLeafId !== afterLeafId ||
			last.record.text !== record.text
		) {
			memory.pending.push({ afterLeafId, record });
		}
	}
}
/** The journal and tool-registry members guidance borrows; the host's full API satisfies these. */
export type GuidanceRegistry = ToolRegistry & Pick<ExtensionAPI, "appendEntry">;

export function createWindowGuidance(pi: GuidanceRegistry): WindowGuidance {
	let memoryByManager = new WeakMap<object, Map<string, MemoryEpoch>>();
	const epochs = createEpochCache<GuidanceEpoch>((ctx, identity, previous) =>
		scanGuidanceEpoch(
			ctx.sessionManager,
			identity,
			previous,
			memoryByManager.get(ctx.sessionManager),
		),
	);
	/**
	 * Delivering guidance from inside the request hook must persist before the request: a
	 * restart after a rollover with a provider summary block has to reuse these exact bytes —
	 * the leading system message is sent unchanged, and in-memory delivery state does not
	 * survive. On the fork, the provider-summary request runs this hook mid-compaction. That
	 * is safe twice over: the request that reached the rollover threshold already delivered
	 * this budget's text, so the summary request reuses it and writes nothing; and a
	 * compaction with a summary block keeps the previous guidance anchor, so even a budget
	 * change mid-compaction appends inside the epoch the next window still reads.
	 */
	const plan = (ctx: SessionContext, host: PolicyContext): GuidancePlan => {
		let epoch = epochs.read(ctx);
		pruneRetiredEpochs(memoryByManager, ctx.sessionManager, epoch.anchorKey);
		const key = budgetGuidanceKey(host);
		const tools = epoch.tools ?? activeGuidanceTools(pi);
		const desired = epoch.byBudget.get(key) ?? buildGuidance(host, tools);
		if (epoch.activeText !== desired) {
			const record: WindowGuidanceRecord = {
				version: recordVersion(tools),
				budgetKey: key,
				text: desired,
				tools,
			};
			const leafBefore = ctx.sessionManager.getLeafId();
			pi.appendEntry(WINDOW_GUIDANCE_TYPE, record);
			const leafAfter = ctx.sessionManager.getLeafId();
			const persistedEntry =
				leafAfter !== leafBefore ? sessionEntry(ctx.sessionManager, leafAfter) : undefined;
			const persisted =
				persistedEntry?.type === "custom" &&
				persistedEntry.customType === WINDOW_GUIDANCE_TYPE;
			recordMemoryEpoch(
				memoryByManager,
				ctx.sessionManager,
				epoch.anchorKey,
				record,
				persisted,
				leafBefore,
			);
			if (!persisted) {
				epochs.reset();
			}
			epoch = epochs.read(ctx);
		}
		return {
			anchorId: epoch.anchorId,
			firstPostAnchorId: epoch.firstPostAnchorId,
			leading: epoch.leadingText ?? desired,
			current: desired,
			updates: epoch.updates,
			delivered: new Set(epoch.byBudget.values()),
		};
	};
	return {
		resolve(ctx, host) {
			const epoch = epochs.read(ctx);
			const key = budgetGuidanceKey(host);
			const current =
				epoch.byBudget.get(key) ?? buildGuidance(host, epoch.tools ?? ALL_GUIDANCE_TOOLS);
			if (epoch.measuredUpdates === undefined || epoch.leadingText === undefined) {
				return { current };
			}
			const updates =
				epoch.activeText === current
					? epoch.updates
					: nextUpdates(epoch, undefined, current);
			return {
				current,
				locked: { leading: epoch.leadingText, updates, measured: epoch.measuredUpdates },
			};
		},
		leading(ctx, host) {
			const epoch = epochs.read(ctx);
			if (epoch.measuredUpdates !== undefined && epoch.leadingText !== undefined) {
				return epoch.leadingText;
			}
			const key = budgetGuidanceKey(host);
			return (
				epoch.byBudget.get(key) ??
				buildGuidance(host, epoch.tools ?? activeGuidanceTools(pi))
			);
		},
		plan,
		reset() {
			epochs.reset();
			memoryByManager = new WeakMap();
		},
	};
}
function writePosthorseSection(target: SystemPromptOptionsLike, text: string | undefined): void {
	if (text === undefined) {
		if (target.sections !== undefined) {
			Reflect.deleteProperty(target.sections, "posthorse");
		}
		return;
	}
	if (target.sections === undefined) {
		Reflect.set(target, "sections", { posthorse: text });
		return;
	}
	Reflect.set(target.sections, "posthorse", text);
}
const TOP_LEVEL_SECTION_OPEN = /^<([a-z][a-z0-9_-]*)>$/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;
const GUIDANCE_HEADING = "## Automatic context management (Posthorse)";

type TopLevelSectionMatch = {
	readonly start: number;
	readonly end: number;
	readonly section: string;
};
type SeededStripTargets = {
	readonly mode: "all" | "last";
	readonly expected: ReadonlySet<string>;
};

function normalizeLineEndings(text: string): string {
	return text.replaceAll("\r\n", "\n");
}
function blankSeparatorBefore(text: string, index: number): number {
	if (index >= 4 && text.slice(index - 4, index) === "\r\n\r\n") {
		return 4;
	}
	if (
		index >= 3 &&
		(text.slice(index - 3, index) === "\r\n\n" || text.slice(index - 3, index) === "\n\r\n")
	) {
		return 3;
	}
	return index >= 2 && text.slice(index - 2, index) === "\n\n" ? 2 : 0;
}
function blankSeparatorAfter(text: string, index: number): number {
	if (text.startsWith("\r\n\r\n", index)) {
		return 4;
	}
	if (text.startsWith("\r\n\n", index) || text.startsWith("\n\r\n", index)) {
		return 3;
	}
	return text.startsWith("\n\n", index) ? 2 : 0;
}
function trailingNewlineAtEnd(text: string, index: number): number {
	const rest = text.slice(index);
	return rest === "\n" || rest === "\r\n" ? rest.length : 0;
}
function isTopLevelSectionEnd(text: string, index: number): boolean {
	return (
		index === text.length ||
		blankSeparatorAfter(text, index) > 0 ||
		trailingNewlineAtEnd(text, index) > 0
	);
}
function nextLineBreak(
	text: string,
	cursor: number,
): {
	readonly line: string;
	readonly lineEnd: number;
	readonly next: number;
	readonly hasNewline: boolean;
} {
	const nl = text.indexOf("\n", cursor);
	if (nl === -1) {
		return {
			line: text.slice(cursor),
			lineEnd: text.length,
			next: text.length,
			hasNewline: false,
		};
	}
	const lineEnd = nl > cursor && text[nl - 1] === "\r" ? nl - 1 : nl;
	return { line: text.slice(cursor, lineEnd), lineEnd, next: nl + 1, hasNewline: true };
}
function isClosingFence(line: string, ch: string, minLen: number): boolean {
	let start = 0;
	while (start < 3 && line[start] === " ") {
		start++;
	}
	if (line.length - start < minLen) {
		return false;
	}
	for (let index = start; index < line.length; index++) {
		if (line[index] !== ch) {
			return false;
		}
	}
	return true;
}
function findFenceClose(text: string, marker: string, from: number): number {
	let cursor = from;
	const ch = marker[0] ?? "`";
	const minLen = marker.length;
	while (cursor < text.length) {
		const { line, next, hasNewline } = nextLineBreak(text, cursor);
		if (isClosingFence(line.trimEnd(), ch, minLen)) {
			return next;
		}
		if (!hasNewline) {
			break;
		}
		cursor = next;
	}
	return -1;
}
function findSectionClose(text: string, tag: string, from: number): number {
	const openLine = `<${tag}>`;
	const closeLine = `</${tag}>`;
	let depth = 1;
	let cursor = from;
	while (cursor < text.length) {
		const { line, lineEnd, next, hasNewline } = nextLineBreak(text, cursor);
		const fence = FENCE_OPEN.exec(line)?.[1];
		const fenceClose =
			fence === undefined || !hasNewline ? -1 : findFenceClose(text, fence, next);
		if (fenceClose !== -1) {
			cursor = fenceClose;
			continue;
		}
		if (line === openLine) {
			depth += 1;
		} else if (line === closeLine) {
			depth -= 1;
			if (depth === 0) {
				if (isTopLevelSectionEnd(text, lineEnd)) {
					return lineEnd;
				}
				depth = 1;
			}
		}
		if (!hasNewline) {
			break;
		}
		cursor = next;
	}
	return -1;
}
function matchPosthorseBlock(
	text: string,
	cursor: number,
	bodyStart: number,
	matchesSection: (section: string, firstLine: string) => boolean,
): { readonly next: number; readonly match?: TopLevelSectionMatch } | undefined {
	const closeEnd = findSectionClose(text, "posthorse", bodyStart);
	if (closeEnd === -1) {
		return undefined;
	}
	const afterSep = blankSeparatorAfter(text, closeEnd);
	const trailingEof = afterSep > 0 ? 0 : trailingNewlineAtEnd(text, closeEnd);
	const next = closeEnd + afterSep + trailingEof;
	const section = text.slice(cursor, closeEnd);
	if (!matchesSection(section, nextLineBreak(text, bodyStart).line)) {
		return { next };
	}
	return { next, match: { start: cursor, end: closeEnd, section } };
}
function findTopLevelPosthorseSections(
	text: string,
	matchesSection: (section: string, firstLine: string) => boolean,
): TopLevelSectionMatch[] {
	let cursor = 0;
	const matches: TopLevelSectionMatch[] = [];
	while (cursor < text.length) {
		const { line, next, hasNewline } = nextLineBreak(text, cursor);
		if (!hasNewline) {
			break;
		}
		const fence = FENCE_OPEN.exec(line)?.[1];
		const fenceClose = fence === undefined ? -1 : findFenceClose(text, fence, next);
		if (fenceClose !== -1) {
			cursor = fenceClose;
			continue;
		}
		const atBlockStart = cursor === 0 || blankSeparatorBefore(text, cursor) > 0;
		const tag = atBlockStart ? TOP_LEVEL_SECTION_OPEN.exec(line)?.[1] : undefined;
		if (tag === "posthorse") {
			const result = matchPosthorseBlock(text, cursor, next, matchesSection);
			if (result !== undefined) {
				if (result.match !== undefined) {
					matches.push(result.match);
				}
				cursor = result.next;
				continue;
			}
		} else if (tag !== undefined) {
			const closeEnd = findSectionClose(text, tag, next);
			if (closeEnd !== -1) {
				cursor =
					closeEnd +
					blankSeparatorAfter(text, closeEnd) +
					trailingNewlineAtEnd(text, closeEnd);
				continue;
			}
		}
		cursor = next;
	}
	return matches;
}
function removeSectionMatches(text: string, matches: readonly TopLevelSectionMatch[]): string {
	let result = text;
	for (let index = matches.length - 1; index >= 0; index--) {
		const match = matches[index];
		if (match === undefined) {
			continue;
		}
		const beforeSep = blankSeparatorBefore(result, match.start);
		const removeStart = match.start - beforeSep;
		let removeEnd = match.end;
		if (removeStart === 0) {
			const afterSep = blankSeparatorAfter(result, match.end);
			const trailingEof = afterSep > 0 ? 0 : trailingNewlineAtEnd(result, match.end);
			removeEnd = match.end + afterSep + trailingEof;
		}
		result = result.slice(0, removeStart) + result.slice(removeEnd);
	}
	return result;
}
function stripSeededSections(forced: string, targets: SeededStripTargets): string {
	const matches = findTopLevelPosthorseSections(forced, (section) =>
		targets.expected.has(normalizeLineEndings(section)),
	);
	if (matches.length === 0) {
		return forced;
	}
	if (targets.mode === "last") {
		const last = matches.at(-1);
		return last === undefined ? forced : removeSectionMatches(forced, [last]);
	}
	return removeSectionMatches(forced, matches);
}
function preForcedStripTargets(
	forcedPrompt: string | undefined,
	replayBody: string | undefined,
): SeededStripTargets | undefined {
	if (forcedPrompt === undefined) {
		return undefined;
	}
	const replayNormalized =
		replayBody === undefined
			? undefined
			: normalizeLineEndings(wrapGuidanceSection(replayBody));
	const matches = findTopLevelPosthorseSections(
		forcedPrompt,
		(section, firstLine) =>
			firstLine === GUIDANCE_HEADING ||
			(replayNormalized !== undefined && normalizeLineEndings(section) === replayNormalized),
	);
	if (matches.length === 0) {
		return undefined;
	}
	return {
		mode: "all",
		expected: new Set(matches.map((match) => normalizeLineEndings(match.section))),
	};
}
function isForcedStart(entry: EntryLike): boolean {
	return entry.type === "custom" && entry.customType === FORCED_START_TYPE;
}
function awaitsFirstUnforcedPrompt(ctx: ExtensionContext): boolean {
	const branch = sessionBranchMetadata(ctx.sessionManager);
	return (
		branch.some(isForcedStart) &&
		!branch.some(
			(entry) =>
				entry.message?.role === "system" &&
				isRecord(entry.message.sections) &&
				entry.message.sections.posthorse === null,
		)
	);
}
function projectedSessionMessages(ctx: ExtensionContext, projection: ProjectionCache | undefined) {
	return projection === undefined
		? sessionMessages(ctx.sessionManager)
		: projection.read(ctx).messages;
}
/** Undefined means no structured system message; null means one exists without a live seed. */
function latestPosthorseSection(messages: TranscriptMessages): string | null | undefined {
	let fallback: null | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "system" || !("sections" in message) || !isRecord(message.sections)) {
			continue;
		}
		fallback = null;
		if (Object.hasOwn(message.sections, "posthorse")) {
			// A null patch deletes the section. Never fall back to an older seed.
			const value = message.sections.posthorse;
			return typeof value === "string" ? value : null;
		}
	}
	return fallback;
}
function runStartGuidanceBody(
	ctx: ExtensionContext,
	policy: SnapshotReader,
	windowGuidance: WindowGuidance,
	{
		replayOnly = false,
		projection,
	}: {
		readonly replayOnly?: boolean;
		readonly projection?: ProjectionCache | undefined;
	} = {},
): string | undefined {
	const messages = projectedSessionMessages(ctx, projection);
	const existing = latestPosthorseSection(messages);
	if (replayOnly) {
		return typeof existing === "string" ? unwrapGuidanceSection(existing) : undefined;
	}
	if (
		existing === null &&
		messages.some((message) => message.role === "assistant") &&
		!awaitsFirstUnforcedPrompt(ctx)
	) {
		return undefined;
	}
	return windowGuidance.leading(ctx, policy(ctx));
}
function isPreviewContext(value: unknown): value is Readonly<ExtensionContext> {
	return (
		isRecord(value) &&
		isRecord(value.sessionManager) &&
		typeof value.getContextUsage === "function" &&
		typeof value.getSystemPrompt === "function"
	);
}
function unsetPreviewSections(value: unknown): Readonly<Record<string, unknown>> | undefined {
	if (!isRecord(value) || Object.hasOwn(value, "posthorse")) {
		return undefined;
	}
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null ? value : undefined;
}
function syncLeadingSection(options: SystemPromptOptionsLike | undefined, leading: string): void {
	if (options !== undefined && options.sections?.posthorse !== leading) {
		Reflect.set(options, "sections", { ...options.sections, posthorse: leading });
	}
}
function applyGuidancePlacement(
	input: readonly BorrowedMessage[],
	head: number,
	pruned: BorrowedMessage[] | undefined,
	placement: GuidancePlacement,
) {
	const system = input[head];
	if (system?.role !== "system") {
		return;
	}
	const wrapped = wrapGuidanceSection(placement.leading);
	const replaceHead = system.sections?.posthorse !== wrapped;
	if (!replaceHead && pruned === undefined && placement.insertions.length === 0) {
		return;
	}
	const messages = pruned ?? input.slice();
	if (replaceHead) {
		messages[head] = { ...system, sections: { ...system.sections, posthorse: wrapped } };
	}
	const minAt = head + 1;
	let offset = 0;
	for (const item of placement.insertions) {
		messages.splice(Math.max(minAt, item.at) + offset, 0, guidanceUpdateMessage(item.text));
		offset += 1;
	}
	return { messages };
}
export function registerGuidance(
	pi: Pick<ExtensionAPI, "on" | "events" | "appendEntry">,
	policy: SnapshotReader,
	windowGuidance: WindowGuidance,
	projection?: ProjectionCache,
): void {
	let promptOptions: SystemPromptOptionsLike | undefined;
	let promptSessionManager: object | undefined;
	let seededStripTargets: SeededStripTargets | undefined;
	const clearPromptState = (): void => {
		promptOptions = undefined;
		promptSessionManager = undefined;
		seededStripTargets = undefined;
	};
	pi.events.on("system-prompt:preview-sections", (payload) => {
		if (!isRecord(payload) || !isPreviewContext(payload.ctx) || isToolOnlyHost(payload.ctx)) {
			return;
		}
		const sections = unsetPreviewSections(payload.sections);
		if (sections === undefined) {
			return;
		}
		const body = runStartGuidanceBody(payload.ctx, policy, windowGuidance, { projection });
		if (body !== undefined && body !== "") {
			Reflect.set(sections, "posthorse", body);
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		clearPromptState();
		if (isToolOnlyHost(ctx)) {
			return;
		}
		const options: SystemPromptOptionsLike = event.systemPromptOptions;
		promptOptions = options;
		promptSessionManager = ctx.sessionManager;
		const forced = options.forceSystemPrompt !== undefined;
		// Pi still diffs structured sections when the request uses forced text.
		const body = runStartGuidanceBody(ctx, policy, windowGuidance, {
			replayOnly: forced,
			projection,
		});
		if (forced && body === undefined) {
			// Pi journals structured sections, but not the forced request text or its origin.
			const established = sessionBranchMetadata(ctx.sessionManager).some(
				(entry) => entry.message?.role === "assistant" || isForcedStart(entry),
			);
			if (!established) {
				pi.appendEntry(FORCED_START_TYPE);
			}
		} else {
			writePosthorseSection(options, body);
		}
		if (forced) {
			seededStripTargets = preForcedStripTargets(options.forceSystemPrompt, body);
		} else {
			seededStripTargets =
				body === undefined
					? undefined
					: {
							mode: "last",
							expected: new Set([normalizeLineEndings(wrapGuidanceSection(body))]),
						};
		}
	});

	pi.on("session_start", clearPromptState);
	pi.on("session_tree", clearPromptState);
	pi.on("agent_settled", clearPromptState);
	onReadOnlyContext(pi, (event, ctx) => {
		if (isToolOnlyHost(ctx)) {
			return;
		}
		const head = event.messages.findIndex((message) => message.role === "system");
		const system = event.messages[head];
		if (system?.role !== "system") {
			return;
		}
		const plan = windowGuidance.plan(ctx, policy(ctx));
		const activePromptOptions =
			promptSessionManager === ctx.sessionManager ? promptOptions : undefined;
		if (activePromptOptions?.forceSystemPrompt !== undefined) {
			if (seededStripTargets !== undefined) {
				const stripped = stripSeededSections(
					activePromptOptions.forceSystemPrompt,
					seededStripTargets,
				);
				if (stripped !== activePromptOptions.forceSystemPrompt) {
					Reflect.set(activePromptOptions, "forceSystemPrompt", stripped);
				}
			}
			// ponytail: Pi applies forced prompts after this hook; keep request-local guidance
			// until the host projects forced text before context_with_system.
			// After a compaction a second system message (the tool update) can follow the first.
			const conversation = event.messages.findIndex((message) => message.role !== "system");
			const messages = event.messages.toSpliced(
				conversation === -1 ? event.messages.length : conversation,
				0,
				{
					role: "custom",
					customType: "posthorse-guidance",
					content: plan.current,
					display: false,
					timestamp: 0,
				},
			);
			return { messages };
		}
		const pruned = pruneReplayedGuidancePatches(event.messages, system, plan);
		const placement = resolveGuidancePlacement(pruned ?? event.messages, ctx, plan, projection);
		syncLeadingSection(activePromptOptions, placement.leading);
		return applyGuidancePlacement(event.messages, head, pruned, placement);
	});
}
