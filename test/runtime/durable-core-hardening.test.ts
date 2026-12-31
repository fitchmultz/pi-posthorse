import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { Agent, Conversation, EntryId, PromptInput } from "@earendil-works/pi-durable";
import { activeContextUsage } from "../../src/durable/core.ts";
import {
	durableBudget,
	hostCompactionPolicy,
	resolveAgentCompaction,
	resolveContextWindow,
} from "../../src/durable/host.ts";
import { messageText } from "../../src/durable/tool-support.ts";
import {
	createDefaultPeerCapabilities,
	negotiatePosthorseComposition,
} from "../../src/peer-contract.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable budget and guidance", (t) => t.skip(peerSkipReason));
} else {
	const { createModels, fauxAssistantMessage, fauxToolCall } =
		await import("@earendil-works/pi-ai");
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const { DEFAULT_COMPACTION_POLICY, defineTool } = await import("@earendil-works/pi-durable");
	const { createPosthorseDurableExtensionWithPrimitives } =
		await import("../../src/durable/index.ts");
	const { ctx, fixture, policy, primitives, reminder } =
		await import("./durable-core-hardening-fixture.ts");

	function toolResult(
		toolCallId: string,
		text: string,
		timestamp = 500,
	): Extract<Message, { role: "toolResult" }> {
		return {
			role: "toolResult",
			toolCallId,
			toolName: "read",
			content: [{ type: "text", text }],
			isError: true,
			timestamp,
		};
	}

	function windowSummary(boundaryEntry: EntryId) {
		return {
			reason: "threshold",
			providerSummary: [
				{
					type: "providerSummary",
					mode: "window",
					provider: "openai-responses",
					boundaryEntry,
					leadingDeclarations: [],
					payload: {
						provider: "openai",
						api: "openai-responses",
						model: "faux-1",
						scope: "window",
						timestamp: 500,
						block: { type: "compaction", encrypted_content: "opaque" },
					},
				},
			],
		};
	}

	await test("active occupancy pairs tool results and includes a window boundary on the head itself", async (t) => {
		const { root, storage } = await fixture(t);
		const retainedFrom = await root.commit(async (tx) => {
			const omitted = await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage([fauxToolCall("read", {}, { id: "orphan" })], {
						stopReason: "toolUse",
					}),
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [toolResult("orphan", "must not count")],
			});
			await tx.appendEntry(root.id, {
				kind: "test.edit",
				edits: [{ target: omitted.id, action: "omit" }],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage([fauxToolCall("read", {}, { id: "kept" })], {
						stopReason: "toolUse",
					}),
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [toolResult("kept", "first"), toolResult("kept", "duplicate")],
			});
			return omitted.id;
		}, ctx);
		// Storage can restore a window boundary anchored on the compaction record itself.
		const id = await storage.mintId<EntryId>();
		const write = await storage.commit(
			[
				[
					{
						type: "entry",
						value: {
							id,
							conversationId: root.id,
							kind: "pi.compaction",
							head: retainedFrom,
							data: windowSummary(id),
						},
					},
				],
			],
			() => {},
			ctx,
		);
		assert.equal(write.kind, "stored");
		await root.commit(async (tx) => {
			const estimate = (message: Message) =>
				message.role === "system" &&
				Reflect.get(message, "providerSummaryBoundary") === true
					? 100
					: 1;
			assert.equal(
				await activeContextUsage(
					tx,
					root.id,
					{ calculateContextTokens, estimateMessageTokens: estimate },
					null,
				),
				103,
			);
			assert.equal(
				await activeContextUsage(tx, root.id, {
					calculateContextTokens,
					estimateMessageTokens: estimate,
					calculateReplayContextTokens: (messages) =>
						messages.reduce((total, message) => total + estimate(message), 0),
				}),
				103,
			);
		}, ctx);
	});

	await test("an unresolved model never charges foreign provider usage or replay signatures", async (t) => {
		const { root } = await fixture(t);
		await root.commit(async (tx) => {
			const assistant = fauxAssistantMessage(
				[{ type: "thinking", thinking: "plan", thinkingSignature: "foreign" }],
				{ stopReason: "stop" },
			);
			await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					{
						...assistant,
						usage: { ...assistant.usage, input: 40_000, totalTokens: 40_000 },
					},
				],
			});
		}, ctx);
		await root.commit(async (tx) => {
			const estimate = {
				calculateContextTokens,
				estimateMessageTokens: () => 17,
				calculateReplayContextTokens: () => assert.fail("foreign replay must not run"),
			};
			assert.equal(await activeContextUsage(tx, root.id, estimate, null), 17);
		}, ctx);
	});

	await test("the budget tool reports occupancy even when capacity is unresolved", async (t) => {
		const { faux, root } = await fixture(t, primitives, { models: createModels() });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("get_context_remaining", {}, { id: "budget" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		await (
			await root.submit({ type: "input", content: "estimate active context" }, ctx)
		).wait(ctx);
		const { items } = await root.entries({ order: "descending" }, 50, undefined, ctx);
		const response = items
			.flatMap((entry) => entry.model ?? [])
			.find((message) => message.role === "toolResult" && message.toolCallId === "budget");
		assert.ok(response?.role === "toolResult");
		const text = messageText(response.content);
		assert.match(text, /Context capacity: unknown/u);
		assert.match(text, /Active context usage: [1-9][\d,]* tokens/u);
		assert.match(text, /Remaining tokens: unknown/u);
	});

	await test("unknown assistant blocks survive the content-only replay estimate", async (t) => {
		const { root } = await fixture(t);
		const assistant = fauxAssistantMessage("opaque host block");
		const block = assistant.content[0];
		assert.ok(block);
		Reflect.set(block, "type", "future_host_block");
		await root.commit(
			(tx) =>
				tx.appendEntry(root.id, {
					kind: "pi.assistant",
					model: [
						{
							...assistant,
							usage: { ...assistant.usage, input: 100, totalTokens: 100 },
						},
					],
				}),
			ctx,
		);
		await root.commit(async (tx) => {
			const used = await activeContextUsage(tx, root.id, {
				calculateContextTokens,
				estimateMessageTokens,
				calculateReplayContextTokens(messages) {
					const [anchor] = messages;
					assert.ok(anchor?.role === "assistant");
					assert.deepEqual(anchor.content, [block]);
					return 20;
				},
			});
			assert.equal(used, 100);
		}, ctx);
	});

	function tool(name: string) {
		return defineTool({
			name,
			description: name,
			parameters: { type: "object" },
			replay: "safe",
			execute: async () => ({ output: [] }),
		});
	}

	async function prompt(
		conversation: Conversation,
		tools: Partial<Agent> = {},
	): Promise<PromptInput> {
		const agent = {
			...(await conversation.agent(ctx)),
			tools: [],
			callable: [],
			deferred: [],
			extensions: [],
			sections: [],
			policy: { ...DEFAULT_COMPACTION_POLICY, ...policy },
			...tools,
		};
		const input: PromptInput & { readonly policy: typeof agent.policy } = {
			conversationId: conversation.id,
			agent,
			policy: agent.policy,
			shown: {},
			env: undefined,
			read: {
				snapshot: () => {
					throw new Error("AgentDoc unavailable");
				},
				snapshotAsOf: () => {
					throw new Error("unused historical read");
				},
			},
		};
		return input;
	}

	await test("guidance respects delegation, compaction-off mode, and optional snapshot failures", async (t) => {
		const { root } = await fixture(t);
		const off = createPosthorseDurableExtensionWithPrimitives(primitives, {
			peer: createDefaultPeerCapabilities("coding-agent-tool-host"),
			models: () => assert.fail("compaction is off"),
			compaction: () => assert.fail("compaction is off"),
		});
		assert.match(
			(await off.sections?.[0]?.render(
				await prompt(root, { tools: [tool("notes")] }),
				ctx,
			)) ?? "",
			/Task notes/u,
		);
		const defaults = createDefaultPeerCapabilities("roam");
		const peer = {
			...defaults,
			history: { owner: "host", toolNames: ["history"] },
			contextBudget: { contextWindow: 16_000 },
		} as const;
		const ext = createPosthorseDurableExtensionWithPrimitives(primitives, {
			peer,
			compaction: { reserveTokens: 2_000, softReminder: reminder },
		});
		const render = ext.sections?.[0];
		assert.ok(render);
		for (const [input, expected] of [
			[
				await prompt(root, {
					tools: [tool("notes"), tool("history"), tool("tool_search")],
					deferred: [tool("handoff")],
				}),
				"handoff (deferred)",
			],
			[
				await prompt(root, {
					tools: [tool("notes"), tool("history"), tool("codemode")],
					callable: [tool("handoff")],
				}),
				"handoff (callable via tool scripts)",
			],
		] as const) {
			const text: unknown = await render.render(input, ctx);
			assert.ok(typeof text === "string");
			assert.ok(text.includes(`${expected} is only when the person asks`), text);
			assert.match(text, /Task notes/u);
			assert.doesNotMatch(text, /History:|One routine task-note update reminder/u);
		}
	});

	await test("fallback policies and live model capacities take effect", async (t) => {
		const { root } = await fixture(t);
		const legacy = { enabled: true, reserveTokens: 2_000, softReminder: reminder };
		assert.deepEqual(hostCompactionPolicy({ policy: legacy }), {
			...legacy,
			providerSummary: "off",
		});
		assert.equal(hostCompactionPolicy({ policy: { ...legacy, reserveTokens: -1 } }), undefined);
		assert.equal(
			durableBudget({ enabled: true, reserveTokens: Number.NaN }, 8_000).state,
			"unknown",
		);
		assert.equal(
			durableBudget({ enabled: true, reserveTokens: undefined }, 8_000).state,
			"unsupported",
		);
		const peer = {
			...createDefaultPeerCapabilities("durable"),
			contextBudget: { contextWindow: 200_000 },
		};
		assert.equal(resolveContextWindow(peer, { contextWindow: 8_000 }), 8_000);
		assert.equal(resolveContextWindow(peer, undefined), 200_000);
		const model = { provider: "faux", modelId: "faux-1" };
		const harnessOptions = {
			...legacy,
			modelOverrides: { "faux/faux-1": { providerSummary: "window" as const } },
		};
		const agent = { ...(await root.agent(ctx)), model };
		// Exercise the legacy host shape without a resolved policy.
		Reflect.deleteProperty(agent, "policy");
		const resolved = resolveAgentCompaction(
			{},
			agent,
			peer,
			negotiatePosthorseComposition(peer),
			harnessOptions,
			true,
		);
		assert.deepEqual(resolved, { ...legacy, providerSummary: "window" });
	});
}
