import { Button, Stack } from "@earendil-works/elanor-react";
import { type InputOf, reportError, type ThingId } from "@earendil-works/pi-roam/v1";
import {
	ActionRow,
	ErrorLine,
	InputRow,
	type MakeProps,
	PickRow,
	RestartAltIcon,
	RowHeading,
	RowList,
	RowNote,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
	useOverriddenStart,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import { messages } from "./messages.ts";
import {
	applySettingsPatch,
	DEFAULT_POSTHORSE_SETTINGS,
	type FileFallbackValue,
	formatPosthorseNumericInput,
	hasAnySettingsOverride,
	type HostDefaultsValue,
	type NumericValidationKey,
	parsePosthorseNumericInput,
	type PosthorseNumericField,
	PosthorseSettingsKind,
	type PosthorseSettingsPatch,
	type PosthorseSettingsState,
	PROVIDER_SUMMARIES,
	type ProviderSummaryMode,
	SETTINGS_READ,
} from "./own.ts";
import styles from "./settings-ui.module.css";

type NumericGroup = "budgets" | "reminders";
type SettingsGroup = "rollover" | NumericGroup | "reset";
type EnabledChoice = "default" | "enabled" | "disabled";
type ProviderSummaryChoice = "default" | ProviderSummaryMode;
type NumericField = PosthorseNumericField;
type DraftMap = Partial<Record<NumericField, string>>;
type ValidationKey = NumericValidationKey;
type ValidationProblem = {
	readonly field: NumericField;
	readonly group: NumericGroup;
	readonly key: ValidationKey;
};
type Problems = Partial<Record<NumericField, ValidationProblem>>;
type SettingsMakeProps = MakeProps<InputOf<typeof PosthorseSettingsKind>>;
type OverriddenValues = {
	readonly values: PosthorseSettingsState;
	readonly fileFallback: FileFallbackValue | undefined;
	readonly hostDefaults: HostDefaultsValue | undefined;
};

const DEFAULT_START: OverriddenValues = {
	values: DEFAULT_POSTHORSE_SETTINGS,
	fileFallback: undefined,
	hostDefaults: undefined,
};

const NUMERIC_GROUPS: Readonly<Record<NumericField, NumericGroup>> = {
	reserveTokens: "budgets",
	keepRecentTokens: "budgets",
	backgroundTokens: "budgets",
	softReminderThreshold: "reminders",
	softReminderBandMaxTokens: "reminders",
	softReminderBandFraction: "reminders",
};

const BUDGET_FIELDS: readonly NumericField[] = [
	"reserveTokens",
	"keepRecentTokens",
	"backgroundTokens",
];
const REMINDER_FIELDS: readonly NumericField[] = [
	"softReminderThreshold",
	"softReminderBandMaxTokens",
	"softReminderBandFraction",
];
const ALL_NUMERIC_FIELDS: readonly NumericField[] = [...BUDGET_FIELDS, ...REMINDER_FIELDS];

const SUMMARY_MESSAGE_KEYS: Readonly<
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

function enabledChoiceOf(value: boolean | null): EnabledChoice {
	if (value === null) {
		return "default";
	}
	return value ? "enabled" : "disabled";
}

function enabledValueOf(choice: EnabledChoice): boolean | null {
	switch (choice) {
		case "default":
			return null;
		case "enabled":
			return true;
		case "disabled":
			return false;
	}
}

function numericFallbackOf(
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

function hostNumericDefaultOf(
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

function isTokenField(field: NumericField): boolean {
	return (
		field === "reserveTokens" ||
		field === "keepRecentTokens" ||
		field === "backgroundTokens" ||
		field === "softReminderBandMaxTokens"
	);
}

function hasFileFallback(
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

function NumericSettingRow({
	field,
	value,
	draft,
	fallback,
	hostDefault,
	fallbackKnown,
	unsupported,
	pending,
	saving,
	problem,
	mode,
	onDraft,
	onCommit,
}: {
	readonly field: NumericField;
	readonly value: number | null;
	readonly draft: string | undefined;
	readonly fallback: number | undefined;
	readonly hostDefault: number | undefined;
	readonly fallbackKnown: boolean;
	readonly unsupported: boolean;
	readonly pending: boolean;
	readonly saving: boolean;
	readonly problem: ValidationProblem | undefined;
	readonly mode: "readonly" | "live" | "make";
	readonly onDraft?: (field: NumericField, text: string) => void;
	readonly onCommit?: (field: NumericField) => void;
}): ReactElement {
	const { t } = useMessages(messages);
	const label = t(field);
	const description = t(`${field}Description`);
	const tokens = isTokenField(field);

	const fallbackDisplay = (): string => {
		if (!fallbackKnown) {
			return t("defaultOption");
		}
		if (unsupported) {
			return t("notSupportedOnHost");
		}
		if (fallback !== undefined) {
			return tokens ? t("fromFileTokens", fallback) : t("fromFileFraction", fallback);
		}
		if (hostDefault !== undefined) {
			return tokens
				? t("hostDefaultTokens", hostDefault)
				: t("hostDefaultFraction", hostDefault);
		}
		if (
			field === "softReminderThreshold" ||
			field === "softReminderBandMaxTokens" ||
			field === "softReminderBandFraction"
		) {
			return t("unset");
		}
		return t("hostDefault");
	};

	if (mode === "readonly") {
		let shown: string;
		if (value === null) {
			shown = fallbackDisplay();
		} else if (tokens) {
			shown = t("tokens", value);
		} else {
			shown = t("fraction", value);
		}
		return (
			<ValueRow
				data={{ "data-posthorse-setting": field }}
				description={description}
				label={label}
				value={shown}
			/>
		);
	}

	const committedText = formatPosthorseNumericInput(value);
	const dirty = draft !== undefined && draft.trim() !== committedText;
	const shownText = dirty ? draft : committedText;
	const canSave = dirty && !pending;
	return (
		<InputRow
			data={{
				"data-posthorse-setting": field,
				...(problem === undefined ? {} : { "data-posthorse-invalid": "" }),
			}}
			description={
				problem === undefined ? (
					description
				) : (
					<>
						{description}{" "}
						<span role="alert">
							{label}: {t(problem.key)}
						</span>
					</>
				)
			}
			label={label}
			onChange={(next) => {
				onDraft?.(field, next);
			}}
			placeholder={fallbackDisplay()}
			value={shownText}
			{...(mode === "live" && onCommit !== undefined
				? {
						onSubmit: () => {
							if (canSave) {
								onCommit(field);
							}
						},
						end: (
							<Button
								aria-label={`${t("save")}: ${label}`}
								data-posthorse-save={field}
								disabled={!canSave}
								focusableWhenDisabled
								hierarchy="secondary"
								onClick={() => {
									if (canSave) {
										onCommit(field);
									}
								}}
								pending={saving}
								tabIndex={canSave || saving ? undefined : -1}
							>
								{t("save")}
							</Button>
						),
					}
				: {})}
		/>
	);
}

function RolloverSection({
	values,
	fileFallback,
	hostDefaults,
	pending,
	error,
	onPatch,
}: {
	readonly values: PosthorseSettingsState;
	readonly fileFallback: FileFallbackValue | undefined;
	readonly hostDefaults: HostDefaultsValue | undefined;
	readonly pending: boolean;
	readonly error?: string | undefined;
	readonly onPatch?: (patch: PosthorseSettingsPatch, group: SettingsGroup) => void;
}): ReactElement {
	const { t } = useMessages(messages);

	const enabledOptions = useMemo(() => {
		let defaultLabel: string;
		if (fileFallback === undefined) {
			defaultLabel = t("defaultOption");
		} else if (fileFallback.enabled !== undefined) {
			defaultLabel = t("defaultFileOption", t(fileFallback.enabled ? "enabled" : "disabled"));
		} else if (hostDefaults !== undefined) {
			defaultLabel = t(
				"defaultHostValueOption",
				t(hostDefaults.enabled ? "enabled" : "disabled"),
			);
		} else {
			defaultLabel = t("defaultHostOption");
		}
		return [
			{ value: "default" as const, label: defaultLabel },
			{ value: "enabled" as const, label: t("enabled") },
			{ value: "disabled" as const, label: t("disabled") },
		];
	}, [fileFallback, hostDefaults, t]);

	const proactiveNewContextOptions = useMemo(() => {
		let defaultLabel: string;
		if (fileFallback === undefined) {
			defaultLabel = t("defaultOption");
		} else if (fileFallback.proactiveNewContext !== undefined) {
			defaultLabel = t(
				"defaultFileOption",
				t(fileFallback.proactiveNewContext ? "enabled" : "disabled"),
			);
		} else {
			defaultLabel = t("defaultHostValueOption", t("disabled"));
		}
		return [
			{ value: "default" as const, label: defaultLabel },
			{ value: "enabled" as const, label: t("enabled") },
			{ value: "disabled" as const, label: t("disabled") },
		];
	}, [fileFallback, t]);

	const summaryUnsupported =
		hostDefaults !== undefined && hostDefaults.providerSummary === undefined;
	const autoUnsupported =
		hostDefaults !== undefined &&
		hostDefaults.providerSummary !== undefined &&
		!hostDefaults.supportsAutoProviderSummary;

	const summaryOptions = useMemo(() => {
		let defaultLabel: string;
		if (fileFallback === undefined) {
			defaultLabel = t("defaultOption");
		} else if (summaryUnsupported) {
			defaultLabel = t("defaultUnsupportedOption");
		} else if (fileFallback.providerSummary !== undefined) {
			const fileLabel =
				fileFallback.providerSummary === "auto" && autoUnsupported
					? t("providerSummaryAutoUnsupported")
					: t(SUMMARY_MESSAGE_KEYS[fileFallback.providerSummary]);
			defaultLabel = t("defaultFileOption", fileLabel);
		} else if (hostDefaults?.providerSummary !== undefined) {
			defaultLabel = t(
				"defaultHostValueOption",
				t(SUMMARY_MESSAGE_KEYS[hostDefaults.providerSummary]),
			);
		} else {
			defaultLabel = t("defaultHostOption");
		}
		return [
			{ value: "default" as const, label: defaultLabel },
			...PROVIDER_SUMMARIES.map((option) => ({
				value: option,
				label:
					option === "auto" && autoUnsupported
						? t("providerSummaryAutoUnsupported")
						: t(SUMMARY_MESSAGE_KEYS[option]),
			})),
		];
	}, [autoUnsupported, fileFallback, hostDefaults, summaryUnsupported, t]);

	return (
		<>
			<RowHeading>{t("groupRollover")}</RowHeading>
			<RowList data={{ "data-posthorse-group": "rollover" }}>
				<PickRow<EnabledChoice>
					data={{ "data-posthorse-setting": "enabled" }}
					description={t("enabledDescription")}
					label={t("automatic")}
					options={enabledOptions}
					pending={pending}
					presentation="dropdown"
					value={enabledChoiceOf(values.enabled)}
					{...(onPatch === undefined
						? {}
						: {
								onPick: (choice) => {
									onPatch({ enabled: enabledValueOf(choice) }, "rollover");
								},
							})}
				/>
				<PickRow<ProviderSummaryChoice>
					data={{ "data-posthorse-setting": "providerSummary" }}
					description={
						summaryUnsupported
							? t("providerSummaryUnsupportedDescription")
							: t("providerSummaryDescription")
					}
					label={t("providerSummary")}
					options={summaryOptions}
					pending={pending}
					presentation="dropdown"
					value={values.providerSummary ?? "default"}
					{...(onPatch === undefined
						? {}
						: {
								onPick: (choice) => {
									onPatch(
										{ providerSummary: choice === "default" ? null : choice },
										"rollover",
									);
								},
							})}
				/>
				<PickRow<EnabledChoice>
					data={{ "data-posthorse-setting": "proactiveNewContext" }}
					description={t("proactiveNewContextDescription")}
					label={t("proactiveNewContext")}
					options={proactiveNewContextOptions}
					pending={pending}
					presentation="dropdown"
					value={enabledChoiceOf(values.proactiveNewContext)}
					{...(onPatch === undefined
						? {}
						: {
								onPick: (choice) => {
									onPatch(
										{ proactiveNewContext: enabledValueOf(choice) },
										"rollover",
									);
								},
							})}
				/>
			</RowList>
			{error === undefined ? null : <ErrorLine text={error} />}
		</>
	);
}

function NumericGroupSection({
	group,
	heading,
	fields,
	values,
	fileFallback,
	hostDefaults,
	drafts,
	problems,
	unsupported = false,
	pending,
	savingField,
	mode,
	note,
	error,
	onDraft,
	onCommitField,
}: {
	readonly group: NumericGroup;
	readonly heading: string;
	readonly fields: readonly NumericField[];
	readonly values: PosthorseSettingsState;
	readonly fileFallback: FileFallbackValue | undefined;
	readonly hostDefaults: HostDefaultsValue | undefined;
	readonly drafts: DraftMap;
	readonly problems: Problems | undefined;
	readonly unsupported?: boolean;
	readonly pending: boolean;
	readonly savingField: NumericField | undefined;
	readonly mode: "readonly" | "live" | "make";
	readonly note?: ReactElement | null;
	readonly error?: string | undefined;
	readonly onDraft?: (field: NumericField, text: string) => void;
	readonly onCommitField?: (field: NumericField) => void;
}): ReactElement {
	return (
		<>
			<RowHeading>{heading}</RowHeading>
			<RowList data={{ "data-posthorse-group": group }}>
				{fields.map((field) => (
					<NumericSettingRow
						draft={drafts[field]}
						fallback={numericFallbackOf(field, fileFallback)}
						fallbackKnown={fileFallback !== undefined}
						field={field}
						hostDefault={hostNumericDefaultOf(field, hostDefaults)}
						key={field}
						mode={mode}
						pending={pending}
						problem={problems?.[field]}
						saving={savingField === field}
						unsupported={unsupported}
						value={values[field]}
						{...(onDraft === undefined ? {} : { onDraft })}
						{...(onCommitField === undefined ? {} : { onCommit: onCommitField })}
					/>
				))}
			</RowList>
			{note ?? null}
			{error === undefined ? null : <ErrorLine text={error} />}
		</>
	);
}

function hasIncompleteBand(
	values: PosthorseSettingsState,
	fileFallback: FileFallbackValue | undefined,
): boolean {
	const effectiveBandMax =
		values.softReminderBandMaxTokens ?? fileFallback?.softReminder?.band?.maxTokens;
	const effectiveBandFraction =
		values.softReminderBandFraction ?? fileFallback?.softReminder?.band?.fraction;
	return (effectiveBandMax !== undefined) !== (effectiveBandFraction !== undefined);
}

function SettingsFields({
	values,
	fileFallback,
	hostDefaults,
	drafts,
	problems,
	error,
	errorGroup,
	pending,
	savingField,
	mode,
	onPatch,
	onDraft,
	onCommitField,
	onResetAll,
}: {
	readonly values: PosthorseSettingsState;
	readonly fileFallback: FileFallbackValue | undefined;
	readonly hostDefaults: HostDefaultsValue | undefined;
	readonly drafts: DraftMap;
	readonly problems?: Problems | undefined;
	readonly error?: string | undefined;
	readonly errorGroup?: SettingsGroup | undefined;
	readonly pending: boolean;
	readonly savingField?: NumericField | undefined;
	readonly mode: "readonly" | "live" | "make";
	readonly onPatch?: (patch: PosthorseSettingsPatch, group: SettingsGroup) => void;
	readonly onDraft?: (field: NumericField, text: string) => void;
	readonly onCommitField?: (field: NumericField) => void;
	readonly onResetAll?: (afterReset: () => void) => void;
}): ReactElement {
	const { t } = useMessages(messages);
	const form = useRef<HTMLDivElement>(null);
	const showReset = mode === "live" && onResetAll !== undefined && hasAnySettingsOverride(values);
	const groupError = (group: SettingsGroup): string | undefined =>
		errorGroup === group ? error : undefined;
	const numericHandlers = {
		...(onDraft === undefined ? {} : { onDraft }),
		...(onCommitField === undefined ? {} : { onCommitField }),
	};
	const remindersUnsupported =
		hostDefaults !== undefined && hostDefaults.softReminderThreshold === undefined;
	const incompleteBand = !remindersUnsupported && hasIncompleteBand(values, fileFallback);
	let reminderNote: ReactElement | null = null;
	if (remindersUnsupported) {
		reminderNote = (
			<RowNote data={{ "data-posthorse-reminders-unsupported": "" }}>
				{t("remindersUnsupportedNote")}
			</RowNote>
		);
	} else if (incompleteBand) {
		reminderNote = (
			<RowNote data={{ "data-posthorse-incomplete-band": "" }}>
				{t("incompleteBandNote")}
			</RowNote>
		);
	}

	return (
		<Stack
			align="stretch"
			aria-busy={pending}
			className={styles.settings}
			data-posthorse-settings=""
			gap="xxSmall"
			ref={form}
		>
			{hasFileFallback(fileFallback, hostDefaults) ? (
				<RowNote data={{ "data-posthorse-file-fallback": "" }}>
					{t("settingsHelpWithFile")}
				</RowNote>
			) : (
				<RowNote>{t("settingsHelp")}</RowNote>
			)}

			<RolloverSection
				error={groupError("rollover")}
				fileFallback={fileFallback}
				hostDefaults={hostDefaults}
				pending={pending}
				values={values}
				{...(onPatch === undefined ? {} : { onPatch })}
			/>

			<NumericGroupSection
				drafts={drafts}
				error={groupError("budgets")}
				fields={BUDGET_FIELDS}
				fileFallback={fileFallback}
				group="budgets"
				heading={t("groupBudgets")}
				hostDefaults={hostDefaults}
				mode={mode}
				pending={pending}
				problems={problems}
				savingField={savingField}
				values={values}
				{...numericHandlers}
			/>

			<NumericGroupSection
				drafts={drafts}
				error={groupError("reminders")}
				fields={REMINDER_FIELDS}
				fileFallback={fileFallback}
				group="reminders"
				heading={t("groupReminders")}
				hostDefaults={hostDefaults}
				mode={mode}
				note={reminderNote}
				pending={pending}
				problems={problems}
				savingField={savingField}
				unsupported={remindersUnsupported}
				values={values}
				{...numericHandlers}
			/>

			{showReset ? (
				<div data-posthorse-group="reset">
					<RowList>
						<ActionRow
							Icon={RestartAltIcon}
							data={{ "data-posthorse-reset-all": "" }}
							disabled={pending}
							label={t("resetAll")}
							onChoose={() => {
								const reset = form.current?.querySelector(
									"[data-posthorse-reset-all]",
								);
								const focused = reset?.contains(document.activeElement) === true;
								onResetAll(() => {
									if (
										focused &&
										(document.activeElement === document.body ||
											reset.contains(document.activeElement))
									) {
										Array.from(form.current?.querySelectorAll("input") ?? [])
											.at(-1)
											?.focus();
									}
								});
							}}
						/>
					</RowList>
					{groupError("reset") === undefined ? null : (
						<ErrorLine text={groupError("reset") ?? ""} />
					)}
				</div>
			) : null}
		</Stack>
	);
}

export function PosthorseSettingsView({
	held,
	readOnly,
}: ThingSettingsProps<typeof PosthorseSettingsKind, typeof SETTINGS_READ>): ReactElement {
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);
	const [drafts, setDrafts] = useState<DraftMap>({});
	const [problems, setProblems] = useState<Problems>({});
	const [error, setError] = useState<{ readonly group: SettingsGroup; readonly text: string }>();
	const [savingField, setSavingField] = useState<NumericField>();

	const {
		reserveTokens,
		keepRecentTokens,
		backgroundTokens,
		softReminderThreshold,
		softReminderBandMaxTokens,
		softReminderBandFraction,
	} = held.data;
	const values: PosthorseSettingsState = {
		enabled: held.data.enabled,
		proactiveNewContext: held.data.proactiveNewContext,
		reserveTokens,
		keepRecentTokens,
		backgroundTokens,
		providerSummary: held.data.providerSummary,
		softReminderThreshold,
		softReminderBandMaxTokens,
		softReminderBandFraction,
	};

	const editable = edit !== undefined;
	useEffect(() => {
		if (!editable) {
			setProblems({});
			setError(undefined);
		}
	}, [editable]);

	useEffect(() => {
		if (action.pending) {
			return;
		}
		const committed: Record<NumericField, number | null> = {
			reserveTokens,
			keepRecentTokens,
			backgroundTokens,
			softReminderThreshold,
			softReminderBandMaxTokens,
			softReminderBandFraction,
		};
		setDrafts((current) => {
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
		});
	}, [
		action.pending,
		reserveTokens,
		keepRecentTokens,
		backgroundTokens,
		softReminderThreshold,
		softReminderBandMaxTokens,
		softReminderBandFraction,
	]);

	const runPatch = (
		patch: PosthorseSettingsPatch,
		group: SettingsGroup,
		submitted?: DraftMap,
		submittingField?: NumericField,
		afterReset?: () => void,
	): void => {
		if (edit === undefined || action.pending) {
			return;
		}
		setError(undefined);
		setSavingField(submittingField);
		action
			.run((ctx) => edit.configure(patch, ctx))
			.then((result) => {
				if (result.kind === "failed") {
					setError({ group, text: result.error });
				}
				if (result.kind !== "done") {
					return;
				}
				afterReset?.();
				if (group === "reset") {
					setProblems({});
				}
				if (submitted === undefined) {
					return;
				}
				setDrafts((current) => {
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
				});
			})
			.finally(() => setSavingField(undefined))
			.catch((failure: unknown) => reportError("posthorse settings", failure));
	};

	const clearProblem = (field: NumericField) => {
		setProblems((current) => {
			if (current[field] === undefined) {
				return current;
			}
			const { [field]: _removed, ...rest } = current;
			return rest;
		});
	};

	const commitField = (field: NumericField): void => {
		if (action.pending) {
			return;
		}
		const raw = drafts[field] ?? formatPosthorseNumericInput(values[field]);
		const parsed = parsePosthorseNumericInput(field, raw);
		const group = NUMERIC_GROUPS[field];
		if (!parsed.ok) {
			setError(undefined);
			setProblems((current) => ({ ...current, [field]: { field, group, key: parsed.key } }));
			return;
		}
		clearProblem(field);
		runPatch({ [field]: parsed.value }, group, { [field]: raw }, field);
	};

	return (
		<SettingsFields
			drafts={drafts}
			error={editable ? error?.text : undefined}
			errorGroup={error?.group}
			fileFallback={held.data.fileFallback}
			hostDefaults={held.data.hostDefaults}
			mode={edit === undefined ? "readonly" : "live"}
			pending={action.pending}
			problems={editable ? problems : undefined}
			savingField={savingField}
			values={values}
			{...(edit === undefined
				? {}
				: {
						onPatch: (patch, group) => {
							runPatch(patch, group);
						},
						onDraft: (field, text) => {
							const committed = formatPosthorseNumericInput(values[field]);
							setDrafts((current) => {
								if (text.trim() === committed) {
									if (!Object.hasOwn(current, field)) {
										return current;
									}
									const { [field]: _removed, ...rest } = current;
									return rest;
								}
								return { ...current, [field]: text };
							});
							clearProblem(field);
							setError(undefined);
						},
						onCommitField: commitField,
						onResetAll: (afterReset) => {
							runPatch(
								DEFAULT_POSTHORSE_SETTINGS,
								"reset",
								drafts,
								undefined,
								afterReset,
							);
						},
					})}
		/>
	);
}

function validateMakeDrafts(base: PosthorseSettingsState, drafts: DraftMap) {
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

function MakeForm({
	blocked,
	onState,
	prefill,
	start,
}: SettingsMakeProps & { readonly start: OverriddenValues }): ReactElement {
	const { t } = useMessages(messages);
	const [values, setValues] = useState<PosthorseSettingsState>(() =>
		prefill === undefined ? start.values : applySettingsPatch(start.values, prefill),
	);
	const [drafts, setDrafts] = useState<DraftMap>({});
	const checked = useMemo(() => validateMakeDrafts(values, drafts), [values, drafts]);

	useMakeState(
		onState,
		() =>
			checked.firstProblem === undefined
				? { kind: "ready", input: checked.previewValues }
				: { kind: "missing", line: t(checked.firstProblem.key) },
		[checked, t],
	);

	return (
		<SettingsFields
			drafts={drafts}
			fileFallback={start.fileFallback}
			hostDefaults={start.hostDefaults}
			mode={blocked ? "readonly" : "make"}
			pending={false}
			values={checked.previewValues}
			{...(blocked
				? {}
				: {
						onPatch: (patch) => {
							setValues((current) => applySettingsPatch(current, patch));
						},
						onDraft: (field, text) => {
							setDrafts((current) => ({ ...current, [field]: text }));
						},
					})}
		/>
	);
}

function FromOverridden({
	thing,
	...props
}: SettingsMakeProps & { readonly thing: ThingId }): ReactElement | null {
	const { start } = useOverriddenStart(
		PosthorseSettingsKind,
		props.workspace,
		thing,
		SETTINGS_READ,
		(data): OverriddenValues => ({
			values: {
				enabled: data.enabled,
				proactiveNewContext: data.proactiveNewContext,
				reserveTokens: data.reserveTokens,
				keepRecentTokens: data.keepRecentTokens,
				backgroundTokens: data.backgroundTokens,
				providerSummary: data.providerSummary,
				softReminderThreshold: data.softReminderThreshold,
				softReminderBandMaxTokens: data.softReminderBandMaxTokens,
				softReminderBandFraction: data.softReminderBandFraction,
			},
			fileFallback: data.fileFallback,
			hostDefaults: data.hostDefaults,
		}),
		DEFAULT_START,
	);
	if (start === undefined) {
		return null;
	}
	return <MakeForm {...props} start={start} />;
}

export function PosthorseSettingsMake({
	overrides,
	...props
}: SettingsMakeProps): ReactElement | null {
	if (overrides === undefined) {
		return <MakeForm key="default" {...props} start={DEFAULT_START} />;
	}
	return <FromOverridden key={overrides} {...props} thing={overrides} />;
}
