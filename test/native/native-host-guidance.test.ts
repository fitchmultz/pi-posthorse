import assert from "node:assert/strict";
import { dirname } from "node:path";
import { test } from "node:test";
import {
	createToolSearchExtension,
	type BeforeAgentStartEvent,
	type ContextWithSystemEvent,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	renderSystemMessageUpdate,
	resolveTranscript,
	type AssistantMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { record, requireValue } from "../harness.ts";
import {
	extensionProviderText,
	posthorseBoundaries,
	reminderEntries,
	reopenedMessages,
	resumeFixture,
	rewriteSessionJsonl,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { fixture } from "./native-host-helpers.ts";

for (const mode of ["structured", "custom", "forced-before", "forced-after"] as const) {
	await test(`public Posthorse guidance survives tool additions and rollover (${mode})`, async (t) => {
		const forcePolicy = (event: BeforeAgentStartEvent) => ({
			systemPrompt: `${event.systemPrompt}\n\nOTHER_EXTENSION_POLICY`,
		});
		const h = await fixture(t, {
			systemPrompt: mode === "custom" ? "CUSTOM_PROMPT_POLICY" : undefined,
			extension(pi) {
				pi.registerTool({
					name: "extra",
					label: "Extra",
					description: "Additional fixture tool",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "done" }], details: {} };
					},
				});
				if (mode === "forced-before") {
					pi.on("before_agent_start", forcePolicy);
				}
			},
			...(mode === "forced-after"
				? {
						afterExtension(pi: ExtensionAPI) {
							pi.on("before_agent_start", forcePolicy);
						},
					}
				: {}),
		});
		const captures: TranscriptMessages[] = [];
		const capture = (ctx: TranscriptContext, requestReset = false) => {
			captures.push(structuredClone(ctx.messages));
			return requestReset
				? toolTurn(fauxToolCall("new_context", { handoff: "Checkpoint ready" }))
				: fauxAssistantMessage("done");
		};
		h.session.setActiveToolsByName(["new_context"]);
		h.faux.setResponses([(ctx) => capture(ctx)]);
		await h.session.prompt("First request");
		h.session.setActiveToolsByName(["new_context", "extra"]);
		h.faux.setResponses([(ctx) => capture(ctx)]);
		await h.session.prompt("Use the new tool if needed");
		h.faux.setResponses([(ctx) => capture(ctx, true), (ctx) => capture(ctx)]);
		await h.session.prompt("Continue in a fresh window");
		assert.equal(h.faux.getPendingResponseCount(), 0);
		assert.equal(posthorseBoundaries(h.sessionManager).length, 1);
		for (const messages of captures) {
			const prompt = getCurrentSystemPrompt(messages);
			const guidance = mode.startsWith("forced-")
				? (messages
						.map(textOf)
						.find((text) =>
							text.includes("## Automatic context management (Posthorse)"),
						) ?? "")
				: prompt;
			assert.equal(
				guidance.split("## Automatic context management (Posthorse)").length - 1,
				1,
			);
			assert.match(guidance, /verify live state/);
			assert.match(guidance, /update the note only if it is stale/);
			assert.match(guidance, /Preserve decisions and safety constraints/);
			if (mode.startsWith("forced-")) {
				assert.match(prompt, /OTHER_EXTENSION_POLICY/);
			}
			if (mode === "custom") {
				assert.match(prompt, /CUSTOM_PROMPT_POLICY/);
			}
		}
		if (!mode.startsWith("forced-")) {
			assert.deepEqual(
				requireValue(captures[1])[0],
				requireValue(captures[0])[0],
				"adding a tool must preserve the initial prompt and declarations",
			);
			const initialPrompt = requireValue(requireValue(captures[0])[0]);
			assert.ok(initialPrompt.role === "system");
			assert.match(
				initialPrompt.sections?.["posthorse"] ?? "",
				/Automatic context management/,
			);
			assert.ok(
				requireValue(captures[1])
					.slice(1)
					.some(
						(message) =>
							message.role === "system" &&
							message.toolsAdded?.some((tool) => tool.name === "extra") === true,
					),
			);
		}
		const reopened = reopenedMessages(h.sessionManager);
		assert.deepEqual(
			getCurrentTools(reopened)
				.map((tool) => tool.name)
				.sort(),
			["extra", "new_context"],
		);
		if (mode.startsWith("forced-")) {
			const savedPrompt = getCurrentSystemPrompt(reopened);
			assert.doesNotMatch(
				savedPrompt,
				/OTHER_EXTENSION_POLICY/,
				"run-only forced policy must not replace the saved structured prompt",
			);
			assert.equal(
				savedPrompt.includes("<posthorse>"),
				mode === "forced-after",
				"only a run that seeds guidance before forcing a prompt persists that guidance",
			);
		}
	});
}

