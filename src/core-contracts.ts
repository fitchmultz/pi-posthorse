export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ImmutableMembers<T> = { readonly [Key in keyof T]: Immutable<T[Key]> };

/** Plain arrays short-circuit to `readonly Immutable<Item>[]` to avoid TS5114 on recursive message arrays. */
export type Immutable<T> = T extends
	| string
	| number
	| boolean
	| bigint
	| symbol
	| null
	| undefined
	| ((...args: never[]) => unknown)
	? T
	: T extends readonly (infer Item)[]
		? "0" extends keyof T
			? ImmutableMembers<T>
			: Item[] extends T
				? readonly Immutable<Item>[]
				: ImmutableMembers<T>
		: T extends object
			? ImmutableMembers<T>
			: T;

export type CompactionPolicy = {
	readonly enabled: boolean;
	readonly reserveTokens: number;
	readonly keepRecentTokens?: number | undefined;
};
export const PROVIDER_SUMMARY_MODES = ["off", "auto", "prefix", "window"] as const;

export function isProviderSummaryMode(
	value: unknown,
): value is (typeof PROVIDER_SUMMARY_MODES)[number] {
	return PROVIDER_SUMMARY_MODES.some((mode) => mode === value);
}

export type ContextUsage = {
	readonly tokens: number | null;
	readonly contextWindow: number;
	readonly percent: number | null;
};
export type GuidanceToolAvailability = boolean | "deferred";
export type GuidanceTools = {
	readonly newContext: GuidanceToolAvailability;
	readonly getContextRemaining: GuidanceToolAvailability;
};
export type ReplyBlock = {
	readonly quote: string;
	readonly reply: string;
	readonly parts?: readonly { readonly quote: string | null; readonly reply: string }[];
};
export type ImageLike = {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
};
export type JournalImage =
	| ImageLike
	| { readonly type: "image"; readonly mimeType: string; readonly blobRef: string };
export type MediaKind = "image" | "audio" | "video" | "document";
type MediaPayload =
	| { readonly data: string }
	| { readonly blobRef: string }
	| { readonly source: { readonly kind: string } };
export type JournalMedia =
	| JournalImage
	| ({ readonly type: "audio"; readonly mimeType: string } & (
			| { readonly data: string }
			| { readonly blobRef: string }
	  ))
	| ({ readonly type: "video"; readonly mimeType: string } & MediaPayload)
	| ({
			readonly type: "document";
			readonly mimeType: string;
			readonly filename?: string | undefined;
	  } & MediaPayload);
export type ToolCallLike = {
	readonly type?: string | undefined;
	readonly id?: string | undefined;
	readonly name?: string | undefined;
	readonly namespace?: string | undefined;
	readonly arguments?: unknown;
	readonly argumentsError?: string | undefined;
	readonly executionArguments?: unknown;
	readonly async?: boolean | undefined;
};
export const MESSAGE_ORIGIN_KINDS = [
	"human",
	"parent",
	"agent",
	"job",
	"automation",
	"extension",
	"pi",
	"client",
	"unknown",
] as const;

/** Structural so public Pi and journals without the optional field still work. */
export type MessageOrigin = {
	readonly kind: (typeof MESSAGE_ORIGIN_KINDS)[number];
	readonly name?: string | undefined;
};

export type MessageLike = {
	readonly role?: string | undefined;
	readonly origin?: MessageOrigin | undefined;
	readonly api?: string | undefined;
	readonly provider?: string | undefined;
	readonly model?: string | undefined;
	readonly timestamp?: number | undefined;
	readonly sections?: unknown;
	readonly stopReason?: string | undefined;
	readonly errorMessage?: string | undefined;
	readonly content?: unknown;
	readonly summary?: string | undefined;
	readonly toolName?: string | undefined;
	readonly customType?: string | undefined;
	readonly namespace?: string | undefined;
	readonly toolCallId?: string | undefined;
	readonly isError?: boolean | undefined;
	readonly details?: unknown;
	readonly nestedCalls?: unknown;
	readonly command?: string | undefined;
	readonly output?: string | undefined;
	readonly excludeFromContext?: boolean | undefined;
};
export type EntryLike = {
	readonly type?: string | undefined;
	readonly origin?: MessageOrigin | undefined;
	readonly id?: string | undefined;
	readonly parentId?: string | null | undefined;
	readonly timestamp?: string | undefined;
	readonly message?: MessageLike | undefined;
	readonly summary?: string | undefined;
	readonly customType?: string | undefined;
	readonly content?: unknown;
	readonly details?: unknown;
	readonly display?: boolean | undefined;
	readonly data?: unknown;
	readonly cwd?: string | undefined;
	readonly parentSession?: string | undefined;
	readonly firstKeptEntryId?: string | null | undefined;
	readonly providerSummary?: unknown;
	readonly targetId?: string | undefined;
	readonly replacement?: { readonly content: unknown } | null | undefined;
	readonly provider?: string | undefined;
	readonly modelId?: string | undefined;
};
export type WindowedEntry = {
	readonly entry: EntryLike;
	readonly windowId: string;
	readonly userInput: boolean;
	readonly label: string;
	readonly text: string;
	readonly images: readonly JournalImage[];
};
export type ProjectedEntry = {
	readonly sourceEntry: EntryLike;
	readonly messages: readonly MessageLike[];
};
export type HistoryHit = {
	readonly id: string;
	readonly text: string;
	readonly continuationLabel: string;
	readonly headerLength: number;
	readonly priority: 0 | 1;
};
export type ReminderFingerprint = {
	readonly windowId: string;
	readonly contextWindow?: number | undefined;
	readonly reserveTokens?: number | undefined;
};

