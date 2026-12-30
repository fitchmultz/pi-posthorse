import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { buildGuidance, ALL_GUIDANCE_TOOLS } from "../../src/budget.ts";
import type { EntryLike, PolicyContext } from "../../src/contracts.ts";
import {
	createWindowGuidance,
	registerGuidance,
	type GuidanceRegistry,
} from "../../src/guidance.ts";
import {
	pruneReplayedGuidancePatches,
	resolveGuidancePlacement,
	wrapGuidanceSection,
} from "../../src/guidance-placement.ts";
import { registerContextTools } from "../../src/context-tools.ts";
import { observeSessionStart, type ToolInfo } from "../../src/host.ts";
import { executeFixtureTool, loadFixture, record, requireValue } from "../harness.ts";

type Recorded = { readonly type: string; readonly data: unknown };

function session(id = "session-1") {
	const entries: EntryLike[] = [];
	const append = (entry: EntryLike): void => {
		entries.push({ ...entry, parentId: entries.at(-1)?.id ?? null });
	};
	const ctx = {
		sessionManager: {
			getSessionId: () => id,
			getSessionFile: () => `/tmp/${id}.jsonl`,
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (entryId: string) => entries.find((entry) => entry.id === entryId),
			getBranch: () => entries,
			buildSessionProjection: () => ({ entries: [], messages: [] }),
		},
	};
	return { entries, append, ctx };
}

function host(contextWindow: number, reserveTokens = 16_384): PolicyContext {
	return {
		getCompactionSettings: () => ({ enabled: true, reserveTokens }),
		getContextUsage: () => ({ tokens: 10_000, contextWindow, percent: 10 }),
		getSystemPrompt: () => "Synthetic guidance policy",
	};
}

function piStub(recorded: Recorded[], journal: ReturnType<typeof session>): GuidanceRegistry {
	return {
		appendEntry(type: string, data: unknown) {
			recorded.push({ type, data });
			journal.append({
				type: "custom",
				id: `e${journal.entries.length + 1}`,
				customType: type,
				data,
			});
		},
		getAllTools: (): ToolInfo[] => [],
		getActiveTools: (): string[] => [],
	};
}

await test("R2-049: stripSeededSection keeps quoted <posthorse> blocks intact and strips CRLF live sections", async () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const policy = host(100_000);
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const { extension } = await loadFixture((pi) => {
		registerGuidance(pi, () => policy, guidance);
	});
	const beforeStart = requireValue(extension.handlers.get("before_agent_start")?.[0]);
	const contextWithSystem = requireValue(extension.handlers.get("context_with_system")?.[0]);
	const body = buildGuidance(policy, { newContext: false, getContextRemaining: false });
	const wrapped = wrapGuidanceSection(body);

	// Quoted copy inside <project_context> and <addendum> plus live top-level section.
	const quotedPrefix = [
		"You are a coding assistant.",
		`<project_context>\n<project_instructions path="/tmp/AGENTS.md">\nExample:\n\n${wrapped}\n</project_instructions>\n</project_context>`,
		`<addendum>\nReference:\n\n${wrapped}\n</addendum>`,
		`Fence:\n\n\`\`\`xml\n${wrapped}\n\`\`\``,
	].join("\n\n");
	const options: { sections: Record<string, string>; forceSystemPrompt?: string } = {
		sections: {},
	};
	await beforeStart({ systemPromptOptions: options }, journal.ctx);
	assert.equal(options.sections.posthorse, body);
	// A later before_agent_start handler forces the rendered prompt (including the quoted copies + live section).
	options.forceSystemPrompt = `${quotedPrefix}\n\n${wrapped}\n\nOTHER_POLICY`;
	const result = record(
		await contextWithSystem(
			{
				messages: [
					{ role: "system", content: "sys", timestamp: 0 },
					{ role: "user", content: "go", timestamp: 1 },
				],
			},
			journal.ctx,
		),
	);
	assert.equal(options.forceSystemPrompt, `${quotedPrefix}\n\nOTHER_POLICY`);
	assert.ok(Array.isArray(result.messages));
	assert.equal(
		result.messages.filter((m) => record(m).customType === "posthorse-guidance").length,
		1,
	);

	// CRLF variant: live section uses \r\n line endings.
	const crlfOptions: { sections: Record<string, string>; forceSystemPrompt?: string } = {
		sections: {},
	};
	await beforeStart({ systemPromptOptions: crlfOptions }, journal.ctx);
	const crlfWrapped = wrapped.replaceAll("\n", "\r\n");
	crlfOptions.forceSystemPrompt = `Base prompt.\r\n\r\n${crlfWrapped}\r\n\r\nTAIL_POLICY`;
	await contextWithSystem(
		{
			messages: [
				{ role: "system", content: "sys", timestamp: 0 },
				{ role: "user", content: "go", timestamp: 1 },
			],
		},
		journal.ctx,
	);
	assert.equal(crlfOptions.forceSystemPrompt, "Base prompt.\r\n\r\nTAIL_POLICY");
});

