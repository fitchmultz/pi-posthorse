import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
	GenerationTask,
	MemoryStorage,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
	type CompactionHooks,
	type CompactionSettings,
	type Harness,
	type Storage,
	type StorageWrite,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_AUTOMATIC_HANDOFF_CHARS,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
	stripDurableSummaryEnvelope,
} from "../../src/core-contracts.ts";
import {
	buildDurableRecoveryRecord,
	createDefaultPeerCapabilities,
	createPosthorseSoftReminder,
	POSTHORSE_SOFT_REMINDER_TEXT,
	type NotesIndexState,
	type PosthorsePeerCapabilitiesV1,
} from "../../src/durable/index.ts";
import { createDurableNoteDocs } from "../../src/durable/notes.ts";
import { activeContextUsage } from "../../src/durable/core.ts";
import {
	forEstimate,
	hostContextPrimitives,
	storedProviderSummary,
} from "../../src/durable/host.ts";
import { createBeforeCompactHook } from "../../src/durable/recovery.ts";
import { negotiatePosthorseComposition } from "../../src/peer-contract.ts";
import {
	makeModels,
	makeHarness,
	allEntries,
	toolResultText,
	makeExtension,
	hasBeforeCompact,
	hasBeforeRequest,
} from "./durable-test-helpers.ts";

function isCompactionPlacementBatch(writes: readonly StorageWrite[]): boolean {
	return writes.some(
		(write) =>
			(write.type === "entry" && write.value.kind === CompactionEntry.kind) ||
			(write.type === "submission" &&
				write.value.type === "write" &&
				write.value.requestId?.startsWith("compaction:") === true),
	);
}

function wrapStorageCrashOnPlacement(inner: Storage, shouldCrash: () => boolean): Storage {
	return new Proxy(inner, {
		get(target, property, receiver) {
			if (property === "commit") {
				const commit: Storage["commit"] = (batches, receive, context) => {
					if (
						shouldCrash() &&
						batches.some((batch) => isCompactionPlacementBatch(batch))
					) {
						return Promise.reject(
							new Error("simulated crash before compaction placement"),
						);
					}
					return target.commit(batches, receive, context);
				};
				return commit;
			}
			const value: unknown = Reflect.get(target, property, receiver);
			if (typeof value === "function") {
				return (...args: readonly unknown[]): unknown => Reflect.apply(value, target, args);
			}
			return value;
		},
	});
}

function ownHarnessStorage(
	cleanup: AsyncDisposableStack,
	storage: Storage,
): (harness: Harness) => Harness {
	let owner: Pick<Storage, "close"> = storage;
	cleanup.defer(() => owner.close(BACKGROUND_CONTEXT));
	return (harness) => {
		owner = harness;
		return harness;
	};
}