export const PARENT_TASK_LABEL = "parent task";
export const MAX_HANDOFF_CHARS = 20_000;
export const MAX_AUTOMATIC_HANDOFF_CHARS = 40_000;
export const MAX_RECOVERY_RECORD_CHARS = 4_000;
export const MAX_NOTE_BYTES = 1024 * 1024;
export const MAX_PAGE_CHARS = 40_000;
export type BudgetState = "disabled" | "unsupported" | "enabled";
export const MIN_USABLE_TOKENS = Math.ceil(MAX_HANDOFF_CHARS / 4) * 2;

export function budgetState(enabled: boolean, usable: number): BudgetState {
	if (!enabled) {
		return "disabled";
	}
	return usable >= MIN_USABLE_TOKENS ? "enabled" : "unsupported";
}

/**
 * Select the fresh-context line from an already-computed rollover line: use it when the
 * usable budget is supported, otherwise fall back to the full context window.
 */
export function freshRolloverLine(contextWindow: number, rolloverLine: number | undefined): number {
	return rolloverLine !== undefined && rolloverLine - 1 >= MIN_USABLE_TOKENS
		? rolloverLine
		: contextWindow;
}

/**
 * Automatic recovery records stay at 20,000 chars on small-to-medium contexts (<= 200k) and
 * scale conservatively with larger context windows (10% in chars = 2.5% in tokens, capped at 40,000).
 */
export function automaticHandoffCap(contextWindow: number | undefined): number {
	if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return MAX_HANDOFF_CHARS;
	}
	return Math.min(
		MAX_AUTOMATIC_HANDOFF_CHARS,
		Math.max(MAX_HANDOFF_CHARS, Math.floor(contextWindow / 10)),
	);
}
export const MIN_PAGE_CHARS = 1_000;
export const PAGE_MARGIN_TOKENS = 1_000;
export const ESTIMATED_IMAGE_CHARS = 4_800;
export const REMINDER_TYPE = "posthorse-reminder";
export const POSTHORSE_SOFT_REMINDER_TEXT =
	"[posthorse] Routine task-note update. Update the task's current-state note if it is stale, or write one if the task has none, then continue with the next step in this run.";
/** The session's model may answer an owner question; only the plain tool registration is owner provenance. */
export const OWNER_QUESTION_TOOL = "ask_question";
export const NESTED_QUESTION_TYPE = "fitch-kit-nested-question";
export const OWNER_QUESTION_REPLY_TYPE = "fitch-kit-question-reply";
export const AUTO_HANDOFF_PREFIX = "Automatic context rollover recovery record.";
export const EMPTY_HANDOFF = "Fresh context. Restore relevant notes and history before continuing.";

/**
 * Journal wording is a storage format: recovery reads sessions back, across releases, by
 * matching this exact text. Producers and parsers share one vocabulary, so a wording change
 * is a migration and must keep reading the previous release's journals.
 */
export const BOUNDARY_TYPE = "posthorse-boundary";
export const RESET_DEFERRED_TYPE = "posthorse-reset-deferred";
export const RETAINED_TAIL_TYPE = "posthorse-retained-tail";
export const RETAINED_MARKER_PREFIX = "Context rolled over after entry ";
export const DURABLE_RESET_REQUEST_RECEIPT =
	"Reset requested. The last handoff in this round takes effect even if another tool fails.";
