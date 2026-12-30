import {
	allow,
	bool,
	checkValue,
	constant,
	defineFacet,
	deny,
	evolve,
	type IdOf,
	keyed,
	method,
	obj,
	opt,
	type Schema,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import * as piRoamServer from "@earendil-works/pi-roam/v1/server";
import {
	type Applied,
	checkLocks,
	ConfigFiles,
	configFile,
	DEFAULT_COMPACTION_POLICY,
	defineConfigFile,
	type LayerRead,
	policySnapshot,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { supportsAutoProviderSummary } from "../src/durable/host.ts";
import { DEFAULT_SOFT_REMINDER_THRESHOLD } from "../src/durable/reminder.ts";
import {
	applySettingsPatch,
	Compaction,
	type CompactionValue,
	DEFAULT_POSTHORSE_SETTINGS,
	type FileFallbackValue,
	type HostDefaultsValue,
	mergeCompactionSettings,
	normalizeSettingsState,
	PosthorseFileSettings,
	PosthorseSettingsKind,
	PosthorseSettingsStateSchemaV1,
	SETTINGS_FIELDS,
	settingsChanges,
	settingsChangesV1,
	settingsFields,
	StoredPosthorseSettingsStateSchema,
} from "./own.ts";
import { posthorse } from "./plugin.ts";

const fileSchema = obj({
	compaction: opt(Compaction),
	proactiveNewContext: opt(bool()),
});
const posthorseConfigFile = defineConfigFile({
	name: "posthorse.json",
	format: "jsonc",
	schema: fileSchema,
	display: { "/compaction": "value", "/proactiveNewContext": "value" },
	reporters: [],
});

function fileLayer(
	layer: LayerRead<Static<typeof fileSchema>>,
): Static<typeof fileSchema> | undefined {
	switch (layer.kind) {
		case "read":
			return layer.value;
		case "unreadable":
			return layer.held?.value;
		case "absent":
			return undefined;
	}
}

function mergeFileLayers(layers: {
	readonly pi: LayerRead<Static<typeof fileSchema>>;
	readonly admin: LayerRead<Static<typeof fileSchema>>;
}): FileFallbackValue {
	const pi = fileLayer(layers.pi);
	const admin = fileLayer(layers.admin);
	const piReminder = pi?.compaction?.softReminder;
	const adminReminder = admin?.compaction?.softReminder;
	const softReminder =
		piReminder === undefined && adminReminder === undefined
			? undefined
			: { ...piReminder, ...adminReminder };
	const proactiveNewContext = admin?.proactiveNewContext ?? pi?.proactiveNewContext;
	return {
		...pi?.compaction,
		...admin?.compaction,
		...(softReminder === undefined ? {} : { softReminder }),
		...(proactiveNewContext === undefined ? {} : { proactiveNewContext }),
	};
}

const StoredV1 = obj({ value: PosthorseSettingsStateSchemaV1 });
const Stored = obj({ value: StoredPosthorseSettingsStateSchema });
const Configurations = posthorse.document("configuration", {
	version: 2,
	schema: Stored,
	keyed: true,
	persist: true,
	initial: () => ({ value: DEFAULT_POSTHORSE_SETTINGS }),
	migrate: (old) => {
		// Both documents written as v1 fit the current schema: the new field is optional.
		if (!matchesSchema(Stored, old)) {
			throw new Error("Invalid stored Posthorse configuration");
		}
		return old;
	},
	checkpointWhen: () => true,
});
const thingId = str<IdOf<typeof PosthorseSettingsKind>>();
const SettingsStoreV1 = posthorse.local("configuration", {
	version: 1,
	params: {},
	members: {
		configurations: keyed(StoredV1),
		set: method(obj({ thing: thingId, patch: settingsChangesV1 })),
		clear: method(obj({ thing: thingId })),
	},
});
const SettingsStore = evolve(SettingsStoreV1, (edit) =>
	edit
		.keyed("configurations", Stored)
		.args("set", obj({ thing: thingId, patch: settingsChanges })),
);
const WRITTEN: Applied = { kind: "written" };

function compactionV1({
	proactiveNewContext: _proactiveNewContext,
	...compaction
}: FileFallbackValue): CompactionValue {
	return compaction;
}

function matchesSchema<S extends Schema>(schema: S, value: unknown): value is Static<S> {
	return checkValue(schema, value) === undefined;
}

function lockedCompactionFrom(
	fields: ReadonlyMap<string, { readonly kind: string; readonly value?: unknown }>,
): FileFallbackValue {
	const read = <K extends keyof typeof settingsFields>(
		key: K,
	): Static<(typeof settingsFields)[K]> | null => {
		const entry = fields.get(key);
		return entry?.kind === "value" && matchesSchema(settingsFields[key], entry.value)
			? entry.value
			: null;
	};
	const proactiveNewContext = read("proactiveNewContext");
	return {
		...mergeCompactionSettings(
			{},
			{
				enabled: read("enabled"),
				proactiveNewContext,
				reserveTokens: read("reserveTokens"),
				keepRecentTokens: read("keepRecentTokens"),
				backgroundTokens: read("backgroundTokens"),
				providerSummary: read("providerSummary"),
				softReminderThreshold: read("softReminderThreshold"),
				softReminderBandMaxTokens: read("softReminderBandMaxTokens"),
				softReminderBandFraction: read("softReminderBandFraction"),
			},
		),
		...(proactiveNewContext === null ? {} : { proactiveNewContext }),
	};
}

function hostDefaults(): HostDefaultsValue {
	const supportsReminders = "providerSummary" in DEFAULT_COMPACTION_POLICY;
	const summary: unknown = Reflect.get(DEFAULT_COMPACTION_POLICY, "providerSummary");
	return {
		enabled: DEFAULT_COMPACTION_POLICY.enabled,
		reserveTokens: DEFAULT_COMPACTION_POLICY.reserveTokens,
		keepRecentTokens: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
		backgroundTokens: DEFAULT_COMPACTION_POLICY.backgroundTokens,
		...(summary === "off" || summary === "auto" || summary === "prefix" || summary === "window"
			? { providerSummary: summary }
			: {}),
		supportsAutoProviderSummary: supportsAutoProviderSummary(piRoamServer),
		...(supportsReminders ? { softReminderThreshold: DEFAULT_SOFT_REMINDER_THRESHOLD } : {}),
	};
}
const HOST_DEFAULTS: HostDefaultsValue = hostDefaults();

export default defineFacet((host, self) => {
	self.contribute(ConfigFiles, [posthorseConfigFile]);

	host.serve(
		PosthorseFileSettings,
		(_params, _principal, _admitted, own) => {
			const state = own.follow(configFile(own, posthorseConfigFile).attach);
			const policy = policySnapshot(own);
			const compaction = own.derive([state], ([{ layers }]) => mergeFileLayers(layers));
			const fallback = own.derive([compaction, policy], ([fileCompaction, now]) => {
				if (now === undefined) {
					return { kind: "hold" as const };
				}
				const gate = now.gates.get(PosthorseSettingsKind.name);
				if (gate !== undefined) {
					return gate.kind === "applying"
						? { kind: "hold" as const }
						: {
								kind: "apply" as const,
								compaction: lockedCompactionFrom(gate.fields),
							};
				}
				const locked = now.locked.get(PosthorseSettingsKind.name);
				if (locked !== undefined) {
					return {
						kind: "apply" as const,
						compaction: lockedCompactionFrom(locked.fields),
					};
				}
				return { kind: "apply" as const, compaction: fileCompaction };
			});
			return { compaction, fallback };
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker"
						? allow({})
						: deny("Posthorse file settings are for session workers only."),
				),
			accepts: {
				1: {
					state: {
						compaction: compactionV1,
						fallback: (fallback) =>
							fallback.kind === "hold"
								? fallback
								: { kind: "apply", compaction: compactionV1(fallback.compaction) },
					},
				},
			},
		},
	);

	host.serve(
		SettingsStore,
		(_params, storeSelf) => {
			const configurations = storeSelf.document(Configurations);
			const policy = policySnapshot(storeSelf);
			return {
				configurations,
				set: ({ thing, patch }, ctx) =>
					storeSelf.tx(async (tx) => {
						const draft = await tx.draft(configurations, thing);
						const current = normalizeSettingsState(draft.value);
						const next = applySettingsPatch(current, patch);
						const edits = SETTINGS_FIELDS.map((field) => ({
							field,
							from: current[field],
							to: next[field],
						}));
						tx.check(() =>
							checkLocks(policy, PosthorseSettingsKind.name, thing, edits, ctx),
						);
						draft.value = next;
						return null;
					}, ctx),
				clear: async ({ thing }, ctx) => {
					await configurations.retire(thing, ctx);
					return null;
				},
			};
		},
		{
			accepts: {
				1: {
					keyed: {
						configurations: ({
							value: { proactiveNewContext: _proactiveNewContext, ...value },
						}) => ({
							value,
						}),
					},
					methods: { set: { args: (old) => old } },
				},
			},
		},
	);

	thingServer(host, PosthorseSettingsKind, {
		accepts: {
			1: {
				state: { fileFallback: compactionV1 },
				methods: { configure: { args: (old) => old } },
			},
		},
		implement: ({ thing, self: thingSelf }) => {
			const store = thingSelf.get(SettingsStore, {});
			const stored = store.configurations.at(thing);
			const fileState = thingSelf.follow(configFile(thingSelf, posthorseConfigFile).attach);
			function field<K extends keyof typeof settingsFields>(key: K) {
				return thingSelf.derive(
					[stored],
					([{ value }]) => normalizeSettingsState(value)[key],
				);
			}
			return {
				enabled: () => field("enabled"),
				proactiveNewContext: () => field("proactiveNewContext"),
				reserveTokens: () => field("reserveTokens"),
				keepRecentTokens: () => field("keepRecentTokens"),
				backgroundTokens: () => field("backgroundTokens"),
				providerSummary: () => field("providerSummary"),
				softReminderThreshold: () => field("softReminderThreshold"),
				softReminderBandMaxTokens: () => field("softReminderBandMaxTokens"),
				softReminderBandFraction: () => field("softReminderBandFraction"),
				fileFallback: () =>
					thingSelf.derive([fileState], ([{ layers }]) => mergeFileLayers(layers)),
				hostDefaults: () => constant(HOST_DEFAULTS),
				configure: (patch, ctx) => store.set({ thing, patch }, ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			await (await ctx.get(SettingsStore, {})).set({ thing, patch: input }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(SettingsStore, {})).clear({ thing }, ctx);
		},
		policy: {
			value: {
				fields: settingsFields,
				read: async (thing, ctx) => {
					const store = await ctx.get(SettingsStore, {});
					const saved = (await store.configurations.get(thing, ctx))?.value;
					return saved === undefined
						? DEFAULT_POSTHORSE_SETTINGS
						: normalizeSettingsState(saved);
				},
				apply: async (thing, patch, ctx) => {
					await (await ctx.get(SettingsStore, {})).set({ thing, patch }, ctx);
					return Object.fromEntries(Object.keys(patch).map((field) => [field, WRITTEN]));
				},
			},
			lock: { withholds: ["edit"] },
		},
	});
});
