import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type FauxResponseFactory,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Tool,
} from "@earendil-works/pi-ai";
import {
	FIXTURE_PNG,
	registerDump,
	reopenedMessages,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import {
	boundaries,
	fixture,
	overflow,
	toolResult,
	evidenceListener,
} from "./official-host-helpers.ts";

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

for (const { reason, asynchronous } of [
	{ reason: "threshold", asynchronous: false },
	{ reason: "overflow", asynchronous: true },
]) {
	await test(`automatic ${reason} retains the effective recent projected tail without duplicating recovery (async=${asynchronous})`, async (t) => {
		let prose: string | undefined;
		let owner: string | undefined;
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
				prose = manager.appendMessage(
					fauxAssistantMessage(`RECENT_ASSISTANT ${"a".repeat(40_000)}`),
				);
				owner = manager.appendMessage({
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
				manager.appendMessage(
					toolTurn({
						...fauxToolCall("read", {}),
						id: "retained-read",
						...(asynchronous ? { async: true } : {}),
					}),
				);
				const result = manager.appendMessage({
					role: "toolResult",
					toolName: "read",
					toolCallId: "retained-read",
					content: [{ type: "text", text: "PRIVATE_UNEDITED_RESULT" }],
					isError: false,
					timestamp: 4,
				});
				manager.appendContextEdit(result, {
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
		assert.equal(boundary.firstKeptEntryId, requireValue(prose));
		assert.equal(boundary.usage, undefined);
		assert.equal(h.faux.state.callCount, reason === "overflow" ? 3 : 2);
		const retained = fresh.filter((message) => message.role !== "system");
		assert.equal(
			requireValue(retained[0]).role,
			"user",
			"retained assistant tail gets a leading user anchor",
		);
		assert.match(
			retained.map(textOf).join("\n"),
			/RECENT_ASSISTANT[\s\S]*RETAINED_OWNER[\s\S]*PROJECTED_RECEIPT[\s\S]*Automatic context rollover recovery record/,
		);
		assert.deepEqual(unpairedToolResults(fresh), []);
		for (const projection of [JSON.stringify(fresh), boundary.summary]) {
			assert.doesNotMatch(projection, /OMITTED_PRIVATE_INPUT|PRIVATE_UNEDITED_RESULT/);
		}
		assert.doesNotMatch(boundary.summary, /RETAINED_OWNER|PROJECTED_RECEIPT|RECENT_ASSISTANT/);
		assert.match(boundary.summary, /DISCARDED_OWNER/);
		assert.match(
			boundary.summary,
			new RegExp(
				`entries ${requireValue(prose)} through .* above are the carried-over recent tail`,
			),
		);
		assert.match(textOf(toolResult(h, "history")), /skipped.*context/i);
		assert.match(textOf(toolResult(h, "history")), /^No history matches/);
		assert.deepEqual(
			reopenedMessages(h.sessionManager),
			JSON.parse(JSON.stringify(h.sessionManager.buildSessionContext().messages)),
		);
		if (reason === "overflow") {
			return;
		}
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
		const repeatedBoundary = requireValue(boundaries(h)[1]);
		assert.equal(repeatedBoundary.firstKeptEntryId, requireValue(owner));
		const repeatedNonSystem = repeated.filter((message) => message.role !== "system");
		assert.ok(
			textOf(repeatedNonSystem[0]).startsWith("RETAINED_OWNER"),
			"when firstKeptEntryId is already a user message, no extra anchor is prepended",
		);
		assert.match(
			repeatedNonSystem.map(textOf).join("\n"),
			/^RETAINED_OWNER[\s\S]*PROJECTED_RECEIPT[\s\S]*Automatic context rollover recovery record/,
		);
		assert.doesNotMatch(repeatedBoundary.summary, /RETAINED_OWNER|PROJECTED_RECEIPT/);
		assert.match(repeatedBoundary.summary, /session root mission[\s\S]*DISCARDED_OWNER/);
	});
}

for (const keepRecentTokens of [0, 30_000]) {
	await test(`automatic retain-none is safe in a small fresh budget (keep=${keepRecentTokens})`, async (t) => {
		const h = await fixture(t, {
			contextWindow: 32_000,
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
					content: `OLD_INPUT ${"o".repeat(128_000)}`,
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