await test("the first unforced turn after a forced start seeds guidance for preview and reopen", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			pi.on("before_agent_start", () => ({ systemPrompt: "OPAQUE_FORCED_POLICY" }));
		},
	});
	h.faux.setResponses([
		(ctx) => {
			assert.equal(getCurrentSystemPrompt(ctx.messages), "OPAQUE_FORCED_POLICY");
			return fauxAssistantMessage("Forced turn complete.");
		},
	]);
	await h.session.prompt("Start with a forced prompt.");
	assert.equal(
		getCurrentSystemMessage(reopenedMessages(h.sessionManager))?.sections?.["posthorse"],
		undefined,
	);

	let events: ExtensionAPI["events"] | undefined;
	let startingSection: string | undefined;
	const resumed = await resumeFixture(t, h, {
		afterExtension(pi) {
			events = pi.events;
			pi.on("before_agent_start", (event) => {
				startingSection = event.systemPromptOptions.sections["posthorse"];
			});
		},
	});
	const sections: Record<string, string> = {};
	requireValue(events).emit("system-prompt:preview-sections", {
		ctx: resumed.session.extensionRunner.createCommandContext(),
		sections,
	});
	assert.match(sections["posthorse"] ?? "", /Automatic context management/u);

	resumed.faux.setResponses([fauxAssistantMessage("Unforced turn complete.")]);
	await resumed.session.prompt("Continue with the normal prompt.");
	assert.equal(startingSection, sections["posthorse"]);
	assert.match(
		getCurrentSystemMessage(reopenedMessages(resumed.sessionManager))?.sections?.[
			"posthorse"
		] ?? "",
		/^<posthorse>\n## Automatic context management/u,
	);

	resumed.sessionManager.appendMessage({
		role: "system",
		content: "",
		sections: { posthorse: null },
		timestamp: Date.now(),
	});
	const removed: Record<string, string> = {};
	requireValue(events).emit("system-prompt:preview-sections", {
		ctx: resumed.session.extensionRunner.createCommandContext(),
		sections: removed,
	});
	assert.equal(removed["posthorse"], undefined);
});

await test("preview does not seed a structured Posthorse section into an established legacy session", async (t) => {
	let events: ExtensionAPI["events"] | undefined;
	const h = await fixture(t, {
		seed(manager) {
			manager.appendMessage({
				role: "system",
				content: "",
				sections: { workspace: "Earlier prompt without structured Posthorse guidance." },
				timestamp: Date.now(),
			});
			manager.appendMessage(fauxAssistantMessage("Earlier reply."));
		},
		afterExtension(pi) {
			events = pi.events;
		},
	});
	const sections: Record<string, string> = {};
	requireValue(events).emit("system-prompt:preview-sections", {
		ctx: h.session.extensionRunner.createCommandContext(),
		sections,
	});
	assert.equal(sections["posthorse"], undefined);
});

