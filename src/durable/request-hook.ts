import type { Message } from "@earendil-works/pi-ai";
import type {
	ContextEdit,
	Cursor,
	EntryId,
	EntryRecord,
	HookApi,
	HookRegistration,
} from "@earendil-works/pi-durable";
import { BoundedCache } from "../bounded-cache.ts";
import {
	AUTO_HANDOFF_PREFIX,
	automaticHandoffCap,
	isRecord,
	optionalString,
	safeJsonStringify,
	stripDurableSummaryEnvelope,
} from "../core-contracts.ts";
import type { NegotiatedPosthorseComposition } from "../peer-contract.ts";
import { hasStoredProviderSummary, storedProviderSummary } from "./host.ts";
import {
	buildDurableRecoveryRecord,
	isAbortError,
	loadNotesIndexSnapshot,
	resolveRecoveryComposition,
	shouldInterceptCompaction,
	type DurableBeforeCompactOptions,
	type RecoveryComposition,
} from "./recovery.ts";
import {
	POSTHORSE_REMINDER_ENTRY_KIND,
	POSTHORSE_SOFT_REMINDER_KEY_PREFIX,
	hostSoftReminderConfigured,
	hostSoftReminderKey,
	pendingSoftReminderText,
} from "./reminder.ts";
import { messageText } from "./tool-support.ts";
import type {
	DurableMessage,
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurablePrimitives,
	RoamInputHelpers,
} from "./types.ts";

const SCAN_PAGE_SIZE = 128;
const DELTA_PAGE_SIZE = 16;
const MAX_CACHED_RECOVERIES = 64;
const EXCLUDED_STOP_REASONS = new Set(["aborted", "error", "deferred"]);
const STAND_IN_PREFIX = "Summary of the earlier conversation:\n\n";
const STAND_IN_UNAVAILABLE =
	"The earlier conversation was summarized. Its summary is not available to this model.";

type CachedProviderRecovery = {
	readonly summary: string;
	readonly retainedNonSystemCount: number;
	readonly timestamp: number;
};

type ConsumedReminderState = {
	readonly key: string;
	readonly requestHeadFingerprint: string;
	readonly lastScannedEntryId: EntryId;
	readonly lastScannedEntryFingerprint: string;
};

type ConversationRecoveryState =
	| {
			readonly kind: "inject";
			readonly headId: EntryId;
			readonly headFingerprint: string;
			readonly requestHeadFingerprint: string;
			readonly editFingerprint: string;
			readonly compositionFingerprint: string;
			readonly summary: string;
			readonly retainedNonSystemCount: number;
			readonly timestamp: number;
			readonly lastScannedEntryId: EntryId;
			readonly lastScannedEntryFingerprint: string;
	  }
	| {
			readonly kind: "skip" | "unsupported";
			readonly headId: EntryId;
			readonly headFingerprint: string;
			readonly requestHeadFingerprint: string;
			readonly lastScannedEntryId: EntryId;
			readonly lastScannedEntryFingerprint: string;
	  };

function entryFingerprint(entry: EntryRecord): string {
	return safeJsonStringify([
		entry.id,
		entry.kind,
		entry.head ?? null,
		entry.data ?? null,
		entry.model ?? null,
		entry.edits ?? null,
	]);
}

function requestHeadFingerprint(messages: readonly Message[]): string {
	const first = messages[0];
	if (first?.role === "system") {
		const providerSummary: unknown = Reflect.get(first, "providerSummary");
		if (isRecord(providerSummary)) {
			return `ps:${safeJsonStringify(providerSummary)}`;
		}
	}
	for (const message of messages) {
		if (message.role === "system") {
			continue;
		}
		return `m:${message.role}:${String(message.timestamp)}:${messageText(message.content)}`;
	}
	return "empty";
}

function isStandInOrNativeSummaryMessage(message: DurableMessage | undefined): boolean {
	if (message?.role !== "user") {
		return false;
	}
	const text = messageText(message.content).trimStart();
	return (
		text.startsWith(STAND_IN_PREFIX) ||
		text === STAND_IN_UNAVAILABLE ||
		stripDurableSummaryEnvelope(text).wrapped
	);
}

