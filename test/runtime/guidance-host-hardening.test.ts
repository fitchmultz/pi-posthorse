import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { buildGuidance, ALL_GUIDANCE_TOOLS } from "../../src/budget.ts";
import type { PolicyContext } from "../../src/contracts.ts";
import type { EntryLike } from "../../src/core-contracts.ts";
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
import { hostFixture, textOf, toolTurn } from "../host-helpers.ts";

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
	assert.equal(options.sections["posthorse"], body);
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
	assert.ok(Array.isArray(result["messages"]));
	assert.equal(
		result["messages"].filter((m) => record(m)["customType"] === "posthorse-guidance").length,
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

	// Real Pi prompt structure: <addendum> before <posthorse>, plus trailing newline or second <addendum>.
	const piPromptBase = [
		"You are a coding assistant running inside pi.",
		"<tools>\n- read: Read files\n</tools>",
		"<addendum>\nFirst addendum content.\n</addendum>",
		"<cwd>\n/tmp/project\n</cwd>",
	].join("\n\n");
	const piPromptWithPosthorse = `${piPromptBase}\n\n${wrapped}`;
	for (const [suffix, expected] of [
		["\n", `${piPromptBase}\n`],
		["\r\n", `${piPromptBase}\r\n`],
		[
			"\n\n<addendum>\nSecond addendum appended later.\n</addendum>",
			`${piPromptBase}\n\n<addendum>\nSecond addendum appended later.\n</addendum>`,
		],
	] as const) {
		const opts: { sections: Record<string, string>; forceSystemPrompt?: string } = {
			sections: {},
		};
		await beforeStart({ systemPromptOptions: opts }, journal.ctx);
		opts.forceSystemPrompt = `${piPromptWithPosthorse}${suffix}`;
		await contextWithSystem(
			{
				messages: [
					{ role: "system", content: "sys", timestamp: 0 },
					{ role: "user", content: "go", timestamp: 1 },
				],
			},
			journal.ctx,
		);
		assert.equal(opts.forceSystemPrompt, expected);
		assert.equal(opts.forceSystemPrompt.includes("<posthorse>"), false);
	}
});

