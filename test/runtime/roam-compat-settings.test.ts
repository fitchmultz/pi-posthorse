import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { FileFallbackValue } from "../../roam/own.ts";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import type { ThingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	createBoundedContext,
	teardownRoamTest,
	stagePluginCopy,
	test,
} from "./roam-compat-helpers.ts";

await test("a Roam worker with the original v1 file-settings contract binds to the upgraded server", async (roam) => {
	const { api, testing } = roam;
	const { ServerRuntime } = await import("@earendil-works/pi-roam/v1/server");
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
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-file-settings-upgrade-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testing.testServer({ plugins: [plugin, testing.TEST_MODEL_PROVIDER] }, ctx);
		const compaction = { enabled: false, reserveTokens: 48_000 };
		await writeFile(
			join(server.dataDir, "posthorse.json"),
			JSON.stringify({ compaction, proactiveNewContext: true }),
		);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		await config.check(ctx);
		harness = await testing.testHarness(server, { plugins: [] }, ctx);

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
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("Roam merges the reminder threshold and band across both posthorse.json layers", async (roam) => {
	const { TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { PosthorseFileSettings } = await import("../../roam/own.ts");
	const { ServerRuntime } = await import("@earendil-works/pi-roam/v1/server");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-file-layers-"));
	const plugin = join(tempRoot, "posthorse");
	const folder = join(tempRoot, "admin");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		await mkdir(folder);
		server = await testServer(
			{ plugins: [plugin, TEST_MODEL_PROVIDER], admin: { folder } },
			ctx,
		);
		harness = await testHarness(server, { plugins: [] }, ctx);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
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
			await config.check(ctx);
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
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("posthorse.json updates Roam's compaction settings and budget without restarting the worker", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { HarnessSettings } = await import("@earendil-works/pi-roam/v1/worker/harness");
	const { ServerRuntime } = await import("@earendil-works/pi-roam/v1/server");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-settings-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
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
		const report = await config.check(ctx);
		assert.ok(report.files.some((file) => file.name === "posthorse.json"));
		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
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
		const invalid = await config.check(ctx);
		const file = invalid.files.find((item) => item.name === "posthorse.json");
		assert.ok(file && file.problems.length > 0);
		assert.equal(settings.value.compaction?.reserveTokens, 64_000);
		await writeFile(path, JSON.stringify({ compaction: { enabled: false } }));
		await config.check(ctx);
		const disabled = await roam.api.until(
			settings,
			(value) => value.compaction?.enabled === false,
			ctx,
		);
		assert.equal(disabled.compaction?.reserveTokens, undefined);
		await rm(path);
		await config.check(ctx);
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
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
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

	// All-null overrides preserve file fallback untouched.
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

	// False and 0 override truthy / non-zero file fallbacks; partial band merges with file band.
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

	// Partial band without file fallback does not emit an incomplete band.
	assert.deepEqual(
		mergeCompactionSettings(
			{},
			applySettingsPatch(DEFAULT_POSTHORSE_SETTINGS, {
				softReminderBandMaxTokens: 32_000,
			}),
		),
		{},
	);

	// Schema accepts band fraction 1 (matching posthorse.json 1:1) and rejects 0, >1, and threshold 1.
	assert.equal(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderBandMaxTokens: 32_000,
			softReminderBandFraction: 1,
		}),
		undefined,
	);
	assert.equal(
		roam.api.checkValue(Compaction, {
			softReminder: { band: { maxTokens: 32_000, fraction: 1 } },
		}),
		undefined,
	);
	assert.notEqual(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderThreshold: 1,
		}),
		undefined,
	);
	assert.notEqual(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderBandFraction: 0,
		}),
		undefined,
	);
	assert.notEqual(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderBandFraction: 1.1,
		}),
		undefined,
	);

	// Decimal fraction parser accepts both dot and German decimal comma inputs.
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", "0,9"), {
		ok: true,
		value: 0.9,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", ",85"), {
		ok: true,
		value: 0.85,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandFraction", "0,1"), {
		ok: true,
		value: 0.1,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandFraction", "1,0"), {
		ok: true,
		value: 1,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", "1,0"), {
		ok: false,
		key: "invalidThreshold",
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandFraction", "0,9,1"), {
		ok: false,
		key: "invalidBandFraction",
	});

	// Tiny fractions format without scientific notation and round-trip cleanly through the parser.
	const tinyParsed = parsePosthorseNumericInput("softReminderThreshold", "0.0000001");
	assert.deepEqual(tinyParsed, { ok: true, value: 1e-7 });
	const tinyFormatted = formatPosthorseNumericInput(tinyParsed.value);
	assert.equal(tinyFormatted, "0.0000001");
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", tinyFormatted), {
		ok: true,
		value: 1e-7,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", "1e-7"), {
		ok: true,
		value: 1e-7,
	});
	assert.equal(formatPosthorseNumericInput(2.5e-8), "0.000000025");

	// Whole-number token parser accepts consistently grouped EN/DE counts and rejects decimals or mixed/malformed groups.
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "64,000"), {
		ok: true,
		value: 64_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "1,000,000"), {
		ok: true,
		value: 1_000_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("keepRecentTokens", "64.000"), {
		ok: true,
		value: 64_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandMaxTokens", "32\u202f000"), {
		ok: true,
		value: 32_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "64.5"), {
		ok: false,
		key: "invalidNonNegativeInt",
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "64,00"), {
		ok: false,
		key: "invalidNonNegativeInt",
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "1,000.000"), {
		ok: false,
		key: "invalidNonNegativeInt",
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandMaxTokens", "0"), {
		ok: false,
		key: "invalidPositiveInt",
	});
});

