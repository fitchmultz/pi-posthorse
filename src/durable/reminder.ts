import type { ConversationId, HookResult, InputEntry, TaskId } from "@earendil-works/pi-durable";
import { isRecord, POSTHORSE_SOFT_REMINDER_TEXT } from "../core-contracts.ts";

export const POSTHORSE_REMINDER_ENTRY_KIND = "posthorse.reminder";
export const POSTHORSE_SOFT_REMINDER_KEY_PREFIX = "posthorse-reminder:";
export const DEFAULT_SOFT_REMINDER_THRESHOLD = 0.9;

type ReminderInput = {
	readonly conversationId: ConversationId;
	readonly taskId: TaskId;
	readonly tokens: number;
	readonly threshold: number;
	readonly contextWindow: number;
};

export type SoftReminderSettings = {
	readonly threshold: number;
	readonly hook: (
		input: ReminderInput,
	) => HookResult<{ readonly key: string; readonly entry: InputEntry }>;
};

function validThreshold(threshold: unknown): boolean {
	return typeof threshold === "number" && threshold > 0 && threshold < 1;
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
}: { readonly threshold?: number } = {}): {
	readonly threshold: number;
	readonly hook: typeof checkpoint;
} {
	if (!validThreshold(threshold)) {
		throw new RangeError("Soft reminder threshold must be greater than 0 and less than 1.");
	}
	return { threshold, hook: checkpoint };
}

export function hostSoftReminderConfigured(policy: { readonly softReminder?: unknown }): boolean {
	const reminder = policy.softReminder;
	return (
		isRecord(reminder) &&
		validThreshold(reminder.threshold) &&
		typeof reminder.hook === "function"
	);
}

export function hostSoftReminderKey(state: unknown): string | undefined {
	const key: unknown = isRecord(state) ? Reflect.get(state, "softReminderKey") : undefined;
	return typeof key === "string" && key.length > 0 ? key : undefined;
}
