import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type {
	CompactionHooks,
	CompactionSettings,
	GenerationHooks,
	TaskId,
} from "@earendil-works/pi-durable";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable companion cache", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const {
		AgentDoc,
		CompactionEntry,
		GenerationTask,
		Harness,
		MemoryStorage,
		createRegistry,
		defineExtension,
		hook,
	} = await import("@earendil-works/pi-durable");
	const { AUTO_HANDOFF_PREFIX, DURABLE_SUMMARY_PREFIX, DURABLE_SUMMARY_SUFFIX } =
		await import("../../src/core-contracts.ts");
	const { createPosthorseSoftReminder, POSTHORSE_SOFT_REMINDER_TEXT } =
		await import("../../src/durable/index.ts");
	const {
		makeModels,
		makeHarness,
		allEntries,
		makeExtension,
		makeSummarySupportedExtension,
		hasBeforeRequest,
	} = await import("./durable-test-helpers.ts");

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
								content: [
									{ type: "text", text: `post-compaction filler ${index}` },
								],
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
			assert.ok(
				JSON.stringify(coldCompanion?.content).includes("INCREMENTAL_COMPACTED_GOAL"),
			);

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
			let spoofedResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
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
			assert.ok(
				JSON.stringify(spoofedResult.messages[3]?.content).includes(AUTO_HANDOFF_PREFIX),
			);

			// Toggling Notes/History availability mid-window under the same head.id must invalidate
			// the cached recovery text via compositionFingerprint and re-render tool pointers cleanly.
			let toggledResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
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
			assert.ok(
				beforeToggleText.includes("unavailable in this composition"),
				beforeToggleText,
			);
			assert.ok(
				afterToggleText.includes("use notes (list/read)") &&
					afterToggleText.includes("use history (search/read)"),
				`expected re-rendered recovery pointers after toggling Notes/History mid-window, got:\n${afterToggleText}`,
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("fixed-clock Harnesses with identical heads, tips, and continuation text stay isolated via conversation provider identity", async () => {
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

	await test("An unsupported model does not repeatedly scan the compacted history", async () => {
		const { faux, models } = makeModels(8_000);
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
			name: "unsupported-cache-spy",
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
			await root.commit(async (tx) => {
				const kept = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{ role: "user", content: [{ type: "text", text: "k" }], timestamp: 1_000 },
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
									text: `${DURABLE_SUMMARY_PREFIX}Small model summary${DURABLE_SUMMARY_SUFFIX}`,
								},
							],
							timestamp: 1_100,
						},
					],
					data: { reason: "threshold" },
				});
				for (let index = 0; index < 150; index++) {
					await tx.appendEntry(root.id, {
						kind: "pi.user",
						model: [
							{
								role: "user",
								content: [{ type: "text", text: `small filler ${index}` }],
								timestamp: 1_200 + index,
							},
						],
					});
				}
			}, BACKGROUND_CONTEXT);
			const msgs: Message[] = [
				{ role: "system", content: "", timestamp: 2_000 },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `${DURABLE_SUMMARY_PREFIX}Small model summary${DURABLE_SUMMARY_SUFFIX}`,
						},
					],
					timestamp: 1_100,
				},
				{ role: "user", content: [{ type: "text", text: "turn" }], timestamp: 2_000 },
			];
			const runCounted = async (liveApi: Parameters<CompactionHooks["beforeCompact"]>[1]) => {
				let calls = 0;
				const wrapped = {
					...liveApi,
					async entries(
						filter: Parameters<typeof liveApi.entries>[0],
						limit: Parameters<typeof liveApi.entries>[1],
						cursor: Parameters<typeof liveApi.entries>[2],
						ctx: Parameters<typeof liveApi.entries>[3],
					) {
						calls += 1;
						return liveApi.entries(filter, limit, cursor, ctx);
					},
				};
				const res = await beforeRequestHandler(
					{ messages: msgs },
					wrapped,
					BACKGROUND_CONTEXT,
				);
				return { res, calls };
			};
			let coldCalls = 0;
			onHook = async (liveApi) => {
				if (coldCalls === 0) {
					const out = await runCounted(liveApi);
					assert.equal(out.res, undefined);
					coldCalls = out.calls;
				}
			};
			faux.setResponses([fauxAssistantMessage("ok1")]);
			const t1 = await root.submit({ type: "input", content: "c1" }, BACKGROUND_CONTEXT);
			await t1.wait(BACKGROUND_CONTEXT);
			assert.ok(coldCalls >= 2, `expected multi-page cold scan, got ${coldCalls}`);

			let warmCalls = 0;
			onHook = async (liveApi) => {
				if (warmCalls === 0) {
					const out = await runCounted(liveApi);
					assert.equal(out.res, undefined);
					warmCalls = out.calls;
				}
			};
			faux.setResponses([fauxAssistantMessage("ok2")]);
			const t2 = await root.submit({ type: "input", content: "c2" }, BACKGROUND_CONTEXT);
			await t2.wait(BACKGROUND_CONTEXT);
			assert.equal(warmCalls, 1, "unsupported model must cache skip state in O(1)");
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});
}