function hasLeadingCompactionSummaryMessage(messages: readonly Message[]): boolean {
	for (const message of messages) {
		if (message.role === "system") {
			continue;
		}
		return isStandInOrNativeSummaryMessage(message);
	}
	return false;
}

function needsCompanionRecovery(messages: readonly Message[]): boolean {
	const first = messages[0];
	return (
		(first?.role === "system" && isRecord(Reflect.get(first, "providerSummary"))) ||
		hasLeadingCompactionSummaryMessage(messages)
	);
}

function compactionReasonOf(entry: EntryRecord): "manual" | "threshold" | "overflow" | undefined {
	if (!isRecord(entry.data)) {
		return undefined;
	}
	const reason = entry.data.reason;
	return reason === "manual" || reason === "threshold" || reason === "overflow"
		? reason
		: undefined;
}

type LatestHeadScan = {
	readonly head: EntryRecord;
	readonly postHeadEditEntries: readonly EntryRecord[];
	readonly tipId: EntryId;
	readonly tipFingerprint: string;
};

async function findLatestHeadMarker(
	api: HookApi,
	context: PosthorseContext,
): Promise<LatestHeadScan | undefined> {
	const postHeadEditEntries: EntryRecord[] = [];
	let tipEntry: EntryRecord | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries({ order: "descending" }, SCAN_PAGE_SIZE, cursor, context);
		for (const entry of page.items) {
			tipEntry ??= entry;
			if (entry.head !== undefined) {
				return {
					head: entry,
					postHeadEditEntries: postHeadEditEntries.reverse(),
					tipId: tipEntry.id,
					tipFingerprint: entryFingerprint(tipEntry),
				};
			}
			if (entry.edits !== undefined && entry.edits.length > 0) {
				postHeadEditEntries.push(entry);
			}
		}
		if (page.next === undefined) {
			return undefined;
		}
		cursor = page.next;
	}
}

type DeltaScanResult =
	| { readonly kind: "unchanged"; readonly tipId: EntryId; readonly tipFingerprint: string }
	| { readonly kind: "rescan" };

function hasHeadAffectingEdit(entry: EntryRecord, headId: EntryId): boolean {
	return entry.edits?.some((edit) => edit.target <= headId) === true;
}

function hasExactTargetEdit(entry: EntryRecord, targetId: EntryId): boolean {
	return entry.edits?.some((edit) => edit.target === targetId) === true;
}

function latestEditForTarget(
	entries: readonly EntryRecord[],
	targetId: EntryId,
): ContextEdit | undefined {
	let found: ContextEdit | undefined;
	for (const entry of entries) {
		for (const edit of entry.edits ?? []) {
			if (edit.target === targetId) {
				found = edit;
			}
		}
	}
	return found;
}

async function scanEntriesDeltaSince(
	api: HookApi,
	checkpoint: {
		readonly lastScannedEntryId: EntryId;
		readonly lastScannedEntryFingerprint: string;
	},
	invalidates: (entry: EntryRecord) => boolean,
	context: PosthorseContext,
): Promise<DeltaScanResult> {
	let tipEntry: EntryRecord | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries({ order: "descending" }, DELTA_PAGE_SIZE, cursor, context);
		if (page.items.length === 0) {
			return { kind: "rescan" };
		}
		for (const entry of page.items) {
			if (tipEntry === undefined) {
				tipEntry = entry;
				if (tipEntry.id < checkpoint.lastScannedEntryId) {
					return { kind: "rescan" };
				}
			}
			if (entry.id === checkpoint.lastScannedEntryId) {
				return entryFingerprint(entry) === checkpoint.lastScannedEntryFingerprint
					? {
							kind: "unchanged",
							tipId: tipEntry.id,
							tipFingerprint: entryFingerprint(tipEntry),
						}
					: { kind: "rescan" };
			}
			if (entry.id < checkpoint.lastScannedEntryId || invalidates(entry)) {
				return { kind: "rescan" };
			}
		}
		if (page.next === undefined) {
			return { kind: "rescan" };
		}
		cursor = page.next;
	}
}

