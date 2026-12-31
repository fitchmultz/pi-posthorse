import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import type { CompactionHooks, TaskId } from "@earendil-works/pi-durable";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable reminders", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const {
		AgentDoc,
		CompactionEntry,
		GenerationTask,
		MemoryStorage,
		defineExtension,
		defineTool,
		hook,
		section,
	} = await import("@earendil-works/pi-durable");
	const {
		createDefaultPeerCapabilities,
		createPosthorseSoftReminder,
		DEFAULT_SOFT_REMINDER_THRESHOLD,
		POSTHORSE_REMINDER_ENTRY_KIND,
		POSTHORSE_SOFT_REMINDER_TEXT,
	} = await import("../../src/durable/index.ts");
	const { hostSoftReminderConfigured } = await import("../../src/durable/reminder.ts");
	const { effectiveProviderSummary, hostCompactionPolicy } =
		await import("../../src/durable/host.ts");
	const {
		makeModels,
		makeHarness,
		allEntries,
		toolResultText,
		makeExtension,
		makeSummarySupportedExtension,
		WINDOW_POLICY,
		hasBeforeRequest,
	} = await import("./durable-test-helpers.ts");

	await test("a reminder band keeps a legacy threshold and works on band-only hosts", () => {
		const band = { maxTokens: 32_000, fraction: 0.1 };
		const reminder = createPosthorseSoftReminder({ band });
		assert.deepEqual(reminder.band, band);
		assert.equal(reminder.threshold, 0.9);
		assert.equal(
			hostSoftReminderConfigured({ softReminder: { band, hook: reminder.hook } }),
			true,
		);
		assert.equal(hostSoftReminderConfigured({ softReminder: { band } }), false);
		for (const invalid of [
			{ ...band, maxTokens: 0 },
			{ ...band, maxTokens: 1.5 },
			{ ...band, fraction: 0 },
			{ ...band, fraction: 1.01 },
			{ ...band, fraction: Number.NaN },
		]) {
			assert.throws(() => createPosthorseSoftReminder({ band: invalid }), RangeError);
		}
	});

	await test("run policy drives the prompt and budget, and a passive reminder reaches the next request", async () => {
		for (const threshold of [0, -1, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.throws(() => createPosthorseSoftReminder({ threshold }), RangeError);
		}
		const softReminder = createPosthorseSoftReminder();
		assert.equal(softReminder.threshold, DEFAULT_SOFT_REMINDER_THRESHOLD);
		assert.equal(createPosthorseSoftReminder({ threshold: 0.7 }).threshold, 0.7);
		const policy = { ...WINDOW_POLICY, softReminder };
		const automatic = { ...policy, providerSummary: "auto" };
		assert.equal(hostCompactionPolicy({ policy: automatic })?.providerSummary, "off");
		assert.equal(hostCompactionPolicy({ policy: automatic }, true), automatic);
		const disabled = { ...policy, enabled: false };
		assert.equal(
			hostCompactionPolicy({ policy: { ...policy, reserveTokens: "0" } }),
			undefined,
		);
		const { faux, models } = makeModels(16_000);
		assert.equal(
			effectiveProviderSummary("auto", faux.getModel(), () => "window"),
			"auto",
		);
		assert.equal(effectiveProviderSummary("auto", faux.getModel(), undefined), undefined);
		const extension = makeSummarySupportedExtension({
			compaction: { enabled: false, reserveTokens: 1_000 },
			models,
		});
		const guidance = extension.sections?.[0];
		const beforeRequestHook = extension.hooks?.find(
			(entry) => entry.task === GenerationTask.definition.name,
		);
		const toolOnly = makeExtension({
			peer: createDefaultPeerCapabilities("coding-agent-tool-host"),
		}).sections?.[0];
		const budget = extension.tools?.find((tool) => tool.name === "get_context_remaining");
		const notes = extension.tools?.find((tool) => tool.name === "notes");
		assert.ok(guidance && beforeRequestHook && budget && notes && toolOnly);
		if (!hasBeforeRequest(beforeRequestHook.handlers)) {
			throw new Error("expected beforeRequest handler");
		}
		const capturedBeforeRequest = beforeRequestHook.handlers.beforeRequest;
		const sections: string[] = [];
		const restrictedSections: string[] = [];
		const inactiveToolSections: (string | undefined)[] = [];
		const requestReminders: boolean[] = [];
		const probe = defineExtension({
			name: "posthorse",
			sections: [
				section("posthorse", async (input, context) => {
					const model = models.getModel("faux", "faux-1");
					assert.ok(model);
					const configured = {
						...input,
						model: { ...model, contextWindow: 464_000 },
						policy: { ...policy, reserveTokens: 64_000 },
					};
					const numeric = (await guidance.render(configured, context)) ?? "";
					assert.match(
						numeric,
						/Configured context capacity: 464,000 tokens \(not remaining space\)\./u,
					);
					assert.match(numeric, /The rollover line is 400,001 tokens used\./u);
					const inactive = { ...configured, policy: disabled };
					const disabledText = await guidance.render(inactive, context);
					assert.match(disabledText ?? "", /rollover is disabled/u);
					assert.match(
						disabledText ?? "",
						/Configured context capacity: 464,000 tokens/u,
					);
					assert.doesNotMatch(
						disabledText ?? "",
						/Provider summary:|The rollover line is/u,
					);
					assert.doesNotMatch(disabledText ?? "", /rollover is near|After rollover/u);
					const toolText = await toolOnly.render(input, context);
					assert.match(toolText ?? "", /Task notes:/u);
					assert.doesNotMatch(toolText ?? "", /rollover/iu);
					const pinned = {
						...input,
						agent: { ...input.agent, policy: disabled },
						policy,
					};
					const restricted = { ...pinned, agent: { ...pinned.agent, tools: [] } };
					inactiveToolSections.push(await toolOnly.render(restricted, context));
					restrictedSections.push((await guidance.render(restricted, context)) ?? "");
					const text = await guidance.render(pinned, context);
					assert.ok(text !== undefined);
					sections.push(text);
					return text;
				}),
			],
			hooks: [
				hook(GenerationTask, {
					beforeRequest(request, api, context) {
						const pinnedApi = { ...api, policy };
						return capturedBeforeRequest(request, pinnedApi, context);
					},
				}),
			],
			tools: [
				notes,
				defineTool({
					...budget,
					async execute(args, api, context) {
						const inactive = { ...api, policy: disabled };
						const result = await budget.execute(args, inactive, context);
						const text = JSON.stringify(result.output);
						assert.match(text, /Automatic rollover: disabled/u);
						assert.doesNotMatch(text, /Provider summary:/u);
						const reminder = softReminder.hook({
							conversationId: api.conversationId,
							taskId: api.taskId,
							tokens: 12_700,
							threshold: 12_600,
							contextWindow: 16_000,
						});
						assert.equal(reminder.key, "posthorse-reminder:12600:16000");
						assert.deepEqual(reminder.entry, {
							kind: POSTHORSE_REMINDER_ENTRY_KIND,
							data: {
								version: 1,
								text: POSTHORSE_SOFT_REMINDER_TEXT,
								tokens: 12_700,
								threshold: 12_600,
								contextWindow: 16_000,
							},
						});
						await api.commit(async (tx) => {
							Object.assign(await tx.doc(AgentDoc, api.conversationId), {
								softReminderKey: reminder.key,
							});
						}, context);
						const pinned = { ...api, policy };
						return budget.execute(args, pinned, context);
					},
				}),
			],
		});
		const harness = await makeHarness(new MemoryStorage(), [probe], models, { enabled: false });
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			await root.commit(async (tx) => {
				const state = await tx.doc(AgentDoc, root.id);
				Object.assign(state, { softReminderKey: "other-plugin:12600:16000" });
			}, BACKGROUND_CONTEXT);
			faux.setResponses([
				(context: TranscriptContext) => {
					requestReminders.push(
						context.messages.some(
							(message) =>
								message.role === "user" &&
								JSON.stringify(message.content).includes(
									POSTHORSE_SOFT_REMINDER_TEXT,
								),
						),
					);
					return fauxAssistantMessage([fauxToolCall("get_context_remaining", {})], {
						stopReason: "toolUse",
					});
				},
				(context: TranscriptContext) => {
					requestReminders.push(
						context.messages.some(
							(message) =>
								message.role === "user" &&
								JSON.stringify(message.content).includes(
									POSTHORSE_SOFT_REMINDER_TEXT,
								),
						),
					);
					return fauxAssistantMessage("checked");
				},
			]);
			const turn = await root.submit(
				{ type: "input", content: "budget" },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			const text = toolResultText(await allEntries(root), "get_context_remaining");
			assert.match(text, /Rollover line: 14,001 tokens/u);
			assert.match(text, /Provider summary: window/u);
			assert.match(sections[0] ?? "", /Provider summary: window/u);
			assert.match(sections[0] ?? "", /One routine task-note update/u);
			assert.equal(sections[0]?.includes(POSTHORSE_SOFT_REMINDER_TEXT), false);
			assert.equal(
				sections[1],
				sections[0],
				"leading posthorse system prompt section must stay byte-invariant when soft reminder activates",
			);
			assert.deepEqual(requestReminders, [false, true]);
			assert.match(sections[0], /rollover is near.*\nAfter rollover, restore/u);
			assert.equal(restrictedSections.length, 2);
			assert.deepEqual(inactiveToolSections, [undefined, undefined]);
			for (const restricted of restrictedSections) {
				assert.match(restricted, /Provider summary: window/u);
				assert.doesNotMatch(restricted, /One routine task-note update reminder/u);
				assert.equal(restricted.includes(POSTHORSE_SOFT_REMINDER_TEXT), false);
			}
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("beforeRequest caches consumed soft-reminder state so later generations stop at lastScannedEntryId in O(1)", async () => {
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
		const beforeRequestReg = extension.hooks?.find(
			(entry) => entry.task === GenerationTask.definition.name,
		);
		assert.ok(beforeRequestReg);
		if (!hasBeforeRequest(beforeRequestReg.handlers)) {
			throw new Error("expected beforeRequest handler");
		}
		const beforeRequestHandler = beforeRequestReg.handlers.beforeRequest;

		let lastTaskId: TaskId | undefined;
		let onLiveHook:
			| ((api: Parameters<CompactionHooks["beforeCompact"]>[1]) => Promise<void>)
			| undefined;
		const spy = defineExtension({
			name: "reminder-cache-spy",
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
			faux.setResponses([fauxAssistantMessage("initial")]);
			const init = await root.submit({ type: "input", content: "init" }, BACKGROUND_CONTEXT);
			await init.wait(BACKGROUND_CONTEXT);
			assert.ok(lastTaskId !== undefined);

			// Commit the soft-reminder entry, a completed assistant response consuming it, and 150 filler entries.
			const reminder = softReminder.hook({
				conversationId: root.id,
				taskId: lastTaskId,
				tokens: 13_000,
				threshold: 12_600,
				contextWindow: 16_000,
			});
			const reminderEntry = await root.commit(async (tx) => {
				Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: reminder.key });
				const rem = await tx.appendEntry(root.id, reminder.entry);
				await tx.appendEntry(root.id, {
					kind: "pi.assistant",
					model: [fauxAssistantMessage("consumed reminder")],
				});
				for (let index = 0; index < 150; index++) {
					await tx.appendEntry(root.id, {
						kind: "pi.user",
						model: [
							{
								role: "user",
								content: [{ type: "text", text: `post-reminder filler ${index}` }],
								timestamp: 3_000 + index,
							},
						],
					});
				}
				return rem;
			}, BACKGROUND_CONTEXT);

			const plainMessages: Message[] = [
				{ role: "system", content: "", timestamp: 4_000 },
				{
					role: "user",
					content: [{ type: "text", text: "ordinary turn" }],
					timestamp: 4_000,
				},
			];

			const runInstrumented = async (
				liveApi: Parameters<CompactionHooks["beforeCompact"]>[1],
			) => {
				let entriesCalls = 0;
				const seenIds: number[] = [];
				const pinnedApi = {
					...liveApi,
					policy,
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
					{ messages: plainMessages },
					pinnedApi,
					BACKGROUND_CONTEXT,
				);
				return { result, entriesCalls, seenIds };
			};

			// Cold call 1: walks back across >1 page to reminderEntry, sees completed assistant, caches consumed state.
			let coldScan: Awaited<ReturnType<typeof runInstrumented>> | undefined;
			onLiveHook = async (liveApi) => {
				if (coldScan === undefined) {
					coldScan = await runInstrumented(liveApi);
				}
			};
			faux.setResponses([fauxAssistantMessage("cold done")]);
			const t1 = await root.submit({ type: "input", content: "cold" }, BACKGROUND_CONTEXT);
			await t1.wait(BACKGROUND_CONTEXT);
			assert.ok(coldScan !== undefined);
			assert.equal(coldScan.result, undefined);
			assert.ok(
				coldScan.entriesCalls >= 2,
				`expected multi-page cold scan, got ${coldScan.entriesCalls}`,
			);
			assert.ok(coldScan.seenIds.includes(reminderEntry.id));

			// Append 2 ordinary entries; warm call 2 must stop at lastScannedEntryId in 1 small page without reaching reminderEntry.
			const tipBeforeWarm = (await allEntries(root)).at(-1)?.id ?? 0;
			await root.commit(async (tx) => {
				for (let index = 0; index < 2; index++) {
					await tx.appendEntry(root.id, {
						kind: "pi.user",
						model: [
							{
								role: "user",
								content: [{ type: "text", text: `after consumed ${index}` }],
								timestamp: 5_000 + index,
							},
						],
					});
				}
			}, BACKGROUND_CONTEXT);

			let warmScan: Awaited<ReturnType<typeof runInstrumented>> | undefined;
			onLiveHook = async (liveApi) => {
				if (warmScan === undefined) {
					warmScan = await runInstrumented(liveApi);
				}
			};
			faux.setResponses([fauxAssistantMessage("warm done")]);
			const t2 = await root.submit({ type: "input", content: "warm" }, BACKGROUND_CONTEXT);
			await t2.wait(BACKGROUND_CONTEXT);
			assert.ok(warmScan !== undefined);
			assert.equal(warmScan.result, undefined);
			assert.equal(
				warmScan.entriesCalls,
				1,
				"consumed reminder check must take strictly 1 delta page",
			);
			const minSeen = Math.min(...warmScan.seenIds);
			assert.ok(
				minSeen > reminderEntry.id && minSeen >= tipBeforeWarm - 16,
				`consumed reminder delta scan must not re-walk to reminderEntry (minSeen=${minSeen}, reminder=${reminderEntry.id}, tipBefore=${tipBeforeWarm})`,
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("Quoting a reminder does not consume it; a length stop does, even across compaction", async () => {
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
	});

	await test("system prompt section stays byte-invariant across note writes and soft-reminder delivery/consumption", async () => {
		const { faux, models } = makeModels(16_000);
		const softReminder = createPosthorseSoftReminder();
		const policy = { ...WINDOW_POLICY, softReminder };
		const baseExt = makeSummarySupportedExtension({ models });
		const baseSection = baseExt.sections?.[0];
		const baseBeforeRequest = baseExt.hooks?.find(
			(entry) => entry.task === GenerationTask.definition.name,
		);
		assert.ok(baseSection && baseBeforeRequest);
		if (!hasBeforeRequest(baseBeforeRequest.handlers)) {
			throw new Error("expected beforeRequest handler");
		}
		const runBeforeRequest = baseBeforeRequest.handlers.beforeRequest;
		let lastTaskId: TaskId | undefined;
		const wrapped = defineExtension({
			name: "posthorse",
			tools: baseExt.tools ?? [],
			sections: [
				section("posthorse", (input, context) => {
					const pinnedInput = { ...input, policy };
					return baseSection.render(pinnedInput, context);
				}),
			],
			hooks: [
				...(baseExt.hooks ?? []).filter(
					(entry) => entry.task !== GenerationTask.definition.name,
				),
				hook(GenerationTask, {
					beforeRequest(request, api, context) {
						lastTaskId = api.taskId;
						const pinnedApi = { ...api, policy };
						return runBeforeRequest(request, pinnedApi, context);
					},
				}),
			],
		});
		const harness = await makeHarness(new MemoryStorage(), [wrapped], models, {
			enabled: true,
			reserveTokens: 2_000,
		});
		const capturedSections: string[] = [];
		const capturedReminderFlags: boolean[] = [];
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			const capture = (context: TranscriptContext): void => {
				for (const message of context.messages) {
					if (
						message.role === "system" &&
						"sections" in message &&
						typeof message.sections["posthorse"] === "string"
					) {
						capturedSections.push(message.sections["posthorse"]);
					}
				}
				capturedReminderFlags.push(
					context.messages.some(
						(message) =>
							message.role === "user" &&
							JSON.stringify(message.content).includes(POSTHORSE_SOFT_REMINDER_TEXT),
					),
				);
			};
			faux.setResponses([
				(context) => {
					capture(context);
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"notes",
								{ op: "write", path: "task.md", content: "v1" },
								{ id: "nw-1" },
							),
						],
						{ stopReason: "toolUse" },
					);
				},
				(context) => {
					capture(context);
					return fauxAssistantMessage("saved note 1");
				},
				(context) => {
					capture(context);
					return fauxAssistantMessage("acknowledged reminder");
				},
				(context) => {
					capture(context);
					return fauxAssistantMessage("after reminder consumed");
				},
			]);
			const t1 = await root.submit(
				{ type: "input", content: "write a note" },
				BACKGROUND_CONTEXT,
			);
			await t1.wait(BACKGROUND_CONTEXT);

			// Simulate Durable firing the passive soft reminder entry + marking AgentDoc.softReminderKey.
			assert.ok(lastTaskId !== undefined);
			const reminder = softReminder.hook({
				conversationId: root.id,
				taskId: lastTaskId,
				tokens: 13_000,
				threshold: 12_600,
				contextWindow: 16_000,
			});
			await root.commit(async (tx) => {
				Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: reminder.key });
				await tx.appendEntry(root.id, {
					kind: reminder.entry.kind,
					data: reminder.entry.data,
				});
			}, BACKGROUND_CONTEXT);

			const t2 = await root.submit(
				{ type: "input", content: "next step" },
				BACKGROUND_CONTEXT,
			);
			await t2.wait(BACKGROUND_CONTEXT);

			// Once the assistant answered after the reminder entry, subsequent turns must NOT repeat it.
			const t3 = await root.submit(
				{ type: "input", content: "third step" },
				BACKGROUND_CONTEXT,
			);
			await t3.wait(BACKGROUND_CONTEXT);

			assert.equal(capturedSections.length, 4);
			for (const sectionText of capturedSections) {
				assert.equal(sectionText, capturedSections[0]);
				assert.equal(sectionText.includes("saved)"), false, sectionText);
				assert.equal(
					sectionText.includes(POSTHORSE_SOFT_REMINDER_TEXT),
					false,
					sectionText,
				);
			}
			assert.deepEqual(capturedReminderFlags, [false, false, true, false]);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});
}
