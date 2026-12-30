import type { Message } from "@earendil-works/pi-ai";
import type {
	ContextEdit,
	Cursor,
	EntryId,
	EntryRecord,
	HookApi,
} from "@earendil-works/pi-durable";
import type { BoundedCache } from "../bounded-cache.ts";
import { isRecord, optionalString, POSTHORSE_SOFT_REMINDER_TEXT } from "../core-contracts.ts";
import { applyEntryContribution, rememberEdits, type DurableBudget } from "./host.ts";
import {
	entryCheckpoint,
	messageText,
	requestHeadTag,
	scanEntriesDeltaSince,
	type EntryCheckpoint,
} from "./tool-support.ts";
import type {
	PosthorseContext,
	PosthorseDurablePrimitives,
	ReminderBand,
	ReminderInput,
} from "./types.ts";

export const POSTHORSE_REMINDER_ENTRY_KIND = "posthorse.reminder";
export const POSTHORSE_SOFT_REMINDER_KEY_PREFIX = "posthorse-reminder:";
export const DEFAULT_SOFT_REMINDER_THRESHOLD = 0.9;

function validThreshold(threshold: unknown): boolean {
	return typeof threshold === "number" && threshold > 0 && threshold < 1;
}

function parseBand(band: unknown): ReminderBand | undefined {
	return isRecord(band) &&
		typeof band["maxTokens"] === "number" &&
		Number.isSafeInteger(band["maxTokens"]) &&
		band["maxTokens"] > 0 &&
		typeof band["fraction"] === "number" &&
		band["fraction"] > 0 &&
		band["fraction"] <= 1
		? { maxTokens: band["maxTokens"], fraction: band["fraction"] }
		: undefined;
}

function checkpoint({ tokens, threshold, contextWindow }: ReminderInput) {
	return {
		key: `${POSTHORSE_SOFT_REMINDER_KEY_PREFIX}${threshold}:${contextWindow}`,
		entry: {
			kind: POSTHORSE_REMINDER_ENTRY_KIND,
			data: {
				version: 1,
				text: POSTHORSE_SOFT_REMINDER_TEXT,
				tokens,
				threshold,
				contextWindow,
			},
		},
	};
}

export function createPosthorseSoftReminder({
	threshold = DEFAULT_SOFT_REMINDER_THRESHOLD,
	band,
}: { readonly threshold?: number; readonly band?: ReminderBand } = {}): {
	readonly threshold: number;
	readonly band?: ReminderBand;
	readonly hook: typeof checkpoint;
} {
	if (!validThreshold(threshold)) {
		throw new RangeError("Soft reminder threshold must be greater than 0 and less than 1.");
	}
	if (band !== undefined && parseBand(band) === undefined) {
		throw new RangeError(
			"Reminder band needs a positive integer maxTokens and a fraction in (0, 1].",
		);
	}
	return { threshold, ...(band === undefined ? {} : { band }), hook: checkpoint };
}

export function hostSoftReminderConfigured(policy: { readonly softReminder?: unknown }): boolean {
	const reminder = policy.softReminder;
	return (
		isRecord(reminder) &&
		(reminder["band"] !== undefined || reminder["threshold"] !== undefined) &&
		(reminder["band"] === undefined || parseBand(reminder["band"]) !== undefined) &&
		(reminder["threshold"] === undefined || validThreshold(reminder["threshold"])) &&
		typeof reminder["hook"] === "function"
	);
}

export function hostSoftReminderKey(state: unknown): string | undefined {
	const key: unknown = isRecord(state) ? Reflect.get(state, "softReminderKey") : undefined;
	return typeof key === "string" ? key : undefined;
}

const REMINDER_SCAN_PAGE_SIZE = 128;

function reminderEntryText(entry: EntryRecord, edit: ContextEdit | undefined): string | undefined {
	if (edit?.action === "omit") {
		return undefined;
	}
	if (edit?.action === "replace") {
		const user = edit.messages.find((message) => message.role === "user");
		const text = user === undefined ? "" : messageText(user.content);
		return text.trim() === "" ? undefined : text;
	}
	const text = isRecord(entry.data) ? optionalString(entry.data["text"]) : undefined;
	return text !== undefined && text.trim() !== "" ? text : POSTHORSE_SOFT_REMINDER_TEXT;
}

