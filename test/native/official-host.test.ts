import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import {
	createCodemodeExtension,
	type ExtensionFactory,
	type SessionManager,
	type ExtensionAPI,
	type BeforeAgentStartEvent,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type FauxResponseFactory,
	type Model,
	type ImageContent,
	type TranscriptContext,
	type AssistantMessage,
	type Tool,
} from "@earendil-works/pi-ai";
import {
	FIXTURE_PNG,
	forkFixture,
	hostFixture,
	lastToolResult,
	messageEntry,
	posthorseBoundaries,
	registerDump,
	reopenedMessages,
	textOf,
	toolResults,
	toolTurn,
	type HostFixture,
	type HostFixtureOptions,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { isCallable, record, requireValue } from "../harness.ts";
import { RECOVERY_EVIDENCE_EVENT } from "../../src/host.ts";
import {
	AUTO_HANDOFF_PREFIX,
	BOUNDARY_TYPE,
	EMPTY_HANDOFF,
	RETAINED_MARKER_PREFIX,
	isRecord,
	posthorseDetails,
} from "../../src/contracts.ts";

const overflow = () =>
	fauxAssistantMessage("", {
		stopReason: "error",
		errorMessage: "prompt is too long: 300000 tokens > 100000 maximum",
	});
const boundaries = (h: HostFixture) => posthorseBoundaries(h.sessionManager);
const toolResult = (h: HostFixture, name: string) => lastToolResult(h.sessionManager, name);
const fixture = (t: TestContext, options: HostFixtureOptions = {}) =>
	hostFixture(t, { systemPrompt: "OFFICIAL_SYSTEM_POLICY", ...options });

function evidenceListener() {
	const requests: Record<string, unknown>[] = [];
	const extension: ExtensionFactory = (pi) => {
		pi.events.on(RECOVERY_EVIDENCE_EVENT, (data) => {
			const request = record(data);
			requests.push(request);
			const { addSection } = request;
			assert.ok(isCallable(addSection));
			addSection("Local observation");
			queueMicrotask(() => addSection("Too late"));
		});
		pi.events.on(RECOVERY_EVIDENCE_EVENT, (data) => {
			const { addSection } = record(data);
			assert.ok(isCallable(addSection));
			addSection("Second observation");
		});
	};
	return { requests, extension };
}

function seedResettableTail(manager: SessionManager): void {
	manager.appendMessage({ role: "user", content: "Earlier user input.", timestamp: 1 });
	manager.appendMessage(fauxAssistantMessage("Earlier reply."));
	manager.appendMessage({ role: "user", content: "Most recent user input.", timestamp: 2 });
}

function afterNextRun(): { readonly extension: ExtensionFactory; readonly settled: Promise<void> } {
	const { promise, resolve } = Promise.withResolvers<undefined>();
	return {
		extension: (pi) => {
			pi.on("agent_settled", () => {
				resolve(undefined);
			});
		},
		settled: promise,
	};
}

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
			record(h.sessionManager.getEntry(reset.firstKeptEntryId)).customType,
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
		boundaries(h).map((entry) => record(entry.details).reason),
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
		record(h.sessionManager.getEntry(boundary.firstKeptEntryId)).customType,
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
			assert.equal(record(toolResult(h, "new_context").details).foreign, true);
			assert.match(next, /OWNER_KEEP_CONTEXT|FOREIGN_RESULT/);
		} else {
			assert.equal(record(toolResult(h, "new_context").details).kind, "new-context");
			assert.equal(requireValue(boundaries(h)[0]).summary, "COLLIDING_ARGUMENT");
			assert.doesNotMatch(next, /OWNER_KEEP_CONTEXT|FOREIGN_RESULT/);
		}
	});
}

await test("history explains search and read paging through Pi's tool validation", async (t) => {
	const h = await fixture(t, { fileExtension: true });
	const body = `PAGING_NEWER ${"x".repeat(45_000)} PAGING_END`;
	h.sessionManager.appendMessage({ role: "user", content: "PAGING_HIT first", timestamp: 1 });
	h.sessionManager.appendMessage({ role: "user", content: "PAGING_HIT second", timestamp: 2 });
	const id = h.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: body }, FIXTURE_PNG],
		timestamp: 3,
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Test the history paging contract." })),
		toolTurn(fauxToolCall("history", { op: "search", query: "PAGING_HIT", limit: 51 })),
		toolTurn(fauxToolCall("history", { op: "search", query: "PAGING_HIT", limit: 1 })),
		() => {
			const result = toolResult(h, "history");
			assert.equal(result.isError, false);
			assert.match(textOf(result), /PAGING_HIT second/);
			assert.doesNotMatch(textOf(result), /PAGING_HIT first/);
			const cursor = requireValue(
				textOf(result).match(/continue with cursor "([^"]+)"/)?.[1],
			);
			return toolTurn(
				fauxToolCall("history", { op: "search", query: "PAGING_HIT", limit: 1, cursor }),
			);
		},
		toolTurn(
			fauxToolCall("history", { op: "read", id }),
			fauxToolCall("history", { op: "read", id, limit: 1 }),
			fauxToolCall("history", { op: "read", id, limit: 12_000 }),
		),
		() => {
			const reads = toolResults(h.sessionManager, "history");
			const large = requireValue(reads.at(-1));
			const result = large.isError ? requireValue(reads.at(-3)) : large;
			assert.match(textOf(result), /PAGING_NEWER/);
			assert.doesNotMatch(textOf(result), /PAGING_END/);
			const next = requireValue(
				textOf(result).match(/and offset (\d+) and imageOffset (\d+)\./),
			);
			return toolTurn(
				fauxToolCall("history", {
					op: "read",
					id,
					offset: Number(next[1]),
					imageOffset: Number(next[2]),
				}),
			);
		},
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Verify history paging.");
	const [badSearch, , nextSearch, plainRead, smallRead, largeRead, finalRead] = toolResults(
		h.sessionManager,
		"history",
	);
	assert.equal(requireValue(plainRead).isError, false);
	const plainDetails = record(plainRead?.details);
	const { footerLength } = plainDetails;
	assert.ok(typeof footerLength === "number");
	const limitHint =
		"\n[Omit limit for history read. It sets the search result count, not the read page size.]";
	for (const read of [requireValue(smallRead), requireValue(largeRead)]) {
		assert.equal(read.isError, false, textOf(read));
		assert.equal(textOf(read), textOf(plainRead) + limitHint);
		assert.deepEqual(
			read.content.filter((part) => part.type === "image"),
			[FIXTURE_PNG],
		);
		assert.deepEqual(read.details, {
			...plainDetails,
			footerLength: footerLength + limitHint.length,
		});
	}
	assert.equal(requireValue(badSearch).isError, true);
	assert.match(textOf(badSearch), /history search limit must be between 1 and 50/i);
	assert.match(textOf(nextSearch), /PAGING_HIT first/);
	assert.equal(requireValue(finalRead).isError, false);
	assert.match(textOf(finalRead), /PAGING_END/);
	assert.doesNotMatch(textOf(finalRead), /More remains/);
	assert.deepEqual(
		requireValue(finalRead).content.map((part) => part.type),
		["text"],
	);
});

await test("preflight retains unseen media with its tool call even when no history is requested", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 0,
		extension: (pi) => registerDump(pi, { image: FIXTURE_PNG, size: 80_000 }),
	});
	let next: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			next = ctx.messages;
			return fauxAssistantMessage("Reviewed.");
		},
	]);
	await h.session.prompt(`DISCARD_ME ${"o".repeat(275_000)}`);
	assert.ok(next);
	assert.equal(boundaries(h).length, 1);
	const receipt = next.find((message) => message.role === "toolResult");
	assert.ok(receipt?.role === "toolResult");
	assert.deepEqual(
		receipt.content.filter((part) => part.type === "image"),
		[FIXTURE_PNG],
	);
	assert.deepEqual(unpairedToolResults(next), []);
	assert.match(textOf(receipt), /DUMP_HEAD.*DUMP_TAIL/);
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /DUMP_HEAD/);
});

await test("history recovers the image and paged text from an oversized receipt after rollover", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 0,
		extension: (pi) => registerDump(pi, { image: FIXTURE_PNG, size: 200_000 }),
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			assert.ok(ctx.messages.some((message) => message.role === "toolResult"));
			return fauxAssistantMessage("p".repeat(400_000), { stopReason: "length" });
		},
	]);
	await h.session.prompt("Inspect the large receipt.");
	const entry = requireValue(
		h.sessionManager
			.getBranch()
			.find(
				(candidate) =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolName === "dump",
			),
	);
	h.faux.setResponses([
		(ctx) => {
			const { summary } = requireValue(boundaries(h)[0]);
			assert.ok(summary.includes(`history read id ${entry.id}`));
			assert.ok(!JSON.stringify(ctx.messages).includes(FIXTURE_PNG.data));
			return toolTurn(fauxToolCall("history", { op: "read", id: entry.id }));
		},
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Recover the full receipt.");
	const read = toolResult(h, "history");
	assert.deepEqual(
		read.content.filter((part) => part.type === "image"),
		[FIXTURE_PNG],
	);
	assert.match(textOf(read), /\[toolResult\] DUMP_HEAD/);
	assert.match(textOf(read), /More remains; call history read/);
});

await test("oversized text output rolls over without credentials and repeated resets do not nest recovery", async (t) => {
	const h = await fixture(t, { extension: registerDump });
	const requests: TranscriptMessages[] = [];
	for (let cycle = 0; cycle < 2; cycle++) {
		h.faux.setResponses([
			toolTurn(fauxToolCall("dump", {})),
			(ctx) => {
				requests.push(structuredClone(ctx.messages));
				const entry = requireValue(
					h.sessionManager
						.getBranch()
						.findLast(
							(candidate) =>
								candidate.type === "message" &&
								candidate.message.role === "toolResult" &&
								candidate.message.toolName === "dump",
						),
				);
				assert.ok(requireValue(boundaries(h).at(-1)).summary.includes(entry.id));
				return toolTurn(fauxToolCall("history", { op: "read", id: entry.id }));
			},
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt(`OWNER_APPROVAL: inspect only. Cycle ${cycle}.`);
		assert.match(textOf(toolResult(h, "history")), /\[toolResult\] DUMP_HEAD/);
		assert.match(textOf(toolResult(h, "history")), /More remains; call history read/);
	}
	assert.equal(boundaries(h).length, 2);
	assert.equal(
		h.faux.state.callCount,
		6,
		"two dump/recovery/response batches, no summarization request",
	);
	for (const request of requests) {
		assert.equal(requireValue(request[0]).role, "system");
		assert.equal(request.filter((message) => message.role !== "system").length, 1);
		assert.match(JSON.stringify(request), /DUMP_HEAD/);
		assert.match(JSON.stringify(request), /DUMP_TAIL/);
		assert.ok(JSON.stringify(request).length < 30_000);
	}
	assert.match(requireValue(boundaries(h)[0]).summary, /OWNER_APPROVAL/);
	assert.match(requireValue(boundaries(h)[1]).summary, /Earlier automatic records skipped/);
	assert.equal(
		requireValue(boundaries(h)[1]).summary.split("Automatic context rollover recovery record.")
			.length,
		2,
	);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "dump",
			).length,
		2,
	);
	for (const boundary of boundaries(h)) {
		assert.equal(boundary.fromHook, true);
		assert.equal(boundary.usage, undefined);
		assert.equal(
			record(h.sessionManager.getEntry(boundary.firstKeptEntryId)).customType,
			"posthorse-boundary",
		);
	}
	assert.deepEqual(
		reopenedMessages(h.sessionManager),
		JSON.parse(JSON.stringify(h.sessionManager.buildSessionContext().messages)),
	);
});

