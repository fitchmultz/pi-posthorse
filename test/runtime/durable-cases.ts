import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
	GenerationTask,
	Harness,
	MemoryStorage,
	ResetEntry,
	createRegistry,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
	type CompactionHooks,
	type CompactionSettings,
	type Conversation,
	type Cursor,
	type EntryRecord,
	type Extension,
	type GenerationHooks,
	type HarnessSettings,
	type Storage,
	type StorageWrite,
	type TaskId,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_AUTOMATIC_HANDOFF_CHARS,
	MAX_NOTE_BYTES,
	MAX_RECOVERY_RECORD_CHARS,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
	stripDurableSummaryEnvelope,
} from "../../src/core-contracts.ts";
import {
	buildDurableRecoveryRecord,
	createDefaultPeerCapabilities,
	createPosthorseDurableExtension,
	createPosthorseDurableExtensionWithPrimitives,
	createPosthorseSoftReminder,
	DEFAULT_SOFT_REMINDER_THRESHOLD,
	POSTHORSE_REMINDER_ENTRY_KIND,
	POSTHORSE_SOFT_REMINDER_TEXT,
	type DurableMessage,
	type NoteBodyState,
	type NotesIndexState,
	type PosthorseDurableOptions,
	type PosthorsePeerCapabilitiesV1,
} from "../../src/durable/index.ts";
import { createDurableNoteDocs } from "../../src/durable/notes.ts";
import { hostSoftReminderConfigured } from "../../src/durable/reminder.ts";
import { activeContextUsage } from "../../src/durable/core.ts";
import {
	durableBudget,
	durableUnsupportedGuidance,
	effectiveProviderSummary,
	hostCompactionPolicy,
	hostContextPrimitives,
	resolveContextWindow,
	storedProviderSummary,
} from "../../src/durable/host.ts";
import { createBeforeCompactHook, hostProviderSummaryRequest } from "../../src/durable/recovery.ts";
import { compareNoteIndexEntries } from "../../src/durable/tool-support.ts";
import { negotiatePosthorseComposition } from "../../src/peer-contract.ts";

function makeModels(contextWindow = 4_000) {
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow, maxTokens: 512 }],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, models };
}

function makeHarness(
	storage: Storage,
	extensions: readonly Extension[],
	models: ReturnType<typeof createModels>,
	compaction: CompactionSettings = {},
	extraSettings: Omit<HarnessSettings, "compaction"> = {},
) {
	const registry = createRegistry();
	for (const ext of extensions) {
		registry.install(ext);
	}
	const settings: HarnessSettings = { ...extraSettings, compaction };
	return Harness.open(storage, { models, registry, settings }, BACKGROUND_CONTEXT);
}

async function allEntries(conversation: Conversation): Promise<readonly EntryRecord[]> {
	const result: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await conversation.entries(
			{ order: "ascending" },
			200,
			cursor,
			BACKGROUND_CONTEXT,
		);
		result.push(...page.items);
		if (page.next === undefined) {
			return result;
		}
		cursor = page.next;
	}
}

function toolResultText(
	entries: readonly EntryRecord[],
	toolName: string,
	callId?: string,
): string {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		for (const message of entry?.model ?? []) {
			if (
				message.role === "toolResult" &&
				message.toolName === toolName &&
				(callId === undefined || message.toolCallId === callId)
			) {
				return message.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("\n");
			}
		}
	}
	throw new Error(`No tool result found for ${toolName}`);
}

function toolResultError(
	entries: readonly EntryRecord[],
	toolName: string,
	callId?: string,
): boolean {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		for (const message of entry?.model ?? []) {
			if (
				message.role === "toolResult" &&
				message.toolName === toolName &&
				(callId === undefined || message.toolCallId === callId)
			) {
				return message.isError;
			}
		}
	}
	throw new Error(`No tool result found for ${toolName}`);
}

function makeExtension(options: PosthorseDurableOptions = {}) {
	return createPosthorseDurableExtension(options);
}

function makeSummarySupportedExtension(options: PosthorseDurableOptions = {}) {
	return createPosthorseDurableExtensionWithPrimitives(
		{
			calculateContextTokens,
			...hostContextPrimitives(
				{ getProviderSummaryScope: () => "window" },
				estimateMessageTokens,
			),
			defineExtension,
			defineTool,
			section,
			hook,
			CompactionTask,
			GenerationTask,
			defineDoc,
			defineDocFamily,
			AgentDoc,
		},
		options,
	);
}

const WINDOW_POLICY = {
	enabled: true,
	reserveTokens: 2_000,
	keepRecentTokens: 200,
	backgroundTokens: 0,
	pruneSearchTools: true,
	providerSummary: "window",
} as const;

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

await test("buildDurableRecoveryRecord respects ContextEdit omissions, reset provenance, and user-quoted prefixes", async () => {
	const { models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const resetTimestamp = 1_000;
		const userTimestamp = 2_000;
		const entries = await root.commit(async (tx) => {
			const e1 = await tx.appendEntry(root.id, {
				kind: ResetEntry.kind,
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "shared text" }],
						timestamp: resetTimestamp,
					},
				],
			});
			const e2 = await tx.appendEntry(root.id, {
				kind: "pi.user",
				edits: [{ target: e1.id, action: "omit" }],
			});
			const e3 = await tx.appendEntry(root.id, {
				kind: ResetEntry.kind,
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "fresh reset wrapper" }],
						timestamp: 3_000,
					},
				],
			});
			const e4 = await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				model: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `${DURABLE_SUMMARY_PREFIX}old summary${DURABLE_SUMMARY_SUFFIX}`,
							},
						],
						timestamp: 500,
					},
				],
				data: { reason: "manual" },
			});
			return [e1, e2, e3, e4];
		}, BACKGROUND_CONTEXT);
		const quotedPrefix = `${AUTO_HANDOFF_PREFIX} User pasted this heading with a correction.`;
		const summary = buildDurableRecoveryRecord({
			entries,
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `${DURABLE_SUMMARY_PREFIX}old summary${DURABLE_SUMMARY_SUFFIX}`,
						},
					],
					timestamp: 500,
				},
				{
					role: "user",
					content: [{ type: "text", text: "shared text" }],
					timestamp: userTimestamp,
				},
				{
					role: "user",
					content: [{ type: "text", text: "fresh reset wrapper" }],
					timestamp: 3_000,
				},
				{
					role: "user",
					content: [{ type: "text", text: quotedPrefix }],
					timestamp: 4_000,
				},
			],
			notesIndex: { entries: [{ path: "task.md", updatedAt: 10, bytes: 42, version: 1 }] },
			notesToolName: "notes",
			historyPointer: "use history (search/read) to inspect earlier entries",
		});
		assert.ok(summary.startsWith(AUTO_HANDOFF_PREFIX));
		assert.ok(
			summary.includes("shared text"),
			"surviving user message with same text must be kept",
		);
		assert.ok(
			summary.includes("User pasted this heading with a correction."),
			"real user message quoting AUTO_HANDOFF_PREFIX must never be dropped",
		);
		assert.equal(summary.includes("fresh reset wrapper"), false);
		assert.equal(summary.includes("old summary"), false);
		assert.ok(summary.includes("task.md"));
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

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

await test("beforeCompact memoization resumes the exact same taskId across SQLite crash and reopen", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "posthorse-memo-"));
	const dbPath = join(tempDir, "memo.sqlite");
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

	let innerStorage = await openNodeSqliteStorage(dbPath);
	const crashedStorage = wrapStorageCrashOnPlacement(innerStorage, () => crashNextPlacement);
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 200,
		keepRecentTokens: 80,
		backgroundTokens: 0,
	};
	let harness = await makeHarness(
		crashedStorage,
		[observerExt, makeExtension({ peer, compaction })],
		models,
		compaction,
	);
	let compactTaskId: TaskId | undefined;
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

		// Run 1: Posthorse commits memo to SQLite, then placement commit crashes the Session.
		compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
		await harness.closed;
		const firstTaskRecord = await (async () => {
			innerStorage = await openNodeSqliteStorage(dbPath);
			return innerStorage.task(compactTaskId, BACKGROUND_CONTEXT);
		})();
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

		// Reopen the SAME SQLite file, mutate live notes BEFORE resuming the crashed task!
		crashNextPlacement = false;
		harness = await makeHarness(
			innerStorage,
			[observerExt, makeExtension({ peer, compaction })],
			models,
			compaction,
		);
		const reopenedRoot = await harness.root(BACKGROUND_CONTEXT);
		await reopenedRoot.commit(async (tx) => {
			const idx = await tx.doc(notesIndexDoc, reopenedRoot.id);
			idx.entries.push({
				path: "v2-after-crash.md",
				updatedAt: 999_999,
				bytes: 20,
				version: 1,
			});
		}, BACKGROUND_CONTEXT);
		harness.resume();
		await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
		await harness.waitForIdle(BACKGROUND_CONTEXT);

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
	} finally {
		await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
		await innerStorage.close(BACKGROUND_CONTEXT).catch(() => undefined);
		await rm(tempDir, { recursive: true, force: true });
	}
});