await test("PosthorseSettingsKind overrides posthorse.json live, supports workspace overrides, persists across restart, and obeys pi.json policy locks", async (roam) => {
	const {
		builtInPlugin,
		ids,
		owner,
		PolicySnapshots,
		TEST_MODEL_PROVIDER,
		testHarness,
		testServer,
		within,
	} = roam.testing;
	const { HarnessSettings, HeldThings } =
		await import("@earendil-works/pi-roam/v1/worker/harness");
	const { makeThing, OneThing, ServerRuntime, Things } =
		await import("@earendil-works/pi-roam/v1/server");
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-native-settings-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
		const principal = await owner(server, ctx);

		// Seeded global Posthorse settings thing exists with all-null defaults.
		const seed = await server.host.root(async (rootCtx) => {
			const one = await rootCtx.get(OneThing, { kind: PosthorseSettingsKind.name });
			const id = await roam.api.until(
				one.thing,
				(value) => value !== "",
				within("Posthorse settings seed", rootCtx),
			);
			const workspace = await (await rootCtx.get(Things, {})).pi({}, rootCtx);
			return { workspace, thing: ids.thing(id, PosthorseSettingsKind) };
		}, ctx);

		// Write posthorse.json fallback and verify seeded fileFallback + worker pick it up live.
		const configPath = join(server.dataDir, "posthorse.json");
		const fileCompaction = {
			enabled: true,
			reserveTokens: 64_000,
			keepRecentTokens: 30_000,
			backgroundTokens: 4_000,
			providerSummary: "prefix" as const,
			softReminder: { threshold: 0.85, band: { maxTokens: 32_000, fraction: 0.1 } },
		};
		await writeFile(configPath, JSON.stringify({ compaction: fileCompaction }));
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		await config.check(ctx);

		await server.host.root(
			async (rootCtx) => {
				const ref = await rootCtx.get(PosthorseSettingsKind.contract, seed);
				assert.equal(ref.name.value, "Posthorse settings");
				const read = roam.api.withTicks(ref, "read");
				assert.ok(read);
				assert.equal(read.enabled.value, null);
				assert.equal(read.reserveTokens.value, null);
				assert.equal(read.hostDefaults.value.enabled, true);
				assert.equal(
					read.hostDefaults.value.reserveTokens,
					roam.durable.DEFAULT_COMPACTION_POLICY.reserveTokens,
				);
				assert.equal(
					read.hostDefaults.value.keepRecentTokens,
					roam.durable.DEFAULT_COMPACTION_POLICY.keepRecentTokens,
				);
				assert.equal(
					read.hostDefaults.value.backgroundTokens,
					roam.durable.DEFAULT_COMPACTION_POLICY.backgroundTokens,
				);
				assert.equal(
					read.hostDefaults.value.softReminderThreshold,
					"providerSummary" in roam.durable.DEFAULT_COMPACTION_POLICY ? 0.9 : undefined,
				);
				assert.equal(
					read.hostDefaults.value.supportsAutoProviderSummary,
					Reflect.get(roam.durable, "SUPPORTS_AUTO_PROVIDER_SUMMARY") === true,
				);
				await roam.api.until(
					read.fileFallback,
					(value) => value.reserveTokens === 64_000,
					within("file fallback on seed", rootCtx),
				);
			},
			ctx,
			{ principal },
		);

		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
		await harness.harness(ctx);
		await harness.held(
			seed.thing,
			(held) => held.granted.has("read"),
			within("inherited Posthorse settings", ctx),
		);
		const settings = await harness.host.registry(HarnessSettings, ctx);
		await roam.api.until(
			settings,
			(value) => value.compaction?.reserveTokens === 64_000,
			within("file fallback applied", ctx),
		);

		// Explicit edits on seeded Posthorse settings override posthorse.json live without restart.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure(
					{
						enabled: false,
						reserveTokens: 48_000,
						backgroundTokens: 0,
						softReminderBandMaxTokens: 16_000,
					},
					rootCtx,
				);
			},
			ctx,
			{ principal },
		);
		const overridden = await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 48_000 &&
				value.compaction.enabled === false &&
				value.compaction.backgroundTokens === 0,
			within("seed override applied", ctx),
		);
		assert.equal(overridden.compaction?.keepRecentTokens, 30_000);
		if ("providerSummary" in roam.durable.DEFAULT_COMPACTION_POLICY) {
			assert.partialDeepStrictEqual(overridden.compaction, {
				providerSummary: "prefix",
				softReminder: { threshold: 0.85, band: { maxTokens: 16_000, fraction: 0.1 } },
			});
		}

		// Resetting individual fields to null falls back to posthorse.json live while keeping other overrides.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ enabled: null, reserveTokens: null }, rootCtx);
			},
			ctx,
			{ principal },
		);
		await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 64_000 &&
				value.compaction.enabled === true &&
				value.compaction.backgroundTokens === 0,
			within("partial reset fallback", ctx),
		);

		// Workspace override takes precedence over the global seed; revoking it falls back to seed.
		const sessionWorkspace = harness.workspace;
		const sessionId = harness.session;
		const { thing: childThing } = await server.host.root(
			async (rootCtx) =>
				makeThing(
					await rootCtx.get(Things, {}),
					PosthorseSettingsKind,
					{
						workspace: sessionWorkspace,
						name: "Workspace Posthorse",
						input: { reserveTokens: 24_000, keepRecentTokens: 12_000 },
						by: { kind: "person", person: principal.person },
					},
					rootCtx,
				),
			ctx,
		);
		await harness.held(
			childThing,
			(held) => held.granted.has("read"),
			within("child Posthorse settings", ctx),
		);
		await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 24_000 &&
				value.compaction.keepRecentTokens === 12_000 &&
				value.compaction.backgroundTokens === 4_000,
			within("child override active", ctx),
		);

		const holding = await harness.host.registry(HeldThings, ctx);
		await server.host.root(
			async (rootCtx) => {
				const share = roam.api.withTicks(
					await rootCtx.get(roam.api.Workspace, { workspace: sessionWorkspace }),
					"share",
				);
				assert.ok(share);
				await share.setRole(
					{
						thing: childThing,
						party: { kind: "agent", session: sessionId },
						role: "none",
					},
					rootCtx,
				);
			},
			ctx,
			{ principal },
		);
		await roam.api.until(
			holding,
			(value) =>
				value?.things
					.get(PosthorseSettingsKind.name)
					?.some((candidate) => candidate.thing === childThing) !== true,
			within("revoked child settings", ctx),
		);
		await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 64_000 &&
				value.compaction.backgroundTokens === 0,
			within("reverted to seed settings", ctx),
		);

		// Persisted overrides survive a server restart.
		await harness.close(ctx);
		harness = undefined;
		server = await server.restart(ctx);
		const restartedConfig = (await server.host.registry(ServerRuntime, ctx)).value.config;
		await server.host.root(
			async (rootCtx) => {
				const read = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"read",
				);
				assert.ok(read);
				assert.equal(read.backgroundTokens.value, 0);
				assert.equal(read.softReminderBandMaxTokens.value, 16_000);
				assert.equal(read.reserveTokens.value, null);
			},
			ctx,
			{ principal },
		);

		// pi.json policy value push and lock withhold edit, block conflicting writes at commit,
		// and never transiently leak posthorse.json fallback into a running worker while gating.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ enabled: false, reserveTokens: 48_000 }, rootCtx);
			},
			ctx,
			{ principal },
		);
		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
		await harness.harness(ctx);
		const lockedSettings = await harness.host.registry(HarnessSettings, ctx);
		await roam.api.until(
			lockedSettings,
			(value) =>
				value.compaction?.enabled === false && value.compaction.reserveTokens === 48_000,
			within("pre-lock seed applied", ctx),
		);
		const observedDuringLock: Array<{
			readonly enabled?: boolean | undefined;
			readonly reserveTokens?: number | undefined;
		}> = [];
		const settingsWatch = await lockedSettings.watch(ctx);
		try {
			settingsWatch.start(async (call) => {
				if (call.kind === "value") {
					observedDuringLock.push({
						enabled: call.value.compaction?.enabled,
						reserveTokens: call.value.compaction?.reserveTokens,
					});
				}
			});
			const policyValue = {
				enabled: false,
				reserveTokens: 50_000,
				providerSummary: "window" as const,
			};
			const kinds = { [PosthorseSettingsKind.name]: { value: policyValue, lock: true } };
			await writeFile(join(server.dataDir, "pi.json"), JSON.stringify({ kinds }), {
				mode: 0o600,
			});
			// Reconcile explicitly: the test observes the live policy transition, not OS file watching.
			await restartedConfig.check(ctx);
			await roam.api.until(
				await server.host.registry(PolicySnapshots, ctx),
				(now) => now?.locked.has(PosthorseSettingsKind.name) === true,
				within("Posthorse policy lock", ctx),
			);
			await roam.api.until(
				lockedSettings,
				(value) =>
					value.compaction?.enabled === false &&
					value.compaction.reserveTokens === 50_000,
				within("locked policy applied to worker", ctx),
			);
		} finally {
			await settingsWatch.stop();
		}
		assert.equal(
			observedDuringLock.some(
				(entry) => entry.enabled === true || entry.reserveTokens === 64_000,
			),
			false,
			`Unexpected transient posthorse.json fallback during lock apply: ${JSON.stringify(observedDuringLock)}`,
		);
		await server.host.root(
			async (rootCtx) => {
				const ref = await rootCtx.get(PosthorseSettingsKind.contract, seed);
				assert.equal(roam.api.withTicks(ref, "edit"), undefined);
				const read = roam.api.withTicks(ref, "read");
				assert.ok(read);
				assert.equal(read.enabled.value, false);
				assert.equal(read.reserveTokens.value, 50_000);
				assert.equal(read.providerSummary.value, "window");
				assert.equal(read.backgroundTokens.value, 0);
			},
			ctx,
			{ principal },
		);
		await server.host.root(async (rootCtx) => {
			const edit = roam.api.withTicks(
				await rootCtx.get(PosthorseSettingsKind.contract, seed),
				"edit",
			);
			assert.ok(edit);
			await assert.rejects(edit.configure({ reserveTokens: 1_000 }, rootCtx), {
				code: "forbidden",
			});
		}, ctx);

		// Settled lock with Global seed unreadable (role: none) clears a withdrawn workspace override
		// and applies the locked policy without leaking posthorse.json.
		await rm(join(server.dataDir, "pi.json"), { force: true });
		await restartedConfig.check(ctx);
		await roam.api.until(
			await server.host.registry(PolicySnapshots, ctx),
			(now) => now?.locked.has(PosthorseSettingsKind.name) !== true,
			within("Posthorse policy unlocked", ctx),
		);
		const lockedWorkspace = harness.workspace;
		const lockedSessionId = harness.session;
		const { thing: overrideThing } = await server.host.root(
			async (rootCtx) =>
				makeThing(
					await rootCtx.get(Things, {}),
					PosthorseSettingsKind,
					{
						workspace: lockedWorkspace,
						name: "Withdrawn Override",
						input: { enabled: true, reserveTokens: 24_000 },
						by: { kind: "person", person: principal.person },
					},
					rootCtx,
				),
			ctx,
		);
		await harness.held(
			overrideThing,
			(held) => held.granted.has("read"),
			within("override thing active before lock", ctx),
		);
		await roam.api.until(
			lockedSettings,
			(value) =>
				value.compaction?.enabled === true && value.compaction.reserveTokens === 24_000,
			within("workspace override applied before lock", ctx),
		);
		await server.host.root(
			async (rootCtx) => {
				const share = roam.api.withTicks(
					await rootCtx.get(roam.api.Workspace, { workspace: seed.workspace }),
					"share",
				);
				assert.ok(share);
				await share.setRole(
					{
						thing: seed.thing,
						party: { kind: "agent", session: lockedSessionId },
						role: "none",
					},
					rootCtx,
				);
			},
			ctx,
			{ principal },
		);
		const lockOnly = {
			[PosthorseSettingsKind.name]: {
				value: { enabled: false, reserveTokens: 50_000 },
				lock: true,
			},
		};
		await writeFile(join(server.dataDir, "pi.json"), JSON.stringify({ kinds: lockOnly }), {
			mode: 0o600,
		});
		await restartedConfig.check(ctx);
		await roam.api.until(
			await server.host.registry(PolicySnapshots, ctx),
			(now) => now?.locked.has(PosthorseSettingsKind.name) === true,
			within("Posthorse policy re-locked", ctx),
		);
		const lockedHolding = await harness.host.registry(HeldThings, ctx);
		await roam.api.until(
			lockedHolding,
			(value) => (value?.things.get(PosthorseSettingsKind.name)?.length ?? 0) === 0,
			within("withdrawn override and unreadable seed", ctx),
		);
		const enforced = await roam.api.until(
			lockedSettings,
			(value) =>
				value.compaction?.enabled === false && value.compaction.reserveTokens === 50_000,
			within("locked policy clears withdrawn override", ctx),
		);
		assert.equal(enforced.compaction?.keepRecentTokens, undefined);

		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("worker thingHarness ready() stays pending while policy fallback is held and resolves once settled", async (roam) => {
	const { api } = roam;
	const { ids, testServer } = roam.testing;
	const { AgentKind } = await import("@earendil-works/pi-roam/v1/sessions");
	const { HarnessPlugins, HarnessSettings, SessionHarness, ThingHarnessParts } =
		await import("@earendil-works/pi-roam/v1/worker/harness");
	const { PosthorseFileSettings, PosthorseSettingsKind } = await import("../../roam/own.ts");
	const { default: workerFacet } = await import("../../roam/worker.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-hold-"));
	const bounded = createBoundedContext();
	const ctx = bounded.context;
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
	let server: TestServer | undefined;
	try {
		server = await testServer(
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
										compaction: own.derive(
											[compactionState],
											([value]) => value,
										),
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

		const parts = await server.host.registry(ThingHarnessParts, ctx);
		await api.until(parts, (table) => table.has(PosthorseSettingsKind.name), ctx);
		const entry = parts.value.get(PosthorseSettingsKind.name)?.value;
		assert.ok(entry?.part);
		assert.ok(objects);

		// Establish an active compaction setting before entering a policy hold.
		const settings = await server.host.registry(HarnessSettings, ctx);
		await api.until(
			settings,
			(value) =>
				value.compaction?.enabled === true && value.compaction.reserveTokens === 24_000,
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
			await api.until(
				fileRef.compaction,
				(value) => value.backgroundTokens === 4_000,
				rootCtx,
			);
		}, ctx);
		assert.equal(
			readySettled,
			false,
			"ready() must remain pending while policy fallback is held",
		);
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
	} finally {
		await teardownRoamTest(undefined, server, bounded, tempRoot);
	}
});