await test("reserve investigation preserves stable request inputs across automatic rollover", async (t) => {
	const evidence = evidenceListener();
	const h = await fixture(t, {
		contextWindow: 335_000,
		reserveTokens: 24_000,
		extension: evidence.extension,
	});
	let initialSystem: string | undefined;
	let initialTools: Tool[] | undefined;
	let fresh: TranscriptMessages | undefined;
	h.faux.setResponses([
		(ctx) => {
			initialSystem = getCurrentSystemPrompt(ctx.messages);
			initialTools = structuredClone(getCurrentTools(ctx.messages));
			return fauxAssistantMessage("Ready for the synthetic fixture.");
		},
	]);
	await h.session.prompt("Establish the stable system and tools.");
	h.sessionManager.appendMessage({
		role: "user",
		content: "Actually, leave the chart unchanged.",
		timestamp: 1,
	});
	h.sessionManager.appendMessage({
		role: "user",
		content: `ARCHIVED_OWNER ${"o".repeat(1_200_000)}`,
		timestamp: 1,
	});
	h.sessionManager.appendMessage(fauxAssistantMessage(`RECENT_ASSISTANT ${"a".repeat(16_000)}`));
	h.sessionManager.appendMessage({
		role: "user",
		content: `RETAINED_OWNER ${"u".repeat(20_000)}`,
		timestamp: 2,
	});
	h.sessionManager.appendMessage(toolTurn({ ...fauxToolCall("read", {}), id: "stable-read" }));
	h.sessionManager.appendMessage({
		role: "toolResult",
		toolName: "read",
		toolCallId: "stable-read",
		content: [{ type: "text", text: `RETAINED_RECEIPT ${"r".repeat(40_000)}` }],
		isError: false,
		timestamp: 3,
	});
	h.faux.setResponses([fauxAssistantMessage("Finish the full window.")]);
	await h.session.prompt("Finish this synthetic window.");
	assert.equal(
		h.faux.state.callCount,
		2,
		"rollover must not add a summary or wake a finished run",
	);
	assert.equal(boundaries(h).length, 1);
	assert.equal(record(requireValue(boundaries(h)[0]).details).reason, "threshold");
	h.faux.setResponses([
		(ctx) => {
			fresh = structuredClone(ctx.messages);
			return fauxAssistantMessage("Continue from the retained tail.");
		},
	]);
	await h.session.prompt("Continue after the synthetic automatic boundary.");
	assert.ok(fresh !== undefined);
	assert.equal(h.faux.state.callCount, 3);
	assert.equal(requireValue(boundaries(h)[0]).usage, undefined);
	assert.ok(requireValue(boundaries(h)[0]).summary.length <= 20_000);
	assert.equal(getCurrentSystemPrompt(fresh), initialSystem);
	assert.deepEqual(getCurrentTools(fresh), initialTools);
	assert.equal(evidence.requests.length, 1);
	assert.equal(evidence.requests[0]?.sessionId, h.sessionManager.getSessionId());
	assert.equal(evidence.requests[0].cwd, h.cwd);
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.match(summary, /entry [^\]]+\]\nActually, leave the chart unchanged\./u);
	assert.ok(summary.endsWith("Local observation\n\nSecond observation"));
	assert.doesNotMatch(summary, /Too late/u);
	assert.doesNotMatch(
		JSON.stringify([initialSystem, initialTools]),
		/recovery-evidence|Local observation|Actually, leave the chart/u,
	);
	for (const marker of ["RECENT_ASSISTANT", "RETAINED_OWNER", "RETAINED_RECEIPT"]) {
		assert.ok(
			fresh.some((message) => textOf(message).startsWith(marker)),
			marker,
		);
		assert.ok(!requireValue(boundaries(h)[0]).summary.includes(marker), marker);
	}
	assert.ok(!fresh.some((message) => textOf(message).startsWith("ARCHIVED_OWNER")));
	assert.match(requireValue(boundaries(h)[0]).summary, /ARCHIVED_OWNER/);
});

for (const forced of [false, true]) {
	await test(`tool discovery after retained-tail rollover preserves ${forced ? "conversation" : "full request"} prefix`, async (t) => {
		const h = await fixture(t, {
			keepRecentTokens: 1_000,
			extension(pi) {
				if (forced) {
					pi.on("before_agent_start", () => ({ systemPrompt: "FORCED_CACHE_POLICY" }));
				}
				pi.registerTool({
					name: "load_tool",
					label: "Load tool",
					description: "Discover another tool during the conversation",
					parameters: { type: "object", properties: {} },
					async execute() {
						pi.setActiveTools([...pi.getActiveTools(), "discovered_tool"]);
						return { content: [{ type: "text", text: "Tool loaded." }], details: {} };
					},
				});
				pi.registerTool({
					name: "discovered_tool",
					label: "Discovered tool",
					description: "A tool made available after rollover",
					defaultActive: false,
					parameters: { type: "object", properties: {} },
					async execute() {
						return {
							content: [{ type: "text", text: "DISCOVERED_RECEIPT" }],
							details: {},
						};
					},
				});
			},
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: `DISCARDED_OWNER ${"o".repeat(400_000)}`,
					timestamp: 1,
				});
				manager.appendMessage(fauxAssistantMessage("RETAINED_ASSISTANT"));
				manager.appendMessage({
					role: "user",
					content: `RETAINED_OWNER ${"r".repeat(16_000)}`,
					timestamp: 2,
				});
			},
		});
		let before: TranscriptMessages | undefined;
		let after: TranscriptMessages | undefined;
		h.faux.setResponses([
			(ctx) => {
				before = structuredClone(ctx.messages);
				return toolTurn(fauxToolCall("load_tool", {}));
			},
			(ctx) => {
				after = structuredClone(ctx.messages);
				return toolTurn(fauxToolCall("discovered_tool", {}));
			},
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("Continue and discover the tool.");
		assert.equal(boundaries(h).length, 1);
		assert.ok(before !== undefined && after !== undefined);
		const retained = before.findIndex((message) =>
			textOf(message).startsWith("RETAINED_OWNER"),
		);
		const recovery = before.findIndex((message) =>
			textOf(message).includes("Automatic context rollover recovery record."),
		);
		assert.ok(retained >= 0 && recovery > retained, "the retained tail precedes recovery");
		assert.ok(!getCurrentTools(before).some((tool) => tool.name === "discovered_tool"));
		assert.ok(getCurrentTools(after).some((tool) => tool.name === "discovered_tool"));
		// Pi intentionally folds tools into a forced prompt's head; its conversation still stays stable.
		const prefix = forced ? before.slice(1) : before;
		const continuation = forced ? after.slice(1) : after;
		assert.deepEqual(
			continuation.slice(0, prefix.length),
			prefix,
			"discovery only appends to the sent prefix",
		);
		assert.equal(textOf(toolResult(h, "discovered_tool")), "DISCOVERED_RECEIPT");
		assert.equal(h.faux.state.callCount, 3);
	});
}

function unpairedToolResults(messages: TranscriptMessages): string[] {
	let open = new Set<string>();
	const unpaired: string[] = [];
	for (const message of messages) {
		if (message.role === "system") {
			continue;
		}
		if (message.role === "toolResult") {
			if (!open.delete(message.toolCallId)) {
				unpaired.push(message.toolCallId);
			}
			continue;
		}
		open = new Set(
			message.role === "assistant"
				? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
				: [],
		);
	}
	return unpaired;
}

await test("retained-tail order survives an earlier handler presenting a retained message as a system patch", async (t) => {
	const h = await fixture(t, {
		seed(manager) {
			manager.appendMessage({
				role: "user",
				content: `DISCARDED_OWNER ${"o".repeat(280_000)}`,
				timestamp: 1,
			});
			manager.appendMessage(fauxAssistantMessage(`RETAINED_ASSISTANT ${"a".repeat(24_000)}`));
			manager.appendCustomMessageEntry("retained-patch", "", false, { patch: "PATCH" });
		},
		extension(pi) {
			registerDump(pi, { size: 60_000 });
			// Loaded before Posthorse, like pi-change-working-dir's cwd snapshots.
			pi.on("context_with_system", (event) => ({
				messages: event.messages.map((message) =>
					message.role === "custom" && message.customType === "retained-patch"
						? {
								role: "system" as const,
								content: "",
								sections: { patch: "<patch>PATCH</patch>" },
								timestamp: message.timestamp,
							}
						: message,
				),
			}));
		},
	});
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("RETAINED_OWNER: keep working.");
	assert.equal(boundaries(h).length, 1);
	assert.equal(record(requireValue(boundaries(h)[0]).details).reason, "threshold");
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.deepEqual(unpairedToolResults(request), [], "tool results follow their calls");
		const patch = request.findIndex(
			(message) => message.role === "system" && message.sections?.patch !== undefined,
		);
		const dumped = request.findIndex((message) => textOf(message).includes("DUMP_TAIL"));
		const recovery = request.findIndex((message) =>
			textOf(message).includes("Automatic context rollover recovery record."),
		);
		const nextCall = request.findIndex(
			(message) =>
				message.role === "assistant" &&
				message.content.some(
					(block) => block.type === "toolCall" && block.name === "get_context_remaining",
				),
		);
		assert.ok(patch >= 0 && dumped > patch, "the system patch keeps its retained position");
		assert.equal(recovery, dumped + 1, "recovery follows the retained tail");
		assert.ok(nextCall === -1 || nextCall > recovery, "new work follows recovery");
	}
});

function chartFixture(t: TestContext) {
	return fixture(t, {
		fileExtension: true,
		keepRecentTokens: 0,
		extension(pi) {
			pi.on("resources_discover", ({ cwd }) => {
				const dir = join(cwd, "chart");
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "SKILL.md"),
					`---\nname: chart\ndescription: Draw a chart.\n---\n${"Detail. ".repeat(750)}SKILL_PALETTE`,
				);
				return { skillPaths: [dir] };
			});
		},
	});
}

