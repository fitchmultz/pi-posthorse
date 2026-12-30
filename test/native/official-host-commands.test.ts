import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import {
	createCodemodeExtension,
	type ExtensionAPI,
	type BeforeAgentStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
	type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
	registerDump,
	reopenedMessages,
	textOf,
	toolResults,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import {
	AUTO_HANDOFF_PREFIX,
	BOUNDARY_TYPE,
	EMPTY_HANDOFF,
	RETAINED_MARKER_PREFIX,
	posthorseDetails,
} from "../../src/core-contracts.ts";
import {
	afterNextRun,
	boundaries,
	evidenceListener,
	fixture,
	seedResettableTail,
	toolResult,
} from "./official-host-helpers.ts";

await test("/new-context resets without starting a run and points to notes from earlier windows", async (t) => {
	const evidence = evidenceListener();
	const h = await fixture(t, { keepRecentTokens: 1, extension: evidence.extension });
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "task.md", content: "PRIVATE_NOTE_BODY" }),
		),
		fauxAssistantMessage("Saved the task note."),
	]);
	await h.session.prompt("Save the task note.");
	h.sessionManager.appendCompaction(
		"Earlier explicit handoff.",
		null,
		100,
		posthorseDetails("explicit"),
	);
	seedResettableTail(h.sessionManager);
	const callsBefore = h.faux.state.callCount;
	await h.session.prompt("/new-context");
	assert.equal(evidence.requests.length, 0);

	const reset = requireValue(boundaries(h).at(-1));
	assert.equal(boundaries(h).length, 2);
	assert.deepEqual(reset.details, posthorseDetails("explicit"));
	assert.ok(reset.summary.startsWith(`${EMPTY_HANDOFF}\n\n`));
	assert.match(reset.summary, /task\.md/);
	assert.doesNotMatch(reset.summary, /PRIVATE_NOTE_BODY|Earlier explicit handoff/);
	assert.equal(reset.usage, undefined);
	if (reset.firstKeptEntryId !== reset.id) {
		assert.equal(
			record(h.sessionManager.getEntry(reset.firstKeptEntryId))["customType"],
			BOUNDARY_TYPE,
		);
	}
	assert.deepEqual(
		h.sessionManager.buildSessionProjection().messages.map((message) => message.role),
		["system", "compactionSummary"],
	);
	assert.equal(h.faux.state.callCount, callsBefore);
	assert.equal(h.session.isIdle, true);
});

