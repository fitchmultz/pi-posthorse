import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodemodeExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { record, requireValue } from "../harness.ts";
import { posthorseBoundaries } from "../host-helpers.ts";
import { fixture } from "./native-host-helpers.ts";

function registerCatalog(
	pi: ExtensionAPI,
	size: number,
	description = "Look up a catalog item",
	structured = false,
): void {
	const outputSchema = structured
		? {
				type: "object",
				properties: Object.fromEntries(
					Array.from({ length: 500 }, (_, i) => [`field_${i}`, { type: "string" }]),
				),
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
					enum: Array.from({ length: size }, (_, i) => `catalog_item_${i}`),
				},
			},
		},
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	});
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
			const catalog = requireValue(requestTools.find((tool) => tool.name === "catalog"));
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

for (const change of [
	"none",
	"add tool",
	"refresh schema",
	"edit description",
	"add output schema",
	"remove output schema",
]) {
	await test(`/new-context prices codemode output after a model switch: ${change}`, async (t) => {
		let api: ExtensionAPI | undefined;
		const h = await fixture(t, {
			models: [
				{ id: "large", contextWindow: 464_000, maxTokens: 1000 },
				{ id: "small", contextWindow: 74_000, maxTokens: 1000 },
			],
			reserveTokens: 64_000,
			keepRecentTokens: 30_000,
			async extension(pi) {
				await createCodemodeExtension()(pi);
				api = pi;
				registerCatalog(pi, 1200, "Catalog details", change !== "add output schema");
				pi.on("model_select", () => {
					if (change === "add tool") {
						pi.setActiveTools([...pi.getActiveTools(), "history"]);
					} else if (change !== "none") {
						registerCatalog(
							pi,
							1200,
							change === "edit description"
								? "Updated catalog details"
								: "Catalog details",
							change !== "remove output schema",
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
		for (const input of ["first input", "previous input ".repeat(9000), "last input"]) {
			h.faux.setResponses([fauxAssistantMessage("done")]);
			await h.session.prompt(input);
		}
		await h.session.setModel(requireValue(h.faux.getModel("small")));
		await h.session.prompt("/new-context");
		assert.equal(
			posthorseBoundaries(h.sessionManager).length,
			change === "remove output schema" ? 1 : 0,
		);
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