await test("rollover restores a skill invocation and history keeps the expanded source separate", async (t) => {
	const h = await chartFixture(t);
	h.faux.setResponses([fauxAssistantMessage("Received.")]);
	await h.session.prompt("/skill:chart Use violet.");
	const entry = messageEntry(
		h.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "user"),
	);
	const raw = textOf(entry.message);
	assert.equal(codingAgent.parseSkillBlock(raw)?.userMessage, "Use violet.");
	const offset = "[user] ".length + raw.indexOf("Use violet.");
	const calls = [
		fauxToolCall("history", { op: "search", query: "SKILL_PALETTE" }),
		fauxToolCall("history", { op: "read", id: entry.id }),
		fauxToolCall("history", { op: "search", query: "Use violet.", all: true }),
		fauxToolCall("history", { op: "read", id: entry.id, offset }),
	];
	h.faux.setResponses([overflow(), toolTurn(...calls), fauxAssistantMessage("Recovered.")]);
	await h.session.prompt("Continue.");
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.ok(summary.includes(`entry ${entry.id}]\n/skill:chart Use violet.`));
	assert.doesNotMatch(summary, /SKILL_PALETTE|<skill |Detail\./u);
	const [search, read, args, continued] = calls.map(({ id }) =>
		lastToolResult(h.sessionManager, { toolCallId: id }),
	);
	for (const result of [search, read, args, continued]) {
		assert.equal(result?.isError, false, textOf(result));
	}
	assert.match(textOf(search), /skill source[^\n]+SKILL_PALETTE/u);
	assert.ok(textOf(read).includes(`[skill source; arguments from char ${offset}]`));
	assert.ok(textOf(read).includes(raw));
	assert.match(textOf(args), /\[match in skill arguments\]/u);
	assert.match(textOf(continued), /\[skill arguments\].*\[user\].* Use violet\.$/u);
});

await test("rollover restores each expanded command after Pi joins queued prompts", async (t) => {
	const h = await chartFixture(t);
	await h.session.steer("/skill:chart");
	await h.session.followUp("/skill:chart Use violet.");
	const { steering, followUp } = h.session.clearQueue();
	const joined = [...steering, ...followUp].join("\n\n");
	assert.equal(codingAgent.parseSkillBlock(joined)?.userMessage, followUp[0]);
	h.faux.setResponses([
		fauxAssistantMessage("Received."),
		overflow(),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt(joined);
	await h.session.prompt(`Keep the title.\n\n${requireValue(followUp[0])}`);
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.doesNotMatch(summary, /SKILL_PALETTE|<skill |Detail\./u);
	assert.ok(summary.includes("/skill:chart\n\n/skill:chart Use violet."));
	assert.ok(summary.includes("Keep the title.\n\n/skill:chart Use violet."));
});

await test("rollover distinguishes inherited owner requests, delegated work and direct input after delegation", async (t) => {
	const parent = await fixture(t);
	parent.faux.setResponses([fauxAssistantMessage("Received.")]);
	await parent.session.prompt("Original request.");
	let delegated = true;
	const h = await forkFixture(t, parent, {
		fileExtension: true,
		keepRecentTokens: 0,
		afterExtension(pi) {
			pi.on("before_agent_start", (event) => {
				if (delegated) {
					const { sections } = event.systemPromptOptions;
					sections.delegation_role = "A parent agent assigned this work.";
				}
			});
		},
	});
	h.faux.setResponses([
		fauxAssistantMessage("Starting."),
		fauxAssistantMessage("Finishing."),
		fauxAssistantMessage("Done."),
		overflow(),
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Initial assignment.");
	await h.session.prompt("Follow-up assignment.");
	delegated = false;
	await h.session.prompt("Direct follow-up.");
	await h.session.prompt("Trigger recovery.");
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.match(summary, /\[owner input [^\n]+\]\nOriginal request\./);
	assert.match(summary, /\[parent task [^\n]+\] Initial assignment\./);
	assert.match(summary, /\[parent task [^\n]+\] Follow-up assignment\./);
	assert.match(summary, /\[owner input [^\n]+\]\s+Direct follow-up\./);
});

for (const { reason, asynchronous } of [
	{ reason: "threshold", asynchronous: false },
	{ reason: "threshold", asynchronous: true },
	{ reason: "overflow", asynchronous: false },
	{ reason: "overflow", asynchronous: true },
]) {
	await test(`automatic ${reason} retains the effective recent projected tail without duplicating recovery (async=${asynchronous})`, async (t) => {
		const ids: Partial<Record<"prose" | "owner" | "call" | "result", string>> = {};
		const h = await fixture(t, {
			contextWindow: 335_000,
			reserveTokens: 64_000,
			keepRecentTokens: 1,
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: `DISCARDED_OWNER ${"o".repeat(reason === "threshold" ? 1_100_000 : 200_000)}`,
					timestamp: 1,
				});
				ids.prose = manager.appendMessage(
					fauxAssistantMessage(`RECENT_ASSISTANT ${"a".repeat(40_000)}`),
				);
				ids.owner = manager.appendMessage({
					role: "user",
					content: `RETAINED_OWNER ${"u".repeat(20_000)}`,
					timestamp: 2,
				});
				const omitted = manager.appendMessage({
					role: "user",
					content: "OMITTED_PRIVATE_INPUT",
					timestamp: 3,
				});
				manager.appendContextEdit(omitted, null);
				ids.call = manager.appendMessage(
					toolTurn({
						...fauxToolCall("read", {}),
						id: "retained-read",
						...(asynchronous ? { async: true } : {}),
					}),
				);
				ids.result = manager.appendMessage({
					role: "toolResult",
					toolName: "read",
					toolCallId: "retained-read",
					content: [{ type: "text", text: "PRIVATE_UNEDITED_RESULT" }],
					isError: false,
					timestamp: 4,
				});
				manager.appendContextEdit(ids.result, {
					content: [{ type: "text", text: `PROJECTED_RECEIPT ${"r".repeat(80_000)}` }],
				});
			},
		});
		h.settingsManager.applyOverrides({
			compaction: {
				modelOverrides: { "faux/official-posthorse": { keepRecentTokens: 30_000 } },
			},
		});
		let fresh: TranscriptMessages | undefined;
		h.faux.setResponses([
			...(reason === "overflow" ? [overflow()] : []),
			(ctx) => {
				fresh = ctx.messages;
				return toolTurn(
					fauxToolCall("history", { op: "search", query: "PROJECTED_RECEIPT" }),
				);
			},
			fauxAssistantMessage("Finished without summarization."),
		]);
		await h.session.prompt("Continue with this new input.");
		assert.ok(fresh !== undefined);
		assert.equal(boundaries(h).length, 1);
		const boundary = requireValue(boundaries(h)[0]);
		assert.equal(record(boundary.details).reason, reason);
		assert.equal(boundary.firstKeptEntryId, ids.prose);
		assert.equal(boundary.usage, undefined);
		assert.equal(h.faux.state.callCount, reason === "overflow" ? 3 : 2);
		const retained = fresh.filter((message) => message.role !== "system");
		assert.equal(
			requireValue(retained[0]).role,
			"user",
			"retained assistant tail gets a leading user anchor",
		);
		const idxAssistant = retained.findIndex((message) =>
			textOf(message).startsWith("RECENT_ASSISTANT"),
		);
		const idxOwner = retained.findIndex((message) =>
			textOf(message).startsWith("RETAINED_OWNER"),
		);
		const idxReceipt = retained.findIndex((message) =>
			textOf(message).startsWith("PROJECTED_RECEIPT"),
		);
		const idxSummary = retained.findIndex((message) =>
			textOf(message).includes("Automatic context rollover recovery record."),
		);
		assert.ok(idxAssistant >= 0 && idxOwner > idxAssistant && idxReceipt > idxOwner);
		assert.ok(
			idxSummary > idxReceipt,
			"compaction recovery record appears chronologically after the retained pre-rollover tail",
		);
		assert.doesNotMatch(JSON.stringify(fresh), /OMITTED_PRIVATE_INPUT|PRIVATE_UNEDITED_RESULT/);
		assert.doesNotMatch(boundary.summary, /RETAINED_OWNER|PROJECTED_RECEIPT|RECENT_ASSISTANT/);
		assert.match(boundary.summary, /DISCARDED_OWNER/);
		assert.match(
			boundary.summary,
			new RegExp(
				`Context rolled over after entry .*entries ${requireValue(ids.prose)} through .* above are the carried-over recent tail from before this rollover\\. Their inputs and tool evidence are not repeated in this record; new messages follow below\\. Start the new context window from here\\.`,
			),
		);
		assert.doesNotMatch(boundary.summary, /Recent messages follow separately/);
		assert.match(textOf(toolResult(h, "history")), /skipped.*context/i);
		assert.match(textOf(toolResult(h, "history")), /^No history matches/);
		assert.deepEqual(
			reopenedMessages(h.sessionManager),
			JSON.parse(JSON.stringify(h.sessionManager.buildSessionContext().messages)),
		);
		h.settingsManager.applyOverrides({
			compaction: {
				modelOverrides: { "faux/official-posthorse": { keepRecentTokens: 25_000 } },
			},
		});
		let repeated: TranscriptMessages | undefined;
		h.faux.setResponses([
			overflow(),
			(ctx) => {
				repeated = ctx.messages;
				return fauxAssistantMessage("Recovered again.");
			},
		]);
		await h.session.prompt("Continue after another overflow.");
		assert.ok(repeated);
		assert.equal(boundaries(h).length, 2);
		assert.equal(requireValue(boundaries(h)[1]).firstKeptEntryId, ids.owner);
		const repeatedNonSystem = repeated.filter((message) => message.role !== "system");
		assert.ok(
			textOf(repeatedNonSystem[0]).startsWith("RETAINED_OWNER"),
			"when firstKeptEntryId is already a user message, no extra anchor is prepended",
		);
		const repReceiptIdx = repeatedNonSystem.findIndex((message) =>
			textOf(message).startsWith("PROJECTED_RECEIPT"),
		);
		const repSummaryIdx = repeatedNonSystem.findIndex((message) =>
			textOf(message).includes("Automatic context rollover recovery record."),
		);
		assert.ok(repReceiptIdx > 0 && repSummaryIdx > repReceiptIdx);
		assert.match(JSON.stringify(repeated), /RETAINED_OWNER|PROJECTED_RECEIPT/);
		assert.doesNotMatch(
			requireValue(boundaries(h)[1]).summary,
			/RETAINED_OWNER|PROJECTED_RECEIPT/,
		);
		assert.match(
			requireValue(boundaries(h)[1]).summary,
			/session root mission \(owner input; from 1 compaction ago, while on faux\/faux-1 — verify if still current\)/,
		);
		assert.match(requireValue(boundaries(h)[1]).summary, /DISCARDED_OWNER/);
		assert.doesNotMatch(
			requireValue(boundaries(h)[1]).summary,
			/No selected current-window owner/,
		);
		assert.equal(
			requireValue(boundaries(h)[1]).summary.split(
				"Automatic context rollover recovery record.",
			).length,
			2,
		);
	});
}

for (const { contextWindow, keepRecentTokens } of [
	{ contextWindow: 32_000, keepRecentTokens: 0 },
	{ contextWindow: 32_000, keepRecentTokens: 30_000 },
	{ contextWindow: 100_000, keepRecentTokens: 0 },
]) {
	await test(`automatic retain-none is safe in a ${contextWindow} fresh budget (keep=${keepRecentTokens})`, async (t) => {
		const h = await fixture(t, {
			contextWindow,
			reserveTokens: 1_000,
			keepRecentTokens,
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: "Earlier input that native preparation can discard.",
					timestamp: 0,
				});
				manager.appendMessage({
					role: "user",
					content: `OLD_INPUT ${"o".repeat(contextWindow * 4)}`,
					timestamp: 1,
				});
				manager.appendMessage(
					toolTurn({ ...fauxToolCall("read", {}), id: "oversized-group" }),
				);
				manager.appendMessage({
					role: "toolResult",
					toolCallId: "oversized-group",
					toolName: "read",
					content: [{ type: "text", text: `BOUNDED_RECEIPT ${"r".repeat(48_000)}` }],
					isError: false,
					timestamp: 2,
				});
			},
		});
		let fresh: TranscriptMessages | undefined;
		h.faux.setResponses([
			(ctx) => {
				fresh = ctx.messages;
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Continue.");
		assert.ok(fresh !== undefined);
		assert.equal(boundaries(h).length, 1);
		assert.equal(
			record(h.sessionManager.getEntry(requireValue(boundaries(h)[0]).firstKeptEntryId))
				.customType,
			"posthorse-boundary",
		);
		assert.ok(!fresh.some((message) => message.role === "toolResult"));
		assert.match(requireValue(boundaries(h)[0]).summary, /BOUNDED_RECEIPT/);
		assert.ok(JSON.stringify(fresh).length < 32_000);
		assert.equal(h.faux.state.callCount, 1);
	});
}

await test("fresh-window fallback retains paired receipts with a compatible injected policy reader", async (t) => {
	let receipts = 0;
	const evidence = evidenceListener();
	const h = await fixture(t, {
		getPolicy: () => ({ enabled: true, reserveTokens: 16_384 }),
		afterExtension: evidence.extension,
		extension(pi) {
			pi.registerTool({
				name: "receipt",
				label: "Receipt",
				description: "Read a sizable receipt",
				parameters: { type: "object", properties: {} },
				async execute() {
					return {
						content: [
							{
								type: "text",
								text: `RECEIPT_${++receipts} ${"r".repeat(80_000)}`,
							},
						],
						details: {},
					};
				},
			});
		},
	});
	let fresh: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Keep inspecting receipts." })),
		...Array.from({ length: 6 }, () => toolTurn(fauxToolCall("receipt", {}))),
		(ctx) => {
			fresh = ctx.messages;
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Inspect receipts.");
	assert.ok(fresh !== undefined);
	assert.equal(boundaries(h).length, 2);
	const boundary = requireValue(boundaries(h)[1]);
	assert.equal(record(boundary.details).reason, "threshold");
	assert.equal(evidence.requests.length, 1, "explicit new_context must not request evidence");
	assert.ok(boundary.summary.endsWith("Local observation\n\nSecond observation"));
	const call = messageEntry(h.sessionManager.getEntry(boundary.firstKeptEntryId)).message;
	assert.ok(call.role === "assistant");
	const ids = new Set(
		call.content.filter((part) => part.type === "toolCall").map((part) => part.id),
	);
	const result = messageEntry(
		h.sessionManager
			.getBranch()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					ids.has(entry.message.toolCallId),
			),
	).message;
	assert.ok(result.role === "toolResult");
	assert.ok(
		fresh.some(
			(message) => message.role === "toolResult" && message.toolCallId === result.toolCallId,
		),
	);
	assert.ok(!boundary.summary.includes(requireValue(textOf(result).split(" ")[0])));
	assert.ok(fresh.filter((message) => message.role === "toolResult").length < receipts);
	assert.equal(h.faux.state.callCount, 8);
});

await test("automatic retention of owner input permits another native threshold rollover in the same run", async (t) => {
	const h = await fixture(t, {
		seed(manager) {
			manager.appendMessage({
				role: "user",
				content: `DISCARDED_OWNER ${"o".repeat(400_000)}`,
				timestamp: 1,
			});
			manager.appendMessage(fauxAssistantMessage("a".repeat(40_000)));
			manager.appendMessage({
				role: "user",
				content: `RETAINED_OWNER ${"u".repeat(10_000)}`,
				timestamp: 2,
			});
		},
		extension(pi) {
			registerDump(pi, { size: 80_000 });
		},
	});
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		...Array.from({ length: 6 }, (): FauxResponseFactory => (ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("dump", {}));
		}),
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Finished the same uninterrupted run.");
		},
	]);
	await h.session.prompt("Keep working without another owner prompt.");
	assert.equal(boundaries(h).length, 2);
	assert.ok(
		requireValue(requests[0]).some((message) => textOf(message).startsWith("RETAINED_OWNER")),
	);
	for (const boundary of boundaries(h)) {
		assert.equal(record(boundary.details).reason, "threshold");
		assert.equal(boundary.fromHook, true, "the native hook, not the fresh-window fallback");
		assert.equal(boundary.usage, undefined);
	}
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "dump",
			).length,
		6,
	);
	assert.equal(h.faux.state.callCount, 7, "no extra summary or continuation requests");
	assert.match(textOf(requireValue(requests.at(-1)).at(-1)), /DUMP_TAIL/);
});