function scanDeltaSince(
	api: HookApi,
	cached: ConversationRecoveryState,
	context: PosthorseContext,
): Promise<DeltaScanResult> {
	return scanEntriesDeltaSince(
		api,
		cached,
		(entry) =>
			entry.head !== undefined ||
			(cached.kind === "inject" && hasHeadAffectingEdit(entry, cached.headId)) ||
			(cached.kind === "skip" && hasExactTargetEdit(entry, cached.headId)),
		context,
	);
}

function activeHeadEditFingerprint(
	postHeadEditEntries: readonly EntryRecord[],
	headId: EntryId,
): string {
	const parts: string[] = [];
	for (const entry of postHeadEditEntries) {
		for (const edit of entry.edits ?? []) {
			if (edit.target <= headId) {
				parts.push(`${String(entry.id)}:${String(edit.target)}:${edit.action}`);
			}
		}
	}
	return parts.join("|");
}

function applyEntryContribution(
	entry: EntryRecord,
	edit: ContextEdit | undefined,
): readonly DurableMessage[] {
	if (edit?.action === "omit") {
		return [];
	}
	const raw = edit?.action === "replace" ? edit.messages : (entry.model ?? []);
	return raw.filter(
		(message) => message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason),
	);
}

function orderedEditEntries(groups: readonly (readonly EntryRecord[])[]): readonly EntryRecord[] {
	const byId = new Map<EntryId, EntryRecord>();
	for (const group of groups) {
		for (const entry of group) {
			if (entry.edits !== undefined && entry.edits.length > 0 && !byId.has(entry.id)) {
				byId.set(entry.id, entry);
			}
		}
	}
	return [...byId.values()].toSorted((left, right) => left.id - right.id);
}

function collectEdits(groups: readonly (readonly EntryRecord[])[]): Map<EntryId, ContextEdit> {
	const edits = new Map<EntryId, ContextEdit>();
	for (const entry of orderedEditEntries(groups)) {
		for (const edit of entry.edits ?? []) {
			edits.set(edit.target, edit);
		}
	}
	return edits;
}

function assistantToolCallIds(
	message: Extract<DurableMessage, { role: "assistant" }>,
): readonly string[] {
	if (!Array.isArray(message.content)) {
		return [];
	}
	const ids: string[] = [];
	for (const block of message.content) {
		if (block.type === "toolCall" && block.id !== "") {
			ids.push(block.id);
		}
	}
	return ids;
}

/**
 * Match Durable's `orderToolResults()` pairing semantics on compacted messages:
 * drop orphan and duplicate `toolResult` messages (for example after an assistant
 * `toolCall` entry is omitted by a `ContextEdit`) without fabricating missing-result errors.
 */
function pairCompactedToolResults(messages: readonly DurableMessage[]): readonly DurableMessage[] {
	const paired: DurableMessage[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message === undefined || message.role === "toolResult") {
			continue;
		}
		paired.push(message);
		if (message.role !== "assistant") {
			continue;
		}
		const callIds = assistantToolCallIds(message);
		if (callIds.length === 0) {
			continue;
		}
		const results = new Map<string, DurableMessage>();
		for (
			let next = index + 1;
			next < messages.length && messages[next]?.role !== "assistant";
			next++
		) {
			const candidate = messages[next];
			if (candidate?.role === "toolResult" && !results.has(candidate.toolCallId)) {
				results.set(candidate.toolCallId, candidate);
			}
		}
		for (const callId of callIds) {
			const matched = results.get(callId);
			if (matched !== undefined) {
				paired.push(matched);
			}
		}
	}
	return paired;
}

/**
 * Walk the active window immediately preceding `head` in Durable's exact head-pointer semantics:
 * when a prior head marker (`pi.compaction` / `pi.reset`) is encountered, continue walking back
 * to `prior.head` so entries from its retained tail that are now leaving active context are kept,
 * while ignoring nested older head markers and stopping before `prior.head`.
 */
