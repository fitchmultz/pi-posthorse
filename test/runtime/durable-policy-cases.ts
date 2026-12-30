import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
	GenerationTask,
	MemoryStorage,
	ResetEntry,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
	type CompactionHooks,
	type CompactionSettings,
	type TaskId,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { AUTO_HANDOFF_PREFIX } from "../../src/core-contracts.ts";
import {
	buildDurableRecoveryRecord,
	createDefaultPeerCapabilities,
	createPosthorseDurableExtensionWithPrimitives,
	createPosthorseSoftReminder,
	DEFAULT_SOFT_REMINDER_THRESHOLD,
	POSTHORSE_REMINDER_ENTRY_KIND,
	POSTHORSE_SOFT_REMINDER_TEXT,
	type DurableMessage,
	type PosthorsePeerCapabilitiesV1,
} from "../../src/durable/index.ts";
import { hostSoftReminderConfigured } from "../../src/durable/reminder.ts";
import { activeContextUsage } from "../../src/durable/core.ts";
import {
	durableBudget,
	durableUnsupportedGuidance,
	effectiveProviderSummary,
	hostCompactionPolicy,
	storedProviderSummary,
} from "../../src/durable/host.ts";
import { hostProviderSummaryRequest } from "../../src/durable/recovery.ts";
import {
	makeModels,
	makeHarness,
	allEntries,
	toolResultText,
	toolResultError,
	makeExtension,
	makeSummarySupportedExtension,
	WINDOW_POLICY,
	hasBeforeCompact,
	hasBeforeRequest,
} from "./durable-test-helpers.ts";

await test("a reminder band keeps a legacy threshold and works on band-only hosts", () => {
	const band = { maxTokens: 32_000, fraction: 0.1 };
	const reminder = createPosthorseSoftReminder({ band });
	assert.deepEqual(reminder.band, band);
	assert.equal(reminder.threshold, 0.9);
	assert.equal(hostSoftReminderConfigured({ softReminder: { band, hook: reminder.hook } }), true);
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
	assert.equal(hostCompactionPolicy({ policy: { ...policy, reserveTokens: "0" } }), undefined);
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
				assert.match(disabledText ?? "", /Configured context capacity: 464,000 tokens/u);
				assert.doesNotMatch(disabledText ?? "", /Provider summary:|The rollover line is/u);
				assert.doesNotMatch(disabledText ?? "", /rollover is near|After rollover/u);
				const toolText = await toolOnly.render(input, context);
				assert.match(toolText ?? "", /Task notes:/u);
				assert.doesNotMatch(toolText ?? "", /rollover/iu);
				const pinned = { ...input, agent: { ...input.agent, policy: disabled }, policy };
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
							JSON.stringify(message.content).includes(POSTHORSE_SOFT_REMINDER_TEXT),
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
							JSON.stringify(message.content).includes(POSTHORSE_SOFT_REMINDER_TEXT),
					),
				);
				return fauxAssistantMessage("checked");
			},
		]);
		const turn = await root.submit({ type: "input", content: "budget" }, BACKGROUND_CONTEXT);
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