for (const omitted of ["call", "result"]) {
	await test(`automatic retention drops an incomplete projected tool group (omitted ${omitted})`, async (t) => {
		const h = await fixture(t, {
			keepRecentTokens: 1,
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: "o".repeat(400_000),
					timestamp: 1,
				});
				manager.appendMessage({
					role: "user",
					content: "LATER_OWNER_INPUT",
					timestamp: 2,
				});
				const call = manager.appendMessage(
					toolTurn({ ...fauxToolCall("read", {}), id: "omitted-call" }),
				);
				const result = manager.appendMessage({
					role: "toolResult",
					toolName: "read",
					toolCallId: "omitted-call",
					content: [{ type: "text", text: "LEGACY_ORPHAN_RECEIPT" }],
					isError: false,
					timestamp: 3,
				});
				manager.appendContextEdit(omitted === "call" ? call : result, null);
			},
		});
		let fresh: TranscriptMessages | undefined;
		h.faux.setResponses([
			...(omitted === "call" ? [overflow()] : []),
			(ctx) => {
				fresh = ctx.messages;
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Continue.");
		assert.ok(fresh !== undefined);
		assert.equal(boundaries(h).length, 1, "native preparation reached the automatic hook");
		assert.ok(!fresh.some((message) => message.role === "toolResult"));
		assert.ok(!fresh.some((message) => message.role === "assistant"));
		if (omitted === "call") {
			assert.match(requireValue(boundaries(h)[0]).summary, /LEGACY_ORPHAN_RECEIPT/);
			assert.match(requireValue(boundaries(h)[0]).summary, /No matching projected call/);
		} else {
			assert.doesNotMatch(JSON.stringify(fresh), /LEGACY_ORPHAN_RECEIPT/);
		}
		assert.equal(h.faux.state.callCount, omitted === "call" ? 2 : 1);
	});
}

await test("a retained old notes reminder neither leaks nor suppresses the new window's notes nudge", async (t) => {
	let oldWindow: string | undefined;
	let oldReminder: string | undefined;
	const h = await fixture(t, {
		keepRecentTokens: 30_000,
		seed(manager) {
			oldWindow = manager.appendCompaction("Earlier explicit handoff.", null, 100, {
				posthorse: 1,
				reason: "explicit",
			});
			manager.appendMessage({
				role: "user",
				content: "o".repeat(250_000),
				timestamp: 1,
			});
			manager.appendMessage(fauxAssistantMessage("a".repeat(40_000)));
			oldReminder = manager.appendCustomMessageEntry(
				"posthorse-reminder",
				"OLD_NOTES_NUDGE",
				true,
				{ windowId: oldWindow, contextWindow: 100_000, reserveTokens: 16_384 },
			);
			manager.appendMessage({
				role: "user",
				content: "u".repeat(20_000),
				timestamp: 2,
			});
			manager.appendMessage({
				...toolTurn({ ...fauxToolCall("read", {}), id: "retained-nudge-receipt" }),
				// Native preflight requires an assistant newer than the preceding compaction.
				timestamp: Date.parse(requireValue(manager.getEntry(oldWindow)).timestamp) + 1,
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "retained-nudge-receipt",
				toolName: "read",
				content: [{ type: "text", text: "r".repeat(80_000) }],
				isError: false,
				timestamp: 3,
			});
		},
	});
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Continue working after saving notes.");
		},
	]);
	await h.session.prompt("p".repeat(160_000));
	assert.equal(boundaries(h).length, 2, "the earlier explicit boundary and automatic rollover");
	const current = requireValue(boundaries(h)[1]);
	const reminders = h.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message")
		.filter((entry) => entry.customType === "posthorse-reminder");
	assert.equal(reminders.length, 2);
	const reminder = requireValue(reminders[1]);
	assert.equal(record(reminder.details).windowId, current.id);
	assert.notEqual(record(reminder.details).windowId, oldWindow);
	assert.ok(
		h.sessionManager
			.buildSessionProjection()
			.entries.some((entry) => entry.sourceEntry.id === oldReminder),
		"the old reminder really lies in the retained range",
	);
	assert.doesNotMatch(JSON.stringify(requests), /OLD_NOTES_NUDGE/);
	assert.match(
		JSON.stringify(requests[1]),
		/Routine task-note update\.[\s\S]*then continue with the next step in this run/,
	);
	assert.equal(h.faux.state.callCount, 2);
});

await test("native terminating batch keeps its receipt without a reset or unsolicited request", async (t) => {
	const h = await fixture(t, { extension: (pi) => registerDump(pi, { terminate: true }) });
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("MUST_NOT_RUN")]);
	await h.session.prompt("Read the output and stop.");
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 1);
	let next: string | undefined;
	h.faux.setResponses([
		(ctx) => {
			next = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Resumed.");
		},
	]);
	await h.session.prompt("Continue after that receipt.");
	assert.ok(next !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(h.faux.state.callCount, 2, "no summary request or unsolicited continuation");
	assert.match(next, /DUMP_HEAD/);
	assert.match(textOf(toolResult(h, "dump")), /DUMP_TAIL/);
});

