import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { AUTO_HANDOFF_PREFIX, ESTIMATED_IMAGE_CHARS } from "../../src/core-contracts.ts";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import {
	REPO_ROOT,
	createBoundedContext,
	teardownRoamTest,
	stagePluginCopy,
	test,
	assertRoamValue,
} from "./roam-compat-helpers.ts";

await test("Roam reports the occupancy of audio, video, and documents in a fresh context", async (roam) => {
	const worker = await import("@earendil-works/pi-roam/v1/worker");
	const { createRoamPosthorse } = await import("../../roam/worker.ts");
	const { Harness, MemoryStorage, ResetEntry, createRegistry, defineExtension, wrapTool } =
		roam.durable;
	const ctx = BACKGROUND_CONTEXT;
	const pdfWithoutPageCount = Buffer.alloc(10 * 1024 * 1024);
	pdfWithoutPageCount.write("%PDF-1.7\n");
	pdfWithoutPageCount.write("\n%%EOF\n", pdfWithoutPageCount.length - 7);
	const faux = fauxProvider({
		models: [{ id: "gemini-3-pro-preview", contextWindow: 100_000 }],
	});
	const model = faux.getModel();
	const models = createModels();
	models.setProvider(faux.provider);
	const extension = createRoamPosthorse(worker).createExtension();
	const budget = extension.tools?.find((tool) => tool.name === "get_context_remaining");
	assert.ok(budget);
	const registry = createRegistry();
	registry.install(extension);
	registry.install(
		defineExtension({
			name: "restored-context",
			wraps: [
				wrapTool(budget, (tool) => ({
					...tool,
					async execute(args, api, context) {
						// A restored head can contain media written by Fitch Pi, beyond the
						// official 1.12 SDK's compile-time Message types. No usage has measured it.
						await api.commit(async (tx) => {
							await Reflect.apply(tx.appendEntry.bind(tx), undefined, [
								api.conversationId,
								{
									kind: ResetEntry.kind,
									head: "self",
									model: [
										{
											role: "user",
											timestamp: 1,
											content: [
												{
													type: "audio",
													mimeType: "audio/wav",
													data: Buffer.from(
														"RIFF\x04\0\0\0WAVE",
													).toString("base64"),
													durationSec: 60,
												},
												{
													type: "video",
													mimeType: "video/mp4",
													data: Buffer.from(
														"\0\0\0\x10ftypisom\0\0\0\0",
													).toString("base64"),
													durationSec: 90,
													options: { startSec: 15, endSec: 75 },
												},
												{
													type: "document",
													mimeType: "application/pdf",
													data: Buffer.from("%PDF-1.7\n%%EOF\n").toString(
														"base64",
													),
													pageCount: 30,
													options: { startPage: 4, endPage: 23 },
												},
												{
													type: "document",
													mimeType: "application/pdf",
													filename: "legacy.pdf",
													data: pdfWithoutPageCount.toString("base64"),
													size: pdfWithoutPageCount.length,
												},
												{
													type: "document",
													mimeType: "application/pdf",
													data: Buffer.from(
														"%PDF-1.7\n%%EOF\n".padEnd(7_000),
													).toString("base64"),
													size: 7_000,
													pageCount: 2,
													options: { startPage: 3 },
												},
												{
													type: "audio",
													mimeType: "audio/mpeg",
													data: Buffer.from("ID3").toString("base64"),
												},
											],
										},
									],
								},
							]);
						}, context);
						return tool.execute(args, api, context);
					},
				})),
			],
		}),
	);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	try {
		const root = await harness.root(ctx);
		await root.configure({ model: { provider: model.provider, modelId: model.id } }, ctx);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall(budget.name, {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("checked"),
		]);
		const turn = await root.submit({ type: "input", content: "budget" }, ctx);
		await turn.wait(ctx);
		const { items } = await root.entries({}, 20, undefined, ctx);
		const result = items
			.flatMap((entry) => entry.model ?? [])
			.find((message) => message.role === "toolResult" && message.toolName === budget.name);
		assert.ok(
			result?.role === "toolResult" && !result.isError,
			JSON.stringify(result ?? items.map(({ kind }) => kind)),
		);
		const output = result.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("");
		const expected = Reflect.has(worker, "estimateContentTokens") ? "34,600" : "34,635";
		assert.ok(output.split("\n").includes(`Active context usage: ${expected} tokens`), output);
	} finally {
		await harness.close(ctx);
	}
});

