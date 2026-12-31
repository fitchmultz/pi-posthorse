import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { policySnapshot } from "../../src/budget.ts";
import { requireValue } from "../harness.ts";
import { hostFixture } from "../host-helpers.ts";

await test("rollover and turn-end estimation use the host's routed model when available", async (t) => {
	const observed: {
		hook: "compact" | "turn";
		native: boolean;
		selected: string;
		estimate: string | undefined;
	}[] = [];
	const h = await hostFixture(t, {
		models: [
			{ id: "large", contextWindow: 464_000, maxTokens: 1_000 },
			{ id: "small", contextWindow: 160_000, maxTokens: 1_000 },
		],
		reserveTokens: 64_000,
		keepRecentTokens: 30_000,
		providerAuth: {
			apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "fixture-key" } }) },
		},
		extension(pi) {
			const observe = (hook: "compact" | "turn", ctx: ExtensionContext) => {
				if (ctx.model?.id !== "auto") {
					return;
				}
				const snapshot = policySnapshot(ctx, (selected) =>
					h.settingsManager.getCompactionSettings(selected.model),
				);
				observed.push({
					hook,
					native: "getContextModel" in ctx,
					selected: ctx.model.id,
					estimate: snapshot.estimationModel?.id,
				});
			};
			pi.on("session_before_compact", (_event, ctx) => observe("compact", ctx));
			pi.on("turn_end", (_event, ctx) => observe("turn", ctx));
		},
	});
	const target = requireValue(h.faux.getModel("small"));
	h.modelRuntime.registerVirtualModel({
		provider: "posthorse-router",
		id: "auto",
		name: "Fixture automatic router",
		contextWindow: 160_000,
		maxTokens: 1_000,
		route: () => ({ model: target, thinkingLevel: "off" }),
	});
	await h.modelRuntime.setRuntimeApiKey(h.faux.provider.id, "fixture-key");
	h.faux.setResponses([fauxAssistantMessage("First."), fauxAssistantMessage("Second.")]);
	await h.session.prompt("a".repeat(215_000));
	await h.session.prompt("b".repeat(215_000));
	await h.session.setModel(requireValue(h.modelRuntime.getModel("posthorse-router", "auto")));
	h.faux.setResponses([fauxAssistantMessage("Continued.")]);
	await h.session.prompt("Continue on the smaller route.");

	const turn = requireValue(observed.find(({ hook }) => hook === "turn"));
	if (turn.native) {
		assert.ok(observed.some(({ hook }) => hook === "compact"));
	}
	for (const item of observed) {
		assert.equal(item.selected, "auto");
		assert.equal(item.estimate, item.native ? target.id : item.selected, item.hook);
	}
});