await test("beforeCompact memoization resumes the exact same taskId across SQLite crash and reopen", async () => {
	using tempDir = mkdtempDisposableSync(join(tmpdir(), "posthorse-memo-"));
	const dbPath = join(tempDir.path, "memo.sqlite");
	const { faux, models } = makeModels(16_000);
	const peer = {
		...createDefaultPeerCapabilities("durable"),
		compaction: { mode: "all" as const },
	};
	const notesIndexDoc = defineDoc<NotesIndexState>({
		kind: "posthorse.notes.index",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		initial: () => ({ entries: [] }),
		checkpointWhen: (_value, ops) => ops.length >= 16,
	});
	const hookCallsByTask = new Map<TaskId, number>();
	let sawMemoOnRerun = false;
	let crashNextPlacement = true;
	const observerExt = defineExtension({
		name: "memo-observer",
		hooks: [
			hook(CompactionTask, {
				async beforeCompact(compaction, api, context) {
					const count = (hookCallsByTask.get(api.taskId) ?? 0) + 1;
					hookCallsByTask.set(api.taskId, count);
					if (count >= 2) {
						const memoKey = `posthorse:rollover:${String(compaction.firstKept)}:${compaction.reason}`;
						const winner = await api.memo<string>(memoKey, context);
						sawMemoOnRerun = typeof winner === "string";
					}
					return;
				},
			}),
		],
	});

	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 200,
		keepRecentTokens: 80,
		backgroundTokens: 0,
	};
	await using crashCleanup = new AsyncDisposableStack();
	const innerStorage = await openNodeSqliteStorage(dbPath);
	const adoptCrashHarness = ownHarnessStorage(crashCleanup, innerStorage);
	const crashedStorage = wrapStorageCrashOnPlacement(innerStorage, () => crashNextPlacement);
	const harness = adoptCrashHarness(
		await makeHarness(
			crashedStorage,
			[observerExt, makeExtension({ peer, compaction })],
			models,
			compaction,
		),
	);
	const root = await harness.root(BACKGROUND_CONTEXT);
	await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, BACKGROUND_CONTEXT);
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall(
					"notes",
					{ op: "write", path: "v1.md", content: "before crash" },
					{ id: "w1" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("first reply"),
	]);
	const s1 = await root.submit({ type: "input", content: "Initial goal" }, BACKGROUND_CONTEXT);
	await s1.wait(BACKGROUND_CONTEXT);

	// The placement commit crashes the Session after the memo is stored.
	const compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
	await harness.closed;
	await crashCleanup.disposeAsync();

	await using reopenCleanup = new AsyncDisposableStack();
	const reopenedStorage = await openNodeSqliteStorage(dbPath);
	const adoptReopenedHarness = ownHarnessStorage(reopenCleanup, reopenedStorage);
	const firstTaskRecord = await reopenedStorage.task(compactTaskId, BACKGROUND_CONTEXT);
	assert.ok(firstTaskRecord !== undefined);
	assert.equal(firstTaskRecord.state.status, "running");
	const memoEntries = firstTaskRecord.memos ?? {};
	const firstMemoKey = Object.keys(memoEntries).find((key) =>
		key.startsWith("posthorse:rollover:"),
	);
	assert.ok(firstMemoKey !== undefined, "expected memo persisted in SQLite before crash");
	const firstSummary = memoEntries[firstMemoKey];
	assert.equal(typeof firstSummary, "string");
	assert.ok(typeof firstSummary === "string" && firstSummary.includes("v1.md"));

	// Reopen the same SQLite file and mutate live notes before resuming the crashed task.
	crashNextPlacement = false;
	const reopenedHarness = adoptReopenedHarness(
		await makeHarness(
			reopenedStorage,
			[observerExt, makeExtension({ peer, compaction })],
			models,
			compaction,
		),
	);
	const reopenedRoot = await reopenedHarness.root(BACKGROUND_CONTEXT);
	await reopenedRoot.commit(async (tx) => {
		const idx = await tx.doc(notesIndexDoc, reopenedRoot.id);
		idx.entries.push({
			path: "v2-after-crash.md",
			updatedAt: 999_999,
			bytes: 20,
			version: 1,
		});
	}, BACKGROUND_CONTEXT);
	reopenedHarness.resume();
	await reopenedHarness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
	await reopenedHarness.waitForIdle(BACKGROUND_CONTEXT);

	assert.ok(
		(hookCallsByTask.get(compactTaskId) ?? 0) >= 2,
		`expected same taskId ${compactTaskId} to run beforeCompact >= 2 times, got ${String(hookCallsByTask.get(compactTaskId))}`,
	);
	assert.equal(sawMemoOnRerun, true);
	const entries = await allEntries(reopenedRoot);
	const compactions = entries.filter((entry) => CompactionEntry.is(entry));
	assert.equal(compactions.length, 1);
	const placedText =
		compactions[0]?.model?.[0]?.role === "user" &&
		Array.isArray(compactions[0].model[0].content)
			? compactions[0].model[0].content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("")
			: "";
	assert.equal(stripDurableSummaryEnvelope(placedText).body, firstSummary);
	assert.equal(placedText.includes("v2-after-crash.md"), false);
});