for (const initial of ["missing", "existing"]) {
	await test(`/new-context keeps the latest note after a keyed clear of an initially ${initial} note is replayed`, async (t) => {
		const h = await fixture(t, { keepRecentTokens: 1 });
		const clear = { op: "write", path: "task.md", content: "", idempotencyKey: "clear" };
		const dir = join(h.cwd, ".pi", "notes");
		const path = join(dir, clear.path);
		if (initial === "existing") {
			mkdirSync(dir, { recursive: true });
			writeFileSync(path, "prior");
		}
		h.faux.setResponses([
			toolTurn(fauxToolCall("notes", clear)),
			toolTurn(fauxToolCall("notes", { op: "write", path: clear.path, content: "latest" })),
			toolTurn(fauxToolCall("notes", clear)),
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("Update the task note.");
		const receipt =
			initial === "missing" ? "No note at task.md; nothing to clear." : `Wrote ${path}`;
		assert.deepEqual(toolResults(h.sessionManager, "notes").map(textOf), [
			receipt,
			`Wrote ${path}`,
			receipt,
		]);
		assert.equal(readFileSync(path, "utf8"), "latest");
		await h.session.prompt("/new-context");
		assert.match(
			requireValue(boundaries(h).at(-1)).summary,
			/Active note \(written\): task\.md/,
		);
	});
}

await test("/new-context uses recorded effects for keyed notes nested in codemode", async (t) => {
	const h = await fixture(t, { keepRecentTokens: 1, extension: createCodemodeExtension() });
	h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
	const clear =
		'await tools.notes({op:"write",path:"task.md",content:"",idempotencyKey:"clear"});';
	const write =
		'await tools.notes({op:"write",path:"task.md",content:"latest",idempotencyKey:"write"});';
	h.faux.setResponses([
		toolTurn(fauxToolCall("codemode", { code: `${clear}\n${write}` })),
		toolTurn(fauxToolCall("codemode", { code: clear })),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Update the task note.");
	assert.equal(toolResult(h, "codemode").isError, false);
	assert.equal(readFileSync(join(h.cwd, ".pi", "notes", "task.md"), "utf8"), "latest");
	await h.session.prompt("/new-context");
	assert.match(requireValue(boundaries(h).at(-1)).summary, /Active note \(written\): task\.md/);
});

await test("/new-context sends optional text once, as a user message after resetting", async (t) => {
	const nextRun = afterNextRun();
	const h = await fixture(t, {
		keepRecentTokens: 1,
		seed: seedResettableTail,
		extension: nextRun.extension,
	});
	const requestText: string[] = [];
	h.faux.setResponses([
		(ctx) => {
			requestText.push(...ctx.messages.map(textOf));
			return fauxAssistantMessage("Continued.");
		},
	]);
	await h.session.prompt("/new-context   continue finishing task  ");
	await nextRun.settled;

	const reset = requireValue(boundaries(h)[0]);
	assert.equal(reset.summary, EMPTY_HANDOFF);
	assert.equal(reset.usage, undefined);
	assert.equal(requestText.at(-1), "continue finishing task");
	assert.ok(requestText.some((text) => text.includes(EMPTY_HANDOFF)));
	assert.ok(!requestText.some((text) => /Earlier user input|Most recent user input/.test(text)));
	const branch = h.sessionManager.getBranch();
	const tail = branch.slice(branch.indexOf(reset) + 1);
	const users = tail.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "user" ? [textOf(entry.message)] : [],
	);
	assert.deepEqual(users, ["continue finishing task"]);
	assert.equal(h.faux.state.callCount, 1, "only the continuation called the model");
});

await test("/new-context queues its follow-up when a compaction_end listener starts another run", async (t) => {
	let settledCount = 0;
	const { promise: done, resolve: markDone } = Promise.withResolvers<undefined>();
	const h = await fixture(t, {
		keepRecentTokens: 1,
		seed: seedResettableTail,
		extension: (pi) => {
			pi.on("agent_settled", () => {
				settledCount++;
				if (settledCount >= 1) {
					markDone(undefined);
				}
			});
		},
	});
	let queuedPrompt: Promise<void> | undefined;
	h.session.subscribe((event) => {
		if (event.type === "compaction_end" && event.result && queuedPrompt === undefined) {
			queuedPrompt = h.session.prompt("Queued prompt from compaction_end");
		}
	});
	h.faux.setResponses([
		fauxAssistantMessage("Handled queued prompt."),
		fauxAssistantMessage("Handled follow-up."),
	]);
	await h.session.prompt("/new-context my follow-up message");
	await done;
	await queuedPrompt;
	const users = h.sessionManager
		.buildSessionProjection()
		.messages.filter((message) => message.role === "user")
		.map(textOf);
	assert.deepEqual(users, ["Queued prompt from compaction_end", "my follow-up message"]);
	assert.equal(h.faux.state.callCount, 2);
});

for (const inline of [false, true]) {
	await test(
		inline
			? "/rollover [message] calls the model only for the follow-up"
			: "bare /rollover stays idle and a repeated command reuses the same boundary",
		async (t) => {
			const nextRun = afterNextRun();
			const h = await fixture(t, {
				keepRecentTokens: 1,
				seed: seedResettableTail,
				extension: nextRun.extension,
				enabled: inline,
			});
			const request: string[] = [];
			h.faux.setResponses([
				(ctx) => {
					request.push(
						...ctx.messages.filter((message) => message.role !== "system").map(textOf),
					);
					return fauxAssistantMessage("Continued.");
				},
			]);
			if (!inline) {
				await h.session.prompt("/rollover");
				assert.equal(h.faux.state.callCount, 0);
				assert.equal(h.session.isIdle, true);
				assert.equal(boundaries(h).length, 1);
			}
			await h.session.prompt("/rollover   continue debugging  ");
			await nextRun.settled;
			assert.equal(h.faux.state.callCount, 1);
			assert.equal(boundaries(h).length, 1);
			const boundary = requireValue(boundaries(h)[0]);
			assert.deepEqual(boundary.details, posthorseDetails("rollover"));
			assert.ok(boundary.summary.startsWith(AUTO_HANDOFF_PREFIX));
			assert.ok(boundary.summary.includes(RETAINED_MARKER_PREFIX));
			assert.equal(boundary.usage, undefined);
			assert.equal(Reflect.get(boundary, "providerSummary"), undefined);
			assert.equal(request.at(-3), "Most recent user input.");
			assert.ok(requireValue(request.at(-2)).includes(boundary.summary));
			assert.equal(request.at(-1), "continue debugging");
		},
	);
}

await test("outstanding child reports survive /rollover and both automatic paths without replay", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 0,
		seed(manager) {
			seedResettableTail(manager);
			const owner = manager.getSessionId();
			const report = manager.appendCustomMessageEntry(
				"agent-completion",
				`CHILD_BODY ${"a".repeat(32_768)}`,
				true,
				{
					reportVersion: 1,
					owner,
					id: "child-123",
					name: "Check release",
					completed: true,
					result: { status: "completed" },
				},
			);
			manager.appendCustomEntry("agent-results-handled", { owner, ids: ["child-123"] });
			manager.branch(report);
			manager.appendMessage({
				role: "user",
				content: "Use the original branch.",
				timestamp: 3,
			});
		},
		extension(pi) {
			registerDump(pi, { size: [600_000, 350_000] });
		},
	});
	await h.session.prompt("/rollover");
	assert.equal(h.faux.state.callCount, 0);
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Inspect two outputs.");
	assert.equal(h.faux.state.callCount, 3);
	assert.deepEqual(
		boundaries(h).map((entry) => record(entry.details)["reason"]),
		["rollover", "threshold", "threshold"],
	);
	for (const { summary } of boundaries(h)) {
		assert.match(summary, /child-123.*completed.*Check release/u);
		assert.doesNotMatch(summary, /CHILD_BODY/u);
	}
	assert.deepEqual(
		reopenedMessages(h.sessionManager),
		JSON.parse(JSON.stringify(h.sessionManager.buildSessionContext().messages)),
	);
	h.sessionManager.appendCustomEntry("agent-results-handled", {
		owner: h.sessionManager.getSessionId(),
		ids: ["child-123"],
	});
	seedResettableTail(h.sessionManager);
	await h.session.prompt("/rollover");
	assert.equal(h.faux.state.callCount, 3);
	assert.doesNotMatch(requireValue(boundaries(h)[3]).summary, /child-123|CHILD_BODY/u);
});