await test("R2-050: pre-forced before_agent_start prompt strips stale top-level <posthorse> block before injecting guidance", async () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const activePolicy = host(272_000);
	const staleBody = buildGuidance(host(100_000), ALL_GUIDANCE_TOOLS);
	const staleWrapped = wrapGuidanceSection(staleBody);
	const { extension, runtime } = await loadFixture((pi) => {
		registerGuidance(pi, () => activePolicy, guidance);
	});
	runtime.appendEntry = () => {};
	const beforeStart = requireValue(extension.handlers.get("before_agent_start")?.[0]);
	const contextWithSystem = requireValue(extension.handlers.get("context_with_system")?.[0]);

	const options = {
		sections: {},
		forceSystemPrompt: `Custom system prompt.\n\n${staleWrapped}\n\nOTHER_POLICY`,
	};
	await beforeStart({ systemPromptOptions: options }, journal.ctx);
	const result = record(
		await contextWithSystem(
			{
				messages: [
					{ role: "system", content: "sys", timestamp: 0 },
					{ role: "user", content: "go", timestamp: 1 },
				],
			},
			journal.ctx,
		),
	);
	assert.equal(options.forceSystemPrompt, "Custom system prompt.\n\nOTHER_POLICY");
	assert.ok(Array.isArray(result.messages));
	const injected: unknown = result.messages.find(
		(m) => record(m).customType === "posthorse-guidance",
	);
	assert.ok(injected !== undefined);
	assert.match(String(record(injected).content), /Configured context capacity: 272,000 tokens/u);

	// Prompts without a top-level <posthorse> section stay untouched.
	const plainOptions = { sections: {}, forceSystemPrompt: "Plain forced prompt." };
	await beforeStart({ systemPromptOptions: plainOptions }, journal.ctx);
	await contextWithSystem(
		{
			messages: [
				{ role: "system", content: "sys", timestamp: 0 },
				{ role: "user", content: "go", timestamp: 1 },
			],
		},
		journal.ctx,
	);
	assert.equal(plainOptions.forceSystemPrompt, "Plain forced prompt.");
});

