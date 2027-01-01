import type {
	ContextEdit,
	Cursor,
	EntryId,
	EntryRecord,
	HookApi,
	HookRegistration,
	ProviderState,
} from "@earendil-works/pi-durable";
import { BoundedCache } from "../bounded-cache.ts";
import {
	AUTO_HANDOFF_PREFIX,
	automaticHandoffCap,
	isRecord,
	optionalString,
	stripDurableSummaryEnvelope,
	unknownArray,
	type MessageOrigin,
} from "../core-contracts.ts";
import { messageOrigin, sameOrigin } from "../message-origin.ts";
import type { NegotiatedPosthorseComposition } from "../peer-contract.ts";
import { projectedEditOrigin, replacementSource } from "./edit-origin.ts";
import {
	applyEntryContribution,
	hasStoredProviderSummary,
	pairToolResults,
	storedProviderSummary,
} from "./host.ts";
import { STAND_IN_PREFIX, STAND_IN_UNAVAILABLE } from "./provider-summary-estimate.ts";
import {
	buildDurableRecoveryRecord,
	isAbortError,
	resolveRecoveryComposition,
	shouldInterceptCompaction,
	type DurableBeforeCompactOptions,
	type RecoveryComposition,
} from "./recovery.ts";
import { attachSoftReminder, reminderStateWeight, type ConsumedReminderState } from "./reminder.ts";
import {
	checkpointsEqual,
	entryCheckpoint,
	messageText,
	requestHeadTag,
	scanEntriesDeltaSince,
	type DeltaScanResult,
	type EntryCheckpoint,
} from "./tool-support.ts";
import type {
	BeforeRequestMessage,
	DurableMessage,
	NotesIndexState,
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurablePrimitives,
	RoamInputHelpers,
} from "./types.ts";

const SCAN_PAGE_SIZE = 128;
const MAX_CACHED_RECOVERIES = 64;
const MAX_CACHED_RECOVERY_CHARS = 512 * 1024;
const MAX_CACHED_REMINDER_CHARS = 32 * 1024;

type CachedProviderRecovery = {
	readonly summary: string;
	readonly retainedAnchor: readonly RetainedTag[];
	readonly timestamp: number;
};

type RetainedTag = {
	readonly raw: string;
	readonly projected?: string;
};

type ConversationRecoveryState =
	| ({
			readonly kind: "inject";
			readonly head: EntryCheckpoint;
			readonly requestHeadTag: string;
			readonly editFingerprint: string;
			readonly compositionFingerprint: string;
			readonly lastScanned: EntryCheckpoint;
	  } & CachedProviderRecovery)
	| {
			readonly kind: "skip" | "unsupported";
			readonly head: EntryCheckpoint;
			readonly requestHeadTag: string;
			readonly lastScanned: EntryCheckpoint;
	  }
	| {
			readonly kind: "none";
			readonly requestHeadTag: string;
			readonly lastScanned: EntryCheckpoint;
	  };

function recoveryStateWeight(state: ConversationRecoveryState): number {
	const base =
		state.requestHeadTag.length +
		(state.kind === "none" ? 0 : state.head.kind.length) +
		state.lastScanned.kind.length +
		64;
	if (state.kind !== "inject") {
		return base;
	}
	return (
		base +
		state.summary.length +
		state.editFingerprint.length +
		state.compositionFingerprint.length +
		state.retainedAnchor.reduce(
			(weight, { raw, projected }) => weight + raw.length + (projected?.length ?? 0) + 8,
			0,
		)
	);
}

function isStandInOrNativeSummaryMessage(message: BeforeRequestMessage | undefined): boolean {
	if (message?.role !== "user") {
		return false;
	}
	const sender = messageOrigin(message);
	if (sender !== undefined && sender.kind !== "pi") {
		return false;
	}
	const text = messageText(message.content).trimStart();
	return (
		text.startsWith(STAND_IN_PREFIX) ||
		text === STAND_IN_UNAVAILABLE ||
		stripDurableSummaryEnvelope(text).wrapped
	);
}

function hasLeadingCompactionSummaryMessage(messages: readonly BeforeRequestMessage[]): boolean {
	for (const message of messages) {
		if (message.role === "system") {
			continue;
		}
		return isStandInOrNativeSummaryMessage(message);
	}
	return false;
}

function needsCompanionRecovery(messages: readonly BeforeRequestMessage[]): boolean {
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
	const reason = entry.data["reason"];
	return reason === "manual" || reason === "threshold" || reason === "overflow"
		? reason
		: undefined;
}

