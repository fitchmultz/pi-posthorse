import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import type {
	CompactionHooks,
	CompactionSettings,
	GenerationHooks,
	TaskId,
} from "@earendil-works/pi-durable";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable companion recovery", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { CompactionEntry, GenerationTask, MemoryStorage, defineExtension, hook, AgentDoc } =
		await import("@earendil-works/pi-durable");
	const { AUTO_HANDOFF_PREFIX, DURABLE_SUMMARY_PREFIX, DURABLE_SUMMARY_SUFFIX } =
		await import("../../src/core-contracts.ts");
	const {
		makeModels,
		makeHarness,
		makeExtension,
		hasBeforeRequest,
		allEntries,
		makeSummarySupportedExtension,
	} = await import("./durable-test-helpers.ts");
	const { createPosthorseSoftReminder, POSTHORSE_SOFT_REMINDER_TEXT } =
		await import("../../src/durable/index.ts");

	function user(content: string, timestamp: number): Extract<Message, { role: "user" }> {
		return { role: "user", content: [{ type: "text", text: content }], timestamp };
	}

	function summary(body: string, timestamp: number) {
		return user(`${DURABLE_SUMMARY_PREFIX}${body}${DURABLE_SUMMARY_SUFFIX}`, timestamp);
	}

	async function fixture(t: TestContext) {
		const { faux, models } = makeModels(16_000);
		const compaction = {
			enabled: true,
			reserveTokens: 2_000,
			keepRecentTokens: 80,
			backgroundTokens: 0,
		};
		const extension = makeExtension({ models, compaction });
		const registration = extension.hooks?.find(
			(entry) => entry.task === GenerationTask.definition.name,
		);
		assert.ok(registration && hasBeforeRequest(registration.handlers));
		const { beforeRequest } = registration.handlers;
		let probe: GenerationHooks["beforeRequest"] | undefined;
		const spy = defineExtension({
			name: "companion-probe",
			hooks: [
				hook(GenerationTask, {
					beforeRequest(request, api, context) {
						return probe?.(request, api, context);
					},
				}),
			],
		});
		const harness = await makeHarness(new MemoryStorage(), [spy], models, compaction);
		t.after(() => harness.close(BACKGROUND_CONTEXT));
		const root = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		return {
			root,
			async request(this: void, messages?: Message[]) {
				let result: Awaited<ReturnType<typeof beforeRequest>>;
				let called = false;
				probe = async (request, api, context) => {
					called = true;
					result = await beforeRequest(
						messages === undefined ? request : { messages },
						api,
						context,
					);
				};
				faux.setResponses([fauxAssistantMessage("done")]);
				const turn = await root.submit(
					{ type: "input", content: "Continue" },
					BACKGROUND_CONTEXT,
				);
				assert.equal((await turn.wait(BACKGROUND_CONTEXT)).status, "done");
				assert.equal(called, true);
				return result;
			},
		};
	}

	await test("Omitting a turn removes its input and orphaned tool results from companion recovery", async (t) => {
		const { root, request } = await fixture(t);
		const fallback = summary("Native fallback", 2_000);
		const retained = { ...user("kept-tail", 1_500), origin: { kind: "human" as const } };
		const sameText = { ...retained, origin: { kind: "agent" as const, name: "reviewer" } };
		await root.commit(async (tx) => {
			const secret = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [user("OMITTED_OWNER_INPUT", 1_000)],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [user("SURVIVING_OWNER_GOAL", 1_050)],
			});
			const calls = await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage(
						[
							fauxToolCall("bash", { command: "secret-cmd" }, { id: "error" }),
							fauxToolCall("codemode", { code: "edit secret" }, { id: "file" }),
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
						toolCallId: "error",
						toolName: "bash",
						content: [{ type: "text", text: "ORPHAN_SECRET_FAILURE" }],
						isError: true,
						timestamp: 1_100,
					},
					{
						role: "toolResult",
						toolCallId: "file",
						toolName: "codemode",
						content: [{ type: "text", text: "ok" }],
						isError: false,
						timestamp: 1_101,
						details: {
							calls: [
								{
									name: "edit",
									status: "ok",
									subject: { path: "src/orphan-secret.ts" },
								},
							],
						},
					},
				],
			});
			const kept = await tx.appendEntry(root.id, { kind: "pi.user", model: [retained] });
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: kept.id,
				model: [fallback],
				data: { reason: "threshold" },
			});
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				edits: [
					{ target: secret.id, action: "omit" },
					{ target: calls.id, action: "omit" },
				],
			});
		}, BACKGROUND_CONTEXT);

		const result = await request([
			{ role: "system", content: "", timestamp: 2_000 },
			fallback,
			sameText,
			retained,
		]);
		assert.ok(result);
		assert.deepEqual(result.messages[3], retained);
		const recovery = JSON.stringify(result.messages[4]?.content);
		assert.match(recovery, /SURVIVING_OWNER_GOAL/u);
		assert.doesNotMatch(
			recovery,
			/OMITTED_OWNER_INPUT|ORPHAN_SECRET_FAILURE|src\/orphan-secret\.ts/u,
		);
	});

	await test("Companion recovery follows a retained edit on both Durable projection paths", async (t) => {
		const { root, request } = await fixture(t);
		const agent = { kind: "agent" as const, name: "reviewer" };
		const original = { ...user("original retained request", 1_500), origin: agent };
		const raw = {
			...user("edited retained request", 1_600),
			origin: { kind: "human" as const },
		};
		const fallback = summary("Native fallback", 2_000);
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [user("prior owner goal", 1_000)],
			});
			const target = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [original],
			});
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: target.id,
				model: [fallback],
				data: { reason: "threshold" },
			});
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				edits: [{ target: target.id, action: "replace", messages: [raw] }],
			});
		}, BACKGROUND_CONTEXT);
		const projected = { ...raw, origin: agent };
		for (const requestMessages of [
			undefined,
			[fallback, projected, user("next request", 3_000)],
		]) {
			const result = await request(requestMessages);
			assert.ok(result);
			const transcript = result.messages.map((message) => JSON.stringify(message.content));
			const retainedAt = transcript.findIndex((text) =>
				text.includes("edited retained request"),
			);
			assert.ok(retainedAt !== -1);
			assert.match(transcript[retainedAt + 1] ?? "", /prior owner goal/u);
		}
	});

	await test("Companion recovery follows a retained length stop and honors older compaction edits", async (t) => {
		const { root, request } = await fixture(t);
		const truncated = fauxAssistantMessage("truncated reply", {
			stopReason: "length",
			timestamp: 1_400,
		});
		const fallback = summary("Native fallback", 2_000);
		await root.commit(async (tx) => {
			const secret = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [user("OLDER_OMITTED_INPUT", 1_000)],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [user("OLDER_SURVIVING_INPUT", 1_100)],
			});
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: secret.id,
				data: { reason: "threshold" },
				edits: [{ target: secret.id, action: "omit" }],
			});
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: secret.id,
				data: { reason: "threshold" },
			});
			const kept = await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [truncated],
			});
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: kept.id,
				model: [fallback],
				data: { reason: "threshold" },
			});
		}, BACKGROUND_CONTEXT);

		const next = user("Continue now", 2_500);
		const result = await request([
			{ role: "system", content: "", timestamp: 2_000 },
			fallback,
			truncated,
			next,
		]);
		assert.ok(result);
		assert.deepEqual(result.messages[2], truncated);
		assert.deepEqual(result.messages[4], next);
		const recovery = JSON.stringify(result.messages[3]?.content);
		assert.match(recovery, /OLDER_SURVIVING_INPUT/u);
		assert.doesNotMatch(recovery, /OLDER_OMITTED_INPUT/u);
	});

	await test("Editing the compaction head invalidates the companion recovery decision", async (t) => {
		const { root, request } = await fixture(t);
		const retained = user("retained input", 1_100);
		const posthorse = summary(`${AUTO_HANDOFF_PREFIX}\nPosthorse record`, 1_200);
		const native = summary("Native summary", 1_200);
		const head = await root.commit(async (tx) => {
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [user("BEFORE_HEAD_EDIT", 1_000)],
			});
			const kept = await tx.appendEntry(root.id, { kind: "pi.user", model: [retained] });
			return tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: kept.id,
				model: [posthorse],
				data: { reason: "threshold" },
			});
		}, BACKGROUND_CONTEXT);

		const run = (projectedSummary: Message) =>
			request([
				{ role: "system", content: "", timestamp: 1_200 },
				projectedSummary,
				retained,
			]);
		assert.equal(await run(posthorse), undefined);
		for (const [replacement, expectRecovery] of [
			[native, true],
			[posthorse, false],
		] as const) {
			await root.commit(async (tx) => {
				await tx.appendEntry(root.id, {
					kind: "pi.user",
					edits: [{ target: head.id, action: "replace", messages: [replacement] }],
				});
			}, BACKGROUND_CONTEXT);
			const result = await run(replacement);
			if (expectRecovery) {
				assert.match(JSON.stringify(result?.messages[3]?.content), /BEFORE_HEAD_EDIT/u);
			} else {
				assert.equal(result, undefined);
			}
		}
	});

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
		const harness = await makeHarness(
			new MemoryStorage(),
			[extension, spy],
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
				assert.ok(
					injectedText.includes("OWNER_INTENT_BEFORE_PROVIDER_SUMMARY"),
					injectedText,
				);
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
					fauxAssistantMessage(
						[fauxToolCall("read", { path: "src/a.ts" }, { id: "tc-1" })],
						{
							stopReason: "toolUse",
						},
					),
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
					fauxAssistantMessage(
						[fauxToolCall("read", { path: "src/a.ts" }, { id: "tc-2" })],
						{
							stopReason: "toolUse",
						},
					),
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
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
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
							content: [
								{ type: "text", text: "RETAINED_TAIL_FAILURE: checksum error" },
							],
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
			const editedCompanionText = JSON.stringify(
				liveAfterEditMessages[companionIdx]?.content,
			);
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

	await test("beforeRequest handles omitted-system messages, prefers payload timestamp, and ignores replace edits on provider-summary heads", async () => {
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
			const standIn = {
				role: "user" as const,
				origin: { kind: "pi" as const },
				content: "Summary of the earlier conversation:\n\nstand-in",
				timestamp: 500,
			};
			const omittedSystemMessages: Message[] = [
				standIn,
				{
					role: "user",
					content: [{ type: "text", text: "IMP121_RETAINED_USER" }],
					timestamp: 300,
				},
			];
			let omittedResult: Awaited<ReturnType<GenerationHooks["beforeRequest"]>> | undefined;
			let humanResult: Awaited<ReturnType<GenerationHooks["beforeRequest"]>> | undefined;
			onLiveHook = async (liveApi) => {
				if (omittedResult === undefined) {
					const pinnedApi = { ...liveApi, policy };
					omittedResult = await beforeRequestHandler(
						{ messages: omittedSystemMessages },
						pinnedApi,
						BACKGROUND_CONTEXT,
					);
					const human = { ...standIn, origin: { kind: "human" as const } };
					humanResult = await beforeRequestHandler(
						{ messages: [human, ...omittedSystemMessages.slice(1)] },
						pinnedApi,
						BACKGROUND_CONTEXT,
					);
				}
			};
			faux.setResponses([fauxAssistantMessage("after probe")]);
			const probe = await root.submit(
				{ type: "input", content: "probe" },
				BACKGROUND_CONTEXT,
			);
			await probe.wait(BACKGROUND_CONTEXT);
			assert.ok(omittedResult !== undefined);
			const joinedOmitted = JSON.stringify(omittedResult.messages);
			assert.ok(joinedOmitted.includes("IMP121_COMPACTED_GOAL"), joinedOmitted);
			assert.ok(joinedOmitted.includes(POSTHORSE_SOFT_REMINDER_TEXT), joinedOmitted);
			assert.doesNotMatch(
				JSON.stringify(humanResult?.messages ?? []),
				/IMP121_COMPACTED_GOAL/u,
			);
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
}
