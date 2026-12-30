import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type FauxResponseFactory,
	type Tool,
} from "@earendil-works/pi-ai";
import {
	FIXTURE_PNG,
	forkFixture,
	lastToolResult,
	messageEntry,
	registerDump,
	reopenedMessages,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import {
	boundaries,
	evidenceListener,
	fixture,
	overflow,
	toolResult,
} from "./official-host-helpers.ts";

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
			record(h.sessionManager.getEntry(boundary.firstKeptEntryId))["customType"],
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
	assert.equal(record(requireValue(boundaries(h)[0]).details)["reason"], "threshold");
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
	assert.equal(evidence.requests[0]?.["sessionId"], h.sessionManager.getSessionId());
	assert.equal(evidence.requests[0]["cwd"], h.cwd);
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
	assert.equal(record(requireValue(boundaries(h)[0]).details)["reason"], "threshold");
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.deepEqual(unpairedToolResults(request), [], "tool results follow their calls");
		const patch = request.findIndex(
			(message) => message.role === "system" && message.sections?.["patch"] !== undefined,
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
					sections["delegation_role"] = "A parent agent assigned this work.";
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
		assert.equal(record(boundary.details)["reason"], reason);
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
			record(h.sessionManager.getEntry(requireValue(boundaries(h)[0]).firstKeptEntryId))[
				"customType"
			],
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
	assert.equal(record(boundary.details)["reason"], "threshold");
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
		assert.equal(record(boundary.details)["reason"], "threshold");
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
	assert.equal(record(reminder.details)["windowId"], current.id);
	assert.notEqual(record(reminder.details)["windowId"], oldWindow);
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
	assert.equal(record(requireValue(boundaries(h)[0]).details)["reason"], "overflow");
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