await test("durable notes enforce validation, caps, exact-once idempotency past 130 mutations, fork isolation, and SQLite persistence", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "posthorse-durable-"));
	const dbPath = join(tempDir, "session.sqlite");
	const { faux, models } = makeModels(16_000);
	const compaction: CompactionSettings = { enabled: true, reserveTokens: 2_000 };
	let storage = await openNodeSqliteStorage(dbPath);
	let harness = await makeHarness(storage, [makeExtension({ compaction })], models, compaction);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);

		// Write, then append with explicit idempotencyKey in the next turn so write deterministically
		// precedes append; reject traversal and oversize concurrently on distinct paths.
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "task.md", content: "goal: verify" },
						{ id: "c1" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "../escape.md", content: "no" },
						{ id: "c3" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "big.md", content: "x".repeat(MAX_NOTE_BYTES + 1) },
						{ id: "c4" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "__proto__", content: "proto-safe" },
						{ id: "proto-w" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "constructor", content: "ctor-safe" },
						{ id: "ctor-w" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{
							op: "append",
							path: "task.md",
							content: "step 1",
							idempotencyKey: "once-key",
						},
						{ id: "c2" },
					),
					fauxToolCall("notes", { op: "read", path: "__proto__" }, { id: "proto-r" }),
					fauxToolCall("notes", { op: "list", limit: 10 }, { id: "proto-l" }),
					fauxToolCall("notes", { op: "search", query: "ctor-safe" }, { id: "ctor-s" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "__proto__", content: "" },
						{ id: "proto-d" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("initial notes done"),
		]);
		const first = await root.submit(
			{ type: "input", content: "setup notes" },
			BACKGROUND_CONTEXT,
		);
		await first.wait(BACKGROUND_CONTEXT);

		let entries = await allEntries(root);
		assert.equal(toolResultError(entries, "notes", "c1"), false);
		assert.equal(toolResultError(entries, "notes", "c2"), false);
		const initialReceipt = toolResultText(entries, "notes", "c2");
		assert.equal(toolResultError(entries, "notes", "c3"), true);
		assert.equal(toolResultError(entries, "notes", "c4"), true);
		assert.equal(toolResultError(entries, "notes", "proto-w"), false);
		assert.equal(toolResultError(entries, "notes", "ctor-w"), false);
		assert.ok(toolResultText(entries, "notes", "proto-r").includes("proto-safe"));
		assert.ok(toolResultText(entries, "notes", "proto-l").includes("__proto__"));
		assert.ok(toolResultText(entries, "notes", "ctor-s").includes("constructor"));
		assert.ok(toolResultText(entries, "notes", "proto-d").includes("Deleted __proto__"));

		// Perform >130 distinct note mutations, then replay "once-key" to prove ZERO eviction!
		const mutationCalls = Array.from({ length: 132 }, (_, index) =>
			fauxToolCall(
				"notes",
				{ op: "write", path: `many/n-${index}.md`, content: `value-${index}` },
				{ id: `m-${index}` },
			),
		);
		// Batch in chunks so each assistant message stays clean.
		for (let offset = 0; offset < mutationCalls.length; offset += 22) {
			faux.setResponses([
				fauxAssistantMessage(mutationCalls.slice(offset, offset + 22), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(`batch ${offset} done`),
			]);
			const batch = await root.submit(
				{ type: "input", content: `batch ${offset}` },
				BACKGROUND_CONTEXT,
			);
			await batch.wait(BACKGROUND_CONTEXT);
		}
		entries = await allEntries(root);
		for (let index = 0; index < mutationCalls.length; index++) {
			assert.equal(
				toolResultError(entries, "notes", `m-${index}`),
				false,
				`mutation m-${index} must succeed`,
			);
			assert.ok(
				toolResultText(entries, "notes", `m-${index}`).includes(`Wrote many/n-${index}.md`),
				`mutation m-${index} must record write receipt`,
			);
		}

		// Replay the exact same idempotencyKey after 132 mutations, verify reusing it
		// for a different mutation fails with isError and leaves the second note untouched,
		// and read back task.md and other.md in the next step after replay/conflict finish!
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{
							op: "append",
							path: "task.md",
							content: "step 1",
							idempotencyKey: "once-key",
						},
						{ id: "replay-1" },
					),
					fauxToolCall(
						"notes",
						{
							op: "write",
							path: "other.md",
							content: "should-not-write",
							idempotencyKey: "once-key",
						},
						{ id: "conflict-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "read", path: "other.md" },
						{ id: "conflict-read" },
					),
					fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "read-1" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("replayed"),
		]);
		const replay = await root.submit(
			{ type: "input", content: "replay check" },
			BACKGROUND_CONTEXT,
		);
		await replay.wait(BACKGROUND_CONTEXT);
		entries = await allEntries(root);
		assert.equal(toolResultError(entries, "notes", "replay-1"), false);
		assert.equal(toolResultText(entries, "notes", "replay-1"), initialReceipt);
		assert.equal(toolResultError(entries, "notes", "conflict-1"), true);
		assert.ok(
			toolResultText(entries, "notes", "conflict-1").includes("Idempotency key"),
			`expected conflict message, got: ${toolResultText(entries, "notes", "conflict-1")}`,
		);
		assert.equal(toolResultError(entries, "notes", "conflict-read"), true);
		const body = toolResultText(entries, "notes", "read-1");
		const occurrences = body.split("step 1").length - 1;
		assert.equal(
			occurrences,
			1,
			`Expected exact-once append after 132 mutations, got: ${body}`,
		);

		// Fork isolation: modifying task.md on fork must NOT mutate parent.
		const forkAt = entries.at(-1)?.id;
		assert.ok(forkAt !== undefined);
		const fork = await root.fork(
			forkAt,
			{ ownership: { kind: "ownerless" } },
			BACKGROUND_CONTEXT,
		);
		// Verify fork inherits parent's pre-fork note via `fork: "asOf"` before mutating it.
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "f-pre" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("fork pre-read"),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "task.md", content: "forked state" },
						{ id: "f1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("fork wrote"),
		]);
		const forkPreRead = await fork.submit(
			{ type: "input", content: "read inherited note" },
			BACKGROUND_CONTEXT,
		);
		await forkPreRead.wait(BACKGROUND_CONTEXT);
		const preForkText = toolResultText(await allEntries(fork), "notes", "f-pre");
		assert.equal(preForkText, body);
		const forkRun = await fork.submit(
			{ type: "input", content: "edit fork" },
			BACKGROUND_CONTEXT,
		);
		await forkRun.wait(BACKGROUND_CONTEXT);

		// Reopen SQLite across restart and verify parent kept original note and fork kept forked note.
		await harness.close(BACKGROUND_CONTEXT);
		storage = await openNodeSqliteStorage(dbPath);
		harness = await makeHarness(storage, [makeExtension({ compaction })], models, compaction);
		const reopenedRoot = await harness.root(BACKGROUND_CONTEXT);
		const reopenedFork = await harness.conversation(fork.id, BACKGROUND_CONTEXT);
		assert.ok(reopenedFork !== undefined);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "pr" }),
					fauxToolCall("notes", { op: "search", query: "GOAL" }, { id: "ps" }),
					fauxToolCall("notes", { op: "list", path: "many", limit: 3 }, { id: "pl" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("parent checked"),
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "fr" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("fork checked"),
		]);
		const pCheck = await reopenedRoot.submit(
			{ type: "input", content: "check parent" },
			BACKGROUND_CONTEXT,
		);
		await pCheck.wait(BACKGROUND_CONTEXT);
		const fCheck = await reopenedFork.submit(
			{ type: "input", content: "check fork" },
			BACKGROUND_CONTEXT,
		);
		await fCheck.wait(BACKGROUND_CONTEXT);

		const parentEntries = await allEntries(reopenedRoot);
		const forkEntries = await allEntries(reopenedFork);
		assert.ok(toolResultText(parentEntries, "notes", "pr").includes("goal: verify"));
		assert.ok(toolResultText(parentEntries, "notes", "ps").includes("task.md"));
		assert.ok(toolResultText(parentEntries, "notes", "pl").includes("many/n-"));
		assert.ok(toolResultText(forkEntries, "notes", "fr").includes("forked state"));
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		await rm(tempDir, { recursive: true, force: true });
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

