import assert from "node:assert/strict";
import { test } from "node:test";
import {
	estimateTokens,
	SessionManager,
	type ExtensionAPI,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { freshWindowTokens, policySnapshot } from "../../src/budget.ts";
import { POSTHORSE_SOFT_REMINDER_TEXT } from "../../src/core-contracts.ts";
import { isCallable, record, requireValue } from "../harness.ts";
import {
	FIXTURE_PNG,
	posthorseBoundaries,
	registerDump,
	reminderEntries,
	textOf,
	toolTurn,
} from "../host-helpers.ts";
import { fixture } from "./native-host-helpers.ts";
import { overflow } from "./official-host-helpers.ts";

const CHANNEL = "pi-posthorse:steering-budget";

function activeToolCost(pi: ExtensionAPI): number {
	const active = new Set(pi.getActiveTools());
	const toolsAdded = pi
		.getAllTools()
		.filter((tool) => active.has(tool.name))
		.map(({ name, description, parameters }) => ({ name, description, parameters }));
	return estimateTokens({ role: "system", content: "", toolsAdded, timestamp: 0 });
}

function handoffCost(summary: string): number {
	return estimateTokens({ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 });
}

function draftMatcher(signal: unknown) {
	const payload = record(signal);
	const matches = payload["matches"];
	assert.ok(isCallable(matches));
	assert.equal(Object.getOwnPropertyDescriptor(payload, "matches")?.enumerable, false);
	assert.deepEqual(structuredClone(payload), { ...payload });
	return matches;
}

for (const revision of [
	"kept",
	"replaced",
	"withdrawn",
	"restored",
	"unpriced withdrawal",
] as const) {
	await test(`a prepared steering decision identifies its draft after later handlers (${revision})`, async (t) => {
		const signals: unknown[] = [];
		const handoff = "Continue with the child reports.";
		const replacement = "Use the updated report order.";
		const original = "Inspect the first report.";
		const unpriced = revision === "unpriced withdrawal";
		const withdrawn = revision === "withdrawn" || unpriced;
		const { cwd, session, faux, sessionManager } = await fixture(t, {
			...(unpriced ? { getPolicy: () => ({ enabled: false, reserveTokens: -1 }) } : {}),
			extension(pi) {
				pi.events.on(CHANNEL, (payload) => {
					signals.push(payload);
				});
			},
			afterExtension(pi) {
				pi.on("turn_end", (event) => {
					const draft = event.entries.find((entry) => entry.type === "compaction");
					if (draft === undefined) {
						return;
					}
					const metadata = { type: "custom" as const, customType: "observed-boundary" };
					if (withdrawn) {
						return { entries: [metadata] };
					}
					if (revision === "kept") {
						return { entries: [...event.entries, metadata] };
					}
					return { entries: [{ ...draft, summary: replacement }, metadata] };
				});
				pi.on("turn_end", (event) => {
					if (revision !== "restored") {
						return;
					}
					const draft = event.entries.find((entry) => entry.type === "compaction");
					return draft === undefined
						? undefined
						: { entries: [{ ...draft, summary: handoff }] };
				});
			},
		});
		const ready = record(signals[0]);
		const owns = ready["owns"];
		assert.ok(isCallable(owns));
		const clonedManager = SessionManager.inMemory(cwd, undefined, [
			requireValue(sessionManager.getHeader()),
		]);
		assert.equal(clonedManager.getSessionId(), sessionManager.getSessionId());
		assert.equal(owns(sessionManager), true);
		assert.equal(owns(clonedManager), false);
		assert.equal(Object.getOwnPropertyDescriptor(ready, "owns")?.enumerable, false);
		const publishedSummary = revision === "replaced" ? replacement : handoff;
		const finalSummary = withdrawn ? undefined : publishedSummary;
		faux.setResponses([
			toolTurn(fauxToolCall("new_context", { handoff })),
			({ messages }) => {
				assert.ok(
					messages.some((message) => textOf(message).includes(finalSummary ?? original)),
				);
				return fauxAssistantMessage("Done.");
			},
		]);
		await session.prompt(original);
		assert.equal(faux.state.callCount, 2);
		const [committed] = posthorseBoundaries(sessionManager);
		assert.equal(committed?.summary, finalSummary);
		const payload = record(signals[1]);
		const { messageEntryId } = payload;
		assert.equal(typeof payload["remainingTokens"] === "number", !unpriced);
		assert.equal(typeof messageEntryId, "string");
		const source = sessionManager.getEntry(String(messageEntryId));
		assert.equal(source?.type, "message");
		assert.equal(source.message.role, "assistant");
		assert.equal(Object.getOwnPropertyDescriptor(payload, "messageEntryId")?.enumerable, false);
		const matches = draftMatcher(signals[1]);
		assert.equal(matches(handoff, null), true);
		assert.equal(matches(replacement, null), false);
		assert.equal(
			committed !== undefined &&
				matches(
					committed.summary,
					committed.firstKeptEntryId === committed.id ? null : committed.firstKeptEntryId,
				),
			revision === "kept" || revision === "restored",
		);
	});
}

for (const projection of ["metadata", "redaction", "addition"] as const) {
	await test(`turn-end pricing borrows the earlier draft preview only during publication (${projection})`, async (t) => {
		const redacted = projection === "redaction";
		const appended = projection === "addition";
		let preEditTokens: number | null | undefined;
		let nextTokens: number | null | undefined;
		let suppliedReminder = false;
		let suppliedReceipt = false;
		let suppliedPreview = false;
		let expiredPreview: unknown;
		const { session, faux, sessionManager } = await fixture(t, {
			contextWindow: 200_000,
			reserveTokens: 64_000,
			keepRecentTokens: 30_000,
			extension(pi) {
				registerDump(pi, { size: 520_000 });
				pi.events.on(CHANNEL, (signal) => {
					const payload = record(signal);
					if (payload["type"] !== "turn_end" || suppliedPreview) {
						return;
					}
					const withPreview = payload["withPreview"];
					if (isCallable(withPreview)) {
						expiredPreview = withPreview;
						assert.equal(
							Object.getOwnPropertyDescriptor(payload, "withPreview")?.enumerable,
							false,
						);
						withPreview((event: TurnEndEvent) => {
							assert.equal(event.messageEntryId, payload["messageEntryId"]);
							suppliedPreview = event.context.contextMessages.some((message) =>
								textOf(message).includes(
									redacted ? "REDACTED" : "Appended context",
								),
							);
						});
					}
				});
				pi.on("turn_end", (event, ctx) => {
					const dump = event.toolResults.findIndex(
						(result) => result.toolName === "dump",
					);
					if (dump < 0) {
						return;
					}
					preEditTokens = ctx.getContextUsage()?.tokens;
					const entries = [
						...event.entries,
						{ type: "custom" as const, customType: "receipt-observed" },
					];
					if (redacted) {
						entries.push({
							type: "context_edit",
							targetId: requireValue(event.toolResultEntryIds[dump]),
							replacement: { content: [{ type: "text", text: "REDACTED" }] },
						});
					} else if (appended) {
						entries.push({
							type: "custom_message",
							customType: "context-addition",
							content: "Appended context",
							display: false,
						});
					}
					return { entries };
				});
			},
		});
		faux.setResponses([
			toolTurn(fauxToolCall("dump", {})),
			({ messages }) => {
				nextTokens = session.getContextUsage()?.tokens;
				suppliedReminder = messages.some((message) =>
					textOf(message).includes(POSTHORSE_SOFT_REMINDER_TEXT),
				);
				suppliedReceipt = messages.some(
					(message) =>
						message.role === "toolResult" &&
						textOf(message).includes(redacted ? "REDACTED" : "DUMP_TAIL"),
				);
				return fauxAssistantMessage("Done.");
			},
		]);
		await session.prompt("Inspect the dump.");
		assert.equal(faux.state.callCount, 2);
		assert.equal(posthorseBoundaries(sessionManager).length, 0);
		assert.ok(typeof preEditTokens === "number" && preEditTokens >= 122_401);
		assert.ok(preEditTokens < 136_001);
		assert.ok(typeof nextTokens === "number");
		assert.equal(nextTokens < 122_401, redacted);
		assert.ok(suppliedReceipt);
		assert.equal(suppliedReminder, !redacted);
		assert.equal(reminderEntries(sessionManager).length, redacted ? 0 : 1);
		assert.equal(suppliedPreview, projection !== "metadata");
		assert.equal(isCallable(expiredPreview), projection !== "metadata");
		if (projection !== "metadata") {
			assert.ok(isCallable(expiredPreview));
			expiredPreview(() => {
				assert.fail("the producer must release the preview after notification");
			});
		}
	});
}

await test("an explicit reset after native compaction announces the retain-none room before steering", async (t) => {
	const signals: unknown[] = [];
	const policy = { enabled: true, reserveTokens: 64_000, keepRecentTokens: 30_000 };
	const handoff = "Inspect the outstanding child reports and continue the original task.";
	const queued = "Already queued input. ".repeat(1_000);
	const precedingDraft = "Preceding turn-end draft. ".repeat(100);
	let nativeCompactions = 0;
	let oldTokens: number | null | undefined;
	let freshRoom: number | undefined;
	const { session, faux, sessionManager } = await fixture(t, {
		...policy,
		contextWindow: 200_000,
		getPolicy: () => policy,
		extension(pi) {
			pi.events.on(CHANNEL, (payload) => {
				signals.push(payload);
			});
			registerDump(pi, { size: 620_000 });
			pi.on("session_compact", () => {
				nativeCompactions++;
			});
			pi.on("tool_result", ({ toolName }) => {
				if (toolName === "new_context") {
					pi.sendMessage(
						{ customType: "pending-fixture", content: queued, display: false },
						{ deliverAs: "steer" },
					);
				}
			});
			pi.on("turn_end", (event, ctx) => {
				if (!event.toolResults.some((result) => result.toolName === "new_context")) {
					return;
				}
				const dump = event.toolResults.findIndex((result) => result.toolName === "dump");
				oldTokens = ctx.getContextUsage()?.tokens;
				assert.equal(event.context.pendingMessages.length, 1);
				freshRoom =
					freshWindowTokens(
						policySnapshot(ctx, () => policy),
						activeToolCost(pi),
						{
							pendingMessages: event.context.pendingMessages,
						},
					).operational - handoffCost(handoff);
				return {
					entries: [
						...event.entries,
						{
							type: "context_edit",
							targetId: requireValue(event.toolResultEntryIds[dump]),
							replacement: { content: [{ type: "text", text: "REDACTED" }] },
						},
						{
							type: "custom_message",
							customType: "preceding-fixture",
							content: precedingDraft,
							display: false,
						},
					],
				};
			});
		},
	});
	const sessionId = sessionManager.getSessionId();
	faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {}), fauxToolCall("new_context", { handoff })),
		({ messages }) => {
			assert.ok(messages.some((message) => textOf(message).includes(queued)));
			assert.ok(!messages.some((message) => textOf(message).includes(precedingDraft)));
			assert.ok(!messages.some((message) => message.role === "toolResult"));
			assert.equal(signals.length, 3);
			return fauxAssistantMessage("Done.");
		},
	]);
	await session.prompt("Inspect the two outputs.");
	assert.equal(faux.state.callCount, 3);
	assert.equal(nativeCompactions, 1);
	assert.ok(typeof oldTokens === "number" && oldTokens > 136_001);
	assert.ok(typeof freshRoom === "number" && freshRoom > 120_000);
	const boundaries = posthorseBoundaries(sessionManager);
	assert.deepEqual(
		boundaries.map((boundary) => record(boundary.details)["reason"]),
		["threshold", "explicit"],
	);
	assert.equal(requireValue(boundaries[1]).summary, handoff);
	assert.ok(sessionManager.getBranch().some((entry) => entry.type === "context_edit"));
	assert.ok(
		sessionManager
			.getBranch()
			.some((entry) => entry.type === "custom_message" && entry.content === precedingDraft),
	);
	assert.deepEqual(signals, [
		{ type: "ready", sessionId },
		{ type: "turn_end", sessionId },
		{ type: "turn_end", sessionId, boundary: "explicit", remainingTokens: freshRoom },
		{ type: "turn_end", sessionId },
	]);
});

