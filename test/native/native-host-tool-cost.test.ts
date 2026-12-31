import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createCodemodeExtension,
	estimateTokens,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { freshPayloadChars, policySnapshot } from "../../src/budget.ts";
import { record, requireValue } from "../harness.ts";
import {
	lastToolResult,
	posthorseBoundaries,
	textOf,
	toolTurn,
	type HostFixture,
} from "../host-helpers.ts";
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
	h.faux.setResponses([fauxAssistantMessage("done")]);
	await h.session.prompt("first input");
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

await test("namespaced tools count toward the fresh handoff budget", async (t) => {
	const h = await fixture(t, {
		contextWindow: 32_768,
		extension(pi) {
			pi.registerTool({
				name: "catalog",
				namespace: { name: "example" },
				label: "Catalog",
				description: "d".repeat(52_000),
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "unused" }], details: undefined };
				},
			});
		},
	});
	const catalog = h.session.getAllTools().find((tool) => tool.name === "catalog");
	assert.ok(catalog);
	h.session.setActiveToolsByName(["new_context", catalog.name]);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "h".repeat(20_000) })),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Save the handoff.");
	const result = lastToolResult(h.sessionManager, "new_context");
	assert.equal(
		result.isError,
		true,
		"active namespaced tool declarations must reduce the handoff budget",
	);
	assert.match(textOf(result), /Handoff is too large for the active model/);
	assert.equal(
		posthorseBoundaries(h.sessionManager).length,
		0,
		"a denied handoff must not commit any Posthorse boundary",
	);
});

for (const midRunActivate of [false, true]) {
	await test(`codemode only reserves the declarations present in the provider request (midRunActivate=${midRunActivate})`, async (t) => {
		const h = await fixture(t, {
			contextWindow: 27_500,
			async extension(pi) {
				await createCodemodeExtension({ mode: "only" })(pi);
				if (midRunActivate) {
					pi.registerTool({
						name: "activate_history",
						label: "Activate history",
						description: "Activate history as if it had just been discovered.",
						parameters: { type: "object", properties: {} },
						async execute() {
							pi.setActiveTools([...pi.getActiveTools(), "history"]);
							return { content: [{ type: "text", text: "done" }], details: {} };
						},
					});
				}
			},
		});
		h.session.setActiveToolsByName(
			midRunActivate
				? ["codemode", "new_context", "get_context_remaining", "activate_history"]
				: ["codemode", "new_context", "get_context_remaining", "notes", "history"],
		);
		let limit = 0;
		const checkLimit = (request: TranscriptContext) => {
			const toolsAdded = getCurrentTools(request.messages);
			if (midRunActivate) {
				assert.ok(h.session.getActiveToolNames().includes("history"));
				assert.ok(getCurrentSystemPrompt(request.messages).includes("<codemode>"));
			}
			assert.deepEqual(
				toolsAdded.map((tool) => tool.name),
				midRunActivate ? ["codemode", "history"] : ["codemode"],
			);
			const ctx = h.session.extensionRunner.createCommandContext();
			limit = freshPayloadChars(
				policySnapshot(ctx, () => h.settingsManager.getCompactionSettings(ctx.model)),
				estimateTokens({ role: "system", content: "", toolsAdded, timestamp: 0 }),
			);
			return toolTurn(
				fauxToolCall("codemode", {
					code: `return await tools.new_context({handoff: "x".repeat(${limit + 1})})`,
				}),
			);
		};
		h.faux.setResponses([
			...(midRunActivate
				? [
						() =>
							toolTurn(
								fauxToolCall("codemode", {
									code: "return await tools.activate_history({})",
								}),
							),
					]
				: []),
			checkLimit,
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("Check the handoff limit.");
		const receipt = textOf(lastToolResult(h.sessionManager, "codemode"));
		assert.ok(receipt.includes(`limit ${limit.toLocaleString("en-US")}`), receipt);
	});
}

await test("new_context reserves the prepared codemode declarations sent to the model", async (t) => {
	const h = await fixture(t, {
		contextWindow: 27_500,
		async extension(pi) {
			await createCodemodeExtension()(pi);
			pi.registerTool({
				name: "structured_probe",
				label: "Structured probe",
				description: "Return a structured value so codemode augments its declaration.",
				parameters: { type: "object", properties: {} },
				outputSchema: {
					type: "object",
					properties: { ok: { type: "boolean" } },
					required: ["ok"],
				},
				async execute() {
					return {
						content: [{ type: "text", text: "ok" }],
						structuredContent: { ok: true },
						details: {},
					};
				},
			});
		},
	});
	const names = [
		"codemode",
		"new_context",
		"get_context_remaining",
		"notes",
		"history",
		"structured_probe",
	];
	h.session.setActiveToolsByName(names);
	let expectedLimit = 0;
	h.faux.setResponses([
		(request) => {
			const toolsAdded = getCurrentTools(request.messages);
			assert.match(
				toolsAdded.find((tool) => tool.name === "structured_probe")?.description ?? "",
				/Codemode(?:: `tools\.structured_probe\(args\)` resolves to| returns)/u,
			);
			const ctx = h.session.extensionRunner.createCommandContext();
			const budget = policySnapshot(ctx, () =>
				h.settingsManager.getCompactionSettings(ctx.model),
			);
			const prepared = estimateTokens({
				role: "system",
				content: "",
				toolsAdded,
				timestamp: 0,
			});
			const raw = h.session
				.getAllTools()
				.filter((tool) => names.includes(tool.name))
				.map(({ name, description, parameters }) => ({ name, description, parameters }));
			const unprepared = estimateTokens({
				role: "system",
				content: "",
				toolsAdded: raw,
				timestamp: 0,
			});
			expectedLimit = freshPayloadChars(budget, prepared);
			const length = expectedLimit + 4;
			assert.ok(length <= freshPayloadChars(budget, unprepared));
			return toolTurn(fauxToolCall("new_context", { handoff: "x".repeat(length) }));
		},
		fauxAssistantMessage("Finished."),
	]);
	await h.session.prompt("Try to reset with a handoff at the fresh-context limit.");
	assert.equal(lastToolResult(h.sessionManager, "new_context").isError, true);
	const receipt = textOf(lastToolResult(h.sessionManager, "new_context"));
	assert.match(receipt, /Handoff is too large for the active model/u);
	assert.ok(receipt.includes(`limit ${expectedLimit.toLocaleString("en-US")}`), receipt);
	assert.equal(posthorseBoundaries(h.sessionManager).length, 0);
});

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
				keepRecentTokens: 1,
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
			keepRecentTokens: 1,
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
