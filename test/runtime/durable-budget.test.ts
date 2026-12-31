import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { CompactionSettings } from "@earendil-works/pi-durable";
import type { PosthorsePeerCapabilitiesV1 } from "../../src/durable/index.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable budget", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const {
		AgentDoc,
		CompactionEntry,
		CompactionTask,
		GenerationTask,
		MemoryStorage,
		defineDoc,
		defineDocFamily,
		defineExtension,
		defineTool,
		hook,
		section,
	} = await import("@earendil-works/pi-durable");
	const { AUTO_HANDOFF_PREFIX } = await import("../../src/core-contracts.ts");
	const { createDefaultPeerCapabilities, createPosthorseDurableExtensionWithPrimitives } =
		await import("../../src/durable/index.ts");
	const { durableBudget, durableUnsupportedGuidance } = await import("../../src/durable/host.ts");
	const { makeModels, makeHarness, allEntries, toolResultText, makeExtension } =
		await import("./durable-test-helpers.ts");

	async function checkBudget(
		t: TestContext,
		harnessPolicy: CompactionSettings,
		conversationPolicy: CompactionSettings,
		contextWindow = 16_000,
	) {
		const { faux, models } = makeModels(contextWindow);
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ models, compaction: harnessPolicy })],
			models,
			harnessPolicy,
		);
		t.after(() => harness.close(BACKGROUND_CONTEXT));
		const root = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		await root.configure({ compaction: conversationPolicy }, BACKGROUND_CONTEXT);
		let guidance: string | undefined;
		faux.setResponses([
			({ messages }) => {
				for (const message of messages) {
					if (message.role === "system" && "sections" in message) {
						const text = message.sections["posthorse"];
						if (typeof text === "string") {
							guidance = text;
						}
					}
				}
				return fauxAssistantMessage([fauxToolCall("get_context_remaining", {})], {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("done"),
		]);
		const turn = await root.submit(
			{ type: "input", content: "Check context budget" },
			BACKGROUND_CONTEXT,
		);
		assert.equal((await turn.wait(BACKGROUND_CONTEXT)).status, "done");
		const entries = await allEntries(root);
		const call = entries
			.flatMap((entry) => entry.model ?? [])
			.find((message) => message.role === "assistant" && message.stopReason === "toolUse");
		assert.ok(call?.role === "assistant");
		assert.ok(guidance !== undefined);
		return {
			text: toolResultText(entries, "get_context_remaining"),
			guidance,
			used: call.usage.totalTokens,
		};
	}

	for (const [scope, harnessPolicy, conversationPolicy] of [
		["conversation", {}, { enabled: false, reserveTokens: 3_000 }],
		["harness", { enabled: false, reserveTokens: 3_000 }, {}],
	] as const) {
		await test(`${scope} compaction disablement is reflected in the budget and guidance`, async (t) => {
			const { text, guidance } = await checkBudget(t, harnessPolicy, conversationPolicy);
			assert.match(text, /Context capacity: 16,000 tokens/u);
			assert.match(text, /Automatic rollover: disabled/u);
			assert.match(text, /Active context usage: [\d,]+ tokens/u);
			assert.doesNotMatch(text, /Rollover line:|Remaining until rollover:|Reserve:/u);
			assert.match(guidance, /rollover is disabled/u);
			assert.doesNotMatch(guidance, /Automatic context rollover preserves|Rollover line/u);
		});
	}

	const modelOverrides = { "faux/faux-1": { reserveTokens: 3_000 } } as const;
	for (const [scope, harnessPolicy, conversationPolicy] of [
		["conversation", {}, { reserveTokens: 1_000, modelOverrides }],
		["harness", { reserveTokens: 4_000, modelOverrides }, { reserveTokens: 1_000 }],
	] as const) {
		await test(`${scope} model reserve overrides the general conversation reserve`, async (t) => {
			const { text, guidance, used } = await checkBudget(
				t,
				harnessPolicy,
				conversationPolicy,
			);
			assert.match(text, /Reserve: 3,000 tokens/u);
			assert.match(text, /Rollover line: 13,001 tokens/u);
			assert.ok(used > 0 && used < 13_000);
			for (const [label, value] of [
				["Active context usage", used],
				["Remaining tokens", 16_000 - used],
				["Remaining until rollover", 13_001 - used],
			] as const) {
				assert.ok(text.includes(`${label}: ${value.toLocaleString("en-US")}`), text);
			}
			assert.match(guidance, /Automatic context rollover preserves/u);
		});
	}

	await test("durableBudget treats missing, non-positive, and non-finite context windows as unknown", () => {
		const compaction = { enabled: true, reserveTokens: 2_000 };
		for (const contextWindow of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const budget = durableBudget(compaction, contextWindow);
			assert.equal(budget.state, "unknown");
			assert.equal(budget.contextWindow, undefined);
			assert.equal(budget.rolloverLine, undefined);
		}
	});

	await test("prompt guidance stays conditional when the active context window is unknown", async () => {
		const { faux, models } = makeModels(0);
		const compaction: CompactionSettings = { enabled: true, reserveTokens: 2_000 };
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ compaction, models })],
			models,
			compaction,
		);
		const guidanceSections: string[] = [];
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				(context: TranscriptContext) => {
					for (const message of context.messages) {
						if (
							message.role === "system" &&
							"sections" in message &&
							typeof message.sections["posthorse"] === "string"
						) {
							guidanceSections.push(message.sections["posthorse"]);
						}
					}
					return fauxAssistantMessage("checked unknown window");
				},
			]);
			const turn = await root.submit(
				{ type: "input", content: "check unknown window" },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			const guidance = guidanceSections.at(-1) ?? "";
			assert.match(
				guidance,
				/when the active model context window supports automatic rollover/u,
				guidance,
			);
			assert.equal(
				guidance.includes("Automatic context rollover preserves"),
				false,
				guidance,
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("small-budget Durable (< 10,000 usable tokens) reports unsupported and delegates compaction to native summarization", async () => {
		assert.equal(
			durableBudget({ enabled: true, reserveTokens: 2_000 }, 8_000).state,
			"unsupported",
		);
		const unresolvedReserveSmall = durableBudget(
			{ enabled: true, reserveTokens: undefined },
			8_000,
		);
		assert.equal(unresolvedReserveSmall.state, "unsupported");
		assert.equal(unresolvedReserveSmall.usable, undefined);
		const unresolvedGuidance = durableUnsupportedGuidance(unresolvedReserveSmall);
		assert.match(
			unresolvedGuidance,
			/context window \(8,000 tokens\) is below the 10,000-token/u,
		);
		assert.doesNotMatch(unresolvedGuidance, /0 usable tokens|\(0 tokens\)/u);

		// Live get_context_remaining with small window + unresolved reserve must not invent 0 usable tokens.
		const { faux: unresolvedFaux, models: unresolvedModels } = makeModels(8_000);
		const unresolvedExt = createPosthorseDurableExtensionWithPrimitives(
			{
				defineExtension,
				defineTool,
				section,
				hook,
				CompactionTask,
				GenerationTask,
				defineDoc,
				defineDocFamily,
				AgentDoc,
				calculateContextTokens,
				estimateMessageTokens,
			},
			{ models: unresolvedModels },
		);
		const unresolvedHarness = await makeHarness(
			new MemoryStorage(),
			[unresolvedExt],
			unresolvedModels,
		);
		try {
			const root = await unresolvedHarness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			unresolvedFaux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("get_context_remaining", {}, { id: "unresolved-small" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			const turn = await root.submit({ type: "input", content: "check" }, BACKGROUND_CONTEXT);
			await turn.wait(BACKGROUND_CONTEXT);
			const unresolvedBudgetText = toolResultText(
				await allEntries(root),
				"get_context_remaining",
				"unresolved-small",
			);
			assert.match(
				unresolvedBudgetText,
				/Automatic rollover: unsupported \(context window 8,000 tokens is below the 10,000-token minimum/u,
			);
			assert.doesNotMatch(unresolvedBudgetText, /usable budget 0 tokens/u);
		} finally {
			await unresolvedHarness.close(BACKGROUND_CONTEXT);
		}
		assert.equal(
			durableBudget({ enabled: true, reserveTokens: 7_000 }, 16_000).state,
			"unsupported",
		);
		assert.equal(
			durableBudget({ enabled: true, reserveTokens: 6_000 }, 16_000).state,
			"enabled",
		);

		const { faux, models } = makeModels(12_000);
		const compaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 7_000,
			keepRecentTokens: 80,
			backgroundTokens: 0,
		};
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ compaction, models })],
			models,
			compaction,
		);
		const seenSections: string[] = [];
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				(context: TranscriptContext) => {
					for (const message of context.messages) {
						if (
							message.role === "system" &&
							"sections" in message &&
							typeof message.sections["posthorse"] === "string"
						) {
							seenSections.push(message.sections["posthorse"]);
						}
					}
					return fauxAssistantMessage(
						[fauxToolCall("get_context_remaining", {}, { id: "small-budget" })],
						{ stopReason: "toolUse" },
					);
				},
				fauxAssistantMessage("ack check"),
				fauxAssistantMessage("ack part 1"),
				fauxAssistantMessage("native summary for tiny model"),
				fauxAssistantMessage("ack part 2"),
			]);
			const first = await root.submit(
				{ type: "input", content: "check small budget" },
				BACKGROUND_CONTEXT,
			);
			await first.wait(BACKGROUND_CONTEXT);
			const second = await root.submit(
				{ type: "input", content: `First chunk ${"token ".repeat(1_600)}` },
				BACKGROUND_CONTEXT,
			);
			await second.wait(BACKGROUND_CONTEXT);
			const third = await root.submit(
				{ type: "input", content: `Push threshold ${"token ".repeat(2_000)}` },
				BACKGROUND_CONTEXT,
			);
			await third.wait(BACKGROUND_CONTEXT);

			assert.equal(faux.state.callCount, 5);
			const entries = await allEntries(root);
			const budgetText = toolResultText(entries, "get_context_remaining", "small-budget");
			assert.match(
				budgetText,
				/Automatic rollover: unsupported \(usable budget 5,000 tokens/u,
			);
			assert.equal(budgetText.includes("Rollover line:"), false, budgetText);
			const guidanceText = seenSections[0] ?? "";
			assert.match(guidanceText, /Posthorse: unsupported configuration\./u);
			assert.doesNotMatch(guidanceText, /The rollover line is|because rollover is near/u);
			const threshold = entries.find(
				(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
			);
			assert.ok(threshold !== undefined, "expected native threshold compaction");
			assert.ok(JSON.stringify(threshold.model).includes("native summary for tiny model"));
			assert.equal(JSON.stringify(threshold.model).includes(AUTO_HANDOFF_PREFIX), false);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("default Durable extension options resolve the host default compaction reserve", async () => {
		const { faux, models } = makeModels(30_000);
		const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("get_context_remaining", {})], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("checked default reserve"),
			]);
			const turn = await root.submit(
				{ type: "input", content: "check default reserve" },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			const text = toolResultText(await allEntries(root), "get_context_remaining");
			assert.ok(text.includes("Reserve: 16,384 tokens"), text);
			assert.ok(text.includes("Rollover line: 13,617 tokens"), text);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("The host default reserve drives both budget reporting and native compaction", async () => {
		const { faux, models } = makeModels(20_000);
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ models })],
			models,
			{
				enabled: true,
				keepRecentTokens: 80,
				backgroundTokens: 0,
			},
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("get_context_remaining", {}, { id: "d20k" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("ack"),
				fauxAssistantMessage("ack big"),
				fauxAssistantMessage("native summary for 20k default reserve"),
				fauxAssistantMessage("ack post"),
			]);
			const t1 = await root.submit({ type: "input", content: "check" }, BACKGROUND_CONTEXT);
			await t1.wait(BACKGROUND_CONTEXT);
			const t2 = await root.submit(
				{ type: "input", content: `big ${"tok ".repeat(2_000)}` },
				BACKGROUND_CONTEXT,
			);
			await t2.wait(BACKGROUND_CONTEXT);
			const t3 = await root.submit(
				{ type: "input", content: `more ${"tok ".repeat(2_000)}` },
				BACKGROUND_CONTEXT,
			);
			await t3.wait(BACKGROUND_CONTEXT);
			const entries = await allEntries(root);
			const budgetText = toolResultText(entries, "get_context_remaining", "d20k");
			assert.match(
				budgetText,
				/Automatic rollover: unsupported \(usable budget 3,616 tokens/u,
			);
			const threshold = entries.find(
				(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
			);
			assert.ok(threshold !== undefined, "expected native compaction on 20k default reserve");
			assert.equal(JSON.stringify(threshold.model).includes(AUTO_HANDOFF_PREFIX), false);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("Peer context windows must be positive and can be inferred from the model", async () => {
		const { faux, models } = makeModels(16_000);
		const peerWithZeroWindow: PosthorsePeerCapabilitiesV1 = {
			...createDefaultPeerCapabilities("durable"),
			contextBudget: { contextWindow: 0, reserveTokens: 2_000 },
		};
		assert.throws(
			() => makeExtension({ peer: peerWithZeroWindow }),
			/Invalid Posthorse peer capabilities\./,
		);

		const peerWithReserveOnly: PosthorsePeerCapabilitiesV1 = {
			...createDefaultPeerCapabilities("durable"),
			contextBudget: { reserveTokens: 2_000 },
		};
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ peer: peerWithReserveOnly })],
			models,
			{ reserveTokens: 2_000 },
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{
					model: { provider: "faux", modelId: "faux-1" },
					compaction: { reserveTokens: 2_000 },
				},
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("get_context_remaining", {}, { id: "ctx-z" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("ok"),
			]);
			const turn = await root.submit(
				{ type: "input", content: "check zero peer window fallback" },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			const text = toolResultText(await allEntries(root), "get_context_remaining", "ctx-z");
			assert.ok(text.includes("Context capacity: 16,000 tokens"), text);
			assert.ok(text.includes("Rollover line: 14,001 tokens"), text);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});
}