await test("/rollover with keepRecentTokens zero commits only the local recovery record", async (t) => {
	const evidence = evidenceListener();
	const h = await fixture(t, {
		keepRecentTokens: 0,
		seed: seedResettableTail,
		extension: evidence.extension,
	});
	await h.session.prompt("/rollover");
	assert.equal(evidence.requests.length, 0);
	assert.equal(h.faux.state.callCount, 0);
	const boundary = requireValue(boundaries(h)[0]);
	assert.ok(boundary.summary.startsWith(AUTO_HANDOFF_PREFIX));
	assert.ok(!boundary.summary.includes(RETAINED_MARKER_PREFIX));
	assert.equal(
		record(h.sessionManager.getEntry(boundary.firstKeptEntryId))["customType"],
		BOUNDARY_TYPE,
	);
	assert.deepEqual(
		h.sessionManager
			.buildSessionProjection()
			.messages.filter((message) => message.role !== "system")
			.map((message) => message.role),
		["compactionSummary"],
	);
});

await test("/new-context in a fresh official-host window skips compaction and can still send text", async (t) => {
	const nextRun = afterNextRun();
	const notices: unknown[] = [];
	t.mock.method(console, "info", (message: unknown) => notices.push(message));
	const h = await fixture(t, {
		keepRecentTokens: 1,
		seed: seedResettableTail,
		extension: nextRun.extension,
	});
	await h.session.prompt("/new-context");
	const checkpoint = requireValue(boundaries(h)[0]);
	await h.session.prompt("/new-context");
	assert.equal(h.sessionManager.getLeafId(), checkpoint.id);
	assert.equal(h.faux.state.callCount, 0);

	h.faux.setResponses([fauxAssistantMessage("Continued.")]);
	await h.session.prompt("/new-context follow up");
	await nextRun.settled;
	assert.deepEqual(boundaries(h), [checkpoint]);
	assert.deepEqual(notices, [
		"Context is already fresh.",
		"Context is already fresh; sending your message.",
	]);
	assert.equal(h.faux.state.callCount, 1);
	assert.deepEqual(
		h.sessionManager
			.buildSessionProjection()
			.messages.filter((message) => message.role === "user")
			.map(textOf),
		["follow up"],
	);
});