await test("forcing a prompt before Posthorse preserves guidance for the reopened session", async (t) => {
	let forcePrompt = false;
	const forcedPrompt = "OPAQUE_FORCED_POLICY";
	const h = await fixture(t, {
		extension(pi) {
			pi.on("before_agent_start", () =>
				forcePrompt ? { systemPrompt: forcedPrompt } : undefined,
			);
		},
	});
	h.faux.setResponses([fauxAssistantMessage("Guidance seeded.")]);
	await h.session.prompt("Start without a forced prompt.");
	const seeded = requireValue(
		getCurrentSystemMessage(reopenedMessages(h.sessionManager))?.sections?.["posthorse"],
	);
	assert.match(seeded, /^<posthorse>\n/u);

	forcePrompt = true;
	let forcedRequest = "";
	h.faux.setResponses([
		(ctx) => {
			forcedRequest = getCurrentSystemPrompt(ctx.messages);
			return fauxAssistantMessage("Forced turn complete.");
		},
	]);
	await h.session.prompt("Override the prompt for this turn.");
	assert.equal(forcedRequest, forcedPrompt);

	const resumed = await resumeFixture(t, h);
	const saved = reopenedMessages(resumed.sessionManager);
	let request: TranscriptContext | undefined;
	resumed.faux.setResponses([
		(ctx) => {
			request = structuredClone(ctx);
			return fauxAssistantMessage("Unforced turn complete.");
		},
	]);
	await resumed.session.prompt("Continue with the normal prompt.");
	const context = requireValue(request);
	assert.ok(
		!saved.some(
			(message) => message.role === "system" && message.sections?.["posthorse"] === null,
		),
		"forcing a prompt must not persist a Posthorse removal",
	);
	assert.equal(getCurrentSystemMessage(saved)?.sections?.["posthorse"], seeded);

	const [collapsed] = resolveTranscript(context, false).messages;
	assert.ok(collapsed?.role === "system");
	assert.equal(collapsed.sections?.["posthorse"], seeded);

	const [leading, ...tail] = resolveTranscript(context, true).messages;
	assert.ok(leading?.role === "system");
	assert.equal(leading.sections?.["posthorse"], seeded);
	for (const message of tail) {
		if (message.role === "system") {
			assert.doesNotMatch(
				renderSystemMessageUpdate(message),
				/Removed system prompt section "posthorse"/u,
			);
		}
	}
});

for (const mode of ["unforced", "forced", "forced-user-to-custom"] as const) {
	await test(`idle custom wakeup gets current request-local guidance (${mode})`, async (t) => {
		let api: ExtensionAPI | undefined;
		let projected: ContextWithSystemEvent["messages"] | undefined;
		let forcePrompt = mode === "forced-user-to-custom";
		const startTypes: BeforeAgentStartEvent["messageType"][] = [];
		const h = await fixture(t, {
			systemPrompt: "CUSTOM_RUN_POLICY",
			extension(pi) {
				api = pi;
				pi.on("before_agent_start", (event) => {
					startTypes.push(event.messageType);
					return forcePrompt ? { systemPrompt: "OPAQUE_FORCED_POLICY" } : undefined;
				});
			},
			afterExtension(pi) {
				pi.on("context_with_system", (event) => {
					projected = structuredClone(event.messages);
				});
			},
		});
		h.faux.setResponses([fauxAssistantMessage("First run completed.")]);
		await h.session.prompt("Initial owner request.");
		forcePrompt = mode === "forced";
		h.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
		let request: TranscriptMessages | undefined;
		h.faux.setResponses([
			(ctx) => {
				request = structuredClone(ctx.messages);
				return fauxAssistantMessage("Custom run completed.");
			},
		]);
		const content = "BACKGROUND_COMPLETION: inspect current state.";
		requireValue(api).sendMessage(
			{ customType: "background-completion", content, display: true },
			{ triggerTurn: true },
		);
		await h.session.waitForIdle();
		assert.ok(request);
		assert.ok(projected);
		assert.equal(h.faux.state.callCount, 2);
		assert.deepEqual(startTypes, ["user", "custom"]);
		const forced = forcePrompt;
		const local = projected.filter(
			(message) => "customType" in message && message.customType === "posthorse-guidance",
		);
		assert.equal(local.length, forced ? 1 : 0);
		const prompt = getCurrentSystemPrompt(request);
		const guidance = forced ? textOf(local[0]) : prompt;
		assert.match(guidance, /Configured context capacity: 100,000 tokens/);
		assert.match(guidance, /rollover line is 68,001 tokens used/);
		assert.doesNotMatch(guidance, /83,617/);
		assert.equal(
			[prompt, ...request.filter((message) => message.role !== "system").map(textOf)]
				.join("\n")
				.split("## Automatic context management (Posthorse)").length - 1,
			1,
		);
		if (forced) {
			assert.equal(prompt, "OPAQUE_FORCED_POLICY");
			const guidanceMessage = requireValue(local[0]);
			assert.ok("display" in guidanceMessage);
			assert.equal(guidanceMessage.display, false);
			assert.deepEqual(record(guidanceMessage)["origin"], {
				kind: "extension",
				name: "posthorse",
			});
			const expected = extensionProviderText(guidance, "posthorse");
			assert.equal(request.filter((message) => textOf(message) === expected).length, 1);
		} else {
			assert.match(prompt, /CUSTOM_RUN_POLICY/);
			assert.doesNotMatch(prompt, /OPAQUE_FORCED_POLICY/);
			const posthorseSystems = request.filter(
				(message) =>
					message.role === "system" &&
					typeof message.sections?.["posthorse"] === "string",
			);
			assert.equal(posthorseSystems.length, 2);
			const leadingSystem = requireValue(posthorseSystems[0]);
			const updateSystem = requireValue(posthorseSystems[1]);
			assert.ok(leadingSystem.role === "system" && updateSystem.role === "system");
			assert.equal(leadingSystem, request[0]);
			assert.match(
				leadingSystem.sections?.["posthorse"] ?? "",
				/rollover line is 83,617 tokens used/,
				"the leading system prompt keeps its original window guidance",
			);
			assert.match(
				updateSystem.sections?.["posthorse"] ?? "",
				/rollover line is 68,001 tokens used/,
				"the reserve change arrives as a mid-conversation system update",
			);
		}
		assert.equal(
			request.filter((message) => textOf(message) === extensionProviderText(content)).length,
			1,
		);
		const saved = h.sessionManager.getBranch();
		assert.equal(
			saved.filter(
				(entry) => "customType" in entry && entry.customType === "background-completion",
			).length,
			1,
		);
		assert.equal(
			saved.filter(
				(entry) => "customType" in entry && entry.customType === "posthorse-guidance",
			).length,
			0,
		);
	});
}