for (const outcome of ["deferred", "unknown room"] as const) {
	await test(`an explicit request distinguishes ${outcome} from a measured draft`, async (t) => {
		const deferred = outcome === "deferred";
		const handoff = deferred ? "x".repeat(20_000) : "Continue.";
		const queued = "Queued owner input. ".repeat(4_000);
		const original = "Inspect the original input.";
		const signals: unknown[] = [];
		const { session, faux, sessionManager } = await fixture(t, {
			contextWindow: 30_000,
			enabled: false,
			...(deferred ? {} : { getPolicy: () => ({ enabled: false, reserveTokens: -1 }) }),
			extension(pi) {
				pi.events.on(CHANNEL, (payload) => {
					signals.push(payload);
				});
				pi.on("tool_result", ({ toolName }) => {
					if (deferred && toolName === "new_context") {
						pi.sendMessage(
							{ customType: "pending-fixture", content: queued, display: false },
							{ deliverAs: "steer" },
						);
					}
				});
			},
		});
		const sessionId = sessionManager.getSessionId();
		faux.setResponses([
			toolTurn(fauxToolCall("new_context", { handoff })),
			({ messages }) => {
				assert.equal(
					messages.some((message) => textOf(message).includes(original)),
					deferred,
				);
				assert.equal(
					messages.some((message) => textOf(message).includes(queued)),
					deferred,
				);
				assert.equal(
					messages.some((message) =>
						textOf(message).includes("Posthorse reset deferred:"),
					),
					deferred,
				);
				return fauxAssistantMessage("Done.");
			},
		]);
		await session.prompt(original);
		assert.equal(faux.state.callCount, 2);
		assert.equal(posthorseBoundaries(sessionManager).length, deferred ? 0 : 1);
		assert.deepEqual(signals, [
			{ type: "ready", sessionId },
			{ type: "turn_end", sessionId, ...(deferred ? {} : { boundary: "explicit" }) },
			{ type: "turn_end", sessionId },
		]);
		assert.equal(isCallable(record(signals[1])["matches"]), !deferred);
	});
}

