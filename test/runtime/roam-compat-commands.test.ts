import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { AUTO_HANDOFF_PREFIX, EMPTY_HANDOFF } from "../../src/core-contracts.ts";
import type { ManualRolloverOpen } from "../../roam/worker.ts";
import type { Conversation } from "@earendil-works/pi-durable";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import {
	createBoundedContext,
	teardownRoamTest,
	stagePluginCopy,
	type Roam,
	test,
	assertRoamValue,
} from "./roam-compat-helpers.ts";

await test("PosthorseContextControl runs /new-context and /rollover without LLM calls while leaving /compact native", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry, ResetEntry } = roam.durable;
	const { PosthorseContextControl } = await import("../../roam/own.ts");
	const { messages } = await import("../../roam/messages.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-ctx-cmd-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext(60_000);
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		server = await testServer({ plugins: [pluginCopy, TEST_MODEL_PROVIDER] }, ctx);
		harness = await testHarness(
			server,
			{
				plugins: [
					pluginCopy,
					builtInPlugin("context"),
					builtInPlugin("providers"),
					builtInPlugin("mentions"),
				],
			},
			ctx,
		);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const origin = {
			session: harness.session,
			conversation: roam.harness.conversationKey(root.id),
		};
		const controlRef = await harness.host.get(PosthorseContextControl, origin, ctx);
		const control = roam.api.withTicks(controlRef, "configure");
		assert.ok(control !== undefined, "expected configure tick on PosthorseContextControl");
		const absent: unknown = "999999";
		assertRoamValue(roam, roam.harness.ConversationKey, absent);
		const missingRef = await harness.host.get(
			PosthorseContextControl,
			{ ...origin, conversation: absent },
			ctx,
		);
		const missing = roam.api.withTicks(missingRef, "configure");
		assert.ok(missing);
		await assert.rejects(
			() => missing.newContext({}, ctx),
			(error: unknown) => {
				assert.ok(roam.api.isChordError(error, "invalid"));
				assert.deepEqual(error.details, { message: messages.message("noConversation") });
				return true;
			},
		);

		// 1. Fresh conversation: newContext reports already-fresh without writing a reset; rollover refuses.
		assert.equal(await control.newContext({}, ctx), "already-fresh");
		const initialEntries = (await root.entries({ order: "ascending" }, 100, undefined, ctx))
			.items;
		assert.equal(
			initialEntries.some((entry) => ResetEntry.is(entry)),
			false,
		);
		await assert.rejects(() => control.rollover({}, ctx), /context is already fresh/iu);

		// 2. Build a multi-turn conversation with an active task note so rollover has an earlier cut.
		await root.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 16_384,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		let modelCalls = 0;
		harness.respond([
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "write", path: "plan.md", content: "Ship Roam context commands" },
							{ id: "n1" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Saved plan note. ${"detail ".repeat(120)}`);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Second turn done. ${"recent ".repeat(120)}`);
			},
		]);
		await harness.ask("First turn: save plan.md with the goal", ctx);
		await harness.ask("Second turn: continue working on tests", ctx);
		await root.waitForIdle(ctx);
		assert.equal(modelCalls, 3);

		// 3. Manual /rollover produces Posthorse's zero-LLM recovery record and preserves the recent tail.
		assert.equal(await control.rollover({}, ctx), "rolled-over");
		assert.equal(modelCalls, 3, "rollover must not invoke the model");
		const entriesAfterRollover = (
			await root.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const manualRollover = entriesAfterRollover.findLast(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
		);
		assert.ok(manualRollover !== undefined, "expected manual compaction entry from rollover");
		const rolloverText = JSON.stringify(manualRollover.model);
		assert.ok(rolloverText.includes(AUTO_HANDOFF_PREFIX));
		assert.ok(rolloverText.includes("plan.md"));
		assert.ok(rolloverText.includes("First turn: save plan.md with the goal"));
		const contextAfterRollover = await root.context(ctx);
		assert.ok(
			contextAfterRollover.messages.some(
				(message) =>
					message.role === "assistant" &&
					JSON.stringify(message.content).includes("Second turn done."),
			),
			"rollover must keep recent tail messages",
		);

		// 4. Repeating /rollover immediately with no new messages after the checkpoint refuses cleanly.
		await assert.rejects(
			() => control.rollover({}, ctx),
			/no new messages follow the last checkpoint/iu,
		);

		// 5. Ordinary /compact stays native and still calls the model summarizer.
		harness.respond([
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Third turn output. ${"extra ".repeat(120)}`);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage("Native manual summary preserved");
			},
		]);
		await harness.ask("Third turn before native compact", ctx);
		await root.waitForIdle(ctx);
		const compactTask = await root.compact("Keep decisions", ctx);
		await open.durable.waitForTask(compactTask, ctx);
		assert.equal(modelCalls, 5, "ordinary /compact must still invoke native summarization");
		const entriesAfterCompact = (
			await root.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const nativeCompact = entriesAfterCompact.findLast(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
		);
		assert.ok(nativeCompact !== undefined);
		const nativeCompactText = JSON.stringify(nativeCompact.model);
		assert.ok(nativeCompactText.includes("Native manual summary preserved"));
		assert.equal(nativeCompactText.includes(AUTO_HANDOFF_PREFIX), false);

		// 6. /new-context with active task notes writes pi.reset carrying EMPTY_HANDOFF + note pointer.
		assert.equal(await control.newContext({}, ctx), "reset");
		assert.equal(modelCalls, 5, "newContext must not invoke the model");
		const contextAfterReset = await root.context(ctx);
		assert.equal(contextAfterReset.head?.kind, ResetEntry.kind);
		const nonSystemAfterReset = contextAfterReset.messages.filter(
			(message) => message.role !== "system",
		);
		assert.equal(nonSystemAfterReset.length, 1);
		const resetHandoffText = JSON.stringify(nonSystemAfterReset[0]);
		assert.ok(resetHandoffText.includes(EMPTY_HANDOFF));
		assert.ok(resetHandoffText.includes("plan.md"));
		assert.equal(await control.newContext({}, ctx), "already-fresh");

		// 7. Unsupported usable budget: /rollover declines without falling back to native LLM summarization.
		await root.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 120_000,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		harness.respond([
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "write", path: "plan.md", content: "" },
							{ id: "n-clear" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Cleared plan note. ${"body ".repeat(140)}`);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Another turn. ${"body ".repeat(140)}`);
			},
		]);
		await harness.ask("Clear plan.md", ctx);
		await harness.ask("Second turn under unsupported budget", ctx);
		await root.waitForIdle(ctx);
		const callsBeforeUnsupportedRollover = modelCalls;
		await assert.rejects(
			() => control.rollover({}, ctx),
			/not supported for this model budget/iu,
		);
		assert.equal(
			modelCalls,
			callsBeforeUnsupportedRollover,
			"unsupported rollover must never delegate to native LLM summarization",
		);

		// 8. /new-context with no active task notes writes a plain pi.reset with no user handoff message.
		assert.equal(await control.newContext({}, ctx), "reset");
		const contextAfterPlainReset = await root.context(ctx);
		assert.equal(contextAfterPlainReset.head?.kind, ResetEntry.kind);
		assert.deepEqual(
			contextAfterPlainReset.messages.filter((message) => message.role !== "system"),
			[],
		);
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("Roam claims a scheduled rollover again when Durable re-enters selection", async () => {
	const { manualRolloverClaim } = await import("../../roam/worker.ts");
	const token = `posthorse:rollover:${crypto.randomUUID()}`;
	const pending = { conversationId: 1, claimed: false };
	const pendingTokens = new Map([[token, pending]]);
	const claim = manualRolloverClaim(pendingTokens);
	const compaction = { reason: "manual" as const, instructions: token };
	assert.equal(claim(compaction, { conversationId: 1 }), true);
	assert.equal(pending.claimed, true);
	assert.equal(claim(compaction, { conversationId: 2 }), false);
	assert.equal(claim({ ...compaction, reason: "threshold" }, { conversationId: 1 }), false);
	assert.equal(claim(compaction, { conversationId: 1 }), true);
	pendingTokens.delete(token);
	assert.equal(claim(compaction, { conversationId: 1 }), false);
});

await test("runManualRollover resolves post-schedule races and keeps claim tokens alive until cleanup", async (_roam, t) => {
	const { CompactionEntry, Harness, MemoryStorage, createRegistry } =
		await import("@earendil-works/pi-durable");
	const workerApi = await import("@earendil-works/pi-roam/v1/worker");
	const { createRoamPosthorse, manualRolloverClaim, runManualRollover } =
		await import("../../roam/worker.ts");
	type CompactionTaskId = Awaited<ReturnType<Conversation["compact"]>>;
	const pendingOps = new Set<number>();
	const pendingTokens = new Map<string, { readonly conversationId: number; claimed: boolean }>();
	const claimManualRollover = manualRolloverClaim(pendingTokens);
	const { createExtension } = createRoamPosthorse(workerApi);
	const extension = createExtension(
		{
			enabled: true,
			reserveTokens: 16_384,
			keepRecentTokens: 80,
			backgroundTokens: 0,
		},
		{ claimManualRollover },
	);

	let modelCalls = 0;
	const seenPrompts: string[] = [];
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 128_000, maxTokens: 4_096 }],
	});
	faux.setResponses([
		(context) => {
			modelCalls += 1;
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("First detailed reply ".repeat(40));
		},
		(context) => {
			modelCalls += 1;
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("Second detailed reply ".repeat(40));
		},
		(context) => {
			modelCalls += 1;
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("UNEXPECTED_NATIVE_SUMMARY");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);

	const registry = createRegistry();
	registry.install(extension);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			registry,
			models,
			settings: {
				compaction: {
					enabled: true,
					reserveTokens: 16_384,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
		},
		BACKGROUND_CONTEXT,
	);
	const waitForCleanup = async (): Promise<void> => {
		for (let attempt = 0; attempt < 200; attempt += 1) {
			if (pendingOps.size === 0 && pendingTokens.size === 0) {
				return;
			}
			await new Promise<void>((done) => {
				setTimeout(done, 10);
			});
		}
		assert.fail("timed out waiting for manual rollover cleanup to release state");
	};
	const wrapSnapshot = (
		onSnapshot: (callNumber: number) => Error | null,
	): Parameters<typeof runManualRollover>[0] => {
		let calls = 0;
		return {
			closing: false,
			ready: async () => undefined,
			durable: {
				snapshot: (doc, key, ctx) => {
					calls += 1;
					const err = onSnapshot(calls);
					if (err !== null) {
						return Promise.reject(err);
					}
					return harness.snapshot(doc, key, ctx);
				},
				abortTask: (taskId, ctx) => harness.abortTask(taskId, ctx),
				waitForTask: (taskId, ctx) => harness.waitForTask(taskId, ctx),
			},
		};
	};
	try {
		const root = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		const first = await root.submit(
			{ type: "input", content: "First task turn ".repeat(30) },
			BACKGROUND_CONTEXT,
		);
		await first.wait(BACKGROUND_CONTEXT);
		const second = await root.submit(
			{ type: "input", content: "Second task turn ".repeat(30) },
			BACKGROUND_CONTEXT,
		);
		await second.wait(BACKGROUND_CONTEXT);
		await root.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(modelCalls, 2);

		const scheduled: CompactionTaskId[] = [];
		const compact = root.compact.bind(root);
		const captureCompact = t.mock.method(
			root,
			"compact",
			async (...args: Parameters<typeof compact>) => {
				const taskId = await compact(...args);
				scheduled.push(taskId);
				return taskId;
			},
		);
		// Case 1: LiveDoc snapshot fails immediately after conversation.compact() returns a task ID.
		const failingOpen = wrapSnapshot((calls) =>
			calls === 2 ? new Error("injected LiveDoc snapshot failure") : null,
		);
		await assert.rejects(
			() =>
				runManualRollover(failingOpen, root, pendingOps, pendingTokens, BACKGROUND_CONTEXT),
			/injected LiveDoc snapshot failure/u,
		);
		await waitForCleanup();
		await root.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(
			modelCalls,
			2,
			"early exit after compact() must never drop the claim token and trigger native LLM summarization",
		);
		assert.equal(
			seenPrompts.some((prompt) => prompt.includes("posthorse:rollover:")),
			false,
		);

		// Case 2: Caller cancels the RPC context right after conversation.compact() returns a task ID.
		const abortController = new AbortController();
		const cancelCtx = withAbortSignal(abortController.signal, BACKGROUND_CONTEXT);
		const cancellingOpen = wrapSnapshot((calls) => {
			if (calls === 2) {
				abortController.abort(new Error("caller cancelled rollover RPC"));
			}
			return null;
		});
		await assert.rejects(
			() => runManualRollover(cancellingOpen, root, pendingOps, pendingTokens, cancelCtx),
			/cancelled|abort/iu,
		);
		await waitForCleanup();
		await root.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(modelCalls, 2);
		captureCompact.mock.restore();
		const [olderTaskId, pendingTaskId] = scheduled;
		assert.ok(olderTaskId !== undefined && pendingTaskId !== undefined);

		for (const trigger of ["manual", "threshold", "overflow", "run"] as const) {
			await t.test(
				`a raced ${trigger} keeps the token until the replacement wait resolves`,
				async () => {
					const settled = Promise.withResolvers<boolean>();
					const cleanup = Promise.withResolvers<boolean>();
					let snapshots = 0;
					let aborts = 0;
					let waits = 0;
					const open: ManualRolloverOpen = {
						closing: false,
						ready: async () => undefined,
						durable: {
							snapshot: async () => {
								if (++snapshots === 1) {
									return;
								}
								return trigger === "run"
									? { run: { taskId: olderTaskId, inputs: [], turns: 0 } }
									: {
											compactions: [
												{
													taskId: olderTaskId,
													trigger,
													blocking: false,
													attempt: 0,
												},
											],
										};
							},
							abortTask: async () => {
								aborts++;
								return "marked";
							},
							waitForTask: async (id) => {
								assert.equal(id, pendingTaskId);
								if (++waits === 1) {
									throw new Error("first task wait was rejected");
								}
								cleanup.resolve(true);
								await settled.promise;
								return harness.waitForTask(id, BACKGROUND_CONTEXT);
							},
						},
					};
					const fakeCompact = t.mock.method(root, "compact", async () => pendingTaskId);
					try {
						await assert.rejects(
							() =>
								runManualRollover(
									open,
									root,
									pendingOps,
									pendingTokens,
									BACKGROUND_CONTEXT,
								),
							/wait for the current turn or compaction/iu,
						);
						assert.equal(pendingOps.has(root.id), true);
						assert.equal(pendingTokens.size, 1);
						assert.equal(aborts, 2);
						await cleanup.promise;
						assert.equal(waits, 2);
					} finally {
						fakeCompact.mock.restore();
						settled.resolve(true);
						await waitForCleanup();
					}
				},
			);
		}

		await t.test("a rollover that already committed reports success", async () => {
			// Ensure a new cut is available even if an earlier abort arrived after committing.
			faux.setResponses([fauxAssistantMessage("Another turn ".repeat(40))]);
			const turn = await root.submit(
				{ type: "input", content: "More task context ".repeat(30) },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			await root.waitForIdle(BACKGROUND_CONTEXT);
			let task: CompactionTaskId | undefined;
			const captureWinningTask = t.mock.method(
				root,
				"compact",
				async (...args: Parameters<typeof compact>) => {
					task = await compact(...args);
					return task;
				},
			);
			let attempts = 0;
			const outcome = await runManualRollover(
				{
					closing: false,
					durable: {
						snapshot: async () => {
							if (task === undefined) {
								return;
							}
							const { state } = await harness.waitForTask(task, BACKGROUND_CONTEXT);
							assert.equal(state.outcome.status, "completed");
							return {
								compactions: [
									{
										taskId: olderTaskId,
										trigger: "manual",
										blocking: false,
										attempt: 0,
									},
								],
							};
						},
						waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
						abortTask: (id, ctx) => {
							attempts++;
							return harness.abortTask(id, ctx);
						},
					},
					ready: async () => undefined,
				},
				root,
				pendingOps,
				pendingTokens,
				BACKGROUND_CONTEXT,
			);
			captureWinningTask.mock.restore();
			assert.equal(outcome, "rolled-over");
			assert.equal(attempts, 1);
			assert.equal((await root.context(BACKGROUND_CONTEXT)).head?.kind, CompactionEntry.kind);
		});
		assert.equal(modelCalls, 2);
		assert.equal(pendingOps.size, 0);
		assert.equal(pendingTokens.size, 0);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("Roam context commands localize cancelled rollovers and follow-ups that did not send", async (roam) => {
	const { handleNewContextResult, handleRolloverResult } =
		await import("../../roam/context-command-actions.ts");
	const { messages } = await import("../../roam/messages.ts");
	const translationErrors: unknown[] = [];
	const host = roam.api.createHost({ onError: (error) => translationErrors.push(error) });
	try {
		await host.load(
			[
				{ name: "translations", facet: roam.api.translationsFacet() },
				{
					name: "posthorse-messages-test",
					facet: {
						setup: (_host, self) => {
							self.contribute(roam.api.Translations, messages.translations);
						},
					},
				},
			],
			BACKGROUND_CONTEXT,
		);
		const translations = (await host.registry(roam.api.Translations, BACKGROUND_CONTEXT)).value;
		const en = roam.api.createLanguage("en", translations, (error) =>
			translationErrors.push(error),
		);
		const de = roam.api.createLanguage("de", translations, (error) =>
			translationErrors.push(error),
		);
		const translate = (language: ReturnType<Roam["api"]["createLanguage"]>) =>
			messages.in(language);

		const sent: string[] = [];
		const sendFollowUp = async (text: string) => {
			sent.push(text);
			return { kind: "done" as const, value: text };
		};

		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "", sendFollowUp, t: translate(en) },
			),
			{
				kind: "failed",
				error: "Context rollover was cancelled before finishing.",
			},
		);
		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "Continue the PR", sendFollowUp, t: translate(en) },
			),
			{
				kind: "failed",
				error: "Context rollover was cancelled before finishing; your message was not sent.",
			},
		);
		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "", sendFollowUp, t: translate(de) },
			),
			{
				kind: "failed",
				error: "Der Kontextwechsel wurde abgebrochen, bevor er abgeschlossen war.",
			},
		);
		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "Mach weiter", sendFollowUp, t: translate(de) },
			),
			{
				kind: "failed",
				error: "Der Kontextwechsel wurde abgebrochen, bevor er abgeschlossen war; deine Nachricht wurde nicht gesendet.",
			},
		);
		assert.deepEqual(sent, []);

		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "rolled-over" },
				{ followUp: "Continue after rollover", sendFollowUp, t: translate(en) },
			),
			{ kind: "done", value: "Continue after rollover" },
		);
		assert.deepEqual(sent, ["Continue after rollover"]);

		assert.deepEqual(
			await handleNewContextResult(
				{ kind: "done", value: "already-fresh" },
				{ followUp: "", sendFollowUp, t: translate(en) },
			),
			{ kind: "failed", error: "Context is already fresh." },
		);
		assert.deepEqual(
			await handleNewContextResult(
				{ kind: "done", value: "already-fresh" },
				{ followUp: "Start fresh task", sendFollowUp, t: translate(en) },
			),
			{ kind: "done", value: "Start fresh task" },
		);
		assert.deepEqual(sent, ["Continue after rollover", "Start fresh task"]);
		const failedSend = async () => ({ kind: "failed" as const, error: "Offline." });
		const busySend = async () => ({ kind: "busy" as const });
		for (const [language, reset, rollover, fresh] of [
			[
				en,
				"Context was reset, but your message wasn’t sent.",
				"Context rollover finished, but your message wasn’t sent.",
				"Context was already fresh, but your message wasn’t sent.",
			],
			[
				de,
				"Der Kontext wurde zurückgesetzt, aber deine Nachricht wurde nicht gesendet.",
				"Der Kontextwechsel ist abgeschlossen, aber deine Nachricht wurde nicht gesendet.",
				"Der Kontext war bereits frisch, aber deine Nachricht wurde nicht gesendet.",
			],
		] as const) {
			for (const sender of [undefined, busySend, failedSend]) {
				const options = {
					followUp: "Continue",
					sendFollowUp: sender,
					t: translate(language),
				};
				const detail = sender === failedSend ? " Offline." : "";
				assert.deepEqual(
					await handleNewContextResult({ kind: "done", value: "reset" }, options),
					{
						kind: "failed",
						error: `${reset}${detail}`,
					},
				);
				assert.deepEqual(
					await handleRolloverResult({ kind: "done", value: "rolled-over" }, options),
					{
						kind: "failed",
						error: `${rollover}${detail}`,
					},
				);
				assert.deepEqual(
					await handleNewContextResult({ kind: "done", value: "already-fresh" }, options),
					{ kind: "failed", error: `${fresh}${detail}` },
				);
			}
		}
		assert.match(translate(en)("rolloverUnsupported"), /10,000 usable tokens.*Reply reserve/u);
		assert.match(translate(en)("nothingToRollover"), /retained tail.*\/new-context/u);
		assert.match(
			translate(de)("rolloverUnsupported"),
			/10\.000 nutzbare Tokens.*Antwort-Reserve/u,
		);
		assert.match(translate(de)("nothingToRollover"), /behaltenen Verlauf.*\/new-context/u);
		assert.deepEqual(translationErrors, []);
	} finally {
		await host.close(BACKGROUND_CONTEXT);
	}
});