await test("window guidance stays byte-identical across restarts and updates until a fresh window", async (t) => {
	const initial = await fixture(t);
	const capturedInitial: TranscriptMessages[] = [];
	initial.faux.setResponses([
		(ctx) => {
			capturedInitial.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Turn one.");
		},
		(ctx) => {
			capturedInitial.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Turn two.");
		},
	]);
	await initial.session.prompt("First prompt.");
	await initial.session.prompt("Second prompt in same window.");
	assert.equal(capturedInitial.length, 2);
	const savedEntries = initial.sessionManager
		.getBranch()
		.filter(
			(entry) => entry.type === "custom" && entry.customType === "posthorse-window-guidance",
		);
	assert.equal(savedEntries.length, 1, "persisted once per window budget, not on every request");

	const sessionFile = requireValue(initial.sessionManager.getSessionFile());
	const legacyBody =
		"## Automatic context management (Posthorse)\nSaved guidance from an earlier release in this window.";
	rewriteSessionJsonl(dirname(initial.cwd), sessionFile, (entry) =>
		entry["type"] === "custom" && entry["customType"] === "posthorse-window-guidance"
			? { ...entry, data: { ...record(entry["data"]), text: legacyBody } }
			: entry,
	);
	const resumed = await resumeFixture(t, initial);
	const capturedResumed: TranscriptMessages[] = [];
	resumed.faux.setResponses([
		(ctx) => {
			capturedResumed.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Still in legacy window.");
		},
	]);
	await resumed.session.prompt("Continue after update and restart.");
	resumed.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
	let switchedPrompt = "";
	resumed.faux.setResponses([
		(ctx) => {
			switchedPrompt = getCurrentSystemPrompt(ctx.messages);
			return fauxAssistantMessage("Different budget.");
		},
	]);
	await resumed.session.prompt("Check different reserve.");
	assert.match(switchedPrompt, /rollover line is 68,001 tokens used/u);
	resumed.settingsManager.applyOverrides({ compaction: { reserveTokens: 16_384 } });
	resumed.faux.setResponses([
		(ctx) => {
			capturedResumed.push(structuredClone(ctx.messages));
			return toolTurn(fauxToolCall("new_context", { handoff: "Start fresh window." }));
		},
		(ctx) => {
			capturedResumed.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Fresh window.");
		},
	]);
	await resumed.session.prompt("Back on initial budget, then reset.");

	const expectedSection = `<posthorse>\n${legacyBody}\n</posthorse>`;
	const firstResumedHead = requireValue(requireValue(capturedResumed[0])[0]);
	const returnedBudgetHead = requireValue(requireValue(capturedResumed[1])[0]);
	const postResetHead = requireValue(requireValue(capturedResumed[2])[0]);
	assert.ok(firstResumedHead.role === "system");
	assert.ok(returnedBudgetHead.role === "system");
	assert.ok(postResetHead.role === "system");
	assert.equal(firstResumedHead.sections?.["posthorse"], expectedSection);
	assert.equal(
		returnedBudgetHead.sections?.["posthorse"],
		expectedSection,
		"switching budgets and back reuses the window's saved guidance for that budget",
	);
	assert.notEqual(postResetHead.sections?.["posthorse"], expectedSection);
	assert.match(
		postResetHead.sections?.["posthorse"] ?? "",
		/rollover line is 83,617 tokens used/u,
	);
});