await test("R2-051: promptOptions and seededWrapped clear on session_start/session_tree and bind to sessionManager", async () => {
	const sessionA = session("session-a");
	const sessionB = session("session-b");
	const recorded: Recorded[] = [];
	const policy = host(100_000);
	const guidance = createWindowGuidance(piStub(recorded, sessionA));
	const { extension, runtime } = await loadFixture((pi) => {
		registerGuidance(pi, () => policy, guidance);
	});
	runtime.appendEntry = () => {};
	const beforeStart = requireValue(extension.handlers.get("before_agent_start")?.[0]);
	const sessionStart = requireValue(extension.handlers.get("session_start")?.[0]);
	const sessionTree = requireValue(extension.handlers.get("session_tree")?.[0]);
	const contextWithSystem = requireValue(extension.handlers.get("context_with_system")?.[0]);

	// Simulate failed _prepareRun on session A (before_agent_start fires, agent_settled never fires).
	const optionsA = { sections: {}, forceSystemPrompt: "Session A forced prompt" };
	await beforeStart({ systemPromptOptions: optionsA }, sessionA.ctx);

	// Even before session_start, session B has a different sessionManager so it must ignore session A's options.
	const resB1 = record(
		await contextWithSystem(
			{
				messages: [
					{ role: "system", content: "sys", sections: {}, timestamp: 0 },
					{ role: "user", content: "hello", timestamp: 1 },
				],
			},
			sessionB.ctx,
		),
	);
	assert.equal(optionsA.forceSystemPrompt, "Session A forced prompt");
	assert.ok(Array.isArray(resB1.messages));
	assert.equal(
		resB1.messages.some((m) => record(m).customType === "posthorse-guidance"),
		false,
	);
	const headSections = record(record(resB1.messages[0]).sections);
	assert.match(String(headSections.posthorse), /Configured context capacity: 100,000 tokens/u);

	// session_start and session_tree also clear leaked options for the same sessionManager.
	for (const lifecycle of [sessionStart, sessionTree]) {
		await beforeStart({ systemPromptOptions: optionsA }, sessionA.ctx);
		await lifecycle({}, sessionA.ctx);
		const resA = record(
			await contextWithSystem(
				{
					messages: [
						{ role: "system", content: "sys", sections: {}, timestamp: 0 },
						{ role: "user", content: "hello", timestamp: 1 },
					],
				},
				sessionA.ctx,
			),
		);
		assert.ok(Array.isArray(resA.messages));
		assert.equal(
			resA.messages.some((m) => record(m).customType === "posthorse-guidance"),
			false,
		);
	}
});

await test("R2-052: syncLeadingSection updates live host options from ctx.getSystemPromptOptions after mid-run compaction", async () => {
	const journal = session();
	const recorded: Recorded[] = [];
	let activeBudget = host(100_000);
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const { extension } = await loadFixture((pi) => {
		registerGuidance(pi, () => activeBudget, guidance);
	});
	const beforeStart = requireValue(extension.handlers.get("before_agent_start")?.[0]);
	const contextWithSystem = requireValue(extension.handlers.get("context_with_system")?.[0]);

	const step1Options: { sections: Record<string, string> } = { sections: {} };
	await beforeStart({ systemPromptOptions: step1Options }, journal.ctx);
	const g100 = step1Options.sections.posthorse;
	assert.match(requireValue(g100), /100,000 tokens/u);

	// Step 2 compacts into a fresh epoch on a 200k model and Pi clones _runSystemPromptOptions.
	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	activeBudget = host(200_000);
	const step2LiveOptions: { sections: Record<string, string> } = {
		sections: { posthorse: requireValue(g100) },
	};
	const liveCtx = {
		...journal.ctx,
		getSystemPromptOptions: () => step2LiveOptions,
	};
	await contextWithSystem(
		{
			messages: [
				{ role: "system", content: "sys", sections: {}, timestamp: 0 },
				{ role: "user", content: "continue", timestamp: 1 },
			],
		},
		liveCtx,
	);
	assert.match(requireValue(step2LiveOptions.sections.posthorse), /200,000 tokens/u);
	assert.equal(step2LiveOptions.sections.posthorse, step1Options.sections.posthorse);
});