export type PendingReminderScan = { readonly tipEntry: EntryRecord | undefined } & (
	| { readonly pending: true; readonly source: "entry" | "key"; readonly text: string }
	| { readonly pending: false }
);

export async function pendingSoftReminderText(
	api: HookApi,
	context: PosthorseContext,
): Promise<PendingReminderScan> {
	let sawCompletedAssistant = false;
	let sawTerminalAssistant = false;
	let sawEditedReminder = false;
	const edits = new Map<EntryId, ContextEdit>();
	let tipEntry: EntryRecord | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries(
			{ order: "descending" },
			REMINDER_SCAN_PAGE_SIZE,
			cursor,
			context,
		);
		for (const entry of page.items) {
			tipEntry ??= entry;
			if (entry.head !== undefined) {
				return { pending: false, tipEntry };
			}
			rememberEdits(entry, edits);
			const edit = edits.get(entry.id);
			edits.delete(entry.id);
			const messages = applyEntryContribution(entry, edit);
			if (entry.kind === POSTHORSE_REMINDER_ENTRY_KIND) {
				const text = reminderEntryText(entry, edit);
				if (text !== undefined) {
					return sawCompletedAssistant
						? { pending: false, tipEntry }
						: { pending: true, source: "entry", text, tipEntry };
				}
				sawEditedReminder = true;
			}
			sawCompletedAssistant ||= messages.some((message) => message.role === "assistant");
			sawTerminalAssistant ||= messages.some(
				(message) => message.role === "assistant" && message.stopReason !== "toolUse",
			);
		}
		if (page.next === undefined) {
			return sawTerminalAssistant || sawEditedReminder
				? { pending: false, tipEntry }
				: {
						pending: true,
						source: "key",
						text: POSTHORSE_SOFT_REMINDER_TEXT,
						tipEntry,
					};
		}
		cursor = page.next;
	}
}

type ConsumedReminderScan = {
	readonly requestHeadTag: string;
	readonly lastScanned: EntryCheckpoint;
};

export type ConsumedReminderState = {
	readonly key: string;
	readonly fallbackDelivered: boolean;
	readonly consumed: ConsumedReminderScan | undefined;
};

export function reminderStateWeight(state: ConsumedReminderState): number {
	return (
		state.key.length +
		(state.consumed?.requestHeadTag.length ?? 0) +
		(state.consumed?.lastScanned.kind.length ?? 0) +
		32
	);
}

type ReminderComposition = {
	readonly notesAvailable: boolean;
	readonly compaction: { readonly enabled: boolean; readonly softReminder?: unknown };
	readonly budget: DurableBudget;
};

function parseBudgetKey(key: string) {
	const [thresholdText, windowText, extra] = key
		.slice(POSTHORSE_SOFT_REMINDER_KEY_PREFIX.length)
		.split(":");
	const threshold = Number(thresholdText);
	const window = Number(windowText);
	if (
		extra !== undefined ||
		thresholdText !== String(threshold) ||
		windowText !== String(window) ||
		!Number.isFinite(threshold) ||
		threshold <= 0
	) {
		return;
	}
	return { threshold, window };
}

function matchesReminderBudget(key: string, composition: ReminderComposition): boolean {
	const parsed = parseBudgetKey(key);
	const { usable, contextWindow, rolloverLine } = composition.budget;
	const reminder = composition.compaction.softReminder;
	if (
		parsed === undefined ||
		parsed.window !== contextWindow ||
		parsed.threshold >= (rolloverLine ?? parsed.window + 1) ||
		!isRecord(reminder)
	) {
		return false;
	}
	const { threshold } = parsed;
	const band = parseBand(reminder["band"]);
	if (band !== undefined) {
		return usable === undefined
			? Number.isSafeInteger(threshold)
			: threshold ===
					usable + 1 - Math.min(band.maxTokens, Math.floor(usable * band.fraction));
	}
	const fraction = reminder["threshold"];
	return (
		typeof fraction === "number" &&
		// Earlier checkpoints could carry the configured fraction rather than its resolved token line.
		(threshold === fraction ||
			(Number.isSafeInteger(threshold) &&
				(usable === undefined || threshold === Math.floor(usable * fraction))))
	);
}

function isSoftReminderDeliverable(
	key: string,
	composition: ReminderComposition | undefined,
): boolean {
	return (
		composition !== undefined &&
		composition.notesAvailable &&
		composition.compaction.enabled &&
		composition.budget.state === "enabled" &&
		hostSoftReminderConfigured(composition.compaction) &&
		matchesReminderBudget(key, composition)
	);
}