async function scanActiveCompactionWindow(
	api: HookApi,
	head: EntryRecord & { readonly head: EntryId },
	context: PosthorseContext,
): Promise<{
	readonly compacted: readonly EntryRecord[];
	readonly retained: readonly EntryRecord[];
	readonly editCarriers: readonly EntryRecord[];
}> {
	const compactedReversed: EntryRecord[] = [];
	const retainedReversed: EntryRecord[] = [];
	const editCarriers: EntryRecord[] = [];
	let priorFirstKept: EntryId | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries({ order: "descending" }, SCAN_PAGE_SIZE, cursor, context);
		for (const entry of page.items) {
			if (entry.id >= head.id) {
				continue;
			}
			if (priorFirstKept !== undefined && entry.id < priorFirstKept) {
				return {
					compacted: compactedReversed.reverse(),
					retained: retainedReversed.reverse(),
					editCarriers,
				};
			}
			if (entry.head !== undefined) {
				if (priorFirstKept === undefined) {
					priorFirstKept = entry.head;
					compactedReversed.push(entry);
				} else if (entry.edits !== undefined && entry.edits.length > 0) {
					// Match Durable's deriveRange: edits on intermediate older head markers still apply.
					editCarriers.push(entry);
				}
				continue;
			}
			if (entry.id >= head.head) {
				retainedReversed.push(entry);
			} else {
				compactedReversed.push(entry);
			}
		}
		if (page.next === undefined) {
			return {
				compacted: compactedReversed.reverse(),
				retained: retainedReversed.reverse(),
				editCarriers,
			};
		}
		cursor = page.next;
	}
}

function toolCallCount(message: DurableMessage): number {
	if (message.role !== "assistant" || !Array.isArray(message.content)) {
		return 0;
	}
	let calls = 0;
	for (const block of message.content) {
		if (block.type === "toolCall") {
			calls += 1;
		}
	}
	return calls;
}

/**
 * Count retained non-system messages matching Durable's `orderToolResults()`:
 * orphan/duplicate `toolResult` messages are dropped and each assistant `toolCall`
 * always yields one paired `toolResult` message (matched or synthesized).
 */
function countNonSystemMessages(
	entries: readonly EntryRecord[],
	edits: ReadonlyMap<EntryId, ContextEdit>,
): number {
	let count = 0;
	for (const entry of entries) {
		for (const message of applyEntryContribution(entry, edits.get(entry.id))) {
			if (message.role === "system" || message.role === "toolResult") {
				continue;
			}
			count += 1 + toolCallCount(message);
		}
	}
	return count;
}

function recoveryTimestamp(head: EntryRecord, fallback: number): number {
	const summary = storedProviderSummary(head);
	if (summary !== undefined) {
		if (summary.boundary.timestamp > 0) {
			return summary.boundary.timestamp;
		}
		const leadTimestamp = summary.messages[0]?.timestamp;
		if (leadTimestamp !== undefined && leadTimestamp > 0) {
			return leadTimestamp;
		}
	}
	const modelTimestamp = head.model?.[0]?.timestamp;
	return modelTimestamp !== undefined && modelTimestamp > 0 ? modelTimestamp : fallback;
}

function findProviderSummaryBoundary(messages: readonly Message[]): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (
			message?.role === "system" &&
			Reflect.get(message, "providerSummaryBoundary") === true
		) {
			return index;
		}
	}
	return -1;
}

function skipLeadingSystemAndStandIn(messages: readonly Message[]): number {
	let index = 0;
	while (index < messages.length && messages[index]?.role === "system") {
		index += 1;
	}
	const first = messages[0];
	const hasDirectBlock =
		first?.role === "system" && isRecord(Reflect.get(first, "providerSummary"));
	if (!hasDirectBlock && isStandInOrNativeSummaryMessage(messages[index])) {
		index += 1;
	}
	return index;
}

function advancePastToolResults(messages: readonly Message[], start: number): number {
	let index = start;
	for (;;) {
		let probe = index;
		while (probe < messages.length && messages[probe]?.role === "system") {
			probe += 1;
		}
		if (messages[probe]?.role !== "toolResult") {
			return index;
		}
		index = probe + 1;
		while (index < messages.length && messages[index]?.role === "toolResult") {
			index += 1;
		}
	}
}

