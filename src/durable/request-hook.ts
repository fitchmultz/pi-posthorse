import type { Message } from "@earendil-works/pi-ai";
import type {
	ContextEdit,
	Cursor,
	EntryId,
	EntryRecord,
	HookApi,
	HookRegistration,
} from "@earendil-works/pi-durable";
import {
	AUTO_HANDOFF_PREFIX,
	POSTHORSE_SOFT_REMINDER_TEXT,
	automaticHandoffCap,
	isRecord,
	optionalString,
	stripDurableSummaryEnvelope,
} from "../core-contracts.ts";
import type { NegotiatedPosthorseComposition } from "../peer-contract.ts";
import { storedProviderSummary } from "./host.ts";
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
} from "./reminder.ts";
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
	readonly lastScannedEntryId: EntryId;
};

type ConversationRecoveryState =
	| {
			readonly kind: "inject";
			readonly headId: EntryId;
			readonly editFingerprint: string;
			readonly compositionFingerprint: string;
			readonly summary: string;
			readonly retainedNonSystemCount: number;
			readonly timestamp: number;
			readonly lastScannedEntryId: EntryId;
	  }
	| {
			readonly kind: "skip" | "unsupported";
			readonly headId: EntryId;
			readonly lastScannedEntryId: EntryId;
	  };

