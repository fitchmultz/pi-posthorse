import {
	admin,
	bool,
	editor,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { posthorse } from "./plugin.ts";

const tokens = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const positiveTokens = int({ min: 1, max: Number.MAX_SAFE_INTEGER });
// Chord's numeric bounds are inclusive. Durable requires 0 < threshold < 1 and 0 < fraction <= 1.
const threshold = num({ min: Number.MIN_VALUE, max: 1 - Number.EPSILON / 2 });
const bandFraction = num({ min: Number.MIN_VALUE, max: 1 });

export const PROVIDER_SUMMARIES = ["off", "auto", "prefix", "window"] as const;
export type ProviderSummaryMode = (typeof PROVIDER_SUMMARIES)[number];
const providerSummarySchema = oneOf(...PROVIDER_SUMMARIES);

const compactionFields = {
	enabled: opt(bool()),
	reserveTokens: opt(tokens),
	keepRecentTokens: opt(tokens),
	backgroundTokens: opt(tokens),
	providerSummary: opt(providerSummarySchema),
	softReminder: opt(
		obj({
			threshold: opt(threshold),
			band: opt(
				obj({
					maxTokens: positiveTokens,
					fraction: bandFraction,
				}),
			),
		}),
	),
};

export const Compaction = obj(compactionFields);
export type CompactionValue = Static<typeof Compaction>;

export const FileFallback = obj({
	...compactionFields,
	proactiveNewContext: opt(bool()),
});
export type FileFallbackValue = Static<typeof FileFallback>;

export const HostDefaults = obj({
	enabled: bool(),
	reserveTokens: tokens,
	keepRecentTokens: tokens,
	backgroundTokens: tokens,
	providerSummary: opt(providerSummarySchema),
	supportsAutoProviderSummary: bool(),
	softReminderThreshold: opt(threshold),
});
export type HostDefaultsValue = Static<typeof HostDefaults>;

export const FallbackCompaction = union([
	obj({ kind: lit("hold") }),
	obj({ kind: lit("apply"), compaction: FileFallback }),
]);
export type FallbackCompactionValue = Static<typeof FallbackCompaction>;

export const PosthorseFileSettings = posthorse.remote("file-settings", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		compaction: FileFallback,
		fallback: FallbackCompaction,
	},
});

export const NewContextOutcome = oneOf("reset", "already-fresh");
export type NewContextOutcomeValue = Static<typeof NewContextOutcome>;

export const RolloverOutcome = oneOf("rolled-over", "aborted");
export type RolloverOutcomeValue = Static<typeof RolloverOutcome>;

export const PosthorseContextControl = posthorse.remote("context-control", {
	version: 1,
	params: { session: SessionId, conversation: ConversationKey },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		newContext: method(obj({}), NewContextOutcome),
		rollover: method(obj({}), RolloverOutcome),
	},
	ticks: {
		configure: { gives: ["newContext", "rollover"] },
	},
});

export const settingsFields = {
	enabled: union([bool(), nul()]),
	proactiveNewContext: union([bool(), nul()]),
	reserveTokens: union([tokens, nul()]),
	keepRecentTokens: union([tokens, nul()]),
	backgroundTokens: union([tokens, nul()]),
	providerSummary: union([providerSummarySchema, nul()]),
	softReminderThreshold: union([threshold, nul()]),
	softReminderBandMaxTokens: union([positiveTokens, nul()]),
	softReminderBandFraction: union([bandFraction, nul()]),
};
export const PosthorseSettingsStateSchema = obj(settingsFields);
export type PosthorseSettingsState = Static<typeof PosthorseSettingsStateSchema>;

/** Stored document schema keeps newly added fields optional for backwards compatibility. */
export const StoredPosthorseSettingsStateSchema = obj({
	...settingsFields,
	proactiveNewContext: opt(settingsFields.proactiveNewContext),
});
export type StoredPosthorseSettingsState = Static<typeof StoredPosthorseSettingsStateSchema>;

export const DEFAULT_POSTHORSE_SETTINGS: PosthorseSettingsState = {
	enabled: null,
	proactiveNewContext: null,
	reserveTokens: null,
	keepRecentTokens: null,
	backgroundTokens: null,
	providerSummary: null,
	softReminderThreshold: null,
	softReminderBandMaxTokens: null,
	softReminderBandFraction: null,
};