await test("R2-053: tool-only hosts skip preview-sections and before_agent_start without reading usage or appending", async () => {
	const events = createEventBus();
	const journal = session("tool-host");
	const recorded: Recorded[] = [];
	let usageCalls = 0;
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const { extension, runtime } = await loadFixture((pi) => {
		registerGuidance(
			{ ...pi, events },
			() => {
				usageCalls++;
				throw new Error("tool-only host has no context usage");
			},
			guidance,
		);
	});
	const appended: string[] = [];
	runtime.appendEntry = (type) => {
		appended.push(type);
	};
	const ctx = {
		...journal.ctx,
		getContextUsage() {
			usageCalls++;
			throw new Error("tool-only host has no context usage");
		},
		getSystemPrompt: () => "",
	};
	observeSessionStart({ toolHost: true }, ctx);

	const previewSections: Record<string, unknown> = {};
	events.emit("system-prompt:preview-sections", { ctx, sections: previewSections });
	assert.equal(Object.hasOwn(previewSections, "posthorse"), false);

	const beforeStart = requireValue(extension.handlers.get("before_agent_start")?.[0]);
	const unforcedOptions: { sections: Record<string, string> } = { sections: {} };
	await beforeStart({ systemPromptOptions: unforcedOptions }, ctx);
	assert.equal(Object.hasOwn(unforcedOptions.sections, "posthorse"), false);

	const forcedOptions = { sections: {}, forceSystemPrompt: "Forced" };
	await beforeStart({ systemPromptOptions: forcedOptions }, ctx);
	assert.equal(usageCalls, 0);
	assert.deepEqual(appended, []);
	assert.deepEqual(recorded, []);
});

await test("R2-054: withMemoryEpoch overrides stale collected state when appendEntry does not advance leafId", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	let persist = true;
	const registry: GuidanceRegistry = {
		appendEntry(type: string, data: unknown) {
			recorded.push({ type, data });
			if (persist) {
				journal.append({
					type: "custom",
					id: `e${journal.entries.length + 1}`,
					customType: type,
					data,
				});
			}
		},
		getAllTools: (): ToolInfo[] => [],
		getActiveTools: (): string[] => [],
	};
	const guidance = createWindowGuidance(registry);
	const budgetA = host(100_000);
	const budgetB = host(200_000);

	const initial = guidance.plan(journal.ctx, budgetA);
	assert.equal(recorded.length, 1);
	journal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply", stopReason: "stop" },
	});
	persist = false;

	const firstB = guidance.plan(journal.ctx, budgetB);
	assert.equal(recorded.length, 2);
	assert.equal(firstB.leading, initial.leading);
	assert.match(firstB.current, /200,000 tokens/u);
	assert.deepEqual(firstB.updates, [{ entryId: undefined, text: firstB.current }]);

	// Calling plan() again with budget B must reuse the unpersisted memory override and not append endlessly.
	const secondB = guidance.plan(journal.ctx, budgetB);
	assert.equal(recorded.length, 2);
	assert.equal(secondB.leading, initial.leading);
	assert.equal(secondB.current, firstB.current);
	assert.deepEqual(secondB.updates, [{ entryId: undefined, text: firstB.current }]);
});

await test("R2-055: empty branch_summary entries do not defeat pending guidance deduplication", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budgetA = host(100_000);
	const budgetB = host(200_000);
	const budgetC = host(300_000);

	const initial = guidance.plan(journal.ctx, budgetA);
	journal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply", stopReason: "stop" },
	});
	const switchB = guidance.plan(journal.ctx, budgetB);
	assert.equal(switchB.updates.length, 1);

	// Empty branch_summary produces no message in Pi's projection, so update C replaces B.
	journal.append({ type: "branch_summary", id: "bs-empty", summary: "" });
	const switchC = guidance.plan(journal.ctx, budgetC);
	assert.equal(switchC.leading, initial.leading);
	assert.equal(switchC.updates.length, 1);
	assert.equal(switchC.updates[0]?.text, switchC.current);

	// Non-empty branch_summary DOES produce a message, so a subsequent switch appends.
	journal.append({ type: "branch_summary", id: "bs-real", summary: "Summary of branch" });
	const backToB = guidance.plan(journal.ctx, budgetB);
	assert.equal(backToB.updates.length, 2);
	assert.equal(backToB.updates[0]?.text, switchC.current);
	assert.equal(backToB.updates[1]?.text, switchB.current);
});