await test("overflow retries an unanswered media result intact outside the discretionary tail budget", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 1,
		seed(manager) {
			manager.appendMessage({ role: "user", content: "Earlier request.", timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage("Earlier reply."));
		},
		extension: (pi) => registerDump(pi, { size: 80_000, image: FIXTURE_PNG }),
	});
	let retry: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		overflow(),
		(ctx) => {
			retry = ctx.messages;
			return fauxAssistantMessage("Reviewed.");
		},
	]);
	await h.session.prompt("Review the attached result.");
	assert.ok(retry);
	assert.equal(record(requireValue(boundaries(h)[0]).details).reason, "overflow");
	assert.deepEqual(unpairedToolResults(retry), []);
	const receipt = retry.find((item) => item.role === "toolResult");
	assert.ok(receipt?.role === "toolResult");
	assert.deepEqual(
		receipt.content.filter((part) => part.type === "image"),
		[FIXTURE_PNG],
	);
	assert.match(textOf(receipt), /DUMP_HEAD.*DUMP_TAIL/);
});

await test("eligible overflow recovery (keepRecentTokens=1) retries once without summarization", async (t) => {
	const h = await fixture(t, { keepRecentTokens: 1 });
	h.faux.setResponses([overflow(), overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
	await h.session.prompt("Keep this owner request.");
	assert.equal(h.faux.state.callCount, 2);
	assert.equal(boundaries(h).length, 1);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.stopReason === "error",
			).length,
		2,
	);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) => "customType" in entry && entry.customType === "posthorse-overflow-retry",
			).length,
		0,
	);
	const failed = messageEntry(h.sessionManager.getBranch().at(-1)).message;
	assert.ok(failed.role === "assistant");
	assert.equal(failed.stopReason, "error");
});

await test("eligible overflow (keepRecentTokens=1) retries fresh and later requests can recover again", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 1,
		extension: (pi) => registerDump(pi, { size: 20_000 }),
	});
	let retry: TranscriptMessages | undefined;
	for (let cycle = 0; cycle < 2; cycle++) {
		h.faux.setResponses([
			toolTurn(fauxToolCall("dump", {})),
			overflow(),
			(ctx) => {
				retry = ctx.messages;
				return fauxAssistantMessage("Recovered.");
			},
		]);
		await h.session.prompt(`Owner request ${cycle}`);
		assert.ok(retry !== undefined);
		const results = retry.filter((message) => message.role === "toolResult");
		assert.equal(results.length, 1, "the safe recent call/result group survives recovery");
		assert.doesNotMatch(JSON.stringify(retry), /prompt is too long/);
		assert.match(textOf(results[0]), /DUMP_HEAD[\s\S]*DUMP_TAIL/);
		assert.doesNotMatch(
			requireValue(boundaries(h).at(-1)).summary,
			/Tool result evidence|DUMP_HEAD/,
		);
	}
	assert.equal(boundaries(h).length, 2);
	assert.equal(h.faux.state.callCount, 6);
});

const ordinaryStops: readonly AssistantMessage["stopReason"][] = ["error", "aborted"];
for (const stopReason of ordinaryStops) {
	await test(`ordinary ${stopReason} does not trigger a Posthorse reset`, async (t) => {
		const h = await fixture(t);
		h.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason,
				errorMessage: stopReason === "error" ? "HTTP 529 overloaded" : "cancelled",
			}),
		]);
		await h.session.prompt("Do not lose this input.");
		assert.equal(boundaries(h).length, 0);
		assert.equal(h.faux.state.callCount, 1);
	});
}

await test("disabled live settings suppress automatic rollover and reminders but retain explicit reset", async (t) => {
	const h = await fixture(t, {
		enabled: false,
		extension: (pi) => registerDump(pi, { size: 340_000 }),
	});
	let oversized: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			oversized = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Inspect the output.");
	assert.ok(oversized !== undefined);
	assert.equal(boundaries(h).length, 0);
	assert.ok(oversized.length > 340_000, "above the rollover line but within physical capacity");
	assert.match(oversized, /Pi compaction is disabled/);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", {})),
		fauxAssistantMessage("Fresh."),
	]);
	await h.session.prompt("Start fresh.");
	assert.equal(boundaries(h).length, 1);
});

await test("automatic handoff preserves projected edits and marks compactions as history windows", async (t) => {
	const h = await fixture(t, {
		extension: registerDump,
		seed(manager) {
			const id = manager.appendMessage({
				role: "user",
				content: "PRIVATE_ORIGINAL",
				timestamp: Date.now(),
			});
			manager.appendContextEdit(id, { content: "APPROVED_REPLACEMENT" });
		},
	});
	// The fresh window's own boundary is in context, so read it rather than search for it.
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		() =>
			toolTurn(
				fauxToolCall("history", { op: "read", id: requireValue(boundaries(h)[0]).id }),
			),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Inspect only.");
	assert.match(requireValue(boundaries(h)[0]).summary, /APPROVED_REPLACEMENT/);
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /PRIVATE_ORIGINAL/);
	assert.match(
		textOf(toolResult(h, "history")),
		new RegExp(
			`\\[window ${requireValue(boundaries(h)[0]).id}\\] \\[${requireValue(boundaries(h)[0]).id}\\]`,
		),
	);
});

await test("note publication retains symlinks/modes, serializes write+append, and propagates failure", async (t) => {
	const h = await fixture(t);
	const dir = join(h.cwd, ".pi", "notes");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "target.md"), "old");
	chmodSync(join(dir, "target.md"), 0o640);
	symlinkSync("target.md", join(dir, "alias.md"));
	symlinkSync("new-target.md", join(dir, "dangling.md"));
	mkdirSync(join(dir, "directory"));
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "alias.md", content: "new" }),
			fauxToolCall("notes", { op: "append", path: "alias.md", content: "tail" }),
			fauxToolCall("notes", { op: "write", path: "dangling.md", content: "created" }),
			fauxToolCall("notes", {
				op: "write",
				path: "n".repeat(250),
				content: "long filename",
			}),
		),
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "directory", content: "failure" }),
			fauxToolCall("new_context", { handoff: "MUST_NOT_COMMIT" }),
		),
		fauxAssistantMessage("Failed publication reported."),
	]);
	await h.session.prompt("Update notes.");
	assert.equal(readFileSync(join(dir, "target.md"), "utf8"), "new\ntail\n");
	assert.equal(readFileSync(join(dir, "new-target.md"), "utf8"), "created");
	assert.equal(readFileSync(join(dir, "n".repeat(250)), "utf8"), "long filename");
	assert.equal(lstatSync(join(dir, "alias.md")).isSymbolicLink(), true);
	assert.equal(lstatSync(join(dir, "target.md")).mode & 0o777, 0o640);
	assert.equal(toolResult(h, "notes").isError, true);
	assert.equal(boundaries(h).length, 0);
	assert.equal(
		readdirSync(dir).some((name) => name.endsWith(".tmp")),
		false,
	);
	const temporary = join(dir, ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp");
	writeFileSync(temporary, "unpublished checkpoint");
	writeFileSync(join(dir, ".posthorse-user.tmp"), "user checkpoint");
	h.faux.setResponses([
		toolTurn(fauxToolCall("notes", { op: "list" })),
		fauxAssistantMessage("Listed notes."),
	]);
	await h.session.prompt("List notes.");
	assert.doesNotMatch(textOf(toolResult(h, "notes")), /98acee24/);
	assert.match(textOf(toolResult(h, "notes")), /\.posthorse-user\.tmp/);
	h.faux.setResponses([
		toolTurn(fauxToolCall("notes", { op: "search", query: "checkpoint" })),
		fauxAssistantMessage("Searched notes."),
	]);
	await h.session.prompt("Search notes.");
	assert.doesNotMatch(textOf(toolResult(h, "notes")), /unpublished checkpoint/);
	assert.match(textOf(toolResult(h, "notes")), /user checkpoint/);
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", {
				op: "list",
				path: ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp",
			}),
		),
		fauxAssistantMessage("Listed selected file."),
	]);
	await h.session.prompt("List the selected temporary file.");
	assert.match(textOf(toolResult(h, "notes")), /\(no notes in .*\)$/);
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", {
				op: "read",
				path: ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp",
			}),
		),
		fauxAssistantMessage("Inspected leftover."),
	]);
	await h.session.prompt("Inspect the leftover explicitly.");
	assert.match(textOf(toolResult(h, "notes")), /unpublished checkpoint/);
	assert.equal(readFileSync(temporary, "utf8"), "unpublished checkpoint");
});

await test("default file extension keeps guidance, reminders and explicit reset despite malformed disk settings", async (t) => {
	const h = await fixture(t, { fileExtension: true, settingsFile: "{malformed" });
	const settingsErrors = h.settingsManager.drainErrors();
	assert.ok(
		settingsErrors.length >= 1,
		"Expected malformed disk settings.json to record a load error",
	);
	for (const settingsError of settingsErrors) {
		assert.equal(settingsError.scope, "global");
		assert.ok(settingsError.error instanceof SyntaxError);
	}
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Checkpoint received.");
		},
	]);
	await h.session.prompt("p".repeat(305_000));
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.match(getCurrentSystemPrompt(request), /Automatic context management \(Posthorse\)/);
	}
	assert.match(JSON.stringify(requests[1]), /Routine task-note update\./);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			).length,
		1,
	);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Live settings test." })),
		fauxAssistantMessage("Fresh."),
	]);
	await h.session.prompt("Start fresh.");
	assert.equal(boundaries(h).length, 1);
});

await test("default policy follows runtime and per-model overrides for guidance, budget and reminders", async (t) => {
	const h = await fixture(t, {
		fileExtension: true,
		settingsFile: JSON.stringify({ compaction: { enabled: true, reserveTokens: 90_000 } }),
		enabled: false,
	});
	assert.deepEqual(h.settingsManager.drainErrors(), []);
	h.faux.setResponses([
		toolTurn(fauxToolCall("get_context_remaining", {})),
		fauxAssistantMessage("Disabled."),
	]);
	await h.session.prompt("Read the disabled budget.");
	assert.match(textOf(toolResult(h, "get_context_remaining")), /Automatic rollover is disabled/);
	h.settingsManager.applyOverrides({
		compaction: {
			enabled: true,
			reserveTokens: 1_000,
			modelOverrides: { "faux/official-posthorse": { reserveTokens: 32_000 } },
		},
	});
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Checkpoint received.");
		},
	]);
	await h.session.prompt("p".repeat(240_000));
	for (const request of requests) {
		assert.match(getCurrentSystemPrompt(request), /rollover line is 68,001 tokens/);
	}
	assert.match(textOf(toolResult(h, "get_context_remaining")), /line at 68,001/);
	assert.match(JSON.stringify(requests), /Routine task-note update\./);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			).length,
		1,
	);
	assert.equal(boundaries(h).length, 0);
});

