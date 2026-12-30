import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { budgetFor, type Budget } from "./budget.ts";
import {
	isRecord,
	isReminderType,
	presentText,
	type EntryLike,
	type ProjectedEntry,
	type ReminderFingerprint,
} from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import { contextStart, isWindow } from "./boundary.ts";
import {
	createEpochCache,
	type EpochValue,
	type ProjectionCache,
	type SessionContext,
} from "./epoch-cache.ts";
import { sessionEntry, sessionProjection, type SessionHost } from "./host.ts";
import { contentText } from "./message-text.ts";
import { messagesHeldByProviderSummary } from "./provider-summary.ts";

export const SUPPRESSED_REMINDER_TYPE = "posthorse-suppressed-reminder";
const suppressedReminderSchema = Type.Object({
	version: Type.Literal(1),
	entryIds: Type.Array(Type.String()),
});
type SuppressedReminderRecord = Static<typeof suppressedReminderSchema>;

type ReminderFacts = {
	readonly windowId: string;
	readonly reminders: readonly EntryLike[];
	readonly suppressedIds: ReadonlySet<string>;
};
export type ReminderLookup = {
	readonly reset: () => void;
	readonly read: (ctx: SessionContext) => ReminderFacts;
	readonly projectionEntries?: ((ctx: SessionContext) => readonly ProjectedEntry[]) | undefined;
};
export type ContextMessage = {
	readonly role: string;
	readonly customType?: string | undefined;
	readonly content?: unknown;
	readonly details?: unknown;
	readonly timestamp?: unknown;
};
export type StaleReminderPredicate = (message: ContextMessage) => boolean;

export function isTruncatedContext(event: object): boolean {
	return (
		("truncated" in event && event.truncated === true) ||
		("scope" in event && event.scope === "prefix")
	);
}

export function endsBeforeJournalAssistant(
	messages: readonly ContextMessage[],
	projected: readonly ProjectedEntry[],
	lastAssistantEntry: number,
): boolean {
	const journalAssistant = projected[lastAssistantEntry]?.messages.findLast(
		(message) => message.role === "assistant",
	);
	const requestAssistant = messages.findLast((message) => message.role === "assistant");
	if (requestAssistant !== undefined) {
		return (
			typeof journalAssistant?.timestamp === "number" &&
			typeof requestAssistant.timestamp === "number" &&
			requestAssistant.timestamp < journalAssistant.timestamp
		);
	}
	const requestTail = messages.findLast((message) => message.role !== "system");
	if (typeof requestTail?.timestamp !== "number" || lastAssistantEntry < 0) {
		return false;
	}
	const tailEntry = projected.findLastIndex((entry) =>
		entry.messages.some(
			(message) =>
				message.role === requestTail.role && message.timestamp === requestTail.timestamp,
		),
	);
	return tailEntry >= 0 && tailEntry < lastAssistantEntry;
}