await test("R2-056 & R2-057: pruneReplayedGuidancePatches prunes superseded unlocked budgets and keeps host metadata", () => {
	const lead = {
		role: "system" as const,
		content: "",
		sections: { posthorse: wrapGuidanceSection("G_100") },
		timestamp: 0,
	};
	const supersededPatch = {
		role: "system" as const,
		content: "",
		sections: { posthorse: wrapGuidanceSection("G_200") },
		timestamp: 10,
	};
	const boundaryPatch = {
		role: "system" as const,
		content: "",
		sections: { posthorse: wrapGuidanceSection("G_300") },
		providerSummaryBoundary: true,
		timestamp: 20,
	};
	const user = { role: "user" as const, content: "hello", timestamp: 30 };
	const pruned = pruneReplayedGuidancePatches(
		[lead, supersededPatch, boundaryPatch, user],
		lead,
		{
			anchorId: undefined,
			firstPostAnchorId: undefined,
			leading: "G_300",
			current: "G_300",
			updates: [],
			delivered: new Set(["G_100", "G_200", "G_300"]),
		},
	);
	assert.ok(pruned !== undefined);
	assert.equal(
		pruned.length,
		3,
		"superseded G_200 patch is spliced out while metadata patch stays",
	);
	assert.equal(pruned[0], lead);
	assert.equal(Reflect.get(requireValue(pruned[1]), "providerSummaryBoundary"), true);
	assert.deepEqual(Reflect.get(requireValue(pruned[1]), "sections"), {});
	assert.equal(pruned[2], user);
});

await test("R2-058: system messages match structurally rather than by timestamp alone, and insertions never land at index 0", () => {
	const lead = {
		role: "system" as const,
		content: "policy",
		sections: { identity: "pi" },
		timestamp: 0,
	};
	const u1 = { role: "user" as const, content: "one", timestamp: 1 };
	const prunedPosthorsePatch = {
		role: "system" as const,
		content: "",
		sections: { posthorse: wrapGuidanceSection("G_100") },
		timestamp: 100,
	};
	const u2 = { role: "user" as const, content: "two", timestamp: 2 };
	const toolPatchSameTs = {
		role: "system" as const,
		content: "",
		toolsAdded: [{ name: "extra_tool", description: "extra", parameters: {} }],
		timestamp: 100,
	};
	const u3 = { role: "user" as const, content: "three", timestamp: 3 };
	// prunedPosthorsePatch was removed from messages, while toolPatchSameTs remains at timestamp 100.
	const messages = [lead, u1, u2, toolPatchSameTs, u3];
	const projection = [
		{ sourceEntry: { type: "message", id: "s0" }, messages: [lead] },
		{ sourceEntry: { type: "message", id: "u1" }, messages: [u1] },
		{ sourceEntry: { type: "message", id: "s1" }, messages: [prunedPosthorsePatch] },
		{ sourceEntry: { type: "custom", id: "g-before-s2" }, messages: [] },
		{ sourceEntry: { type: "message", id: "u2" }, messages: [u2] },
		{ sourceEntry: { type: "message", id: "s2" }, messages: [toolPatchSameTs] },
		{ sourceEntry: { type: "message", id: "u3" }, messages: [u3] },
		{ sourceEntry: { type: "custom", id: "g-after-u3" }, messages: [] },
	];
	const placement = resolveGuidancePlacement(
		messages,
		{
			sessionManager: {
				...session().ctx.sessionManager,
				buildSessionProjection: () => ({ entries: projection, messages }),
			},
		},
		{
			anchorId: undefined,
			firstPostAnchorId: "s0",
			leading: "G_100",
			current: "G_300",
			updates: [
				{ entryId: "g-before-s2", text: "G_200" },
				{ entryId: "g-after-u3", text: "G_300" },
			],
		},
	);
	assert.deepEqual(
		placement.insertions,
		[
			{ at: 2, text: "G_200" },
			{ at: 5, text: "G_300" },
		],
		"pruned posthorse patch does not collide with toolPatchSameTs at the same timestamp",
	);

	// Leading custom guidance entry before any projected system message must clamp after head (at >= 1).
	const simpleMessages = [lead, u1];
	const leadingUpdateProjection = [
		{ sourceEntry: { type: "custom", id: "g-first" }, messages: [] },
		{ sourceEntry: { type: "message", id: "u1" }, messages: [u1] },
	];
	const clamped = resolveGuidancePlacement(
		simpleMessages,
		{
			sessionManager: {
				...session().ctx.sessionManager,
				buildSessionProjection: () => ({
					entries: leadingUpdateProjection,
					messages: simpleMessages,
				}),
			},
		},
		{
			anchorId: undefined,
			firstPostAnchorId: "g-first",
			leading: "G_100",
			current: "G_200",
			updates: [{ entryId: "g-first", text: "G_200" }],
		},
	);
	assert.deepEqual(clamped.insertions, [{ at: 1, text: "G_200" }]);
});