await test("queued input arrives unchanged after native automatic rollover", async (t) => {
	const h = await fixture(t, {
		contextWindow: 32_000,
		reserveTokens: 1_000,
		extension(pi) {
			pi.registerTool({
				name: "queue_dump",
				label: "Queue dump",
				description: "Queue input and emit output",
				parameters: { type: "object", properties: {} },
				async execute() {
					await session.steer(`QUEUED_OWNER_INPUT ${"q".repeat(80_000)}`);
					return { content: [{ type: "text", text: "d".repeat(150_000) }], details: {} };
				},
			});
		},
	});
	const session = h.session;
	let next: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("queue_dump", {})),
		(ctx) => {
			next = ctx.messages;
			return fauxAssistantMessage("Done.");
		},
	]);
	await session.prompt(`ORIGINAL_OWNER ${"a".repeat(12_000)}`);
	assert.ok(next !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.ok(requireValue(boundaries(h)[0]).summary.length < 20_000);
	assert.ok(
		next.some((message) => textOf(message) === `QUEUED_OWNER_INPUT ${"q".repeat(80_000)}`),
	);
	assert.equal(h.faux.state.callCount, 2);
});

await test("oversized incoming input obeys the selected host's preflight boundary", async (t) => {
	const h = await fixture(t);
	let first: string | undefined, retry: string | undefined;
	const input = `OVERSIZED_FRESH_INPUT ${"p".repeat(600_000)} OVERSIZED_OWNER_TAIL`;
	h.faux.setResponses([
		(ctx) => {
			first = JSON.stringify(ctx.messages);
			return overflow();
		},
		(ctx) => {
			retry = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Recovered after provider rejection.");
		},
	]);
	await h.session.prompt(input);
	assert.ok(first !== undefined);
	assert.ok(retry !== undefined);
	assert.match(
		requireValue(boundaries(h)[0]).summary,
		/OVERSIZED_FRESH_INPUT[\s\S]*OVERSIZED_OWNER_TAIL/,
	);
	assert.ok(first.includes(input), "native input remains unchanged before provider recovery");
	assert.ok(first.length > 600_000);
	assert.ok(retry.length < 30_000);
	assert.equal(boundaries(h).length, 1);
	assert.equal(h.faux.state.callCount, 2);
});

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

await test("automatic recovery after a native /compact excludes summarized inputs and keeps the native summary", async (t) => {
	const h = await fixture(t, { extension: registerDump });
	h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	h.faux.setResponses([
		fauxAssistantMessage("First response."),
		fauxAssistantMessage("Second response."),
		fauxAssistantMessage("NATIVE_MODEL_SUMMARY"),
		fauxAssistantMessage("NATIVE_PREFIX_SUMMARY"),
	]);
	await h.session.prompt("ANCIENT_OWNER_REQUEST");
	await h.session.prompt("Second owner turn.");
	await h.session.compact();
	assert.equal(h.faux.state.callCount, 4);
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("Done.")]);
	await h.session.prompt("AFTER_COMPACT_OWNER: inspect only.");
	assert.equal(boundaries(h).length, 1);
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.match(summary, /AFTER_COMPACT_OWNER/);
	assert.match(summary, /older checkpoint; possibly stale[\s\S]*NATIVE_MODEL_SUMMARY/);
	assert.doesNotMatch(summary, /ANCIENT_OWNER_REQUEST/);
	assert.equal(h.faux.state.callCount, 6, "no summary request for the automatic rollover");
});

await test("cooperating boundary entries and continuation survive automatic rollover", async (t) => {
	let ownerId: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			ownerId = manager.appendMessage({
				role: "user",
				content: "PRIVATE_BEFORE_EDIT",
				timestamp: Date.now(),
			});
		},
		extension(pi) {
			pi.on("turn_end", (event) => {
				if (!textOf(event.message).startsWith("LARGE_COMPLETED_RESPONSE")) {
					return;
				}
				return {
					entries: [
						...event.entries,
						{
							type: "custom",
							customType: "other-extension-state",
							data: { preserved: true },
						},
						{
							type: "context_edit",
							targetId: requireValue(ownerId),
							replacement: { content: "REPLACED_OWNER_INPUT" },
						},
						{
							type: "custom_message",
							customType: "continue-request",
							display: true,
							content: "Continue the inspection.",
						},
					],
					continue: true,
				};
			});
		},
	});
	h.faux.setResponses([
		fauxAssistantMessage(`LARGE_COMPLETED_RESPONSE ${"x".repeat(600_000)}`),
		fauxAssistantMessage("Continuation preserved."),
	]);
	await h.session.prompt("Continue after the boundary.");
	assert.equal(h.faux.state.callCount, 2);
	assert.equal(boundaries(h).length, 1);
	assert.match(requireValue(boundaries(h)[0]).summary, /REPLACED_OWNER_INPUT/);
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /PRIVATE_BEFORE_EDIT/);
	assert.ok(
		h.sessionManager
			.getBranch()
			.some((entry) => "customType" in entry && entry.customType === "other-extension-state"),
	);
	assert.ok(
		h.sessionManager
			.getBranch()
			.some((entry) => entry.type === "context_edit" && entry.targetId === ownerId),
	);
});

await test("eligible overflow retry (keepRecentTokens=1) preserves later metadata and settlement drafts", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 1,
		extension(pi) {
			pi.on("agent_before_settle", (event) => ({
				entries: [
					...event.entries,
					{ type: "custom", customType: "other-settlement-state" },
				],
			}));
		},
		afterExtension(pi) {
			pi.on("turn_end", (event) => ({
				entries: [...event.entries, { type: "custom", customType: "after-turn-metadata" }],
			}));
		},
	});
	h.faux.setResponses([overflow(), fauxAssistantMessage("Recovered with other extensions.")]);
	await h.session.prompt("Recover the failed request.");
	assert.equal(h.faux.state.callCount, 2);
	const entries = h.sessionManager.getBranch();
	assert.ok(
		entries.some((entry) => "customType" in entry && entry.customType === "posthorse-boundary"),
	);
	assert.ok(
		!entries.some(
			(entry) => "customType" in entry && entry.customType === "posthorse-overflow-retry",
		),
	);
	assert.ok(
		entries.some(
			(entry) => "customType" in entry && entry.customType === "other-settlement-state",
		),
	);
	assert.equal(
		entries.filter(
			(entry) => "customType" in entry && entry.customType === "after-turn-metadata",
		).length,
		2,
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

for (const trigger of ["user", "custom"]) {
	await test(`resumed over-budget ${trigger} run respects native preflight without a summary request`, async (t) => {
		let api: ExtensionAPI | undefined;
		const trace: string[] = [];
		const persisted = "persisted ".repeat(70_000);
		const seed = (manager: SessionManager, model: Model<string>) => {
			manager.appendMessage({
				role: "user",
				content: persisted,
				timestamp: Date.now(),
			});
			manager.appendMessage({
				...fauxAssistantMessage("Prior response."),
				provider: model.provider,
				model: model.id,
				api: model.api,
				usage: {
					input: 150_000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150_010,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		};
		const h = await fixture(t, {
			seed: trigger === "user" ? seed : undefined,
			extension(pi) {
				api = pi;
				pi.on("before_agent_start", (event) => {
					trace.push(`${event.messageType}_start`);
				});
				pi.on("session_before_compact", () => {
					trace.push("compact");
				});
			},
		});
		if (trigger === "custom") {
			h.faux.setResponses([fauxAssistantMessage("Initial run completed.")]);
			await h.session.prompt("Complete the initial run before custom delivery.");
			seed(h.sessionManager, h.faux.getModel());
			h.session.refreshContext();
			trace.length = 0;
		}
		h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const requests: TranscriptMessages[] = [];
		h.faux.setResponses(
			Array.from({ length: 5 }, (): FauxResponseFactory => (ctx) => {
				trace.push("request");
				requests.push(structuredClone(ctx.messages));
				return fauxAssistantMessage("New run completed.");
			}),
		);
		const input =
			trigger === "user"
				? `NEW_OWNER_AFTER_PREFLIGHT ${"q".repeat(100_000)}`
				: "NEW_CUSTOM_AFTER_PREFLIGHT: background work completed.";
		if (trigger === "user") {
			await h.session.prompt(input);
		} else {
			requireValue(api).sendMessage(
				{ customType: "background-completion", content: input, display: true },
				{ triggerTurn: true },
			);
			await h.session.waitForIdle();
		}
		assert.deepEqual(trace, ["compact", `${trigger}_start`, "request"]);
		assert.equal(
			requests.length,
			1,
			"the only provider request delivers the input, not a summary",
		);
		assert.equal(h.faux.state.callCount, trigger === "user" ? 1 : 2);
		assert.equal(boundaries(h).length, 1);
		const boundary = requireValue(boundaries(h)[0]);
		assert.ok(boundary.summary.length <= 20_000);
		assert.equal(boundary.usage, undefined, "no summary-model usage");
		assert.match(boundary.summary, /persisted/);
		assert.ok(!boundary.summary.includes(input));
		const request = requireValue(requests[0]);
		assert.equal(request.filter((message) => textOf(message) === persisted).length, 0);
		assert.equal(request.filter((message) => textOf(message) === input).length, 1);
		if (trigger === "custom") {
			assert.ok(JSON.stringify(requests[0]).length < 30_000);
			assert.equal(
				h.sessionManager
					.getBranch()
					.filter(
						(entry) =>
							"customType" in entry && entry.customType === "background-completion",
					).length,
				1,
			);
		}
	});
}

await test("same-boundary replacement and custom-message references recover committed text and images", async (t) => {
	const replacement = (kind: string): (ImageContent | { type: "text"; text: string })[] => [
		{ type: "text", text: `${kind}_START ${"r".repeat(15_000)} ${kind}_END` },
		FIXTURE_PNG,
	];
	let ownerId: string | undefined, toolId: string | undefined, handoff: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			ownerId = manager.appendMessage({
				role: "user",
				content: "PRIVATE_BEFORE_REPLACEMENT",
				timestamp: Date.now(),
			});
		},
		extension(pi) {
			registerDump(pi);
			pi.on("turn_end", (event) => {
				if (!event.toolResults.some((entry) => entry.toolName === "dump")) {
					return;
				}
				toolId = requireValue(event.toolResultEntryIds[0]);
				return {
					entries: [
						...event.entries,
						{
							type: "context_edit",
							targetId: requireValue(ownerId),
							replacement: { content: replacement("OWNER") },
						},
						{
							type: "context_edit",
							targetId: requireValue(toolId),
							replacement: { content: replacement("TOOL") },
						},
						{
							type: "custom_message",
							customType: "review-draft",
							display: true,
							content: replacement("CUSTOM"),
						},
					],
				};
			});
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			// Let the model see the edited media before pressure makes the receipts historical.
			const request = JSON.stringify(ctx.messages);
			assert.doesNotMatch(request, /PRIVATE_BEFORE_REPLACEMENT/);
			for (const kind of ["OWNER", "TOOL", "CUSTOM"]) {
				assert.match(request, new RegExp(`${kind}_START`));
			}
			return fauxAssistantMessage("p".repeat(600_000), { stopReason: "length" });
		},
		() => {
			handoff = requireValue(boundaries(h)[0]).summary;
			assert.doesNotMatch(handoff, /entry unknown|PRIVATE_BEFORE_REPLACEMENT/);
			const committed = h.sessionManager
				.getBranch()
				.filter(
					(entry) =>
						(entry.type === "context_edit" &&
							[ownerId, toolId].includes(entry.targetId)) ||
						(entry.type === "custom_message" && entry.customType === "review-draft"),
				)
				.map((entry) => entry.id);
			assert.equal(committed.length, 3);
			for (const id of committed) {
				assert.match(handoff, new RegExp(`history read id ${id}`));
			}
			assert.doesNotMatch(
				handoff,
				/history search query/,
				"native hook sees committed IDs, not draft locators",
			);
			return toolTurn(...committed.map((id) => fauxToolCall("history", { op: "read", id })));
		},
		fauxAssistantMessage("Recovered replacement evidence."),
	]);
	await h.session.prompt("Inspect only, then recover the full boundary evidence.");
	await h.session.prompt("Read the committed receipts.");
	assert.ok(handoff !== undefined && handoff.length > 0);
	const reads = toolResults(h.sessionManager, "history").filter(
		(message) => isRecord(message.details) && message.details.kind === "history-read",
	);
	assert.equal(reads.length, 3);
	for (const kind of ["OWNER", "TOOL", "CUSTOM"]) {
		const read = reads.find((message) => textOf(message).includes(`${kind}_START`));
		assert.ok(read, kind);
		assert.match(textOf(read), new RegExp(`${kind}_END`));
		assert.deepEqual(
			read.content.filter((part) => part.type === "image"),
			[FIXTURE_PNG],
		);
	}
	assert.match(handoff, /middle omitted/);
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

await test("eligible early length recovery (keepRecentTokens=1) makes no summary request", async (t) => {
	const h = await fixture(t, { keepRecentTokens: 1 });
	let fresh: string | undefined;
	h.faux.setResponses([
		fauxAssistantMessage("INCOMPLETE_RESPONSE", { stopReason: "length" }),
		(ctx) => {
			fresh = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Recovered.");
		},
	]);
	await h.session.prompt("ORIGINAL_LENGTH_OWNER");
	assert.ok(fresh !== undefined);
	assert.equal(h.faux.state.callCount, 2);
	assert.equal(boundaries(h).length, 1);
	assert.equal(requireValue(boundaries(h)[0]).usage, undefined);
	assert.match(fresh, /ORIGINAL_LENGTH_OWNER/);
	assert.doesNotMatch(fresh, /INCOMPLETE_RESPONSE/);
	assert.match(
		readFileSync(requireValue(h.sessionManager.getSessionFile()), "utf8"),
		/INCOMPLETE_RESPONSE/,
	);
});

await test("eligible mixed overflow/length recovery (keepRecentTokens=1) never replenishes the retry allowance", async (t) => {
	const h = await fixture(t, { keepRecentTokens: 1 });
	h.faux.setResponses([
		overflow(),
		fauxAssistantMessage([fauxToolCall("new_context", { handoff: "TRUNCATED_CALL" })], {
			stopReason: "length",
		}),
		overflow(),
		fauxAssistantMessage("MUST_NOT_RUN"),
	]);
	await h.session.prompt("Keep the original owner input.");
	assert.equal(h.faux.state.callCount, 3);
	assert.equal(boundaries(h).length, 1);
	assert.equal(toolResult(h, "new_context").isError, true, "truncated calls never execute");
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /TRUNCATED_CALL/);
});

await test("later turn_end replacements are read live by automatic recovery", async (t) => {
	let ownerId: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			ownerId = manager.appendMessage({
				role: "user",
				content: "PRIVATE_LATE_SOURCE",
				timestamp: Date.now(),
			});
		},
		extension: registerDump,
		afterExtension(pi) {
			pi.on("turn_end", (event) =>
				event.toolResults.length > 0
					? {
							entries: [
								...event.entries,
								{
									type: "context_edit",
									targetId: requireValue(ownerId),
									replacement: { content: "APPROVED_LATE_SOURCE" },
								},
							],
						}
					: undefined,
			);
		},
	});
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("Done.")]);
	await h.session.prompt("Inspect only.");
	assert.equal(boundaries(h).length, 1);
	assert.match(requireValue(boundaries(h)[0]).summary, /APPROVED_LATE_SOURCE/);
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /PRIVATE_LATE_SOURCE/);
});