await test("buildDurableRecoveryRecord caps active note preview so long note paths never crowd out recent user intent", () => {
	const longNotes = Array.from({ length: 20 }, (_, index) => ({
		path: `deep/${"segment-".repeat(30)}note-${index}.md`,
		updatedAt: 100 - index,
		bytes: 128,
		version: 1,
	}));
	const correction = "CRITICAL USER CORRECTION: keep the existing public export signature.";
	const summary = buildDurableRecoveryRecord({
		entries: [],
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: correction }],
				timestamp: 1_000,
			},
		],
		notesIndex: { entries: longNotes },
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
	});
	assert.ok(summary.startsWith(AUTO_HANDOFF_PREFIX));
	assert.ok(
		summary.includes("more notes"),
		`expected (+N more) truncation line, got:\n${summary}`,
	);
	assert.ok(
		summary.includes(correction),
		"recent user correction must survive note preview capping",
	);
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
		// Mirroring Durable's estimateContext: an edit targeting an older entry does not discard
		// valid measured usage from a newer unedited assistant entry.
		assert.equal(afterOmit, beforeOmit);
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
		assert.equal(replayed.length, 1);
		assert.equal(replayed[0]?.role, "assistant");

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

await test("a notes snapshot version mismatch still places a threshold recovery record without a model summary", async () => {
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

		// Store an incompatible v2 PosthorseNotesIndexDoc so v1 snapshot/snapshotAsOf throws.
		const futureIndexDoc = defineDoc<{ entries: { path: string }[]; schema: "v2" }>({
			kind: "posthorse.notes.index",
			version: 2,
			scope: "conversation",
			history: "rewindable",
			fork: "asOf",
			initial: () => ({ entries: [], schema: "v2" }),
			checkpointWhen: () => true,
		});
		await root.commit(async (tx) => {
			const idx = await tx.doc(futureIndexDoc, root.id);
			idx.entries.push({ path: "future.md" });
		}, BACKGROUND_CONTEXT);

		faux.setResponses([
			fauxAssistantMessage("ack one"),
			fauxAssistantMessage("ack two"),
			fauxAssistantMessage("after zero-llm rollover"),
		]);
		const s1 = await root.submit(
			{ type: "input", content: `Owner goal one. ${"alpha ".repeat(4_000)}` },
			BACKGROUND_CONTEXT,
		);
		await s1.wait(BACKGROUND_CONTEXT);
		const s2 = await root.submit(
			{ type: "input", content: `Owner goal two. ${"beta ".repeat(4_000)}` },
			BACKGROUND_CONTEXT,
		);
		await s2.wait(BACKGROUND_CONTEXT);
		const s3 = await root.submit(
			{ type: "input", content: "continue after incompatible index" },
			BACKGROUND_CONTEXT,
		);
		await s3.wait(BACKGROUND_CONTEXT);

		const entries = await allEntries(root);
		const thresholdCompaction = entries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(thresholdCompaction !== undefined, "expected automatic threshold compaction");
		const compactionText = JSON.stringify(thresholdCompaction.model);
		assert.ok(compactionText.includes(AUTO_HANDOFF_PREFIX));
		assert.ok(compactionText.includes("Owner goal one."));
		// Exactly 3 normal turn replies, ZERO native LLM summarizer calls.
		assert.equal(faux.state.callCount, 3);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

function hasBeforeCompact(handlers: object): handlers is Pick<CompactionHooks, "beforeCompact"> {
	return "beforeCompact" in handlers && typeof handlers.beforeCompact === "function";
}

function hasBeforeRequest(handlers: object): handlers is Pick<GenerationHooks, "beforeRequest"> {
	return "beforeRequest" in handlers && typeof handlers.beforeRequest === "function";
}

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

await test("notes append without idempotencyKey never collides when two turns reuse provider toolCallId 'call_0'", async () => {
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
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
						{ op: "append", path: "log.md", content: "turn one entry" },
						{ id: "call_0" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("turn 1 done"),
		]);
		const t1 = await root.submit(
			{ type: "input", content: "first append" },
			BACKGROUND_CONTEXT,
		);
		await t1.wait(BACKGROUND_CONTEXT);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "append", path: "log.md", content: "turn two entry" },
						{ id: "call_0" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "log.md" }, { id: "read_log" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("turn 2 done"),
		]);
		const t2 = await root.submit(
			{ type: "input", content: "second append" },
			BACKGROUND_CONTEXT,
		);
		await t2.wait(BACKGROUND_CONTEXT);

		const entries = await allEntries(root);
		const callZeroResults = entries
			.flatMap((entry) => entry.model ?? [])
			.filter(
				(message) =>
					message.role === "toolResult" &&
					message.toolName === "notes" &&
					message.toolCallId === "call_0",
			);
		assert.equal(callZeroResults.length, 2);
		for (const result of callZeroResults) {
			if (result.role === "toolResult") {
				assert.equal(result.isError, false, JSON.stringify(result.content));
			}
		}
		const content = toolResultText(entries, "notes", "read_log");
		assert.ok(content.includes("turn one entry"), content);
		assert.ok(content.includes("turn two entry"), content);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("notes search reads only through the first matching body beyond the requested page", async (t) => {
	const storage = new MemoryStorage();
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(
		storage,
		[makeExtension()],
		models,
		{},
		{ documentRetentionMs: 0 },
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		const writes = Array.from({ length: 10 }, (_, index) =>
			fauxToolCall(
				"notes",
				{ op: "write", path: `${index}.md`, content: `${"İ".repeat(100)} shared-marker` },
				{ id: `seed-${index}` },
			),
		);
		faux.setResponses([
			fauxAssistantMessage(writes, { stopReason: "toolUse" }),
			fauxAssistantMessage("seeded"),
		]);
		const seed = await root.submit({ type: "input", content: "seed" }, BACKGROUND_CONTEXT);
		await seed.wait(BACKGROUND_CONTEXT);

		const reads = t.mock.method(storage, "findDocument");
		for (const offset of [0, 1, 9]) {
			reads.mock.resetCalls();
			const id = `search-${offset}`;
			const search = fauxToolCall(
				"notes",
				{ op: "search", query: "shared-marker", offset, limit: 1 },
				{ id },
			);
			faux.setResponses([
				fauxAssistantMessage([search], { stopReason: "toolUse" }),
				fauxAssistantMessage("searched"),
			]);
			const turn = await root.submit({ type: "input", content: id }, BACKGROUND_CONTEXT);
			await turn.wait(BACKGROUND_CONTEXT);
			const bodies = reads.mock.calls.filter(
				(call) => call.arguments[0].kind === "posthorse.notes.body",
			);
			assert.equal(bodies.length, Math.min(10, offset + 2));
			const page = toolResultText(await allEntries(root), "notes", id);
			assert.equal(page.match(/shared-marker/gu)?.length, 1);
			if (offset === 9) {
				assert.doesNotMatch(page, /offset=/u);
			} else {
				assert.ok(page.includes(`Pass offset=${offset + 1} to continue.`), page);
			}
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("notes search reads index and candidate bodies inside one atomic consistent snapshot across a concurrent multi-note swap", async () => {
	const innerStorage = new MemoryStorage();
	let armedForSearch = false;
	let swapTriggered = false;
	let triggerSwap: (() => void) | undefined;

	const storage = new Proxy(innerStorage, {
		get(target, property, receiver) {
			if (property === "findDocument") {
				const findDocument: Storage["findDocument"] = async (address, at, context) => {
					const found = await target.findDocument(address, at, context);
					if (
						armedForSearch &&
						!swapTriggered &&
						address.kind === "posthorse.notes.body"
					) {
						// Synchronously enqueue the atomic V1->V2 swap on the Session line while
						// the first note body read is in flight. Non-atomic snapshot loops finish
						// this read, let the queued swap commit, and then read V2 for the second
						// note; a single-transaction search holds the Session line across both reads.
						swapTriggered = true;
						triggerSwap?.();
					}
					return found;
				};
				return findDocument;
			}
			const value: unknown = Reflect.get(target, property, receiver);
			if (typeof value === "function") {
				return (...args: readonly unknown[]): unknown => Reflect.apply(value, target, args);
			}
			return value;
		},
	});

	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(
		storage,
		[makeExtension()],
		models,
		{},
		{ documentRetentionMs: 0 },
	);
	const indexDoc = defineDoc<NotesIndexState>({
		kind: "posthorse.notes.index",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		initial: () => ({ entries: [] }),
		checkpointWhen: (_value, ops) => ops.length >= 16,
	});
	const bodyDoc = defineDocFamily<NoteBodyState, string>({
		kind: "posthorse.notes.body",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		family: true,
		initial: () => ({ exists: false, content: "", bytes: 0, updatedAt: 0, version: 0 }),
		checkpointWhen: (_value, ops) => ops.length >= 16,
	});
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
						{ op: "write", path: "a.md", content: "STATE_V1 shared-marker" },
						{ id: "seed-a" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "b.md", content: "STATE_V1 shared-marker" },
						{ id: "seed-b" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("seeded"),
		]);
		const seed = await root.submit({ type: "input", content: "seed pair" }, BACKGROUND_CONTEXT);
		await seed.wait(BACKGROUND_CONTEXT);

		let swapPromise: Promise<void> | undefined;
		triggerSwap = () => {
			swapPromise = root.commit(async (tx) => {
				const idx = await tx.doc(indexDoc, root.id);
				const a = await tx.doc(bodyDoc, root.id, "a.md", "a.md");
				const b = await tx.doc(bodyDoc, root.id, "b.md", "b.md");
				a.content = "STATE_V2 shared-marker";
				a.version += 1;
				a.updatedAt += 100;
				b.content = "STATE_V2 shared-marker";
				b.version += 1;
				b.updatedAt += 100;
				for (const entry of idx.entries) {
					if (entry.path === "a.md") {
						idx.entries[idx.entries.indexOf(entry)] = {
							...entry,
							version: a.version,
							updatedAt: a.updatedAt,
						};
					} else if (entry.path === "b.md") {
						idx.entries[idx.entries.indexOf(entry)] = {
							...entry,
							version: b.version,
							updatedAt: b.updatedAt,
						};
					}
				}
			}, BACKGROUND_CONTEXT);
		};

		armedForSearch = true;
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "search", query: "shared-marker" },
						{ id: "search-atomic" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("searched"),
		]);
		const searchTurn = await root.submit(
			{ type: "input", content: "search during swap" },
			BACKGROUND_CONTEXT,
		);
		await searchTurn.wait(BACKGROUND_CONTEXT);
		assert.equal(swapTriggered, true, "expected concurrent swap to fire mid-search");
		assert.ok(swapPromise !== undefined);
		await swapPromise;

		const entriesAfterFirst = await allEntries(root);
		const firstSearch = toolResultText(entriesAfterFirst, "notes", "search-atomic");
		assert.ok(firstSearch.includes("a.md"), firstSearch);
		assert.ok(firstSearch.includes("b.md"), firstSearch);
		const hasV1 = firstSearch.includes("STATE_V1");
		const hasV2 = firstSearch.includes("STATE_V2");
		assert.notEqual(
			hasV1,
			hasV2,
			`Expected atomic snapshot (all V1 or all V2), got torn mixture:\n${firstSearch}`,
		);

		// Confirm subsequent search observes the committed V2 swap for both notes.
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "search", query: "shared-marker" },
						{ id: "search-after" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("searched after"),
		]);
		const afterTurn = await root.submit(
			{ type: "input", content: "search after swap" },
			BACKGROUND_CONTEXT,
		);
		await afterTurn.wait(BACKGROUND_CONTEXT);
		const secondSearch = toolResultText(await allEntries(root), "notes", "search-after");
		assert.equal(secondSearch.includes("STATE_V1"), false, secondSearch);
		assert.ok(secondSearch.includes("a.md") && secondSearch.includes("STATE_V2"), secondSearch);
		assert.ok(secondSearch.includes("b.md") && secondSearch.includes("STATE_V2"), secondSearch);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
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
				typeof message.sections.posthorse === "string"
			) {
				seenPosthorseSections.push(message.sections.posthorse);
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
						typeof message.sections.posthorse === "string"
					) {
						disabledSections.push(message.sections.posthorse);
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
						typeof message.sections.posthorse === "string"
					) {
						renderedSections.push(message.sections.posthorse);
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

await test("standalone durable recovery preserves owner messages starting with literal <sender> XML", async () => {
	const literal = '<sender kind="plugin" id="p"/> keep this literal owner text';
	const { models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const unrelated = await root.commit(
			(tx) =>
				tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [{ role: "user", content: "earlier unrelated input", timestamp: 500 }],
				}),
			BACKGROUND_CONTEXT,
		);
		const summary = buildDurableRecoveryRecord({
			entries: [unrelated],
			messages: [
				{ role: "user", content: [{ type: "text", text: literal }], timestamp: 1_000 },
			],
			notesIndex: undefined,
			historyPointer: "use history (search/read) to inspect earlier entries",
			hostKind: "durable",
		});
		assert.ok(summary.includes(literal), summary);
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
						typeof message.sections.posthorse === "string"
					) {
						guidanceSections.push(message.sections.posthorse);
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
						typeof message.sections.posthorse === "string"
					) {
						seenSections.push(message.sections.posthorse);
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
					typeof message.sections.posthorse === "string"
				) {
					capturedSections.push(message.sections.posthorse);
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

		const t2 = await root.submit({ type: "input", content: "next step" }, BACKGROUND_CONTEXT);
		await t2.wait(BACKGROUND_CONTEXT);

		// Once the assistant answered after the reminder entry, subsequent turns must NOT repeat it.
		const t3 = await root.submit({ type: "input", content: "third step" }, BACKGROUND_CONTEXT);
		await t3.wait(BACKGROUND_CONTEXT);

		assert.equal(capturedSections.length, 4);
		for (const sectionText of capturedSections) {
			assert.equal(sectionText, capturedSections[0]);
			assert.equal(sectionText.includes("saved)"), false, sectionText);
			assert.equal(sectionText.includes(POSTHORSE_SOFT_REMINDER_TEXT), false, sectionText);
		}
		assert.deepEqual(capturedReminderFlags, [false, false, true, false]);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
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

await test("buildDurableRecoveryRecord enriches working set, tool outcomes, and scope, and preserves errors under tight budgets", () => {
	const messages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Fix the auth middleware and run tests" }],
			timestamp: 100,
		},
		{
			role: "assistant",
			content: [
				fauxToolCall("read", { path: "src/auth.ts" }, { id: "c1" }),
				fauxToolCall("edit", { path: "src/auth.ts" }, { id: "c2" }),
				fauxToolCall(
					"write_files",
					{ files: [{ path: "src/session.ts", mode: "create", content: "export {};" }] },
					{ id: "c3" },
				),
				fauxToolCall(
					"apply_patch",
					{ input: "*** Begin Patch\n*** Update File: src/router.ts\n@@\n*** End Patch" },
					{ id: "c4" },
				),
				fauxToolCall("bash", { command: "npm test" }, { id: "c5" }),
				fauxToolCall("codemode", { code: "return true;" }, { id: "c6" }),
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
			timestamp: 101,
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "export function auth() {}" }],
			isError: false,
			timestamp: 102,
		},
		{
			role: "toolResult",
			toolCallId: "c2",
			toolName: "edit",
			content: [{ type: "text", text: "Edited src/auth.ts" }],
			isError: false,
			timestamp: 103,
		},
		{
			role: "toolResult",
			toolCallId: "c3",
			toolName: "write_files",
			content: [{ type: "text", text: "Created src/session.ts" }],
			isError: false,
			timestamp: 104,
		},
		{
			role: "toolResult",
			toolCallId: "c4",
			toolName: "apply_patch",
			content: [{ type: "text", text: "Patched src/router.ts" }],
			isError: false,
			timestamp: 105,
		},
		{
			role: "toolResult",
			toolCallId: "c5",
			toolName: "bash",
			content: [{ type: "text", text: "FAIL test/auth.test.ts: expected 401 got 500" }],
			isError: true,
			timestamp: 106,
		},
		{
			role: "toolResult",
			toolCallId: "c6",
			toolName: "codemode",
			content: [{ type: "text", text: "ran script" }],
			isError: false,
			details: {
				calls: [
					{ name: "read", status: "done", subject: { path: "src/config.ts" } },
					{
						name: "bash",
						status: "error",
						arguments: { command: "npm run lint" },
						error: "oxlint found 1 error in src/auth.ts",
					},
				],
			},
			timestamp: 107,
		},
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "npm run check" }, { id: "c7" })],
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
			timestamp: 108,
		},
		{
			role: "toolResult",
			toolCallId: "c7",
			toolName: "bash",
			content: [{ type: "text", text: "tsc passed with 0 errors" }],
			isError: false,
			timestamp: 109,
		},
	];
	const full = buildDurableRecoveryRecord({
		entries: [],
		messages,
		notesIndex: { entries: [{ path: "task.md", updatedAt: 10, bytes: 64, version: 2 }] },
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
	});
	assert.ok(
		full.includes("Working set (compacted window; verify live state if modified):"),
		full,
	);
	assert.ok(full.includes("- src/auth.ts (read; edited)"), full);
	assert.ok(full.includes("- src/session.ts (edited)"), full);
	assert.ok(full.includes("- src/router.ts (edited)"), full);
	assert.ok(full.includes("- src/config.ts (read)"), full);
	assert.ok(full.includes("Recent tool outcomes (compacted window; verify live state):"), full);
	assert.ok(
		full.includes("[error] bash (npm test): FAIL test/auth.test.ts: expected 401 got 500"),
		full,
	);
	assert.ok(
		full.includes("[error] bash (npm run lint): oxlint found 1 error in src/auth.ts"),
		full,
	);
	assert.ok(
		full.includes("[pending result] bash (npm run check): tsc passed with 0 errors"),
		full,
	);
	assert.ok(full.includes("Compacted window scope:"), full);

	// Tight-budget regression test: many touched files must not drop recent errors/outcomes.
	const manyFileCalls = Array.from({ length: 25 }, (_, index) =>
		fauxToolCall(
			"read",
			{ path: `src/modules/feature-${index}/implementation.ts` },
			{ id: `r${index}` },
		),
	);
	const manyFileResults: DurableMessage[] = manyFileCalls.map((call, index) => ({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: `file ${index}` }],
		isError: false,
		timestamp: 200 + index,
	}));
	const tightMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "CRITICAL_OWNER_GOAL" }],
			timestamp: 199,
		},
		{
			role: "assistant",
			content: [
				...manyFileCalls,
				fauxToolCall("edit", { path: "src/critical.ts" }, { id: "ce1" }),
				fauxToolCall("bash", { command: "npm test" }, { id: "cb1" }),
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
			timestamp: 200,
		},
		...manyFileResults,
		{
			role: "toolResult",
			toolCallId: "ce1",
			toolName: "edit",
			content: [{ type: "text", text: "Edited src/critical.ts" }],
			isError: false,
			timestamp: 250,
		},
		{
			role: "toolResult",
			toolCallId: "cb1",
			toolName: "bash",
			content: [{ type: "text", text: "FATAL_TEST_FAILURE: token mismatch" }],
			isError: true,
			timestamp: 251,
		},
	];
	const tightBudget = 1_100;
	const tight = buildDurableRecoveryRecord({
		entries: [],
		messages: tightMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: tightBudget,
	});
	assert.ok(tight.length <= tightBudget, `expected <= ${tightBudget}, got ${tight.length}`);
	assert.ok(tight.includes("CRITICAL_OWNER_GOAL"), tight);
	assert.ok(tight.includes("- src/critical.ts (edited)"), tight);
	assert.ok(
		tight.includes("FATAL_TEST_FAILURE: token mismatch"),
		`expected recent error outcome to survive under tight budget, got:\n${tight}`,
	);

	// Batch of pending non-error reads + an earlier completed error: error must be prioritized over pending reads.
	const pendingReadCalls = Array.from({ length: 12 }, (_, index) =>
		fauxToolCall("read", { path: `src/pending-${index}.ts` }, { id: `pr${index}` }),
	);
	const pendingReadResults: DurableMessage[] = pendingReadCalls.map((call, index) => ({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: `pending read content ${"x".repeat(160)} ${index}` }],
		isError: false,
		timestamp: 320 + index,
	}));
	const errorVsPendingMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Check failing tests" }],
			timestamp: 300,
		},
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "npm test" }, { id: "err-call" })],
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
			timestamp: 301,
		},
		{
			role: "toolResult",
			toolCallId: "err-call",
			toolName: "bash",
			content: [{ type: "text", text: "PRIORITIZED_ERROR: migration checksum mismatch" }],
			isError: true,
			timestamp: 302,
		},
		{
			role: "assistant",
			content: pendingReadCalls,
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
			timestamp: 310,
		},
		...pendingReadResults,
	];
	const errorVsPending = buildDurableRecoveryRecord({
		entries: [],
		messages: errorVsPendingMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 1_200,
	});
	assert.ok(errorVsPending.length <= 1_200);
	assert.ok(
		errorVsPending.includes("PRIORITIZED_ERROR: migration checksum mismatch"),
		`expected error to take priority over pending non-error reads, got:\n${errorVsPending}`,
	);

	// Large owner brief with no tool touches/outcomes: short scope line must not waste 1/3 of budget.
	const ownerBrief1 = `BRIEF_ONE ${"requirement ".repeat(120).trim()}`;
	const ownerBrief2 = `BRIEF_TWO ${"constraint ".repeat(120).trim()}`;
	const noToolsBudget = 3_600;
	const noToolsSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: [
			{ role: "user", content: [{ type: "text", text: ownerBrief1 }], timestamp: 400 },
			{ role: "user", content: [{ type: "text", text: ownerBrief2 }], timestamp: 401 },
		],
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: noToolsBudget,
	});
	assert.ok(noToolsSummary.length <= noToolsBudget);
	assert.ok(
		noToolsSummary.includes(ownerBrief1) && noToolsSummary.includes(ownerBrief2),
		`expected both large owner briefs to fit when no files/outcomes exist, got length ${noToolsSummary.length}:\n${noToolsSummary}`,
	);

	// 4 oversized notable command outputs + 1 earlier shorter notable output under tight budget:
	// MAX_NOTABLE_OUTCOMES must apply to retained notable outcomes, not pre-sliced candidates.
	const oversizedNotables: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Run checks" }], timestamp: 500 },
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "echo short" }, { id: "n-short" })],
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
			timestamp: 501,
		},
		{
			role: "toolResult",
			toolCallId: "n-short",
			toolName: "bash",
			content: [{ type: "text", text: "OK_SHORT" }],
			isError: false,
			timestamp: 502,
		},
		...[1, 2, 3, 4].flatMap<DurableMessage>((idx) => [
			{
				role: "assistant",
				content: [
					fauxToolCall(
						"bash",
						{ command: `long-cmd-${idx}-${"a".repeat(80)}` },
						{ id: `n-long-${idx}` },
					),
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
				timestamp: 510 + idx * 2,
			},
			{
				role: "toolResult",
				toolCallId: `n-long-${idx}`,
				toolName: "bash",
				content: [{ type: "text", text: `LONG_OUTPUT_${idx} ${"z".repeat(220)}` }],
				isError: false,
				timestamp: 511 + idx * 2,
			},
		]),
		{
			role: "assistant",
			content: [{ type: "text", text: "finished checks" }],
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
			stopReason: "stop",
			timestamp: 530,
		},
	];
	// Pick a tight maxChars where the 4 long notable lines (~230 chars each) won't fit in the
	// outcomes budget (~125 chars left after header+inputs+scope), while the shorter earlier outcome fits cleanly.
	const notableSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: oversizedNotables,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 620,
	});
	assert.ok(notableSummary.length <= 620);
	assert.ok(
		notableSummary.includes("OK_SHORT"),
		`expected shorter earlier notable outcome to fit when 4 recent notables are oversized, got:\n${notableSummary}`,
	);

	// Bidirectional spillover + aligned reserve:
	// Many touched files + 1 short outcome + large owner brief -> unused outcomes share flows into working set.
	const manyFilesCalls = Array.from({ length: 18 }, (_, idx) =>
		fauxToolCall("edit", { path: `packages/core/src/module-${idx}.ts` }, { id: `mf-${idx}` }),
	);
	const manyFilesMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: `LARGE_OWNER_GOAL ${"detail ".repeat(170).trim()}` }],
			timestamp: 600,
		},
		{
			role: "assistant",
			content: [
				...manyFilesCalls,
				fauxToolCall("bash", { command: "true" }, { id: "mf-ok" }),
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
			timestamp: 601,
		},
		...manyFilesCalls.map<DurableMessage>((call, idx) => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "edit",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 602 + idx,
		})),
		{
			role: "toolResult",
			toolCallId: "mf-ok",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 630,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "done" }],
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
			stopReason: "stop",
			timestamp: 631,
		},
	];
	const spilloverBudget = 2_400;
	const spilloverSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: manyFilesMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: spilloverBudget,
	});
	assert.ok(spilloverSummary.length <= spilloverBudget);
	assert.ok(spilloverSummary.includes("LARGE_OWNER_GOAL"), spilloverSummary);
	// Working set must spill into unused outcomes budget (well over half of the ~750-char remaining room).
	const wsSectionStart = spilloverSummary.indexOf("Working set (compacted window;");
	const outSectionStart = spilloverSummary.indexOf("Recent tool outcomes (compacted window;");
	assert.ok(wsSectionStart >= 0 && outSectionStart > wsSectionStart, spilloverSummary);
	const wsSectionLen = outSectionStart - wsSectionStart;
	assert.ok(
		wsSectionLen > 450,
		`expected working set to spill into unused outcomes budget (>450 chars), got ${wsSectionLen}:\n${spilloverSummary}`,
	);

	// Many touched files + 1 long failing test under tight budget:
	// Outcomes/failures must be packed BEFORE expanding working set so the failing test is NEVER dropped
	// just to show extra file paths.
	const longFailureText = `LONG_TEST_FAILURE: assertion mismatch in checkout pipeline ${"detail ".repeat(22).trim()}`;
	const failureVsFilesMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Fix checkout tests" }],
			timestamp: 700,
		},
		{
			role: "assistant",
			content: [
				...manyFilesCalls,
				fauxToolCall("bash", { command: "true" }, { id: "mf-short-ok" }),
				fauxToolCall(
					"bash",
					{ command: "npm test -- checkout.test.ts" },
					{ id: "mf-fail" },
				),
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
			timestamp: 701,
		},
		...manyFilesCalls.map<DurableMessage>((call, idx) => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "edit",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 702 + idx,
		})),
		{
			role: "toolResult",
			toolCallId: "mf-short-ok",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 729,
		},
		{
			role: "toolResult",
			toolCallId: "mf-fail",
			toolName: "bash",
			content: [{ type: "text", text: longFailureText }],
			isError: true,
			timestamp: 730,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "investigating failure" }],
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
			stopReason: "stop",
			timestamp: 731,
		},
	];
	// Header + input + scope is ~520 chars; maxChars: 840 leaves ~320 chars for files + failure,
	// so half (~160 chars) is smaller than the ~235-char failure line, forcing outcome prioritization.
	const failureVsFiles = buildDurableRecoveryRecord({
		entries: [],
		messages: failureVsFilesMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 840,
	});
	assert.ok(failureVsFiles.length <= 840);
	assert.ok(
		failureVsFiles.includes("LONG_TEST_FAILURE: assertion mismatch in checkout pipeline"),
		`expected long failing test to survive ahead of extra file paths, got:\n${failureVsFiles}`,
	);

	// Reused provider toolCallId ("call_0") across turns must bind turn-locally, and
	// errorFloor must drop scopeLine if needed under an ultra-tight budget so errors survive.
	const reusedCallIdMessages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Fix build" }], timestamp: 800 },
		{
			role: "assistant",
			content: [fauxToolCall("edit", { path: "src/turn1-target.ts" }, { id: "call_0" })],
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
			timestamp: 801,
		},
		{
			role: "toolResult",
			toolCallId: "call_0",
			toolName: "edit",
			content: [{ type: "text", text: "edited" }],
			isError: false,
			timestamp: 802,
		},
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "npm test" }, { id: "call_0" })],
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
			timestamp: 803,
		},
		{
			role: "toolResult",
			toolCallId: "call_0",
			toolName: "bash",
			content: [{ type: "text", text: "REUSED_ID_ERROR: build failed" }],
			isError: true,
			timestamp: 804,
		},
	];
	const reusedSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: reusedCallIdMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 2_000,
	});
	assert.ok(reusedSummary.includes("src/turn1-target.ts (edited)"), reusedSummary);
	assert.ok(reusedSummary.includes("REUSED_ID_ERROR: build failed"), reusedSummary);
	assert.ok(reusedSummary.includes("2 tool calls"), reusedSummary);

	// Ultra-tight budget where header + input (~435 chars) + error (~105 chars) fit in 560 chars
	// ONLY when scopeLine (~70 chars) is dropped for errorFloor.
	const tightErrorDropScope = buildDurableRecoveryRecord({
		entries: [],
		messages: reusedCallIdMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 560,
	});
	assert.ok(tightErrorDropScope.length <= 560);
	assert.ok(
		tightErrorDropScope.includes("REUSED_ID_ERROR: build failed"),
		`expected errorFloor to drop scopeLine under tight budget, got:\n${tightErrorDropScope}`,
	);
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
					model: [fauxAssistantMessage("truncated reply", { stopReason: "length" })],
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
				fauxAssistantMessage("truncated reply", { stopReason: "length" }),
				{
					role: "user",
					content: [{ type: "text", text: "POST_COMPACTION_USER_TURN" }],
					timestamp: 2_500,
				},
			];
			let result: { readonly messages: readonly Message[] } | undefined;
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
			let quotedResult: { readonly messages: readonly Message[] } | undefined;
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
			let afterLengthResult: { readonly messages: readonly Message[] } | undefined;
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
			let afterHeadResult: { readonly messages: readonly Message[] } | undefined;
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
			let stepAResult: { readonly messages: readonly Message[] } | undefined;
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
			let stepBResult: { readonly messages: readonly Message[] } | undefined;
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
			let stepCResult: { readonly messages: readonly Message[] } | undefined;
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

