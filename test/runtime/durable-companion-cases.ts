import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	AgentDoc,
	CompactionEntry,
	GenerationTask,
	Harness,
	MemoryStorage,
	createRegistry,
	defineExtension,
	hook,
	type CompactionHooks,
	type CompactionSettings,
	type GenerationHooks,
	type TaskId,
} from "@earendil-works/pi-durable";
import {
	AUTO_HANDOFF_PREFIX,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
} from "../../src/core-contracts.ts";
import {
	createPosthorseSoftReminder,
	POSTHORSE_SOFT_REMINDER_TEXT,
} from "../../src/durable/index.ts";
import {
	makeModels,
	makeHarness,
	allEntries,
	makeExtension,
	makeSummarySupportedExtension,
	hasBeforeRequest,
} from "./durable-test-helpers.ts";

await test("beforeRequest preserves Posthorse recovery record alongside providerSummary compactions without touching steering", async () => {
	const { faux, models } = makeModels(16_000);
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 2_000,
		keepRecentTokens: 80,
		backgroundTokens: 0,
	};
	const extension = makeExtension({ compaction, models });
	const beforeRequestReg = extension.hooks?.find(
		(entry) => entry.task === GenerationTask.definition.name,
	);
	assert.ok(beforeRequestReg);
	if (!hasBeforeRequest(beforeRequestReg.handlers)) {
		throw new Error("expected beforeRequest handler");
	}
	const beforeRequestHandler = beforeRequestReg.handlers.beforeRequest;

	let onLiveBeforeRequest:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	const spy = defineExtension({
		name: "capture-api",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					await onLiveBeforeRequest?.(api);
				},
			}),
		],
	});
	const harness = await makeHarness(new MemoryStorage(), [extension, spy], models, compaction);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "plan.md", content: "keep this plan" },
						{ id: "ps-note" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("recorded note"),
		]);
		const first = await root.submit(
			{ type: "input", content: "OWNER_INTENT_BEFORE_PROVIDER_SUMMARY" },
			BACKGROUND_CONTEXT,
		);
		await first.wait(BACKGROUND_CONTEXT);

		// Commit a retained entry and a providerSummary-only threshold CompactionEntry (no model field).
		const retainedEntry = await root.commit(async (tx) => {
			return tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "RETAINED_TAIL_MESSAGE" }],
						timestamp: 2_000,
					},
				],
			});
		}, BACKGROUND_CONTEXT);
		const payload = {
			provider: "openai",
			api: "openai-responses",
			model: "faux-1",
			scope: "window",
			outputTokens: 30,
			timestamp: 2_500,
			block: { type: "compaction", encrypted_content: "opaque-window-block" },
		};
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: retainedEntry.id,
				data: {
					reason: "threshold",
					providerSummary: [
						{
							type: "providerSummary",
							provider: "openai-responses",
							mode: "window",
							boundaryEntry: retainedEntry.id,
							payload,
							leadingDeclarations: [],
						},
					],
				},
			});
		}, BACKGROUND_CONTEXT);

		// Run checks inside a live GenerationTask.beforeRequest invocation so HookApi is active.
		let ranWindowChecks = false;
		onLiveBeforeRequest = async (liveApi) => {
			if (ranWindowChecks) {
				return;
			}
			ranWindowChecks = true;
			// 1. Steering request (no leading system message) must be left untouched.
			const steerMessages: Message[] = [
				{ role: "user", content: [{ type: "text", text: "steer" }], timestamp: 3_000 },
			];
			assert.equal(
				await beforeRequestHandler(
					{ messages: steerMessages },
					liveApi,
					BACKGROUND_CONTEXT,
				),
				undefined,
			);

			// 2. Window-mode providerSummary replay gets Posthorse recovery record right after providerSummaryBoundary.
			const leadSystem: Message = { role: "system", content: "", timestamp: 2_500 };
			Reflect.set(leadSystem, "providerSummary", payload);
			const boundarySystem: Message = { role: "system", content: "", timestamp: 2_500 };
			Reflect.set(boundarySystem, "providerSummaryBoundary", true);
			const windowMessages: Message[] = [
				leadSystem,
				{
					role: "user",
					content: [{ type: "text", text: "RETAINED_TAIL_MESSAGE" }],
					timestamp: 2_000,
				},
				boundarySystem,
				{
					role: "user",
					content: [{ type: "text", text: "NEW_TURN_INPUT" }],
					timestamp: 3_000,
				},
			];
			const firstInjected = await beforeRequestHandler(
				{ messages: windowMessages },
				liveApi,
				BACKGROUND_CONTEXT,
			);
			assert.ok(firstInjected !== undefined);
			assert.equal(firstInjected.messages.length, 5);
			const injectedMsg = firstInjected.messages[3];
			assert.equal(injectedMsg?.role, "user");
			const injectedText = JSON.stringify(injectedMsg.content);
			assert.ok(injectedText.includes(AUTO_HANDOFF_PREFIX), injectedText);
			assert.ok(injectedText.includes("OWNER_INTENT_BEFORE_PROVIDER_SUMMARY"), injectedText);
			assert.ok(injectedText.includes("plan.md"), injectedText);
			assert.equal(
				JSON.stringify(firstInjected.messages[4]?.content).includes("NEW_TURN_INPUT"),
				true,
			);

			// Second call in the same compaction epoch must reuse identical bytes (cache-stable).
			const secondInjected = await beforeRequestHandler(
				{ messages: windowMessages },
				liveApi,
				BACKGROUND_CONTEXT,
			);
			assert.deepEqual(secondInjected?.messages[3], injectedMsg);

			// 2b. Tool exchange spanning the boundary (assistant toolCall before providerSummaryBoundary,
			//     toolResult immediately after it): synthetic user recovery MUST NOT split toolCall/toolResult!
			const splitToolMessages: Message[] = [
				leadSystem,
				fauxAssistantMessage([fauxToolCall("read", { path: "src/a.ts" }, { id: "tc-1" })], {
					stopReason: "toolUse",
				}),
				boundarySystem,
				{
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: 2_600,
				},
				{
					role: "user",
					content: [{ type: "text", text: "AFTER_TOOL_RESULT_TURN" }],
					timestamp: 3_000,
				},
			];
			const splitInjected = await beforeRequestHandler(
				{ messages: splitToolMessages },
				liveApi,
				BACKGROUND_CONTEXT,
			);
			assert.ok(splitInjected !== undefined);
			assert.equal(splitInjected.messages.length, 6);
			// Index 3 must stay the toolResult (adjacent to boundary/toolCall), recovery at index 4, next user at index 5!
			assert.equal(splitInjected.messages[3]?.role, "toolResult");
			assert.equal(splitInjected.messages[4]?.role, "user");
			assert.ok(
				JSON.stringify(splitInjected.messages[4].content).includes(AUTO_HANDOFF_PREFIX),
			);
			assert.ok(
				JSON.stringify(splitInjected.messages[5]?.content).includes(
					"AFTER_TOOL_RESULT_TURN",
				),
			);

			// Also verify native-fallback path (no providerSummaryBoundary) never splits toolCall/toolResult
			// when retainedNonSystemCount lands between assistant(toolCall) and its toolResult.
			const nativeSplitMessages: Message[] = [
				{ role: "system", content: "", timestamp: 2_500 },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `${DURABLE_SUMMARY_PREFIX}Native summary${DURABLE_SUMMARY_SUFFIX}`,
						},
					],
					timestamp: 2_500,
				},
				fauxAssistantMessage([fauxToolCall("read", { path: "src/a.ts" }, { id: "tc-2" })], {
					stopReason: "toolUse",
				}),
				{
					role: "toolResult",
					toolCallId: "tc-2",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: 2_600,
				},
			];
			const nativeSplitInjected = await beforeRequestHandler(
				{ messages: nativeSplitMessages },
				liveApi,
				BACKGROUND_CONTEXT,
			);
			assert.ok(nativeSplitInjected !== undefined);
			assert.equal(nativeSplitInjected.messages.length, 5);
			assert.equal(nativeSplitInjected.messages[2]?.role, "assistant");
			assert.equal(nativeSplitInjected.messages[3]?.role, "toolResult");
			assert.equal(nativeSplitInjected.messages[4]?.role, "user");
			assert.ok(
				JSON.stringify(nativeSplitInjected.messages[4].content).includes(
					AUTO_HANDOFF_PREFIX,
				),
			);
		};
		faux.setResponses([fauxAssistantMessage("window turn done")]);
		const windowTurn = await root.submit(
			{ type: "input", content: "trigger live hook for window check" },
			BACKGROUND_CONTEXT,
		);
		await windowTurn.wait(BACKGROUND_CONTEXT);
		assert.equal(ranWindowChecks, true);

		// 3. Second rollover with provider-summary-failure -> native text fallback (no providerSummary stored on head2,
		//    generic DURABLE_SUMMARY_PREFIX in head2.model):
		//    - Must inject Posthorse companion recovery live.
		//    - Must walk back through rollover #1's retained tail (retainedEntry + tool touches/errors) that is now
		//      leaving active context for the first time, plus entries between rollover #1 and rollover #2.
		//    - Must NOT leak entries already compacted before rollover #1 (OWNER_INTENT_BEFORE_PROVIDER_SUMMARY).
		onLiveBeforeRequest = undefined;
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "ROLLOVER_1_RETAINED_TAIL_INTENT" }],
						timestamp: 3_100,
					},
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [
							fauxToolCall(
								"edit",
								{ path: "src/retained-tail-target.ts" },
								{ id: "rt-edit" },
							),
							fauxToolCall("bash", { command: "npm test" }, { id: "rt-bash" }),
						],
						api: "faux",
						provider: "faux",
						model: "faux-1",
						usage: {
							input: 10,
							output: 10,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 20,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: 3_110,
					},
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [
					{
						role: "toolResult",
						toolCallId: "rt-edit",
						toolName: "edit",
						content: [{ type: "text", text: "updated" }],
						isError: false,
						timestamp: 3_120,
					},
					{
						role: "toolResult",
						toolCallId: "rt-bash",
						toolName: "bash",
						content: [{ type: "text", text: "RETAINED_TAIL_FAILURE: checksum error" }],
						isError: true,
						timestamp: 3_121,
					},
				],
			});
		}, BACKGROUND_CONTEXT);
		// Commit rollover #1 keeping the new retained-tail entries alive, then an entry between rollovers,
		// then rollover #2 (native text fallback) cutting past both rollover #1's retained tail and the new turn.
		const entriesBeforeR1 = await allEntries(root);
		const r1RetainedStart = entriesBeforeR1.find(
			(entry) =>
				entry.kind === "pi.user" &&
				JSON.stringify(entry.model).includes("ROLLOVER_1_RETAINED_TAIL_INTENT"),
		);
		assert.ok(r1RetainedStart !== undefined);
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: r1RetainedStart.id,
				data: {
					reason: "threshold",
					providerSummary: [
						{
							type: "providerSummary",
							provider: "openai-responses",
							mode: "window",
							boundaryEntry: r1RetainedStart.id,
							payload,
							leadingDeclarations: [],
						},
					],
				},
			});
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "BETWEEN_ROLLOVERS_OWNER_INTENT" }],
						timestamp: 3_500,
					},
				],
			});
			const secondRetained = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "ROLLOVER_2_KEPT_TAIL" }],
						timestamp: 3_800,
					},
				],
			});
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: secondRetained.id,
				model: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `${DURABLE_SUMMARY_PREFIX}Generic native fallback summary${DURABLE_SUMMARY_SUFFIX}`,
							},
						],
						timestamp: 4_000,
					},
				],
				data: { reason: "threshold" },
			});
		}, BACKGROUND_CONTEXT);
		let liveFallbackMessages: readonly Message[] | undefined;
		faux.setResponses([
			(context: TranscriptContext) => {
				liveFallbackMessages = context.messages;
				return fauxAssistantMessage("ack after fallback");
			},
		]);
		const fallbackTurn = await root.submit(
			{ type: "input", content: "NEW_TURN_AFTER_FALLBACK" },
			BACKGROUND_CONTEXT,
		);
		await fallbackTurn.wait(BACKGROUND_CONTEXT);
		assert.ok(liveFallbackMessages !== undefined);
		const companion = liveFallbackMessages.find(
			(message) =>
				message.role === "user" &&
				JSON.stringify(message.content).includes(AUTO_HANDOFF_PREFIX),
		);
		assert.ok(companion !== undefined, "expected companion recovery on native fallback");
		const fallbackText = JSON.stringify(companion.content);
		assert.ok(fallbackText.includes("ROLLOVER_1_RETAINED_TAIL_INTENT"), fallbackText);
		assert.ok(fallbackText.includes("src/retained-tail-target.ts"), fallbackText);
		assert.ok(fallbackText.includes("RETAINED_TAIL_FAILURE: checksum error"), fallbackText);
		assert.ok(fallbackText.includes("BETWEEN_ROLLOVERS_OWNER_INTENT"), fallbackText);
		assert.ok(fallbackText.includes("plan.md"), fallbackText);
		assert.equal(
			fallbackText.includes("OWNER_INTENT_BEFORE_PROVIDER_SUMMARY"),
			false,
			`must not leak entries compacted before rollover #1:\n${fallbackText}`,
		);
		assert.ok(
			liveFallbackMessages.some(
				(message) =>
					message.role === "user" &&
					JSON.stringify(message.content).includes("Generic native fallback summary"),
			),
		);
		assert.equal(
			JSON.stringify(liveFallbackMessages.at(-1)?.content).includes(
				"NEW_TURN_AFTER_FALLBACK",
			),
			true,
		);

		// 4. Context edits added AFTER the first post-compaction request under the exact same head.id:
		//    - Omitting a compacted entry (BETWEEN_ROLLOVERS_OWNER_INTENT) must invalidate the cached
		//      recovery record so omitted content is NOT reintroduced.
		//    - Omitting the retained entry (ROLLOVER_2_KEPT_TAIL) must recompute retainedNonSystemCount
		//      so the recovery message stays BEFORE fresh post-compaction input (NEW_TURN_AFTER_FALLBACK).
		const entriesAfterFallback = await allEntries(root);
		const betweenEntry = entriesAfterFallback.find(
			(entry) =>
				entry.kind === "pi.user" &&
				JSON.stringify(entry.model).includes("BETWEEN_ROLLOVERS_OWNER_INTENT"),
		);
		const keptTailEntry = entriesAfterFallback.find(
			(entry) =>
				entry.kind === "pi.user" &&
				JSON.stringify(entry.model).includes("ROLLOVER_2_KEPT_TAIL"),
		);
		assert.ok(betweenEntry !== undefined && keptTailEntry !== undefined);
		const editSub = await root.submit(
			{
				type: "write",
				entry: {
					kind: "pi.user",
					edits: [
						{ target: betweenEntry.id, action: "omit" },
						{ target: keptTailEntry.id, action: "omit" },
					],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await editSub.wait(BACKGROUND_CONTEXT);
		let liveAfterEditMessages: readonly Message[] | undefined;
		faux.setResponses([
			(context: TranscriptContext) => {
				liveAfterEditMessages = context.messages;
				return fauxAssistantMessage("ack after context edit");
			},
		]);
		const afterEditTurn = await root.submit(
			{ type: "input", content: "FRESH_TURN_AFTER_CONTEXT_EDIT" },
			BACKGROUND_CONTEXT,
		);
		await afterEditTurn.wait(BACKGROUND_CONTEXT);
		assert.ok(liveAfterEditMessages !== undefined);
		const companionIdx = liveAfterEditMessages.findIndex(
			(message) =>
				message.role === "user" &&
				JSON.stringify(message.content).includes(AUTO_HANDOFF_PREFIX),
		);
		const firstPostCompactionTurnIdx = liveAfterEditMessages.findIndex(
			(message) =>
				message.role === "user" &&
				JSON.stringify(message.content).includes("NEW_TURN_AFTER_FALLBACK"),
		);
		assert.ok(companionIdx >= 0, "expected companion recovery after context edit");
		assert.ok(
			firstPostCompactionTurnIdx > companionIdx,
			`expected companion recovery (${companionIdx}) BEFORE first post-compaction turn (${firstPostCompactionTurnIdx}) after retained tail omission`,
		);
		const editedCompanionText = JSON.stringify(liveAfterEditMessages[companionIdx]?.content);
		assert.ok(
			editedCompanionText.includes("ROLLOVER_1_RETAINED_TAIL_INTENT"),
			editedCompanionText,
		);
		assert.equal(
			editedCompanionText.includes("BETWEEN_ROLLOVERS_OWNER_INTENT"),
			false,
			`omitted compacted entry must not be reintroduced from cache:\n${editedCompanionText}`,
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("beforeRequest companion recovery scans incrementally from lastScannedEntryId without rereading earlier pages", async () => {
	const { faux, models } = makeModels(16_000);
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 2_000,
		keepRecentTokens: 80,
		backgroundTokens: 0,
	};
	const extension = makeExtension({ compaction, models });
	const beforeRequestReg = extension.hooks?.find(
		(entry) => entry.task === GenerationTask.definition.name,
	);
	assert.ok(beforeRequestReg);
	if (!hasBeforeRequest(beforeRequestReg.handlers)) {
		throw new Error("expected beforeRequest handler");
	}
	const beforeRequestHandler = beforeRequestReg.handlers.beforeRequest;

	let onLiveHook:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	const spy = defineExtension({
		name: "incremental-scan-spy",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					await onLiveHook?.(api);
				},
			}),
		],
	});
	const harness = await makeHarness(new MemoryStorage(), [spy], models, compaction);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		const compactedUser = await root.commit(async (tx) => {
			return tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "INCREMENTAL_COMPACTED_GOAL" }],
						timestamp: 1_000,
					},
				],
			});
		}, BACKGROUND_CONTEXT);
		const keptTail = await root.commit(async (tx) => {
			return tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "INCREMENTAL_KEPT_TAIL" }],
						timestamp: 1_500,
					},
				],
			});
		}, BACKGROUND_CONTEXT);
		const headEntry = await root.commit(async (tx) => {
			return tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: keptTail.id,
				model: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `${DURABLE_SUMMARY_PREFIX}Native fallback summary${DURABLE_SUMMARY_SUFFIX}`,
							},
						],
						timestamp: 2_000,
					},
				],
				data: { reason: "threshold" },
			});
		}, BACKGROUND_CONTEXT);

		// Append 150 post-compaction entries (> 128 SCAN_PAGE_SIZE) so a full scan requires >= 2 pages.
		await root.commit(async (tx) => {
			for (let index = 0; index < 150; index++) {
				await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: `post-compaction filler ${index}` }],
							timestamp: 2_100 + index,
						},
					],
				});
			}
		}, BACKGROUND_CONTEXT);

		const requestMessages: Message[] = [
			{ role: "system", content: "", timestamp: 2_000 },
			{
				role: "user",
				content: [
					{
						type: "text",
						text: `${DURABLE_SUMMARY_PREFIX}Native fallback summary${DURABLE_SUMMARY_SUFFIX}`,
					},
				],
				timestamp: 2_000,
			},
			{
				role: "user",
				content: [{ type: "text", text: "INCREMENTAL_KEPT_TAIL" }],
				timestamp: 1_500,
			},
			{
				role: "user",
				content: [{ type: "text", text: "LATEST_REQUEST_TURN" }],
				timestamp: 5_000,
			},
		];

		const runInstrumented = async (
			liveApi: Parameters<CompactionHooks["beforeCompact"]>[1],
		) => {
			let entriesCalls = 0;
			const seenIds: number[] = [];
			const wrappedApi = {
				...liveApi,
				async entries(
					filter: Parameters<typeof liveApi.entries>[0],
					limit: Parameters<typeof liveApi.entries>[1],
					cursor: Parameters<typeof liveApi.entries>[2],
					ctx: Parameters<typeof liveApi.entries>[3],
				) {
					entriesCalls += 1;
					const page = await liveApi.entries(filter, limit, cursor, ctx);
					for (const item of page.items) {
						seenIds.push(item.id);
					}
					return page;
				},
			};
			const result = await beforeRequestHandler(
				{ messages: requestMessages },
				wrappedApi,
				BACKGROUND_CONTEXT,
			);
			return { result, entriesCalls, seenIds };
		};

		// Cold call 1: scans full multi-page prefix back to headEntry.
		let call1Result: Awaited<ReturnType<typeof runInstrumented>> | undefined;
		onLiveHook = async (liveApi) => {
			if (call1Result === undefined) {
				call1Result = await runInstrumented(liveApi);
			}
		};
		faux.setResponses([fauxAssistantMessage("turn 1 done")]);
		const t1 = await root.submit(
			{ type: "input", content: "trigger cold" },
			BACKGROUND_CONTEXT,
		);
		await t1.wait(BACKGROUND_CONTEXT);
		assert.ok(call1Result !== undefined);
		assert.ok(
			call1Result.entriesCalls >= 2,
			`expected multi-page cold scan, got ${call1Result.entriesCalls}`,
		);
		assert.ok(call1Result.seenIds.includes(headEntry.id));
		const coldCompanion = call1Result.result?.messages[3];
		assert.ok(JSON.stringify(coldCompanion?.content).includes("INCREMENTAL_COMPACTED_GOAL"));

		// Append 2 ordinary entries (no head, no edits); warm call 2 must stop at lastScannedEntryId in 1 small page.
		const tipBeforeCall2 = (await allEntries(root)).at(-1)?.id ?? 0;
		await root.commit(async (tx) => {
			for (let index = 0; index < 2; index++) {
				await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: `delta entry ${index}` }],
							timestamp: 6_000 + index,
						},
					],
				});
			}
		}, BACKGROUND_CONTEXT);

		let call2Result: Awaited<ReturnType<typeof runInstrumented>> | undefined;
		onLiveHook = async (liveApi) => {
			if (call2Result === undefined) {
				call2Result = await runInstrumented(liveApi);
			}
		};
		faux.setResponses([fauxAssistantMessage("turn 2 done")]);
		const t2 = await root.submit(
			{ type: "input", content: "trigger warm" },
			BACKGROUND_CONTEXT,
		);
		await t2.wait(BACKGROUND_CONTEXT);
		assert.ok(call2Result !== undefined);
		assert.equal(
			call2Result.entriesCalls,
			1,
			"warm delta check must issue exactly 1 entries page",
		);
		const minSeenWarm = Math.min(...call2Result.seenIds);
		assert.ok(
			minSeenWarm > headEntry.id && minSeenWarm >= tipBeforeCall2 - 16,
			`warm delta scan must stop at lastScannedEntryId without rereading earlier pages (minSeen=${minSeenWarm}, head=${headEntry.id}, tipBefore=${tipBeforeCall2})`,
		);
		assert.deepEqual(call2Result.result?.messages[3], coldCompanion);

		// Append a context edit omitting compactedUser; call 3 must detect it in the delta and rebuild.
		const editSub = await root.submit(
			{
				type: "write",
				entry: {
					kind: "pi.user",
					edits: [{ target: compactedUser.id, action: "omit" }],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await editSub.wait(BACKGROUND_CONTEXT);

		let call3Result: Awaited<ReturnType<typeof runInstrumented>> | undefined;
		onLiveHook = async (liveApi) => {
			if (call3Result === undefined) {
				call3Result = await runInstrumented(liveApi);
			}
		};
		faux.setResponses([fauxAssistantMessage("turn 3 done")]);
		const t3 = await root.submit(
			{ type: "input", content: "trigger edit" },
			BACKGROUND_CONTEXT,
		);
		await t3.wait(BACKGROUND_CONTEXT);
		assert.ok(call3Result !== undefined);
		const afterEditCompanion = call3Result.result?.messages[3];
		assert.ok(JSON.stringify(afterEditCompanion?.content).includes(AUTO_HANDOFF_PREFIX));
		assert.equal(
			JSON.stringify(afterEditCompanion?.content).includes("INCREMENTAL_COMPACTED_GOAL"),
			false,
			"delta scan must detect new context edit and omit edited entry",
		);

		// User pasting AUTO_HANDOFF_PREFIX in a normal message must NOT suppress companion recovery:
		// detection must come solely from the compaction head entry itself.
		const spoofedMessages: Message[] = [
			...requestMessages.slice(0, 3),
			{
				role: "user",
				content: [{ type: "text", text: `User quote: ${AUTO_HANDOFF_PREFIX}` }],
				timestamp: 7_000,
			},
		];
		let spoofedResult: { readonly messages: readonly Message[] } | undefined;
		onLiveHook = async (liveApi) => {
			if (spoofedResult === undefined) {
				spoofedResult = await beforeRequestHandler(
					{ messages: spoofedMessages },
					liveApi,
					BACKGROUND_CONTEXT,
				);
			}
		};
		faux.setResponses([fauxAssistantMessage("turn 4 done")]);
		const t4 = await root.submit(
			{ type: "input", content: "trigger spoof check" },
			BACKGROUND_CONTEXT,
		);
		await t4.wait(BACKGROUND_CONTEXT);
		assert.ok(
			spoofedResult !== undefined,
			"user-pasted AUTO_HANDOFF_PREFIX must not suppress recovery",
		);
		assert.equal(spoofedResult.messages.length, spoofedMessages.length + 1);
		assert.ok(JSON.stringify(spoofedResult.messages[3]?.content).includes(AUTO_HANDOFF_PREFIX));

		// Toggling Notes/History availability mid-window under the same head.id must invalidate
		// the cached recovery text via compositionFingerprint and re-render tool pointers cleanly.
		let toggledResult: { readonly messages: readonly Message[] } | undefined;
		onLiveHook = async (liveApi) => {
			if (toggledResult === undefined) {
				const withToolsApi = {
					...liveApi,
					async agent(ctx: Parameters<typeof liveApi.agent>[0]) {
						const current = await liveApi.agent(ctx);
						return { ...current, tools: extension.tools ?? [] };
					},
				};
				toggledResult = await beforeRequestHandler(
					{ messages: requestMessages },
					withToolsApi,
					BACKGROUND_CONTEXT,
				);
			}
		};
		faux.setResponses([fauxAssistantMessage("turn 5 done")]);
		const t5 = await root.submit(
			{ type: "input", content: "trigger composition toggle" },
			BACKGROUND_CONTEXT,
		);
		await t5.wait(BACKGROUND_CONTEXT);
		assert.ok(toggledResult !== undefined);
		const beforeToggleText = JSON.stringify(spoofedResult.messages[3]?.content);
		const afterToggleText = JSON.stringify(toggledResult.messages[3]?.content);
		assert.ok(beforeToggleText.includes("unavailable in this composition"), beforeToggleText);
		assert.ok(
			afterToggleText.includes("use notes (list/read)") &&
				afterToggleText.includes("use history (search/read)"),
			`expected re-rendered recovery pointers after toggling Notes/History mid-window, got:\n${afterToggleText}`,
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("beforeRequest companion recovery reuses already-read edits and drops orphan toolResults after omitted toolCalls", async () => {
	const { faux, models } = makeModels(16_000);
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 2_000,
		keepRecentTokens: 80,
		backgroundTokens: 0,
	};
	const extension = makeExtension({ compaction, models });
	const beforeRequestReg = extension.hooks?.find(
		(entry) => entry.task === GenerationTask.definition.name,
	);
	assert.ok(beforeRequestReg && hasBeforeRequest(beforeRequestReg.handlers));
	const beforeRequestHandler = beforeRequestReg.handlers.beforeRequest;
	let onHook:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	const spy = defineExtension({
		name: "orphan-and-no-ascending-spy",
		tools: extension.tools ?? [],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					await onHook?.(api);
				},
			}),
		],
	});
	const harness = await makeHarness(new MemoryStorage(), [spy], models, compaction);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		const { omittedAssistantId, omittedSecretUserId } = await root.commit(async (tx) => {
			const secretUser = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "POST_HEAD_OMITTED_SECRET_USER" }],
						timestamp: 1_000,
					},
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "SURVIVING_GOAL_AFTER_ORPHAN_DROP" }],
						timestamp: 1_050,
					},
				],
			});
			const omittedAssistant = await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage(
						[
							fauxToolCall("bash", { command: "secret-cmd" }, { id: "orph-err" }),
							fauxToolCall("codemode", { code: "edit secret" }, { id: "orph-file" }),
						],
						{ stopReason: "toolUse" },
					),
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [
					{
						role: "toolResult",
						toolCallId: "orph-err",
						toolName: "bash",
						content: [{ type: "text", text: "ORPHAN_SECRET_FAILURE: leak" }],
						isError: true,
						timestamp: 1_100,
					},
					{
						role: "toolResult",
						toolCallId: "orph-file",
						toolName: "codemode",
						content: [{ type: "text", text: "ok" }],
						isError: false,
						details: {
							calls: [
								{
									name: "edit",
									status: "ok",
									subject: { path: "src/orphan-secret-file.ts" },
								},
							],
						},
						timestamp: 1_101,
					},
				],
			});
			const kept = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "kept-tail" }],
						timestamp: 1_500,
					},
				],
			});
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: kept.id,
				model: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `${DURABLE_SUMMARY_PREFIX}Native fallback${DURABLE_SUMMARY_SUFFIX}`,
							},
						],
						timestamp: 2_000,
					},
				],
				data: { reason: "threshold" },
			});
			return {
				omittedAssistantId: omittedAssistant.id,
				omittedSecretUserId: secretUser.id,
			};
		}, BACKGROUND_CONTEXT);

		// Append post-head ContextEdits omitting BOTH the assistant toolCall entry and the secret user entry.
		const editSub = await root.submit(
			{
				type: "write",
				entry: {
					kind: "pi.user",
					edits: [
						{ target: omittedAssistantId, action: "omit" },
						{ target: omittedSecretUserId, action: "omit" },
					],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await editSub.wait(BACKGROUND_CONTEXT);

		let ascendingCalls = 0;
		let result: { readonly messages: readonly Message[] } | undefined;
		onHook = async (liveApi) => {
			if (result !== undefined) {
				return;
			}
			const wrappedApi = {
				...liveApi,
				entries(
					filter: Parameters<typeof liveApi.entries>[0],
					limit: Parameters<typeof liveApi.entries>[1],
					cursor: Parameters<typeof liveApi.entries>[2],
					ctx: Parameters<typeof liveApi.entries>[3],
				) {
					if (filter.order === "ascending") {
						ascendingCalls += 1;
						throw new Error("unexpected ascending post-cut scan");
					}
					return liveApi.entries(filter, limit, cursor, ctx);
				},
			};
			result = await beforeRequestHandler(
				{
					messages: [
						{ role: "system", content: "", timestamp: 2_000 },
						{
							role: "user",
							content: [
								{
									type: "text",
									text: `${DURABLE_SUMMARY_PREFIX}Native fallback${DURABLE_SUMMARY_SUFFIX}`,
								},
							],
							timestamp: 2_000,
						},
						{
							role: "user",
							content: [{ type: "text", text: "kept-tail" }],
							timestamp: 1_500,
						},
					],
				},
				wrappedApi,
				BACKGROUND_CONTEXT,
			);
		};
		faux.setResponses([fauxAssistantMessage("done")]);
		const t = await root.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
		await t.wait(BACKGROUND_CONTEXT);
		assert.equal(
			ascendingCalls,
			0,
			"companion builder must reuse already-read edits without an ascending post-cut scan",
		);
		assert.ok(result !== undefined);
		const recoveryText = JSON.stringify(result.messages[3]?.content);
		assert.ok(recoveryText.includes("SURVIVING_GOAL_AFTER_ORPHAN_DROP"), recoveryText);
		assert.equal(
			recoveryText.includes("POST_HEAD_OMITTED_SECRET_USER"),
			false,
			"post-head omit edit must apply from already-read entries",
		);
		assert.equal(
			recoveryText.includes("ORPHAN_SECRET_FAILURE"),
			false,
			"orphan error toolResult whose assistant toolCall was omitted must be dropped",
		);
		assert.equal(
			recoveryText.includes("src/orphan-secret-file.ts"),
			false,
			"orphan nested file touch whose assistant toolCall was omitted must be dropped",
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("IMP-121: beforeRequest handles omitted-system messages, prefers payload timestamp, and ignores replace edits on provider-summary heads", async () => {
	const { faux, models } = makeModels(16_000);
	const softReminder = createPosthorseSoftReminder({ threshold: 0.9 });
	const policy = {
		enabled: true,
		reserveTokens: 2_000,
		providerSummary: "prefix" as const,
		softReminder,
	};
	const extension = makeSummarySupportedExtension();
	const beforeRequestHook = extension.hooks?.find(
		(registration) => registration.task === GenerationTask.definition.name,
	);
	assert.ok(beforeRequestHook !== undefined && hasBeforeRequest(beforeRequestHook.handlers));
	const beforeRequestHandler = beforeRequestHook.handlers.beforeRequest;

	let lastTaskId: TaskId | undefined;
	let onLiveHook:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	const spy = defineExtension({
		name: "imp121-spy",
		tools: extension.tools ?? [],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					lastTaskId = api.taskId;
					await onLiveHook?.(api);
				},
			}),
		],
	});
	const harness = await makeHarness(new MemoryStorage(), [spy], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([fauxAssistantMessage("seed reply")]);
		const seed = await root.submit({ type: "input", content: "seed" }, BACKGROUND_CONTEXT);
		await seed.wait(BACKGROUND_CONTEXT);
		assert.ok(lastTaskId !== undefined);

		const reminder = softReminder.hook({
			conversationId: root.id,
			taskId: lastTaskId,
			tokens: 13_000,
			threshold: 12_600,
			contextWindow: 16_000,
		});
		const oldDeclTimestamp = 111;
		const payloadTimestamp = 9_876;
		const providerSummaryPayload = {
			provider: "anthropic",
			api: "anthropic-messages",
			model: "claude-sonnet-4-6",
			scope: "prefix" as const,
			block: { type: "compaction", content: "compact summary text" },
			timestamp: payloadTimestamp,
		};
		await root.commit(async (tx) => {
			const u1 = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "IMP121_COMPACTED_GOAL", timestamp: 200 }],
			});
			const u2 = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "IMP121_RETAINED_USER", timestamp: 300 }],
			});
			const comp = await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: u2.id,
				data: {
					reason: "threshold",
					providerSummary: [
						{
							type: "providerSummary",
							provider: "anthropic",
							mode: "prefix",
							boundaryEntry: u1.id,
							leadingDeclarations: [
								{
									role: "system",
									content: "old system",
									timestamp: oldDeclTimestamp,
								},
							],
							payload: providerSummaryPayload,
						},
					],
				},
			});
			// A replace edit targeting the provider-summary head must NOT suppress companion recovery.
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				edits: [
					{
						target: comp.id,
						action: "replace",
						messages: [
							{
								role: "user",
								content: [
									{ type: "text", text: `${AUTO_HANDOFF_PREFIX}\nspoofed` },
								],
								timestamp: 400,
							},
						],
					},
				],
			});
			Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: reminder.key });
			await tx.appendEntry(root.id, reminder.entry);
		}, BACKGROUND_CONTEXT);

		// 1. Omitted-system request with stand-in summary still receives BOTH companion recovery AND pending soft reminder!
		const omittedSystemMessages: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Summary of the earlier conversation:\n\nstand-in" },
				],
				timestamp: 500,
			},
			{
				role: "user",
				content: [{ type: "text", text: "IMP121_RETAINED_USER" }],
				timestamp: 300,
			},
		];
		let omittedResult: Awaited<ReturnType<GenerationHooks["beforeRequest"]>> | undefined;
		onLiveHook = async (liveApi) => {
			if (omittedResult === undefined) {
				const pinnedApi = { ...liveApi, policy };
				omittedResult = await beforeRequestHandler(
					{ messages: omittedSystemMessages },
					pinnedApi,
					BACKGROUND_CONTEXT,
				);
			}
		};
		faux.setResponses([fauxAssistantMessage("after probe")]);
		const probe = await root.submit({ type: "input", content: "probe" }, BACKGROUND_CONTEXT);
		await probe.wait(BACKGROUND_CONTEXT);
		assert.ok(omittedResult !== undefined);
		const joinedOmitted = JSON.stringify(omittedResult.messages);
		assert.ok(joinedOmitted.includes("IMP121_COMPACTED_GOAL"), joinedOmitted);
		assert.ok(joinedOmitted.includes(POSTHORSE_SOFT_REMINDER_TEXT), joinedOmitted);
		const injectedRecovery = omittedResult.messages.find(
			(msg) =>
				msg.role === "user" &&
				JSON.stringify(msg.content).includes("IMP121_COMPACTED_GOAL"),
		);
		assert.ok(injectedRecovery !== undefined);
		assert.equal(
			injectedRecovery.timestamp,
			payloadTimestamp,
			"recoveryTimestamp must prefer payload.timestamp over old leading declaration timestamp",
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("IMP-125: reusing one extension instance across two Harnesses never poisons companion recovery or reminder caches", async () => {
	const { faux: fauxA, models: modelsA } = makeModels(16_000);
	const { faux: fauxB, models: modelsB } = makeModels(16_000);
	const softReminder = createPosthorseSoftReminder({ threshold: 0.9 });
	const policy = {
		enabled: true,
		reserveTokens: 2_000,
		providerSummary: "prefix" as const,
		softReminder,
	};
	const sharedExtension = makeSummarySupportedExtension();
	const beforeRequestHook = sharedExtension.hooks?.find(
		(registration) => registration.task === GenerationTask.definition.name,
	);
	assert.ok(beforeRequestHook !== undefined && hasBeforeRequest(beforeRequestHook.handlers));
	const beforeRequestHandler = beforeRequestHook.handlers.beforeRequest;

	let taskIdA: TaskId | undefined;
	let onHookA:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	let onHookB:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	const spyA = defineExtension({
		name: "imp125-spy-a",
		tools: sharedExtension.tools ?? [],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					taskIdA = api.taskId;
					await onHookA?.(api);
				},
			}),
		],
	});
	const spyB = defineExtension({
		name: "imp125-spy-b",
		tools: sharedExtension.tools ?? [],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					await onHookB?.(api);
				},
			}),
		],
	});
	const harnessA = await makeHarness(new MemoryStorage(), [spyA], modelsA);
	const harnessB = await makeHarness(new MemoryStorage(), [spyB], modelsB);
	try {
		const rootA = await harnessA.root(BACKGROUND_CONTEXT);
		const rootB = await harnessB.root(BACKGROUND_CONTEXT);
		assert.equal(rootA.id, rootB.id, "both Harnesses must share root conversationId=1");
		await rootA.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		await rootB.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		fauxA.setResponses([fauxAssistantMessage("seed A")]);
		fauxB.setResponses([fauxAssistantMessage("seed B")]);
		await (
			await rootA.submit({ type: "input", content: "seed A" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		await (
			await rootB.submit({ type: "input", content: "seed B" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.ok(taskIdA !== undefined);

		const reminderKey = softReminder.hook({
			conversationId: rootA.id,
			taskId: taskIdA,
			tokens: 13_000,
			threshold: 12_600,
			contextWindow: 16_000,
		});

		// Seed Harness A: compacted goal ALPHA_SECRET + consumed reminder.
		await rootA.commit(async (tx) => {
			const u1 = await tx.appendEntry(rootA.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "ALPHA_SECRET_GOAL", timestamp: 100 }],
			});
			const u2 = await tx.appendEntry(rootA.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "kept A", timestamp: 110 }],
			});
			await tx.appendEntry(rootA.id, {
				kind: CompactionEntry.kind,
				head: u2.id,
				data: {
					reason: "threshold",
					providerSummary: [
						{
							type: "providerSummary",
							provider: "anthropic",
							mode: "prefix",
							boundaryEntry: u1.id,
							leadingDeclarations: [],
							payload: {
								provider: "anthropic",
								api: "anthropic-messages",
								model: "claude-sonnet-4-6",
								scope: "prefix",
								block: { type: "compaction", content: "summary A" },
								timestamp: 200,
							},
						},
					],
				},
			});
			Object.assign(await tx.doc(AgentDoc, rootA.id), { softReminderKey: reminderKey.key });
			await tx.appendEntry(rootA.id, reminderKey.entry);
			await tx.appendEntry(rootA.id, {
				kind: "pi.assistant",
				model: [fauxAssistantMessage("consumed reminder A")],
			});
		}, BACKGROUND_CONTEXT);

		// Seed Harness B with MATCHING entry IDs: compacted goal BETA_DISTINCT_GOAL + PENDING reminder!
		await rootB.commit(async (tx) => {
			const u1 = await tx.appendEntry(rootB.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "BETA_DISTINCT_GOAL", timestamp: 100 }],
			});
			const u2 = await tx.appendEntry(rootB.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "kept B", timestamp: 110 }],
			});
			await tx.appendEntry(rootB.id, {
				kind: CompactionEntry.kind,
				head: u2.id,
				data: {
					reason: "threshold",
					providerSummary: [
						{
							type: "providerSummary",
							provider: "anthropic",
							mode: "prefix",
							boundaryEntry: u1.id,
							leadingDeclarations: [],
							payload: {
								provider: "anthropic",
								api: "anthropic-messages",
								model: "claude-sonnet-4-6",
								scope: "prefix",
								block: { type: "compaction", content: "summary B" },
								timestamp: 200,
							},
						},
					],
				},
			});
			Object.assign(await tx.doc(AgentDoc, rootB.id), { softReminderKey: reminderKey.key });
			await tx.appendEntry(rootB.id, reminderKey.entry);
			// Same entry count/tipId as Harness A, but this entry is a user turn so the reminder is STILL PENDING!
			await tx.appendEntry(rootB.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "still waiting for reminder B", timestamp: 250 }],
			});
		}, BACKGROUND_CONTEXT);

		// Use the EXACT SAME stand-in messages on both Harnesses so requestHeadFingerprint matches too,
		// proving entry/head fingerprints alone prevent cross-Harness cache poisoning!
		const sharedMessages: Message[] = [
			{ role: "system", content: "", timestamp: 1 },
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "The earlier conversation was summarized. Its summary is not available to this model.",
					},
				],
				timestamp: 200,
			},
			{ role: "user", content: [{ type: "text", text: "shared kept turn" }], timestamp: 110 },
		];

		// Warm cache on Harness A (injects ALPHA_SECRET_GOAL, caches consumed reminder).
		let resA: Awaited<ReturnType<GenerationHooks["beforeRequest"]>> | undefined;
		onHookA = async (liveApi) => {
			if (resA === undefined) {
				const pinnedApiA = { ...liveApi, policy };
				resA = await beforeRequestHandler(
					{ messages: sharedMessages },
					pinnedApiA,
					BACKGROUND_CONTEXT,
				);
			}
		};
		fauxA.setResponses([fauxAssistantMessage("done A")]);
		await (
			await rootA.submit({ type: "input", content: "probe A" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.ok(resA !== undefined);
		const textA = JSON.stringify(resA.messages);
		assert.ok(textA.includes("ALPHA_SECRET_GOAL"), textA);
		assert.equal(textA.includes(POSTHORSE_SOFT_REMINDER_TEXT), false, textA);

		// Now run on Harness B (same conversationId=1, same headId, same tipId, same softReminderKey, same sharedMessages):
		// must inject BETA_DISTINCT_GOAL (NEVER ALPHA_SECRET_GOAL) AND deliver the pending reminder!
		let resB: Awaited<ReturnType<GenerationHooks["beforeRequest"]>> | undefined;
		onHookB = async (liveApi) => {
			if (resB === undefined) {
				const pinnedApiB = { ...liveApi, policy };
				resB = await beforeRequestHandler(
					{ messages: sharedMessages },
					pinnedApiB,
					BACKGROUND_CONTEXT,
				);
			}
		};
		fauxB.setResponses([fauxAssistantMessage("done B")]);
		await (
			await rootB.submit({ type: "input", content: "probe B" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.ok(resB !== undefined);
		const textB = JSON.stringify(resB.messages);
		assert.equal(textB.includes("ALPHA_SECRET_GOAL"), false, textB);
		assert.ok(textB.includes("BETA_DISTINCT_GOAL"), textB);
		assert.ok(textB.includes(POSTHORSE_SOFT_REMINDER_TEXT), textB);
	} finally {
		await harnessA.close(BACKGROUND_CONTEXT);
		await harnessB.close(BACKGROUND_CONTEXT);
	}
});

await test("IMP-125 regression: fixed-clock Harnesses with identical heads, tips, and continuation text stay isolated via conversation provider identity", async () => {
	const { faux: fauxA, models: modelsA } = makeModels(16_000);
	const { faux: fauxB, models: modelsB } = makeModels(16_000);
	const softReminder = createPosthorseSoftReminder({ threshold: 0.9 });
	const policy = {
		enabled: true,
		reserveTokens: 2_000,
		providerSummary: "prefix" as const,
		softReminder,
	};
	const sharedExtension = makeSummarySupportedExtension();
	const beforeRequestHook = sharedExtension.hooks?.find(
		(registration) => registration.task === GenerationTask.definition.name,
	);
	assert.ok(beforeRequestHook !== undefined && hasBeforeRequest(beforeRequestHook.handlers));
	const beforeRequestHandler = beforeRequestHook.handlers.beforeRequest;

	let taskIdA: TaskId | undefined;
	let onHookA:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	let onHookB:
		| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
		| undefined;
	const spyA = defineExtension({
		name: "imp125-fixed-clock-spy-a",
		tools: sharedExtension.tools ?? [],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					taskIdA = api.taskId;
					await onHookA?.(api);
				},
			}),
		],
	});
	const spyB = defineExtension({
		name: "imp125-fixed-clock-spy-b",
		tools: sharedExtension.tools ?? [],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_req, api) {
					await onHookB?.(api);
				},
			}),
		],
	});
	const regA = createRegistry();
	regA.install(spyA);
	const regB = createRegistry();
	regB.install(spyB);
	const harnessA = await Harness.open(
		new MemoryStorage(),
		{ models: modelsA, registry: regA, now: () => 42 },
		BACKGROUND_CONTEXT,
	);
	const harnessB = await Harness.open(
		new MemoryStorage(),
		{ models: modelsB, registry: regB, now: () => 42 },
		BACKGROUND_CONTEXT,
	);
	try {
		const rootA = await harnessA.root(BACKGROUND_CONTEXT);
		const rootB = await harnessB.root(BACKGROUND_CONTEXT);
		assert.equal(rootA.id, rootB.id);
		await rootA.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		await rootB.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		fauxA.setResponses([fauxAssistantMessage("seed", { timestamp: 42 })]);
		fauxB.setResponses([fauxAssistantMessage("seed", { timestamp: 42 })]);
		await (
			await rootA.submit({ type: "input", content: "seed" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		await (
			await rootB.submit({ type: "input", content: "seed" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.ok(taskIdA !== undefined);

		const reminder = softReminder.hook({
			conversationId: rootA.id,
			taskId: taskIdA,
			tokens: 13_000,
			threshold: 12_600,
			contextWindow: 16_000,
		});

		const identicalCompactionData = (boundaryEntry: number) => ({
			reason: "threshold",
			providerSummary: [
				{
					type: "providerSummary",
					provider: "anthropic",
					mode: "prefix",
					boundaryEntry,
					leadingDeclarations: [],
					payload: {
						provider: "anthropic",
						api: "anthropic-messages",
						model: "claude-sonnet-4-6",
						scope: "prefix",
						block: { type: "compaction", content: "identical summary block" },
						timestamp: 42,
					},
				},
			],
		});

		// Harness A: ALPHA_SECRET_GOAL before cut + reminder + assistant consuming reminder + identical trailing user tip.
		await rootA.commit(async (tx) => {
			const u1 = await tx.appendEntry(rootA.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "ALPHA_SECRET_GOAL", timestamp: 42 }],
			});
			const u2 = await tx.appendEntry(rootA.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "kept", timestamp: 42 }],
			});
			await tx.appendEntry(rootA.id, {
				kind: CompactionEntry.kind,
				head: u2.id,
				data: identicalCompactionData(u1.id),
			});
			Object.assign(await tx.doc(AgentDoc, rootA.id), { softReminderKey: reminder.key });
			await tx.appendEntry(rootA.id, reminder.entry);
			await tx.appendEntry(rootA.id, {
				kind: "pi.assistant",
				model: [fauxAssistantMessage("consumed", { timestamp: 42 })],
			});
			await tx.appendEntry(rootA.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "identical tip entry", timestamp: 42 }],
			});
		}, BACKGROUND_CONTEXT);

		// Harness B: BETA_GOAL before cut + identical compaction head + pending reminder + non-assistant spacer + IDENTICAL tip entry & ID!
		await rootB.commit(async (tx) => {
			const u1 = await tx.appendEntry(rootB.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "BETA_FIXED_CLOCK_GOAL", timestamp: 42 }],
			});
			const u2 = await tx.appendEntry(rootB.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "kept", timestamp: 42 }],
			});
			await tx.appendEntry(rootB.id, {
				kind: CompactionEntry.kind,
				head: u2.id,
				data: identicalCompactionData(u1.id),
			});
			Object.assign(await tx.doc(AgentDoc, rootB.id), { softReminderKey: reminder.key });
			await tx.appendEntry(rootB.id, reminder.entry);
			await tx.appendEntry(rootB.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "still pending", timestamp: 42 }],
			});
			await tx.appendEntry(rootB.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "identical tip entry", timestamp: 42 }],
			});
		}, BACKGROUND_CONTEXT);

		const entriesA = await allEntries(rootA);
		const entriesB = await allEntries(rootB);
		assert.equal(entriesA.at(-1)?.id, entriesB.at(-1)?.id, "tip entry IDs must match");

		const identicalMessages: Message[] = [
			{ role: "system", content: "", timestamp: 42 },
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "Summary of the earlier conversation:\n\nidentical summary block",
					},
				],
				timestamp: 42,
			},
			{ role: "user", content: [{ type: "text", text: "kept" }], timestamp: 42 },
		];

		let resA: Awaited<ReturnType<GenerationHooks["beforeRequest"]>> | undefined;
		onHookA = async (liveApi) => {
			if (resA === undefined) {
				const pinnedApiA = { ...liveApi, policy };
				resA = await beforeRequestHandler(
					{ messages: identicalMessages },
					pinnedApiA,
					BACKGROUND_CONTEXT,
				);
			}
		};
		fauxA.setResponses([fauxAssistantMessage("done", { timestamp: 42 })]);
		await (
			await rootA.submit({ type: "input", content: "continue" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.ok(resA !== undefined);
		const textA = JSON.stringify(resA.messages);
		assert.ok(textA.includes("ALPHA_SECRET_GOAL"), textA);
		assert.equal(textA.includes(POSTHORSE_SOFT_REMINDER_TEXT), false, textA);

		let resB: Awaited<ReturnType<GenerationHooks["beforeRequest"]>> | undefined;
		onHookB = async (liveApi) => {
			if (resB === undefined) {
				const pinnedApiB = { ...liveApi, policy };
				resB = await beforeRequestHandler(
					{ messages: identicalMessages },
					pinnedApiB,
					BACKGROUND_CONTEXT,
				);
			}
		};
		fauxB.setResponses([fauxAssistantMessage("done", { timestamp: 42 })]);
		await (
			await rootB.submit({ type: "input", content: "continue" }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.ok(resB !== undefined);
		const textB = JSON.stringify(resB.messages);
		assert.equal(textB.includes("ALPHA_SECRET_GOAL"), false, textB);
		assert.ok(textB.includes("BETA_FIXED_CLOCK_GOAL"), textB);
		assert.ok(textB.includes(POSTHORSE_SOFT_REMINDER_TEXT), textB);
	} finally {
		await harnessA.close(BACKGROUND_CONTEXT);
		await harnessB.close(BACKGROUND_CONTEXT);
	}
});
