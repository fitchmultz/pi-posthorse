import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	messageEntry,
	registerDump,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import { boundaries, fixture, evidenceListener, toolResult } from "./official-host-helpers.ts";

for (const { start, size, keepRecentTokens } of [
	{ start: "automatic", size: 350_000, keepRecentTokens: 20_000 },
	{ start: "explicit", size: 450_000, keepRecentTokens: 1 },
]) {
	await test(`fresh-window threshold protects the next request after ${start} rollover`, async (t) => {
		let next: TranscriptMessages | undefined;
		const h = await fixture(t, {
			keepRecentTokens,
			extension(pi) {
				registerDump(pi, { size: start === "automatic" ? [600_000, size] : size });
			},
		});
		h.faux.setResponses([
			toolTurn(
				start === "automatic"
					? fauxToolCall("dump", {})
					: fauxToolCall("new_context", {
							handoff: "Continue inspecting the next output.",
						}),
			),
			toolTurn(fauxToolCall("dump", {})),
			({ messages }) => {
				next = messages;
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Inspect two outputs.");
		const records = boundaries(h);
		assert.deepEqual(
			records.map(({ details }) => record(details)["reason"]),
			[start === "automatic" ? "threshold" : "explicit", "threshold"],
		);
		assert.match(requireValue(records[1]).summary, /DUMP_HEAD[\s\S]*DUMP_TAIL/);
		const retained = requireValue(next).filter((message) => message.role !== "system");
		assert.equal(retained.length, 1);
		assert.ok(retained.every((message) => message.role !== "toolResult"));
		assert.equal(h.faux.state.callCount, 3);
	});
}

for (const unavailable of ["unreported usage", "disabled policy"]) {
	await test(`fresh-window fallback skips ${unavailable}`, async (t) => {
		let usage: number | null | undefined;
		let next: TranscriptMessages | undefined;
		const size = 350_000;
		const h = await fixture(t, {
			extension(pi) {
				registerDump(pi, { size });
				pi.on("message_end", ({ message }) => {
					if (
						unavailable === "unreported usage" &&
						message.role === "assistant" &&
						message.content.some(
							(part) => part.type === "toolCall" && part.name === "dump",
						)
					) {
						return { message: { ...message, usage: fauxAssistantMessage("").usage } };
					}
					return;
				});
				pi.on("turn_end", (event, ctx) => {
					if (!event.toolResults.some((result) => result.toolName === "dump")) {
						return;
					}
					if (unavailable === "unreported usage") {
						usage = ctx.getContextUsage()?.tokens;
					} else {
						h.settingsManager.applyOverrides({ compaction: { enabled: false } });
					}
				});
			},
		});
		h.faux.setResponses([
			toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
			toolTurn(fauxToolCall("dump", {})),
			({ messages }) => {
				next = messages;
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Inspect.");
		if (unavailable === "unreported usage") {
			assert.equal(usage, null);
		}
		const receipt = requireValue(
			requireValue(next).find(
				(message) => message.role === "toolResult" && message.toolName === "dump",
			),
		);
		const intactDump = textOf(toolResult(h, "dump"));
		assert.ok(intactDump.length >= size);
		assert.equal(textOf(receipt), intactDump);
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
	assert.equal(record(requireValue(boundaries(h)[1]).details)["reason"], "threshold");
});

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