await test("a native provider request delegates the cut, while a policy preference alone does not", async () => {
	const base = createDefaultPeerCapabilities("durable");
	const extension = makeExtension({
		peer: { ...base, compaction: { ...base.compaction, mode: "all" } },
		compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 40 },
	});
	const handlers = extension.hooks?.[0]?.handlers;
	assert.ok(handlers && hasBeforeCompact(handlers));
	assert.equal(
		hostProviderSummaryRequest({ providerSummary: { provider: "unknown", mode: "prefix" } }),
		undefined,
	);
	const probe = defineExtension({
		name: "native-request",
		hooks: [
			hook(CompactionTask, {
				async beforeCompact(compaction, api, context) {
					for (const providerSummary of [
						{ provider: "anthropic", mode: "prefix" },
						{ provider: "openai-responses", mode: "window" },
					] as const) {
						const native = { ...compaction, providerSummary };
						assert.equal(await handlers.beforeCompact(native, api, context), undefined);
					}
					const unsupported = { ...compaction, policy: WINDOW_POLICY };
					return handlers.beforeCompact(unsupported, api, context);
				},
			}),
		],
	});
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [probe], models, {
		enabled: false,
		keepRecentTokens: 40,
	});
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		for (const content of ["original goal ".repeat(100), "continue ".repeat(80)]) {
			const turn = await root.submit({ type: "input", content }, BACKGROUND_CONTEXT);
			await turn.wait(BACKGROUND_CONTEXT);
		}
		await harness.waitForTask(
			await root.compact(undefined, BACKGROUND_CONTEXT),
			BACKGROUND_CONTEXT,
		);
		const placed = (await allEntries(root)).find((entry) => CompactionEntry.is(entry));
		assert.ok(placed && JSON.stringify(placed.model).includes(AUTO_HANDOFF_PREFIX));
		assert.equal(faux.state.callCount, 2);
		const { model: _text, ...marker } = placed;
		const payload = {
			provider: "openai",
			api: "openai-responses",
			model: "faux-1",
			scope: "window",
			outputTokens: 42,
			block: { type: "compaction", encrypted_content: "opaque" },
		};
		const checkpoint = {
			type: "providerSummary",
			provider: "openai-responses",
			mode: "window",
			boundaryEntry: placed.id,
			payload,
			leadingDeclarations: [],
		};
		const summary = storedProviderSummary({
			...marker,
			data: { providerSummary: [checkpoint] },
		});
		assert.ok(summary);
		for (const invalid of [
			{ scope: "prefix" },
			{ block: { type: "compaction", encrypted_content: "" } },
			{ timestamp: "now" },
			{ cacheIdentity: 42 },
			{ outputTokens: "42" },
		]) {
			const malformed = { ...checkpoint, payload: { ...payload, ...invalid } };
			assert.equal(
				storedProviderSummary({ ...marker, data: { providerSummary: [malformed] } }),
				undefined,
			);
		}
		assert.deepEqual(summary.messages, [
			{
				role: "system",
				content: "",
				timestamp: 0,
				providerSummary: payload,
			},
		]);
		assert.equal(summary.boundaryEntry, placed.id);
		assert.deepEqual(summary.boundary, {
			role: "system",
			content: "",
			timestamp: 0,
			providerSummaryBoundary: true,
		});
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("blocking threshold and overflow rollovers use zero LLM summary calls, while manual compact summarizes natively", async () => {
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 2_000,
		keepRecentTokens: 120,
		backgroundTokens: 0,
	};
	const { faux, models } = makeModels(12_000);
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ compaction })],
		models,
		compaction,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);

		const bigA = `First owner goal: ship durable support. ${"alpha ".repeat(4_000)}`;
		const bigB = `Second owner detail: preserve edits. ${"beta ".repeat(4_000)}`;
		faux.setResponses([
			fauxAssistantMessage("ack one"),
			fauxAssistantMessage("ack two"),
			fauxAssistantMessage("after rollover"),
		]);
		const s1 = await root.submit({ type: "input", content: bigA }, BACKGROUND_CONTEXT);
		await s1.wait(BACKGROUND_CONTEXT);
		const s2 = await root.submit({ type: "input", content: bigB }, BACKGROUND_CONTEXT);
		await s2.wait(BACKGROUND_CONTEXT);

		const s3 = await root.submit(
			{ type: "input", content: "continue now" },
			BACKGROUND_CONTEXT,
		);
		await s3.wait(BACKGROUND_CONTEXT);

		const entriesAfterThreshold = await allEntries(root);
		const autoCompactions = entriesAfterThreshold.filter(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(autoCompactions.length >= 1, "expected threshold compaction");
		const autoSummaryText =
			autoCompactions[0]?.model?.[0]?.role === "user" &&
			Array.isArray(autoCompactions[0].model[0].content)
				? autoCompactions[0].model[0].content
						.flatMap((part) => (part.type === "text" ? [part.text] : []))
						.join("")
				: "";
		assert.ok(autoSummaryText.includes(AUTO_HANDOFF_PREFIX));
		// Zero extra LLM summarization calls: exactly 3 assistant responses were issued.
		assert.equal(faux.state.callCount, 3);

		// Overflow compaction also avoids LLM summarization (use a large context window
		// so threshold compaction does not preempt the provider overflow response).
		const overflowCompaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 200,
			keepRecentTokens: 80,
			backgroundTokens: 0,
		};
		const overflowSetup = makeModels(16_000);
		const overflowHarness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ compaction: overflowCompaction })],
			overflowSetup.models,
			overflowCompaction,
		);
		try {
			const overflowRoot = await overflowHarness.root(BACKGROUND_CONTEXT);
			await overflowRoot.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			overflowSetup.faux.setResponses([
				fauxAssistantMessage("seed before overflow"),
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "prompt is too long: 20000 tokens > 16000 maximum",
				}),
				fauxAssistantMessage("recovered from overflow"),
			]);
			const overflowSeed = await overflowRoot.submit(
				{ type: "input", content: "Overflow seed message" },
				BACKGROUND_CONTEXT,
			);
			await overflowSeed.wait(BACKGROUND_CONTEXT);
			const overflowSub = await overflowRoot.submit(
				{ type: "input", content: "Overflow trigger message" },
				BACKGROUND_CONTEXT,
			);
			await overflowSub.wait(BACKGROUND_CONTEXT);
			const entriesAfterOverflow = await allEntries(overflowRoot);
			const overflowEntry = entriesAfterOverflow.find(
				(entry) => CompactionEntry.is(entry) && entry.data.reason === "overflow",
			);
			assert.ok(overflowEntry !== undefined, "expected overflow compaction");
			assert.ok(JSON.stringify(overflowEntry.model).includes(AUTO_HANDOFF_PREFIX));
			assert.equal(overflowSetup.faux.state.callCount, 3);
		} finally {
			await overflowHarness.close(BACKGROUND_CONTEXT);
		}

		// Manual compact() is unclaimed when compactionMode is "automatic" and calls the model once.
		const beforeManualCalls = faux.state.callCount;
		faux.setResponses([fauxAssistantMessage("native manual summary")]);
		const manualTaskId = await root.compact("summarize briefly", BACKGROUND_CONTEXT);
		await harness.waitForTask(manualTaskId, BACKGROUND_CONTEXT);
		assert.equal(faux.state.callCount, beforeManualCalls + 1);
		const entriesAfterManual = await allEntries(root);
		const manual = entriesAfterManual.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
		);
		assert.ok(manual !== undefined);
		const manualText = JSON.stringify(manual.model);
		assert.ok(manualText.includes("native manual summary"));
		assert.equal(manualText.includes(AUTO_HANDOFF_PREFIX), false);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("background compaction uses Posthorse recovery and no-cut history completes cleanly", async () => {
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 2_000,
		keepRecentTokens: 120,
		backgroundTokens: 1_000,
	};
	const { faux, models } = makeModels(13_000);
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ compaction })],
		models,
		compaction,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);

		// Too little history to cut: manual compact completes without adding a compaction entry.
		const noCutTask = await root.compact(undefined, BACKGROUND_CONTEXT);
		const noCutResult = await harness.waitForTask(noCutTask, BACKGROUND_CONTEXT);
		assert.equal(noCutResult.state.outcome.status, "completed");
		assert.deepEqual(noCutResult.state.outcome.result, {});

		// Crossing background threshold (10,000) without crossing blocking threshold (11,000)
		// triggers a background compaction (owner === undefined, background === true)
		// with zero LLM summarization calls.
		const beforeBgCalls = faux.state.callCount;
		faux.setResponses([
			fauxAssistantMessage("bg seed ack"),
			fauxAssistantMessage("bg trigger ack"),
		]);
		const bgSub1 = await root.submit(
			{ type: "input", content: `Background seed ${"epsilon ".repeat(2_100)}` },
			BACKGROUND_CONTEXT,
		);
		await bgSub1.wait(BACKGROUND_CONTEXT);
		const bgSub2 = await root.submit(
			{ type: "input", content: `Background trigger ${"zeta ".repeat(3_800)}` },
			BACKGROUND_CONTEXT,
		);
		await bgSub2.wait(BACKGROUND_CONTEXT);
		// A generation may place the queued write, so its byTaskId need not be the
		// compaction task. Follow the compaction's submission to the placed entry.
		const tasks = await root.commit(
			(tx) =>
				tx.scanTasks(
					{
						conversationId: root.id,
						kind: CompactionTask.definition.name,
						background: true,
					},
					1,
				),
			BACKGROUND_CONTEXT,
		);
		const task = tasks.items[0];
		assert.ok(task, "expected background threshold CompactionTask");
		const backgroundTask = await harness.waitForTask(task.id, BACKGROUND_CONTEXT);
		assert.equal(backgroundTask.kind, CompactionTask.definition.name);
		assert.equal(backgroundTask.owner, undefined);
		assert.equal(backgroundTask.background, true);
		assert.equal(backgroundTask.state.outcome.status, "completed");
		const write = await root.commit(
			(tx) => tx.submissionByRequest(root.id, `compaction:${backgroundTask.id}`),
			BACKGROUND_CONTEXT,
		);
		assert.ok(write);
		const submission = await harness.submission(write.id, BACKGROUND_CONTEXT);
		assert.ok(submission);
		const placed = await submission.wait(BACKGROUND_CONTEXT);
		assert.equal(placed.status, "done");
		const bgCompaction = (await allEntries(root)).find((entry) => entry.id === placed.entry);
		assert.ok(CompactionEntry.is(bgCompaction));
		assert.equal(bgCompaction.data.reason, "threshold");
		assert.ok(JSON.stringify(bgCompaction.model).includes(AUTO_HANDOFF_PREFIX));
		assert.equal(faux.state.callCount, beforeBgCalls + 2);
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
						edits: [{ target: result.id, action: "replace", messages: [toolResult] }],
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