await test("Roam reports provider summary only when its worker supports the requested scope", async (roam) => {
	const worker = await import("@earendil-works/pi-roam/v1/worker");
	const { createRoamPosthorse } = await import("../../roam/worker.ts");
	const { Harness, MemoryStorage, createRegistry, defineExtension, wrapTool } = roam.durable;
	const ctx = BACKGROUND_CONTEXT;
	const faux = fauxProvider({ models: [{ id: "test", contextWindow: 16_000 }] });
	const model = faux.getModel();
	const models = createModels();
	models.setProvider(faux.provider);
	const capable = {
		...worker,
		getProviderSummaryScope: (candidate: typeof model) =>
			candidate.id === model.id ? ("window" as const) : undefined,
	};
	for (const host of [worker, capable]) {
		const extension = createRoamPosthorse(host).createExtension();
		const budget = extension.tools?.find((tool) => tool.name === "get_context_remaining");
		assert.ok(budget);
		const registry = createRegistry();
		registry.install(extension);
		// Supply the same run-pinned policy on both hosts, including stock Durable without policy.
		const policy = {
			...worker.DEFAULT_COMPACTION_POLICY,
			enabled: true,
			reserveTokens: 2_000,
			providerSummary: "window" as const,
		};
		registry.install(
			defineExtension({
				name: "run-policy",
				wraps: [
					wrapTool(budget, (tool) => ({
						...tool,
						execute(args, api, context) {
							const pinned = { ...api, policy };
							return tool.execute(args, pinned, context);
						},
					})),
				],
			}),
		);
		const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
		try {
			const root = await harness.root(ctx);
			await root.configure({ model: { provider: model.provider, modelId: model.id } }, ctx);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall(budget.name, {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("checked"),
			]);
			const turn = await root.submit({ type: "input", content: "budget" }, ctx);
			await turn.wait(ctx);
			const { messages } = await root.context(ctx);
			const result = messages.find((message) => message.role === "toolResult");
			assert.ok(result && !result.isError);
			const output = result.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			assert.match(output, /Rollover line: 14,001 tokens/u);
			if (host === capable) {
				assert.match(output, /Provider summary: window/u);
			} else {
				assert.doesNotMatch(output, /Provider summary:/u);
			}
		} finally {
			await harness.close(ctx);
		}
	}
});