await test("/new-context on a short official-host window leaves it unchanged and /compact still summarizes", async (t) => {
	const evidence = evidenceListener();
	const notices: unknown[] = [];
	t.mock.method(console, "error", (message: unknown) => notices.push(message));
	const h = await fixture(t, {
		keepRecentTokens: 20_000,
		seed: seedResettableTail,
		extension: evidence.extension,
	});
	const before = h.sessionManager.buildSessionProjection().messages;
	await h.session.prompt("/new-context");
	await h.session.prompt("/new-context do not send");
	assert.deepEqual(notices, [
		"Pi found no earlier safe cut to compact. Your context is unchanged.",
		"Pi found no earlier safe cut to compact. Your context is unchanged; no message was sent.",
	]);
	assert.deepEqual(h.sessionManager.buildSessionProjection().messages, before);
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 0);

	h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	h.faux.setResponses([fauxAssistantMessage("Native summary.")]);
	const native = await h.session.compact();
	assert.equal(native.summary, "Native summary.");
	assert.equal(evidence.requests.length, 0);
	assert.equal(h.faux.state.callCount, 1);
	assert.equal(boundaries(h).length, 0);
});

await test("official explicit reset preserves system/tools and raw transcript; notes/history work after reset and resume", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			pi.on("turn_end", (event) =>
				event.toolResults.some((result) => result.toolName === "new_context")
					? {
							entries: [
								...event.entries,
								{
									type: "custom",
									customType: "prior-reset-state",
									data: { preserved: true },
								},
							],
						}
					: undefined,
			);
		},
	});
	let initial: string | undefined;
	let fresh: TranscriptMessages | undefined;
	h.faux.setResponses([
		(ctx) => {
			initial = getCurrentSystemPrompt(ctx.messages);
			return toolTurn(
				// Some models fill every optional argument instead of omitting it.
				fauxToolCall("notes", {
					op: "write",
					path: "task.md",
					content: "DURABLE_NEXT_STEP",
					scope: "",
					query: "",
				}),
				fauxToolCall("new_context", { handoff: "CONTINUE_HERE" }),
			);
		},
		(ctx) => {
			fresh = structuredClone(ctx.messages);
			return toolTurn(
				fauxToolCall("notes", {
					op: "read",
					path: "task.md",
					scope: "",
					query: "",
					content: "",
				}),
				fauxToolCall("history", { op: "search", query: "RAW_ORIGINAL_OWNER" }),
			);
		},
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("RAW_ORIGINAL_OWNER: save state and reset.");
	assert.ok(initial !== undefined);
	assert.ok(fresh !== undefined);
	assert.equal(boundaries(h).length, 1);
	const boundary = requireValue(boundaries(h)[0]);
	assert.equal(boundary.firstKeptEntryId, boundary.id);
	assert.equal(boundary.usage, undefined, "no summarization model usage");
	assert.equal(requireValue(fresh[0]).role, "system");
	assert.match(getCurrentSystemPrompt(fresh), /OFFICIAL_SYSTEM_POLICY/);
	assert.match(getCurrentSystemPrompt(fresh), /Automatic context management/);
	for (const prompt of [initial, getCurrentSystemPrompt(fresh)]) {
		assert.match(prompt, /Configured context capacity: 100,000 tokens/);
		assert.match(prompt, /rollover line is 83,617 tokens used/);
		assert.match(
			prompt,
			/Before reporting a remaining-token count or changing your work plan because of context limits, call get_context_remaining/,
		);
	}
	assert.deepEqual(
		getCurrentTools(fresh)
			.map((tool) => tool.name)
			.sort(),
		h.session.getActiveToolNames().sort(),
	);
	assert.equal(fresh.filter((message) => message.role !== "system").length, 1);
	assert.match(JSON.stringify(fresh), /CONTINUE_HERE/);
	assert.doesNotMatch(JSON.stringify(fresh), /RAW_ORIGINAL_OWNER|DURABLE_NEXT_STEP/);
	assert.match(textOf(toolResult(h, "notes")), /DURABLE_NEXT_STEP/);
	assert.match(textOf(toolResult(h, "history")), /RAW_ORIGINAL_OWNER/);
	assert.match(
		readFileSync(requireValue(h.sessionManager.getSessionFile()), "utf8"),
		/RAW_ORIGINAL_OWNER/,
	);
	const priorReset = requireValue(
		h.sessionManager
			.getBranch()
			.find((entry) => entry.type === "custom" && entry.customType === "prior-reset-state"),
	);
	assert.ok(priorReset.type === "custom");
	assert.deepEqual(
		priorReset.data,
		{ preserved: true },
		"Posthorse preserves drafts from handlers that ran before its explicit reset",
	);
	assert.deepEqual(
		reopenedMessages(h.sessionManager),
		JSON.parse(JSON.stringify(h.sessionManager.buildSessionContext().messages)),
	);
	assert.equal(h.faux.state.callCount, 3);
});

