import assert from "node:assert/strict";
import { test } from "node:test";
import { peerSkipReason } from "../pi-loader.ts";
import type { Message } from "@earendil-works/pi-ai";
import type { DurableMessage } from "../../src/durable/index.ts";

if (peerSkipReason !== undefined) {
	await test("Durable usage fallback", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { CompactionEntry, MemoryStorage } = await import("@earendil-works/pi-durable");
	const { activeContextUsage } = await import("../../src/durable/core.ts");
	const { storedProviderSummary } = await import("../../src/durable/host.ts");
	const { makeModels, makeHarness } = await import("./durable-test-helpers.ts");
	const { buildDurableRecoveryRecord } = await import("../../src/durable/index.ts");

	await test("activeContextUsage handles providerSummary without replay estimator and returns 0 on empty/filtered contexts", async () => {
		const { models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);

			// Empty context returns 0 (not undefined) both with and without replay estimator.
			const emptyPlain = await root.commit(
				(tx) =>
					activeContextUsage(tx, root.id, {
						calculateContextTokens,
						estimateMessageTokens,
					}),
				BACKGROUND_CONTEXT,
			);
			const emptyReplay = await root.commit(
				(tx) =>
					activeContextUsage(tx, root.id, {
						calculateContextTokens,
						estimateMessageTokens,
						calculateReplayContextTokens: (msgs) =>
							msgs.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0),
					}),
				BACKGROUND_CONTEXT,
			);
			assert.equal(emptyPlain, 0);
			assert.equal(emptyReplay, 0);

			// Filtered-only context (aborted assistant) returns 0.
			await root.commit(async (tx) => {
				await tx.appendEntry(root.id, {
					kind: "pi.assistant",
					model: [fauxAssistantMessage("aborted partial", { stopReason: "aborted" })],
				});
			}, BACKGROUND_CONTEXT);
			const filteredPlain = await root.commit(
				(tx) =>
					activeContextUsage(tx, root.id, {
						calculateContextTokens,
						estimateMessageTokens,
					}),
				BACKGROUND_CONTEXT,
			);
			assert.equal(filteredPlain, 0);

			// Stored providerSummary (window mode) is accumulated via estimateMessageTokens even when replay is undefined.
			const comp = await root.commit(async (tx) => {
				const kept = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [{ role: "user", content: "retained turn", timestamp: 10 }],
				});
				return tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: kept.id,
					data: {
						reason: "threshold",
						providerSummary: [
							{
								type: "providerSummary",
								provider: "openai-responses",
								mode: "window",
								boundaryEntry: kept.id,
								leadingDeclarations: [
									{
										role: "system",
										content: "system prompt declaration for provider summary",
										timestamp: 5,
									},
								],
								payload: {
									provider: "openai-responses",
									api: "openai-responses",
									model: "gpt-5",
									scope: "window",
									block: { type: "compaction", encrypted_content: "opaque-blob" },
									timestamp: 20,
								},
							},
						],
					},
				});
			}, BACKGROUND_CONTEXT);
			const summary = storedProviderSummary(comp);
			assert.ok(summary !== undefined);
			let boundaryCalls = 0;
			const providerSummaryUsage = await root.commit(
				(tx) =>
					activeContextUsage(tx, root.id, {
						calculateContextTokens,
						estimateMessageTokens(message) {
							if (
								message.role === "system" &&
								Reflect.get(message, "providerSummaryBoundary") === true
							) {
								boundaryCalls += 1;
								return 17;
							}
							return estimateMessageTokens(message);
						},
					}),
				BACKGROUND_CONTEXT,
			);
			const expected =
				summary.messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0) +
				17 +
				estimateMessageTokens({ role: "user", content: "retained turn", timestamp: 10 });
			assert.equal(boundaryCalls, 1);
			assert.equal(providerSummaryUsage, expected);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("The replay estimator accounts for signed thinking when no content estimator exists", async () => {
		const { models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.commit(async (tx) => {
				await tx.appendEntry(root.id, {
					kind: "pi.assistant",
					model: [
						{
							role: "assistant",
							content: [
								{
									type: "thinking",
									thinking: "plan",
									thinkingSignature: "sig-payload",
								},
								{ type: "text", text: "answer" },
							],
							api: "faux",
							provider: "faux",
							model: "faux-1",
							usage: {
								input: 400,
								output: 100,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 500,
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
							},
							stopReason: "stop",
							timestamp: 1_000,
						},
					],
				});
			}, BACKGROUND_CONTEXT);
			const sigUsage = await root.commit(
				(tx) =>
					activeContextUsage(tx, root.id, {
						calculateContextTokens,
						estimateMessageTokens,
						calculateReplayContextTokens(messages) {
							let total = 0;
							for (const message of messages) {
								total += 10;
								if (message.role === "assistant") {
									for (const block of message.content) {
										if (
											block.type === "thinking" &&
											block.thinkingSignature !== undefined
										) {
											total += 250;
										}
									}
								}
							}
							return total;
						},
					}),
				BACKGROUND_CONTEXT,
			);
			assert.equal(sigUsage, 750);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("deferred media contributes to context usage without obscuring owner text", async (t) => {
		const sha256 = "a".repeat(64);
		const image = {
			type: "image",
			mimeType: "image/png",
			blobRef: `sha256-${sha256}`,
			sha256,
			size: 40_960,
		} as const;
		const before = { type: "text", text: "Compare this graph" } as const;
		const after = { type: "text", text: "with the baseline." } as const;
		const message = {
			role: "user",
			content: [before, image, after],
			timestamp: 1_000,
		} satisfies DurableMessage;
		const toolResult = {
			role: "toolResult",
			toolName: "read",
			toolCallId: "graph",
			isError: false,
			content: [image],
			timestamp: 2_000,
		} satisfies DurableMessage;
		const estimatedImage = { ...image, data: "" };
		const expected: Message = {
			...message,
			content: [before, estimatedImage, after],
		};
		const expectedTool: Message = { ...toolResult, content: [estimatedImage] };
		const { models } = makeModels();
		const harness = await makeHarness(new MemoryStorage(), [], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.commit(async (tx) => {
				const head = await tx.appendEntry(root.id, { kind: "pi.user", head: "self" });
				const result = await tx.appendEntry(root.id, { kind: "pi.toolResult" });
				const edit = await tx.appendEntry(root.id, { kind: "test.edit" });
				// Official Durable's write API only accepts inline images. Replay a persisted page.
				t.mock.method(tx, "scanEntries", async () => ({
					items: [
						{
							...edit,
							edits: [
								{ target: result.id, action: "replace", messages: [toolResult] },
							],
						},
						result,
						{ ...head, model: [message] },
					],
				}));
				const usage = await activeContextUsage(tx, root.id, {
					calculateContextTokens,
					estimateMessageTokens,
					calculateReplayContextTokens(messages) {
						assert.deepEqual(messages, [expected, expectedTool]);
						return messages.reduce((sum, item) => sum + estimateMessageTokens(item), 0);
					},
				});
				assert.equal(
					usage,
					estimateMessageTokens(expected) + estimateMessageTokens(expectedTool),
				);
			}, BACKGROUND_CONTEXT);
			assert.equal("data" in image, false);
			const summary = buildDurableRecoveryRecord({
				messages: [message],
				entries: [],
				notesIndex: undefined,
				historyPointer: "use history",
			});
			assert.match(summary, /Compare this graph with the baseline\./u);
			assert.equal(summary.includes(image.blobRef), false);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});
}
