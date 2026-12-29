import {
	allow,
	checkValue,
	constant,
	defineFacet,
	deny,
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
	type HostDefaultsValue,
	mergeCompactionSettings,
	PosthorseFileSettings,
	PosthorseSettingsKind,
	PosthorseSettingsStateSchema,
	SETTINGS_FIELDS,
	settingsChanges,
	settingsFields,
} from "./own.ts";
import { posthorse } from "./plugin.ts";

const fileSchema = obj({ compaction: opt(Compaction) });
const posthorseConfigFile = defineConfigFile({
	name: "posthorse.json",
	format: "jsonc",
	schema: fileSchema,
	display: { "/compaction": "value" },
	reporters: [],
});

function compactionLayer(layer: LayerRead<Static<typeof fileSchema>>): CompactionValue | undefined {
	switch (layer.kind) {
		case "read":
			return layer.value.compaction;
		case "unreadable":
			return layer.held?.value.compaction;
		case "absent":
			return undefined;
	}
}

function mergeFileLayers(layers: {
	readonly pi: LayerRead<Static<typeof fileSchema>>;
	readonly admin: LayerRead<Static<typeof fileSchema>>;
}): CompactionValue {
	return {
		...compactionLayer(layers.pi),
		...compactionLayer(layers.admin),
	};
}

const Stored = obj({ value: PosthorseSettingsStateSchema });
const Configurations = posthorse.document("configuration", {
	version: 1,
	schema: Stored,
	keyed: true,
	persist: true,
	initial: () => ({ value: DEFAULT_POSTHORSE_SETTINGS }),
	checkpointWhen: () => true,
});
const thingId = str<IdOf<typeof PosthorseSettingsKind>>();
const SettingsStore = posthorse.local("configuration", {
	version: 1,
	params: {},
	members: {
		configurations: keyed(Stored),
		set: method(obj({ thing: thingId, patch: settingsChanges })),
		clear: method(obj({ thing: thingId })),
	},
});
const WRITTEN: Applied = { kind: "written" };

function matchesSchema<S extends Schema>(schema: S, value: unknown): value is Static<S> {
	return checkValue(schema, value) === undefined;
}

function lockedCompactionFrom(
	fields: ReadonlyMap<string, { readonly kind: string; readonly value?: unknown }>,
): CompactionValue {
	const read = <K extends keyof typeof settingsFields>(
		key: K,
	): Static<(typeof settingsFields)[K]> | null => {
		const entry = fields.get(key);
		return entry?.kind === "value" && matchesSchema(settingsFields[key], entry.value)
			? entry.value
			: null;
	};
	return mergeCompactionSettings(
		{},
		{
			enabled: read("enabled"),
			reserveTokens: read("reserveTokens"),
			keepRecentTokens: read("keepRecentTokens"),
			backgroundTokens: read("backgroundTokens"),
			providerSummary: read("providerSummary"),
			softReminderThreshold: read("softReminderThreshold"),
			softReminderBandMaxTokens: read("softReminderBandMaxTokens"),
			softReminderBandFraction: read("softReminderBandFraction"),
		},
	);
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
		},
	);

	host.serve(SettingsStore, (_params, storeSelf) => {
		const configurations = storeSelf.document(Configurations);
		const policy = policySnapshot(storeSelf);
		return {
			configurations,
			set: ({ thing, patch }, ctx) =>
				storeSelf.tx(async (tx) => {
					const draft = await tx.draft(configurations, thing);
					const next = applySettingsPatch(draft.value, patch);
					const edits = SETTINGS_FIELDS.map((field) => ({
						field,
						from: draft.value[field],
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
	});

	thingServer(host, PosthorseSettingsKind, {
		implement: ({ thing, self: thingSelf }) => {
			const store = thingSelf.get(SettingsStore, {});
			const stored = store.configurations.at(thing);
			const fileState = thingSelf.follow(configFile(thingSelf, posthorseConfigFile).attach);
			function field<K extends keyof typeof settingsFields>(key: K) {
				return thingSelf.derive([stored], ([{ value }]) => value[key]);
			}
			return {
				enabled: () => field("enabled"),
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
					return (
						(await store.configurations.get(thing, ctx))?.value ??
						DEFAULT_POSTHORSE_SETTINGS
					);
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
