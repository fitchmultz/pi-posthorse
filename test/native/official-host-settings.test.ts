import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type AssistantMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { registerDump, textOf, toolTurn, type TranscriptMessages } from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import { boundaries, fixture, toolResult } from "./official-host-helpers.ts";

await test("disabled live settings suppress automatic rollover and reminders but retain explicit reset", async (t) => {
	const h = await fixture(t, {
		enabled: false,
		extension: (pi) => registerDump(pi, { size: 340_000 }),
	});
	let oversized: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			oversized = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Inspect the output.");
	assert.ok(oversized !== undefined);
	assert.equal(boundaries(h).length, 0);
	assert.ok(oversized.length > 340_000, "above the rollover line but within physical capacity");
	assert.match(oversized, /Pi compaction is disabled/);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", {})),
		fauxAssistantMessage("Fresh."),
	]);
	await h.session.prompt("Start fresh.");
	assert.equal(boundaries(h).length, 1);
});

await test("default file extension keeps guidance, reminders and explicit reset despite malformed disk settings", async (t) => {
	const h = await fixture(t, { fileExtension: true, settingsFile: "{malformed" });
	const settingsErrors = h.settingsManager.drainErrors();
	assert.ok(
		settingsErrors.length >= 1,
		"Expected malformed disk settings.json to record a load error",
	);
	for (const settingsError of settingsErrors) {
		assert.equal(settingsError.scope, "global");
		assert.ok(settingsError.error instanceof SyntaxError);
	}
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Checkpoint received.");
		},
	]);
	await h.session.prompt("p".repeat(305_000));
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.match(getCurrentSystemPrompt(request), /Automatic context management \(Posthorse\)/);
	}
	assert.match(JSON.stringify(requests[1]), /Routine task-note update\./);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			).length,
		1,
	);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Live settings test." })),
		fauxAssistantMessage("Fresh."),
	]);
	await h.session.prompt("Start fresh.");
	assert.equal(boundaries(h).length, 1);
});

await test("default policy follows runtime and per-model overrides for guidance, budget and reminders", async (t) => {
	const h = await fixture(t, {
		fileExtension: true,
		settingsFile: JSON.stringify({ compaction: { enabled: true, reserveTokens: 90_000 } }),
		enabled: false,
	});
	assert.deepEqual(h.settingsManager.drainErrors(), []);
	h.faux.setResponses([
		toolTurn(fauxToolCall("get_context_remaining", {})),
		fauxAssistantMessage("Disabled."),
	]);
	await h.session.prompt("Read the disabled budget.");
	assert.match(textOf(toolResult(h, "get_context_remaining")), /Automatic rollover is disabled/);
	h.settingsManager.applyOverrides({
		compaction: {
			enabled: true,
			reserveTokens: 1_000,
			modelOverrides: { "faux/official-posthorse": { reserveTokens: 32_000 } },
		},
	});
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Checkpoint received.");
		},
	]);
	await h.session.prompt("p".repeat(240_000));
	for (const request of requests) {
		assert.match(getCurrentSystemPrompt(request), /rollover line is 68,001 tokens/);
	}
	assert.match(textOf(toolResult(h, "get_context_remaining")), /line at 68,001/);
	assert.match(JSON.stringify(requests), /Routine task-note update\./);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			).length,
		1,
	);
	assert.equal(boundaries(h).length, 0);
});

for (const forced of [false, true]) {
	await test(`context guidance follows model/settings changes during continuation and reset (forced=${forced})`, async (t) => {
		const h = await fixture(t, {
			models: [
				{ id: "small", contextWindow: 100_000, maxTokens: 1000 },
				{ id: "large", contextWindow: 272_000, maxTokens: 1000 },
			],
			extension(pi) {
				if (forced) {
					pi.on("before_agent_start", (event) => ({
						systemPrompt: `${event.systemPrompt}\n\nOTHER_POLICY`,
					}));
				}
				pi.registerTool({
					name: "switch_model",
					label: "Switch model",
					description: "Switch the active model and reserve",
					parameters: { type: "object", properties: {} },
					async execute() {
						await h.session.setModel(requireValue(h.faux.getModel("large")));
						h.settingsManager.applyOverrides({
							compaction: { reserveTokens: 64_000 },
						});
						return { content: [{ type: "text", text: "Switched." }], details: {} };
					},
				});
			},
		});
		const prompts: string[] = [];
		const capture = (ctx: TranscriptContext, response: AssistantMessage) => {
			prompts.push(
				[
					getCurrentSystemPrompt(ctx.messages),
					...ctx.messages.filter((message) => message.role !== "system").map(textOf),
				].join("\n"),
			);
			return response;
		};
		h.faux.setResponses([
			(ctx) => capture(ctx, toolTurn(fauxToolCall("switch_model", {}))),
			(ctx) =>
				capture(
					ctx,
					toolTurn(
						fauxToolCall("new_context", {
							handoff: "Continue with the larger model.",
						}),
					),
				),
			(ctx) => capture(ctx, fauxAssistantMessage("Fresh.")),
		]);
		await h.session.prompt("Switch model, then start a fresh context.");
		assert.equal(boundaries(h).length, 1);
		assert.equal(prompts.length, 3);
		assert.match(requireValue(prompts[0]), /Configured context capacity: 100,000 tokens/);
		assert.match(requireValue(prompts[0]), /rollover line is 83,617 tokens used/);
		for (const prompt of prompts.slice(1)) {
			assert.match(prompt, /Configured context capacity: 272,000 tokens/);
			assert.match(prompt, /rollover line is 208,001 tokens used/);
			assert.doesNotMatch(prompt, /100,000|83,617/);
			assert.equal(prompt.split("## Automatic context management (Posthorse)").length - 1, 1);
			assert.match(prompt, /OFFICIAL_SYSTEM_POLICY/);
			if (forced) {
				assert.match(prompt, /OTHER_POLICY/);
			}
		}
	});
}