for (const forced of [false, true]) {
	await test(`context guidance follows model/settings changes during continuation and reset (forced=${forced})`, async (t) => {
		const h = await fixture(t, {
			models: [
				{ id: "small", contextWindow: 100_000, maxTokens: 1000 },
				{ id: "large", contextWindow: 272_000, maxTokens: 1000 },
			],
			extension(pi) {
				if (forced) {
					pi.on("before_agent_start", (event) => ({
						systemPrompt: `${event.systemPrompt}\n\nOTHER_POLICY`,
					}));
				}
				pi.registerTool({
					name: "switch_model",
					label: "Switch model",
					description: "Switch the active model and reserve",
					parameters: { type: "object", properties: {} },
					async execute() {
						await h.session.setModel(requireValue(h.faux.getModel("large")));
						h.settingsManager.applyOverrides({
							compaction: { reserveTokens: 64_000 },
						});
						return { content: [{ type: "text", text: "Switched." }], details: {} };
					},
				});
			},
		});
		const prompts: string[] = [];
		const capture = (ctx: TranscriptContext, response: AssistantMessage) => {
			prompts.push(
				[
					getCurrentSystemPrompt(ctx.messages),
					...ctx.messages.filter((message) => message.role !== "system").map(textOf),
				].join("\n"),
			);
			return response;
		};
		h.faux.setResponses([
			(ctx) => capture(ctx, toolTurn(fauxToolCall("switch_model", {}))),
			(ctx) =>
				capture(
					ctx,
					toolTurn(
						fauxToolCall("new_context", {
							handoff: "Continue with the larger model.",
						}),
					),
				),
			(ctx) => capture(ctx, fauxAssistantMessage("Fresh.")),
		]);
		await h.session.prompt("Switch model, then start a fresh context.");
		assert.equal(boundaries(h).length, 1);
		assert.equal(prompts.length, 3);
		assert.match(requireValue(prompts[0]), /Configured context capacity: 100,000 tokens/);
		assert.match(requireValue(prompts[0]), /rollover line is 83,617 tokens used/);
		for (const prompt of prompts.slice(1)) {
			assert.match(prompt, /Configured context capacity: 272,000 tokens/);
			assert.match(prompt, /rollover line is 208,001 tokens used/);
			assert.doesNotMatch(prompt, /100,000|83,617/);
			assert.equal(prompt.split("## Automatic context management (Posthorse)").length - 1, 1);
			assert.match(prompt, /OFFICIAL_SYSTEM_POLICY/);
			if (forced) {
				assert.match(prompt, /OTHER_POLICY/);
			}
		}
	});
}

await test("routed guidance and handoff admission use native context capacity", async (t) => {
	const nativeCapacities: (number | undefined)[] = [];
	const h = await fixture(t, {
		models: [
			{ id: "large", contextWindow: 272_000, maxTokens: 1000 },
			{ id: "small", contextWindow: 8192, maxTokens: 4000 },
		],
		providerAuth: {
			apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "fixture-key" } }) },
		},
		afterExtension(pi) {
			pi.on("context_with_system", (_event, ctx) => {
				nativeCapacities.push(ctx.getContextUsage()?.contextWindow);
			});
		},
	});
	let physical = requireValue(h.faux.getModel("large"));
	h.modelRuntime.registerVirtualModel({
		provider: "posthorse-router",
		id: "auto",
		name: "Fixture automatic router",
		contextWindow: 100_000,
		maxTokens: 1000,
		route: () => ({ model: physical, thinkingLevel: "off" }),
	});
	await h.modelRuntime.setRuntimeApiKey(h.faux.provider.id, "fixture-key");
	await h.modelRuntime.getAvailable();
	await h.session.setModel(requireValue(h.modelRuntime.getModel("posthorse-router", "auto")));
	let continuing: string | undefined, fresh: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("get_context_remaining", {})),
		(ctx) => {
			continuing = getCurrentSystemPrompt(ctx.messages);
			return toolTurn(
				fauxToolCall("new_context", { handoff: "Continue with routed limits." }),
			);
		},
		(ctx) => {
			fresh = getCurrentSystemPrompt(ctx.messages);
			return fauxAssistantMessage("Fresh.");
		},
	]);
	await h.session.prompt("Check the routed budget, then start fresh.");
	assert.ok(continuing !== undefined);
	assert.ok(fresh !== undefined);
	assert.equal(
		requireValue(h.session.model).contextWindow,
		100_000,
		"the selected virtual declaration remains different",
	);
	assert.match(textOf(toolResult(h, "get_context_remaining")), /272,000 used/);
	assert.match(continuing, /Configured context capacity: 272,000 tokens/);
	assert.match(continuing, /rollover line is 255,617 tokens used/);
	assert.doesNotMatch(continuing, /100,000|83,617/);
	// Official Pi forgets the last physical response on reset; use its declared limit
	// until routing/usage makes a physical limit available again, matching the native meter.
	assert.match(
		fresh,
		new RegExp(
			`Configured context capacity: ${requireValue(nativeCapacities.at(-1)).toLocaleString("en-US")} tokens`,
		),
	);

	physical = requireValue(h.faux.getModel("small"));
	h.settingsManager.applyOverrides({ compaction: { enabled: false } });
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "x".repeat(20_000) })),
		fauxAssistantMessage("Oversized handoff rejected."),
	]);
	await h.session.prompt("The next route is smaller; admit only a safe handoff.");
	assert.equal(toolResult(h, "new_context").isError, true);
	assert.match(textOf(toolResult(h, "new_context")), /Handoff is too large for the active model/);
	assert.equal(boundaries(h).length, 1, "the rejected handoff must not commit another reset");
});