function reminderWindowMatches(details: unknown, windowId: string): boolean {
	return isRecord(details) && details["windowId"] === windowId;
}
function reminderMatches(details: unknown, fingerprint: ReminderFingerprint): boolean {
	if (!isRecord(details)) {
		return false;
	}
	return (
		details["windowId"] === fingerprint.windowId &&
		details["contextWindow"] === fingerprint.contextWindow &&
		details["reserveTokens"] === fingerprint.reserveTokens
	);
}
function hasReminder(entries: readonly EntryLike[], fingerprint: ReminderFingerprint): boolean {
	return entries.some(
		(entry) =>
			entry.type === "custom_message" &&
			isReminderType(entry.customType) &&
			reminderMatches(entry.details, fingerprint),
	);
}
function isReminderMessage(message: ContextMessage): boolean {
	return message.role === "custom" && isReminderType(message.customType);
}
function reminderContentKey(message: {
	readonly customType?: string | undefined;
	readonly content?: unknown;
	readonly details?: unknown;
}): string {
	// Live CustomMessage timestamps (Date.now) and persisted entry ISO timestamps can differ by 1ms,
	// so match reminders by type, text, and the fields that make up their fingerprint.
	const details = isRecord(message.details) ? message.details : undefined;
	const windowId = details?.["windowId"];
	const contextWindow = details?.["contextWindow"];
	const reserveTokens = details?.["reserveTokens"];
	return JSON.stringify([
		message.customType,
		contentText(message.content),
		typeof windowId === "string" ? windowId : null,
		typeof contextWindow === "number" ? contextWindow : null,
		typeof reserveTokens === "number" ? reserveTokens : null,
	]);
}
function fingerprintOf(windowId: string, host: PolicyContext): ReminderFingerprint {
	const budget = budgetFor(host);
	return {
		windowId,
		contextWindow: budget?.contextWindow,
		reserveTokens: budget?.reserveTokens,
	};
}
type ReminderBuckets<Value> = Map<string, Value[]>;
type JournalReminder = { readonly id: string; readonly timestamp: unknown };
type RequestReminder = { readonly index: number; readonly timestamp: unknown };
function reminderBucket<Value>(
	buckets: ReminderBuckets<Value>,
	message: Parameters<typeof reminderContentKey>[0],
	trailing: boolean,
): Value[] {
	const key = `${trailing ? "trailing" : "sent"}:${reminderContentKey(message)}`;
	let bucket = buckets.get(key);
	if (bucket === undefined) {
		bucket = [];
		buckets.set(key, bucket);
	}
	return bucket;
}
function journalReminderBuckets(
	entries: readonly ProjectedEntry[],
	lastAssistantEntry: number,
): ReminderBuckets<JournalReminder> {
	const projected: ReminderBuckets<JournalReminder> = new Map();
	for (const [index, item] of entries.entries()) {
		const id = item.sourceEntry.id;
		const first = item.messages[0];
		if (
			typeof id === "string" &&
			id !== "" &&
			item.sourceEntry.type === "custom_message" &&
			isReminderType(item.sourceEntry.customType) &&
			first !== undefined
		) {
			reminderBucket(projected, first, index > lastAssistantEntry).push({
				id,
				timestamp: first.timestamp,
			});
		}
	}
	return projected;
}
function matchReminderEntryIds(
	messages: readonly ContextMessage[],
	lastAssistant: number,
	journal: ReminderBuckets<JournalReminder>,
	suppressedIds: ReadonlySet<string>,
): Map<number, string> {
	const matched = new Map<number, string>();
	if (journal.size === 0) {
		return matched;
	}
	const current: ReminderBuckets<RequestReminder> = new Map();
	for (const [index, message] of messages.entries()) {
		if (isReminderMessage(message)) {
			reminderBucket(current, message, index > lastAssistant).push({
				index,
				timestamp: message.timestamp,
			});
		}
	}
	for (const [key, positions] of current) {
		const candidates = journal.get(key);
		if (candidates !== undefined) {
			matchReminderBucket(
				positions,
				candidates,
				suppressedIds,
				key.startsWith("trailing:"),
				matched,
			);
		}
	}
	return matched;
}
function matchReminderBucket(
	positions: readonly RequestReminder[],
	candidates: readonly JournalReminder[],
	suppressedIds: ReadonlySet<string>,
	trailing: boolean,
	matched: Map<number, string>,
): void {
	const assigned = new Set<string>();
	if (positions.length !== candidates.length && candidates.length > 1) {
		// A unique exact timestamp retains identity across upstream filtering when Pi replayed
		// the entry. A new live receipt can differ by 1ms, so order is still the fallback.
		const byTimestamp = new Map<number, string | undefined>();
		for (const { id, timestamp } of candidates) {
			if (typeof timestamp === "number") {
				byTimestamp.set(timestamp, byTimestamp.has(timestamp) ? undefined : id);
			}
		}
		for (const { index, timestamp } of positions) {
			const id = typeof timestamp === "number" ? byTimestamp.get(timestamp) : undefined;
			if (id !== undefined && !assigned.has(id)) {
				assigned.add(id);
				matched.set(index, id);
			}
		}
	}
	const unresolved = positions.filter(({ index }) => !matched.has(index));
	const remaining = candidates.filter(({ id }) => !assigned.has(id));
	// Full projections can still contain suppressed entries. If an earlier handler
	// removed duplicates, use unsuppressed entries first and align the unsent tail at the end.
	const visible = remaining.filter(({ id }) => !suppressedIds.has(id));
	const ids = unresolved.length <= visible.length ? visible : remaining;
	const skip = trailing ? Math.max(0, ids.length - unresolved.length) : 0;
	for (const [offset, { index }] of unresolved.entries()) {
		const candidate = ids[offset + skip];
		if (candidate !== undefined) {
			matched.set(index, candidate.id);
		}
	}
}
type RemovableReminderPredicate = (message: ContextMessage, index: number) => boolean;
type ReminderFilterResult = {
	readonly stale: StaleReminderPredicate;
	readonly staleKey: string;
	readonly removable: RemovableReminderPredicate;
	readonly newlySuppressedIds: readonly string[];
};
function collectNewlySuppressedIds(
	messages: readonly ContextMessage[],
	state: {
		readonly held: number;
		readonly lastAssistant: number;
		readonly windowId: string;
		readonly stale: StaleReminderPredicate;
		readonly suppressedIds: ReadonlySet<string>;
		readonly entryIds: ReadonlyMap<number, string>;
	},
): string[] {
	const newlySuppressed: string[] = [];
	const seen = new Set<string>();
	for (let index = state.held; index < messages.length; index++) {
		const message = messages[index];
		if (
			message === undefined ||
			index <= state.lastAssistant ||
			!state.stale(message) ||
			!reminderWindowMatches(message.details, state.windowId)
		) {
			continue;
		}
		const entryId = state.entryIds.get(index);
		if (entryId !== undefined && !state.suppressedIds.has(entryId) && !seen.has(entryId)) {
			seen.add(entryId);
			newlySuppressed.push(entryId);
		}
	}
	return newlySuppressed;
}
/**
 * Classifies reminders in `messages` for stale checks and monotone, prefix-safe removal.
 *
 * A reminder from an ended window was never sent in the new window (unless held under a provider
 * summary block), so filtering it keeps the new window's prefix consistent from its first request.
 * A current-window reminder that became stale after a model, reserve, or compaction-setting change
 * may only be removed from the trailing unsent tail after the last assistant reply; once omitted,
 * its journal entry id is marked suppressed so later assistant replies or setting reversals never
 * re-insert it mid-history.
 */