await test("IMP-114: nested codemode skips cancelled/running touches and parses compact JSON args strings", () => {
	const messages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Inspect nested codemode calls" }],
			timestamp: 10,
		},
		{
			role: "assistant",
			content: [fauxToolCall("codemode", { code: "return true;" }, { id: "cm1" })],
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
			timestamp: 11,
		},
		{
			role: "toolResult",
			toolCallId: "cm1",
			toolName: "codemode",
			content: [{ type: "text", text: "script output" }],
			isError: false,
			details: {
				calls: [
					{ name: "read", status: "cancelled", subject: { path: "src/cancelled.ts" } },
					{
						name: "edit",
						status: "running",
						args: JSON.stringify({ path: "src/running.ts" }),
					},
					{
						name: "read",
						status: "ok",
						args: JSON.stringify({ path: "src/from-json-args.ts" }),
					},
					{ name: "read", status: "ok", args: '{"path":"src/truncated...' },
					{
						name: "bash",
						status: "error",
						args: JSON.stringify({ command: "npm run verify" }),
						error: "verification failed",
					},
				],
			},
			timestamp: 12,
		},
	];
	const summary = buildDurableRecoveryRecord({
		entries: [],
		messages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
	});
	assert.equal(summary.includes("src/cancelled.ts"), false, summary);
	assert.equal(summary.includes("src/running.ts"), false, summary);
	assert.ok(summary.includes("- src/from-json-args.ts (read)"), summary);
	assert.ok(summary.includes("[error] bash (npm run verify): verification failed"), summary);
});