function recoveryInsertionIndex(
	messages: readonly Message[],
	retainedNonSystemCount: number,
): number {
	const boundary = findProviderSummaryBoundary(messages);
	if (boundary >= 0) {
		return advancePastToolResults(messages, boundary + 1);
	}
	let index = skipLeadingSystemAndStandIn(messages);
	let skipped = 0;
	while (index < messages.length && skipped < retainedNonSystemCount) {
		if (messages[index]?.role !== "system") {
			skipped += 1;
		}
		index += 1;
	}
	return advancePastToolResults(messages, index);
}

async function buildCachedProviderRecovery(
	head: EntryRecord & { readonly head: EntryId },
	postHeadEditEntries: readonly EntryRecord[],
	api: HookApi,
	env: ProviderRecoveryEnv,
	composition: RecoveryComposition,
	context: PosthorseContext,
): Promise<CachedProviderRecovery> {
	const [window, notesIndex] = await Promise.all([
		scanActiveCompactionWindow(api, head, context),
		composition.notesAvailable && env.negotiated.registerNotesTool
			? loadNotesIndexSnapshot(api, env.docs, head.head, context)
			: Promise.resolve(undefined),
	]);
	const { compacted: compactedEntries, retained: retainedEntries, editCarriers } = window;
	const editGroups = [
		compactedEntries,
		retainedEntries,
		editCarriers,
		[head],
		postHeadEditEntries,
	];
	const edits = collectEdits(editGroups);
	const postCutEdits = orderedEditEntries([
		retainedEntries,
		editCarriers,
		[head],
		postHeadEditEntries,
	]);
	const compactedMessages = pairCompactedToolResults(
		compactedEntries.flatMap((entry) => applyEntryContribution(entry, edits.get(entry.id))),
	);
	const summary = buildDurableRecoveryRecord({
		messages: compactedMessages,
		entries: compactedEntries,
		postCutEntries: postCutEdits,
		notesIndex,
		...(composition.notesAvailable
			? {
					notesToolName: env.negotiated.notesToolName,
					notesToolStatus: composition.notesToolStatus,
				}
			: {}),
		historyPointer: composition.historyPointer,
		historyAvailable: composition.historyAvailable,
		hostKind: env.negotiated.hostKind,
		roamInputHelpers: env.roamInputHelpers,
		maxChars: automaticHandoffCap(composition.contextWindow),
	});
	return {
		summary,
		retainedNonSystemCount: countNonSystemMessages(retainedEntries, edits),
		timestamp: recoveryTimestamp(head, api.now()),
	};
}

function scanReminderDeltaSince(
	api: HookApi,
	checkpoint: ConsumedReminderState,
	context: PosthorseContext,
): Promise<DeltaScanResult> {
	return scanEntriesDeltaSince(
		api,
		checkpoint,
		(entry) => entry.kind === POSTHORSE_REMINDER_ENTRY_KIND || entry.head !== undefined,
		context,
	);
}

type ProviderIdentityState = { readonly sessionId?: string };

function createProviderIdentityDoc(primitives: PosthorseDurablePrimitives) {
	return primitives.defineDoc<ProviderIdentityState>({
		kind: "pi.provider",
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({}),
		checkpointWhen: () => true,
	});
}

async function conversationCacheKey(
	providerDoc: ReturnType<typeof createProviderIdentityDoc>,
	api: HookApi,
	context: PosthorseContext,
): Promise<string | undefined> {
	try {
		const state = await api.snapshot(providerDoc, api.conversationId, context);
		const sessionId = isRecord(state) ? optionalString(state.sessionId) : undefined;
		return sessionId !== undefined && sessionId !== ""
			? `${String(api.conversationId)}\0${sessionId}`
			: undefined;
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		return undefined;
	}
}

type ProviderRecoveryEnv = {
	readonly docs: PosthorseDurableNoteDocs;
	readonly providerDoc: ReturnType<typeof createProviderIdentityDoc>;
	readonly negotiated: NegotiatedPosthorseComposition;
	readonly roamInputHelpers: RoamInputHelpers | undefined;
	readonly cache: BoundedCache<string, ConversationRecoveryState>;
	readonly consumedReminders: BoundedCache<string, ConsumedReminderState>;
};