await test("R2-049/R2-050 live Official Pi 1.12.0: forced trailing newline and repeated <addendum> strip stale <posthorse>", async (t) => {
	for (const suffix of ["\n", "\n\n<addendum>\nSecond addendum appended later.\n</addendum>\n"]) {
		const captured: TranscriptContext[] = [];
		const h = await hostFixture(t, {
			models: [{ id: "m1", contextWindow: 100_000, maxTokens: 1_000 }],
			extension(pi) {
				pi.on("before_agent_start", (event) => {
					event.systemPromptOptions.appendSystemPrompt = "First addendum content.";
				});
			},
			afterExtension(pi) {
				pi.on("before_agent_start", (event) => ({
					systemPrompt: `${event.systemPrompt}${suffix}`,
				}));
			},
		});
		h.faux.setResponses([
			(ctx) => {
				captured.push(ctx);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("Check forced prompt stripping.");
		const sent = requireValue(captured[0]);
		const systemPrompt = getCurrentSystemPrompt(sent.messages);
		assert.equal(
			systemPrompt.includes("<posthorse>"),
			false,
			"forced leading system prompt must not retain stale <posthorse> block",
		);
		assert.match(systemPrompt, /First addendum content\./u);
		if (suffix.includes("Second addendum")) {
			assert.match(systemPrompt, /Second addendum appended later\./u);
		}
		const injected = sent.messages.filter(
			(message) =>
				message.role !== "system" &&
				textOf(message).includes("## Automatic context management (Posthorse)"),
		);
		assert.equal(injected.length, 1);
	}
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
	assert.ok(Array.isArray(result["messages"]));
	const injected: unknown = result["messages"].find(
		(m) => record(m)["customType"] === "posthorse-guidance",
	);
	assert.ok(injected !== undefined);
	assert.match(
		String(record(injected)["content"]),
		/Configured context capacity: 272,000 tokens/u,
	);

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

	// Pre-forced real Pi prompt structure with trailing newline and repeated <addendum> after <posthorse>.
	const piBase = [
		"You are a coding assistant running inside pi.",
		"<addendum>\nInitial addendum.\n</addendum>",
		"<cwd>\n/tmp/project\n</cwd>",
	].join("\n\n");
	const piStale = `${piBase}\n\n${staleWrapped}`;
	for (const [suffix, expected] of [
		["\n", `${piBase}\n`],
		[
			"\n\n<addendum>\nAppended addendum.\n</addendum>\n",
			`${piBase}\n\n<addendum>\nAppended addendum.\n</addendum>\n`,
		],
	] as const) {
		const forcedOpts = { sections: {}, forceSystemPrompt: `${piStale}${suffix}` };
		await beforeStart({ systemPromptOptions: forcedOpts }, journal.ctx);
		const forcedResult = record(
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
		assert.equal(forcedOpts.forceSystemPrompt, expected);
		assert.equal(forcedOpts.forceSystemPrompt.includes("<posthorse>"), false);
		assert.ok(Array.isArray(forcedResult["messages"]));
		const customGuidance = forcedResult["messages"].filter(
			(m) => record(m)["customType"] === "posthorse-guidance",
		);
		assert.equal(customGuidance.length, 1);
	}

	// Multiple distinct stale top-level <posthorse> guidance blocks in a pre-forced prompt must all
	// be removed in one pass, while preserving nested/fenced copies and unrelated sections.
	const stale200kWrapped = wrapGuidanceSection(buildGuidance(host(200_000), ALL_GUIDANCE_TOOLS));
	const nestedQuote = `<project_context>\nExample:\n\n${staleWrapped}\n</project_context>`;
	const fencedQuote = `Docs:\n\n\`\`\`xml\n${stale200kWrapped}\n\`\`\``;
	const unrelatedPosthorse = "<posthorse>\nUnrelated custom block.\n</posthorse>";
	const multiStaleOptions = {
		sections: {},
		forceSystemPrompt: [
			staleWrapped,
			stale200kWrapped,
			nestedQuote,
			fencedQuote,
			unrelatedPosthorse,
			"OTHER_POLICY",
		].join("\n\n"),
	};
	await beforeStart({ systemPromptOptions: multiStaleOptions }, journal.ctx);
	const multiResult = record(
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
	assert.equal(
		multiStaleOptions.forceSystemPrompt,
		[nestedQuote, fencedQuote, unrelatedPosthorse, "OTHER_POLICY"].join("\n\n"),
	);
	assert.ok(Array.isArray(multiResult["messages"]));
	const injectedMulti = multiResult["messages"].filter(
		(m) => record(m)["customType"] === "posthorse-guidance",
	);
	assert.equal(injectedMulti.length, 1);
	assert.match(
		String(record(injectedMulti[0])["content"]),
		/Configured context capacity: 272,000 tokens/u,
	);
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
	assert.ok(Array.isArray(resB1["messages"]));
	assert.equal(
		resB1["messages"].some((m) => record(m)["customType"] === "posthorse-guidance"),
		false,
	);
	const headSections = record(record(resB1["messages"][0])["sections"]);
	assert.match(String(headSections["posthorse"]), /Configured context capacity: 100,000 tokens/u);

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
		assert.ok(Array.isArray(resA["messages"]));
		assert.equal(
			resA["messages"].some((m) => record(m)["customType"] === "posthorse-guidance"),
			false,
		);
	}
});

await test("R2-052: multi-step Official Pi 1.12.0 tool run with mid-run reset keeps fresh leading guidance without reverting", async (t) => {
	const seenSystemPrompts: string[] = [];
	const seenPosthorsePatches: string[][] = [];
	const h = await hostFixture(t, {
		models: [
			{ id: "small", contextWindow: 100_000, maxTokens: 1_000 },
			{ id: "large", contextWindow: 200_000, maxTokens: 1_000 },
		],
		afterExtension(pi) {
			pi.registerTool({
				name: "switch_to_large",
				label: "Switch to large",
				description: "Switch to the 200k model",
				parameters: { type: "object", properties: {} },
				async execute() {
					await h.session.setModel(requireValue(h.faux.getModel("large")));
					return { content: [{ type: "text", text: "switched" }], details: {} };
				},
			});
			pi.registerTool({
				name: "noop_step",
				label: "Noop step",
				description: "Trigger a third turn in the same run",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "done" }], details: {} };
				},
			});
		},
	});
	const recordTurn = (ctx: TranscriptContext) => {
		seenSystemPrompts.push(getCurrentSystemPrompt(ctx.messages));
		const midPatches = ctx.messages
			.slice(1)
			.filter(
				(message) =>
					message.role === "system" &&
					typeof message.sections?.["posthorse"] === "string",
			)
			.map((message) =>
				message.role === "system" ? (message.sections?.["posthorse"] ?? "") : "",
			);
		seenPosthorsePatches.push(midPatches);
	};
	h.faux.setResponses([
		(ctx) => {
			recordTurn(ctx);
			return toolTurn(
				fauxToolCall("switch_to_large", {}),
				fauxToolCall("new_context", { handoff: "Continue on 200k model." }),
			);
		},
		(ctx) => {
			recordTurn(ctx);
			return toolTurn(fauxToolCall("noop_step", {}));
		},
		(ctx) => {
			recordTurn(ctx);
			return fauxAssistantMessage("Finished on 200k.");
		},
	]);
	await h.session.prompt("Run multi-step reset.");
	assert.equal(seenSystemPrompts.length, 3);
	assert.match(
		requireValue(seenSystemPrompts[0]),
		/Configured context capacity: 100,000 tokens/u,
	);
	assert.match(
		requireValue(seenSystemPrompts[1]),
		/Configured context capacity: 200,000 tokens/u,
	);
	assert.match(
		requireValue(seenSystemPrompts[2]),
		/Configured context capacity: 200,000 tokens/u,
	);
	assert.doesNotMatch(
		requireValue(seenSystemPrompts[2]),
		/Configured context capacity: 100,000 tokens/u,
	);
	assert.deepEqual(
		seenPosthorsePatches[2],
		[],
		"step 3 must not emit a mid-conversation revert patch back to 100k",
	);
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

	// Even when the initial budget A append itself was a no-op, an assistant reply still locks A
	// so switching to B after a rescan keeps leading === A and delivers B as a mid-window update.
	const unpersistedJournal = session("no-op-session");
	const unpersistedRecorded: Recorded[] = [];
	const noopGuidance = createWindowGuidance({
		appendEntry(type: string, data: unknown) {
			unpersistedRecorded.push({ type, data });
		},
		getAllTools: (): ToolInfo[] => [],
		getActiveTools: (): string[] => [],
	});
	unpersistedJournal.append({
		type: "message",
		id: "u1",
		message: { role: "user", content: "start" },
	});
	const lockedA = noopGuidance.plan(unpersistedJournal.ctx, budgetA);
	assert.equal(unpersistedRecorded.length, 1);
	unpersistedJournal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply", stopReason: "stop" },
	});
	assert.equal(
		noopGuidance.resolve(unpersistedJournal.ctx, budgetA).locked?.leading,
		lockedA.leading,
	);
	const switchedToB = noopGuidance.plan(unpersistedJournal.ctx, budgetB);
	assert.equal(unpersistedRecorded.length, 2);
	assert.equal(switchedToB.leading, lockedA.leading);
	assert.match(switchedToB.current, /200,000 tokens/u);
	assert.deepEqual(switchedToB.updates, [{ entryId: undefined, text: switchedToB.current }]);
	assert.equal(
		noopGuidance.resolve(unpersistedJournal.ctx, budgetB).locked?.leading,
		lockedA.leading,
	);
	// Repeating plan(B) does not append again.
	assert.deepEqual(noopGuidance.plan(unpersistedJournal.ctx, budgetB), switchedToB);
	assert.equal(unpersistedRecorded.length, 2);

	// When A (100k) and B (200k) are persisted and anchored, and a later switch to C (300k)
	// fails to persist (appendEntry no-op), resolveGuidancePlacement must still deliver C (300k)
	// after anchored B rather than dropping C and leaving stale 200k active.
	const mixedJournal = session("mixed-persist");
	const mixedRecorded: Recorded[] = [];
	let persistMixed = true;
	const mixedGuidance = createWindowGuidance({
		appendEntry(type: string, data: unknown) {
			mixedRecorded.push({ type, data });
			if (persistMixed) {
				mixedJournal.append({
					type: "custom",
					id: `e${mixedJournal.entries.length + 1}`,
					customType: type,
					data,
				});
			}
		},
		getAllTools: (): ToolInfo[] => [],
		getActiveTools: (): string[] => [],
	});
	const lead = { role: "system" as const, content: "policy", sections: {}, timestamp: 0 };
	const u1 = { role: "user" as const, content: "one", timestamp: 1 };
	const a1 = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "reply 1" }],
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
	const u2 = { role: "user" as const, content: "two", timestamp: 3 };
	const a2 = { ...a1, content: [{ type: "text" as const, text: "reply 2" }], timestamp: 4 };
	const u3 = { role: "user" as const, content: "three", timestamp: 5 };

	mixedJournal.append({ type: "message", id: "u1", message: u1 });
	const planA = mixedGuidance.plan(mixedJournal.ctx, host(100_000));
	mixedJournal.append({ type: "message", id: "a1", message: a1 });
	mixedJournal.append({ type: "message", id: "u2", message: u2 });
	const planB = mixedGuidance.plan(mixedJournal.ctx, host(200_000));
	const anchoredBId = requireValue(planB.updates[0]?.entryId);
	mixedJournal.append({ type: "message", id: "a2", message: a2 });
	mixedJournal.append({ type: "message", id: "u3", message: u3 });

	persistMixed = false;
	const planC = mixedGuidance.plan(mixedJournal.ctx, host(300_000));
	assert.equal(planC.leading, planA.leading);
	assert.match(planC.current, /300,000 tokens/u);
	assert.equal(planC.updates.length, 2);
	assert.equal(planC.updates[0]?.entryId, anchoredBId);
	assert.equal(planC.updates[1]?.entryId, undefined);

	const placedMessages = [lead, u1, a1, u2, a2, u3];
	const mixedProjection = [
		{ sourceEntry: { type: "message", id: "s0" }, messages: [lead] },
		{ sourceEntry: { type: "message", id: "u1" }, messages: [u1] },
		{ sourceEntry: { type: "message", id: "a1" }, messages: [a1] },
		{ sourceEntry: { type: "message", id: "u2" }, messages: [u2] },
		{ sourceEntry: { type: "custom", id: anchoredBId }, messages: [] },
		{ sourceEntry: { type: "message", id: "a2" }, messages: [a2] },
		{ sourceEntry: { type: "message", id: "u3" }, messages: [u3] },
	];
	const placementC = resolveGuidancePlacement(
		placedMessages,
		{
			sessionManager: {
				...mixedJournal.ctx.sessionManager,
				buildSessionProjection: () => ({
					entries: mixedProjection,
					messages: placedMessages,
				}),
			},
		},
		planC,
	);
	assert.equal(placementC.leading, planA.leading);
	assert.deepEqual(placementC.insertions, [
		{ at: 4, text: planB.current },
		{ at: placedMessages.length, text: planC.current },
	]);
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

	// Even when projection DOES contain a compactionSummary entry, if an earlier context_with_system
	// hook edited the compactionSummary text so it no longer matches by content, carried guidance
	// must still clamp after compactionSummary (index 3), never inside the protected prefix (index 1).
	const editedSummary = { ...summary, summary: "rewritten recovery record" };
	const editedMessages = [lead, keptReply, editedSummary, nextUser];
	const projectionWithUnmatchedSummary = [
		{ sourceEntry: { type: "compaction", id: "c1" }, messages: [lead, summary] },
		{ sourceEntry: { type: "message", id: "a1" }, messages: [keptReply] },
		{ sourceEntry: { type: "message", id: "u2" }, messages: [nextUser] },
	];
	const editedPlacement = resolveGuidancePlacement(
		editedMessages,
		{
			sessionManager: {
				...session().ctx.sessionManager,
				buildSessionProjection: () => ({
					entries: projectionWithUnmatchedSummary,
					messages: editedMessages,
				}),
			},
		},
		{
			anchorId: undefined,
			firstPostAnchorId: "u1",
			leading: "guidance A",
			current: "guidance B",
			updates: [{ entryId: "summarized-switch", text: "guidance B" }],
		},
	);
	assert.equal(editedPlacement.leading, "guidance A");
	assert.deepEqual(editedPlacement.insertions, [{ at: 3, text: "guidance B" }]);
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
		assert.equal(record(details["usage"])["percent"], null);
	}
});
