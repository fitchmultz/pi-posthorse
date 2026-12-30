import type { InputOf } from "@earendil-works/pi-roam/v1";
import type { MakeProps } from "@earendil-works/pi-roam/v1/web";
import {
	DEFAULT_POSTHORSE_SETTINGS,
	type FileFallbackValue,
	formatPosthorseNumericInput,
	type HostDefaultsValue,
	type NumericValidationKey,
	parsePosthorseNumericInput,
	type PosthorseNumericField,
	type PosthorseSettingsKind,
	type PosthorseSettingsState,
	type ProviderSummaryMode,
} from "./own.ts";

export type NumericGroup = "budgets" | "reminders";
export type SettingsGroup = "rollover" | NumericGroup | "reset";
export type EnabledChoice = "default" | "enabled" | "disabled";
export type ProviderSummaryChoice = "default" | ProviderSummaryMode;
export type NumericField = PosthorseNumericField;
export type DraftMap = Partial<Record<NumericField, string>>;
export type ValidationKey = NumericValidationKey;
export type ValidationProblem = {
	readonly field: NumericField;
	readonly group: NumericGroup;
	readonly key: ValidationKey;
};
export type Problems = Partial<Record<NumericField, ValidationProblem>>;
export type SettingsMakeProps = MakeProps<InputOf<typeof PosthorseSettingsKind>>;
export type OverriddenValues = {
	readonly values: PosthorseSettingsState;
	readonly fileFallback: FileFallbackValue | undefined;
	readonly hostDefaults: HostDefaultsValue | undefined;
};
export type MakeDraftValidation = {
	readonly previewValues: PosthorseSettingsState;
	readonly firstProblem: ValidationProblem | undefined;
};

export const DEFAULT_START: OverriddenValues = {
	values: DEFAULT_POSTHORSE_SETTINGS,
	fileFallback: undefined,
	hostDefaults: undefined,
};

export const NUMERIC_GROUPS: Readonly<Record<NumericField, NumericGroup>> = {
	reserveTokens: "budgets",
	keepRecentTokens: "budgets",
	backgroundTokens: "budgets",
	softReminderThreshold: "reminders",
	softReminderBandMaxTokens: "reminders",
	softReminderBandFraction: "reminders",
};

export const BUDGET_FIELDS: readonly NumericField[] = [
	"reserveTokens",
	"keepRecentTokens",
	"backgroundTokens",
];
export const REMINDER_FIELDS: readonly NumericField[] = [
	"softReminderThreshold",
	"softReminderBandMaxTokens",
	"softReminderBandFraction",
];
export const ALL_NUMERIC_FIELDS: readonly NumericField[] = [...BUDGET_FIELDS, ...REMINDER_FIELDS];

export const SUMMARY_MESSAGE_KEYS: Readonly<
	Record<
		ProviderSummaryMode,
		| "providerSummaryOff"
		| "providerSummaryAuto"
		| "providerSummaryPrefix"
		| "providerSummaryWindow"
	>
> = {
	off: "providerSummaryOff",
	auto: "providerSummaryAuto",
	prefix: "providerSummaryPrefix",
	window: "providerSummaryWindow",
};

export function enabledChoiceOf(value: boolean | null): EnabledChoice {
	if (value === null) {
		return "default";
	}
	return value ? "enabled" : "disabled";
}

export function enabledValueOf(choice: EnabledChoice): boolean | null {
	switch (choice) {
		case "default":
			return null;
		case "enabled":
			return true;
		case "disabled":
			return false;
	}
}

export function numericFallbackOf(
	field: NumericField,
	fallback: FileFallbackValue | undefined,
): number | undefined {
	if (fallback === undefined) {
		return undefined;
	}
	switch (field) {
		case "reserveTokens":
			return fallback.reserveTokens;
		case "keepRecentTokens":
			return fallback.keepRecentTokens;
		case "backgroundTokens":
			return fallback.backgroundTokens;
		case "softReminderThreshold":
			return fallback.softReminder?.threshold;
		case "softReminderBandMaxTokens":
			return fallback.softReminder?.band?.maxTokens;
		case "softReminderBandFraction":
			return fallback.softReminder?.band?.fraction;
	}
}

export function hostNumericDefaultOf(
	field: NumericField,
	defaults: HostDefaultsValue | undefined,
): number | undefined {
	if (defaults === undefined) {
		return undefined;
	}
	switch (field) {
		case "reserveTokens":
			return defaults.reserveTokens;
		case "keepRecentTokens":
			return defaults.keepRecentTokens;
		case "backgroundTokens":
			return defaults.backgroundTokens;
		case "softReminderThreshold":
			return defaults.softReminderThreshold;
		case "softReminderBandMaxTokens":
		case "softReminderBandFraction":
			return undefined;
	}
}