await test("explicit handoff admission counts the real prompt and active tool schemas", async (t) => {
	const h = await fixture(t, {
		contextWindow: 32_768,
		enabled: false,
		afterExtension(pi) {
			let promptOptions: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
			let toolTokens: number | undefined;
			pi.on("before_agent_start", (event) => {
				promptOptions = event.systemPromptOptions;
				const active = new Set(pi.getActiveTools());
				const toolsAdded = pi
					.getAllTools()
					.filter((tool) => active.has(tool.name))
					.map(({ name, description, parameters }) => ({
						name,
						description,
						parameters,
					}));
				toolTokens = codingAgent.estimateTokens({
					role: "system",
					content: "",
					toolsAdded,
					timestamp: 0,
				});
				return { systemPrompt: "FORCED_POLICY" };
			});
			pi.on("context_with_system", (event) => {
				const guidance = textOf(
					event.messages.find(
						(message) =>
							message.role === "custom" &&
							message.customType === "posthorse-guidance",
					),
				);
				assert.ok(guidance.length > 0);
				const guidanceTokens = Math.ceil(
					`<posthorse>\n${guidance}\n</posthorse>`.length / 4,
				);
				assert.ok(toolTokens !== undefined);
				assert.ok(promptOptions);
				const promptTokens = 32_768 - 1000 - toolTokens - guidanceTokens - 2250;
				assert.ok(promptTokens > 0);
				promptOptions.forceSystemPrompt = "s".repeat(promptTokens * 4);
				// The mutable request-local hook must expose the actual forced prompt to admission checks.
				assert.ok(event.messages[0]?.role === "system");
				return {
					messages: [
						{ ...event.messages[0], content: promptOptions.forceSystemPrompt },
						...event.messages.slice(1),
					],
				};
			});
		},
	});
	let fresh: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "x".repeat(5000) })),
		() => {
			assert.equal(toolResult(h, "new_context").isError, true);
			assert.match(textOf(toolResult(h, "new_context")), /too large.*limit 4,500/i);
			return toolTurn(fauxToolCall("new_context", { handoff: "y".repeat(4000) }));
		},
		(ctx) => {
			fresh = ctx.messages;
			return fauxAssistantMessage("Fresh.");
		},
	]);
	await h.session.prompt("Admit only a safe handoff.");
	assert.ok(fresh !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(requireValue(boundaries(h)[0]).summary, "y".repeat(4000));
	assert.equal(
		fresh.filter((message) => message.role !== "system").length,
		2,
		"only the handoff and current forced-prompt guidance remain",
	);
	assert.equal(
		fresh.filter((message) =>
			textOf(message).startsWith("## Automatic context management (Posthorse)"),
		).length,
		1,
	);
	assert.doesNotMatch(JSON.stringify(fresh), /x{5000}/);
});

await test("a failed sibling cancels the explicit reset for the whole batch", async (t) => {
	const h = await fixture(t);
	let next: string | undefined;
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("new_context", { handoff: "MUST_NOT_COMMIT" }),
			fauxToolCall("notes", { op: "read", path: "missing.md" }),
		),
		(ctx) => {
			next = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Handle the failed note first.");
		},
	]);
	await h.session.prompt("BATCH_OWNER_INPUT");
	assert.ok(next !== undefined);
	assert.equal(toolResult(h, "notes").isError, true);
	assert.equal(boundaries(h).length, 0);
	assert.match(next, /BATCH_OWNER_INPUT/);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "SUCCESS_AFTER_FAILURE" })),
		fauxAssistantMessage("Fresh."),
	]);
	await h.session.prompt("Retry the checkpoint.");
	assert.equal(boundaries(h).length, 1);
	assert.equal(requireValue(boundaries(h)[0]).summary, "SUCCESS_AFTER_FAILURE");
	assert.doesNotMatch(
		JSON.stringify(reopenedMessages(h.sessionManager)),
		/BATCH_OWNER_INPUT|MUST_NOT_COMMIT/,
	);
});