async function consumedReminderTip(
	api: HookApi,
	consumed: ConsumedReminderScan | undefined,
	reqHeadTag: string,
	context: PosthorseContext,
): Promise<EntryCheckpoint | undefined> {
	if (consumed === undefined || consumed.requestHeadTag !== reqHeadTag) {
		return undefined;
	}
	const delta = await scanEntriesDeltaSince(
		api,
		consumed.lastScanned,
		(entry) =>
			entry.kind === POSTHORSE_REMINDER_ENTRY_KIND ||
			entry.head !== undefined ||
			entry.edits !== undefined,
		context,
	);
	return delta.kind === "unchanged" ? delta.tip : undefined;
}

type ReminderLookup = {
	readonly convKey: string | undefined;
	readonly key: string;
	readonly reqHeadTag: string;
};

function scannedReminderText(
	scan: PendingReminderScan,
	alreadyDelivered: boolean,
	consumedReminders: BoundedCache<string, ConsumedReminderState>,
	{ convKey, key, reqHeadTag }: ReminderLookup,
): string | undefined {
	const fallback = scan.pending && scan.source === "key";
	if (convKey !== undefined) {
		// Edits can change the scan result, but they cannot undo a delivered key-only cue.
		const tip = !scan.pending || fallback ? scan.tipEntry : undefined;
		const fallbackDelivered = alreadyDelivered || fallback;
		if (tip === undefined && !fallbackDelivered) {
			consumedReminders.delete(convKey);
		} else {
			consumedReminders.set(convKey, {
				key,
				fallbackDelivered,
				consumed:
					tip === undefined
						? undefined
						: {
								requestHeadTag: reqHeadTag,
								lastScanned: entryCheckpoint(tip),
							},
			});
		}
	}
	return scan.pending && !(fallback && alreadyDelivered) ? scan.text : undefined;
}

async function loadReminderText(
	api: HookApi,
	consumedReminders: BoundedCache<string, ConsumedReminderState>,
	lookup: ReminderLookup,
	loadComposition: () => Promise<ReminderComposition | undefined>,
	context: PosthorseContext,
): Promise<string | undefined> {
	const { convKey, key, reqHeadTag } = lookup;
	const cached = convKey === undefined ? undefined : consumedReminders.get(convKey);
	const previous = cached?.key === key ? cached : undefined;
	if (convKey !== undefined && previous !== undefined) {
		const tip = await consumedReminderTip(api, previous.consumed, reqHeadTag, context);
		if (tip !== undefined) {
			consumedReminders.set(convKey, {
				...previous,
				consumed: { requestHeadTag: reqHeadTag, lastScanned: tip },
			});
			return undefined;
		}
	}
	if (!isSoftReminderDeliverable(key, await loadComposition())) {
		return undefined;
	}
	const scan = await pendingSoftReminderText(api, context);
	return scannedReminderText(
		scan,
		previous?.fallbackDelivered === true,
		consumedReminders,
		lookup,
	);
}

export async function attachSoftReminder(
	messages: readonly Message[],
	primitives: PosthorseDurablePrimitives,
	api: HookApi,
	consumedReminders: BoundedCache<string, ConsumedReminderState>,
	loaders: {
		readonly loadConvKey: () => Promise<string | undefined>;
		readonly loadComposition: () => Promise<ReminderComposition | undefined>;
	},
	context: PosthorseContext,
): Promise<readonly Message[]> {
	const last = messages.findLast((message) => message.role !== "system");
	if (last?.role !== "user" && last?.role !== "toolResult") {
		return messages;
	}
	const state = await api.snapshot(primitives.AgentDoc, api.conversationId, context);
	const key = hostSoftReminderKey(state);
	if (key === undefined || !key.startsWith(POSTHORSE_SOFT_REMINDER_KEY_PREFIX)) {
		return messages;
	}
	const text = await loadReminderText(
		api,
		consumedReminders,
		{ convKey: await loaders.loadConvKey(), key, reqHeadTag: requestHeadTag(messages) },
		loaders.loadComposition,
		context,
	);
	if (text === undefined) {
		return messages;
	}
	return [
		...messages,
		{
			role: "user",
			content: [{ type: "text", text }],
			timestamp: api.now(),
		},
	];
}
