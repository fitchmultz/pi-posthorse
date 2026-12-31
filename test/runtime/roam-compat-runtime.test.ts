import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AUTO_HANDOFF_PREFIX } from "../../src/core-contracts.ts";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import {
	createBoundedContext,
	stagePluginCopy,
	startRoamHarness,
	teardownRoamTest,
	test,
} from "./roam-compat-helpers.ts";

await test("Roam loads Posthorse docs and defers history and handoff to pi.context", async (roam, t) => {
	const { harness, server, ctx } = await startRoamHarness(roam, t, ["context", "docs"]);
	const root = await (await harness.harness(ctx)).durable.root(ctx);
	const agent = await root.agent(ctx);
	const tools = new Set(agent.tools.map((tool) => tool.name));
	for (const name of ["notes", "get_context_remaining", "handoff"]) {
		assert.ok(tools.has(name), name);
	}
	for (const name of ["history", "new_context"]) {
		assert.ok(!tools.has(name), name);
	}
	const callable = new Set(agent.callable.map((tool) => tool.name));
	const contextTools = ["pi__context__tools__search", "pi__context__tools__read"];
	for (const name of contextTools) {
		assert.ok(callable.has(name), name);
	}
	harness.respond([
		fauxAssistantMessage(
			[
				fauxToolCall("codemode", {
					code: 'return await tools.pi__docs__tools__read({ doc: "posthorse" });',
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Read docs"),
	]);
	await harness.ask("Read Posthorse documentation", ctx);
	const docs = harness.results().find((item) => item.tool === "codemode");
	assert.ok(docs && !docs.isError, docs?.text);
	assert.match(docs.text, /Posthorse/u);
	const guidance = harness.sections().get("posthorse");
	assert.ok(guidance !== undefined);
	for (const name of ["handoff", ...contextTools]) {
		assert.ok(guidance.includes(name), guidance);
	}
	assert.doesNotMatch(guidance, /new_context|use history/u);
	assert.deepEqual(harness.errors, []);
	assert.deepEqual(server.errors, []);
});

await test("Roam recovers from overflow without an extra model summary", async (roam, t) => {
	const { harness, ctx } = await startRoamHarness(roam, t, ["context"]);
	const { CompactionEntry } = roam.durable;
	const root = await (await harness.harness(ctx)).durable.root(ctx);
	await root.configure(
		{
			compaction: {
				enabled: true,
				reserveTokens: 200,
				keepRecentTokens: 1,
				backgroundTokens: 0,
			},
		},
		ctx,
	);
	// Durable can only cut the transcript when there is an earlier turn to discard.
	harness.respond([fauxAssistantMessage("First draft ready")]);
	await harness.ask("Draft the outline", ctx);
	let overflowModelCalls = 0;
	harness.respond([
		() => {
			overflowModelCalls++;
			return fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "prompt is too long: 200000 tokens > 128000 maximum",
			});
		},
		() => {
			overflowModelCalls++;
			return fauxAssistantMessage("ack after overflow rollover");
		},
	]);
	await harness.ask("Trigger overflow", ctx);
	assert.equal(overflowModelCalls, 2);
	const entriesAfterOverflow = (await root.entries({ order: "ascending" }, 200, undefined, ctx))
		.items;
	const overflowCompaction = entriesAfterOverflow.find(
		(entry) => CompactionEntry.is(entry) && entry.data.reason === "overflow",
	);
	assert.ok(overflowCompaction !== undefined, "expected Roam overflow compaction entry");
	assert.ok(JSON.stringify(overflowCompaction.model).includes(AUTO_HANDOFF_PREFIX));
});

await test("roam plugin hot reloads cleanly from a temp copy and coexists with a stacked sibling Durable extension", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry } = roam.durable;
	const { until } = roam.api;
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-reload-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		const siblingDir = join(tempRoot, "sibling");
		await mkdir(siblingDir);
		await writeFile(
			join(siblingDir, "package.json"),
			JSON.stringify({
				name: "posthorse-test-sibling",
				version: "1.0.0",
				private: true,
				type: "module",
				keywords: ["pi-roam-plugin"],
				peerDependencies: { "@earendil-works/pi-roam": "*" },
			}),
		);
		await writeFile(
			join(siblingDir, "plugin.json"),
			JSON.stringify({
				name: "test.sibling",
				version: "1.0.0",
				title: "Sibling",
				description: "Test sibling Durable extension.",
				default: "on",
			}),
		);
		await writeFile(
			join(siblingDir, "worker.ts"),
			[
				'import { defineFacet } from "@earendil-works/pi-roam/v1";',
				'import { defineExtension, defineTool } from "@earendil-works/pi-roam/v1/worker";',
				'import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";',
				"export default defineFacet((_host, self) => {",
				'  const ext = defineExtension({ name: "test-sibling", tools: [defineTool({ name: "sibling_ping", direct: true, description: "Ping", parameters: { type: "object", properties: {} }, async execute() { return { output: [{ type: "text", text: "pong" }] }; } })] });',
				"  self.contribute(HarnessPlugins, [ext]);",
				"});",
			].join("\n"),
		);

		const serverPlugins = [pluginCopy, siblingDir, TEST_MODEL_PROVIDER];
		const harnessPlugins = [
			pluginCopy,
			siblingDir,
			builtInPlugin("context"),
			builtInPlugin("providers"),
			builtInPlugin("mentions"),
		];
		server = await testServer({ plugins: serverPlugins }, ctx);
		harness = await testHarness(server, { plugins: harnessPlugins }, ctx);
		const initialOpen = await harness.harness(ctx);
		const initialRoot = await initialOpen.durable.root(ctx);
		const initialAgent = await initialRoot.agent(ctx);
		assert.ok(initialAgent.sections.some((section) => section.key === "posthorse"));
		assert.ok(initialAgent.extensions.some((ext) => ext.name === "test-sibling"));

		// Edit the staged temp copy so hot reload must actually rebuild and swap behavior.
		const workerFile = join(pluginCopy, "roam/worker.ts");
		const worker = await readFile(workerFile, "utf8");
		await writeFile(
			workerFile,
			worker.replace(
				'createDefaultPeerCapabilities("roam")',
				'{ ...createDefaultPeerCapabilities("roam"), sectionKey: "posthorse_reloaded" }',
			),
		);
		await until(server.plugins, (state) => state.dirty.length > 0, ctx);
		await server.apply(ctx);
		await harness.reload(ctx);
		assert.equal(harness.errors.length, 0);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const agent = await root.agent(ctx);
		assert.ok(agent.extensions.some((ext) => ext.name === "posthorse"));
		assert.ok(agent.extensions.some((ext) => ext.name === "test-sibling"));
		assert.equal(
			agent.sections.some((section) => section.key === "posthorse_reloaded"),
			true,
			"expected reloaded temp copy sectionKey to take effect",
		);
		assert.equal(
			agent.sections.some((section) => section.key === "posthorse"),
			false,
		);

		// Run a real turn exercising the sibling tool and trigger Posthorse automatic rollover.
		await root.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 118_000,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		let stackedModelCalls = 0;
		harness.respond([
			() => {
				stackedModelCalls++;
				return fauxAssistantMessage([fauxToolCall("sibling_ping", {}, { id: "sp1" })], {
					stopReason: "toolUse",
				});
			},
			() => {
				stackedModelCalls++;
				return fauxAssistantMessage("sibling pong ack");
			},
			() => {
				stackedModelCalls++;
				return fauxAssistantMessage("post-rollover ack");
			},
		]);
		await harness.ask(`Run sibling tool ${"stacked ".repeat(6_000)}`, ctx);
		const siblingResult = harness.results().findLast((item) => item.tool === "sibling_ping");
		await harness.ask("continue after stacked rollover", ctx);
		assert.ok(siblingResult !== undefined, "expected sibling_ping tool result");
		assert.equal(siblingResult.isError, false);
		assert.ok(siblingResult.text.includes("pong"));
		assert.equal(stackedModelCalls, 3);
		const stackedEntries = (await root.entries({ order: "ascending" }, 200, undefined, ctx))
			.items;
		const stackedCompaction = stackedEntries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(
			stackedCompaction !== undefined,
			"expected Posthorse rollover with sibling active",
		);
		assert.ok(JSON.stringify(stackedCompaction.model).includes(AUTO_HANDOFF_PREFIX));
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});