function spliceCompanionRecovery(
	messages: readonly Message[],
	recovery: CachedProviderRecovery,
): readonly Message[] {
	const insertAt = recoveryInsertionIndex(messages, recovery.retainedNonSystemCount);
	return messages.toSpliced(insertAt, 0, {
		role: "user",
		content: [{ type: "text", text: recovery.summary }],
		timestamp: recovery.timestamp,
	});
}

function compositionFingerprint(composition: RecoveryComposition): string {
	return [
		composition.notesAvailable ? "1" : "0",
		composition.notesToolStatus,
		composition.historyAvailable ? "1" : "0",
		composition.historyPointer,
		String(automaticHandoffCap(composition.contextWindow)),
	].join("\0");
}

async function resolveIncrementalCacheHit(
	messages: readonly Message[],
	api: HookApi,
	env: ProviderRecoveryEnv,
	lookup: {
		readonly convKey: string;
		readonly reqHeadFp: string;
		readonly cached: ConversationRecoveryState;
	},
	loadComposition: () => Promise<RecoveryComposition | undefined>,
	context: PosthorseContext,
): Promise<readonly Message[] | undefined> {
	const { convKey, reqHeadFp, cached } = lookup;
	if (cached.requestHeadFingerprint !== reqHeadFp) {
		return undefined;
	}
	const delta = await scanDeltaSince(api, cached, context);
	if (delta.kind === "rescan") {
		return undefined;
	}
	const refresh = () => {
		env.cache.set(convKey, {
			...cached,
			lastScannedEntryId: delta.tipId,
			lastScannedEntryFingerprint: delta.tipFingerprint,
		});
	};
	if (cached.kind === "skip") {
		refresh();
		return messages;
	}
	const composition = await loadComposition();
	if (composition === undefined || composition.budget.state === "unsupported") {
		refresh();
		return messages;
	}
	if (
		cached.kind !== "inject" ||
		compositionFingerprint(composition) !== cached.compositionFingerprint
	) {
		return undefined;
	}
	refresh();
	return spliceCompanionRecovery(messages, cached);
}

function hasPosthorseRecoveryHead(head: EntryRecord, headEdit: ContextEdit | undefined): boolean {
	if (hasStoredProviderSummary(head)) {
		return false;
	}
	const firstUser = applyEntryContribution(head, headEdit).find(
		(message) => message.role === "user",
	);
	if (firstUser === undefined) {
		return false;
	}
	const unwrapped = stripDurableSummaryEnvelope(messageText(firstUser.content).trimStart()).body;
	return unwrapped.trimStart().startsWith(AUTO_HANDOFF_PREFIX);
}

function isInterceptableCompactionHead(
	head: EntryRecord,
	headEdit: ContextEdit | undefined,
	negotiated: NegotiatedPosthorseComposition,
): head is EntryRecord & { readonly head: EntryId } {
	if (head.head === undefined || head.kind !== "pi.compaction") {
		return false;
	}
	const reason = compactionReasonOf(head);
	if (reason === undefined || !shouldInterceptCompaction(reason, negotiated)) {
		return false;
	}
	return !hasPosthorseRecoveryHead(head, headEdit);
}

function matchesCachedInjection(
	cached: ConversationRecoveryState | undefined,
	expected: {
		readonly headId: EntryId;
		readonly headFingerprint: string;
		readonly requestHeadFingerprint: string;
		readonly editFingerprint: string;
		readonly compositionFingerprint: string;
	},
): cached is Extract<ConversationRecoveryState, { readonly kind: "inject" }> {
	return (
		cached?.kind === "inject" &&
		cached.headId === expected.headId &&
		cached.headFingerprint === expected.headFingerprint &&
		cached.requestHeadFingerprint === expected.requestHeadFingerprint &&
		cached.editFingerprint === expected.editFingerprint &&
		cached.compositionFingerprint === expected.compositionFingerprint
	);
}

