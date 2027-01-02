import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
} from "@earendil-works/pi-ai";
import {
	extensionProviderText,
	reopenedMessages,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import { boundaries, fixture, toolResult } from "./official-host-helpers.ts";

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

await test("explicit handoff admission counts the real prompt and active tool schemas", async (t) => {
	let guidance = "";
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
				guidance = textOf(
					event.messages.find(
						(message) =>
							message.role === "custom" &&
							message.customType === "posthorse-guidance",
					),
				);
				assert.match(guidance, /^## Automatic context management \(Posthorse\)/u);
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
	const expectedGuidance = extensionProviderText(guidance, "posthorse");
	assert.equal(fresh.filter((message) => textOf(message) === expectedGuidance).length, 1);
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
