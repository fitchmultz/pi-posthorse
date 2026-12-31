import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
	CompactionSettings,
	Harness,
	Storage,
	StorageWrite,
	TaskId,
} from "@earendil-works/pi-durable";
import type { NotesIndexState } from "../../src/durable/index.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable compaction failures", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT, withAbortSignal } = await import("@earendil-works/chord/context");
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const {
		AgentDoc,
		CompactionEntry,
		CompactionTask,
		MemoryStorage,
		defineDoc,
		defineDocFamily,
		defineExtension,
		defineTool,
		hook,
		section,
	} = await import("@earendil-works/pi-durable");
	const { openNodeSqliteStorage } =
		await import("@earendil-works/pi-durable/storage/sqlite/node");
	const { AUTO_HANDOFF_PREFIX, MAX_AUTOMATIC_HANDOFF_CHARS, stripDurableSummaryEnvelope } =
		await import("../../src/core-contracts.ts");
	const { createDefaultPeerCapabilities } = await import("../../src/durable/index.ts");
	const { createDurableNoteDocs } = await import("../../src/durable/notes.ts");
	const { createBeforeCompactHook } = await import("../../src/durable/recovery.ts");
	const { negotiatePosthorseComposition } = await import("../../src/peer-contract.ts");
	const { makeModels, makeHarness, allEntries, makeExtension, hasBeforeCompact } =
		await import("./durable-test-helpers.ts");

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
					return (...args: readonly unknown[]): unknown =>
						Reflect.apply(value, target, args);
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
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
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
		const s1 = await root.submit(
			{ type: "input", content: "Initial goal" },
			BACKGROUND_CONTEXT,
		);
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
}