await test("opening Notes during worker shutdown does not subscribe to a closing Durable session", async (roam, t) => {
	const { testServer, testHarness, TEST_MODEL_PROVIDER, builtInPlugin } = roam.testing;
	const { PosthorseNotes } = await import("../../roam/contract.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-closing-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const subscription = t.mock.method(open.durable, "observeCommits");
		const closing = t.mock.getter(open, "closing", () => true);
		const list = await harness.host.get(
			PosthorseNotes,
			{
				session: harness.session,
				conversation: roam.harness.conversationKey(root.id),
				path: "",
			},
			ctx,
		);
		try {
			assert.deepEqual(list.note?.value, { closing: true });
			assert.equal(subscription.mock.callCount(), 0);
			assert.deepEqual(harness.errors, []);
		} finally {
			list.release();
			closing.mock.restore();
			subscription.mock.restore();
		}
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("roam plugin loads cleanly, serves docs, isolates forks, preserves notes across restart, and runs zero-LLM rollover", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry } = roam.durable;
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-main-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		const serverPlugins = [pluginCopy, TEST_MODEL_PROVIDER];
		const harnessPlugins = [
			pluginCopy,
			builtInPlugin("context"),
			builtInPlugin("providers"),
			builtInPlugin("docs"),
			builtInPlugin("mentions"),
		];
		server = await testServer({ plugins: serverPlugins }, ctx);
		harness = await testHarness(server, { plugins: harnessPlugins }, ctx);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const agent = await root.agent(ctx);
		const { PosthorseNotes } = await import("../../roam/contract.ts");
		const origin = {
			session: harness.session,
			conversation: roam.harness.conversationKey(root.id),
		};
		const list = await harness.host.get(PosthorseNotes, { ...origin, path: "" }, ctx);
		const active = await harness.host.get(PosthorseNotes, { ...origin, path: "roam.md" }, ctx);
		assert.ok(list.note && active.note);
		assert.deepEqual([list.note.value, active.note.value], [null, null]);
		const toolNames = agent.tools.map((tool) => tool.name);
		const callableNames = agent.callable.map((tool) => tool.name);

		assert.equal(toolNames.includes("notes"), true, `tools: ${toolNames.join(", ")}`);
		assert.equal(toolNames.includes("get_context_remaining"), true);
		assert.equal(toolNames.includes("handoff"), true, `tools: ${toolNames.join(", ")}`);
		assert.equal(
			callableNames.includes("pi__context__tools__search"),
			true,
			`callable: ${callableNames.join(", ")}`,
		);
		assert.equal(
			callableNames.includes("pi__context__tools__read"),
			true,
			`callable: ${callableNames.join(", ")}`,
		);
		assert.equal(toolNames.includes("new_context"), false, "handoff is owned by pi.context");
		assert.equal(toolNames.includes("history"), false, "history is owned by pi.context");
		// Verify zero Posthorse tools were withheld (public Agent API + Roam install error arrays).
		const posthorseExt = agent.extensions.find((ext) => ext.name === "posthorse");
		assert.ok(posthorseExt !== undefined, "expected posthorse extension on resolved agent");
		const exposedTools = new Set([...toolNames, ...callableNames]);
		for (const tool of posthorseExt.tools ?? []) {
			assert.equal(
				exposedTools.has(tool.name),
				true,
				`expected posthorse tool "${tool.name}" in agent.tools or agent.callable`,
			);
		}
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);

		// Docs read, notes write/read, get_context_remaining, and zero-withheld-tools check.
		harness.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "roam.md", content: "roam-state-v1" },
						{ id: "rw1" },
					),
					fauxToolCall("get_context_remaining", {}, { id: "rc1" }),
					fauxToolCall(
						"codemode",
						{
							code: 'return await tools.pi__docs__tools__read({ doc: "posthorse" });',
						},
						{ id: "rd1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "read", path: "roam.md", limit: 4 },
						{ id: "page1" },
					),
					fauxToolCall(
						"notes",
						{ op: "read", path: "roam.md", offset: 4 },
						{ id: "page2" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("roam ready"),
		]);
		const settled = await harness.ask("Check posthorse in Roam", ctx);
		assert.equal(settled.status, "done");
		const results = harness.results();
		const notesWrite = results.find((item) => item.tool === "notes");
		assert.ok(notesWrite !== undefined);
		assert.equal(notesWrite.isError, false);
		const pages = results.filter(
			(item) => item.tool === "notes" && item.text.startsWith("File:"),
		);
		assert.deepEqual(pages.map((page) => page.text).toSorted(), [
			"File: roam.md (v1, 13 bytes)\n-state-v1\n[Showing chars 5-13 of 13]",
			"File: roam.md (v1, 13 bytes)\nroam\n[Showing chars 1-4 of 13; continue with offset 4]",
		]);
		await roam.api.until(
			list.note,
			(value) =>
				value !== null &&
				"entries" in value &&
				value.entries.some((entry) => entry.path === "roam.md"),
			ctx,
		);
		const original = await roam.api.until(
			active.note,
			(value) => value !== null && "content" in value && value.content === "roam-state-v1",
			ctx,
		);
		const remaining = results.find((item) => item.tool === "get_context_remaining");
		assert.ok(remaining !== undefined);
		assert.equal(remaining.isError, false);
		assert.ok(remaining.text.includes("Context capacity:"));
		assert.match(remaining.text, /Active context usage: [\d,]+ tokens/u);
		const docsResult = results.find((item) => item.tool === "codemode");
		assert.ok(docsResult !== undefined);
		assert.equal(docsResult.isError, false, docsResult.text);
		assert.ok(docsResult.text.includes("Posthorse"), docsResult.text);

		const sections = harness.sections();
		const posthorseSection = sections.get("posthorse");
		assert.ok(posthorseSection !== undefined, "expected posthorse system prompt section");
		assert.ok(posthorseSection.includes("handoff"), posthorseSection);
		assert.ok(posthorseSection.includes("pi__context__tools__search"), posthorseSection);
		assert.ok(posthorseSection.includes("pi__context__tools__read"), posthorseSection);
		assert.equal(posthorseSection.includes("new_context"), false, posthorseSection);
		assert.equal(posthorseSection.includes("use history"), false, posthorseSection);

		// Fork isolation: fork updates roam.md without changing root.
		const rootEntries = (await root.entries({}, 20, undefined, ctx)).items;
		const pageDetails = rootEntries
			.flatMap((entry) => entry.model ?? [])
			.flatMap((message) => {
				if (message.role !== "toolResult" || message.toolName !== "notes") {
					return [];
				}
				const { details } = message;
				return typeof details === "object" && details !== null && "page" in details
					? [details["page"]]
					: [];
			});
		assert.deepEqual(
			new Set(pageDetails),
			new Set([
				{ offset: 0, end: 4, total: 13 },
				{ offset: 4, end: 13, total: 13 },
			]),
		);
		const forkAt = rootEntries[0]?.id;
		assert.ok(forkAt !== undefined);
		const fork = await root.fork(forkAt, { ownership: { kind: "ownerless" } }, ctx);
		const child = await harness.host.get(
			PosthorseNotes,
			{ ...origin, conversation: roam.harness.conversationKey(fork.id), path: "roam.md" },
			ctx,
		);
		assert.ok(child.note);
		harness.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "roam.md", content: "fork-only" },
						{ id: "fw1" },
					),
					fauxToolCall(
						"codemode",
						{
							code: 'return await tools.notes({ op: "write", content: "plan".repeat(1000), path: "task.md" });',
						},
						{ id: "fc1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("fork done"),
		]);
		const forkSub = await fork.submit({ type: "input", content: "update fork note" }, ctx);
		await forkSub.wait(ctx);
		const forkResults = (await fork.entries({}, 20, undefined, ctx)).items.flatMap(
			(entry) => entry.model ?? [],
		);
		const conversation = roam.harness.conversationKey(fork.id);
		assert.partialDeepStrictEqual(
			forkResults.find((item) => item.role === "toolResult" && item.toolCallId === "fw1"),
			{ details: { conversation } },
		);
		assert.partialDeepStrictEqual(
			forkResults.find((item) => item.role === "toolResult" && item.toolCallId === "fc1"),
			{ details: { calls: [{ subject: { op: "write", path: "task.md", conversation } }] } },
		);
		await roam.api.until(
			child.note,
			(value) => value !== null && "content" in value && value.content === "fork-only",
			ctx,
		);
		assert.deepEqual(active.note.value, original);
		child.release();
		active.release();
		list.release();

		// Restart worker and verify root and fork notes persisted isolated from each other.
		await harness.restart(ctx);
		harness.respond([
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "roam.md" }, { id: "rr1" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("verified root after restart"),
		]);
		await harness.ask("verify note after restart", ctx);
		const readAfterRestart = harness.results().findLast((item) => item.tool === "notes");
		assert.ok(readAfterRestart !== undefined);
		assert.equal(readAfterRestart.isError, false);
		assert.ok(
			readAfterRestart.text.includes("roam-state-v1"),
			`Expected root note content after restart, got: ${readAfterRestart.text}`,
		);
		assert.equal(readAfterRestart.text.includes("fork-only"), false);

		const reopened = await harness.harness(ctx);
		const reopenedFork = await reopened.durable.conversation(fork.id, ctx);
		assert.ok(reopenedFork !== undefined);
		harness.respond([
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "roam.md" }, { id: "fr1" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("verified fork after restart"),
		]);
		const forkReadSub = await reopenedFork.submit(
			{ type: "input", content: "verify fork note after restart" },
			ctx,
		);
		await forkReadSub.wait(ctx);
		const forkEntries = (
			await reopenedFork.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const forkReadText = forkEntries
			.flatMap((entry) => entry.model ?? [])
			.flatMap((message) =>
				message.role === "toolResult" &&
				message.toolName === "notes" &&
				message.toolCallId === "fr1"
					? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
					: [],
			)
			.join("\n");
		assert.ok(
			forkReadText.includes("fork-only"),
			`Expected fork note content, got: ${forkReadText}`,
		);
		assert.equal(forkReadText.includes("roam-state-v1"), false);

		// Verify overflow, threshold, and manual compactions cleanly.
		const reopenedRoot = await reopened.durable.root(ctx);
		// Run overflow first while reserveTokens leaves headroom so threshold does not preempt it.
		await reopenedRoot.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 200,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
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
		const entriesAfterOverflow = (
			await reopenedRoot.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const overflowCompaction = entriesAfterOverflow.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "overflow",
		);
		assert.ok(overflowCompaction !== undefined, "expected Roam overflow compaction entry");
		assert.ok(JSON.stringify(overflowCompaction.model).includes(AUTO_HANDOFF_PREFIX));

		// FAUX_MODELS contextWindow is 128,000, so reserve 118,000 => usable 10,000 (supported minimum).
		await reopenedRoot.configure(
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
		let thresholdModelCalls = 0;
		harness.respond([
			() => {
				thresholdModelCalls++;
				return fauxAssistantMessage("ack big input");
			},
			() => {
				thresholdModelCalls++;
				return fauxAssistantMessage("ack after threshold rollover");
			},
		]);
		await harness.ask(`Trigger threshold ${"token ".repeat(8_000)}`, ctx);
		await harness.ask("continue after threshold", ctx);
		assert.equal(thresholdModelCalls, 2);
		const entriesAfterThreshold = (
			await reopenedRoot.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const thresholdCompaction = entriesAfterThreshold.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(thresholdCompaction !== undefined, "expected Roam threshold compaction entry");
		assert.ok(JSON.stringify(thresholdCompaction.model).includes(AUTO_HANDOFF_PREFIX));

		let manualModelCalls = 0;
		harness.respond([
			() => {
				manualModelCalls++;
				return fauxAssistantMessage("roam native manual summary");
			},
		]);
		const compactTaskId = await reopenedRoot.compact("native summary please", ctx);
		await reopened.durable.waitForTask(compactTaskId, ctx);
		assert.equal(manualModelCalls, 1);
		const afterEntries = (
			await reopenedRoot.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const manual = afterEntries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
		);
		assert.ok(manual !== undefined, "expected Roam manual compaction entry");
		const manualText = JSON.stringify(manual.model);
		assert.ok(manualText.includes("roam native manual summary"));
		assert.equal(manualText.includes(AUTO_HANDOFF_PREFIX), false);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("roam plugin hot reloads cleanly from a temp copy and coexists with a stacked sibling Durable extension", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry, defineExtension, defineTool } = roam.durable;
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
		await cp(join(REPO_ROOT, "roam"), siblingDir, { recursive: true });
		await rm(join(siblingDir, "server.ts"));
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
			join(siblingDir, "plugin.ts"),
			'import { plugin } from "@earendil-works/pi-roam/v1";\nexport const sibling = plugin("test.sibling");\n',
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
		assert.equal(typeof defineExtension, "function");
		assert.equal(typeof defineTool, "function");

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
		const afterAgent = await root.agent(ctx);
		assert.ok(afterAgent.extensions.some((ext) => ext.name === "test-sibling"));
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("roam recovery extracts owner text from real inputDraft before clipping and filters out digests, mention expansions, subagent reports, plugin notices, and pi.user continuations", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry } = roam.durable;
	const { ExpandedMention, InputAuthor, inputDraft } = roam.harness;
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-authorship-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		server = await testServer({ plugins: [pluginCopy, TEST_MODEL_PROVIDER] }, ctx);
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

		const personAuthor: unknown = {
			kind: "person",
			person: "person-1",
			name: "Mitch",
		};
		assertRoamValue(roam, InputAuthor, personAuthor);
		const subagentAuthor: unknown = {
			kind: "subagent",
			conversation: "2",
			name: "scout",
			outcome: "answered",
		};
		assertRoamValue(roam, InputAuthor, subagentAuthor);
		const pluginAuthor: unknown = {
			kind: "plugin",
			plugin: "acme.alerts",
			name: "Pager",
		};
		assertRoamValue(roam, InputAuthor, pluginAuthor);

		const longDigest = `CHAT_DIGEST_NOISE ${"digest-chatter ".repeat(120)}`;
		const longMention = `MENTION_EXPANSION_NOISE ${"expanded-file-body ".repeat(120)}`;
		const ownerCorrection = "OWNER_CORRECTION: switch transport to unix socket";
		const expandedMention: unknown = {
			mention: {
				type: "pi.files.file",
				subject: { path: "server.ts" },
				label: "server.ts",
				at: 0,
				end: 9,
				outcome: "expanded",
			},
			content: [{ type: "text", text: longMention }],
		};
		assertRoamValue(roam, ExpandedMention, expandedMention);
		const personDraft = inputDraft(
			personAuthor,
			ownerCorrection,
			[expandedMention],
			undefined,
			{ text: longDigest, messages: 12 },
		);
		const subagentDraft = inputDraft(subagentAuthor, "SUBAGENT_REPORT_MUST_NOT_BE_OWNER", []);
		const pluginDraft = inputDraft(pluginAuthor, "PLUGIN_NOTICE_MUST_NOT_BE_OWNER", []);
		const drawnPluginDraft = inputDraft(
			pluginAuthor,
			"DRAWN_PLUGIN_WEBHOOK_MUST_NOT_BE_OWNER",
			[],
			{ kind: "acme.webhook", data: { event: "deploy" } },
		);

		let modelCalls = 0;
		harness.respond([
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack owner correction");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack subagent");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack plugin");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack drawn plugin");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack continuation");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack post-rollover");
			},
		]);

		const s1 = await root.submit(personDraft, ctx);
		await s1.wait(ctx);
		const s2 = await root.submit(subagentDraft, ctx);
		await s2.wait(ctx);
		const s3 = await root.submit(pluginDraft, ctx);
		await s3.wait(ctx);
		const s4 = await root.submit(drawnPluginDraft, ctx);
		await s4.wait(ctx);
		const s5 = await root.submit(
			{ type: "input", content: "DURABLE_PI_USER_CONTINUATION_MUST_NOT_BE_OWNER" },
			ctx,
		);
		await s5.wait(ctx);
		const s6 = await root.submit(
			inputDraft(personAuthor, `FINAL_TRIGGER ${"padding ".repeat(6_000)}`, []),
			ctx,
		);
		await s6.wait(ctx);

		assert.equal(modelCalls, 6);
		const entries = (await root.entries({ order: "ascending" }, 200, undefined, ctx)).items;
		const compaction = entries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(compaction !== undefined, "expected automatic Roam threshold compaction");
		const recoveryText = JSON.stringify(compaction.model);
		assert.ok(recoveryText.includes(AUTO_HANDOFF_PREFIX), recoveryText);
		assert.ok(
			recoveryText.includes(ownerCorrection),
			`expected owner correction to survive unclipped, got:\n${recoveryText}`,
		);
		assert.equal(recoveryText.includes("CHAT_DIGEST_NOISE"), false, recoveryText);
		assert.equal(recoveryText.includes("MENTION_EXPANSION_NOISE"), false, recoveryText);
		assert.equal(recoveryText.includes("<sender "), false, recoveryText);
		assert.equal(
			recoveryText.includes("SUBAGENT_REPORT_MUST_NOT_BE_OWNER"),
			false,
			recoveryText,
		);
		assert.equal(recoveryText.includes("PLUGIN_NOTICE_MUST_NOT_BE_OWNER"), false, recoveryText);
		assert.equal(
			recoveryText.includes("DRAWN_PLUGIN_WEBHOOK_MUST_NOT_BE_OWNER"),
			false,
			recoveryText,
		);
		assert.equal(
			recoveryText.includes("DURABLE_PI_USER_CONTINUATION_MUST_NOT_BE_OWNER"),
			false,
			recoveryText,
		);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("post-cut ContextEdit replacement of a Roam plugin input never appears as owner input", async (roam) => {
	const { Harness, MemoryStorage, createRegistry, CompactionEntry } = roam.durable;
	const { InputAuthor, inputDraft } = roam.harness;
	const {
		createPosthorseDurableExtension,
		createDefaultPeerCapabilities,
		buildDurableRecoveryRecord,
	} = roam.posthorse;
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 16_000, maxTokens: 512 }],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const compactionSettings = {
		enabled: true,
		reserveTokens: 200,
		keepRecentTokens: 60,
		backgroundTokens: 0,
	};
	registry.install(
		createPosthorseDurableExtension({
			compaction: compactionSettings,
			roamInputHelpers: roam.harness,
			peer: {
				...createDefaultPeerCapabilities("roam"),
				compaction: { mode: "all" },
			},
		}),
	);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: {
				compaction: compactionSettings,
			},
		},
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		const personAuthor: unknown = {
			kind: "person",
			person: "person-1",
			name: "Mitch",
		};
		assertRoamValue(roam, InputAuthor, personAuthor);
		const pluginAuthor: unknown = {
			kind: "plugin",
			plugin: "acme.alerts",
			name: "Pager",
		};
		assertRoamValue(roam, InputAuthor, pluginAuthor);

		faux.setResponses([
			fauxAssistantMessage("ack owner"),
			fauxAssistantMessage("ack plugin 1"),
			fauxAssistantMessage("ack plugin 2"),
			fauxAssistantMessage("ack tail"),
		]);
		const s1 = await root.submit(
			inputDraft(personAuthor, "OWNER_GOAL_MUST_SURVIVE", []),
			BACKGROUND_CONTEXT,
		);
		await s1.wait(BACKGROUND_CONTEXT);
		const s2 = await root.submit(
			inputDraft(pluginAuthor, "PLUGIN_ORIGINAL_TAGGED", []),
			BACKGROUND_CONTEXT,
		);
		await s2.wait(BACKGROUND_CONTEXT);
		const s3 = await root.submit(
			inputDraft(pluginAuthor, "PLUGIN_ORIGINAL_PLAIN", []),
			BACKGROUND_CONTEXT,
		);
		await s3.wait(BACKGROUND_CONTEXT);
		const s4 = await root.submit(
			inputDraft(personAuthor, `KEEP_TAIL ${"tail ".repeat(140)}`, []),
			BACKGROUND_CONTEXT,
		);
		await s4.wait(BACKGROUND_CONTEXT);

		const beforeEntries = (
			await root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
		).items;
		const pluginTaggedEntry = beforeEntries.find((entry) =>
			JSON.stringify(entry.model ?? []).includes("PLUGIN_ORIGINAL_TAGGED"),
		);
		const pluginPlainEntry = beforeEntries.find((entry) =>
			JSON.stringify(entry.model ?? []).includes("PLUGIN_ORIGINAL_PLAIN"),
		);
		assert.ok(pluginTaggedEntry !== undefined, "expected first plugin entry");
		assert.ok(pluginPlainEntry !== undefined, "expected second plugin entry");

		// Post-cut ContextEdit replacements placed AFTER the kept tail entry.
		const editSub = await root.submit(
			{
				type: "write",
				entry: {
					kind: "pi.user",
					edits: [
						{
							target: pluginTaggedEntry.id,
							action: "replace",
							messages: [
								{
									role: "user",
									content: [
										{
											type: "text",
											text: '<sender kind="plugin" plugin="acme.alerts" name="Pager"/> PLUGIN_REPLACEMENT_WITH_TAG',
										},
									],
									timestamp: 9001,
								},
							],
						},
						{
							target: pluginPlainEntry.id,
							action: "replace",
							messages: [
								{
									role: "user",
									content: [
										{ type: "text", text: "PLUGIN_REPLACEMENT_PLAIN_TEXT" },
									],
									timestamp: 9002,
								},
							],
						},
					],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await editSub.wait(BACKGROUND_CONTEXT);

		const compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
		await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
		const afterEntries = (
			await root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
		).items;
		const compaction = afterEntries.find((entry) => CompactionEntry.is(entry));
		assert.ok(compaction !== undefined, "expected compaction entry");
		const recoveryText = JSON.stringify(compaction.model ?? []);
		assert.ok(recoveryText.includes(AUTO_HANDOFF_PREFIX), recoveryText);
		assert.ok(recoveryText.includes("OWNER_GOAL_MUST_SURVIVE"), recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_REPLACEMENT_WITH_TAG"), false, recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_REPLACEMENT_PLAIN_TEXT"), false, recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_ORIGINAL_TAGGED"), false, recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_ORIGINAL_PLAIN"), false, recoveryText);

		// Text alone is not sender provenance. Only the actual person's entry is trusted.
		const directSummary = buildDurableRecoveryRecord({
			entries: beforeEntries,
			messages: [
				...beforeEntries.flatMap((entry) => entry.model ?? []),
				{
					role: "user",
					content: '<sender kind="person"/> SPOOFED_OWNER',
					timestamp: 500,
				},
			],
			roamInputHelpers: roam.harness,
			notesIndex: undefined,
			historyPointer: "use pi__context__tools__search",
			hostKind: "roam",
		});
		assert.equal(directSummary.includes("SPOOFED_OWNER"), false, directSummary);
		assert.equal(directSummary.includes("PLUGIN_ORIGINAL_TAGGED"), false, directSummary);
		assert.ok(directSummary.includes("OWNER_GOAL_MUST_SURVIVE"), directSummary);
		assert.equal(directSummary.includes("<sender "), false, directSummary);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("Roam's fallback budget estimates assistant media, including empty video previews", async () => {
	const { estimateMessageTokens } = await import("../../roam/worker.ts");
	const imageEstimate = Math.ceil(ESTIMATED_IMAGE_CHARS / 3.5);
	const parts = [
		[{ type: "image", data: "", mimeType: "image/png" }, imageEstimate],
		[{ type: "audio", durationSec: 2 }, 64],
		[{ type: "document", pageCount: 2 }, 1120],
		[{ type: "video", durationSec: 90, options: { startSec: 0, endSec: 0 } }, imageEstimate],
		[{ type: "video", durationSec: 90, options: { layers: [] } }, imageEstimate],
		[{ type: "video", durationSec: 2, options: { resolution: "low" } }, 196],
	] as const;
	for (const [part, expected] of parts) {
		// The official SDK does not declare these blocks in AssistantMessage; restored
		// context can nevertheless contain newer media kinds.
		assert.equal(
			Reflect.apply(estimateMessageTokens, undefined, [
				{ ...fauxAssistantMessage(""), content: [part] },
			]),
			expected,
			JSON.stringify(part),
		);
		if (part.type === "video") {
			assert.equal(
				Reflect.apply(estimateMessageTokens, undefined, [
					{ role: "user", timestamp: 1, content: [part] },
				]),
				expected,
				JSON.stringify(part),
			);
		}
	}
});

await test("Roam's fallback budget tolerates absent or unserializable tool metadata", async () => {
	const { estimateMessageTokens } = await import("../../roam/worker.ts");
	const circular: Record<string, unknown> = {};
	circular["self"] = circular;
	const tool = fauxToolCall("notes", {});
	for (const args of [undefined, circular, { tally: 1n }]) {
		assert.equal(
			Reflect.apply(estimateMessageTokens, undefined, [
				{ ...fauxAssistantMessage(""), content: [{ ...tool, arguments: args }] },
			]),
			2,
		);
	}
	const tools = [circular];
	assert.equal(
		Reflect.apply(estimateMessageTokens, undefined, [
			{ role: "system", content: "settings", timestamp: 1, toolsAdded: tools },
		]),
		3,
	);
});
