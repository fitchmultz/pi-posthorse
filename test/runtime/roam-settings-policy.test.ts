import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { test } from "./roam-compat-helpers.ts";
import {
	configurePosthorseSeed,
	createRoamEnv,
	createWorkspaceSettings,
	findPosthorseSeed,
	reconcileConfig,
	revokeAgentThingAccess,
} from "./roam-settings-helpers.ts";

await test("PosthorseSettingsKind overrides posthorse.json live, supports workspace overrides, persists across restart, and obeys pi.json policy locks", async (roam, t) => {
	const {
		builtInPlugin,
		owner,
		PolicySnapshots,
		TEST_MODEL_PROVIDER,
		testHarness,
		testServer,
		within,
	} = roam.testing;
	const { HarnessSettings, HeldThings } =
		await import("@earendil-works/pi-roam/v1/worker/harness");
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const env = await createRoamEnv(t, "posthorse-roam-native-settings-");
	const { ctx, plugin } = env;
	let server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	env.server = server;
	const principal = await owner(server, ctx);

	// Seeded global Posthorse settings thing exists with all-null defaults.
	const seed = await findPosthorseSeed(roam, server, ctx);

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
	await reconcileConfig(server, ctx);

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

	const harnessPlugins = [plugin, builtInPlugin("providers"), builtInPlugin("mentions")];
	let harness = await testHarness(server, { plugins: harnessPlugins }, ctx);
	env.harness = harness;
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
	await configurePosthorseSeed(
		roam,
		server,
		seed,
		{
			enabled: false,
			reserveTokens: 48_000,
			backgroundTokens: 0,
			softReminderBandMaxTokens: 16_000,
		},
		ctx,
		principal,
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
	await configurePosthorseSeed(
		roam,
		server,
		seed,
		{ enabled: null, reserveTokens: null },
		ctx,
		principal,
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
	const childThing = await createWorkspaceSettings(
		server,
		harness.workspace,
		"Workspace Posthorse",
		{ reserveTokens: 24_000, keepRecentTokens: 12_000 },
		ctx,
		principal,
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
	await revokeAgentThingAccess(
		roam,
		server,
		harness.workspace,
		childThing,
		harness.session,
		ctx,
		principal,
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
			value.compaction?.reserveTokens === 64_000 && value.compaction.backgroundTokens === 0,
		within("reverted to seed settings", ctx),
	);

	// Persisted overrides survive a server restart.
	await harness.close(ctx);
	env.harness = undefined;
	server = await server.restart(ctx);
	env.server = server;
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
	await configurePosthorseSeed(
		roam,
		server,
		seed,
		{ enabled: false, reserveTokens: 48_000 },
		ctx,
		principal,
	);
	harness = await testHarness(server, { plugins: harnessPlugins }, ctx);
	env.harness = harness;
	await harness.harness(ctx);
	const lockedSettings = await harness.host.registry(HarnessSettings, ctx);
	await roam.api.until(
		lockedSettings,
		(value) => value.compaction?.enabled === false && value.compaction.reserveTokens === 48_000,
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
		await reconcileConfig(server, ctx);
		await roam.api.until(
			await server.host.registry(PolicySnapshots, ctx),
			(now) => now?.locked.has(PosthorseSettingsKind.name) === true,
			within("Posthorse policy lock", ctx),
		);
		await roam.api.until(
			lockedSettings,
			(value) =>
				value.compaction?.enabled === false && value.compaction.reserveTokens === 50_000,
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
	await reconcileConfig(server, ctx);
	await roam.api.until(
		await server.host.registry(PolicySnapshots, ctx),
		(now) => now?.locked.has(PosthorseSettingsKind.name) !== true,
		within("Posthorse policy unlocked", ctx),
	);
	const overrideThing = await createWorkspaceSettings(
		server,
		harness.workspace,
		"Withdrawn Override",
		{ enabled: true, reserveTokens: 24_000 },
		ctx,
		principal,
	);
	await harness.held(
		overrideThing,
		(held) => held.granted.has("read"),
		within("override thing active before lock", ctx),
	);
	await roam.api.until(
		lockedSettings,
		(value) => value.compaction?.enabled === true && value.compaction.reserveTokens === 24_000,
		within("workspace override applied before lock", ctx),
	);
	await revokeAgentThingAccess(
		roam,
		server,
		seed.workspace,
		seed.thing,
		harness.session,
		ctx,
		principal,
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
	await reconcileConfig(server, ctx);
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
		(value) => value.compaction?.enabled === false && value.compaction.reserveTokens === 50_000,
		within("locked policy clears withdrawn override", ctx),
	);
	assert.equal(enforced.compaction?.keepRecentTokens, undefined);
	assert.deepEqual(harness.errors, []);
	assert.deepEqual(server.errors, []);
});

await test("proactiveNewContext opt-in exposes new_context live without disturbing pi.context default", async (roam, t) => {
	const { builtInPlugin, owner, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { HarnessPlugins } = await import("@earendil-works/pi-roam/v1/worker/harness");
	const { ResetEntry } = roam.durable;
	const env = await createRoamEnv(t, "posthorse-roam-proactive-", { timeoutMs: 60_000 });
	const { ctx, plugin } = env;
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	env.server = server;
	const principal = await owner(server, ctx);
	const seed = await findPosthorseSeed(roam, server, ctx);
	const harness = await testHarness(
		server,
		{
			plugins: [
				plugin,
				builtInPlugin("context"),
				builtInPlugin("providers"),
				builtInPlugin("mentions"),
			],
		},
		ctx,
	);
	env.harness = harness;

	const open = await harness.harness(ctx);
	const root = await open.durable.root(ctx);
	await harness.held(seed.thing, (held) => held.granted.has("read"), ctx);

	// Default (off): pi.context's handoff stays active and new_context is not registered.
	const defaultTools = new Set((await root.agent(ctx)).tools.map((tool) => tool.name));
	assert.equal(defaultTools.has("handoff"), true);
	assert.equal(defaultTools.has("new_context"), false);

	harness.respond([fauxAssistantMessage("default check")]);
	await harness.ask("Check default guidance", ctx);
	const defaultSection = harness.sections().get("posthorse") ?? "";
	assert.match(defaultSection, /handoff is only when the person asks for a fresh context/u);
	assert.doesNotMatch(defaultSection, /new_context is an optional clean reset/u);

	// Opt in live via PosthorseSettingsKind: new_context appears without restarting the worker.
	await configurePosthorseSeed(roam, server, seed, { proactiveNewContext: true }, ctx, principal);
	const pluginsRegistry = await harness.host.registry(HarnessPlugins, ctx);
	await roam.api.until(
		pluginsRegistry,
		(plugins) =>
			plugins.get("posthorse")?.value.tools?.some((tool) => tool.name === "new_context") ===
			true,
		ctx,
	);
	const enabledTools = new Set((await root.agent(ctx)).tools.map((tool) => tool.name));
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
	assert.match(
		harness.sections().get("posthorse") ?? "",
		/new_context is an optional clean reset/u,
	);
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
	await reconcileConfig(server, ctx);
	await configurePosthorseSeed(roam, server, seed, { proactiveNewContext: null }, ctx, principal);
	assert.equal(
		(await root.agent(ctx)).tools.some((tool) => tool.name === "new_context"),
		true,
		"file fallback should keep proactiveNewContext enabled while override is null",
	);
	await configurePosthorseSeed(
		roam,
		server,
		seed,
		{ proactiveNewContext: false },
		ctx,
		principal,
	);
	await roam.api.until(
		pluginsRegistry,
		(plugins) =>
			plugins.get("posthorse")?.value.tools?.some((tool) => tool.name === "new_context") !==
			true,
		ctx,
	);
	const disabledTools = new Set((await root.agent(ctx)).tools.map((tool) => tool.name));
	assert.equal(disabledTools.has("new_context"), false);
	assert.equal(disabledTools.has("handoff"), true);
	assert.deepEqual(harness.errors, []);
	assert.deepEqual(server.errors, []);
});