type LatestHeadScan =
	| {
			readonly head: EntryRecord;
			readonly postHeadEditEntries: readonly EntryRecord[];
			readonly tip: EntryCheckpoint;
	  }
	| { readonly head?: undefined; readonly tip: EntryCheckpoint | undefined };

async function findLatestHeadMarker(
	api: HookApi,
	context: PosthorseContext,
): Promise<LatestHeadScan> {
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
					tip: entryCheckpoint(tipEntry),
				};
			}
			if (entry.edits !== undefined && entry.edits.length > 0) {
				postHeadEditEntries.push(entry);
			}
		}
		if (page.next === undefined) {
			return { tip: tipEntry === undefined ? undefined : entryCheckpoint(tipEntry) };
		}
		cursor = page.next;
	}
}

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

function scanDeltaSince(
	api: HookApi,
	cached: ConversationRecoveryState,
	context: PosthorseContext,
): Promise<DeltaScanResult> {
	return scanEntriesDeltaSince(
		api,
		cached.lastScanned,
		(entry) =>
			entry.head !== undefined ||
			(cached.kind === "inject" && hasHeadAffectingEdit(entry, cached.head.id)) ||
			(cached.kind === "skip" && hasExactTargetEdit(entry, cached.head.id)),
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

function isEntryId(value: number): value is EntryId {
	return Number.isSafeInteger(value) && value > 0;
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
	const maxEntryId = head.id - 1;
	if (!isEntryId(maxEntryId)) {
		return { compacted: [], retained: [], editCarriers: [] };
	}
	const compactedReversed: EntryRecord[] = [];
	const retainedReversed: EntryRecord[] = [];
	const editCarriers: EntryRecord[] = [];
	let priorFirstKept: EntryId | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries(
			{ order: "descending", maxEntryId },
			SCAN_PAGE_SIZE,
			cursor,
			context,
		);
		for (const entry of page.items) {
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

function retainedMessageTag(message: DurableMessage, origin = messageOrigin(message)): string {
	if (message.role === "toolResult") {
		return `tool:${String(message.timestamp)}:${message.toolCallId}`;
	}
	// Journal media is deferred and earlier hooks may fit it before this hook runs.
	// Compare origin and visible content without reading media payloads.
	return requestHeadTag([
		{
			role: "user",
			timestamp: message.timestamp,
			content: `${JSON.stringify([message.role, origin?.kind, origin?.name])}\0${messageText(message.content)}`,
		},
	]);
}

function retainedRecoveryAnchors(
	entries: readonly EntryRecord[],
	edits: ReadonlyMap<EntryId, ContextEdit>,
): readonly RetainedTag[] {
	const revisedOrigins = new Map<DurableMessage, MessageOrigin>();
	const messages = entries.flatMap((entry) => {
		const edit = edits.get(entry.id);
		const contribution = applyEntryContribution(entry, edit);
		if (edit?.action === "replace") {
			const source = replacementSource(entry.model ?? [], edit.messages.length);
			for (const message of contribution) {
				if (message.role !== "user") {
					continue;
				}
				const raw = messageOrigin(message);
				const projected = projectedEditOrigin(source, raw);
				if (projected !== undefined && !sameOrigin(raw, projected)) {
					revisedOrigins.set(message, projected);
				}
			}
		}
		return contribution;
	});
	return pairToolResults(messages, true).map((message) => {
		const raw = retainedMessageTag(message);
		const projected = revisedOrigins.get(message);
		return projected === undefined
			? { raw }
			: { raw, projected: retainedMessageTag(message, projected) };
	});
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

function findProviderSummaryBoundary(messages: readonly BeforeRequestMessage[]): number {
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

function skipLeadingSystemAndStandIn(messages: readonly BeforeRequestMessage[]): number {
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

function advancePastToolResults(messages: readonly BeforeRequestMessage[], start: number): number {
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

function retainedMatch(
	messages: readonly BeforeRequestMessage[],
	start: number,
	retainedAnchor: readonly RetainedTag[],
	attributed: boolean,
): { readonly end: number; readonly count: number } {
	let insertAt = start;
	let count = 0;
	let retained = 0;
	const positions = new Map<string, number[]>();
	for (const [index, { raw, projected }] of retainedAnchor.entries()) {
		const tag = attributed ? (projected ?? raw) : raw;
		const indexes = positions.get(tag);
		if (indexes === undefined) {
			positions.set(tag, [index]);
		} else {
			indexes.push(index);
		}
	}
	for (let index = start; index < messages.length && retained < retainedAnchor.length; index++) {
		const message = messages[index];
		if (message === undefined) {
			break;
		}
		const tag = retainedMessageTag(message);
		const indexes = positions.get(tag);
		const matched = indexes?.find((position) => position >= retained);
		if (matched !== undefined) {
			count++;
			retained = matched + 1;
			insertAt = index + 1;
		}
	}
	return { end: insertAt, count };
}

function recoveryInsertionIndex(
	messages: readonly BeforeRequestMessage[],
	retainedAnchor: readonly RetainedTag[],
): number {
	const boundary = findProviderSummaryBoundary(messages);
	if (boundary >= 0) {
		return advancePastToolResults(messages, boundary + 1);
	}
	const start = skipLeadingSystemAndStandIn(messages);
	const raw = retainedMatch(messages, start, retainedAnchor, false);
	let insertAt = raw.end;
	if (retainedAnchor.some((tag) => tag.projected !== undefined)) {
		const projected = retainedMatch(messages, start, retainedAnchor, true);
		// Match one host projection at a time. On a tie, avoid interrupting either retained tail.
		if (projected.count >= raw.count) {
			insertAt =
				projected.count > raw.count ? projected.end : Math.max(raw.end, projected.end);
		}
	}
	if (
		insertAt === start &&
		retainedAnchor.length > 0 &&
		messages[start]?.role === "assistant" &&
		messages[start + 1]?.role === "toolResult"
	) {
		// When an earlier hook rewrites the leading retained assistant, leave its
		// ongoing tool exchange in front of the recovery rather than splitting it.
		insertAt += 1;
	}
	return advancePastToolResults(messages, insertAt);
}

async function loadVerifiedNotesIndex(
	api: HookApi,
	doc: PosthorseDurableNoteDocs["index"],
	at: EntryId,
	context: PosthorseContext,
): Promise<{ readonly index: Readonly<NotesIndexState> | undefined; readonly verified: boolean }> {
	let verified = true;
	try {
		const index = await api.snapshotAsOf(doc, api.conversationId, at, context);
		if (isRecord(index) && unknownArray(index.entries) !== undefined) {
			return { index, verified };
		}
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		verified = false;
	}
	try {
		const index = await api.snapshot(doc, api.conversationId, context);
		return { index, verified };
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		return { index: undefined, verified: false };
	}
}

async function buildCachedProviderRecovery(
	head: EntryRecord & { readonly head: EntryId },
	postHeadEditEntries: readonly EntryRecord[],
	api: HookApi,
	env: ProviderRecoveryEnv,
	composition: RecoveryComposition,
	context: PosthorseContext,
): Promise<{ readonly recovery: CachedProviderRecovery; readonly verified: boolean }> {
	const [window, notes] = await Promise.all([
		scanActiveCompactionWindow(api, head, context),
		composition.notesAvailable && env.negotiated.registerNotesTool
			? loadVerifiedNotesIndex(api, env.docs.index, head.head, context)
			: undefined,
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
	const compactedMessages = pairToolResults(
		compactedEntries.flatMap((entry) => applyEntryContribution(entry, edits.get(entry.id))),
		false,
	);
	const retainedAnchor = retainedRecoveryAnchors(retainedEntries, edits);
	const summary = buildDurableRecoveryRecord({
		messages: compactedMessages,
		entries: compactedEntries,
		postCutEntries: postCutEdits,
		notesIndex: notes?.index,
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
		recovery: { summary, retainedAnchor, timestamp: recoveryTimestamp(head, api.now()) },
		verified: notes?.verified ?? true,
	};
}

function createProviderIdentityDoc(primitives: PosthorseDurablePrimitives) {
	return (
		primitives.ProviderDoc ??
		primitives.defineDoc<ProviderState>({
			kind: "pi.provider",
			version: 1,
			scope: "conversation",
			history: "latest",
			fork: "initial",
			initial: () => ({ sessionId: "" }),
			checkpointWhen: () => true,
		})
	);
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
	messages: readonly BeforeRequestMessage[],
	recovery: CachedProviderRecovery,
): readonly BeforeRequestMessage[] {
	const insertAt = recoveryInsertionIndex(messages, recovery.retainedAnchor);
	const companion = {
		role: "user" as const,
		origin: { kind: "extension" as const, name: "posthorse" },
		content: [{ type: "text" as const, text: recovery.summary }],
		timestamp: recovery.timestamp,
	};
	return messages.toSpliced(insertAt, 0, companion);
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
	messages: readonly BeforeRequestMessage[],
	api: HookApi,
	env: ProviderRecoveryEnv,
	lookup: {
		readonly convKey: string;
		readonly reqHeadTag: string;
		readonly cached: ConversationRecoveryState;
	},
	loadComposition: () => Promise<RecoveryComposition | undefined>,
	context: PosthorseContext,
): Promise<readonly BeforeRequestMessage[] | undefined> {
	const { convKey, reqHeadTag, cached } = lookup;
	if (cached.requestHeadTag !== reqHeadTag) {
		return undefined;
	}
	const delta = await scanDeltaSince(api, cached, context);
	if (delta.kind === "rescan") {
		return undefined;
	}
	const refresh = () => {
		env.cache.set(convKey, { ...cached, lastScanned: delta.tip });
	};
	if (cached.kind === "skip" || cached.kind === "none") {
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
	const firstUser = applyEntryContribution(head, headEdit).find(
		(message) => message.role === "user",
	);
	if (firstUser === undefined) {
		return false;
	}
	const summary = stripDurableSummaryEnvelope(messageText(firstUser.content).trimStart());
	return summary.wrapped && summary.body.trimStart().startsWith(AUTO_HANDOFF_PREFIX);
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
	return (
		hasStoredProviderSummary(head) ||
		(headEdit?.action !== "omit" && !hasPosthorseRecoveryHead(head, headEdit))
	);
}

function matchesCachedInjection(
	cached: ConversationRecoveryState | undefined,
	expected: {
		readonly head: EntryCheckpoint;
		readonly requestHeadTag: string;
		readonly editFingerprint: string;
		readonly compositionFingerprint: string;
	},
): cached is Extract<ConversationRecoveryState, { readonly kind: "inject" }> {
	return (
		cached?.kind === "inject" &&
		checkpointsEqual(cached.head, expected.head) &&
		cached.requestHeadTag === expected.requestHeadTag &&
		cached.editFingerprint === expected.editFingerprint &&
		cached.compositionFingerprint === expected.compositionFingerprint
	);
}

async function attachCompanionRecovery(
	messages: readonly BeforeRequestMessage[],
	api: HookApi,
	env: ProviderRecoveryEnv,
	loaders: {
		readonly loadConvKey: () => Promise<string | undefined>;
		readonly loadComposition: () => Promise<RecoveryComposition | undefined>;
	},
	context: PosthorseContext,
): Promise<readonly BeforeRequestMessage[]> {
	if (!needsCompanionRecovery(messages)) {
		return messages;
	}
	const convKey = await loaders.loadConvKey();
	const reqHeadTag = requestHeadTag(messages);
	const cached = convKey === undefined ? undefined : env.cache.get(convKey);
	if (convKey !== undefined && cached !== undefined) {
		const hit = await resolveIncrementalCacheHit(
			messages,
			api,
			env,
			{ convKey, reqHeadTag, cached },
			loaders.loadComposition,
			context,
		);
		if (hit !== undefined) {
			return hit;
		}
	}
	const latest = await findLatestHeadMarker(api, context);
	if (latest.head === undefined) {
		if (convKey !== undefined) {
			if (latest.tip === undefined) {
				env.cache.delete(convKey);
			} else {
				env.cache.set(convKey, {
					kind: "none",
					requestHeadTag: reqHeadTag,
					lastScanned: latest.tip,
				});
			}
		}
		return messages;
	}
	const { head, postHeadEditEntries, tip } = latest;
	const headEdit = latestEditForTarget(postHeadEditEntries, head.id);
	const base = {
		head: entryCheckpoint(head),
		requestHeadTag: reqHeadTag,
		lastScanned: tip,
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
		save({ ...cached, lastScanned: tip });
		return spliceCompanionRecovery(messages, cached);
	}
	const { recovery, verified } = await buildCachedProviderRecovery(
		head,
		postHeadEditEntries,
		api,
		env,
		composition,
		context,
	);
	if (verified) {
		save({
			kind: "inject",
			...base,
			editFingerprint,
			compositionFingerprint: compFingerprint,
			...recovery,
		});
	}
	return spliceCompanionRecovery(messages, recovery);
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
			maxWeight: MAX_CACHED_RECOVERY_CHARS,
			weight: recoveryStateWeight,
			touchOnGet: true,
		}),
		consumedReminders: new BoundedCache<string, ConsumedReminderState>({
			maxEntries: MAX_CACHED_RECOVERIES,
			maxWeight: MAX_CACHED_REMINDER_CHARS,
			weight: reminderStateWeight,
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
			return updated === messages ? undefined : { messages: updated };
		},
	});
}