for (const order of ["before", "after"]) {
	await test(`a colliding foreign new_context cannot authorize Posthorse rollover (${order})`, async (t) => {
		let foreignCalls = 0;
		let next: string | undefined;
		const foreign = (pi: ExtensionAPI) =>
			pi.registerTool({
				name: "new_context",
				namespace: { name: "survey" },
				label: "Survey context",
				description: "An unrelated context query",
				parameters: { type: "object", properties: { handoff: { type: "string" } } },
				async execute() {
					foreignCalls++;
					return {
						content: [{ type: "text", text: "FOREIGN_RESULT" }],
						details: { foreign: true },
					};
				},
			});
		const h = await fixture(t, {
			...(order === "before" ? { extension: foreign } : { afterExtension: foreign }),
			expectedErrors: [
				{
					path: order === "before" ? "<inline:2>" : "<inline:3>",
					error: `Tool "new_context" conflicts with ${order === "before" ? "<inline:1>" : "<inline:2>"}`,
				},
			],
		});
		h.faux.setResponses([
			toolTurn({
				...fauxToolCall("new_context", { handoff: "COLLIDING_ARGUMENT" }),
				namespace: "survey",
			}),
			(ctx) => {
				next = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("OWNER_KEEP_CONTEXT");
		assert.ok(next !== undefined);
		assert.equal(foreignCalls, order === "before" ? 1 : 0);
		assert.equal(boundaries(h).length, order === "before" ? 0 : 1);
		if (order === "before") {
			assert.equal(record(toolResult(h, "new_context").details)["foreign"], true);
			assert.match(next, /OWNER_KEEP_CONTEXT|FOREIGN_RESULT/);
		} else {
			assert.equal(record(toolResult(h, "new_context").details)["kind"], "new-context");
			assert.equal(requireValue(boundaries(h)[0]).summary, "COLLIDING_ARGUMENT");
			assert.doesNotMatch(next, /OWNER_KEEP_CONTEXT|FOREIGN_RESULT/);
		}
	});
}

await test("manual compact remains native and calls the summarization provider", async (t) => {
	const h = await fixture(t, { enabled: false });
	h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	h.faux.setResponses([
		fauxAssistantMessage("An ordinary response."),
		fauxAssistantMessage("Another response."),
		fauxAssistantMessage("NATIVE_MODEL_SUMMARY"),
		fauxAssistantMessage("NATIVE_PREFIX_SUMMARY"),
	]);
	await h.session.prompt("Ordinary conversation.");
	await h.session.prompt("More conversation.");
	await h.session.compact();
	assert.equal(boundaries(h).length, 0);
	assert.equal(
		h.faux.state.callCount,
		4,
		"native split-span compaction summarizes history and the retained turn prefix",
	);
	assert.match(
		requireValue(h.sessionManager.getBranch().findLast((entry) => entry.type === "compaction"))
			.summary,
		/NATIVE_MODEL_SUMMARY/,
	);
});

await test("late queued input defers an explicit handoff that no longer fits", async (t) => {
	const h = await fixture(t, {
		contextWindow: 32_000,
		reserveTokens: 1_000,
		extension(pi) {
			pi.registerTool({
				name: "late_input",
				label: "Late input",
				description: "Queue late input",
				parameters: { type: "object", properties: {} },
				async execute() {
					await new Promise((resolve) => {
						setImmediate(resolve);
					});
					await session.steer("q".repeat(85_000));
					return { content: [{ type: "text", text: "Queued." }], details: {} };
				},
			});
		},
	});
	const session = h.session;
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("new_context", { handoff: "h".repeat(20_000) }),
			fauxToolCall("late_input", {}),
		),
		fauxAssistantMessage("Process queued input first."),
	]);
	await session.prompt("Save a handoff.");
	assert.equal(
		toolResult(h, "new_context").isError,
		false,
		"execute accepted the original capacity",
	);
	assert.equal(boundaries(h).length, 0, "the boundary must recheck pending input");
	assert.ok(
		h.sessionManager
			.getBranch()
			.some(
				(entry) => "customType" in entry && entry.customType === "posthorse-reset-deferred",
			),
	);
});