for (const signal of ["active turn", "compaction"]) {
	await test(`automatic cancellation checks the ${signal} signal before its sentinel`, async (t) => {
		let intercepted = 0;
		const h = await fixture(t, {
			keepRecentTokens: 1,
			extension(pi) {
				pi.on("session_before_compact", (_event, ctx) => {
					intercepted++;
					if (signal === "active turn") {
						ctx.abort();
					} else {
						session.abortCompaction();
					}
				});
			},
		});
		const session = h.session;
		h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
		await session.prompt("Keep the original.");
		assert.equal(intercepted, 1);
		assert.equal(h.faux.state.callCount, 1);
		assert.equal(boundaries(h).length, 0);
		assert.ok(
			!h.sessionManager
				.getBranch()
				.some(
					(entry) => "customType" in entry && entry.customType === "posthorse-boundary",
				),
		);
	});
}

for (const cancellation of ["cancel result", "abort"]) {
	await test(`a later compaction ${cancellation} leaves only an invisible sentinel and no reset`, async (t) => {
		const h = await fixture(t, {
			keepRecentTokens: 1,
			afterExtension(pi) {
				pi.on("session_before_compact", (_event, ctx) => {
					if (cancellation === "abort") {
						ctx.abort();
					} else {
						return { cancel: true };
					}
					return;
				});
			},
		});
		h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
		await h.session.prompt("RETAIN_THIS_OWNER");
		assert.equal(h.faux.state.callCount, 1);
		assert.equal(boundaries(h).length, 0);
		assert.equal(
			h.sessionManager
				.getBranch()
				.filter(
					(entry) => "customType" in entry && entry.customType === "posthorse-boundary",
				).length,
			1,
		);
		const projection = JSON.stringify(h.sessionManager.buildSessionContext().messages);
		assert.match(projection, /RETAIN_THIS_OWNER/);
		assert.doesNotMatch(projection, /posthorse-boundary/);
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

await test("automatic recovery uses event settings even when proactive settings disagree", async (t) => {
	let guidance: string | undefined;
	const h = await fixture(t, {
		extension: registerDump,
		getPolicy: () => ({ enabled: false, reserveTokens: 99_999 }),
	});
	h.faux.setResponses([
		(ctx) => {
			guidance = getCurrentSystemPrompt(ctx.messages);
			return toolTurn(fauxToolCall("dump", {}), fauxToolCall("get_context_remaining", {}));
		},
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("The native host still enables compaction.");
	assert.ok(guidance !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(record(requireValue(boundaries(h)[0]).details).reason, "threshold");
	assert.equal(h.faux.state.callCount, 2);
	assert.match(guidance, /disabled in the available settings/);
	assert.match(
		textOf(toolResult(h, "get_context_remaining")),
		/disabled in the available settings/,
	);
});

await test("unexpected recovery-builder failure cancels instead of falling through to a summarizer", async (t) => {
	const reported: unknown[] = [];
	t.mock.method(console, "error", (message: unknown) => {
		reported.push(message);
	});
	const h = await fixture(t, {
		keepRecentTokens: 1,
		extension(pi) {
			pi.on("session_before_compact", (_event, ctx) => {
				t.mock.method(
					ctx.sessionManager,
					"buildSessionProjection",
					() => {
						throw new Error("INJECTED_PROJECTION_FAILURE");
					},
					{ times: 1 },
				);
			});
		},
	});
	h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_SUMMARIZE")]);
	await h.session.prompt("Preserve this request.");
	assert.equal(h.faux.state.callCount, 1);
	assert.equal(boundaries(h).length, 0);
	assert.ok(
		!h.sessionManager
			.getBranch()
			.some((entry) => "customType" in entry && entry.customType === "posthorse-boundary"),
	);
	assert.match(reported.join("\n"), /rollover cancelled: INJECTED_PROJECTION_FAILURE/);
});

await test("unsupported automatic budget deliberately keeps native model summarization", async (t) => {
	const h = await fixture(t, { contextWindow: 20_000, keepRecentTokens: 1 });
	h.faux.setResponses([
		fauxAssistantMessage("Partial.", { stopReason: "length" }),
		fauxAssistantMessage("NATIVE_UNSUPPORTED_SUMMARY"),
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Keep native fallback for this small budget.");
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 3);
	const native = requireValue(
		h.sessionManager.getBranch().find((entry) => entry.type === "compaction"),
	);
	assert.match(native.summary, /NATIVE_UNSUPPORTED_SUMMARY/);
	assert.equal(native.fromHook, false);
});

for (const reason of ["overflow", "length"]) {
	await test(`tiny ${reason} obeys native recovery eligibility with default keepRecentTokens`, async (t) => {
		let intercepted = 0;
		const h = await fixture(t, {
			extension(pi) {
				pi.on("session_before_compact", () => {
					intercepted++;
				});
			},
		});
		h.faux.setResponses([
			reason === "overflow"
				? overflow()
				: fauxAssistantMessage("Partial.", { stopReason: "length" }),
			fauxAssistantMessage("MUST_NOT_RUN"),
		]);
		await h.session.prompt("Tiny input.");
		assert.equal(intercepted, 0, "native preparation declines a tiny span");
		assert.equal(boundaries(h).length, 0);
		assert.equal(h.faux.state.callCount, 1);
	});
}

for (const keepRecentTokens of [20_000, 1]) {
	for (const start of ["automatic", "explicit"]) {
		for (const size of [350_000, 450_000]) {
			await test(`fresh-window threshold protects the next request (${start}, ${size} chars, keepRecentTokens=${keepRecentTokens})`, async (t) => {
				const h = await fixture(t, {
					keepRecentTokens,
					extension(pi) {
						registerDump(pi, { size: start === "automatic" ? [600_000, size] : size });
					},
				});
				let third: TranscriptMessages | undefined;
				h.faux.setResponses([
					toolTurn(
						start === "automatic"
							? fauxToolCall("dump", {})
							: fauxToolCall("new_context", {
									handoff: "Continue inspecting the next output.",
								}),
					),
					toolTurn(fauxToolCall("dump", {})),
					(ctx) => {
						third = ctx.messages;
						return ctx.messages.some(
							(message) =>
								message.role === "toolResult" && textOf(message).length > size,
						) && size === 450_000
							? overflow()
							: fauxAssistantMessage("Done.");
					},
				]);
				await h.session.prompt("Inspect two outputs.");
				assert.ok(third);
				assert.equal(third.filter((message) => message.role !== "system").length, 1);
				assert.ok(!third.some((message) => message.role === "toolResult"));
				assert.equal(boundaries(h).length, 2);
				assert.equal(
					record(requireValue(boundaries(h)[0]).details).reason,
					start === "automatic" ? "threshold" : "explicit",
				);
				assert.equal(record(requireValue(boundaries(h)[1]).details).reason, "threshold");
				assert.match(requireValue(boundaries(h)[1]).summary, /DUMP_HEAD/);
				assert.match(requireValue(boundaries(h)[1]).summary, /DUMP_TAIL/);
				assert.equal(h.faux.state.callCount, 3);
				const last = messageEntry(
					h.sessionManager
						.getBranch()
						.findLast(
							(entry) =>
								entry.type === "message" && entry.message.role === "assistant",
						),
				).message;
				assert.ok(last.role === "assistant");
				assert.equal(last.stopReason, "stop");
			});
		}
	}
}

for (const unavailable of ["unknown usage", "disabled policy"]) {
	await test(`fresh-window fallback skips ${unavailable}`, async (t) => {
		const h = await fixture(t, {
			extension(pi) {
				registerDump(pi, { size: 350_000 });
				pi.on("turn_end", (event, ctx) => {
					if (event.toolResults.some((result) => result.toolName === "dump")) {
						if (unavailable === "unknown usage") {
							t.mock.method(ctx, "getContextUsage", () => ({
								tokens: null,
								contextWindow: 100_000,
								percent: null,
							}));
						} else {
							h.settingsManager.applyOverrides({ compaction: { enabled: false } });
						}
					}
				});
			},
		});
		let third: TranscriptMessages | undefined;
		h.faux.setResponses([
			toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
			toolTurn(fauxToolCall("dump", {})),
			(ctx) => {
				third = ctx.messages;
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Inspect.");
		assert.ok(third);
		assert.ok(
			third.some(
				(message) => message.role === "toolResult" && textOf(message).length > 350_000,
			),
		);
		assert.equal(h.faux.state.callCount, 3);
	});
}

await test("earlier turn-start drafts leave fresh-window compaction Pi-owned", async (t) => {
	let intercepted = 0;
	const h = await fixture(t, {
		extension(pi) {
			registerDump(pi, { size: 350_000 });
			pi.on("session_before_compact", () => {
				intercepted++;
			});
			pi.on("turn_end", (event) =>
				event.toolResults.some((result) => result.toolName === "dump")
					? {
							entries: [
								...event.entries,
								{
									type: "custom_message",
									customType: "coordination",
									content: "NEW_TURN_START_DRAFT",
									display: true,
								},
							],
						}
					: undefined,
			);
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Inspect.");
	assert.equal(intercepted, 1, "the native automatic hook owns this eligible span");
	assert.equal(boundaries(h).length, 2);
	assert.match(JSON.stringify(h.session.messages), /NEW_TURN_START_DRAFT/);
	assert.doesNotMatch(requireValue(boundaries(h)[1]).summary, /NEW_TURN_START_DRAFT/);
	assert.equal(h.faux.state.callCount, 3);
});

for (const start of ["explicit", "automatic", "replaced owner", "omitted owner"]) {
	await test(`automatic chains preserve durable intent (${start})`, async (t) => {
		let editId: string | undefined;
		const h = await fixture(t, {
			extension(pi) {
				registerDump(pi, { size: start === "explicit" ? 350_000 : [600_000, 350_000] });
				pi.on("turn_end", (event) => {
					if (
						(start === "replaced owner" || start === "omitted owner") &&
						boundaries(h).length === 1 &&
						event.toolResults.some((result) => result.toolName === "dump")
					) {
						const owner = h.sessionManager
							.getBranch()
							.find(
								(entry) =>
									entry.type === "message" && entry.message.role === "user",
							);
						editId = h.sessionManager.appendContextEdit(
							requireValue(owner).id,
							start === "omitted owner"
								? null
								: { content: "REPLACED_OWNER_INTENT: no bash." },
						);
					}
				});
			},
		});
		h.faux.setResponses([
			toolTurn(
				start === "explicit"
					? fauxToolCall("new_context", {
							handoff: "EXPLICIT_APPROVED_HANDOFF: continue without bash.",
						})
					: fauxToolCall("dump", {}),
			),
			toolTurn(fauxToolCall("dump", {})),
			...(start === "explicit" ? [toolTurn(fauxToolCall("dump", {}))] : []),
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("ORIGINAL_OWNER_INTENT: inspect without bash.");
		const records = boundaries(h);
		const last = requireValue(records.at(-1)).summary;
		assert.equal(records.length, start === "explicit" ? 3 : 2);
		assert.equal(h.faux.state.callCount, start === "explicit" ? 4 : 3);
		assert.ok(last.length <= 20_000);
		assert.match(last, /Earlier automatic records skipped/);
		assert.ok(last.includes(requireValue(records.at(-2)).id));
		assert.doesNotMatch(last, /Prior automatic recovery text is not nested/);
		if (start === "explicit") {
			assert.match(last, /EXPLICIT_APPROVED_HANDOFF: continue without bash/);
			assert.ok(last.includes(requireValue(records[0]).id));
			assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT/);
		} else if (start === "omitted owner") {
			assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT|carried from an earlier window/);
		} else {
			const owner = h.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "user");
			assert.match(last, /Selected tasks and coordination inputs \(chronological\):/);
			assert.match(
				last,
				/owner input; carried from an earlier window, possibly already handled; not current progress/,
			);
			assert.ok(last.includes(requireValue(owner).timestamp));
			if (start === "replaced owner") {
				assert.match(last, /REPLACED_OWNER_INTENT: no bash/);
				assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT/);
				assert.ok(last.includes(`entry ${requireValue(editId)}`));
			} else {
				assert.match(last, /ORIGINAL_OWNER_INTENT: inspect without bash/);
				assert.ok(last.includes(`entry ${requireValue(owner).id}`));
			}
		}
		const firstDump = h.sessionManager
			.getBranch()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "dump",
			);
		assert.ok(
			!last.includes(requireValue(firstDump).id),
			"older automatic tool evidence is never nested",
		);
	});
}

await test("a short owner follow-up keeps the original request in the next automatic record", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			registerDump(pi, { size: [600_000, 350_000] });
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Stopped before the work was done."),
	]);
	await h.session.prompt("ORIGINAL_OWNER_INTENT: inspect without bash.");
	assert.equal(boundaries(h).length, 2);
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("Done.")]);
	await h.session.prompt("Continue.");
	const records = boundaries(h);
	assert.equal(records.length, 3);
	const last = requireValue(records.at(-1)).summary;
	assert.match(
		last,
		/owner input; carried from an earlier window, possibly already handled; not current progress/,
	);
	assert.match(last, /ORIGINAL_OWNER_INTENT: inspect without bash/);
});

await test("fresh-window truncated answers keep native omit-and-retry recovery", async (t) => {
	const intercepted: Pick<SessionBeforeCompactEvent, "reason" | "willRetry">[] = [];
	const h = await fixture(t, {
		models: [{ id: "official-posthorse", contextWindow: 100_000, maxTokens: 30_000 }],
		extension(pi) {
			registerDump(pi, { size: [40_000, 240_000] });
			pi.on("session_before_compact", (event) => {
				intercepted.push({ reason: event.reason, willRetry: event.willRetry });
			});
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("y".repeat(80_000), { stopReason: "length" }),
		fauxAssistantMessage("RECOVERED"),
	]);
	await h.session.prompt("Inspect.");
	assert.deepEqual(intercepted, [{ reason: "overflow", willRetry: true }]);
	assert.equal(h.faux.state.callCount, 5);
	const last = messageEntry(
		h.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "message" && entry.message.role === "assistant"),
	).message;
	assert.ok(last.role === "assistant");
	assert.equal(last.stopReason, "stop");
	assert.equal(textOf(last), "RECOVERED");
});

await test("earlier redaction drafts defer fallback and never copy unredacted evidence", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			registerDump(pi, { size: 350_000 });
			pi.on("turn_end", (event) => {
				const index = event.toolResults.findIndex((result) => result.toolName === "dump");
				return index < 0
					? undefined
					: {
							entries: [
								...event.entries,
								{
									type: "context_edit",
									targetId: requireValue(event.toolResultEntryIds[index]),
									replacement: {
										content: [{ type: "text", text: "REDACTED" }],
									},
								},
							],
						};
			});
		},
	});
	let third: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			third = ctx.messages;
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Inspect.");
	assert.ok(third);
	assert.equal(boundaries(h).length, 1, "the committed redaction shrinks usage below threshold");
	assert.match(JSON.stringify(third), /REDACTED/);
	assert.doesNotMatch(JSON.stringify(third), /DUMP_HEAD/);
	assert.ok(boundaries(h).every((entry) => !entry.summary.includes("DUMP_HEAD")));
	assert.equal(h.faux.state.callCount, 3);
});

await test("fresh-window threshold after a final answer does not request another response", async (t) => {
	const h = await fixture(t);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Finish in the next window." })),
		fauxAssistantMessage("x".repeat(350_000)),
		fauxAssistantMessage("MUST_NOT_RUN"),
	]);
	await h.session.prompt("Finish.");
	assert.equal(h.faux.state.callCount, 2);
	assert.equal(boundaries(h).length, 2);
	assert.equal(record(requireValue(boundaries(h)[1]).details).reason, "threshold");
});