await test("IMP-115: durable notes rejects lone UTF-16 surrogates in idempotencyKey and normalizes list prefixes", async () => {
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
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
						{ op: "write", path: "sub/item.md", content: "nested note" },
						{ id: "w-sub" },
					),
					fauxToolCall(
						"notes",
						{
							op: "write",
							path: "bad.md",
							content: "nope",
							idempotencyKey: "lone-\uD800-surrogate",
						},
						{ id: "w-bad-key" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("notes", { op: "list", path: "./" }, { id: "list-dot-slash" }),
					fauxToolCall(
						"notes",
						{ op: "list", path: "sub//" },
						{ id: "list-sub-slashes" },
					),
					fauxToolCall("notes", { op: "list", path: "/" }, { id: "list-root-slash" }),
					fauxToolCall("notes", { op: "list", path: "//" }, { id: "list-double-slash" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("checked notes validation"),
		]);
		const turn = await root.submit(
			{ type: "input", content: "validate notes keys and list prefixes" },
			BACKGROUND_CONTEXT,
		);
		await turn.wait(BACKGROUND_CONTEXT);
		const entries = await allEntries(root);
		assert.equal(toolResultError(entries, "notes", "w-sub"), false);
		assert.equal(toolResultError(entries, "notes", "w-bad-key"), true);
		assert.match(toolResultText(entries, "notes", "w-bad-key"), /surrogate/iu);
		assert.equal(toolResultError(entries, "notes", "list-dot-slash"), false);
		assert.ok(toolResultText(entries, "notes", "list-dot-slash").includes("sub/item.md"));
		assert.equal(toolResultError(entries, "notes", "list-sub-slashes"), false);
		assert.ok(toolResultText(entries, "notes", "list-sub-slashes").includes("sub/item.md"));
		assert.equal(toolResultError(entries, "notes", "list-root-slash"), true);
		assert.equal(toolResultError(entries, "notes", "list-double-slash"), true);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("IMP-116: recovery truncation preserves UTF-16 well-formedness across non-BMP surrogate boundaries", () => {
	const longEmojiInput = `a${"🚀".repeat(MAX_RECOVERY_RECORD_CHARS)}`;
	const longEmojiTarget = `cmd-${"🔥".repeat(80)}`;
	const longEmojiError = `err-${"🧪".repeat(200)}`;
	const messages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: longEmojiInput }], timestamp: 10 },
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: longEmojiTarget }, { id: "e1" })],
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
			timestamp: 11,
		},
		{
			role: "toolResult",
			toolCallId: "e1",
			toolName: "bash",
			content: [{ type: "text", text: longEmojiError }],
			isError: true,
			timestamp: 12,
		},
	];
	for (const maxChars of [120, 251, 350, 481, 600, 901, 1_500, 4_000]) {
		const summary = buildDurableRecoveryRecord({
			entries: [],
			messages,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history (search/read)",
			maxChars,
		});
		assert.ok(summary.length <= maxChars, `length ${summary.length} > ${maxChars}`);
		assert.equal(summary.isWellFormed(), true, `lone surrogate at maxChars=${maxChars}`);
	}
});