for (const [label, media, signature] of [
	["ordinary tail", false, undefined],
	["mandatory media", true, undefined],
	["mandatory media with stripped Responses signature", true, "S".repeat(40_000)],
] as const) {
	await test(`announces the eager draft's net steering room before Pi polls steering (${label})`, async (t) => {
		const signals: unknown[] = [];
		const signalCountsAtTurnEnd: number[] = [];
		const policy = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
		let operational: number | undefined;
		let retainedTokens: number | undefined;
		let pendingCount: number | undefined;
		let replayedSignature: string | undefined;
		let retainedMarkerTokens: number | undefined;
		let explicitRoom: number | undefined;
		const { session, faux, sessionManager, modelRuntime } = await fixture(t, {
			...policy,
			contextWindow: 100_000,
			getPolicy: () => policy,
			extension(pi) {
				pi.events.on(CHANNEL, (payload) => {
					signals.push(payload);
				});
				registerDump(pi, { size: 7_000, ...(media ? { image: FIXTURE_PNG } : {}) });
				pi.on("message_end", ({ message }) => {
					if (
						message.role === "assistant" &&
						message.content.some(
							(part) => part.type === "toolCall" && part.name === "dump",
						)
					) {
						// Simulate the provider reporting high input usage. The retained tool pair
						// itself is small, so it must be priced instead of the discretionary cap.
						const usage = { ...message.usage, input: 90_000, totalTokens: 90_000 };
						return {
							message: {
								...message,
								api: "openai-responses",
								content: [
									{
										type: "thinking",
										thinking: "Inspect the output.",
										...(signature === undefined
											? {}
											: { thinkingSignature: signature }),
									},
									...message.content,
								],
								usage,
							},
						};
					}
					return;
				});
				pi.on("tool_result", ({ toolName }) => {
					if (toolName !== "dump") {
						return;
					}
					pi.sendMessage(
						{
							customType: "pending-fixture",
							content: "Already queued input. ".repeat(300),
							display: false,
						},
						{ deliverAs: "steer" },
					);
				});
				pi.on("turn_end", (event, ctx) => {
					const prompt = policySnapshot(ctx, () => policy);
					if (event.toolResults.some((result) => result.toolName === "new_context")) {
						explicitRoom = freshWindowTokens(
							prompt,
							activeToolCost(pi),
							{},
						).operational;
					}
					if (event.toolResults.some((result) => result.toolName === "dump")) {
						pendingCount = event.context.pendingMessages.length;
						operational = freshWindowTokens(prompt, activeToolCost(pi), {
							guidance: "effective",
							pendingMessages: event.context.pendingMessages,
						}).operational;
					}
				});
			},
			afterExtension(pi) {
				pi.on("turn_end", () => {
					signalCountsAtTurnEnd.push(signals.length);
				});
				pi.on("context_with_system", ({ messages }) => {
					const assistant = messages.find(
						(message) =>
							message.role === "assistant" &&
							message.content.some(
								(part) => part.type === "toolCall" && part.name === "dump",
							),
					);
					const receipt = messages.find(
						(message) => message.role === "toolResult" && message.toolName === "dump",
					);
					const marker = messages.find(
						(message) =>
							message.role === "custom" &&
							message.content === "[Retained pre-rollover tail]",
					);
					if (
						assistant?.role === "assistant" &&
						receipt !== undefined &&
						marker !== undefined
					) {
						retainedTokens = estimateTokens(assistant) + estimateTokens(receipt);
						const thought = assistant.content.find((part) => part.type === "thinking");
						replayedSignature = thought?.thinkingSignature;
						retainedMarkerTokens = estimateTokens(marker);
					}
				});
			},
		});
		// Fitch Pi trusts the measured usage only when the assistant and active model APIs match.
		// Keep the model identity real and answer every request through the offline fixture.
		const fauxModel = faux.getModel();
		session.agent.state.model = { ...fauxModel, api: "openai-responses" };
		session.agent.streamFunction = (_model, context, options) =>
			modelRuntime.streamSimple(fauxModel, context, options);
		const sessionId = sessionManager.getSessionId();
		assert.deepEqual(signals, [{ type: "ready", sessionId }]);
		faux.setResponses([
			toolTurn(fauxToolCall("new_context", { handoff: "Continue the inspection." })),
			toolTurn(fauxToolCall("dump", {})),
			({ messages }) => {
				assert.equal(signals.length, 3);
				assert.ok(
					messages.some(
						(message) => message.role === "toolResult" && message.toolName === "dump",
					),
				);
				assert.ok(
					messages.some((message) => textOf(message).includes("Already queued input.")),
				);
				return fauxAssistantMessage("Done.");
			},
		]);
		await session.prompt("Inspect the output.");
		const [explicit, eager] = posthorseBoundaries(sessionManager);
		assert.equal(record(requireValue(explicit).details)["reason"], "explicit");
		assert.ok(eager, "Posthorse committed the eager threshold draft");
		assert.equal(record(eager.details)["reason"], "threshold");
		const matches = draftMatcher(signals[2]);
		assert.equal(matches(eager.summary, eager.firstKeptEntryId), true);
		assert.equal(matches(eager.summary, null), false);
		const kept = sessionManager.getEntry(requireValue(eager.firstKeptEntryId));
		assert.equal(kept?.type, "message");
		assert.equal(kept.message.role, "assistant");
		assert.equal(
			kept.message.content.find((part) => part.type === "thinking")?.thinkingSignature,
			signature,
		);
		assert.equal(replayedSignature, undefined);
		assert.equal(retainedMarkerTokens, 7);
		assert.equal(pendingCount, 1);
		assert.deepEqual(signalCountsAtTurnEnd, [2, 3, 4]);
		assert.deepEqual(signals, [
			{ type: "ready", sessionId },
			{
				type: "turn_end",
				sessionId,
				boundary: "explicit",
				remainingTokens:
					requireValue(explicitRoom) - handoffCost(requireValue(explicit).summary),
			},
			{
				type: "turn_end",
				sessionId,
				boundary: "threshold",
				remainingTokens:
					requireValue(operational) -
					requireValue(retainedTokens) -
					handoffCost(eager.summary),
			},
			{ type: "turn_end", sessionId },
		]);
	});
}

await test("ordinary and length-limited turns omit room, while failed and aborted turns emit nothing", async (t) => {
	const signals: unknown[] = [];
	const { session, faux, sessionManager } = await fixture(t, {
		enabled: false,
		extension(pi) {
			pi.events.on(CHANNEL, (payload) => {
				signals.push(payload);
			});
		},
	});
	const sessionId = sessionManager.getSessionId();
	faux.setResponses([
		fauxAssistantMessage("Done."),
		fauxAssistantMessage("Partial.", { stopReason: "length" }),
		overflow(),
		fauxAssistantMessage("", { stopReason: "aborted" }),
	]);
	for (const input of ["Complete", "Length limit", "Overflow", "Abort"]) {
		await session.prompt(input);
	}
	assert.deepEqual(signals, [
		{ type: "ready", sessionId },
		{ type: "turn_end", sessionId },
		{ type: "turn_end", sessionId },
	]);
	assert.equal(posthorseBoundaries(sessionManager).length, 0);
});
