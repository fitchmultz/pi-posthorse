import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { buildGuidance, fitsActiveWindow, pageCapacity } from "../../src/budget.ts";
import type { PolicyContext } from "../../src/contracts.ts";
import { wrapGuidanceSection } from "../../src/guidance-placement.ts";
import { observeSessionStart } from "../../src/host.ts";
import {
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	record,
	requireValue,
	stringValue,
} from "../harness.ts";
import { textOf } from "../host-helpers.ts";
import {
	emptyProjection,
	guidanceFor,
	indexedBranch,
	projectContext,
	run,
	setup,
	usageContext,
} from "../posthorse-helpers.ts";
import {
	boundary,
	policy,
	prepareEvent,
	rolloverFixture,
	system,
	user,
} from "./rollover-test-helpers.ts";

await test("only usable, enabled budgets expose a rollover line", async (t) => {
	const f = await rolloverFixture(t);
	for (const { contextWindow, tokens, reserveTokens, enabled, state, remedy, rolloverAt } of [
		{
			contextWindow: 4_096,
			tokens: 3_596,
			reserveTokens: 16_384,
			enabled: true,
			state: "unsupported",
			remedy: /context window is under 10,000 tokens/u,
		},
		{
			contextWindow: 16_384,
			tokens: 15_884,
			reserveTokens: 16_384,
			enabled: true,
			state: "unsupported",
			remedy: /Lower compaction.reserveTokens/u,
		},
		{
			contextWindow: 100_000,
			tokens: 99_000,
			reserveTokens: 16_384,
			enabled: false,
			state: "disabled",
			remedy: /checkpoint reminders are off/iu,
		},
		{
			contextWindow: 400_000,
			tokens: 1_000,
			reserveTokens: 64_000,
			enabled: true,
			state: "enabled",
			remedy: /rollover line is 336,001/u,
			rolloverAt: 336_001,
		},
		{
			contextWindow: 272_000,
			tokens: 205_000,
			reserveTokens: 64_000,
			enabled: true,
			state: "enabled",
			remedy: /rollover line is 208,001/u,
			rolloverAt: 208_001,
		},
	]) {
		const settings = { ...policy, enabled, reserveTokens };
		const context = {
			...f.context,
			model: { ...f.context.model, contextWindow },
			getContextUsage: () => ({
				contextWindow,
				tokens,
				percent: (tokens / contextWindow) * 100,
			}),
			getCompactionSettings: () => settings,
		};
		const guidance = buildGuidance(context);
		assert.match(guidance, remedy);
		assert.ok(guidance.includes(contextWindow.toLocaleString("en-US")));
		const remaining = await executeFixtureTool(
			f.extension,
			"get_context_remaining",
			{},
			context,
		);
		assert.equal(remaining.details?.kind, "context");
		assert.equal(remaining.details.rollover, state);
		assert.equal(remaining.details.rolloverAt, rolloverAt);
		if (state !== "enabled") {
			assert.doesNotMatch(guidance, /rollover line is|leaves -/u);
			await f.turn(boundary(f), context);
			assert.deepEqual(f.sent, []);
			const event = prepareEvent(f);
			assert.equal(
				await f.prepare(
					{ ...event, preparation: { ...event.preparation, settings } },
					context,
				),
				undefined,
			);
			const reset = await executeFixtureTool(
				f.extension,
				"new_context",
				{ handoff: "still works" },
				context,
			);
			assert.match(textOf(reset), /Requested a fresh Pi context/u);
			if (contextWindow === 4_096) {
				await assert.rejects(
					executeFixtureTool(
						f.extension,
						"new_context",
						{ handoff: "x".repeat(8_192) },
						context,
					),
					/too large for the active model/iu,
				);
			}
		}
	}
});