await test("multiple successful explicit requests select the first handoff", async (t) => {
	const h = await fixture(t);
	let fresh: string | undefined;
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("new_context", { handoff: "FIRST_HANDOFF" }),
			fauxToolCall("new_context", { handoff: "LAST_HANDOFF" }),
		),
		(ctx) => {
			fresh = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Use the first successful request.");
	assert.ok(fresh !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(requireValue(boundaries(h)[0]).summary, "FIRST_HANDOFF");
	assert.match(fresh, /FIRST_HANDOFF/);
	assert.doesNotMatch(fresh, /LAST_HANDOFF/);
});

for (const failure of ["none", "before", "after", "validation"]) {
	await test(`composed explicit resets settle the native foreground call (${failure})`, async (t) => {
		const h = await fixture(t, { extension: createCodemodeExtension(), enabled: false });
		h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
		const missing = 'try { await tools.notes({op:"read",path:"missing.md"}); } catch {}';
		const request = 'text(await tools.new_context({handoff:"COMPOSED_HANDOFF"}));';
		const code = [
			...(failure === "before" ? [missing] : []),
			request,
			...(failure === "after" ? [missing] : []),
			...(failure === "validation" ? ["try { await tools.notes({}); } catch {}"] : []),
		].join("\n");
		let resumed: string | undefined;
		h.faux.setResponses([
			toolTurn(fauxToolCall("codemode", { code })),
			(ctx) => {
				resumed = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("Finished.");
			},
		]);
		await h.session.prompt("COMPOSED_ORIGINAL_INPUT");
		assert.equal(toolResult(h, "codemode").isError, false);
		assert.match(textOf(toolResult(h, "codemode")), /Requested a fresh Pi context/);
		assert.ok(resumed !== undefined);
		assert.equal(boundaries(h).length, failure === "none" ? 1 : 0);
		assert.equal(resumed.includes("COMPOSED_ORIGINAL_INPUT"), failure !== "none");
		if (failure === "none") {
			assert.equal(requireValue(boundaries(h)[0]).summary, "COMPOSED_HANDOFF");
		}
	});
}

for (const nestedFirst of [true, false]) {
	await test(`mixed direct and composed resets keep foreground source order (nestedFirst=${nestedFirst})`, async (t) => {
		const h = await fixture(t, { extension: createCodemodeExtension() });
		h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
		const nested = fauxToolCall("codemode", {
			code: 'await tools.new_context({handoff:"NESTED_FIRST"}); await tools.new_context({handoff:"NESTED_SECOND"});',
		});
		const direct = fauxToolCall("new_context", { handoff: "DIRECT" });
		h.faux.setResponses([
			toolTurn(...(nestedFirst ? [nested, direct] : [direct, nested])),
			fauxAssistantMessage("Finished."),
		]);
		await h.session.prompt("Use the first foreground request.");
		assert.equal(boundaries(h).length, 1);
		assert.equal(
			requireValue(boundaries(h)[0]).summary,
			nestedFirst ? "NESTED_FIRST" : "DIRECT",
		);
	});
}

await test("explicit reset is cancelled during sibling work but cannot prevent a later-handler abort commit", async (t) => {
	const { promise: gate, resolve: release }: PromiseWithResolvers<void> = Promise.withResolvers();
	const { promise: start, resolve: started }: PromiseWithResolvers<void> =
		Promise.withResolvers();
	let writes = 0;
	const h = await fixture(t, {
		extension(pi) {
			pi.registerTool({
				name: "write_receipt",
				label: "Write receipt",
				description: "Local receipt",
				parameters: { type: "object", properties: {} },
				async execute() {
					writes++;
					started();
					await gate;
					return {
						content: [{ type: "text", text: "SIDE_EFFECT_RECEIPT" }],
						details: {},
					};
				},
			});
		},
	});
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("new_context", { handoff: "CANCELLED" }),
			fauxToolCall("write_receipt", {}),
		),
	]);
	const prompt = h.session.prompt("Write once.");
	await start;
	const abort = h.session.abort();
	release();
	await Promise.all([prompt, abort]);
	assert.equal(writes, 1);
	assert.equal(boundaries(h).length, 0);

	const late = await fixture(t, {
		afterExtension(pi) {
			pi.on("turn_end", (event, ctx) => {
				if (event.toolResults.some((entry) => entry.toolName === "new_context")) {
					ctx.abort();
				}
			});
		},
	});
	late.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "OFFICIAL_LATE_ABORT_LIMIT" })),
	]);
	await late.session.prompt("Reset then abort.");
	assert.equal(
		boundaries(late).length,
		1,
		"official Pi commits drafts after a later turn_end abort",
	);
	assert.equal(late.faux.state.callCount, 1);
});