await test("note publication rejects directory-only symlink targets and traversal through a file", async (t) => {
	const h = await fixture(t);
	const dir = join(h.cwd, ".pi", "notes");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "blocker"), "REGULAR_FILE");
	writeFileSync(join(dir, "protected.md"), "ORIGINAL_BYTES");
	symlinkSync("missing-directory/", join(dir, "directory-link.md"));
	symlinkSync("blocker/../protected.md", join(dir, "file-parent-link.md"));
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", {
				op: "write",
				path: "directory-link.md",
				content: "MUST_NOT_CREATE",
			}),
			fauxToolCall("notes", {
				op: "write",
				path: "file-parent-link.md",
				content: "MUST_NOT_REPLACE",
			}),
			fauxToolCall("new_context", { handoff: "MUST_NOT_COMMIT" }),
		),
		fauxAssistantMessage("Both publication failures reported."),
	]);
	await h.session.prompt("Check malformed note links.");
	const failures = toolResults(h.sessionManager, "notes");
	assert.equal(failures.length, 2);
	assert.ok(failures.every((message) => message.isError));
	assert.equal(existsSync(join(dir, "missing-directory")), false);
	assert.equal(readFileSync(join(dir, "protected.md"), "utf8"), "ORIGINAL_BYTES");
	assert.equal(readFileSync(join(dir, "blocker"), "utf8"), "REGULAR_FILE");
	assert.ok(lstatSync(join(dir, "directory-link.md")).isSymbolicLink());
	assert.ok(lstatSync(join(dir, "file-parent-link.md")).isSymbolicLink());
	assert.equal(boundaries(h).length, 0);
	assert.ok(!readdirSync(dir).some((name) => name.startsWith(".posthorse-")));
});
