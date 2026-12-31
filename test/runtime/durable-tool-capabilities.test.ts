import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { CompactionSettings, ToolRegistration } from "@earendil-works/pi-durable";
import type { PosthorsePeerCapabilitiesV1 } from "../../src/durable/index.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable tool capabilities", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { CompactionEntry, MemoryStorage, defineExtension, defineTool, ResetEntry } =
		await import("@earendil-works/pi-durable");
	const { AUTO_HANDOFF_PREFIX } = await import("../../src/core-contracts.ts");
	const { createDefaultPeerCapabilities } = await import("../../src/durable/index.ts");
	const { makeModels, makeHarness, allEntries, makeExtension, toolResultText, toolResultError } =
		await import("./durable-test-helpers.ts");

	await test("peer capability negotiation suppresses delegated tools regardless of load order", async () => {
		const peer: PosthorsePeerCapabilitiesV1 = {
			...createDefaultPeerCapabilities("durable"),
			history: {
				owner: "host",
				toolNames: ["peer_history_search", "peer_history_read"],
			},
			handoff: {
				owner: "host",
				toolName: "peer_handoff",
				mode: "direct",
			},
		};
		const stubPeerTool = (name: string): ToolRegistration =>
			defineTool({
				name,
				description: `Peer tool ${name}`,
				parameters: { type: "object", properties: {} },
				async execute() {
					return { output: [{ type: "text", text: "ok" }] };
				},
			});
		const peerExtension = defineExtension({
			name: "peer-host",
			tools: [
				stubPeerTool("peer_history_search"),
				stubPeerTool("peer_history_read"),
				stubPeerTool("peer_handoff"),
			],
		});
		const { models } = makeModels(8_000);
		for (const order of [
			[makeExtension({ peer }), peerExtension],
			[peerExtension, makeExtension({ peer })],
		] as const) {
			const harness = await makeHarness(new MemoryStorage(), order, models);
			try {
				const root = await harness.root(BACKGROUND_CONTEXT);
				const agent = await root.agent(BACKGROUND_CONTEXT);
				const toolNames = new Set(agent.tools.map((tool) => tool.name));
				assert.equal(toolNames.has("history"), false);
				assert.equal(toolNames.has("new_context"), false);
				assert.equal(toolNames.has("notes"), true);
				assert.equal(toolNames.has("get_context_remaining"), true);
				assert.equal(toolNames.has("peer_handoff"), true);
			} finally {
				await harness.close(BACKGROUND_CONTEXT);
			}
		}
	});

	await test("modelTools: [] without a script executor suppresses notes, history, new_context, and get_context_remaining from both guidance and recovery", async () => {
		const { faux, models } = makeModels(16_000);
		const peer = {
			...createDefaultPeerCapabilities("durable"),
			compaction: { mode: "all" as const },
		};
		const compaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 200,
			keepRecentTokens: 60,
			backgroundTokens: 0,
		};
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ peer, compaction, models })],
			models,
			compaction,
		);
		const renderedSections: string[] = [];
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{
					model: { provider: "faux", modelId: "faux-1" },
					modelTools: [],
				},
				BACKGROUND_CONTEXT,
			);
			const agent = await root.agent(BACKGROUND_CONTEXT);
			assert.equal(agent.tools.length, 0);
			assert.ok(
				agent.callable.some((tool) => tool.name === "notes"),
				"expected notes to remain in agent.callable when modelTools is empty",
			);

			faux.setResponses([
				(context: TranscriptContext) => {
					for (const message of context.messages) {
						if (
							message.role === "system" &&
							"sections" in message &&
							typeof message.sections["posthorse"] === "string"
						) {
							renderedSections.push(message.sections["posthorse"]);
						}
					}
					return fauxAssistantMessage("ack 1");
				},
				fauxAssistantMessage("ack 2"),
			]);
			const s1 = await root.submit(
				{ type: "input", content: "First owner input with no tools" },
				BACKGROUND_CONTEXT,
			);
			await s1.wait(BACKGROUND_CONTEXT);
			const s2 = await root.submit(
				{ type: "input", content: `Second input ${"tail ".repeat(140)}` },
				BACKGROUND_CONTEXT,
			);
			await s2.wait(BACKGROUND_CONTEXT);

			const guidance = renderedSections.at(-1) ?? "";
			assert.ok(guidance.includes("Automatic context rollover preserves"), guidance);
			assert.equal(guidance.includes("Task notes:"), false, guidance);
			assert.equal(guidance.includes("History:"), false, guidance);
			assert.equal(guidance.includes("new_context"), false, guidance);
			assert.equal(guidance.includes("get_context_remaining"), false, guidance);
			assert.ok(
				guidance.includes(
					"After rollover, verify live state before stateful or external work.",
				),
				guidance,
			);
			assert.equal(guidance.includes("restore relevant notes"), false, guidance);

			const compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
			await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
			const entries = await allEntries(root);
			const placedCompaction = entries.find((entry) => CompactionEntry.is(entry));
			assert.ok(placedCompaction !== undefined, "expected compaction entry");
			const recoveryText = JSON.stringify(placedCompaction.model ?? []);
			assert.ok(recoveryText.includes(AUTO_HANDOFF_PREFIX), recoveryText);
			assert.ok(
				recoveryText.includes("- Task notes: unavailable in this composition"),
				recoveryText,
			);
			assert.ok(
				recoveryText.includes(
					"- Earlier conversation: no history tool is available in this conversation",
				),
				recoveryText,
			);
			assert.equal(recoveryText.includes("use notes"), false, recoveryText);
			assert.equal(recoveryText.includes("use history"), false, recoveryText);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("new_context still accepts a handoff when the usable budget equals the page margin", async () => {
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{
					model: { provider: "faux", modelId: "faux-1" },
					compaction: { reserveTokens: 15_000, backgroundTokens: 0 },
				},
				BACKGROUND_CONTEXT,
			);
			const handoff = "Continue with the next step";
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("new_context", { handoff })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("continued"),
			]);
			const turn = await root.submit({ type: "input", content: "reset" }, BACKGROUND_CONTEXT);
			await turn.wait(BACKGROUND_CONTEXT);
			const entries = await allEntries(root);
			assert.equal(
				entries.find((entry) => ResetEntry.is(entry))?.model?.[0]?.content,
				handoff,
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("new_context handoff limits follow the native usable-budget fallback and rollover line", async () => {
		for (const { reserveTokens, handoffLength, accepted } of [
			{ reserveTokens: 14_999, handoffLength: 8, accepted: true },
			{ reserveTokens: 7_000, handoffLength: 18_000, accepted: true },
			{ reserveTokens: 5_999, handoffLength: 18_004, accepted: true },
			{ reserveTokens: 5_999, handoffLength: 18_005, accepted: false },
		] as const) {
			const { faux, models } = makeModels(16_000);
			const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
			try {
				const root = await harness.root(BACKGROUND_CONTEXT);
				await root.configure(
					{
						model: { provider: "faux", modelId: "faux-1" },
						compaction: { reserveTokens, backgroundTokens: 0 },
					},
					BACKGROUND_CONTEXT,
				);
				const handoff = "x".repeat(handoffLength);
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("new_context", { handoff })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("continued"),
				]);
				const turn = await root.submit(
					{ type: "input", content: "reset" },
					BACKGROUND_CONTEXT,
				);
				await turn.wait(BACKGROUND_CONTEXT);
				const entries = await allEntries(root);
				const reset = entries.find((entry) => ResetEntry.is(entry));
				if (accepted) {
					assert.equal(reset?.model?.[0]?.content, handoff);
				} else {
					assert.equal(reset, undefined);
					assert.equal(toolResultError(entries, "new_context"), true);
				}
			} finally {
				await harness.close(BACKGROUND_CONTEXT);
			}
		}
	});

	await test("new_context rejects nested calls, applies the last handoff despite sibling errors, and preserves history", async () => {
		const { faux, models } = makeModels(16_000);
		const nestedCaller = defineExtension({
			name: "nested-caller",
			tools: [
				defineTool({
					name: "call_nested",
					description: "Calls another tool nested.",
					parameters: {
						type: "object",
						properties: { target: { type: "string" } },
						required: ["target"],
					},
					async execute(rawArgs, api, context) {
						const target =
							typeof rawArgs === "object" &&
							rawArgs !== null &&
							"target" in rawArgs &&
							typeof rawArgs.target === "string"
								? rawArgs.target
								: "";
						const result = await api.executeTool(
							target,
							{ handoff: "forbidden nested reset" },
							context,
						);
						return {
							output: [{ type: "text", text: JSON.stringify(result) }],
							isError: result.isError,
						};
					},
				}),
			],
		});
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension(), nestedCaller],
			models,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("call_nested", { target: "new_context" }, { id: "n1" })],
					{
						stopReason: "toolUse",
					},
				),
				fauxAssistantMessage("nested rejected"),
				fauxAssistantMessage(
					[
						fauxToolCall("new_context", { handoff: "Superseded" }, { id: "r0" }),
						fauxToolCall(
							"notes",
							{ op: "write", path: "../bad.md", content: "state" },
							{ id: "w1" },
						),
						fauxToolCall(
							"new_context",
							{ handoff: "Continue with milestone B" },
							{ id: "r1" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("after reset"),
				fauxAssistantMessage(
					[
						fauxToolCall(
							"history",
							{ op: "search", query: "unique-alpha-token" },
							{ id: "h1" },
						),
						fauxToolCall(
							"history",
							{ op: "search", query: "call_nested" },
							{ id: "h2" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("found history"),
			]);
			const first = await root.submit(
				{
					type: "input",
					content: `Remember ${"İ".repeat(100)}😀${"a".repeat(79)}unique-alpha-token${"b".repeat(79)}😀`,
				},
				BACKGROUND_CONTEXT,
			);
			await first.wait(BACKGROUND_CONTEXT);
			const second = await root.submit(
				{ type: "input", content: "reset now" },
				BACKGROUND_CONTEXT,
			);
			await second.wait(BACKGROUND_CONTEXT);
			const third = await root.submit(
				{ type: "input", content: "search history" },
				BACKGROUND_CONTEXT,
			);
			await third.wait(BACKGROUND_CONTEXT);

			const entries = await allEntries(root);
			assert.equal(toolResultError(entries, "call_nested", "n1"), true);
			assert.equal(toolResultError(entries, "notes", "w1"), true);
			const resets = entries.filter((entry) => ResetEntry.is(entry));
			assert.equal(resets.length, 1);
			assert.equal(resets[0]?.model?.[0]?.content, "Continue with milestone B");
			const snippet = toolResultText(entries, "history", "h1");
			assert.ok(snippet.includes("unique-alpha-token"));
			assert.ok(snippet.isWellFormed(), snippet);
			assert.match(
				toolResultText(entries, "history", "h2"),
				/\[toolResult\]: Tool: call_nested/u,
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});
}