await test("IMP-117: linear fitInputsWithinBudget and rich section packing match exact boundary behavior", () => {
	const inputs = Array.from({ length: 400 }, (_, index) => ({
		role: "user" as const,
		content: [{ type: "text" as const, text: `step-${index + 1}: ${"x".repeat(12)}` }],
		timestamp: 1_000 + index,
	}));
	const full = buildDurableRecoveryRecord({
		entries: [],
		messages: inputs,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read)",
		maxChars: 20_000,
	});
	assert.ok(full.includes("1. step-1:"), full);
	assert.ok(full.includes("400. step-400:"), full);
	assert.equal(full.includes("earlier input"), false);

	// Exact boundary: shrinking by 1 char from full omits input #1 and inserts omission line.
	const tight = buildDurableRecoveryRecord({
		entries: [],
		messages: inputs,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read)",
		maxChars: full.length - 1,
	});
	assert.ok(tight.length <= full.length - 1);
	assert.ok(tight.includes("earlier input"), tight);
	assert.ok(tight.includes("400. step-400:"), tight);

	// Fallback when no input fits: omits all 400 inputs cleanly with and without history.
	for (const historyAvailable of [true, false]) {
		const fallback = buildDurableRecoveryRecord({
			entries: [],
			messages: inputs,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history",
			historyAvailable,
			maxChars: 380,
		});
		assert.ok(fallback.length <= 380);
		assert.ok(
			fallback.includes(
				historyAvailable
					? "(400 earlier inputs omitted; inspect history)"
					: "(400 earlier inputs omitted)",
			),
			fallback,
		);
	}
});