async function attachCompanionRecovery(
	messages: readonly Message[],
	api: HookApi,
	env: ProviderRecoveryEnv,
	loaders: {
		readonly loadConvKey: () => Promise<string | undefined>;
		readonly loadComposition: () => Promise<RecoveryComposition | undefined>;
	},
	context: PosthorseContext,
): Promise<readonly Message[]> {
	if (!needsCompanionRecovery(messages)) {
		return messages;
	}
	const convKey = await loaders.loadConvKey();
	const reqHeadFp = requestHeadFingerprint(messages);
	const cached = convKey === undefined ? undefined : env.cache.get(convKey);
	if (convKey !== undefined && cached !== undefined) {
		const hit = await resolveIncrementalCacheHit(
			messages,
			api,
			env,
			{ convKey, reqHeadFp, cached },
			loaders.loadComposition,
			context,
		);
		if (hit !== undefined) {
			return hit;
		}
	}
	const latest = await findLatestHeadMarker(api, context);
	if (latest === undefined) {
		if (convKey !== undefined) {
			env.cache.delete(convKey);
		}
		return messages;
	}
	const { head, postHeadEditEntries, tipId, tipFingerprint } = latest;
	const headEdit = latestEditForTarget(postHeadEditEntries, head.id);
	const base = {
		headId: head.id,
		headFingerprint: entryFingerprint(head),
		requestHeadFingerprint: reqHeadFp,
		lastScannedEntryId: tipId,
		lastScannedEntryFingerprint: tipFingerprint,
	};
	const save = (state: ConversationRecoveryState) => {
		if (convKey !== undefined) {
			env.cache.set(convKey, state);
		}
	};
	if (!isInterceptableCompactionHead(head, headEdit, env.negotiated)) {
		save({ kind: "skip", ...base });
		return messages;
	}
	const composition = await loaders.loadComposition();
	if (composition === undefined || composition.budget.state === "unsupported") {
		save({ kind: "unsupported", ...base });
		return messages;
	}
	const editFingerprint = activeHeadEditFingerprint(postHeadEditEntries, head.id);
	const compFingerprint = compositionFingerprint(composition);
	if (
		matchesCachedInjection(cached, {
			...base,
			editFingerprint,
			compositionFingerprint: compFingerprint,
		})
	) {
		save({ ...cached, lastScannedEntryId: tipId, lastScannedEntryFingerprint: tipFingerprint });
		return spliceCompanionRecovery(messages, cached);
	}
	const entry = await buildCachedProviderRecovery(
		head,
		postHeadEditEntries,
		api,
		env,
		composition,
		context,
	);
	save({
		kind: "inject",
		...base,
		editFingerprint,
		compositionFingerprint: compFingerprint,
		...entry,
	});
	return spliceCompanionRecovery(messages, entry);
}

function isSoftReminderDeliverable(composition: RecoveryComposition | undefined): boolean {
	return (
		composition !== undefined &&
		composition.notesAvailable &&
		composition.compaction.enabled &&
		composition.budget.state === "enabled" &&
		hostSoftReminderConfigured(composition.compaction)
	);
}

async function isReminderCachedConsumed(
	api: HookApi,
	consumedReminders: BoundedCache<string, ConsumedReminderState>,
	lookup: {
		readonly convKey: string | undefined;
		readonly key: string;
		readonly reqHeadFp: string;
	},
	context: PosthorseContext,
): Promise<boolean> {
	const { convKey, key, reqHeadFp } = lookup;
	if (convKey === undefined) {
		return false;
	}
	const consumed = consumedReminders.get(convKey);
	if (
		consumed === undefined ||
		consumed.key !== key ||
		consumed.requestHeadFingerprint !== reqHeadFp
	) {
		return false;
	}
	const delta = await scanReminderDeltaSince(api, consumed, context);
	if (delta.kind !== "unchanged") {
		return false;
	}
	consumedReminders.set(convKey, {
		key,
		requestHeadFingerprint: reqHeadFp,
		lastScannedEntryId: delta.tipId,
		lastScannedEntryFingerprint: delta.tipFingerprint,
	});
	return true;
}

