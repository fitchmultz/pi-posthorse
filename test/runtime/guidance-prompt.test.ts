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
import { createWindowGuidance, registerGuidance } from "../../src/guidance.ts";
import {
	pruneReplayedGuidancePatches,
	resolveGuidancePlacement,
	wrapGuidanceSection,
} from "../../src/guidance-placement.ts";
import { observeSessionStart } from "../../src/host.ts";
import { loadFixture, record, requireValue } from "../harness.ts";
import { hostFixture, textOf, toolTurn } from "../host-helpers.ts";
import { host, piStub, session, type Recorded } from "./guidance-test-fixture.ts";

await test("forced prompts replace live guidance without stripping quoted or unrelated sections", async (t) => {
	const policy = host(272_000);
	const wrapped = wrapGuidanceSection(
		buildGuidance(policy, { newContext: false, getContextRemaining: false }),
	);
	const stale = wrapGuidanceSection(buildGuidance(host(100_000), ALL_GUIDANCE_TOOLS));
	const otherStale = wrapGuidanceSection(buildGuidance(host(200_000), ALL_GUIDANCE_TOOLS));
	const quoted = [
		`<project_context>
<project_instructions path="/tmp/AGENTS.md">

${wrapped}
</project_instructions>
</project_context>`,
		`<addendum>

${wrapped}
</addendum>`,
		`\`\`\`xml
${wrapped}
\`\`\``,
	].join("\n\n");
	const unrelated = "<posthorse>\nUnrelated custom block.\n</posthorse>";
	const crlf = wrapped.replaceAll("\n", "\r\n");
	for (const [name, preForced, prompt, expected] of [
		[
			"late force with quoted copies",
			false,
			`${quoted}\n\n${wrapped}\n\nPolicy`,
			`${quoted}\n\nPolicy`,
		],
		["CRLF live section", false, `Base\r\n\r\n${crlf}\r\n\r\nPolicy`, "Base\r\n\r\nPolicy"],
		[
			"pre-forced stale sections",
			true,
			`${stale}\n\n${otherStale}\n\n${quoted}\n\n${unrelated}\n\nPolicy`,
			`${quoted}\n\n${unrelated}\n\nPolicy`,
		],
		[
			"pre-forced block at the end",
			true,
			`<addendum>Initial</addendum>\n\n${stale}\n`,
			"<addendum>Initial</addendum>\n",
		],
		[
			"pre-forced block before another addendum",
			true,
			`<addendum>Initial</addendum>\n\n${stale}\n\n<addendum>Later</addendum>\n`,
			"<addendum>Initial</addendum>\n\n<addendum>Later</addendum>\n",
		],
		["plain force without a live section", true, "Plain policy", "Plain policy"],
		[
			"late force ending in CRLF",
			false,
			`<addendum>Initial</addendum>\n\n${wrapped}\r\n`,
			"<addendum>Initial</addendum>\r\n",
		],
	] as const) {
		await t.test(name, async () => {
			const journal = session();
			const registry = piStub([], journal);
			const { extension, runtime } = await loadFixture((pi) => {
				registerGuidance(pi, () => policy, createWindowGuidance(registry));
			});
			runtime.appendEntry = registry.appendEntry;
			const beforeStart = requireValue(extension.handlers.get("before_agent_start")?.[0]);
			const context = requireValue(extension.handlers.get("context_with_system")?.[0]);
			const options: { sections: Record<string, string>; forceSystemPrompt?: string } = {
				sections: {},
			};
			if (preForced) {
				options.forceSystemPrompt = prompt;
			}
			await beforeStart({ systemPromptOptions: options }, journal.ctx);
			if (!preForced) {
				assert.equal(
					wrapGuidanceSection(requireValue(options.sections["posthorse"])),
					wrapped,
				);
				options.forceSystemPrompt = prompt;
			}
			const result = record(
				await context(
					{
						messages: [
							{ role: "system", content: "policy", timestamp: 0 },
							{ role: "user", content: "go", timestamp: 1 },
						],
					},
					journal.ctx,
				),
			);
			assert.equal(options.forceSystemPrompt, expected);
			assert.ok(Array.isArray(result["messages"]));
			const injected = result["messages"]
				.map(record)
				.filter((m) => m["customType"] === "posthorse-guidance");
			assert.equal(injected.length, 1);
			assert.match(
				String(injected[0]?.["content"]),
				/Configured context capacity: 272,000 tokens/u,
			);
		});
	}
});

await test("Pi removes stale guidance before sending forced prompts with a trailing newline or repeated addendum", async (t) => {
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

await test("pending forced prompts cannot leak across sessions or tree navigation", async () => {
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

await test("a tool-run reset keeps fresh leading guidance through later steps", async (t) => {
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

await test("tool-only hosts neither preview nor deliver guidance", async () => {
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

await test("pruning superseded guidance preserves the provider summary boundary", () => {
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

await test("system messages match structurally rather than by timestamp alone, and insertions never land at index 0", () => {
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

await test("carried guidance and live patches stay outside the provider summary's protected prefix", async (t) => {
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
	const reply = { ...fauxAssistantMessage("kept"), timestamp: 2 };
	const summary = {
		role: "compactionSummary" as const,
		summary: "recovery",
		tokensBefore: 100,
		timestamp: 3,
	};
	const later = { ...summary, summary: "later recovery", timestamp: 4 };
	const edited = { ...summary, summary: "rewritten by another context hook" };
	const user = { role: "user" as const, content: "continue", timestamp: 5 };
	const headEntry = { sourceEntry: { type: "compaction", id: "head" }, messages: [lead] };
	const replyEntry = { sourceEntry: { type: "message", id: "a1" }, messages: [reply] };
	const summaryEntry = { sourceEntry: { type: "compaction", id: "c1" }, messages: [summary] };
	const laterEntry = { sourceEntry: { type: "compaction", id: "c2" }, messages: [later] };
	const userEntry = { sourceEntry: { type: "message", id: "u1" }, messages: [user] };
	const patch = { sourceEntry: { type: "custom", id: "live" }, messages: [] };
	for (const [name, messages, entries, live, at] of [
		[
			"last of two summaries",
			[lead, reply, summary, later, user],
			[headEntry, replyEntry, summaryEntry, laterEntry, userEntry],
			false,
			4,
		],
		[
			"summary not in projection",
			[lead, reply, summary, user],
			[headEntry, replyEntry, patch, userEntry],
			true,
			3,
		],
		[
			"summary edited before guidance runs",
			[lead, reply, edited, user],
			[headEntry, replyEntry, summaryEntry, userEntry],
			false,
			3,
		],
		[
			"no summary message and a patch inside the held prefix",
			[lead, user],
			[headEntry, patch, userEntry],
			true,
			2,
		],
	] as const) {
		await t.test(name, () => {
			const placement = resolveGuidancePlacement(
				messages,
				{
					sessionManager: {
						...session().ctx.sessionManager,
						buildSessionProjection: () => ({ entries, messages }),
					},
				},
				{
					anchorId: undefined,
					firstPostAnchorId: "u1",
					leading: "guidance A",
					current: live ? "guidance C" : "guidance B",
					updates: [
						{ entryId: "carried", text: "guidance B" },
						...(live ? [{ entryId: "live", text: "guidance C" }] : []),
					],
				},
			);
			assert.equal(placement.leading, "guidance A");
			assert.deepEqual(placement.insertions, [
				{ at, text: "guidance B" },
				...(live ? [{ at, text: "guidance C" }] : []),
			]);
		});
	}
});