await test("IMP-118: recovery context normalizes touch paths, clips oversized tight-budget errors, and avoids double-counting nested errors", () => {
	const messages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Fix normalized paths" }], timestamp: 10 },
		{
			role: "assistant",
			content: [
				fauxToolCall("read", { path: "./src/a.ts" }, { id: "p1" }),
				fauxToolCall("edit", { path: "src//a.ts" }, { id: "p2" }),
				fauxToolCall("read", { path: "/abs//file.ts" }, { id: "p3" }),
				fauxToolCall("read", { path: "C:\\win\\.\\path.ts" }, { id: "p4" }),
				fauxToolCall("read", { path: "../shared//util.ts" }, { id: "p5" }),
				fauxToolCall("read", { path: "link/../real.ts" }, { id: "p6" }),
				fauxToolCall(
					"codemode",
					{ code: "await tools.bash({ command: 'fail' });" },
					{ id: "cm-err" },
				),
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
			timestamp: 11,
		},
		{
			role: "toolResult",
			toolCallId: "p1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 12,
		},
		{
			role: "toolResult",
			toolCallId: "p2",
			toolName: "edit",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 13,
		},
		{
			role: "toolResult",
			toolCallId: "p3",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 14,
		},
		{
			role: "toolResult",
			toolCallId: "p4",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 15,
		},
		{
			role: "toolResult",
			toolCallId: "p5",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 16,
		},
		{
			role: "toolResult",
			toolCallId: "p6",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 17,
		},
		{
			role: "toolResult",
			toolCallId: "cm-err",
			toolName: "codemode",
			content: [{ type: "text", text: "Script failed: nested bash rejected" }],
			isError: true,
			details: {
				calls: [
					{
						name: "bash",
						status: "error",
						args: JSON.stringify({ command: "npm test" }),
						error: "assertion failed",
					},
				],
			},
			timestamp: 18,
		},
		fauxAssistantMessage("done investigating", { timestamp: 19 }),
	];
	const full = buildDurableRecoveryRecord({
		entries: [],
		messages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read)",
	});
	assert.ok(full.includes("- src/a.ts (read; edited)"), full);
	assert.equal(full.includes("./src/a.ts"), false, full);
	assert.equal(full.includes("src//a.ts"), false, full);
	assert.ok(full.includes("- /abs/file.ts (read)"), full);
	assert.ok(full.includes("- C:/win/path.ts (read)"), full);
	assert.ok(full.includes("- ../shared/util.ts (read)"), full);
	assert.ok(full.includes("- link/../real.ts (read)"), full);
	assert.ok(full.includes("1 error"), `expected 1 error (no double count), got:\n${full}`);
	assert.equal(full.includes("2 errors"), false, full);

	// Tight budget where the single error line exceeds available outcomes budget:
	// packOutcomes clips the highest-priority error instead of dropping it completely.
	const tightErrorMessages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Goal" }], timestamp: 20 },
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "npm test" }, { id: "e-tight" })],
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
			timestamp: 21,
		},
		{
			role: "toolResult",
			toolCallId: "e-tight",
			toolName: "bash",
			content: [{ type: "text", text: `BOOM_${"🚀".repeat(120)}` }],
			isError: true,
			timestamp: 22,
		},
	];
	const tightSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: tightErrorMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history",
		maxChars: 520,
	});
	assert.ok(tightSummary.length <= 520, tightSummary);
	assert.equal(tightSummary.isWellFormed(), true);
	assert.ok(
		tightSummary.includes("Recent tool outcomes (compacted window; verify live state):"),
		`expected clipped error section to survive tight budget, got:\n${tightSummary}`,
	);
	assert.ok(tightSummary.includes("[pending error] bash (npm test): BOOM_"), tightSummary);
});

await test("IMP-119: compareNoteIndexEntries orders ties by deterministic code-unit order ('B.md' before 'a.md')", () => {
	const entries = [
		{ path: "a.md", updatedAt: 100, bytes: 10, version: 1 },
		{ path: "B.md", updatedAt: 100, bytes: 10, version: 1 },
	];
	const sorted = entries.toSorted(compareNoteIndexEntries);
	assert.deepEqual(
		sorted.map((entry) => entry.path),
		["B.md", "a.md"],
	);
	const summary = buildDurableRecoveryRecord({
		entries: [],
		messages: [],
		notesIndex: { entries },
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.ok(summary.indexOf("- B.md") < summary.indexOf("- a.md"), summary);
});

await test("IMP-120: durable history preserves ContextEdit omit and replace provenance markers", async () => {
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		const { target1, target2, editEntry } = await root.commit(async (tx) => {
			const e1 = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "original one", timestamp: 10 }],
			});
			const e2 = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "original two", timestamp: 11 }],
			});
			const edited = await tx.appendEntry(root.id, {
				kind: "pi.user",
				edits: [
					{ target: e1.id, action: "omit" },
					{
						target: e2.id,
						action: "replace",
						messages: [{ role: "user", content: "replaced body text", timestamp: 12 }],
					},
				],
			});
			return { target1: e1.id, target2: e2.id, editEntry: edited.id };
		}, BACKGROUND_CONTEXT);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"history",
						{ op: "read", id: String(editEntry) },
						{ id: "h-read" },
					),
					fauxToolCall(
						"history",
						{ op: "search", query: `[edit omit #${target1}]` },
						{ id: "h-search-omit" },
					),
					fauxToolCall(
						"history",
						{ op: "search", query: `[edit replace #${target2}]` },
						{ id: "h-search-replace" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("checked edit provenance"),
		]);
		const turn = await root.submit(
			{ type: "input", content: "inspect edits in history" },
			BACKGROUND_CONTEXT,
		);
		await turn.wait(BACKGROUND_CONTEXT);
		const entries = await allEntries(root);
		const readText = toolResultText(entries, "history", "h-read");
		assert.ok(readText.includes(`[edit omit #${target1}]`), readText);
		assert.ok(readText.includes(`[edit replace #${target2}]\nreplaced body text`), readText);
		assert.ok(toolResultText(entries, "history", "h-search-omit").includes(`#${editEntry}`));
		assert.ok(toolResultText(entries, "history", "h-search-replace").includes(`#${editEntry}`));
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