await test("guidance omits undeclared context tools and stays locked when tools activate mid-window", async (t) => {
	const h = await fixture(t);
	h.session.setActiveToolsByName(["notes", "history"]);
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			h.session.setActiveToolsByName([
				"notes",
				"history",
				"new_context",
				"get_context_remaining",
			]);
			return toolTurn(fauxToolCall("notes", { op: "list" }));
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return toolTurn(fauxToolCall("new_context", { handoff: "Tools are now active." }));
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Run with deferred context tools, then activate them.");
	assert.equal(requests.length, 3);
	const head0 = requireValue(requireValue(requests[0])[0]);
	const head1 = requireValue(requireValue(requests[1])[0]);
	const head2 = requireValue(requireValue(requests[2])[0]);
	assert.ok(head0.role === "system" && head1.role === "system" && head2.role === "system");
	const initialSection = head0.sections?.["posthorse"] ?? "";
	assert.doesNotMatch(initialSection, /\bnew_context\b/u);
	assert.doesNotMatch(initialSection, /\bget_context_remaining\b/u);
	assert.match(
		initialSection,
		/Do not guess capacity or remaining space from response-token or reasoning limits\. If usage is unknown, report it as unknown\./u,
	);
	assert.deepEqual(
		head1,
		head0,
		"activating tools mid-window must not rewrite the leading system message",
	);
	assert.ok(
		requireValue(requests[1])
			.slice(1)
			.some(
				(msg) =>
					msg.role === "system" &&
					msg.toolsAdded?.some((tool) => tool.name === "new_context") === true,
			),
	);
	const freshSection = head2.sections?.["posthorse"] ?? "";
	assert.match(freshSection, /new_context is an optional clean reset\./u);
	assert.match(freshSection, /call get_context_remaining\./u);

	for (const options of [{ enabled: false }, { contextWindow: 8192 }] as const) {
		const sub = await fixture(t, options);
		sub.session.setActiveToolsByName(["notes", "get_context_remaining"]);
		let prompt = "";
		sub.faux.setResponses([
			(ctx) => {
				prompt = getCurrentSystemPrompt(ctx.messages);
				return fauxAssistantMessage("Checked.");
			},
		]);
		await sub.session.prompt("Check guidance without new_context.");
		assert.doesNotMatch(prompt, /\bnew_context\b/u);
		assert.match(prompt, /call get_context_remaining\./u);
	}
});