function messageText(content: string | readonly unknown[]): string {
	if (typeof content === "string") {
		return content;
	}
	return content
		.flatMap((part) =>
			isRecord(part) && part.type === "text" && typeof part.text === "string"
				? [part.text]
				: [],
		)
		.join("\n");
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
	if (first?.role !== "system") {
		return false;
	}
	return (
		isRecord(Reflect.get(first, "providerSummary")) ||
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
};

async function findLatestHeadMarker(
	api: HookApi,
	context: PosthorseContext,
): Promise<LatestHeadScan | undefined> {
	const postHeadEditEntries: EntryRecord[] = [];
	let tipId: EntryId | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries({ order: "descending" }, SCAN_PAGE_SIZE, cursor, context);
		for (const entry of page.items) {
			tipId ??= entry.id;
			if (entry.head !== undefined) {
				return {
					head: entry,
					postHeadEditEntries: postHeadEditEntries.reverse(),
					tipId,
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
	| { readonly kind: "unchanged"; readonly tipId: EntryId }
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

async function scanDeltaSince(
	api: HookApi,
	cached: ConversationRecoveryState,
	context: PosthorseContext,
): Promise<DeltaScanResult> {
	let tipId: EntryId | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries({ order: "descending" }, DELTA_PAGE_SIZE, cursor, context);
		if (page.items.length === 0) {
			return tipId === undefined ? { kind: "rescan" } : { kind: "unchanged", tipId };
		}
		for (const entry of page.items) {
			if (tipId === undefined) {
				tipId = entry.id;
				if (tipId < cached.lastScannedEntryId) {
					return { kind: "rescan" };
				}
			}
			if (entry.id <= cached.lastScannedEntryId) {
				return { kind: "unchanged", tipId };
			}
			if (entry.head !== undefined) {
				return { kind: "rescan" };
			}
			if (cached.kind === "inject" && hasHeadAffectingEdit(entry, cached.headId)) {
				return { kind: "rescan" };
			}
			if (cached.kind === "skip" && hasExactTargetEdit(entry, cached.headId)) {
				return { kind: "rescan" };
			}
		}
		if (page.next === undefined) {
			return { kind: "rescan" };
		}
		cursor = page.next;
	}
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

function storeLru<V>(cache: Map<string, V>, key: string, value: V): void {
	cache.delete(key);
	cache.set(key, value);
	if (cache.size > MAX_CACHED_RECOVERIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) {
			cache.delete(oldest);
		}
	}
}

function recoveryTimestamp(head: EntryRecord, fallback: number): number {
	const summary = storedProviderSummary(head);
	const payload = summary?.messages[0];
	if (payload?.timestamp !== undefined && payload.timestamp > 0) {
		return payload.timestamp;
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

function hasCompletedAssistant(entry: EntryRecord): boolean {
	return (
		entry.model?.some(
			(message) =>
				message.role === "assistant" && !EXCLUDED_STOP_REASONS.has(message.stopReason),
		) === true
	);
}

function hasTerminalAssistant(entry: EntryRecord): boolean {
	return (
		entry.model?.some(
			(message) =>
				message.role === "assistant" &&
				!EXCLUDED_STOP_REASONS.has(message.stopReason) &&
				message.stopReason !== "toolUse",
		) === true
	);
}

function reminderEntryText(entry: EntryRecord): string {
	const text = isRecord(entry.data) ? optionalString(entry.data.text) : undefined;
	return text !== undefined && text.trim() !== "" ? text : POSTHORSE_SOFT_REMINDER_TEXT;
}

type PendingReminderScan =
	| { readonly pending: true; readonly text: string }
	| { readonly pending: false; readonly tipId: EntryId | undefined };

async function scanReminderDeltaSince(
	api: HookApi,
	lastScannedEntryId: EntryId,
	context: PosthorseContext,
): Promise<DeltaScanResult> {
	let tipId: EntryId | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries({ order: "descending" }, DELTA_PAGE_SIZE, cursor, context);
		if (page.items.length === 0) {
			return tipId === undefined ? { kind: "rescan" } : { kind: "unchanged", tipId };
		}
		for (const entry of page.items) {
			if (tipId === undefined) {
				tipId = entry.id;
				if (tipId < lastScannedEntryId) {
					return { kind: "rescan" };
				}
			}
			if (entry.id <= lastScannedEntryId) {
				return { kind: "unchanged", tipId };
			}
			if (entry.kind === POSTHORSE_REMINDER_ENTRY_KIND || entry.head !== undefined) {
				return { kind: "rescan" };
			}
		}
		if (page.next === undefined) {
			return { kind: "rescan" };
		}
		cursor = page.next;
	}
}

async function pendingSoftReminderText(
	api: HookApi,
	context: PosthorseContext,
): Promise<PendingReminderScan> {
	let sawCompletedAssistant = false;
	let sawTerminalAssistant = false;
	let tipId: EntryId | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries({ order: "descending" }, SCAN_PAGE_SIZE, cursor, context);
		for (const entry of page.items) {
			tipId ??= entry.id;
			if (entry.kind === POSTHORSE_REMINDER_ENTRY_KIND) {
				return sawCompletedAssistant
					? { pending: false, tipId }
					: { pending: true, text: reminderEntryText(entry) };
			}
			if (entry.head !== undefined) {
				// Reached the active compaction/reset head without a reminder entry in this window.
				return { pending: false, tipId };
			}
			if (hasCompletedAssistant(entry)) {
				sawCompletedAssistant = true;
			}
			if (hasTerminalAssistant(entry)) {
				sawTerminalAssistant = true;
			}
		}
		if (page.next === undefined) {
			return sawTerminalAssistant
				? { pending: false, tipId }
				: { pending: true, text: POSTHORSE_SOFT_REMINDER_TEXT };
		}
		cursor = page.next;
	}
}

type ProviderRecoveryEnv = {
	readonly docs: PosthorseDurableNoteDocs;
	readonly negotiated: NegotiatedPosthorseComposition;
	readonly roamInputHelpers: RoamInputHelpers | undefined;
	readonly cache: Map<string, ConversationRecoveryState>;
	readonly consumedReminders: Map<string, ConsumedReminderState>;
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
	convKey: string,
	cached: ConversationRecoveryState,
	loadComposition: () => Promise<RecoveryComposition | undefined>,
	context: PosthorseContext,
): Promise<readonly Message[] | undefined> {
	const delta = await scanDeltaSince(api, cached, context);
	if (delta.kind === "rescan") {
		return undefined;
	}
	if (cached.kind === "skip") {
		storeLru(env.cache, convKey, { ...cached, lastScannedEntryId: delta.tipId });
		return messages;
	}
	const composition = await loadComposition();
	if (composition === undefined || composition.budget.state === "unsupported") {
		storeLru(env.cache, convKey, { ...cached, lastScannedEntryId: delta.tipId });
		return messages;
	}
	if (cached.kind !== "inject") {
		return undefined;
	}
	if (compositionFingerprint(composition) !== cached.compositionFingerprint) {
		return undefined;
	}
	storeLru(env.cache, convKey, { ...cached, lastScannedEntryId: delta.tipId });
	return spliceCompanionRecovery(messages, cached);
}

function hasPosthorseRecoveryHead(head: EntryRecord, headEdit: ContextEdit | undefined): boolean {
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

async function attachCompanionRecovery(
	messages: readonly Message[],
	api: HookApi,
	env: ProviderRecoveryEnv,
	loadComposition: () => Promise<RecoveryComposition | undefined>,
	context: PosthorseContext,
): Promise<readonly Message[]> {
	if (!needsCompanionRecovery(messages)) {
		return messages;
	}
	const convKey = String(api.conversationId);
	const cached = env.cache.get(convKey);
	if (cached !== undefined) {
		const hit = await resolveIncrementalCacheHit(
			messages,
			api,
			env,
			convKey,
			cached,
			loadComposition,
			context,
		);
		if (hit !== undefined) {
			return hit;
		}
	}
	const latest = await findLatestHeadMarker(api, context);
	if (latest === undefined) {
		env.cache.delete(convKey);
		return messages;
	}
	const { head, postHeadEditEntries, tipId } = latest;
	const headEdit = latestEditForTarget(postHeadEditEntries, head.id);
	if (!isInterceptableCompactionHead(head, headEdit, env.negotiated)) {
		storeLru(env.cache, convKey, {
			kind: "skip",
			headId: head.id,
			lastScannedEntryId: tipId,
		});
		return messages;
	}
	const composition = await loadComposition();
	if (composition === undefined || composition.budget.state === "unsupported") {
		storeLru(env.cache, convKey, {
			kind: "unsupported",
			headId: head.id,
			lastScannedEntryId: tipId,
		});
		return messages;
	}
	const editFingerprint = activeHeadEditFingerprint(postHeadEditEntries, head.id);
	const compFingerprint = compositionFingerprint(composition);
	if (
		cached?.kind === "inject" &&
		cached.headId === head.id &&
		cached.editFingerprint === editFingerprint &&
		cached.compositionFingerprint === compFingerprint
	) {
		storeLru(env.cache, convKey, { ...cached, lastScannedEntryId: tipId });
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
	storeLru(env.cache, convKey, {
		kind: "inject",
		headId: head.id,
		editFingerprint,
		compositionFingerprint: compFingerprint,
		...entry,
		lastScannedEntryId: tipId,
	});
	return spliceCompanionRecovery(messages, entry);
}

async function attachSoftReminder(
	messages: readonly Message[],
	primitives: PosthorseDurablePrimitives,
	api: HookApi,
	consumedReminders: Map<string, ConsumedReminderState>,
	loadComposition: () => Promise<RecoveryComposition | undefined>,
	context: PosthorseContext,
): Promise<readonly Message[]> {
	const state = await api.snapshot(primitives.AgentDoc, api.conversationId, context);
	const key = hostSoftReminderKey(state);
	if (key === undefined || !key.startsWith(POSTHORSE_SOFT_REMINDER_KEY_PREFIX)) {
		return messages;
	}
	const convKey = String(api.conversationId);
	const consumed = consumedReminders.get(convKey);
	if (consumed !== undefined && consumed.key === key) {
		const delta = await scanReminderDeltaSince(api, consumed.lastScannedEntryId, context);
		if (delta.kind === "unchanged") {
			storeLru(consumedReminders, convKey, { key, lastScannedEntryId: delta.tipId });
			return messages;
		}
	}
	const composition = await loadComposition();
	if (
		composition === undefined ||
		!composition.notesAvailable ||
		!composition.compaction.enabled ||
		composition.budget.state !== "enabled" ||
		!hostSoftReminderConfigured(composition.compaction)
	) {
		return messages;
	}
	const scan = await pendingSoftReminderText(api, context);
	if (!scan.pending) {
		if (scan.tipId !== undefined) {
			storeLru(consumedReminders, convKey, { key, lastScannedEntryId: scan.tipId });
		}
		return messages;
	}
	consumedReminders.delete(convKey);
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
		negotiated,
		roamInputHelpers,
		cache: new Map<string, ConversationRecoveryState>(),
		consumedReminders: new Map<string, ConsumedReminderState>(),
	};
	return primitives.hook(primitives.GenerationTask, {
		async beforeRequest({ messages }, api, context) {
			if (messages[0]?.role !== "system") {
				return;
			}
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

			let updated = messages;
			try {
				updated = await attachCompanionRecovery(
					updated,
					api,
					recoveryEnv,
					loadComposition,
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
					loadComposition,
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