function staleKeyOf(compactionDisabled: boolean, fingerprint: ReminderFingerprint): string {
	return compactionDisabled
		? "disabled"
		: `${fingerprint.windowId}\0${fingerprint.contextWindow ?? ""}\0${fingerprint.reserveTokens ?? ""}`;
}
const neverRemovable = (): boolean => false;
export const NO_REMINDERS: ReminderFilterResult = {
	stale: neverRemovable,
	staleKey: "none",
	removable: neverRemovable,
	newlySuppressedIds: [],
};
export function reminderFilter(
	messages: readonly ContextMessage[],
	ctx: SessionContext,
	host: PolicyContext,
	reminders: ReminderLookup,
): ReminderFilterResult {
	if (!messages.some(isReminderMessage)) {
		return NO_REMINDERS;
	}
	const budget = budgetFor(host);
	const compactionDisabled =
		budget === undefined ? !host.getCompactionSettings().enabled : budget.state === "disabled";
	const facts = reminders.read(ctx);
	const fingerprint = fingerprintOf(facts.windowId, host);
	const staleKey = staleKeyOf(compactionDisabled, fingerprint);
	const stale: StaleReminderPredicate = (message) =>
		isReminderMessage(message) &&
		(compactionDisabled || !reminderMatches(message.details, fingerprint));
	const hasCurrentWindow = messages.some(
		(message) =>
			isReminderMessage(message) &&
			reminderWindowMatches(message.details, fingerprint.windowId),
	);
	const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
	const projected = reminders.projectionEntries?.(ctx) ?? sessionProjection(ctx.sessionManager);
	const lastAssistantEntry = projected.findLastIndex((entry) =>
		entry.messages.some((message) => message.role === "assistant"),
	);
	// Fitch Pi also replays summary prefixes without any event flag. A journal-backed
	// request ending before its latest assistant reply cannot establish what was unsent.
	if (endsBeforeJournalAssistant(messages, projected, lastAssistantEntry)) {
		return NO_REMINDERS;
	}
	const { suppressedIds } = facts;
	const entryIds = hasCurrentWindow
		? matchReminderEntryIds(
				messages,
				lastAssistantEntry < 0 ? -1 : lastAssistant,
				journalReminderBuckets(projected, lastAssistantEntry),
				suppressedIds,
			)
		: new Map<number, string>();
	const held = messagesHeldByProviderSummary(messages);
	const removable: RemovableReminderPredicate = (message, index) => {
		if (index < held || !isReminderMessage(message)) {
			return false;
		}
		const entryId = entryIds.get(index);
		if (entryId !== undefined && suppressedIds.has(entryId)) {
			return true;
		}
		return (
			stale(message) &&
			(index > lastAssistant || !reminderWindowMatches(message.details, fingerprint.windowId))
		);
	};
	const newlySuppressedIds = collectNewlySuppressedIds(messages, {
		held,
		lastAssistant,
		windowId: fingerprint.windowId,
		stale,
		suppressedIds,
		entryIds,
	});
	return { stale, staleKey, removable, newlySuppressedIds };
}
/** Persist filtered trailing current-window reminder IDs so subsequent turns never re-insert them. */
export function persistSuppressedReminders(
	pi: Pick<ExtensionAPI, "appendEntry">,
	entryIds: readonly string[],
): void {
	if (entryIds.length === 0) {
		return;
	}
	pi.appendEntry(SUPPRESSED_REMINDER_TYPE, {
		version: 1,
		entryIds: [...entryIds],
	} satisfies SuppressedReminderRecord);
}
const REMINDER_BUFFER_TOKENS = 32_000;
type ReminderDecision =
	| {
			readonly kind: "skip";
			readonly reason: "run-ended" | "unknown-usage" | "unavailable-budget" | "outside-band";
	  }
	| { readonly kind: "already-present" }
	| { readonly kind: "send"; readonly fingerprint: ReminderFingerprint };
