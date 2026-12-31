import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createCodemodeExtension,
	estimateTokens,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { record, requireValue } from "../harness.ts";
import { type HostFixture, posthorseBoundaries } from "../host-helpers.ts";
import { fixture } from "./native-host-helpers.ts";

function registerCatalog(
	pi: ExtensionAPI,
	size: number,
	description = "Look up a catalog item",
	structured = false,
): void {
	const items = Array.from({ length: size }, (_, i) => `catalog_item_${i}`);
	const outputSchema = structured
		? {
				type: "object",
				properties: Object.fromEntries(items.map((id) => [id, { type: "string" }])),
			}
		: undefined;
	pi.registerTool({
		name: "catalog",
		label: "Catalog",
		description,
		...(outputSchema === undefined ? {} : { outputSchema }),
		parameters: {
			type: "object",
			properties: {
				id: {
					type: "string",
					enum: items,
				},
			},
		},
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	});
}

async function promptCatalog(h: HostFixture) {
	for (const input of ["first input", "previous input ".repeat(9000)]) {
		h.faux.setResponses([fauxAssistantMessage("done")]);
		await h.session.prompt(input);
	}
	let requestTools: ReturnType<typeof getCurrentTools> = [];
	h.faux.setResponses([
		(request) => {
			requestTools = getCurrentTools(request.messages);
			return fauxAssistantMessage("done");
		},
	]);
	await h.session.prompt("last input");
	assert.ok(requestTools.some((tool) => tool.name === "codemode"));
	return requireValue(requestTools.find((tool) => tool.name === "catalog"));
}

for (const timing of ["before_agent_start", "context_with_system", "model_select"] as const) {
	for (const size of [2, 2500]) {
		await test(`/new-context prices a same-name catalog of ${size} items replaced at ${timing}`, async (t) => {
			const initialSize = size === 2 ? 2500 : 2;
			const h = await fixture(t, {
				models: [
					{ id: "large", contextWindow: 464_000, maxTokens: 1000 },
					{ id: "small", contextWindow: 76_000, maxTokens: 1000 },
				],
				reserveTokens: 64_000,
				keepRecentTokens: 30_000,
				async extension(pi) {
					await createCodemodeExtension()(pi);
					registerCatalog(pi, initialSize);
					if (timing === "model_select") {
						pi.on("model_select", () => registerCatalog(pi, size));
					} else {
						let replace = false;
						pi.on("before_agent_start", (event) => {
							replace = event.messageType === "user" && event.prompt === "last input";
							if (replace && timing === "before_agent_start") {
								registerCatalog(pi, size);
							}
						});
						pi.on("context_with_system", () => {
							if (replace && timing === "context_with_system") {
								registerCatalog(pi, size);
								replace = false;
							}
						});
					}
				},
			});
			h.session.setActiveToolsByName([
				"codemode",
				"new_context",
				"get_context_remaining",
				"catalog",
			]);
			const active = h.session.getActiveToolNames();
			const catalog = await promptCatalog(h);
			const properties = record(record(catalog.parameters)["properties"]);
			const items = record(properties["id"])["enum"];
			assert.ok(Array.isArray(items));
			assert.equal(items.length, timing === "before_agent_start" ? size : initialSize);
			await h.session.setModel(requireValue(h.faux.getModel("small")));
			assert.deepEqual(h.session.getActiveToolNames(), active);
			assert.equal(posthorseBoundaries(h.sessionManager).length, 0);
			await h.session.prompt("/new-context");
			assert.equal(posthorseBoundaries(h.sessionManager).length, size === 2 ? 1 : 0);
		});
	}
}

for (const { change, structuredBefore, structuredAfter } of [
	{ change: "no output schema", structuredBefore: false, structuredAfter: false },
	{ change: "unchanged output schema", structuredBefore: true, structuredAfter: true },
	{ change: "add tool", structuredBefore: true, structuredAfter: true },
	{ change: "refresh schema", structuredBefore: true, structuredAfter: true },
	{ change: "edit description", structuredBefore: true, structuredAfter: true },
	{ change: "add output schema", structuredBefore: false, structuredAfter: true },
	{ change: "remove output schema", structuredBefore: true, structuredAfter: false },
]) {
	await test(`/new-context prices codemode output after a model switch: ${change}`, async (t) => {
		let api: ExtensionAPI | undefined;
		const reserveTokens = 64_000;
		const h = await fixture(t, {
			models: [
				{ id: "large", contextWindow: 464_000, maxTokens: 1000 },
				{ id: "small", contextWindow: 74_000, maxTokens: 1000 },
			],
			reserveTokens,
			keepRecentTokens: 30_000,
			async extension(pi) {
				await createCodemodeExtension()(pi);
				api = pi;
				registerCatalog(pi, 1200, "Catalog details", structuredBefore);
				pi.on("model_select", () => {
					if (change === "add tool") {
						pi.setActiveTools([...pi.getActiveTools(), "history"]);
					} else if (
						change !== "no output schema" &&
						change !== "unchanged output schema"
					) {
						registerCatalog(
							pi,
							1200,
							change === "edit description"
								? "Updated catalog details"
								: "Catalog details",
							structuredAfter,
						);
					}
				});
			},
		});
		if (
			change === "add output schema" &&
			typeof Reflect.get(requireValue(api), "getModelToolDeclarations") !== "function"
		) {
			t.skip("This host does not expose new codemode annotations until the next request.");
			return;
		}
		h.session.setActiveToolsByName([
			"codemode",
			"new_context",
			"get_context_remaining",
			"catalog",
		]);
		const catalog = await promptCatalog(h);
		const small = requireValue(h.faux.getModel("small"));
		// The annotated catalog alone must overflow, independent of Pi's installation path in the prompt.
		const tokens = estimateTokens({
			role: "system",
			content: "",
			toolsAdded: [catalog],
			timestamp: 0,
		});
		assert.equal(tokens > small.contextWindow - reserveTokens, structuredBefore);
		await h.session.setModel(small);
		assert.equal(posthorseBoundaries(h.sessionManager).length, 0);
		await h.session.prompt("/new-context");
		assert.equal(posthorseBoundaries(h.sessionManager).length, structuredAfter ? 0 : 1);
	});
}

await test("automatic rollover makes room for a larger same-name declaration on the first try", async (t) => {
	const description = "Catalog entries: " + "x".repeat(160_000);
	const h = await fixture(t, {
		models: [
			{ id: "large", contextWindow: 464_000, maxTokens: 1000 },
			{ id: "small", contextWindow: 128_000, maxTokens: 1000 },
		],
		reserveTokens: 64_000,
		keepRecentTokens: 30_000,
		async extension(pi) {
			await createCodemodeExtension()(pi);
			registerCatalog(pi, 2);
			pi.on("model_select", () => registerCatalog(pi, 2, description));
		},
	});
	h.session.setActiveToolsByName(["codemode", "catalog"]);
	for (const input of ["first", "second", "third"]) {
		h.faux.setResponses([fauxAssistantMessage("done")]);
		await h.session.prompt(input + "x".repeat(92_000));
	}
	await h.session.setModel(requireValue(h.faux.getModel("small")));
	let declared: string | undefined;
	h.faux.setResponses([
		(request) => {
			declared = getCurrentTools(request.messages).find(
				(tool) => tool.name === "catalog",
			)?.description;
			return fauxAssistantMessage("done");
		},
	]);
	await h.session.prompt("continue");
	assert.ok(requireValue(declared).includes(description));
	assert.equal(posthorseBoundaries(h.sessionManager).length, 1);
});
