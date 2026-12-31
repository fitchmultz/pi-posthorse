import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type {
	FileFallbackValue,
	NumericValidationKey,
	PosthorseNumericField,
} from "../../roam/own.ts";
import type { ThingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { test } from "./roam-compat-helpers.ts";
import { createRoamEnv, reconcileConfig } from "./roam-settings-helpers.ts";

await test("a Roam worker with the original v1 file-settings contract binds to the upgraded server", async (roam, t) => {
	const { api, testing } = roam;
	const { PosthorseFileSettings } = await import("../../roam/own.ts");
	// Frozen pre-#345 wire shape, independent of the server's compatibility declarations.
	const tokens = api.int({ min: 0, max: Number.MAX_SAFE_INTEGER });
	const compactionV1 = api.obj({
		enabled: api.opt(api.bool()),
		reserveTokens: api.opt(tokens),
		keepRecentTokens: api.opt(tokens),
		backgroundTokens: api.opt(tokens),
		providerSummary: api.opt(api.oneOf("off", "auto", "prefix", "window")),
		softReminder: api.opt(
			api.obj({
				threshold: api.opt(api.num({ min: Number.MIN_VALUE, max: 1 - Number.EPSILON / 2 })),
				band: api.opt(
					api.obj({
						maxTokens: api.int({ min: 1, max: Number.MAX_SAFE_INTEGER }),
						fraction: api.num({ min: Number.MIN_VALUE, max: 1 }),
					}),
				),
			}),
		),
	});
	const legacy = api.plugin("posthorse").remote("file-settings", {
		version: 1,
		params: {},
		hostAddress: () => api.Server(),
		admission: api.obj({}),
		state: {
			compaction: compactionV1,
			fallback: api.union([
				api.obj({ kind: api.lit("hold") }),
				api.obj({ kind: api.lit("apply"), compaction: compactionV1 }),
			]),
		},
	});
	const env = await createRoamEnv(t, "posthorse-roam-file-settings-upgrade-");
	const { ctx, plugin } = env;
	const server = await testing.testServer(
		{ plugins: [plugin, testing.TEST_MODEL_PROVIDER] },
		ctx,
	);
	env.server = server;
	const compaction = { enabled: false, reserveTokens: 48_000 };
	await writeFile(
		join(server.dataDir, "posthorse.json"),
		JSON.stringify({ compaction, proactiveNewContext: true }),
	);
	await reconcileConfig(server, ctx);
	const harness = await testing.testHarness(server, { plugins: [] }, ctx);
	env.harness = harness;

	const current = await harness.host.get(PosthorseFileSettings, {}, ctx);
	assert.deepEqual(
		await api.until(current.compaction, (value) => value.proactiveNewContext === true, ctx),
		{ ...compaction, proactiveNewContext: true },
	);
	const old = await harness.host.get(legacy, {}, ctx, { readyTimeout: 10_000 });
	assert.deepEqual(old.compaction.value, compaction);
	assert.deepEqual(await api.until(old.fallback, (value) => value.kind === "apply", ctx), {
		kind: "apply",
		compaction,
	});
	assert.deepEqual(harness.errors, []);
	assert.deepEqual(server.errors, []);
});

await test("Roam merges the reminder threshold and band across both posthorse.json layers", async (roam, t) => {
	const { TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { PosthorseFileSettings } = await import("../../roam/own.ts");
	const env = await createRoamEnv(t, "posthorse-roam-file-layers-");
	const { ctx, plugin, tempRoot } = env;
	const folder = join(tempRoot, "admin");
	await mkdir(folder);
	const server = await testServer(
		{ plugins: [plugin, TEST_MODEL_PROVIDER], admin: { folder } },
		ctx,
	);
	env.server = server;
	const harness = await testHarness(server, { plugins: [] }, ctx);
	env.harness = harness;
	const current = await harness.host.get(PosthorseFileSettings, {}, ctx);
	const band = { maxTokens: 32_000, fraction: 0.1 };
	for (const [pi, admin, expected] of [
		[{ threshold: 0.85 }, { band }, { threshold: 0.85, band }],
		[{ band }, { threshold: 0.91 }, { threshold: 0.91, band }],
	] as const) {
		await writeFile(
			join(server.dataDir, "posthorse.json"),
			JSON.stringify({ compaction: { softReminder: pi } }),
		);
		await writeFile(
			join(folder, "posthorse.json"),
			JSON.stringify({ compaction: { softReminder: admin } }),
		);
		await reconcileConfig(server, ctx);
		// Wait for the admin change before proving that its sibling from Pi survives.
		const layered = await roam.api.until(
			current.compaction,
			(value) =>
				"band" in admin
					? value.softReminder?.band?.maxTokens === band.maxTokens
					: value.softReminder?.threshold === admin.threshold,
			ctx,
		);
		assert.deepEqual(layered.softReminder, expected);
	}
});

await test("posthorse.json updates Roam's compaction settings and budget without restarting the worker", async (roam, t) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { HarnessSettings } = await import("@earendil-works/pi-roam/v1/worker/harness");
	const env = await createRoamEnv(t, "posthorse-roam-settings-");
	const { ctx, plugin } = env;
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	env.server = server;
	const path = join(server.dataDir, "posthorse.json");
	const band = { maxTokens: 32_000, fraction: 0.1 };
	const compaction = {
		enabled: true,
		reserveTokens: 64_000,
		keepRecentTokens: 30_000,
		backgroundTokens: 0,
		providerSummary: "auto",
		softReminder: { band, threshold: 0.85 },
	};
	await writeFile(path, JSON.stringify({ compaction }));
	const report = await reconcileConfig(server, ctx);
	assert.ok(report.files.some((file) => file.name === "posthorse.json"));
	const harness = await testHarness(
		server,
		{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
		ctx,
	);
	env.harness = harness;
	await harness.harness(ctx);
	const settings = await harness.host.registry(HarnessSettings, ctx);
	const initial = await roam.api.until(
		settings,
		(value) => value.compaction?.reserveTokens === 64_000,
		ctx,
	);
	const actual = initial.compaction;
	assert.equal(actual?.reserveTokens, 64_000);
	assert.equal(actual.keepRecentTokens, 30_000);
	assert.equal(actual.backgroundTokens, 0);
	const reminders = "providerSummary" in roam.durable.DEFAULT_COMPACTION_POLICY;
	const auto = Reflect.get(roam.durable, "SUPPORTS_AUTO_PROVIDER_SUMMARY") === true;
	assert.equal(Reflect.get(actual, "providerSummary"), auto ? "auto" : undefined);
	if (reminders) {
		assert.partialDeepStrictEqual(actual, { softReminder: compaction.softReminder });
	} else {
		assert.equal("softReminder" in actual, false);
	}
	harness.respond([
		fauxAssistantMessage([fauxToolCall("get_context_remaining", {})], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("checked"),
	]);
	await harness.ask("Check the configured budget", ctx);
	const budget = harness.results().find((item) => item.tool === "get_context_remaining");
	assert.match(budget?.text ?? "", /Rollover line: 64,001 tokens/u);
	// The faux model has no summary scope, even when its host accepts automatic selection.
	assert.equal(budget?.text.includes("Provider summary:"), false);
	assert.equal(harness.sections().get("posthorse")?.includes("Provider summary:"), false);
	await writeFile(path, JSON.stringify({ compaction: { softReminder: { threshold: 1 } } }));
	const invalid = await reconcileConfig(server, ctx);
	const file = invalid.files.find((item) => item.name === "posthorse.json");
	assert.ok(file && file.problems.length > 0);
	assert.equal(settings.value.compaction?.reserveTokens, 64_000);
	await writeFile(path, JSON.stringify({ compaction: { enabled: false } }));
	await reconcileConfig(server, ctx);
	const disabled = await roam.api.until(
		settings,
		(value) => value.compaction?.enabled === false,
		ctx,
	);
	assert.equal(disabled.compaction?.reserveTokens, undefined);
	await rm(path);
	await reconcileConfig(server, ctx);
	await roam.api.until(settings, (value) => value.compaction?.enabled === undefined, ctx);
	if (reminders) {
		assert.partialDeepStrictEqual(settings.value, {
			compaction: { softReminder: { threshold: 0.9 } },
		});
	} else {
		assert.equal(settings.value.compaction, undefined);
	}
	assert.deepEqual(harness.errors, []);
	assert.deepEqual(server.errors, []);
});

await test("PosthorseSettingsKind helpers merge nullable overrides over posthorse.json and validate bounds", async (roam) => {
	const {
		applySettingsPatch,
		Compaction,
		DEFAULT_POSTHORSE_SETTINGS,
		formatPosthorseNumericInput,
		mergeCompactionSettings,
		normalizeSettingsState,
		parsePosthorseNumericInput,
		PosthorseSettingsStateSchema,
		resolveProactiveNewContext,
		StoredPosthorseSettingsStateSchema,
	} = await import("../../roam/own.ts");

	// Legacy persisted documents without proactiveNewContext remain valid and normalize to null.
	const { proactiveNewContext: _omittedProactive, ...legacyStored } = DEFAULT_POSTHORSE_SETTINGS;
	assert.equal(roam.api.checkValue(StoredPosthorseSettingsStateSchema, legacyStored), undefined);
	assert.deepEqual(normalizeSettingsState(legacyStored), DEFAULT_POSTHORSE_SETTINGS);
	assert.equal(resolveProactiveNewContext({}, DEFAULT_POSTHORSE_SETTINGS), false);
	assert.equal(
		resolveProactiveNewContext({ proactiveNewContext: true }, DEFAULT_POSTHORSE_SETTINGS),
		true,
	);
	assert.equal(
		resolveProactiveNewContext(
			{ proactiveNewContext: true },
			applySettingsPatch(DEFAULT_POSTHORSE_SETTINGS, { proactiveNewContext: false }),
		),
		false,
	);
	const fileFallbackWithProactive: FileFallbackValue = {
		enabled: true,
		proactiveNewContext: true,
	};
	assert.deepEqual(mergeCompactionSettings(fileFallbackWithProactive, undefined), {
		enabled: true,
	});

	// All-null overrides preserve file fallback untouched; false/0 override; partial band merges or omits.
	const fileFallback = {
		enabled: true,
		reserveTokens: 64_000,
		keepRecentTokens: 30_000,
		backgroundTokens: 16_000,
		providerSummary: "auto" as const,
		softReminder: { threshold: 0.85, band: { maxTokens: 32_000, fraction: 0.1 } },
	};
	assert.deepEqual(
		mergeCompactionSettings(fileFallback, DEFAULT_POSTHORSE_SETTINGS),
		fileFallback,
	);
	assert.deepEqual(mergeCompactionSettings(fileFallback, undefined), fileFallback);
	const overridden = applySettingsPatch(DEFAULT_POSTHORSE_SETTINGS, {
		enabled: false,
		backgroundTokens: 0,
		softReminderBandMaxTokens: 48_000,
	});
	assert.deepEqual(mergeCompactionSettings(fileFallback, overridden), {
		...fileFallback,
		enabled: false,
		backgroundTokens: 0,
		softReminder: { threshold: 0.85, band: { maxTokens: 48_000, fraction: 0.1 } },
	});
	assert.deepEqual(
		mergeCompactionSettings(
			{},
			applySettingsPatch(DEFAULT_POSTHORSE_SETTINGS, { softReminderBandMaxTokens: 32_000 }),
		),
		{},
	);

	// Schema accepts band fraction 1 (matching posthorse.json 1:1) and rejects 0, >1, and threshold 1.
	assert.equal(
		roam.api.checkValue(Compaction, {
			softReminder: { band: { maxTokens: 32_000, fraction: 1 } },
		}),
		undefined,
	);
	for (const [patch, valid] of [
		[{ softReminderBandMaxTokens: 32_000, softReminderBandFraction: 1 }, true],
		[{ softReminderThreshold: 1 }, false],
		[{ softReminderBandFraction: 0 }, false],
		[{ softReminderBandFraction: 1.1 }, false],
	] as const) {
		const error = roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			...patch,
		});
		assert.equal(error === undefined, valid, JSON.stringify(patch));
	}

	// Decimal/token numeric parser & tiny-fraction round-trip formatting.
	const validInputs: readonly [PosthorseNumericField, string, number][] = [
		["softReminderThreshold", "0,9", 0.9],
		["softReminderThreshold", ",85", 0.85],
		["softReminderBandFraction", "0,1", 0.1],
		["softReminderBandFraction", "1,0", 1],
		["softReminderThreshold", "0.0000001", 1e-7],
		["softReminderThreshold", "1e-7", 1e-7],
		["reserveTokens", "64,000", 64_000],
		["reserveTokens", "1,000,000", 1_000_000],
		["keepRecentTokens", "64.000", 64_000],
		["softReminderBandMaxTokens", "32\u202f000", 32_000],
	];
	for (const [field, raw, value] of validInputs) {
		assert.deepEqual(parsePosthorseNumericInput(field, raw), { ok: true, value }, raw);
	}
	const invalidInputs: readonly [PosthorseNumericField, string, NumericValidationKey][] = [
		["softReminderThreshold", "1,0", "invalidThreshold"],
		["softReminderBandFraction", "0,9,1", "invalidBandFraction"],
		["reserveTokens", "64.5", "invalidNonNegativeInt"],
		["reserveTokens", "64,00", "invalidNonNegativeInt"],
		["reserveTokens", "1,000.000", "invalidNonNegativeInt"],
		["softReminderBandMaxTokens", "0", "invalidPositiveInt"],
	];
	for (const [field, raw, key] of invalidInputs) {
		assert.deepEqual(parsePosthorseNumericInput(field, raw), { ok: false, key }, raw);
	}
	const tinyFormatted = formatPosthorseNumericInput(1e-7);
	assert.equal(tinyFormatted, "0.0000001");
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", tinyFormatted), {
		ok: true,
		value: 1e-7,
	});
	assert.equal(formatPosthorseNumericInput(2.5e-8), "0.000000025");
});