await test("unknown readings and malformed policy do not invent a budget or hide usable capacity", async (t) => {
	const f = await rolloverFixture(t);
	for (const [name, reading, reserveTokens] of [
		["no reading", undefined, 16_384],
		["zero capacity", { tokens: 1000, contextWindow: 0 }, 16_384],
		["negative usage", { tokens: -500, contextWindow: 100_000 }, 16_384],
		["invalid reserve", { tokens: 1000, contextWindow: 100_000 }, NaN],
	] as const) {
		const context = {
			...f.context,
			model: { ...f.context.model, contextWindow: 2_000_000 },
			getContextUsage: () => reading && { ...reading, percent: null },
			getCompactionSettings: () => ({ ...policy, reserveTokens }),
		};
		const result = await executeFixtureTool(f.extension, "get_context_remaining", {}, context);
		assert.match(textOf(result), /not known until the next model response/u, name);
		if (name === "no reading") {
			assert.match(buildGuidance(context), /Configured context capacity is unknown/u);
		} else if (name === "invalid reserve") {
			assert.match(buildGuidance(context), /Configured context capacity: 100,000 tokens/u);
			assert.match(buildGuidance(context), /compaction settings are invalid/u);
		}
	}

	const full = {
		...f.context,
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 36_000, percent: 36 }),
		getCompactionSettings: () => ({ ...policy, reserveTokens: 64_000 }),
	};
	const result = await executeFixtureTool(f.extension, "get_context_remaining", {}, full);
	assert.match(
		textOf(result),
		/≈1 tokens until automatic rollover \(line at 36,001\); ≈64,000 tokens until the configured context limit/u,
	);
});

await test("one notes page uses a single live policy snapshot even without a native reading", async (t) => {
	const f = await rolloverFixture(t);
	mkdirSync(join(f.context.cwd, ".pi", "notes"), { recursive: true });
	writeFileSync(join(f.context.cwd, ".pi", "notes", "state.md"), "saved state");
	const getCompactionSettings = t.mock.fn(f.context.getCompactionSettings);
	for (const [getUsage, expectedSettingsReads] of [
		[() => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }), 1],
		[() => ({ tokens: null, contextWindow: 100_000, percent: null }), 1],
		[() => undefined, 0],
	] as const) {
		const getContextUsage = t.mock.fn<() => ReturnType<typeof getUsage>>(getUsage);
		const result = await executeFixtureTool(
			f.extension,
			"notes",
			{ op: "read", path: "state.md" },
			{
				...f.context,
				getContextUsage,
				getCompactionSettings,
			},
		);
		assert.match(textOf(result), /saved state/u);
		assert.equal(getContextUsage.mock.callCount(), 1);
		assert.equal(getCompactionSettings.mock.callCount(), expectedSettingsReads);
		getCompactionSettings.mock.resetCalls();
	}
});

await test("forced prompts keep guidance through a continuing turn and return to sections on settlement", async () => {
	const { handlers, context } = await setup();
	const beforeStart = requireValue(handlers.get("before_agent_start"));
	const sections = { other: "Keep this policy" };
	await beforeStart(
		{ systemPromptOptions: { sections, customPrompt: "Custom instructions" } },
		context,
	);
	assert.equal(sections.other, "Keep this policy");
	assert.match(guidanceFor(handlers, context), /rollover line is 83,617 tokens used/u);
	await beforeStart(
		{ systemPromptOptions: { forceSystemPrompt: "Forced instructions" } },
		context,
	);
	await requireValue(handlers.get("turn_start"))({}, context);
	const head = { role: "system", content: "Forced instructions", timestamp: 0 };
	const next = { role: "system", content: "", timestamp: 0 };
	const summary = {
		role: "compactionSummary",
		summary: "Earlier work",
		tokensBefore: 0,
		timestamp: 0,
	};
	const forced = projectContext(handlers, context, [head, next, summary]);
	assert.deepEqual(
		forced.map((message) => message["role"]),
		["system", "system", "custom", "compactionSummary"],
	);
	assert.equal(forced[0]?.["content"], head.content);
	assert.match(
		stringValue(forced[2]?.["content"]),
		/Configured context capacity: 100,000 tokens/u,
	);

	await requireValue(handlers.get("agent_settled"))({}, context);
	const projected = projectContext(handlers, context, [{ ...head, sections: {} }]);
	assert.equal(projected.length, 1);
	assert.match(
		stringValue(record(projected[0]?.["sections"])["posthorse"]),
		/Configured context capacity: 100,000 tokens/u,
	);
});