await test("live Harness editContext omit removes the omitted user input from placed compaction recovery", async () => {
	const { faux, models } = makeModels(16_000);
	const basePeer = createDefaultPeerCapabilities("durable");
	const peer = {
		...basePeer,
		compaction: { ...basePeer.compaction, mode: "all" as const },
	};
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 200,
		keepRecentTokens: 60,
		backgroundTokens: 0,
	};
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ peer, compaction })],
		models,
		compaction,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([
			fauxAssistantMessage("ack secret"),
			fauxAssistantMessage("ack goal"),
			fauxAssistantMessage("ack latest"),
		]);
		const s1 = await root.submit(
			{ type: "input", content: `SECRET_OMITTED_TOKEN_987 ${"old turn ".repeat(500)}` },
			BACKGROUND_CONTEXT,
		);
		await s1.wait(BACKGROUND_CONTEXT);
		const s2 = await root.submit(
			{ type: "input", content: "SURVIVING_OWNER_GOAL_123" },
			BACKGROUND_CONTEXT,
		);
		await s2.wait(BACKGROUND_CONTEXT);
		const s3 = await root.submit(
			{ type: "input", content: `LATEST_STEP_456 ${"keep ".repeat(140)}` },
			BACKGROUND_CONTEXT,
		);
		await s3.wait(BACKGROUND_CONTEXT);

		const beforeEntries = await allEntries(root);
		const omittedUserEntry = beforeEntries.find((entry) =>
			JSON.stringify(entry.model ?? []).includes("SECRET_OMITTED_TOKEN_987"),
		);
		assert.ok(omittedUserEntry !== undefined, "expected user entry with secret token");
		const usage = () =>
			root.commit(
				(tx) =>
					activeContextUsage(tx, root.id, {
						calculateContextTokens,
						estimateMessageTokens,
					}),
				BACKGROUND_CONTEXT,
			);
		const beforeOmit = await usage();
		const omitSub = await root.submit(
			{
				type: "write",
				entry: {
					kind: "pi.user",
					edits: [{ target: omittedUserEntry.id, action: "omit" }],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await omitSub.wait(BACKGROUND_CONTEXT);
		const afterOmit = await usage();
		const projected = (await root.context(BACKGROUND_CONTEXT)).messages.map(forEstimate);
		assert.equal(
			afterOmit,
			projected.reduce((sum, message) => sum + estimateMessageTokens(message), 0),
		);
		assert.ok(afterOmit < beforeOmit);
		const replayed: Message[] = [];
		const host = {
			estimateMessageTokens,
			estimateContentTokens: estimateMessageTokens,
			calculateContextTokens(messages: readonly Message[]) {
				replayed.push(...messages);
				return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
			},
		};
		const estimators = hostContextPrimitives(host, () => assert.fail("unexpected fallback"));
		assert.equal(estimators.estimateMessageTokens, host.estimateMessageTokens);
		assert.equal(estimators.estimateContentTokens, host.estimateContentTokens);
		const replayUsage = await root.commit(
			(tx) => activeContextUsage(tx, root.id, { calculateContextTokens, ...estimators }),
			BACKGROUND_CONTEXT,
		);
		assert.equal(replayUsage, afterOmit);
		// The fork may annotate projected receipts. Replay reads the same model messages
		// from entries and validates the measurements independently.
		assert.deepEqual(
			replayed,
			projected.map((message) => {
				if (message.role === "assistant" && "contextUsage" in message) {
					const { contextUsage: _contextUsage, ...modelMessage } = message;
					return modelMessage;
				}
				return message;
			}),
		);

		const compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
		await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
		const afterEntries = await allEntries(root);
		const placedCompaction = afterEntries.find((entry) => CompactionEntry.is(entry));
		assert.ok(placedCompaction !== undefined, "expected placed CompactionEntry");
		const placedText = JSON.stringify(placedCompaction.model ?? []);
		assert.ok(placedText.includes(AUTO_HANDOFF_PREFIX));
		assert.equal(
			placedText.includes("SECRET_OMITTED_TOKEN_987"),
			false,
			`omitted user input leaked into compaction recovery:\n${placedText}`,
		);
		assert.ok(
			placedText.includes("SURVIVING_OWNER_GOAL_123"),
			`surviving user input missing from compaction recovery:\n${placedText}`,
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("overflow recovers from storage failures without a model summary and respects cancellation", async (t) => {
	const negotiated = negotiatePosthorseComposition(createDefaultPeerCapabilities("durable"));
	const primitives = {
		calculateContextTokens,
		estimateMessageTokens,
		defineExtension,
		defineTool,
		section,
		hook,
		CompactionTask,
		defineDoc,
		defineDocFamily,
		AgentDoc,
	};
	const docs = createDurableNoteDocs(primitives);
	const hookReg = createBeforeCompactHook(primitives, docs, negotiated, {
		inputAuthor: (entry) => (entry.kind === "pi.user" ? { kind: "person" } : undefined),
		drawnInput: () => undefined,
		saidParts: (parts) => parts,
	});
	if (!hasBeforeCompact(hookReg.handlers)) {
		throw new Error("expected beforeCompact handler");
	}
	const capturedBeforeCompact = hookReg.handlers.beforeCompact;

	for (const failure of ["memo", "entries", "memo persistence"] as const) {
		await t.test(failure, async (probeTest) => {
			let attempts = 0;
			const probe = defineExtension({
				name: "recovery-probe",
				tools: makeExtension().tools ?? [],
				hooks: [
					hook(CompactionTask, {
						async beforeCompact(compaction, api, context) {
							const controller = new AbortController();
							const stopped = new Error("compaction cancelled");
							const interrupted = {
								...api,
								memo: () => {
									controller.abort(stopped);
									return Promise.reject(stopped);
								},
							};
							await assert.rejects(
								async () =>
									capturedBeforeCompact(
										compaction,
										interrupted,
										withAbortSignal(controller.signal, context),
									),
								stopped,
							);
							const fail = () => {
								attempts++;
								return Promise.reject(new Error(`${failure} offline`));
							};
							if (failure === "memo persistence") {
								// Let the lookup and all recovery reads succeed. Reject only the
								// second memo call, after the candidate has been assembled.
								probeTest.mock
									.method(api, "memo")
									.mock.mockImplementationOnce(fail, 1);
								return capturedBeforeCompact(compaction, api, context);
							}
							const failingApi = {
								...api,
								agent: api.agent.bind(api),
								memo: failure === "memo" ? fail : api.memo.bind(api),
								entries: failure === "entries" ? fail : api.entries.bind(api),
							};
							return capturedBeforeCompact(compaction, failingApi, context);
						},
					}),
				],
			});
			const { faux, models } = makeModels(16_000);
			const harness = await makeHarness(new MemoryStorage(), [probe], models, {
				enabled: true,
				reserveTokens: 200,
				keepRecentTokens: 80,
				backgroundTokens: 0,
			});
			try {
				const root = await harness.root(BACKGROUND_CONTEXT);
				await root.configure(
					{ model: { provider: "faux", modelId: "faux-1" } },
					BACKGROUND_CONTEXT,
				);
				await root.commit(async (tx) => {
					const index = await tx.doc(docs.index, root.id);
					index.entries.push({
						path: "saved-plan.md",
						updatedAt: 1,
						bytes: 42,
						version: 3,
					});
				}, BACKGROUND_CONTEXT);
				faux.setResponses([
					fauxAssistantMessage("seed before overflow"),
					fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage: "prompt is too long: 20000 tokens > 16000 maximum",
					}),
					fauxAssistantMessage("recovered from overflow"),
				]);
				for (const content of [
					"Owner goal before overflow",
					"Continue after overflow. ".repeat(24),
				]) {
					const submission = await root.submit(
						{ type: "input", content },
						BACKGROUND_CONTEXT,
					);
					const result = await submission.wait(BACKGROUND_CONTEXT);
					assert.equal(result.status, "done", JSON.stringify(result));
				}
				assert.equal(attempts, 1);
				const records = (await allEntries(root)).filter(
					(entry) => CompactionEntry.is(entry) && entry.data.reason === "overflow",
				);
				assert.equal(records.length, 1);
				const message = records[0]?.model?.[0];
				assert.ok(message?.role === "user" && typeof message.content !== "string");
				const block = message.content[0];
				assert.ok(block?.type === "text");
				const { body } = stripDurableSummaryEnvelope(block.text);
				assert.ok(body.startsWith(AUTO_HANDOFF_PREFIX));
				assert.ok(body.includes("Owner goal before overflow"));
				if (failure === "memo" || failure === "memo persistence") {
					assert.match(body, /saved-plan\.md \(v3, 42 bytes\)/u);
				}
				assert.ok(body.length <= MAX_AUTOMATIC_HANDOFF_CHARS);
				assert.equal(faux.state.callCount, 3);
			} finally {
				await harness.close(BACKGROUND_CONTEXT);
			}
		});
	}
});

await test("adversarial Durable 1.12 runtime edge cases: default reserve alignment, length stops, orphan toolResults, stale reminders, intermediate head edits, unsupported cache, and softReminder suppression", async () => {
	// 1. Default reserve (16,384) on a 20,000-token model => usable 3,616 (< 10,000 unsupported)
	//    must align across get_context_remaining AND beforeCompact (delegating to native compaction).
	{
		const { faux, models } = makeModels(20_000);
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ models })],
			models,
			{
				enabled: true,
				keepRecentTokens: 80,
				backgroundTokens: 0,
			},
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("get_context_remaining", {}, { id: "d20k" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("ack"),
				fauxAssistantMessage("ack big"),
				fauxAssistantMessage("native summary for 20k default reserve"),
				fauxAssistantMessage("ack post"),
			]);
			const t1 = await root.submit({ type: "input", content: "check" }, BACKGROUND_CONTEXT);
			await t1.wait(BACKGROUND_CONTEXT);
			const t2 = await root.submit(
				{ type: "input", content: `big ${"tok ".repeat(2_000)}` },
				BACKGROUND_CONTEXT,
			);
			await t2.wait(BACKGROUND_CONTEXT);
			const t3 = await root.submit(
				{ type: "input", content: `more ${"tok ".repeat(2_000)}` },
				BACKGROUND_CONTEXT,
			);
			await t3.wait(BACKGROUND_CONTEXT);
			const entries = await allEntries(root);
			const budgetText = toolResultText(entries, "get_context_remaining", "d20k");
			assert.match(
				budgetText,
				/Automatic rollover: unsupported \(usable budget 3,616 tokens/u,
			);
			const threshold = entries.find(
				(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
			);
			assert.ok(threshold !== undefined, "expected native compaction on 20k default reserve");
			assert.equal(JSON.stringify(threshold.model).includes(AUTO_HANDOFF_PREFIX), false);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	}

	// 2 & 3 & 5: stopReason:"length" in retained tail, orphan/duplicate toolResults dropped to match
	// orderToolResults(), and edits on intermediate older head markers inside [priorFirstKept, head.id).
	{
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
			name: "edge-spy",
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
			const secretCompacted = await root.commit(async (tx) => {
				return tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "INTERMEDIATE_HEAD_OMITTED_SECRET" }],
							timestamp: 1_000,
						},
					],
				});
			}, BACKGROUND_CONTEXT);
			const survivingCompacted = await root.commit(async (tx) => {
				return tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "SURVIVING_COMPACTED_INTENT" }],
							timestamp: 1_100,
						},
					],
				});
			}, BACKGROUND_CONTEXT);
			const truncatedReply = fauxAssistantMessage("truncated reply", {
				stopReason: "length",
				timestamp: 1_400,
			});
			// Older head marker carrying an omit edit targeting secretCompacted, followed by priorHead keeping secretCompacted..survivingCompacted.
			await root.commit(async (tx) => {
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: secretCompacted.id,
					edits: [{ target: secretCompacted.id, action: "omit" }],
					data: { reason: "threshold" },
				});
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: secretCompacted.id,
					data: { reason: "threshold" },
				});
				// Retained tail: a stopReason:"length" assistant message + an orphan toolResult + duplicate toolResult.
				const keptLength = await tx.appendEntry(root.id, {
					kind: "pi.assistant",
					model: [truncatedReply],
				});
				await tx.appendEntry(root.id, {
					kind: "pi.toolResult",
					model: [
						{
							role: "toolResult",
							toolCallId: "orphan-call",
							toolName: "read",
							content: [{ type: "text", text: "orphan" }],
							isError: false,
							timestamp: 1_500,
						},
						{
							role: "toolResult",
							toolCallId: "orphan-call",
							toolName: "read",
							content: [{ type: "text", text: "dup" }],
							isError: false,
							timestamp: 1_501,
						},
					],
				});
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: keptLength.id,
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
			}, BACKGROUND_CONTEXT);
			assert.ok(survivingCompacted.id > 0);
			// Durable projects: [system, user(summary), assistant(length), user(POST_TURN)] — orphans dropped!
			const reqMessages: Message[] = [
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
				truncatedReply,
				{
					role: "user",
					content: [{ type: "text", text: "POST_COMPACTION_USER_TURN" }],
					timestamp: 2_500,
				},
			];
			let result: Awaited<ReturnType<typeof beforeRequestHandler>>;
			onHook = async (liveApi) => {
				if (result === undefined) {
					result = await beforeRequestHandler(
						{ messages: reqMessages },
						liveApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("done")]);
			const turn = await root.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
			await turn.wait(BACKGROUND_CONTEXT);
			assert.ok(result !== undefined);
			// Recovery must land at index 3: AFTER assistant(length) (index 2) and BEFORE POST_COMPACTION_USER_TURN (index 4).
			assert.equal(result.messages[2]?.role, "assistant");
			assert.equal(result.messages[3]?.role, "user");
			const recText = JSON.stringify(result.messages[3].content);
			assert.ok(recText.includes(AUTO_HANDOFF_PREFIX), recText);
			assert.ok(recText.includes("SURVIVING_COMPACTED_INTENT"), recText);
			assert.equal(
				recText.includes("INTERMEDIATE_HEAD_OMITTED_SECRET"),
				false,
				"edits on intermediate older head markers must apply",
			);
			assert.ok(
				JSON.stringify(result.messages[4]?.content).includes("POST_COMPACTION_USER_TURN"),
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	}

	// 4 & 7 & 8 & 2(length reminder consumption):
	// - AgentDoc.softReminderKey === "" suppresses guidance sentence
	// - User quoting POSTHORSE_SOFT_REMINDER_TEXT does NOT suppress a pending soft reminder
	// - stopReason:"length" consumes a pending reminder
	// - A stale softReminderKey predating a compaction head does NOT infinitely re-inject
	{
		const { faux, models } = makeModels(16_000);
		const softReminder = createPosthorseSoftReminder({ threshold: 0.9 });
		const policy = {
			enabled: true,
			reserveTokens: 2_000,
			keepRecentTokens: 80,
			backgroundTokens: 0,
			pruneSearchTools: true,
			providerSummary: "off",
			softReminder,
		} as const;
		const extension = makeExtension({ models });
		const guidanceSection = extension.sections?.[0];
		const beforeRequestReg = extension.hooks?.find(
			(entry) => entry.task === GenerationTask.definition.name,
		);
		assert.ok(
			guidanceSection && beforeRequestReg && hasBeforeRequest(beforeRequestReg.handlers),
		);
		const beforeRequestHandler = beforeRequestReg.handlers.beforeRequest;
		let suppressedGuidance: string | undefined;
		let lastTaskId: TaskId | undefined;
		let onHook:
			| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
			| undefined;
		const spy = defineExtension({
			name: "reminder-edge-spy",
			tools: extension.tools ?? [],
			sections: [
				section("posthorse", async (input, context) => {
					const pinnedInput = { ...input, policy };
					const rendered = await guidanceSection.render(pinnedInput, context);
					suppressedGuidance = rendered;
					return rendered;
				}),
			],
			hooks: [
				hook(GenerationTask, {
					async beforeRequest(_req, api) {
						lastTaskId = api.taskId;
						await onHook?.(api);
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
			// Fix 7: softReminderKey === "" suppresses the guidance sentence.
			await root.commit(async (tx) => {
				Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: "" });
			}, BACKGROUND_CONTEXT);
			faux.setResponses([fauxAssistantMessage("ok")]);
			const t0 = await root.submit({ type: "input", content: "hi" }, BACKGROUND_CONTEXT);
			await t0.wait(BACKGROUND_CONTEXT);
			assert.ok(suppressedGuidance !== undefined);
			assert.doesNotMatch(suppressedGuidance, /One routine task-note update reminder/u);
			assert.ok(lastTaskId !== undefined);

			// Fix 8: User quoting POSTHORSE_SOFT_REMINDER_TEXT must NOT suppress a pending reminder.
			const rem = softReminder.hook({
				conversationId: root.id,
				taskId: lastTaskId,
				tokens: 13_000,
				threshold: 12_600,
				contextWindow: 16_000,
			});
			await root.commit(async (tx) => {
				Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: rem.key });
				await tx.appendEntry(root.id, rem.entry);
			}, BACKGROUND_CONTEXT);
			const quotedMessages: Message[] = [
				{ role: "system", content: "", timestamp: 1_000 },
				{
					role: "user",
					content: [{ type: "text", text: `Quoting: ${POSTHORSE_SOFT_REMINDER_TEXT}` }],
					timestamp: 1_000,
				},
			];
			let quotedResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
			onHook = async (liveApi) => {
				if (quotedResult === undefined) {
					const pinnedApi = { ...liveApi, policy };
					quotedResult = await beforeRequestHandler(
						{ messages: quotedMessages },
						pinnedApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("truncated", { stopReason: "length" })]);
			const t1 = await root.submit({ type: "input", content: "quote" }, BACKGROUND_CONTEXT);
			await t1.wait(BACKGROUND_CONTEXT);
			assert.ok(
				quotedResult !== undefined && quotedResult.messages.length === 3,
				"user-quoted reminder text must not suppress real pending soft reminder",
			);

			// Fix 2: The preceding stopReason:"length" response must have consumed the reminder.
			let afterLengthResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
			let checkedLength = false;
			onHook = async (liveApi) => {
				if (!checkedLength) {
					checkedLength = true;
					const pinnedApi = { ...liveApi, policy };
					afterLengthResult = await beforeRequestHandler(
						{
							messages: [
								{ role: "system", content: "", timestamp: 2_000 },
								{
									role: "user",
									content: [{ type: "text", text: "next" }],
									timestamp: 2_000,
								},
							],
						},
						pinnedApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("ok")]);
			const t2 = await root.submit({ type: "input", content: "next" }, BACKGROUND_CONTEXT);
			await t2.wait(BACKGROUND_CONTEXT);
			assert.equal(checkedLength, true);
			assert.equal(afterLengthResult, undefined, "stopReason:length must consume reminder");

			// Fix 4: Stale softReminderKey with a CompactionEntry head and NO reminder entry after head must NOT fire.
			await root.commit(async (tx) => {
				const kept = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "kept" }],
							timestamp: 3_000,
						},
					],
				});
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: kept.id,
					data: { reason: "threshold" },
				});
			}, BACKGROUND_CONTEXT);
			let afterHeadResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
			let checkedHead = false;
			onHook = async (liveApi) => {
				if (!checkedHead) {
					checkedHead = true;
					const pinnedApi = { ...liveApi, policy };
					afterHeadResult = await beforeRequestHandler(
						{
							messages: [
								{ role: "system", content: "", timestamp: 4_000 },
								{
									role: "user",
									content: [{ type: "text", text: "fresh" }],
									timestamp: 4_000,
								},
							],
						},
						pinnedApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("ok")]);
			const t3 = await root.submit({ type: "input", content: "fresh" }, BACKGROUND_CONTEXT);
			await t3.wait(BACKGROUND_CONTEXT);
			assert.equal(checkedHead, true);
			assert.equal(
				afterHeadResult,
				undefined,
				"stale softReminderKey predating compaction head must not re-inject",
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	}

	// 6: Unsupported <10k model caches skip state in O(1) without re-running full backward scans.
	{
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
	}

	// Round-2 #3: [toolUse, toolResult(error), assistant(length)] classifies as [error], NOT [pending error].
	{
		const lengthErrorSummary = buildDurableRecoveryRecord({
			entries: [],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Run check" }], timestamp: 100 },
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: "npm test" }, { id: "lc1" })],
					{
						stopReason: "toolUse",
					},
				),
				{
					role: "toolResult",
					toolCallId: "lc1",
					toolName: "bash",
					content: [{ type: "text", text: "LENGTH_FOLLOWED_ERROR: failed" }],
					isError: true,
					timestamp: 102,
				},
				fauxAssistantMessage("partial explanation", { stopReason: "length" }),
			],
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history (search/read) to inspect earlier entries",
			maxChars: 2_000,
		});
		assert.ok(lengthErrorSummary.includes("- [error] bash"), lengthErrorSummary);
		assert.equal(lengthErrorSummary.includes("[pending error]"), false, lengthErrorSummary);
	}

	// Round-2 #2: ContextEdits targeting head.id invalidate cached skip and toggle Posthorse-head detection.
	{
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
			name: "head-edit-spy",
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
			const headEntry = await root.commit(async (tx) => {
				await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "HEAD_EDIT_OWNER_GOAL" }],
							timestamp: 1_000,
						},
					],
				});
				const kept = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "kept" }],
							timestamp: 1_100,
						},
					],
				});
				return tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: kept.id,
					model: [
						{
							role: "user",
							content: [
								{
									type: "text",
									text: `${DURABLE_SUMMARY_PREFIX}${AUTO_HANDOFF_PREFIX}\nOriginal Posthorse record${DURABLE_SUMMARY_SUFFIX}`,
								},
							],
							timestamp: 1_200,
						},
					],
					data: { reason: "threshold" },
				});
			}, BACKGROUND_CONTEXT);
			const nativeSummaryMsg: Message = {
				role: "user",
				content: [
					{
						type: "text",
						text: `${DURABLE_SUMMARY_PREFIX}Replaced native summary${DURABLE_SUMMARY_SUFFIX}`,
					},
				],
				timestamp: 1_200,
			};
			const posthorseSummaryMsg: Message = {
				role: "user",
				content: [
					{
						type: "text",
						text: `${DURABLE_SUMMARY_PREFIX}${AUTO_HANDOFF_PREFIX}\nReplaced Posthorse record${DURABLE_SUMMARY_SUFFIX}`,
					},
				],
				timestamp: 1_200,
			};

			// Step A: Original head IS a Posthorse head -> skips and caches "skip".
			let stepAResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
			let ranA = false;
			onHook = async (liveApi) => {
				if (!ranA) {
					ranA = true;
					stepAResult = await beforeRequestHandler(
						{
							messages: [
								{ role: "system", content: "", timestamp: 1_200 },
								posthorseSummaryMsg,
								{
									role: "user",
									content: [{ type: "text", text: "kept" }],
									timestamp: 1_100,
								},
							],
						},
						liveApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("a")]);
			await (
				await root.submit({ type: "input", content: "a" }, BACKGROUND_CONTEXT)
			).wait(BACKGROUND_CONTEXT);
			assert.equal(stepAResult, undefined, "Posthorse head must skip");

			// Step B: ContextEdit replaces head.id with a generic native summary -> invalidates cached skip and injects recovery!
			const replaceToNative = await root.submit(
				{
					type: "write",
					entry: {
						kind: "pi.user",
						edits: [
							{
								target: headEntry.id,
								action: "replace",
								messages: [nativeSummaryMsg],
							},
						],
					},
				},
				BACKGROUND_CONTEXT,
			);
			await replaceToNative.wait(BACKGROUND_CONTEXT);
			let stepBResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
			let ranB = false;
			onHook = async (liveApi) => {
				if (!ranB) {
					ranB = true;
					stepBResult = await beforeRequestHandler(
						{
							messages: [
								{ role: "system", content: "", timestamp: 1_200 },
								nativeSummaryMsg,
								{
									role: "user",
									content: [{ type: "text", text: "kept" }],
									timestamp: 1_100,
								},
							],
						},
						liveApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("b")]);
			await (
				await root.submit({ type: "input", content: "b" }, BACKGROUND_CONTEXT)
			).wait(BACKGROUND_CONTEXT);
			assert.ok(
				stepBResult !== undefined,
				"replacing Posthorse head with native must inject",
			);
			assert.ok(
				JSON.stringify(stepBResult.messages[3]?.content).includes("HEAD_EDIT_OWNER_GOAL"),
			);

			// Step C: ContextEdit replaces head.id back to a Posthorse head -> must skip without duplicating!
			const replaceToPosthorse = await root.submit(
				{
					type: "write",
					entry: {
						kind: "pi.user",
						edits: [
							{
								target: headEntry.id,
								action: "replace",
								messages: [posthorseSummaryMsg],
							},
						],
					},
				},
				BACKGROUND_CONTEXT,
			);
			await replaceToPosthorse.wait(BACKGROUND_CONTEXT);
			let stepCResult: Awaited<ReturnType<typeof beforeRequestHandler>>;
			let ranC = false;
			onHook = async (liveApi) => {
				if (!ranC) {
					ranC = true;
					stepCResult = await beforeRequestHandler(
						{
							messages: [
								{ role: "system", content: "", timestamp: 1_200 },
								posthorseSummaryMsg,
								{
									role: "user",
									content: [{ type: "text", text: "kept" }],
									timestamp: 1_100,
								},
							],
						},
						liveApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("c")]);
			await (
				await root.submit({ type: "input", content: "c" }, BACKGROUND_CONTEXT)
			).wait(BACKGROUND_CONTEXT);
			assert.equal(
				stepCResult,
				undefined,
				"replacing native head with Posthorse head must not duplicate recovery",
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	}

	// Round-2 #1: beforeCompact loads edits from intermediate older head markers in [priorHead, firstKept).
	{
		const { models } = makeModels(16_000);
		const compaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 2_000,
			keepRecentTokens: 60,
			backgroundTokens: 0,
		};
		const harness = await makeHarness(
			new MemoryStorage(),
			[
				makeExtension({
					compaction,
					models,
					peer: {
						...createDefaultPeerCapabilities("durable"),
						compaction: { mode: "all" },
					},
				}),
			],
			models,
			compaction,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			await root.commit(async (tx) => {
				const originalUser = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "PRE_INTERMEDIATE_ORIGINAL" }],
							timestamp: 1_000,
						},
					],
				});
				// Intermediate older head marker replacing originalUser with REPLACED_BY_INTERMEDIATE_HEAD.
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: originalUser.id,
					edits: [
						{
							target: originalUser.id,
							action: "replace",
							messages: [
								{
									role: "user",
									content: [
										{ type: "text", text: "REPLACED_BY_INTERMEDIATE_HEAD" },
									],
									timestamp: 1_000,
								},
							],
						},
					],
					data: { reason: "threshold" },
				});
				// Newer prior head keeping originalUser alive; selectActive() will drop the intermediate head above.
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: originalUser.id,
					data: { reason: "threshold" },
				});
				await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: `TAIL_KEEP ${"pad ".repeat(80)}` }],
							timestamp: 2_000,
						},
					],
				});
			}, BACKGROUND_CONTEXT);
			const taskId = await root.compact(undefined, BACKGROUND_CONTEXT);
			await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
			const latestCompaction = (await allEntries(root)).findLast((entry) =>
				CompactionEntry.is(entry),
			);
			assert.ok(latestCompaction !== undefined);
			const text = JSON.stringify(latestCompaction.model ?? []);
			assert.ok(text.includes(AUTO_HANDOFF_PREFIX), text);
			assert.ok(
				text.includes("REPLACED_BY_INTERMEDIATE_HEAD"),
				`expected beforeCompact to honor intermediate older head marker replace edit, got:\n${text}`,
			);
			assert.equal(text.includes("PRE_INTERMEDIATE_ORIGINAL"), false, text);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	}
});