await test("new_context still accepts a handoff when the usable budget equals the page margin", async () => {
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{
				model: { provider: "faux", modelId: "faux-1" },
				compaction: { reserveTokens: 15_000, backgroundTokens: 0 },
			},
			BACKGROUND_CONTEXT,
		);
		const handoff = "Continue with the next step";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("new_context", { handoff })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("continued"),
		]);
		const turn = await root.submit({ type: "input", content: "reset" }, BACKGROUND_CONTEXT);
		await turn.wait(BACKGROUND_CONTEXT);
		const entries = await allEntries(root);
		assert.equal(entries.find((entry) => ResetEntry.is(entry))?.model?.[0]?.content, handoff);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("new_context handoff limits follow the native usable-budget fallback and rollover line", async () => {
	for (const { reserveTokens, handoffLength, accepted } of [
		{ reserveTokens: 14_999, handoffLength: 8, accepted: true },
		{ reserveTokens: 7_000, handoffLength: 18_000, accepted: true },
		{ reserveTokens: 5_999, handoffLength: 18_004, accepted: true },
		{ reserveTokens: 5_999, handoffLength: 18_005, accepted: false },
	] as const) {
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{
					model: { provider: "faux", modelId: "faux-1" },
					compaction: { reserveTokens, backgroundTokens: 0 },
				},
				BACKGROUND_CONTEXT,
			);
			const handoff = "x".repeat(handoffLength);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("new_context", { handoff })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("continued"),
			]);
			const turn = await root.submit({ type: "input", content: "reset" }, BACKGROUND_CONTEXT);
			await turn.wait(BACKGROUND_CONTEXT);
			const entries = await allEntries(root);
			const reset = entries.find((entry) => ResetEntry.is(entry));
			if (accepted) {
				assert.equal(reset?.model?.[0]?.content, handoff);
			} else {
				assert.equal(reset, undefined);
				assert.equal(toolResultError(entries, "new_context"), true);
			}
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	}
});