export const settingsChanges = obj({
	enabled: opt(settingsFields.enabled),
	proactiveNewContext: opt(settingsFields.proactiveNewContext),
	reserveTokens: opt(settingsFields.reserveTokens),
	keepRecentTokens: opt(settingsFields.keepRecentTokens),
	backgroundTokens: opt(settingsFields.backgroundTokens),
	providerSummary: opt(settingsFields.providerSummary),
	softReminderThreshold: opt(settingsFields.softReminderThreshold),
	softReminderBandMaxTokens: opt(settingsFields.softReminderBandMaxTokens),
	softReminderBandFraction: opt(settingsFields.softReminderBandFraction),
});
export type PosthorseSettingsPatch = Static<typeof settingsChanges>;

export const SETTINGS_FIELDS = [
	"enabled",
	"proactiveNewContext",
	"reserveTokens",
	"keepRecentTokens",
	"backgroundTokens",
	"providerSummary",
	"softReminderThreshold",
	"softReminderBandMaxTokens",
	"softReminderBandFraction",
] as const;

export const SETTINGS_READ = [...SETTINGS_FIELDS, "fileFallback", "hostDefaults"] as const;

export const PosthorseSettingsKind = posthorse.thing("settings", {
	version: 1,
	make: { atLeast: { people: editor, agents: admin } },
	placeAtLeast: { people: editor, agents: admin },
	override: true,
	state: {
		...settingsFields,
		fileFallback: FileFallback,
		hostDefaults: HostDefaults,
	},
	methods: { configure: method(settingsChanges) },
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: SETTINGS_READ,
			atLeast: viewer,
		},
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			gives: ["read", "configure"],
			atLeast: editor,
		},
	},
	input: settingsChanges,
	seed: { name: "Posthorse settings", input: {} },
});

export function normalizeSettingsState(
	stored: StoredPosthorseSettingsState,
): PosthorseSettingsState {
	return {
		...stored,
		proactiveNewContext: stored.proactiveNewContext ?? null,
	};
}

export function applySettingsPatch(
	current: StoredPosthorseSettingsState,
	patch: PosthorseSettingsPatch,
): PosthorseSettingsState {
	const normalized = normalizeSettingsState(current);
	return {
		enabled: patch.enabled === undefined ? normalized.enabled : patch.enabled,
		proactiveNewContext:
			patch.proactiveNewContext === undefined
				? normalized.proactiveNewContext
				: patch.proactiveNewContext,
		reserveTokens:
			patch.reserveTokens === undefined ? normalized.reserveTokens : patch.reserveTokens,
		keepRecentTokens:
			patch.keepRecentTokens === undefined
				? normalized.keepRecentTokens
				: patch.keepRecentTokens,
		backgroundTokens:
			patch.backgroundTokens === undefined
				? normalized.backgroundTokens
				: patch.backgroundTokens,
		providerSummary:
			patch.providerSummary === undefined
				? normalized.providerSummary
				: patch.providerSummary,
		softReminderThreshold:
			patch.softReminderThreshold === undefined
				? normalized.softReminderThreshold
				: patch.softReminderThreshold,
		softReminderBandMaxTokens:
			patch.softReminderBandMaxTokens === undefined
				? normalized.softReminderBandMaxTokens
				: patch.softReminderBandMaxTokens,
		softReminderBandFraction:
			patch.softReminderBandFraction === undefined
				? normalized.softReminderBandFraction
				: patch.softReminderBandFraction,
	};
}

export type PosthorseNumericField =
	| "reserveTokens"
	| "keepRecentTokens"
	| "backgroundTokens"
	| "softReminderThreshold"
	| "softReminderBandMaxTokens"
	| "softReminderBandFraction";

export type NumericValidationKey =
	| "invalidNonNegativeInt"
	| "invalidPositiveInt"
	| "invalidThreshold"
	| "invalidBandFraction";

export type NumericParseResult =
	| { readonly ok: true; readonly value: number | null }
	| { readonly ok: false; readonly key: NumericValidationKey };

function parseIntegerInput(
	trimmed: string,
	min: number,
	key: "invalidNonNegativeInt" | "invalidPositiveInt",
): NumericParseResult {
	let digits: string;
	if (/^\d+$/u.test(trimmed)) {
		digits = trimmed;
	} else if (/^\d{1,3}([,. \u00a0\u202f])\d{3}(?:\1\d{3})*$/u.test(trimmed)) {
		digits = trimmed.replaceAll(/[,. \u00a0\u202f]/gu, "");
	} else {
		return { ok: false, key };
	}
	const parsed = Number(digits);
	return Number.isSafeInteger(parsed) && parsed >= min
		? { ok: true, value: parsed }
		: { ok: false, key };
}