await test("cold prompt preview matches turn one and names deferred rollover tools", async (t) => {
	const earlyContextSections: Array<string | undefined> = [];
	const beforeAgentStartSections: Array<string | undefined> = [];
	const beforeAgentStartPrompts: string[] = [];
	let eventBus: ExtensionAPI["events"] | undefined;
	const h = await fixture(t, {
		extension(pi) {
			pi.on("context_with_system", (event) => {
				const lead = event.messages.find((msg) => msg.role === "system");
				earlyContextSections.push(
					lead?.role === "system"
						? (lead.sections?.["posthorse"] ?? undefined)
						: undefined,
				);
			});
			return createToolSearchExtension()(pi);
		},
		afterExtension(pi) {
			eventBus = pi.events;
			pi.on("before_agent_start", (event) => {
				beforeAgentStartSections.push(event.systemPromptOptions.sections["posthorse"]);
				beforeAgentStartPrompts.push(event.systemPrompt);
			});
		},
	});
	for (const ext of h.resourceLoader.getExtensions().extensions) {
		for (const item of ext.tools.values()) {
			if (
				item.definition.name === "new_context" ||
				item.definition.name === "get_context_remaining"
			) {
				item.definition.exposure = "deferred";
			}
		}
	}
	h.resourceLoader.getExtensions().runtime.refreshTools();
	h.session.setActiveToolsByName(["notes", "history", "tool_search"]);
	assert.equal(h.session.getActiveToolNames().includes("new_context"), false);
	assert.equal(h.session.getActiveToolNames().includes("get_context_remaining"), false);

	const previewCtx = h.session.extensionRunner.createCommandContext();
	const events = requireValue(eventBus);
	const sections: Record<string, string> = {};
	const journalBeforePreview = structuredClone(h.sessionManager.getEntries());
	events.emit("system-prompt:preview-sections", { ctx: previewCtx, sections });
	assert.deepEqual(h.sessionManager.getEntries(), journalBeforePreview);
	assert.equal(beforeAgentStartSections.length, 0);
	const preview = requireValue(sections["posthorse"]);
	assert.match(preview, /new_context \(deferred\) is an optional clean reset\./u);
	assert.match(preview, /call get_context_remaining \(deferred\)\./u);
	const preset = { posthorse: "supplied already" };
	events.emit("system-prompt:preview-sections", { ctx: previewCtx, sections: preset });
	assert.equal(preset.posthorse, "supplied already");

	const deliveredHeads: Array<string | undefined> = [];
	h.faux.setResponses([
		(ctx) => {
			const head = requireValue(ctx.messages[0]);
			assert.equal(head.role, "system");
			deliveredHeads.push(head.sections?.["posthorse"] ?? undefined);
			// Mid-window activation via tool_search must not mutate the locked leading section.
			h.session.setActiveToolsByName(["notes", "history", "tool_search", "new_context"]);
			return fauxAssistantMessage("Turn 1 complete.");
		},
		(ctx) => {
			const head = requireValue(ctx.messages[0]);
			assert.equal(head.role, "system");
			deliveredHeads.push(head.sections?.["posthorse"] ?? undefined);
			return fauxAssistantMessage("Turn 2 complete.");
		},
	]);
	await h.session.prompt("First turn with deferred rollover tools.");
	await h.session.prompt("Second turn after new_context became active.");

	assert.equal(beforeAgentStartSections.length, 2);
	assert.equal(beforeAgentStartSections[0], preview);
	assert.equal(beforeAgentStartSections[1], preview);
	assert.equal(deliveredHeads[0], `<posthorse>\n${preview}\n</posthorse>`);
	assert.deepEqual(earlyContextSections, deliveredHeads);
	for (const prompt of beforeAgentStartPrompts) {
		assert.match(prompt, /<posthorse>\n## Automatic context management \(Posthorse\)/u);
	}
	assert.equal(
		deliveredHeads[1],
		deliveredHeads[0],
		"mid-window activation of a deferred tool preserves the leading <posthorse> prompt cache prefix",
	);
});

await test("unrelated workspace patches preserve rollover guidance in preview and requests", async (t) => {
	let workspace = "initial";
	let eventBus: ExtensionAPI["events"] | undefined;
	const h = await fixture(t, {
		afterExtension(pi) {
			eventBus = pi.events;
			pi.on("before_agent_start", (event) => {
				Reflect.set(event.systemPromptOptions.sections, "workspace", workspace);
			});
		},
	});
	for (const nextWorkspace of ["initial", "changed workspace"]) {
		workspace = nextWorkspace;
		const ctx = h.session.extensionRunner.createCommandContext();
		const sections: Record<string, string> = {};
		requireValue(eventBus).emit("system-prompt:preview-sections", { ctx, sections });
		assert.match(sections["posthorse"] ?? "", /Automatic context management/u);
		h.faux.setResponses([
			(request) => {
				const prompt = getCurrentSystemPrompt(request.messages);
				assert.match(prompt, /Automatic context management/u);
				assert.ok(prompt.includes(workspace));
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt(`Turn ${workspace}`);
	}
});

await test("non-provider-summary sessions keep prompt prefixes append-only across reminder updates and 272K/500K model switches", async (t) => {
	const models = [
		{ id: "gpt-272k", contextWindow: 272_000, maxTokens: 1000 },
		{ id: "gpt-500k", contextWindow: 500_000, maxTokens: 1000 },
	];
	const h = await fixture(t, { models, reserveTokens: 16_384 });
	const requests: TranscriptMessages[] = [];
	const recordRequest = (response: AssistantMessage) => (ctx: TranscriptContext) => {
		requests.push(structuredClone(ctx.messages));
		return response;
	};
	// 272,000 - 16,384 = 255,616 usable; line at 255,617; reminder band starts at 230,056.
	h.faux.setResponses([
		recordRequest(toolTurn(fauxToolCall("get_context_remaining", {}))),
		recordRequest(fauxAssistantMessage("Handled 272K reminder.")),
	]);
	await h.session.prompt("p".repeat(960_000));
	assert.equal(requests.length, 2);
	assert.equal(reminderEntries(h.sessionManager).length, 1);
	assert.match(JSON.stringify(requests[1]), /Routine task-note update\./);

	await h.session.setModel(requireValue(h.faux.getModel("gpt-500k")));
	h.faux.setResponses([recordRequest(fauxAssistantMessage("First 500K reply."))]);
	await h.session.prompt("Continue on 500K.");
	h.faux.setResponses([recordRequest(fauxAssistantMessage("Second 500K reply."))]);
	await h.session.prompt("Stay on 500K.");

	await h.session.setModel(requireValue(h.faux.getModel("gpt-272k")));
	h.faux.setResponses([recordRequest(fauxAssistantMessage("Back on 272K."))]);
	await h.session.prompt("Return to 272K.");

	assert.equal(requests.length, 5);
	const [req0, req1, req2, req3, req4] = requests;
	assert.ok(req0 && req1 && req2 && req3 && req4);
	assert.deepEqual(req1.slice(0, req0.length), req0, "turn 2 extends turn 1");
	assert.deepEqual(
		req2.slice(0, req1.length),
		req1,
		"switching 272K -> 500K preserves the leading system prompt and already-sent 272K reminder",
	);
	assert.deepEqual(
		req3.slice(0, req2.length),
		req2,
		"staying on 500K keeps the mid-conversation guidance update anchored in place",
	);
	assert.deepEqual(
		req4.slice(0, req3.length),
		req3,
		"switching back 500K -> 272K appends a new system update without mutating earlier messages",
	);
	assert.match(getCurrentSystemPrompt(req0), /Configured context capacity: 272,000 tokens/);
	assert.match(getCurrentSystemPrompt(req2), /Configured context capacity: 500,000 tokens/);
	assert.match(getCurrentSystemPrompt(req3), /Configured context capacity: 500,000 tokens/);
	assert.match(getCurrentSystemPrompt(req4), /Configured context capacity: 272,000 tokens/);
	assert.doesNotMatch(getCurrentSystemPrompt(req4), /500,000 tokens/);

	const resumed = await resumeFixture(t, h, { models, reserveTokens: 16_384 });
	await resumed.session.setModel(requireValue(resumed.faux.getModel("gpt-272k")));
	let resumedRequest: TranscriptMessages | undefined;
	resumed.faux.setResponses([
		(ctx) => {
			resumedRequest = structuredClone(ctx.messages);
			return toolTurn(
				fauxToolCall("new_context", { handoff: "Start fresh after switches." }),
			);
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Fresh window.");
		},
	]);
	await resumed.session.prompt("Continue after restart, then reset.");
	assert.ok(resumedRequest !== undefined);
	assert.deepEqual(
		JSON.parse(JSON.stringify(resumedRequest.slice(0, req4.length))),
		JSON.parse(JSON.stringify(req4)),
		"resuming from disk replays the exact prefix and anchored guidance updates",
	);
	const postReset = requireValue(requests[5]);
	const resetHead = requireValue(postReset[0]);
	assert.ok(resetHead.role === "system");
	assert.match(
		resetHead.sections?.["posthorse"] ?? "",
		/Configured context capacity: 272,000 tokens/,
	);
	assert.equal(
		postReset.filter(
			(message) =>
				message.role === "system" && typeof message.sections?.["posthorse"] === "string",
		).length,
		1,
		"a fresh window starts with only the leading guidance section and no prior mid-window updates",
	);
});