function reminderBudget(
	host: PolicyContext,
):
	| Extract<ReminderDecision, { readonly kind: "skip" }>
	| { readonly kind: "available"; readonly budget: Budget } {
	const usage = host.getContextUsage();
	if (
		usage === undefined ||
		usage.tokens === null ||
		!Number.isFinite(usage.tokens) ||
		!Number.isFinite(usage.contextWindow) ||
		usage.contextWindow <= 0
	) {
		return { kind: "skip", reason: "unknown-usage" };
	}
	const budget = budgetFor(host, usage.contextWindow);
	if (budget === undefined || budget.state !== "enabled") {
		return { kind: "skip", reason: "unavailable-budget" };
	}
	const buffer = Math.min(REMINDER_BUFFER_TOKENS, Math.floor(budget.usable * 0.1));
	if (usage.tokens < budget.rolloverAt - buffer || usage.tokens >= budget.rolloverAt) {
		return { kind: "skip", reason: "outside-band" };
	}
	return { kind: "available", budget };
}
function endsRun(
	event: TurnEndEvent,
	ctx: { readonly hasPendingMessages: () => boolean },
	terminates: boolean,
): boolean {
	return (
		event.message.role === "assistant" &&
		(terminates || !event.message.content.some((part) => part.type === "toolCall")) &&
		!event.continue &&
		event.context.pendingMessages.length === 0 &&
		!ctx.hasPendingMessages()
	);
}
export function reminderDecision(
	event: TurnEndEvent,
	ctx: ExtensionContext,
	host: PolicyContext,
	{ reminders, terminates }: { readonly reminders: ReminderLookup; readonly terminates: boolean },
): ReminderDecision {
	if (endsRun(event, ctx, terminates)) {
		return { kind: "skip", reason: "run-ended" };
	}
	const available = reminderBudget(host);
	if (available.kind === "skip") {
		return available;
	}
	const state = reminders.read(ctx);
	const fingerprint = fingerprintOf(state.windowId, host);
	if (
		hasReminder(state.reminders, fingerprint) ||
		event.context.pendingMessages.some(
			(message) =>
				message.role === "custom" &&
				isReminderType(message.customType) &&
				reminderMatches(message.details, fingerprint),
		)
	) {
		return { kind: "already-present" };
	}
	return { kind: "send", fingerprint };
}
function onlyReminders(entries: readonly EntryLike[]): EntryLike[] {
	return entries.filter(
		(entry) => entry.type === "custom_message" && isReminderType(entry.customType),
	);
}
function collectSuppressedIds(
	entries: readonly EntryLike[],
	base?: ReadonlySet<string>,
): Set<string> {
	const suppressed = new Set<string>(base);
	for (const entry of entries) {
		if (
			entry.type === "custom" &&
			entry.customType === SUPPRESSED_REMINDER_TYPE &&
			Check(suppressedReminderSchema, entry.data)
		) {
			for (const id of entry.data.entryIds) {
				suppressed.add(id);
			}
		}
	}
	return suppressed;
}
type ScanProgress = {
	readonly boundary?: EntryLike | undefined;
	readonly window?: EntryLike | undefined;
	readonly kept: boolean;
};
function advanceBoundary(entry: EntryLike, progress: ScanProgress): ScanProgress {
	const boundary = progress.boundary ?? (entry.type === "compaction" ? entry : undefined);
	const window = progress.window ?? (isWindow(entry) ? entry : undefined);
	const kept =
		progress.kept ||
		(boundary !== undefined &&
			(presentText(boundary.firstKeptEntryId) === undefined ||
				entry.id === boundary.firstKeptEntryId));
	return { boundary, window, kept };
}
function scanAncestry(
	manager: SessionHost,
	leaf: EntryLike | undefined,
	previous: EpochValue<ReminderFacts> | undefined,
): ReminderFacts {
	const reversed: EntryLike[] = [];
	let progress: ScanProgress = { kept: false };
	for (let entry = leaf; entry !== undefined; entry = sessionEntry(manager, entry.parentId)) {
		// Entry identity, not a reusable id, certifies an append-only extension of this leaf.
		if (
			progress.boundary === undefined &&
			previous !== undefined &&
			previous.identity.leaf === entry
		) {
			const tail = reversed.reverse();
			return {
				windowId: previous.value.windowId,
				reminders: [...previous.value.reminders, ...onlyReminders(tail)],
				suppressedIds: collectSuppressedIds(tail, previous.value.suppressedIds),
			};
		}
		reversed.push(entry);
		progress = advanceBoundary(entry, progress);
		// Native compaction may keep a tail before the Posthorse boundary. Negative lookups reach root once.
		if (progress.window !== undefined && progress.kept) {
			break;
		}
	}
	const entries = reversed.reverse();
	const active = entries.slice(contextStart(entries).start);
	return {
		windowId: progress.window?.id ?? "initial",
		reminders: onlyReminders(active),
		suppressedIds: collectSuppressedIds(active),
	};
}
export function createReminderLookup(projection?: ProjectionCache): ReminderLookup {
	const cache = createEpochCache<ReminderFacts>((ctx, identity, previous) =>
		scanAncestry(ctx.sessionManager, identity.leaf, previous),
	);
	return {
		...cache,
		...(projection === undefined
			? {}
			: { projectionEntries: (ctx: SessionContext) => projection.read(ctx).entries }),
	};
}