await test("worker thingHarness ready() stays pending while policy fallback is held and resolves once settled", async (roam, t) => {
	const { api } = roam;
	const { ids, testServer } = roam.testing;
	const { AgentKind } = await import("@earendil-works/pi-roam/v1/sessions");
	const { HarnessPlugins, HarnessSettings, SessionHarness, ThingHarnessParts } =
		await import("@earendil-works/pi-roam/v1/worker/harness");
	const { PosthorseFileSettings, PosthorseSettingsKind } = await import("../../roam/own.ts");
	const { default: workerFacet } = await import("../../roam/worker.ts");
	const env = await createRoamEnv(t, "posthorse-roam-hold-", { stagePlugin: false });
	const { ctx, tempRoot } = env;
	const workspaceId = ids.workspace("hold-test");
	const agentThingId = ids.thing("hold-agent", AgentKind);
	let objects: Parameters<NonNullable<ThingHarness["part"]>>[1] | undefined;
	let setCompaction:
		| ((next: {
				readonly enabled?: boolean;
				readonly reserveTokens?: number;
				readonly backgroundTokens?: number;
		  }) => void)
		| undefined;
	let setFallback:
		| ((
				next:
					| { readonly kind: "hold" }
					| {
							readonly kind: "apply";
							readonly compaction: { enabled?: boolean; reserveTokens?: number };
					  },
		  ) => void)
		| undefined;
	const server = await testServer(
		{
			dataDir: tempRoot,
			plugins: [],
			facets: [
				{
					name: "pi.harness",
					facet: api.defineFacet((registry) => {
						api.contribute(registry, "test.harness.objects", (part) => {
							objects = {
								here: part.get(api.Workspace, { workspace: workspaceId }),
								agent: part.get(AgentKind.contract, {
									workspace: workspaceId,
									thing: agentThingId,
								}),
								given: async () => "not-given" as const,
							};
						});
						registry.serve(HarnessPlugins, {
							compose: (table, context) =>
								api.collectedByKey(
									table,
									(item) => item.name,
									(conflict) => context.report(conflict),
								),
						});
						registry.serve(HarnessSettings, {
							compose: (table) => {
								const compaction = table.find(
									(item) => item.value.compaction !== undefined,
								)?.value.compaction;
								return compaction === undefined ? {} : { compaction };
							},
						});
						registry.serve(SessionHarness, {
							compose: () => undefined,
						});
						registry.serve(ThingHarnessParts, {
							compose: (table, context) =>
								api.collectedByKey(
									table,
									(entry) => entry.kind,
									(conflict) => context.report(conflict),
								),
						});
					}),
				},
				{
					name: "posthorse.server",
					facet: api.defineFacet((registry) => {
						registry.serve(
							PosthorseFileSettings,
							(_params, _principal, _admitted, own) => {
								const compactionState = own.writable<{
									readonly enabled?: boolean;
									readonly reserveTokens?: number;
									readonly backgroundTokens?: number;
								}>({});
								const fallbackState = own.writable<
									| { readonly kind: "hold" }
									| {
											readonly kind: "apply";
											readonly compaction: {
												readonly enabled?: boolean;
												readonly reserveTokens?: number;
											};
									  }
								>({
									kind: "apply",
									compaction: { enabled: true, reserveTokens: 24_000 },
								});
								setCompaction = (next) => {
									compactionState.set(next);
								};
								setFallback = (next) => {
									fallbackState.set(next);
								};
								return {
									compaction: own.derive([compactionState], ([value]) => value),
									fallback: own.derive([fallbackState], ([value]) => value),
								};
							},
							{ admit: () => api.constant(api.allow({})) },
						);
					}),
				},
				{ name: "posthorse", facet: workerFacet },
			],
		},
		ctx,
	);
	env.server = server;

	const parts = await server.host.registry(ThingHarnessParts, ctx);
	await api.until(parts, (table) => table.has(PosthorseSettingsKind.name), ctx);
	const entry = parts.value.get(PosthorseSettingsKind.name)?.value;
	assert.ok(entry?.part);
	assert.ok(objects);

	// Establish an active compaction setting before entering a policy hold.
	const settings = await server.host.registry(HarnessSettings, ctx);
	await api.until(
		settings,
		(value) => value.compaction?.enabled === true && value.compaction.reserveTokens === 24_000,
		ctx,
	);
	const initial = entry.part([], objects);
	assert.ok(initial.ready);
	await initial.ready(ctx);

	// Enter a policy hold and synchronize on the worker receiving the hold state.
	assert.ok(setFallback);
	setFallback({ kind: "hold" });
	await server.host.root(async (rootCtx) => {
		const fileRef = await rootCtx.get(PosthorseFileSettings, {});
		await api.until(fileRef.fallback, (value) => value.kind === "hold", rootCtx);
	}, ctx);

	// Re-apply an empty holding while policy fallback is held.
	const withdrawn = entry.part([], objects);
	const ready = withdrawn.ready;
	assert.ok(ready);

	let readySettled = false;
	const readyPromise = (async () => {
		await ready(ctx);
		readySettled = true;
	})();

	// Synchronize through a real Chord watch barrier on PosthorseFileSettings (no fixed timer).
	assert.ok(setCompaction);
	setCompaction({ backgroundTokens: 4_000 });
	await server.host.root(async (rootCtx) => {
		const fileRef = await rootCtx.get(PosthorseFileSettings, {});
		await api.until(fileRef.compaction, (value) => value.backgroundTokens === 4_000, rootCtx);
	}, ctx);
	assert.equal(readySettled, false, "ready() must remain pending while policy fallback is held");
	assert.equal(settings.value.compaction?.enabled, true);
	assert.equal(settings.value.compaction.reserveTokens, 24_000);

	// Release the hold and verify ready() resolves with the settled locked compaction policy.
	setFallback({
		kind: "apply",
		compaction: { enabled: false, reserveTokens: 50_000 },
	});
	await readyPromise;
	assert.equal(readySettled, true);
	assert.equal(settings.value.compaction.enabled, false);
	assert.equal(settings.value.compaction.reserveTokens, 50_000);
	assert.deepEqual(server.errors, []);
});
