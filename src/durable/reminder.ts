import type { Message } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	Cursor,
	EntryRecord,
	HookApi,
	TaskId,
} from "@earendil-works/pi-durable";
import type { BoundedCache } from "../bounded-cache.ts";
import { isRecord, optionalString, POSTHORSE_SOFT_REMINDER_TEXT } from "../core-contracts.ts";
import {
	entryCheckpoint,
	requestHeadTag,
	scanEntriesDeltaSince,
	type EntryCheckpoint,
} from "./tool-support.ts";
import type { PosthorseContext, PosthorseDurablePrimitives } from "./types.ts";

export const POSTHORSE_REMINDER_ENTRY_KIND = "posthorse.reminder";
export const POSTHORSE_SOFT_REMINDER_KEY_PREFIX = "posthorse-reminder:";
export const DEFAULT_SOFT_REMINDER_THRESHOLD = 0.9;

type ReminderBand = { readonly maxTokens: number; readonly fraction: number };

type ReminderInput = {
	readonly conversationId: ConversationId;
	readonly taskId: TaskId;
	readonly tokens: number;
	readonly threshold: number;
	readonly contextWindow: number;
};

function validThreshold(threshold: unknown): boolean {
	return typeof threshold === "number" && threshold > 0 && threshold < 1;
}

function validBand(band: unknown): boolean {
	return (
		isRecord(band) &&
		typeof band.maxTokens === "number" &&
		Number.isSafeInteger(band.maxTokens) &&
		band.maxTokens > 0 &&
		typeof band.fraction === "number" &&
		band.fraction > 0 &&
		band.fraction <= 1
	);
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
	if (band !== undefined && !validBand(band)) {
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
		(validBand(reminder.band) || validThreshold(reminder.threshold)) &&
		typeof reminder.hook === "function"
	);
}

export function hostSoftReminderKey(state: unknown): string | undefined {
	const key: unknown = isRecord(state) ? Reflect.get(state, "softReminderKey") : undefined;
	return typeof key === "string" ? key : undefined;
}

const REMINDER_SCAN_PAGE_SIZE = 128;
const EXCLUDED_STOP_REASONS = new Set(["aborted", "error", "deferred"]);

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

export type PendingReminderScan =
	| { readonly pending: true; readonly text: string }
	| { readonly pending: false; readonly tipEntry: EntryRecord | undefined };

export async function pendingSoftReminderText(
	api: HookApi,
	context: PosthorseContext,
): Promise<PendingReminderScan> {
	let sawCompletedAssistant = false;
	let sawTerminalAssistant = false;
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
			if (entry.kind === POSTHORSE_REMINDER_ENTRY_KIND) {
				return sawCompletedAssistant
					? { pending: false, tipEntry }
					: { pending: true, text: reminderEntryText(entry) };
			}
			if (entry.head !== undefined) {
				return { pending: false, tipEntry };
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
				? { pending: false, tipEntry }
				: { pending: true, text: POSTHORSE_SOFT_REMINDER_TEXT };
		}
		cursor = page.next;
	}
}

export type ConsumedReminderState = {
	readonly key: string;
	readonly requestHeadTag: string;
	readonly lastScanned: EntryCheckpoint;
};

export function reminderStateWeight(state: ConsumedReminderState): number {
	return state.key.length + state.requestHeadTag.length + state.lastScanned.kind.length + 32;
}

type ReminderComposition = {
	readonly notesAvailable: boolean;
	readonly compaction: { readonly enabled: boolean; readonly softReminder?: unknown };
	readonly budget: { readonly state: string };
};

function isSoftReminderDeliverable(composition: ReminderComposition | undefined): boolean {
	return (
		composition !== undefined &&
		composition.notesAvailable &&
		composition.compaction.enabled &&
		composition.budget.state === "enabled" &&
		hostSoftReminderConfigured(composition.compaction)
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
	const state = await api.snapshot(primitives.AgentDoc, api.conversationId, context);
	const key = hostSoftReminderKey(state);
	if (key === undefined || !key.startsWith(POSTHORSE_SOFT_REMINDER_KEY_PREFIX)) {
		return messages;
	}
	const convKey = await loaders.loadConvKey();
	const reqHeadTag = requestHeadTag(messages);
	const consumed = convKey === undefined ? undefined : consumedReminders.get(convKey);
	if (
		convKey !== undefined &&
		consumed !== undefined &&
		consumed.key === key &&
		consumed.requestHeadTag === reqHeadTag
	) {
		const delta = await scanEntriesDeltaSince(
			api,
			consumed.lastScanned,
			(entry) => entry.kind === POSTHORSE_REMINDER_ENTRY_KIND || entry.head !== undefined,
			context,
		);
		if (delta.kind === "unchanged") {
			consumedReminders.set(convKey, {
				key,
				requestHeadTag: reqHeadTag,
				lastScanned: delta.tip,
			});
			return messages;
		}
	}
	if (!isSoftReminderDeliverable(await loaders.loadComposition())) {
		return messages;
	}
	const scan = await pendingSoftReminderText(api, context);
	if (!scan.pending) {
		if (convKey !== undefined && scan.tipEntry !== undefined) {
			consumedReminders.set(convKey, {
				key,
				requestHeadTag: reqHeadTag,
				lastScanned: entryCheckpoint(scan.tipEntry),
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
