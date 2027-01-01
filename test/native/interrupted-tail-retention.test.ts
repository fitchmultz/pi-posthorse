import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as PiAi from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type AssistantMessage,
	type FauxResponseStep,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { record, requireValue } from "../harness.ts";
import {
	posthorseBoundaries,
	requireForkCapability,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { fixture } from "./native-host-helpers.ts";

const RECOVERY_RECORD = "Automatic context rollover recovery record.";

function assertAbortedPartialToolCall(manager: SessionManager): void {
	const messages = manager.buildSessionProjection().messages;
	const aborted = messages.findLast(
		(msg): msg is AssistantMessage => msg.role === "assistant" && msg.stopReason === "aborted",
	);
	assert.ok(
		aborted !== undefined && aborted.content.some((block) => block.type === "toolCall"),
		"aborted partial tool call persisted in projection",
	);
	assert.equal(
		messages.filter((msg) => msg.role === "toolResult").length,
		0,
		"aborted streaming tool call produces no tool results",
	);
}

function registerInspectTool(
	pi: ExtensionAPI,
	onExecute?: (
		args: { path: string; note?: string; payload?: string },
		signal?: AbortSignal,
	) => Promise<string>,
): void {
	pi.registerTool({
		name: "inspect",
		label: "Inspect",
		description: "Inspect a target path",
		parameters: Type.Object({
			path: Type.String(),
			note: Type.Optional(Type.String()),
			payload: Type.Optional(Type.String()),
		}),
		execute: async (_id, params, signal) => ({
			content: [
				{ type: "text", text: (await onExecute?.(params, signal)) ?? `ok:${params.path}` },
			],
			details: {},
		}),
	});
}

function assertCleanProviderTranscript(messages: TranscriptMessages, model: Model<string>): void {
	const replayed = transformMessages(structuredClone(messages), model);
	const openCalls = new Set<string>();
	for (const message of replayed) {
		if (message.role === "system") {
			continue;
		}
		if (message.role === "toolResult") {
			assert.notEqual(
				textOf(message),
				"No result provided",
				`no synthetic missing-result error for ${message.toolCallId}`,
			);
			assert.ok(
				openCalls.delete(message.toolCallId),
				`paired call for ${message.toolCallId}`,
			);
			continue;
		}
		assert.equal(openCalls.size, 0, "no dangling tool calls before next turn");
		if (message.role === "assistant") {
			assert.notEqual(message.stopReason, "aborted");
			assert.notEqual(message.stopReason, "error");
			for (const block of message.content) {
				if (block.type === "toolCall") {
					openCalls.add(block.id);
				}
			}
		}
	}
	assert.equal(openCalls.size, 0, "no dangling tool calls at end of transcript");
}

function seedNearThreshold(
	manager: SessionManager,
	model: Model<string>,
): { readonly keptAssistant: string; readonly keptUser: string } {
	manager.appendMessage({
		role: "user",
		content: `DISCARDED_OLD_PROMPT ${"o".repeat(496_000)}`,
		timestamp: 1,
	});
	const keptAssistant = manager.appendMessage({
		...fauxAssistantMessage(`RETAINED_ASSISTANT_REPLY ${"a".repeat(100_000)}`),
		provider: model.provider,
		model: model.id,
		api: model.api,
	});
	const keptUser = manager.appendMessage({
		role: "user",
		content: `RETAINED_USER_REQUEST: inspect the two files. ${"u".repeat(20_000)}`,
		timestamp: 2,
	});
	return { keptAssistant, keptUser };
}

await test("aborting on first toolcall_delta preserves recent context across next-prompt threshold rollover", async (t) => {
	const h = await fixture(t, {
		contextWindow: 200_000,
		reserveTokens: 32_000,
		keepRecentTokens: 30_000,
		tokenSize: { min: 1, max: 1 },
		extension: (pi) => registerInspectTool(pi),
	});
	const model = h.faux.getModel();
	const { keptAssistant } = seedNearThreshold(h.sessionManager, model);
	h.session.refreshContext();

	const call1 = fauxToolCall("inspect", {
		path: "alpha.ts",
		note: "first call with multi-chunk streaming arguments for abort test",
	});
	const call2 = fauxToolCall("inspect", {
		path: "beta.ts",
		note: "second call in the same two-call response",
	});
	h.faux.setResponses([toolTurn(call1, call2)]);

	let abortPromise: Promise<void> | undefined;
	const unsubscribe = h.session.subscribe((event) => {
		if (
			abortPromise === undefined &&
			event.type === "message_update" &&
			event.assistantMessageEvent.type === "toolcall_delta"
		) {
			abortPromise = h.session.abort();
		}
	});
	await h.session.prompt(`ABORT_PROMPT ${"x".repeat(80_000)}`);
	unsubscribe();
	assert.ok(abortPromise !== undefined, "abort triggered on first toolcall_delta");
	await abortPromise;

	assertAbortedPartialToolCall(h.sessionManager);
	assert.equal(posthorseBoundaries(h.sessionManager).length, 0);

	let delivered: TranscriptMessages | undefined;
	h.faux.setResponses([
		(ctx) => {
			delivered = structuredClone(ctx.messages);
			return fauxAssistantMessage("Continued after rollover.");
		},
	]);
	await h.session.prompt("Continue with the previous findings.");

	const boundaries = posthorseBoundaries(h.sessionManager);
	assert.equal(boundaries.length, 1);
	const boundary = requireValue(boundaries[0]);
	assert.equal(record(boundary.details)["reason"], "threshold");
	assert.equal(boundary.firstKeptEntryId, keptAssistant);

	assert.ok(delivered !== undefined);
	assertCleanProviderTranscript(delivered, model);
	assert.ok(delivered.some((msg) => textOf(msg).includes("RETAINED_ASSISTANT_REPLY")));
	assert.ok(delivered.some((msg) => textOf(msg).includes("RETAINED_USER_REQUEST")));
	assert.ok(delivered.some((msg) => textOf(msg).includes("ABORT_PROMPT")));
	assert.ok(!delivered.some((msg) => textOf(msg).startsWith("DISCARDED_OLD_PROMPT")));
	assert.match(boundary.summary, /DISCARDED_OLD_PROMPT/);
	assert.doesNotMatch(boundary.summary, /RETAINED_ASSISTANT_REPLY|RETAINED_USER_REQUEST/);
});

await test("aborting during tool execution preserves paired error receipts across next-prompt threshold rollover", async (t) => {
	const triggerAbort: { run?: () => Promise<void> } = {};
	let abortPromise: Promise<void> | undefined;
	const h = await fixture(t, {
		contextWindow: 200_000,
		reserveTokens: 32_000,
		keepRecentTokens: 30_000,
		extension: (pi) =>
			registerInspectTool(pi, async (params, signal) => {
				if (params.path === "alpha.ts" && triggerAbort.run !== undefined) {
					abortPromise = triggerAbort.run();
					await new Promise<void>((resolve) => {
						if (signal?.aborted === true) {
							resolve();
							return;
						}
						signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					throw new Error("aborted during tool execution");
				}
				return `ok:${params.path}`;
			}),
	});
	triggerAbort.run = () => h.session.abort();

	const model = h.faux.getModel();
	const { keptAssistant } = seedNearThreshold(h.sessionManager, model);
	h.session.refreshContext();

	const call1 = fauxToolCall("inspect", { path: "alpha.ts" });
	const call2 = fauxToolCall("inspect", { path: "beta.ts" });
	h.faux.setResponses([toolTurn(call1, call2)]);

	await h.session.prompt(`EXEC_ABORT_PROMPT ${"e".repeat(80_000)}`);
	assert.ok(abortPromise !== undefined);
	await abortPromise;
	assert.equal(posthorseBoundaries(h.sessionManager).length, 0);

	let delivered: TranscriptMessages | undefined;
	h.faux.setResponses([
		(ctx) => {
			delivered = structuredClone(ctx.messages);
			return fauxAssistantMessage("Continued after execution abort.");
		},
	]);
	await h.session.prompt("Continue after tool execution abort.");

	const boundaries = posthorseBoundaries(h.sessionManager);
	assert.equal(boundaries.length, 1);
	assert.equal(requireValue(boundaries[0]).firstKeptEntryId, keptAssistant);

	assert.ok(delivered !== undefined);
	assertCleanProviderTranscript(delivered, model);
	assert.ok(delivered.some((msg) => textOf(msg).includes("RETAINED_ASSISTANT_REPLY")));
	assert.ok(delivered.some((msg) => textOf(msg).includes("RETAINED_USER_REQUEST")));
	assert.ok(delivered.some((msg) => textOf(msg).includes("EXEC_ABORT_PROMPT")));
	const results = delivered.filter((msg) => msg.role === "toolResult");
	assert.equal(results.length, 2, "both tool calls retain their paired error receipts");
	assert.ok(results.every((msg) => msg.isError));
});

await test("non-overflow error attempt with partial tool call preserves recent context even with keepRecentTokens=1", async (t) => {
	let keptUser: string | undefined;
	const h = await fixture(t, {
		contextWindow: 100_000,
		reserveTokens: 16_384,
		keepRecentTokens: 1,
		extension: (pi) => registerInspectTool(pi),
		seed(manager, model) {
			manager.appendMessage({
				role: "user",
				content: `DISCARDED_OLD_PROMPT ${"o".repeat(320_000)}`,
				timestamp: 1,
			});
			manager.appendMessage({
				...fauxAssistantMessage("RETAINED_ASSISTANT_REPLY"),
				provider: model.provider,
				model: model.id,
				api: model.api,
				usage: {
					input: 90_000,
					output: 100,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 90_100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			keptUser = manager.appendMessage({
				role: "user",
				content: "RETAINED_USER_REQUEST: inspect partial.ts",
				timestamp: 2,
			});
			manager.appendMessage({
				...fauxAssistantMessage(
					[fauxToolCall("inspect", { path: "partial.ts", note: "errored mid-stream" })],
					{ stopReason: "error", errorMessage: "upstream stream reset" },
				),
				provider: model.provider,
				model: model.id,
				api: model.api,
			});
		},
	});
	const model = h.faux.getModel();

	let delivered: TranscriptMessages | undefined;
	h.faux.setResponses([
		(ctx) => {
			delivered = structuredClone(ctx.messages);
			return fauxAssistantMessage("Recovered cleanly.");
		},
	]);
	await h.session.prompt("NEXT_AFTER_STREAM_ERROR");

	const boundaries = posthorseBoundaries(h.sessionManager);
	assert.equal(boundaries.length, 1);
	assert.equal(requireValue(boundaries[0]).firstKeptEntryId, requireValue(keptUser));

	assert.ok(delivered !== undefined);
	assertCleanProviderTranscript(delivered, model);
	assert.ok(delivered.some((msg) => textOf(msg).includes("RETAINED_USER_REQUEST")));
	assert.ok(!delivered.some((msg) => textOf(msg) === "[Retained pre-rollover tail]"));
});

async function runProviderSummaryAbortCheck(
	t: TestContext,
	mode: "prefix" | "window",
): Promise<void> {
	if (!requireForkCapability(t, "supportsProviderSummary" in PiAi, "provider summary blocks")) {
		return;
	}
	const h = await fixture(t, {
		contextWindow: 100_000,
		reserveTokens: 16_384,
		keepRecentTokens: 6_500,
		tokenSize: { min: 1, max: 1 },
		extension: (pi) => registerInspectTool(pi),
	});
	const faux = h.faux.getModel();
	const routedModel: Model<string> = Object.assign(structuredClone(faux), {
		api: mode === "prefix" ? "anthropic-messages" : "openai-codex-responses",
		compat:
			mode === "prefix"
				? {
						supportsMidConvoEffort: true,
						supportsMidConvoSystemMessages: true,
						supportsMidConvoToolChanges: true,
					}
				: {
						supportsMidConvoEffort: true,
						supportsMidConvoSystemMessages: true,
						supportsAdditionalTools: true,
					},
	});
	h.session.agent.state.model = routedModel;

	const requests: TranscriptMessages[] = [];
	h.session.agent.streamFunction = (_model, context, options) => {
		requests.push(structuredClone(context.messages));
		return h.modelRuntime.streamSimple(faux, context, options);
	};
	const block =
		mode === "prefix"
			? { type: "compaction", content: "Continue active request.", signature: "EuYBCkQY" }
			: { type: "compaction", encrypted_content: "enc_window_block_payload" };
	let summaryRequests = 0;

	const call1 = fauxToolCall("inspect", {
		path: "alpha.ts",
		note: "first call with multi-chunk streaming arguments for abort test",
	});
	const call2 = fauxToolCall("inspect", {
		path: "beta.ts",
		note: "second call in the same two-call response",
	});
	h.faux.setResponses([
		Object.assign(fauxAssistantMessage(`RETAINED_ASSISTANT_REPLY ${"a".repeat(4_000)}`), {
			provider: routedModel.provider,
			api: routedModel.api,
			model: routedModel.id,
		}),
		toolTurn(call1, call2),
	]);
	await h.session.prompt(`DISCARDED_OLD_PROMPT ${"o".repeat(300_000)}`);
	const keptAssistant = requireValue(
		h.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "message" && entry.message.role === "assistant"),
	).id;
	assert.equal(posthorseBoundaries(h.sessionManager).length, 0);

	let abortPromise: Promise<void> | undefined;
	const unsubscribe = h.session.subscribe((event) => {
		if (
			abortPromise === undefined &&
			event.type === "message_update" &&
			event.assistantMessageEvent.type === "toolcall_delta"
		) {
			abortPromise = h.session.abort();
		}
	});
	await h.session.prompt(`RETAINED_USER_REQUEST: inspect two files. ${"p".repeat(12_000)}`);
	unsubscribe();
	assert.ok(abortPromise !== undefined);
	await abortPromise;
	assertAbortedPartialToolCall(h.sessionManager);
	assert.equal(posthorseBoundaries(h.sessionManager).length, 0);

	const summaryOrReply: FauxResponseStep = (
		ctx: TranscriptContext,
		options,
	): AssistantMessage => {
		if (record(options ?? {})["providerSummary"] !== undefined) {
			summaryRequests++;
			return Object.assign(fauxAssistantMessage([]), {
				provider: routedModel.provider,
				api: routedModel.api,
				model: routedModel.id,
				rawStopReason: "compaction",
				providerSummary: {
					provider: routedModel.provider,
					api: routedModel.api,
					model: routedModel.id,
					block,
				},
			});
		}
		assert.ok(ctx.messages.some((msg) => textOf(msg).includes(RECOVERY_RECORD)));
		return fauxAssistantMessage("Continued with provider summary.");
	};
	h.faux.setResponses([summaryOrReply, summaryOrReply]);
	await h.session.prompt(`NEXT_AFTER_PROVIDER_SUMMARY_ABORT ${"n".repeat(12_000)}`);

	assert.equal(summaryRequests, 1, `${mode} provider summary must be requested`);
	const boundaries = posthorseBoundaries(h.sessionManager);
	assert.equal(boundaries.length, 1);
	const boundary = requireValue(boundaries[0]);
	assert.equal(boundary.firstKeptEntryId, keptAssistant);
	assert.deepEqual(record(record(boundary)["providerSummary"])["block"], block);

	const postRollover = requireValue(
		requests.find((messages) => messages.some((msg) => textOf(msg).includes(RECOVERY_RECORD))),
	);
	assertCleanProviderTranscript(postRollover, routedModel);
	assert.ok(postRollover.some((msg) => textOf(msg).includes("RETAINED_ASSISTANT_REPLY")));
	assert.ok(postRollover.some((msg) => textOf(msg).includes("RETAINED_USER_REQUEST")));
}

for (const mode of ["prefix", "window"] as const) {
	await test(`provider summary (${mode}) preserves recent context after toolcall_delta abort`, async (t) => {
		await runProviderSummaryAbortCheck(t, mode);
	});
}

await test("keepRecentTokens=1 preserves the interrupted prompt when Pi rewinds prepared cut to zero-message window guidance", async (t) => {
	for (const variant of ["abort-delta", "stream-error", "think-only-length"] as const) {
		const h = await fixture(t, {
			contextWindow: 200_000,
			reserveTokens: 32_000,
			keepRecentTokens: 1,
			tokenSize: { min: 1, max: 1 },
			extension: (pi) => registerInspectTool(pi),
		});
		const model = h.faux.getModel();
		seedNearThreshold(h.sessionManager, model);
		h.session.refreshContext();

		let abortPromise: Promise<void> | undefined;
		const unsub =
			variant === "abort-delta"
				? h.session.subscribe((event) => {
						if (
							abortPromise === undefined &&
							event.type === "message_update" &&
							event.assistantMessageEvent.type === "toolcall_delta"
						) {
							abortPromise = h.session.abort();
						}
					})
				: () => {};

		if (variant === "abort-delta") {
			h.faux.setResponses([
				toolTurn(
					fauxToolCall("inspect", {
						path: "alpha.ts",
						note: "first call with multi-chunk streaming arguments",
					}),
					fauxToolCall("inspect", { path: "beta.ts", note: "second call" }),
				),
			]);
		} else if (variant === "stream-error") {
			h.faux.setResponses([
				{
					...fauxAssistantMessage([fauxToolCall("inspect", { path: "partial.ts" })], {
						stopReason: "error",
						errorMessage: "upstream stream reset",
					}),
					provider: model.provider,
					model: model.id,
					api: model.api,
				},
			]);
		} else {
			h.faux.setResponses([
				{
					...fauxAssistantMessage([{ type: "thinking", thinking: "t".repeat(12_000) }], {
						stopReason: "length",
					}),
					provider: model.provider,
					model: model.id,
					api: model.api,
				},
			]);
		}

		await h.session.prompt(`ABORT_PROMPT ${"x".repeat(80_000)}`);
		unsub();
		if (abortPromise !== undefined) {
			await abortPromise;
		}
		const abortPromptId = requireValue(
			h.sessionManager
				.getBranch()
				.find(
					(entry) =>
						entry.type === "message" &&
						textOf(entry.message).startsWith("ABORT_PROMPT"),
				),
		).id;

		let delivered: TranscriptMessages | undefined;
		h.faux.setResponses([
			(ctx) => {
				delivered = structuredClone(ctx.messages);
				return fauxAssistantMessage("Continued after rollover.");
			},
		]);
		await h.session.prompt("Continue with the previous findings.");

		const boundaries = posthorseBoundaries(h.sessionManager);
		assert.equal(boundaries.length, 1, `${variant}: single threshold rollover`);
		const boundary = requireValue(boundaries[0]);
		assert.equal(
			boundary.firstKeptEntryId,
			abortPromptId,
			`${variant}: guidance rewind must not drop ABORT_PROMPT to posthorse-boundary`,
		);
		assert.ok(delivered !== undefined);
		assertCleanProviderTranscript(delivered, model);
		assert.ok(delivered.some((msg) => textOf(msg).includes("ABORT_PROMPT")));
		assert.ok(!delivered.some((msg) => textOf(msg) === "[Retained pre-rollover tail]"));
		assert.match(boundary.summary, /DISCARDED_OLD_PROMPT/);
		assert.doesNotMatch(boundary.summary, /ABORT_PROMPT/);
	}
});

await test("oversize aborted and errored partial tool calls do not evict earlier valid tool pairs", async (t) => {
	// 1. Real toolcall_delta abort with >= 80k partial args
	{
		const h = await fixture(t, {
			contextWindow: 100_000,
			reserveTokens: 16_384,
			keepRecentTokens: 15_000,
			tokenSize: { min: 1, max: 1 },
			extension: (pi) => registerInspectTool(pi),
		});
		const model = h.faux.getModel();
		h.sessionManager.appendMessage({
			role: "user",
			content: `OLD_DISCARD ${"o".repeat(260_000)}`,
			timestamp: 1,
		});
		const validCallId = h.sessionManager.appendMessage({
			...fauxAssistantMessage(
				[{ ...fauxToolCall("inspect", { path: "valid.ts" }), id: "valid_1" }],
				{ stopReason: "toolUse" },
			),
			provider: model.provider,
			model: model.id,
			api: model.api,
		});
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "valid_1",
			toolName: "inspect",
			isError: false,
			content: [{ type: "text", text: "VALID_TOOL_EVIDENCE" }],
			timestamp: 2,
		});
		h.sessionManager.appendMessage({
			role: "user",
			content: "RECENT_TASK_ASK",
			timestamp: 3,
		});
		h.session.refreshContext();

		h.faux.setResponses([
			fauxAssistantMessage(
				[
					{
						...fauxToolCall("inspect", {
							path: "big.ts",
							payload: "p".repeat(100_000),
						}),
						id: "abort_1",
					},
				],
				{ stopReason: "toolUse" },
			),
		]);
		let abortPromise: Promise<void> | undefined;
		const unsub = h.session.subscribe((event) => {
			if (
				abortPromise === undefined &&
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "toolcall_delta"
			) {
				const tc = event.assistantMessageEvent.partial.content.find(
					(block) => block.type === "toolCall",
				);
				if (tc !== undefined && JSON.stringify(tc.arguments).length >= 80_000) {
					abortPromise = h.session.abort();
				}
			}
		});
		await h.session.prompt("RUN_BIG_CALL");
		unsub();
		assert.ok(abortPromise !== undefined);
		await abortPromise;

		let delivered: TranscriptMessages | undefined;
		h.faux.setResponses([
			(ctx) => {
				delivered = structuredClone(ctx.messages);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("SMALL_FOLLOWUP");

		const boundaries = posthorseBoundaries(h.sessionManager);
		if (boundaries.length > 0) {
			assert.equal(requireValue(boundaries[0]).firstKeptEntryId, validCallId);
		}
		assert.ok(delivered !== undefined);
		assertCleanProviderTranscript(delivered, model);
		assert.ok(
			delivered.some(
				(msg) =>
					msg.role === "assistant" &&
					msg.content.some(
						(block) => block.type === "toolCall" && block.id === "valid_1",
					),
			),
			"valid tool pair must survive oversize aborted partial args",
		);
		assert.ok(delivered.some((msg) => textOf(msg).includes("RECENT_TASK_ASK")));
	}

	// 2. Oversize aborted/errored partial args (~45k tok) exceeding boundedTail ceiling
	for (const stopReason of ["aborted", "error"] as const) {
		const h = await fixture(t, {
			contextWindow: 100_000,
			reserveTokens: 16_384,
			keepRecentTokens: 20_000,
			extension: (pi) => registerInspectTool(pi),
		});
		const model = h.faux.getModel();
		h.sessionManager.appendMessage({
			role: "user",
			content: `OLD ${"o".repeat(200_000)}`,
			timestamp: 1,
		});
		const validCallId = h.sessionManager.appendMessage({
			...fauxAssistantMessage(
				[{ ...fauxToolCall("inspect", { path: "valid.ts" }), id: "valid_1" }],
				{ stopReason: "toolUse" },
			),
			provider: model.provider,
			model: model.id,
			api: model.api,
		});
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "valid_1",
			toolName: "inspect",
			isError: false,
			content: [{ type: "text", text: "VALID_EVIDENCE" }],
			timestamp: 2,
		});
		h.sessionManager.appendMessage({
			...fauxAssistantMessage(
				[
					{
						...fauxToolCall("inspect", {
							path: "huge.ts",
							payload: "p".repeat(180_000),
						}),
						id: "huge_partial",
					},
				],
				{ stopReason, errorMessage: stopReason },
			),
			provider: model.provider,
			model: model.id,
			api: model.api,
		});
		h.sessionManager.appendMessage({
			role: "user",
			content: "SMALL_USER",
			timestamp: 3,
		});
		h.session.refreshContext();

		let delivered: TranscriptMessages | undefined;
		h.faux.setResponses([
			(ctx) => {
				delivered = structuredClone(ctx.messages);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("NEXT");

		const boundaries = posthorseBoundaries(h.sessionManager);
		assert.equal(boundaries.length, 1, `${stopReason}: threshold rollover`);
		assert.equal(requireValue(boundaries[0]).firstKeptEntryId, validCallId);
		assert.ok(delivered !== undefined);
		assertCleanProviderTranscript(delivered, model);
		assert.ok(
			delivered.some(
				(msg) =>
					msg.role === "assistant" &&
					msg.content.some(
						(block) => block.type === "toolCall" && block.id === "valid_1",
					),
			),
			`${stopReason}: valid tool pair must survive 45k phantom args`,
		);
	}
});