await test("routed guidance and handoff admission use native context capacity", async (t) => {
	const nativeCapacities: (number | undefined)[] = [];
	const h = await fixture(t, {
		models: [
			{ id: "large", contextWindow: 272_000, maxTokens: 1000 },
			{ id: "small", contextWindow: 8192, maxTokens: 4000 },
		],
		providerAuth: {
			apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "fixture-key" } }) },
		},
		afterExtension(pi) {
			pi.on("context_with_system", (_event, ctx) => {
				nativeCapacities.push(ctx.getContextUsage()?.contextWindow);
			});
		},
	});
	let physical = requireValue(h.faux.getModel("large"));
	h.modelRuntime.registerVirtualModel({
		provider: "posthorse-router",
		id: "auto",
		name: "Fixture automatic router",
		contextWindow: 100_000,
		maxTokens: 1000,
		route: () => ({ model: physical, thinkingLevel: "off" }),
	});
	await h.modelRuntime.setRuntimeApiKey(h.faux.provider.id, "fixture-key");
	await h.modelRuntime.getAvailable();
	await h.session.setModel(requireValue(h.modelRuntime.getModel("posthorse-router", "auto")));
	let continuing: string | undefined, fresh: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("get_context_remaining", {})),
		(ctx) => {
			continuing = getCurrentSystemPrompt(ctx.messages);
			return toolTurn(
				fauxToolCall("new_context", { handoff: "Continue with routed limits." }),
			);
		},
		(ctx) => {
			fresh = getCurrentSystemPrompt(ctx.messages);
			return fauxAssistantMessage("Fresh.");
		},
	]);
	await h.session.prompt("Check the routed budget, then start fresh.");
	assert.ok(continuing !== undefined);
	assert.ok(fresh !== undefined);
	assert.equal(
		requireValue(h.session.model).contextWindow,
		100_000,
		"the selected virtual declaration remains different",
	);
	assert.match(textOf(toolResult(h, "get_context_remaining")), /272,000 used/);
	assert.match(continuing, /Configured context capacity: 272,000 tokens/);
	assert.match(continuing, /rollover line is 255,617 tokens used/);
	assert.doesNotMatch(continuing, /100,000|83,617/);
	// Official Pi forgets the last physical response on reset; use its declared limit
	// until routing/usage makes a physical limit available again, matching the native meter.
	assert.match(
		fresh,
		new RegExp(
			`Configured context capacity: ${requireValue(nativeCapacities.at(-1)).toLocaleString("en-US")} tokens`,
		),
	);

	physical = requireValue(h.faux.getModel("small"));
	h.settingsManager.applyOverrides({ compaction: { enabled: false } });
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "x".repeat(20_000) })),
		fauxAssistantMessage("Oversized handoff rejected."),
	]);
	await h.session.prompt("The next route is smaller; admit only a safe handoff.");
	assert.equal(toolResult(h, "new_context").isError, true);
	assert.match(textOf(toolResult(h, "new_context")), /Handoff is too large for the active model/);
	assert.equal(boundaries(h).length, 1, "the rejected handoff must not commit another reset");
});

await test("automatic recovery uses event settings even when proactive settings disagree", async (t) => {
	let guidance: string | undefined;
	const h = await fixture(t, {
		extension: registerDump,
		getPolicy: () => ({ enabled: false, reserveTokens: 99_999 }),
	});
	h.faux.setResponses([
		(ctx) => {
			guidance = getCurrentSystemPrompt(ctx.messages);
			return toolTurn(fauxToolCall("dump", {}), fauxToolCall("get_context_remaining", {}));
		},
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("The native host still enables compaction.");
	assert.ok(guidance !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(record(requireValue(boundaries(h)[0]).details)["reason"], "threshold");
	assert.equal(h.faux.state.callCount, 2);
	assert.match(guidance, /disabled in the available settings/);
	assert.match(
		textOf(toolResult(h, "get_context_remaining")),
		/disabled in the available settings/,
	);
});

await test("unsupported automatic budget deliberately keeps native model summarization", async (t) => {
	const h = await fixture(t, { contextWindow: 20_000, keepRecentTokens: 1 });
	h.faux.setResponses([
		fauxAssistantMessage("Partial.", { stopReason: "length" }),
		fauxAssistantMessage("NATIVE_UNSUPPORTED_SUMMARY"),
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Keep native fallback for this small budget.");
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 3);
	const native = requireValue(
		h.sessionManager.getBranch().find((entry) => entry.type === "compaction"),
	);
	assert.match(native.summary, /NATIVE_UNSUPPORTED_SUMMARY/);
	assert.equal(native.fromHook, false);
});