async function attachSoftReminder(
	messages: readonly Message[],
	primitives: PosthorseDurablePrimitives,
	api: HookApi,
	consumedReminders: BoundedCache<string, ConsumedReminderState>,
	loaders: {
		readonly loadConvKey: () => Promise<string | undefined>;
		readonly loadComposition: () => Promise<RecoveryComposition | undefined>;
	},
	context: PosthorseContext,
): Promise<readonly Message[]> {
	const state = await api.snapshot(primitives.AgentDoc, api.conversationId, context);
	const key = hostSoftReminderKey(state);
	if (key === undefined || !key.startsWith(POSTHORSE_SOFT_REMINDER_KEY_PREFIX)) {
		return messages;
	}
	const convKey = await loaders.loadConvKey();
	const reqHeadFp = requestHeadFingerprint(messages);
	if (
		await isReminderCachedConsumed(api, consumedReminders, { convKey, key, reqHeadFp }, context)
	) {
		return messages;
	}
	if (!isSoftReminderDeliverable(await loaders.loadComposition())) {
		return messages;
	}
	const scan = await pendingSoftReminderText(api, context);
	if (!scan.pending) {
		if (convKey !== undefined && scan.tipEntry !== undefined) {
			consumedReminders.set(convKey, {
				key,
				requestHeadFingerprint: reqHeadFp,
				lastScannedEntryId: scan.tipEntry.id,
				lastScannedEntryFingerprint: entryFingerprint(scan.tipEntry),
			});
		}
		return messages;
	}
	if (convKey !== undefined) {
		consumedReminders.delete(convKey);
	}
	return [
		...messages,
		{
			role: "user",
			content: [{ type: "text", text: scan.text }],
			timestamp: api.now(),
		},
	];
}

/**
 * Register a `GenerationTask.beforeRequest` hook that:
 * 1. Preserves Posthorse's deterministic recovery record alongside provider-summary-only compactions.
 * 2. Delivers active task-note soft reminders as a trailing user cue without mutating the cached system prompt.
 */
export function createBeforeRequestHook(
	primitives: PosthorseDurablePrimitives,
	docs: PosthorseDurableNoteDocs,
	negotiated: NegotiatedPosthorseComposition,
	roamInputHelpers?: RoamInputHelpers,
	options?: DurableBeforeCompactOptions,
): HookRegistration | undefined {
	if (primitives.GenerationTask === undefined) {
		return undefined;
	}
	const recoveryEnv: ProviderRecoveryEnv = {
		docs,
		providerDoc: createProviderIdentityDoc(primitives),
		negotiated,
		roamInputHelpers,
		cache: new BoundedCache<string, ConversationRecoveryState>({
			maxEntries: MAX_CACHED_RECOVERIES,
			touchOnGet: true,
		}),
		consumedReminders: new BoundedCache<string, ConsumedReminderState>({
			maxEntries: MAX_CACHED_RECOVERIES,
			touchOnGet: true,
		}),
	};
	return primitives.hook(primitives.GenerationTask, {
		async beforeRequest({ messages }, api, context) {
			let convKeyLoaded = false;
			let cachedConvKey: string | undefined;
			const loadConvKey = async (): Promise<string | undefined> => {
				if (!convKeyLoaded) {
					convKeyLoaded = true;
					cachedConvKey = await conversationCacheKey(
						recoveryEnv.providerDoc,
						api,
						context,
					);
				}
				return cachedConvKey;
			};
			let loaded = false;
			let cachedComposition: RecoveryComposition | undefined;
			const loadComposition = async (): Promise<RecoveryComposition | undefined> => {
				if (!loaded) {
					loaded = true;
					try {
						cachedComposition = await resolveRecoveryComposition(
							primitives,
							api,
							api,
							negotiated,
							options,
							context,
						);
					} catch (error) {
						if (isAbortError(error, context)) {
							throw error;
						}
						cachedComposition = undefined;
					}
				}
				return cachedComposition;
			};
			const loaders = { loadConvKey, loadComposition };

			let updated = messages;
			try {
				updated = await attachCompanionRecovery(
					updated,
					api,
					recoveryEnv,
					loaders,
					context,
				);
			} catch (error) {
				if (isAbortError(error, context)) {
					throw error;
				}
			}
			try {
				updated = await attachSoftReminder(
					updated,
					primitives,
					api,
					recoveryEnv.consumedReminders,
					loaders,
					context,
				);
			} catch (error) {
				if (isAbortError(error, context)) {
					throw error;
				}
			}
			return updated === messages ? undefined : { messages: updated };
		},
	});
}