await test("proactiveNewContext opt-in exposes new_context live without disturbing pi.context default", async (roam) => {
	const { builtInPlugin, ids, owner, TEST_MODEL_PROVIDER, testHarness, testServer, within } =
		roam.testing;
	const { OneThing, ServerRuntime, Things } = await import("@earendil-works/pi-roam/v1/server");
	const { HarnessPlugins } = await import("@earendil-works/pi-roam/v1/worker/harness");
	const { ResetEntry } = roam.durable;
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-proactive-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext(60_000);
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		server = await testServer({ plugins: [pluginCopy, TEST_MODEL_PROVIDER] }, ctx);
		const principal = await owner(server, ctx);
		const seed = await server.host.root(async (rootCtx) => {
			const one = await rootCtx.get(OneThing, { kind: PosthorseSettingsKind.name });
			const id = await roam.api.until(
				one.thing,
				(value) => value !== "",
				within("Posthorse settings seed", rootCtx),
			);
			const workspace = await (await rootCtx.get(Things, {})).pi({}, rootCtx);
			return {
				workspace,
				thing: ids.thing(id, PosthorseSettingsKind),
			};
		}, ctx);
		harness = await testHarness(
			server,
			{
				plugins: [
					pluginCopy,
					builtInPlugin("context"),
					builtInPlugin("providers"),
					builtInPlugin("mentions"),
				],
			},
			ctx,
		);

		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		await harness.held(seed.thing, (held) => held.granted.has("read"), ctx);

		// Default (off): pi.context's handoff stays active and new_context is not registered.
		const defaultAgent = await root.agent(ctx);
		const defaultTools = new Set(defaultAgent.tools.map((tool) => tool.name));
		assert.equal(defaultTools.has("handoff"), true);
		assert.equal(defaultTools.has("new_context"), false);

		harness.respond([fauxAssistantMessage("default check")]);
		await harness.ask("Check default guidance", ctx);
		const defaultSection = harness.sections().get("posthorse") ?? "";
		assert.match(defaultSection, /handoff is only when the person asks for a fresh context/u);
		assert.doesNotMatch(defaultSection, /new_context is an optional clean reset/u);

		// Opt in live via PosthorseSettingsKind: new_context appears without restarting the worker.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ proactiveNewContext: true }, rootCtx);
			},
			ctx,
			{ principal },
		);
		const pluginsRegistry = await harness.host.registry(HarnessPlugins, ctx);
		await roam.api.until(
			pluginsRegistry,
			(plugins) =>
				plugins
					.get("posthorse")
					?.value.tools?.some((tool) => tool.name === "new_context") === true,
			ctx,
		);
		const enabledAgent = await root.agent(ctx);
		const enabledTools = new Set(enabledAgent.tools.map((tool) => tool.name));
		assert.equal(enabledTools.has("new_context"), true);
		assert.equal(enabledTools.has("handoff"), true, "pi.context handoff remains untouched");

		harness.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"new_context",
						{ handoff: "Continue with proactive reset state" },
						{ id: "nc1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("continued in fresh window"),
		]);
		const settled = await harness.ask("Use proactive new_context", ctx);
		assert.equal(settled.status, "done");
		const enabledSection = harness.sections().get("posthorse") ?? "";
		assert.match(enabledSection, /new_context is an optional clean reset/u);
		const contextAfterToolReset = await root.context(ctx);
		assert.equal(contextAfterToolReset.head?.kind, ResetEntry.kind);
		assert.ok(
			JSON.stringify(contextAfterToolReset.messages).includes(
				"Continue with proactive reset state",
			),
		);

		// posthorse.json fallback also works when PosthorseSettings leaves proactiveNewContext unset,
		// and explicit false on PosthorseSettings overrides posthorse.json live.
		await writeFile(
			join(server.dataDir, "posthorse.json"),
			JSON.stringify({ proactiveNewContext: true }),
		);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		await config.check(ctx);
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ proactiveNewContext: null }, rootCtx);
			},
			ctx,
			{ principal },
		);
		assert.equal(
			(await root.agent(ctx)).tools.some((tool) => tool.name === "new_context"),
			true,
			"file fallback should keep proactiveNewContext enabled while override is null",
		);
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ proactiveNewContext: false }, rootCtx);
			},
			ctx,
			{ principal },
		);
		await roam.api.until(
			pluginsRegistry,
			(plugins) =>
				plugins
					.get("posthorse")
					?.value.tools?.some((tool) => tool.name === "new_context") !== true,
			ctx,
		);
		const disabledAgent = await root.agent(ctx);
		assert.equal(
			disabledAgent.tools.some((tool) => tool.name === "new_context"),
			false,
		);
		assert.equal(
			disabledAgent.tools.some((tool) => tool.name === "handoff"),
			true,
		);
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});