await test("R2-059: carried guidance fallback inserts after compactionSummary when projection omits summary entry", () => {
	const lead = {
		role: "system" as const,
		content: "",
		providerSummary: {
			provider: "faux",
			api: "faux",
			model: "faux-1",
			block: { text: "one line" },
		},
		timestamp: 1,
	};
	const keptReply = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "kept" }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 2,
	};
	const summary = {
		role: "compactionSummary" as const,
		summary: "recovery record",
		tokensBefore: 100,
		timestamp: 3,
	};
	const nextUser = { role: "user" as const, content: "continue", timestamp: 4 };
	const messages = [lead, keptReply, summary, nextUser];
	const projection = [
		{ sourceEntry: { type: "compaction", id: "c1" }, messages: [lead] },
		{ sourceEntry: { type: "message", id: "a1" }, messages: [keptReply] },
		{ sourceEntry: { type: "custom", id: "post-switch" }, messages: [] },
		{ sourceEntry: { type: "message", id: "u2" }, messages: [nextUser] },
	];
	const placement = resolveGuidancePlacement(
		messages,
		{
			sessionManager: {
				...session().ctx.sessionManager,
				buildSessionProjection: () => ({ entries: projection, messages }),
			},
		},
		{
			anchorId: undefined,
			firstPostAnchorId: "u1",
			leading: "guidance A",
			current: "guidance C",
			updates: [
				{ entryId: "summarized-switch", text: "guidance B" },
				{ entryId: "post-switch", text: "guidance C" },
			],
		},
	);
	assert.equal(placement.leading, "guidance A");
	assert.deepEqual(placement.insertions, [
		{ at: 3, text: "guidance B" },
		{ at: 3, text: "guidance C" },
	]);
});

await test("R2-063: get_context_remaining omits null/non-finite percentages and sanitizes display.usage.percent", async () => {
	let currentPercent: number | null = null;
	const { extension, runtime } = await loadFixture((pi) => {
		registerContextTools(
			pi,
			() => ({
				getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
				getContextUsage: () => ({
					tokens: 80_000,
					contextWindow: 100_000,
					percent: currentPercent,
				}),
				getSystemPrompt: () => "policy",
			}),
			() => 0,
			() => {},
		);
	});
	runtime.getAllTools = () => [];
	runtime.getActiveTools = () => [];
	const ctx = session().ctx;

	for (const badPercent of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
		currentPercent = badPercent;
		const result = await executeFixtureTool(extension, "get_context_remaining", {}, ctx);
		const text = result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		assert.match(text, /\(80,000\/100,000 used\)\./u);
		assert.doesNotMatch(text, /0%|NaN%|Infinity%/u);
		const details = record(result.details);
		assert.equal(record(details.usage).percent, null);
	}
});