/** The details marker every compaction Posthorse drafts carries; readers reject other values. */
export const POSTHORSE_COMPACTION = 1;

export function posthorseDetails(reason: string): {
	readonly posthorse: typeof POSTHORSE_COMPACTION;
	readonly reason: string;
} {
	return { posthorse: POSTHORSE_COMPACTION, reason };
}

/** Receipt lines the notes tool returns; recovery matches them to record note touches. */
export const NOTE_RECEIPT = {
	wrote: "Wrote ",
	appended: "Appended to ",
	file: "File: ",
	directory: "Notes directory: ",
} as const;

export function noteWriteReceipt(path: string): string {
	return `${NOTE_RECEIPT.wrote}${path}`;
}
export function noteAppendReceipt(path: string): string {
	return `${NOTE_RECEIPT.appended}${path}`;
}
export function noteDeleteReceipt(path: string, existed: boolean): string {
	return existed ? `Deleted ${path}` : `Deleted ${path} (not present)`;
}
export function noteReadHeader(path: string): string {
	return `${NOTE_RECEIPT.file}${path}\n`;
}
export function notesDirectoryHeader(directory: string): string {
	return `${NOTE_RECEIPT.directory}${directory}\n`;
}

export function unknownArray(value: unknown): readonly unknown[] | undefined {
	return Array.isArray(value) ? value : undefined;
}
export function safeJsonStringify(value: unknown): string {
	try {
		const encoded: unknown = JSON.stringify(value);
		return typeof encoded === "string" ? encoded : "undefined";
	} catch {
		return "[unserializable]";
	}
}
export function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}
export function errorCode(error: unknown): string | undefined {
	return isRecord(error) ? optionalString(error["code"]) : undefined;
}
export function formatCount(value: number): string {
	return value.toLocaleString("en-US");
}
/** Some models send every optional argument; an empty string means the argument was omitted. */
export function presentText(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}
export function requireValue(
	value: string | undefined,
	name: string,
	op: string,
	repair?: string,
): string {
	if (value === undefined || value === "") {
		throw new Error(repair ?? `"${name}" is required for op "${op}".`);
	}
	return value;
}
export function isReminderType(customType: unknown): boolean {
	return customType === REMINDER_TYPE;
}

export const NOTE_LIST_DEFAULT_LIMIT = 100;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
export const HISTORY_SEARCH_DEFAULT_LIMIT = 10;
export const HISTORY_SEARCH_MAX_LIMIT = 50;

export function prepareHistoryArguments(args: unknown): unknown {
	if (!isRecord(args) || !Object.hasOwn(args, "operation")) {
		return args;
	}
	const { operation, ...rest } = args;
	if (operation === undefined) {
		return rest;
	}
	if (Object.hasOwn(args, "op") && args["op"] !== undefined && args["op"] !== operation) {
		return args;
	}
	return { ...rest, op: operation };
}

export const DURABLE_SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
export const DURABLE_SUMMARY_SUFFIX = "\n</summary>";

export function validateRelativeNotePath(
	rawPath: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
	if (
		!rawPath.isWellFormed() ||
		rawPath.trim() === "" ||
		/[\p{Cc}\p{Bidi_Control}\u200b\u2028\u2029\ufeff\ufff9-\ufffb]|\\|^\/|^[A-Za-z]:/u.test(
			rawPath,
		)
	) {
		return { ok: false, error: "Use a non-empty relative note path with forward slashes." };
	}
	for (const part of rawPath.split("/")) {
		if (part === "" || part === "." || part === "..") {
			return { ok: false, error: "Note paths cannot contain empty, '.', or '..' segments." };
		}
		const normalized = part.toLowerCase();
		if (normalized === ".forks" || normalized.startsWith(".posthorse-")) {
			return {
				ok: false,
				error: "Note paths cannot use reserved .forks or .posthorse-* names.",
			};
		}
	}
	return { ok: true, path: rawPath };
}

export function stripDurableSummaryEnvelope(text: string): {
	readonly wrapped: boolean;
	readonly body: string;
} {
	if (
		text.length < DURABLE_SUMMARY_PREFIX.length + DURABLE_SUMMARY_SUFFIX.length ||
		!text.startsWith(DURABLE_SUMMARY_PREFIX) ||
		!text.endsWith(DURABLE_SUMMARY_SUFFIX)
	) {
		return { wrapped: false, body: text };
	}
	return {
		wrapped: true,
		body: text.slice(DURABLE_SUMMARY_PREFIX.length, -DURABLE_SUMMARY_SUFFIX.length),
	};
}
