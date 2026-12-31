import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { ESTIMATED_IMAGE_CHARS } from "../../src/core-contracts.ts";
import { test } from "./roam-compat-helpers.ts";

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
	}
});