await test("guidance parsing ignores unclosed fences and recognizes inline spans, repeated sections and a final newline", () => {
	const base: PolicyContext = {
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 80_000, percent: 80 }),
		getCompactionSettings: () => policy,
		getSystemPrompt: () => "",
	};
	const guidance = wrapGuidanceSection(buildGuidance(base));
	const tokens = estimateTokens({ ...system, content: guidance });
	const line = 100_000 - policy.reserveTokens + 1;
	const capacity = (prompt: string) =>
		pageCapacity({ ...base, getSystemPrompt: () => prompt }, () => 0);
	const tools = "<tools>\n- read\n</tools>";
	for (const prompt of [
		`\`\`\`literal\`\`\` example\n\n${guidance}\n\n\`\`\`\nexample\n\`\`\``,
		`${tools}\n\n${guidance}\n\n${tools}`,
		`${tools}\n\n${guidance}\n\n<addendum>\nQuoted close:\n</tools>\n\nDone.\n</addendum>`,
		`${guidance}\n`,
	]) {
		assert.equal(capacity(prompt), line - 80_000);
	}
	assert.equal(capacity(`Prompt\n\n\`\`\`markdown\n\n${guidance}`), line - 80_000 - tokens);
});

await test("capacity checks snapshot the prompt once", () => {
	let reads = 0;
	assert.equal(
		fitsActiveWindow(
			{
				getContextUsage: () => ({ contextWindow: 100_000, tokens: -500, percent: -0.5 }),
				getCompactionSettings: () => policy,
				getSystemPrompt: () => {
					reads++;
					return system.content;
				},
			},
			0,
			0,
			"continue",
		),
		true,
	);
	assert.equal(reads, 1);
});

await test("prepared tool costs survive settlement until the active tool list changes", async () => {
	const { handlers, tools, context: base } = await setup();
	const context = usageContext(base, 32_768, 1000);
	tools.set("codemode", requireValue(tools.get("history")));
	const prepare = (name: string) =>
		projectContext(handlers, context, [
			{
				role: "system",
				content: "",
				timestamp: 0,
				toolsAdded: [
					{ name, description: "x".repeat(100_000), parameters: { type: "object" } },
				],
			},
		]);
	const reset = async () => {
		// Each probe is a separate foreground turn, including rejected handoffs.
		await requireValue(handlers.get("turn_start"))({}, context);
		return run(tools, "new_context", { handoff: "continue" }, context);
	};
	await requireValue(handlers.get("before_agent_start"))(
		{
			systemPromptOptions: { sections: {}, hiddenTools: ["hidden"] },
		},
		context,
	);
	prepare("hidden");
	await reset();
	prepare("visible");
	await assert.rejects(reset(), /limit 0/u);
	await handlers.get("session_shutdown")?.({ reason: "quit" }, context);
	await assert.rejects(reset(), /limit 0/u);
	await requireValue(handlers.get("agent_settled"))({}, context);
	await assert.rejects(reset(), /limit 0/u);
	await requireValue(handlers.get("session_tree"))({}, context);
	await reset();
	prepare("visible");
	await assert.rejects(reset(), /limit 0/u);
	tools.set("extra", requireValue(tools.get("notes")));
	await reset();
	prepare("hidden");
	await assert.rejects(reset(), /limit 0/u);
});