function parseFractionInput(
	trimmed: string,
	inclusiveMax: boolean,
	key: "invalidThreshold" | "invalidBandFraction",
): NumericParseResult {
	if (!/^(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
		return { ok: false, key };
	}
	const parsed = Number(trimmed.replace(",", "."));
	const inRange = inclusiveMax ? parsed > 0 && parsed <= 1 : parsed > 0 && parsed < 1;
	return Number.isFinite(parsed) && inRange ? { ok: true, value: parsed } : { ok: false, key };
}

export function formatPosthorseNumericInput(value: number | null): string {
	if (value === null) {
		return "";
	}
	const raw = String(value);
	const match = /^(\d+)(?:\.(\d+))?[eE]-(\d+)$/u.exec(raw);
	if (match === null) {
		return raw;
	}
	const [, whole = "", frac = "", expText = "0"] = match;
	const zeros = Number(expText) - whole.length;
	return zeros >= 0 ? `0.${"0".repeat(zeros)}${whole}${frac}` : raw;
}

export function parsePosthorseNumericInput(
	field: PosthorseNumericField,
	raw: string,
): NumericParseResult {
	const trimmed = raw.trim();
	if (trimmed === "") {
		return { ok: true, value: null };
	}
	if (field === "softReminderBandMaxTokens") {
		return parseIntegerInput(trimmed, 1, "invalidPositiveInt");
	}
	if (field === "reserveTokens" || field === "keepRecentTokens" || field === "backgroundTokens") {
		return parseIntegerInput(trimmed, 0, "invalidNonNegativeInt");
	}
	if (field === "softReminderThreshold") {
		return parseFractionInput(trimmed, false, "invalidThreshold");
	}
	return parseFractionInput(trimmed, true, "invalidBandFraction");
}

export function hasAnySettingsOverride(values: PosthorseSettingsState): boolean {
	return SETTINGS_FIELDS.some((field) => values[field] !== null);
}

function mergeSoftReminder(
	fallback: CompactionValue["softReminder"],
	override: PosthorseSettingsState,
): CompactionValue["softReminder"] {
	const reminderThreshold = override.softReminderThreshold ?? fallback?.threshold;
	const bandMaxTokens = override.softReminderBandMaxTokens ?? fallback?.band?.maxTokens;
	const bandFractionValue = override.softReminderBandFraction ?? fallback?.band?.fraction;
	const band =
		bandMaxTokens !== undefined && bandFractionValue !== undefined
			? { maxTokens: bandMaxTokens, fraction: bandFractionValue }
			: undefined;
	if (reminderThreshold === undefined && band === undefined) {
		return undefined;
	}
	return {
		...(reminderThreshold === undefined ? {} : { threshold: reminderThreshold }),
		...(band === undefined ? {} : { band }),
	};
}

export function resolveProactiveNewContext(
	fallback: FileFallbackValue,
	override: PosthorseSettingsState | undefined,
): boolean {
	return override?.proactiveNewContext ?? fallback.proactiveNewContext ?? false;
}

function mergeDefined<T>(override: T | null | undefined, fallback: T | undefined): T | undefined {
	return override ?? fallback;
}

export function mergeCompactionSettings(
	fallback: CompactionValue,
	override: PosthorseSettingsState | undefined,
): CompactionValue {
	const enabled = mergeDefined(override?.enabled, fallback.enabled);
	const reserveTokens = mergeDefined(override?.reserveTokens, fallback.reserveTokens);
	const keepRecentTokens = mergeDefined(override?.keepRecentTokens, fallback.keepRecentTokens);
	const backgroundTokens = mergeDefined(override?.backgroundTokens, fallback.backgroundTokens);
	const providerSummary = mergeDefined(override?.providerSummary, fallback.providerSummary);
	const softReminder =
		override === undefined
			? fallback.softReminder
			: mergeSoftReminder(fallback.softReminder, override);
	return {
		...(enabled === undefined ? {} : { enabled }),
		...(reserveTokens === undefined ? {} : { reserveTokens }),
		...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
		...(backgroundTokens === undefined ? {} : { backgroundTokens }),
		...(providerSummary === undefined ? {} : { providerSummary }),
		...(softReminder === undefined ? {} : { softReminder }),
	};
}