await test("IMP-122: activeContextUsage handles providerSummary without replay estimator and returns 0 on empty/filtered contexts", async () => {
	const { models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);

		// Empty context returns 0 (not undefined) both with and without replay estimator.
		const emptyPlain = await root.commit(
			(tx) =>
				activeContextUsage(tx, root.id, { calculateContextTokens, estimateMessageTokens }),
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
				activeContextUsage(tx, root.id, { calculateContextTokens, estimateMessageTokens }),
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

await test("IMP-123: non-positive peer contextWindow is rejected and measuredUsage retains replay signatures without estimateContentTokens", async () => {
	const { faux, models } = makeModels(16_000);
	const peerWithZeroWindow: PosthorsePeerCapabilitiesV1 = {
		...createDefaultPeerCapabilities("durable"),
		contextBudget: { contextWindow: 0, reserveTokens: 2_000 },
	};
	assert.throws(
		() => makeExtension({ peer: peerWithZeroWindow }),
		/Invalid Posthorse peer capabilities\./,
	);

	const peerWithReserveOnly: PosthorsePeerCapabilitiesV1 = {
		...createDefaultPeerCapabilities("durable"),
		contextBudget: { reserveTokens: 2_000 },
	};
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ peer: peerWithReserveOnly })],
		models,
		{ reserveTokens: 2_000 },
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{
				model: { provider: "faux", modelId: "faux-1" },
				compaction: { reserveTokens: 2_000 },
			},
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("get_context_remaining", {}, { id: "ctx-z" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		const turn = await root.submit(
			{ type: "input", content: "check zero peer window fallback" },
			BACKGROUND_CONTEXT,
		);
		await turn.wait(BACKGROUND_CONTEXT);
		const text = toolResultText(await allEntries(root), "get_context_remaining", "ctx-z");
		assert.ok(text.includes("Context capacity: 16,000 tokens"), text);
		assert.ok(text.includes("Rollover line: 14,001 tokens"), text);

		// Verify measuredUsage retains anchor assistant replay-signature tokens when
		// calculateReplayContextTokens is provided without estimateContentTokens.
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
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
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