await test("activeToolTokens deduplicates colliding tool names preferring unnamespaced tools", async () => {
	for (const order of ["unnamespaced-first", "namespaced-first"] as const) {
		const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
		const unnamespaced = {
			name: "read",
			description: "short",
			parameters: { type: "object" },
			exposure: "direct" as const,
			sourceInfo: extension.sourceInfo,
		};
		const namespaced = {
			name: "read",
			namespace: { name: "mcp" },
			description: "x".repeat(60_000),
			parameters: { type: "object" },
			exposure: "direct" as const,
			sourceInfo: extension.sourceInfo,
		};
		runtime.getActiveTools = () => ["read", "new_context"];
		runtime.getAllTools = () =>
			order === "unnamespaced-first"
				? [unnamespaced, namespaced]
				: [namespaced, unnamespaced];
		const context = {
			cwd: process.cwd(),
			model: { contextWindow: 32_768 },
			sessionManager: {
				...indexedBranch([]),
				getSessionFile: (): string | undefined => undefined,
				buildSessionProjection: emptyProjection,
			},
			getContextUsage: () => ({ tokens: 1_000, contextWindow: 32_768, percent: 3 }),
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
			getSystemPrompt: () => "Short prompt.",
			hasPendingMessages: () => false,
		};
		// If the 60k-char namespaced duplicate were counted or won over unnamespaced "read", freshPayloadChars would be 0.
		const result = await executeFixtureTool(
			extension,
			"new_context",
			{ handoff: "fits cleanly" },
			context,
		);
		assert.match(textOf(result), /Requested a fresh Pi context/u);
	}
});

await test("partial, projected-prefix, settled, and tool-only contexts cannot replace prepared tool costs", async (t) => {
	const f = await rolloverFixture(t);
	f.runtime.getActiveTools = () => ["codemode", "extra"];
	const start = requireValue(f.extension.handlers.get("before_agent_start")?.[0]);
	const prepare = requireValue(f.contextHooks[0]);
	const tool = { name: "codemode", description: "d".repeat(400_000), parameters: {} };
	const cheap = { ...system, toolsAdded: [{ ...tool, description: "cheap" }] };
	const expensive = { ...system, toolsAdded: [tool] };
	const reset = async () => {
		for (const handler of requireValue(f.extension.handlers.get("turn_start"))) {
			await handler({}, f.context);
		}
		return executeFixtureTool(f.extension, "new_context", { handoff: "continue" }, f.context);
	};
	await start({ systemPromptOptions: { hiddenTools: ["extra"] } }, f.context);
	await prepare({ messages: [expensive] }, f.context);
	await assert.rejects(reset(), /limit 0/u);
	for (const event of [
		{ truncated: true, messages: [cheap] },
		{ scope: "prefix", messages: [cheap] },
		{ messages: [user(1)] },
	]) {
		await prepare(event, f.context);
		await assert.rejects(reset(), /limit 0/u);
	}
	await start(
		{ systemPromptOptions: { sections: { codemode: "instructions" }, hiddenTools: [] } },
		f.context,
	);
	await prepare({ messages: [cheap] }, f.context);
	await assert.rejects(reset(), /limit 0/u);

	const toolHost = { ...f.context, sessionManager: SessionManager.inMemory() };
	observeSessionStart({ toolHost: true }, toolHost);
	await start({ systemPromptOptions: { hiddenTools: ["extra"] } }, f.context);
	await prepare({ messages: [cheap] }, toolHost);
	await assert.rejects(reset(), /limit 0/u);

	for (const handler of requireValue(f.extension.handlers.get("agent_settled"))) {
		await handler({}, f.context);
	}
	await prepare({ messages: [cheap] }, f.context);
	await assert.rejects(reset(), /limit 0/u);

	await start({ systemPromptOptions: { hiddenTools: ["extra"] } }, f.context);
	await prepare({ messages: [cheap] }, f.context);
	await assert.doesNotReject(reset());
});