export function isTokenField(field: NumericField): boolean {
	return (
		field === "reserveTokens" ||
		field === "keepRecentTokens" ||
		field === "backgroundTokens" ||
		field === "softReminderBandMaxTokens"
	);
}

export function hasFileFallback(
	fallback: FileFallbackValue | undefined,
	hostDefaults: HostDefaultsValue | undefined,
): boolean {
	if (fallback === undefined) {
		return false;
	}
	const summarySupported =
		hostDefaults === undefined || hostDefaults.providerSummary !== undefined;
	const remindersSupported =
		hostDefaults === undefined || hostDefaults.softReminderThreshold !== undefined;
	return (
		fallback.enabled !== undefined ||
		fallback.proactiveNewContext !== undefined ||
		fallback.reserveTokens !== undefined ||
		fallback.keepRecentTokens !== undefined ||
		fallback.backgroundTokens !== undefined ||
		(summarySupported && fallback.providerSummary !== undefined) ||
		(remindersSupported &&
			(fallback.softReminder?.threshold !== undefined ||
				fallback.softReminder?.band !== undefined))
	);
}

export function hasIncompleteBand(
	values: PosthorseSettingsState,
	fileFallback: FileFallbackValue | undefined,
): boolean {
	const effectiveBandMax =
		values.softReminderBandMaxTokens ?? fileFallback?.softReminder?.band?.maxTokens;
	const effectiveBandFraction =
		values.softReminderBandFraction ?? fileFallback?.softReminder?.band?.fraction;
	return (effectiveBandMax !== undefined) !== (effectiveBandFraction !== undefined);
}

export function settingsStateFromData(data: PosthorseSettingsState): PosthorseSettingsState {
	return {
		enabled: data.enabled,
		proactiveNewContext: data.proactiveNewContext,
		reserveTokens: data.reserveTokens,
		keepRecentTokens: data.keepRecentTokens,
		backgroundTokens: data.backgroundTokens,
		providerSummary: data.providerSummary,
		softReminderThreshold: data.softReminderThreshold,
		softReminderBandMaxTokens: data.softReminderBandMaxTokens,
		softReminderBandFraction: data.softReminderBandFraction,
	};
}

export function pruneMatchingDrafts(
	current: DraftMap,
	committed: PosthorseSettingsState,
): DraftMap {
	let changed = false;
	const next: DraftMap = {};
	for (const field of ALL_NUMERIC_FIELDS) {
		const text = current[field];
		if (text === undefined) {
			continue;
		}
		if (text.trim() === formatPosthorseNumericInput(committed[field])) {
			changed = true;
			continue;
		}
		next[field] = text;
	}
	return changed ? next : current;
}

export function pruneSubmittedDrafts(current: DraftMap, submitted: DraftMap): DraftMap {
	let changed = false;
	const next: DraftMap = {};
	for (const field of ALL_NUMERIC_FIELDS) {
		const text = current[field];
		if (text === undefined) {
			continue;
		}
		if (Object.hasOwn(submitted, field) && submitted[field] === text) {
			changed = true;
			continue;
		}
		next[field] = text;
	}
	return changed ? next : current;
}

export function updateDraft(
	current: DraftMap,
	field: NumericField,
	text: string,
	committedValue: number | null,
): DraftMap {
	if (text.trim() === formatPosthorseNumericInput(committedValue)) {
		if (!Object.hasOwn(current, field)) {
			return current;
		}
		const { [field]: _removed, ...rest } = current;
		return rest;
	}
	return { ...current, [field]: text };
}

export function removeProblem(current: Problems, field: NumericField): Problems {
	if (current[field] === undefined) {
		return current;
	}
	const { [field]: _removed, ...rest } = current;
	return rest;
}

export function validateMakeDrafts(
	base: PosthorseSettingsState,
	drafts: DraftMap,
): MakeDraftValidation {
	const previewValues = { ...base };
	let firstProblem: ValidationProblem | undefined;
	for (const field of ALL_NUMERIC_FIELDS) {
		const raw = drafts[field];
		if (raw === undefined) {
			continue;
		}
		const parsed = parsePosthorseNumericInput(field, raw);
		if (!parsed.ok) {
			firstProblem ??= { field, group: NUMERIC_GROUPS[field], key: parsed.key };
		} else {
			previewValues[field] = parsed.value;
		}
	}
	return { previewValues, firstProblem };
}