await test("IMP-123: non-positive peer contextWindow falls back to model window and measuredUsage retains replay signatures without estimateContentTokens", async () => {
	const { faux, models } = makeModels(16_000);
	const peerWithZeroWindow: PosthorsePeerCapabilitiesV1 = {
		...createDefaultPeerCapabilities("durable"),
		contextBudget: { contextWindow: 0, reserveTokens: 2_000 },
	};
	// Protocol negotiation rejects invalid non-positive peer contextWindow values upfront.
	assert.throws(
		() => makeExtension({ peer: peerWithZeroWindow }),
		/Invalid Posthorse peer capabilities\./,
	);
	// resolveContextWindow still defensively falls back to model.contextWindow on non-positive/NaN peer budgets.
	assert.equal(resolveContextWindow(peerWithZeroWindow, { contextWindow: 16_000 }), 16_000);
	assert.equal(
		resolveContextWindow(
			{
				...createDefaultPeerCapabilities("durable"),
				contextBudget: { contextWindow: -1, reserveTokens: 2_000 },
			},
			{ contextWindow: 16_000 },
		),
		16_000,
	);
	assert.equal(
		resolveContextWindow(
			{
				...createDefaultPeerCapabilities("durable"),
				contextBudget: { contextWindow: Number.NaN, reserveTokens: 2_000 },
			},
			{ contextWindow: 16_000 },
		),
		16_000,
	);
	assert.equal(resolveContextWindow(peerWithZeroWindow, undefined), undefined);
	assert.equal(
		resolveContextWindow(
			{
				...createDefaultPeerCapabilities("durable"),
				contextBudget: { contextWindow: 32_000, reserveTokens: 2_000 },
			},
			{ contextWindow: 16_000 },
		),
		32_000,
	);

	const peerWithReserveOnly: PosthorsePeerCapabilitiesV1 = {
		...createDefaultPeerCapabilities("durable"),
		contextBudget: { reserveTokens: 2_000 },
	};
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ peer: peerWithReserveOnly })],
		models,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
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
							total += estimateMessageTokens(message);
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

await test("IMP-124: formatNoteLines skips oversized notes to fit shorter ones and isSyntheticWrapperText preserves bare prefix user messages", () => {
	// 1. Oversized first note (newest) must be skipped via continue so shorter older notes still appear.
	const oversizedPath = `huge/${"segment-".repeat(600)}big.md`;
	const summaryWithNotes = buildDurableRecoveryRecord({
		entries: [],
		messages: [],
		notesIndex: {
			entries: [
				{ path: oversizedPath, updatedAt: 200, bytes: 10, version: 1 },
				{ path: "short.md", updatedAt: 100, bytes: 10, version: 1 },
			],
		},
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.equal(summaryWithNotes.includes(oversizedPath), false);
	assert.ok(summaryWithNotes.includes("- short.md (v1, 10 bytes)"), summaryWithNotes);
	assert.ok(summaryWithNotes.includes("- (+1 more note)"), summaryWithNotes);
	// Off-by-one reservation check: with 2 notes where note 0 fits alongside "- (+1 more note)"
	// (16 chars) but would NOT fit alongside "- (+2 more notes)" (17 chars), note 0 must survive!
	const exactBoundaryLen =
		MAX_RECOVERY_RECORD_CHARS - "-  (v1, 10 bytes)".length - 1 - "- (+1 more note)".length;
	const exactFitPath = "n".repeat(exactBoundaryLen);
	const exactFitSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: [],
		notesIndex: {
			entries: [
				{ path: exactFitPath, updatedAt: 200, bytes: 10, version: 1 },
				{ path: "second.md", updatedAt: 100, bytes: 10, version: 1 },
			],
		},
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.ok(exactFitSummary.includes(`- ${exactFitPath} (v1, 10 bytes)`), exactFitSummary);
	assert.ok(exactFitSummary.includes("- (+1 more note)"), exactFitSummary);

	// 2. Bare AUTO_HANDOFF_PREFIX and bare prefix + user question are preserved, while real generated records are skipped.
	const generatedRecord = buildDurableRecoveryRecord({
		entries: [],
		messages: [{ role: "user", content: [{ type: "text", text: "inner" }], timestamp: 1 }],
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history",
	});
	const nextSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: [
			{ role: "user", content: [{ type: "text", text: generatedRecord }], timestamp: 10 },
			{ role: "user", content: [{ type: "text", text: AUTO_HANDOFF_PREFIX }], timestamp: 20 },
			{
				role: "user",
				content: [{ type: "text", text: `${AUTO_HANDOFF_PREFIX}\nWhy did this trigger?` }],
				timestamp: 30,
			},
		],
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.ok(nextSummary.includes(`1. ${AUTO_HANDOFF_PREFIX}`), nextSummary);
	assert.ok(nextSummary.includes("Why did this trigger?"), nextSummary);
	assert.equal(
		nextSummary.includes(
			"1. Automatic context rollover recovery record. This record preserves",
		),
		false,
		nextSummary,
	);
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

await test("IMP-118 regression: normalizeTouchPath preserves Windows UNC //server/share roots distinct from /server/share", () => {
	const messages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Check UNC vs root path" }],
			timestamp: 10,
		},
		{
			role: "assistant",
			content: [
				fauxToolCall("read", { path: "//server/share/a.ts" }, { id: "u1" }),
				fauxToolCall("read", { path: "\\\\server\\share\\.\\a.ts" }, { id: "u2" }),
				fauxToolCall("edit", { path: "/server/share/a.ts" }, { id: "u3" }),
				fauxToolCall("read", { path: "///posix//root.ts" }, { id: "u4" }),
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
			timestamp: 11,
		},
		{
			role: "toolResult",
			toolCallId: "u1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 12,
		},
		{
			role: "toolResult",
			toolCallId: "u2",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 13,
		},
		{
			role: "toolResult",
			toolCallId: "u3",
			toolName: "edit",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 14,
		},
		{
			role: "toolResult",
			toolCallId: "u4",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 15,
		},
		fauxAssistantMessage("done", { timestamp: 16 }),
	];
	const summary = buildDurableRecoveryRecord({
		entries: [],
		messages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read)",
	});
	assert.ok(summary.includes("- //server/share/a.ts (read)"), summary);
	assert.ok(summary.includes("- /server/share/a.ts (edited)"), summary);
	assert.equal(summary.includes("- /server/share/a.ts (read; edited)"), false, summary);
	assert.ok(summary.includes("- /posix/root.ts (read)"), summary);
});

await test("IMP-118 regression: tight-budget error preservation stays monotonic when short non-error outcomes follow a long pending error", () => {
	const messages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Run tests" }], timestamp: 10 },
		{
			role: "assistant",
			content: [
				fauxToolCall("bash", { command: "npm test -- --filter=auth-suite" }, { id: "e1" }),
				fauxToolCall("read", { path: "a.ts" }, { id: "r1" }),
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
			timestamp: 11,
		},
		{
			role: "toolResult",
			toolCallId: "e1",
			toolName: "bash",
			content: [{ type: "text", text: `ASSERTION_FAILURE_${"x".repeat(200)}` }],
			isError: true,
			timestamp: 12,
		},
		{
			role: "toolResult",
			toolCallId: "r1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 13,
		},
	];
	let sawError = false;
	for (let budget = 400; budget <= 650; budget++) {
		const summary = buildDurableRecoveryRecord({
			entries: [],
			messages,
			notesIndex: undefined,
			historyPointer: "history",
			maxChars: budget,
		});
		assert.ok(summary.length <= budget, `budget=${budget} exceeded (${summary.length})`);
		assert.equal(summary.isWellFormed(), true, `lone surrogate at budget=${budget}`);
		const hasError = summary.includes("[pending error] bash");
		if (budget === 438 || budget === 439) {
			assert.ok(hasError, `expected pending error at budget=${budget}, got:\n${summary}`);
			assert.equal(
				summary.includes("[pending result] read"),
				false,
				`short read must not displace pending error at budget=${budget}:\n${summary}`,
			);
		}
		if (sawError) {
			assert.ok(hasError, `error disappeared monotonically at budget=${budget}:\n${summary}`);
		}
		if (hasError) {
			sawError = true;
		}
	}
	assert.equal(sawError, true);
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
