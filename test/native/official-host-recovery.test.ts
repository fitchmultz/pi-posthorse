import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	messageEntry,
	registerDump,
	reopenedMessages,
	textOf,
	toolResults,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { requireValue } from "../harness.ts";
import { boundaries, fixture, overflow, toolResult } from "./official-host-helpers.ts";

await test("oversized text rolls over without credentials or nested recovery records", async (t) => {
	const h = await fixture(t, { extension: registerDump });
	const requests: TranscriptMessages[] = [];
	for (let cycle = 0; cycle < 2; cycle++) {
		const call = fauxToolCall("dump", {});
		h.faux.setResponses([
			toolTurn(call),
			({ messages }) => {
				requests.push(messages);
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt(`OWNER_APPROVAL: inspect only. Cycle ${cycle}.`);
		const receipt = requireValue(
			h.sessionManager
				.getBranch()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === call.id,
				),
		);
		assert.ok(
			requireValue(boundaries(h).at(-1)).summary.includes(`[result entry ${receipt.id}]`),
			`rollover ${cycle + 1} points to its current dump`,
		);
	}
	assert.equal(h.faux.state.callCount, 4, "neither reset called a summarization model");
	const records = boundaries(h);
	assert.equal(records.length, 2);
	assert.match(requireValue(records[0]).summary, /OWNER_APPROVAL/);
	assert.match(requireValue(records[1]).summary, /Earlier automatic records skipped/);
	for (const request of requests) {
		const transcript = JSON.stringify(request);
		assert.match(transcript, /DUMP_HEAD[\s\S]*DUMP_TAIL/);
		assert.equal(transcript.match(/Automatic context rollover recovery record\./g)?.length, 1);
		assert.ok(transcript.length < 30_000);
		assert.ok(!request.some((message) => message.role === "toolResult"));
	}
	assert.equal(
		toolResults(h.sessionManager, "dump").length,
		2,
		"raw receipts stay in the journal",
	);
	assert.deepEqual(
		reopenedMessages(h.sessionManager),
		JSON.parse(JSON.stringify(h.sessionManager.buildSessionContext().messages)),
	);
});

await test("eligible overflow recovery (keepRecentTokens=1) retries once without summarization", async (t) => {
	const h = await fixture(t, { keepRecentTokens: 1 });
	h.faux.setResponses([overflow(), overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
	await h.session.prompt("Keep this owner request.");
	assert.equal(h.faux.state.callCount, 2);
	assert.equal(boundaries(h).length, 1);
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
