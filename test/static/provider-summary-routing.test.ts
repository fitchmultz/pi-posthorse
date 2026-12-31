import assert from "node:assert/strict";
import { test } from "node:test";
import { isProviderSummaryMode } from "../../src/core-contracts.ts";
import { hostMakesProviderSummary, hostProviderSummaryScope } from "../../src/provider-summary.ts";

await test("provider summary support combines host and authentication gates", () => {
	const publicOpenAI = {
		provider: "openai",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1/",
	};
	const rotate = { provider: "chatgpt-rotate", api: "openai-codex-responses" };
	const host = { supportsProviderSummary: () => true, getProviderSummaryScope: () => "window" };
	for (const [name, model, options, expected] of [
		["public API with key", publicOpenAI, {}, "window"],
		["personal OAuth", publicOpenAI, { isUsingOAuth: true }, undefined],
		[
			"OAuth proxy",
			{ ...publicOpenAI, baseUrl: "https://proxy.example.test/v1" },
			{ isUsingOAuth: true },
			"window",
		],
		[
			"secondary personal OAuth",
			{ ...publicOpenAI, provider: "chatgpt-secondary" },
			{ isUsingOAuth: true },
			undefined,
		],
		[
			"rotate through personal Responses",
			rotate,
			{ lastAssistantApi: "openai-responses" },
			undefined,
		],
		["rotate through Codex", rotate, { lastAssistantApi: "openai-codex-responses" }, "window"],
		[
			"unsupported model",
			publicOpenAI,
			{ host: { ...host, supportsProviderSummary: () => false } },
			undefined,
		],
		["disabled by host", publicOpenAI, { hostSupportsProviderSummary: false }, undefined],
		["missing model", undefined, {}, undefined],
	] as const) {
		assert.equal(
			hostMakesProviderSummary(model, { host, ...options }),
			expected !== undefined,
			name,
		);
		assert.equal(hostProviderSummaryScope(model, { host, ...options }), expected, name);
	}
});

await test("provider-summary settings accept only the four documented host modes", () => {
	for (const value of ["off", "auto", "prefix", "window"]) {
		assert.equal(isProviderSummaryMode(value), true, value);
	}
	for (const value of ["on", "Auto", null, true, 1]) {
		assert.equal(isProviderSummaryMode(value), false, String(value));
	}
});