await test("new_context rejects nested calls, applies the last handoff despite sibling errors, and preserves history", async () => {
	const { faux, models } = makeModels(16_000);
	const nestedCaller = defineExtension({
		name: "nested-caller",
		tools: [
			defineTool({
				name: "call_nested",
				description: "Calls another tool nested.",
				parameters: {
					type: "object",
					properties: { target: { type: "string" } },
					required: ["target"],
				},
				async execute(rawArgs, api, context) {
					const target =
						typeof rawArgs === "object" &&
						rawArgs !== null &&
						"target" in rawArgs &&
						typeof rawArgs.target === "string"
							? rawArgs.target
							: "";
					const result = await api.executeTool(
						target,
						{ handoff: "forbidden nested reset" },
						context,
					);
					return {
						output: [{ type: "text", text: JSON.stringify(result) }],
						isError: result.isError,
					};
				},
			}),
		],
	});
	const harness = await makeHarness(new MemoryStorage(), [makeExtension(), nestedCaller], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("call_nested", { target: "new_context" }, { id: "n1" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("nested rejected"),
			fauxAssistantMessage(
				[
					fauxToolCall("new_context", { handoff: "Superseded" }, { id: "r0" }),
					fauxToolCall(
						"notes",
						{ op: "write", path: "../bad.md", content: "state" },
						{ id: "w1" },
					),
					fauxToolCall(
						"new_context",
						{ handoff: "Continue with milestone B" },
						{ id: "r1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("after reset"),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"history",
						{ op: "search", query: "unique-alpha-token" },
						{ id: "h1" },
					),
					fauxToolCall("history", { op: "search", query: "call_nested" }, { id: "h2" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("found history"),
		]);
		const first = await root.submit(
			{
				type: "input",
				content: `Remember ${"İ".repeat(100)}😀${"a".repeat(79)}unique-alpha-token${"b".repeat(79)}😀`,
			},
			BACKGROUND_CONTEXT,
		);
		await first.wait(BACKGROUND_CONTEXT);
		const second = await root.submit(
			{ type: "input", content: "reset now" },
			BACKGROUND_CONTEXT,
		);
		await second.wait(BACKGROUND_CONTEXT);
		const third = await root.submit(
			{ type: "input", content: "search history" },
			BACKGROUND_CONTEXT,
		);
		await third.wait(BACKGROUND_CONTEXT);

		const entries = await allEntries(root);
		assert.equal(toolResultError(entries, "call_nested", "n1"), true);
		assert.equal(toolResultError(entries, "notes", "w1"), true);
		const resets = entries.filter((entry) => ResetEntry.is(entry));
		assert.equal(resets.length, 1);
		assert.equal(resets[0]?.model?.[0]?.content, "Continue with milestone B");
		const snippet = toolResultText(entries, "history", "h1");
		assert.ok(snippet.includes("unique-alpha-token"));
		assert.ok(snippet.isWellFormed(), snippet);
		assert.match(
			toolResultText(entries, "history", "h2"),
			/\[toolResult\]: Tool: call_nested/u,
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("peer capability negotiation suppresses delegated tools regardless of load order", async () => {
	const peer: PosthorsePeerCapabilitiesV1 = {
		...createDefaultPeerCapabilities("durable"),
		history: {
			owner: "host",
			toolNames: ["peer_history_search", "peer_history_read"],
		},
		handoff: {
			owner: "host",
			toolName: "peer_handoff",
			mode: "direct",
		},
	};
	const stubPeerTool = (name: string): ToolRegistration =>
		defineTool({
			name,
			description: `Peer tool ${name}`,
			parameters: { type: "object", properties: {} },
			async execute() {
				return { output: [{ type: "text", text: "ok" }] };
			},
		});
	const peerExtension = defineExtension({
		name: "peer-host",
		tools: [
			stubPeerTool("peer_history_search"),
			stubPeerTool("peer_history_read"),
			stubPeerTool("peer_handoff"),
		],
	});
	const { models } = makeModels(8_000);
	for (const order of [
		[makeExtension({ peer }), peerExtension],
		[peerExtension, makeExtension({ peer })],
	] as const) {
		const harness = await makeHarness(new MemoryStorage(), order, models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			const agent = await root.agent(BACKGROUND_CONTEXT);
			const toolNames = new Set(agent.tools.map((tool) => tool.name));
			assert.equal(toolNames.has("history"), false);
			assert.equal(toolNames.has("new_context"), false);
			assert.equal(toolNames.has("notes"), true);
			assert.equal(toolNames.has("get_context_remaining"), true);
			assert.equal(toolNames.has("peer_handoff"), true);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	}
});

await test("get_context_remaining and prompt guidance honor compaction.modelOverrides and compaction.enabled === false", async () => {
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension({ models })], models);
	const seenPosthorseSections: string[] = [];
	const capturePromptSection = (context: TranscriptContext): void => {
		for (const message of context.messages) {
			if (
				message.role === "system" &&
				"sections" in message &&
				typeof message.sections["posthorse"] === "string"
			) {
				seenPosthorseSections.push(message.sections["posthorse"]);
			}
		}
	};
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{
				model: { provider: "faux", modelId: "faux-1" },
				compaction: {
					enabled: true,
					reserveTokens: 1_000,
					modelOverrides: {
						"faux/faux-1": { reserveTokens: 3_000 },
					},
				},
			},
			BACKGROUND_CONTEXT,
		);

		faux.setResponses([
			(context) => {
				capturePromptSection(context);
				return fauxAssistantMessage(
					[fauxToolCall("get_context_remaining", {}, { id: "ctx-override" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("override checked"),
		]);
		const overrideTurn = await root.submit(
			{ type: "input", content: "check override budget" },
			BACKGROUND_CONTEXT,
		);
		await overrideTurn.wait(BACKGROUND_CONTEXT);

		const overrideEntries = await allEntries(root);
		const overrideText = toolResultText(
			overrideEntries,
			"get_context_remaining",
			"ctx-override",
		);
		const call = overrideEntries
			.flatMap((entry) => entry.model ?? [])
			.find((message) => message.role === "assistant" && message.stopReason === "toolUse");
		assert.ok(call?.role === "assistant");
		const used = call.usage.totalTokens;
		assert.ok(used > 0 && used < 13_000);
		assert.ok(
			overrideText.includes(`Active context usage: ${used.toLocaleString("en-US")} tokens`),
			overrideText,
		);
		assert.ok(
			overrideText.includes(`Remaining tokens: ${(16_000 - used).toLocaleString("en-US")}`),
			overrideText,
		);
		assert.ok(
			overrideText.includes(
				`Remaining until rollover: ${(13_001 - used).toLocaleString("en-US")} tokens`,
			),
			overrideText,
		);
		assert.ok(overrideText.includes("Context capacity: 16,000 tokens"), overrideText);
		assert.ok(overrideText.includes("Rollover line: 13,001 tokens"), overrideText);
		assert.ok(overrideText.includes("Reserve: 3,000 tokens"), overrideText);
		assert.equal(overrideText.includes("Automatic rollover: disabled"), false, overrideText);
		assert.equal(
			seenPosthorseSections.at(-1)?.includes("Automatic context rollover preserves"),
			true,
			seenPosthorseSections.at(-1),
		);

		// Now disable automatic compaction on the conversation.
		await root.configure(
			{
				compaction: {
					enabled: false,
					reserveTokens: 3_000,
				},
			},
			BACKGROUND_CONTEXT,
		);
		seenPosthorseSections.length = 0;
		faux.setResponses([
			(context) => {
				capturePromptSection(context);
				return fauxAssistantMessage(
					[fauxToolCall("get_context_remaining", {}, { id: "ctx-disabled" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("disabled checked"),
		]);
		const disabledTurn = await root.submit(
			{ type: "input", content: "check disabled budget" },
			BACKGROUND_CONTEXT,
		);
		await disabledTurn.wait(BACKGROUND_CONTEXT);

		const disabledText = toolResultText(
			await allEntries(root),
			"get_context_remaining",
			"ctx-disabled",
		);
		assert.ok(disabledText.includes("Context capacity: 16,000 tokens"), disabledText);
		assert.ok(disabledText.includes("Automatic rollover: disabled"), disabledText);
		assert.equal(disabledText.includes("Rollover line:"), false, disabledText);
		assert.equal(disabledText.includes("Remaining until rollover:"), false, disabledText);
		assert.match(disabledText, /Active context usage: [\d,]+ tokens/u);
		assert.equal(disabledText.includes("Reserve:"), false, disabledText);
		const disabledGuidance = seenPosthorseSections.at(-1) ?? "";
		assert.ok(disabledGuidance.includes("disabled"), disabledGuidance);
		assert.equal(
			disabledGuidance.includes("Automatic context rollover preserves"),
			false,
			disabledGuidance,
		);
		assert.equal(disabledGuidance.includes("Rollover line"), false, disabledGuidance);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("get_context_remaining and prompt guidance follow Durable harness-wide compaction.enabled === false and harness modelOverrides precedence", async () => {
	// Case 1: Harness-wide compaction.enabled === false (conversation compaction unset).
	const disabledCompaction: CompactionSettings = { enabled: false, reserveTokens: 3_000 };
	const disabledSetup = makeModels(16_000);
	const disabledHarness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ compaction: disabledCompaction })],
		disabledSetup.models,
		disabledCompaction,
	);
	const disabledSections: string[] = [];
	try {
		const root = await disabledHarness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		disabledSetup.faux.setResponses([
			(context: TranscriptContext) => {
				for (const message of context.messages) {
					if (
						message.role === "system" &&
						"sections" in message &&
						typeof message.sections["posthorse"] === "string"
					) {
						disabledSections.push(message.sections["posthorse"]);
					}
				}
				return fauxAssistantMessage(
					[fauxToolCall("get_context_remaining", {}, { id: "h-disabled" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("harness disabled checked"),
		]);
		const sub = await root.submit(
			{ type: "input", content: "check harness disabled" },
			BACKGROUND_CONTEXT,
		);
		await sub.wait(BACKGROUND_CONTEXT);

		const remainingText = toolResultText(
			await allEntries(root),
			"get_context_remaining",
			"h-disabled",
		);
		assert.ok(remainingText.includes("Context capacity: 16,000 tokens"), remainingText);
		assert.ok(remainingText.includes("Automatic rollover: disabled"), remainingText);
		assert.equal(remainingText.includes("Rollover line:"), false, remainingText);
		assert.equal(remainingText.includes("Reserve:"), false, remainingText);
		const guidance = disabledSections.at(-1) ?? "";
		assert.ok(guidance.includes("disabled"), guidance);
		assert.equal(guidance.includes("Automatic context rollover preserves"), false, guidance);
	} finally {
		await disabledHarness.close(BACKGROUND_CONTEXT);
	}

	// Case 2: Harness modelOverrides (3,000) beats conversation general reserveTokens (1,000)
	// on a 16,000-token model -> Rollover line: 13,001 tokens.
	const overrideCompaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 4_000,
		modelOverrides: {
			"faux/faux-1": { reserveTokens: 3_000 },
		},
	};
	const overrideSetup = makeModels(16_000);
	const overrideHarness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ compaction: () => overrideCompaction })],
		overrideSetup.models,
		overrideCompaction,
	);
	try {
		const root = await overrideHarness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{
				model: { provider: "faux", modelId: "faux-1" },
				compaction: { reserveTokens: 1_000 },
			},
			BACKGROUND_CONTEXT,
		);
		overrideSetup.faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("get_context_remaining", {}, { id: "h-override" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("harness override checked"),
		]);
		const sub = await root.submit(
			{ type: "input", content: "check harness model override precedence" },
			BACKGROUND_CONTEXT,
		);
		await sub.wait(BACKGROUND_CONTEXT);

		const remainingText = toolResultText(
			await allEntries(root),
			"get_context_remaining",
			"h-override",
		);
		assert.ok(remainingText.includes("Context capacity: 16,000 tokens"), remainingText);
		assert.ok(remainingText.includes("Rollover line: 13,001 tokens"), remainingText);
		assert.ok(remainingText.includes("Reserve: 3,000 tokens"), remainingText);
		assert.equal(remainingText.includes("Automatic rollover: disabled"), false, remainingText);
	} finally {
		await overrideHarness.close(BACKGROUND_CONTEXT);
	}
});

await test("modelTools: [] without a script executor suppresses notes, history, new_context, and get_context_remaining from both guidance and recovery", async () => {
	const { faux, models } = makeModels(16_000);
	const peer = {
		...createDefaultPeerCapabilities("durable"),
		compaction: { mode: "all" as const },
	};
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 200,
		keepRecentTokens: 60,
		backgroundTokens: 0,
	};
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ peer, compaction, models })],
		models,
		compaction,
	);
	const renderedSections: string[] = [];
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{
				model: { provider: "faux", modelId: "faux-1" },
				modelTools: [],
			},
			BACKGROUND_CONTEXT,
		);
		const agent = await root.agent(BACKGROUND_CONTEXT);
		assert.equal(agent.tools.length, 0);
		assert.ok(
			agent.callable.some((tool) => tool.name === "notes"),
			"expected notes to remain in agent.callable when modelTools is empty",
		);

		faux.setResponses([
			(context: TranscriptContext) => {
				for (const message of context.messages) {
					if (
						message.role === "system" &&
						"sections" in message &&
						typeof message.sections["posthorse"] === "string"
					) {
						renderedSections.push(message.sections["posthorse"]);
					}
				}
				return fauxAssistantMessage("ack 1");
			},
			fauxAssistantMessage("ack 2"),
		]);
		const s1 = await root.submit(
			{ type: "input", content: "First owner input with no tools" },
			BACKGROUND_CONTEXT,
		);
		await s1.wait(BACKGROUND_CONTEXT);
		const s2 = await root.submit(
			{ type: "input", content: `Second input ${"tail ".repeat(140)}` },
			BACKGROUND_CONTEXT,
		);
		await s2.wait(BACKGROUND_CONTEXT);

		const guidance = renderedSections.at(-1) ?? "";
		assert.ok(guidance.includes("Automatic context rollover preserves"), guidance);
		assert.equal(guidance.includes("Task notes:"), false, guidance);
		assert.equal(guidance.includes("History:"), false, guidance);
		assert.equal(guidance.includes("new_context"), false, guidance);
		assert.equal(guidance.includes("get_context_remaining"), false, guidance);
		assert.ok(
			guidance.includes(
				"After rollover, verify live state before stateful or external work.",
			),
			guidance,
		);
		assert.equal(guidance.includes("restore relevant notes"), false, guidance);

		const compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
		await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
		const entries = await allEntries(root);
		const placedCompaction = entries.find((entry) => CompactionEntry.is(entry));
		assert.ok(placedCompaction !== undefined, "expected compaction entry");
		const recoveryText = JSON.stringify(placedCompaction.model ?? []);
		assert.ok(recoveryText.includes(AUTO_HANDOFF_PREFIX), recoveryText);
		assert.ok(
			recoveryText.includes("- Task notes: unavailable in this composition"),
			recoveryText,
		);
		assert.ok(
			recoveryText.includes(
				"- Earlier conversation: no history tool is available in this conversation",
			),
			recoveryText,
		);
		assert.equal(recoveryText.includes("use notes"), false, recoveryText);
		assert.equal(recoveryText.includes("use history"), false, recoveryText);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("durableBudget treats missing, non-positive, and non-finite context windows as unknown", () => {
	const compaction = { enabled: true, reserveTokens: 2_000 };
	for (const contextWindow of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		const budget = durableBudget(compaction, contextWindow);
		assert.equal(budget.state, "unknown");
		assert.equal(budget.contextWindow, undefined);
		assert.equal(budget.rolloverLine, undefined);
	}
});

await test("prompt guidance stays conditional when the active context window is unknown", async () => {
	const { faux, models } = makeModels(0);
	const compaction: CompactionSettings = { enabled: true, reserveTokens: 2_000 };
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ compaction, models })],
		models,
		compaction,
	);
	const guidanceSections: string[] = [];
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([
			(context: TranscriptContext) => {
				for (const message of context.messages) {
					if (
						message.role === "system" &&
						"sections" in message &&
						typeof message.sections["posthorse"] === "string"
					) {
						guidanceSections.push(message.sections["posthorse"]);
					}
				}
				return fauxAssistantMessage("checked unknown window");
			},
		]);
		const turn = await root.submit(
			{ type: "input", content: "check unknown window" },
			BACKGROUND_CONTEXT,
		);
		await turn.wait(BACKGROUND_CONTEXT);
		const guidance = guidanceSections.at(-1) ?? "";
		assert.match(
			guidance,
			/when the active model context window supports automatic rollover/u,
			guidance,
		);
		assert.equal(guidance.includes("Automatic context rollover preserves"), false, guidance);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("small-budget Durable (< 10,000 usable tokens) reports unsupported and delegates compaction to native summarization", async () => {
	assert.equal(
		durableBudget({ enabled: true, reserveTokens: 2_000 }, 8_000).state,
		"unsupported",
	);
	const unresolvedReserveSmall = durableBudget(
		{ enabled: true, reserveTokens: undefined },
		8_000,
	);
	assert.equal(unresolvedReserveSmall.state, "unsupported");
	assert.equal(unresolvedReserveSmall.usable, undefined);
	const unresolvedGuidance = durableUnsupportedGuidance(unresolvedReserveSmall);
	assert.match(unresolvedGuidance, /context window \(8,000 tokens\) is below the 10,000-token/u);
	assert.doesNotMatch(unresolvedGuidance, /0 usable tokens|\(0 tokens\)/u);

	// Live get_context_remaining with small window + unresolved reserve must not invent 0 usable tokens.
	const { faux: unresolvedFaux, models: unresolvedModels } = makeModels(8_000);
	const unresolvedExt = createPosthorseDurableExtensionWithPrimitives(
		{
			defineExtension,
			defineTool,
			section,
			hook,
			CompactionTask,
			GenerationTask,
			defineDoc,
			defineDocFamily,
			AgentDoc,
			calculateContextTokens,
			estimateMessageTokens,
		},
		{ models: unresolvedModels },
	);
	const unresolvedHarness = await makeHarness(
		new MemoryStorage(),
		[unresolvedExt],
		unresolvedModels,
	);
	try {
		const root = await unresolvedHarness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		unresolvedFaux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("get_context_remaining", {}, { id: "unresolved-small" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const turn = await root.submit({ type: "input", content: "check" }, BACKGROUND_CONTEXT);
		await turn.wait(BACKGROUND_CONTEXT);
		const unresolvedBudgetText = toolResultText(
			await allEntries(root),
			"get_context_remaining",
			"unresolved-small",
		);
		assert.match(
			unresolvedBudgetText,
			/Automatic rollover: unsupported \(context window 8,000 tokens is below the 10,000-token minimum/u,
		);
		assert.doesNotMatch(unresolvedBudgetText, /usable budget 0 tokens/u);
	} finally {
		await unresolvedHarness.close(BACKGROUND_CONTEXT);
	}
	assert.equal(
		durableBudget({ enabled: true, reserveTokens: 7_000 }, 16_000).state,
		"unsupported",
	);
	assert.equal(durableBudget({ enabled: true, reserveTokens: 6_000 }, 16_000).state, "enabled");

	const { faux, models } = makeModels(12_000);
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 7_000,
		keepRecentTokens: 80,
		backgroundTokens: 0,
	};
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ compaction, models })],
		models,
		compaction,
	);
	const seenSections: string[] = [];
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([
			(context: TranscriptContext) => {
				for (const message of context.messages) {
					if (
						message.role === "system" &&
						"sections" in message &&
						typeof message.sections["posthorse"] === "string"
					) {
						seenSections.push(message.sections["posthorse"]);
					}
				}
				return fauxAssistantMessage(
					[fauxToolCall("get_context_remaining", {}, { id: "small-budget" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("ack check"),
			fauxAssistantMessage("ack part 1"),
			fauxAssistantMessage("native summary for tiny model"),
			fauxAssistantMessage("ack part 2"),
		]);
		const first = await root.submit(
			{ type: "input", content: "check small budget" },
			BACKGROUND_CONTEXT,
		);
		await first.wait(BACKGROUND_CONTEXT);
		const second = await root.submit(
			{ type: "input", content: `First chunk ${"token ".repeat(1_600)}` },
			BACKGROUND_CONTEXT,
		);
		await second.wait(BACKGROUND_CONTEXT);
		const third = await root.submit(
			{ type: "input", content: `Push threshold ${"token ".repeat(2_000)}` },
			BACKGROUND_CONTEXT,
		);
		await third.wait(BACKGROUND_CONTEXT);

		assert.equal(faux.state.callCount, 5);
		const entries = await allEntries(root);
		const budgetText = toolResultText(entries, "get_context_remaining", "small-budget");
		assert.match(budgetText, /Automatic rollover: unsupported \(usable budget 5,000 tokens/u);
		assert.equal(budgetText.includes("Rollover line:"), false, budgetText);
		const guidanceText = seenSections[0] ?? "";
		assert.match(guidanceText, /Posthorse: unsupported configuration\./u);
		assert.doesNotMatch(guidanceText, /The rollover line is|because rollover is near/u);
		const threshold = entries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(threshold !== undefined, "expected native threshold compaction");
		assert.ok(JSON.stringify(threshold.model).includes("native summary for tiny model"));
		assert.equal(JSON.stringify(threshold.model).includes(AUTO_HANDOFF_PREFIX), false);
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
			{ role: "user", content: [{ type: "text", text: "ordinary turn" }], timestamp: 4_000 },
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

await test("default Durable extension options resolve the host default compaction reserve", async () => {
	const { faux, models } = makeModels(30_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("get_context_remaining", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("checked default reserve"),
		]);
		const turn = await root.submit(
			{ type: "input", content: "check default reserve" },
			BACKGROUND_CONTEXT,
		);
		await turn.wait(BACKGROUND_CONTEXT);
		const text = toolResultText(await allEntries(root), "get_context_remaining");
		assert.ok(text.includes("Reserve: 16,384 tokens"), text);
		assert.ok(text.includes("Rollover line: 13,617 tokens"), text);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});
