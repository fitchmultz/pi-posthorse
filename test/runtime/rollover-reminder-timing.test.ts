import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { REMINDER_TYPE } from "../../src/core-contracts.ts";
import { executeFixtureTool, record, stringValue } from "../harness.ts";
import { boundary, policy, rolloverFixture } from "./rollover-test-helpers.ts";

for (const { name, contextWindow, reserveTokens, remindAt } of [
	{ name: "percentage band", contextWindow: 100_000, reserveTokens: 64_000, remindAt: 32_401 },
	{ name: "capped band", contextWindow: 1_048_576, reserveTokens: 16_384, remindAt: 1_000_193 },
	{
		name: "minimum usable window",
		contextWindow: 400_000,
		reserveTokens: 390_000,
		remindAt: 9_001,
	},
]) {
	await test(`checkpoint thresholds honor Pi's effective policy: ${name}`, async (t) => {
		const f = await rolloverFixture(t);
		mkdirSync(join(f.context.cwd, ".pi"));
		writeFileSync(
			join(f.context.cwd, ".pi", "settings.json"),
			JSON.stringify({ compaction: { enabled: false, reserveTokens: 1 } }),
		);
		const windowId = f.manager.appendCompaction("Previous window", null, 100, { posthorse: 1 });
		const event = boundary(f);
		t.mock.method(f.manager, "getBranch", () =>
			assert.fail("reminder checks must not copy the branch"),
		);
		const turn = (tokens: number) =>
			f.turn(event, {
				...f.context,
				getContextUsage: () => ({
					tokens,
					contextWindow,
					percent: (tokens / contextWindow) * 100,
				}),
				getCompactionSettings: () => ({ ...policy, reserveTokens }),
			});

		await turn(remindAt - 1);
		assert.equal(f.sent.length, 0);
		await turn(remindAt);
		const reminder = record(f.sent.shift());
		assert.equal(reminder["customType"], REMINDER_TYPE);
		assert.deepEqual(reminder["details"], { windowId, contextWindow, reserveTokens });
		const threshold = contextWindow - reserveTokens;
		await turn(threshold);
		assert.equal(f.sent.length, 1, "equality remains in the reminder band");
		f.manager.appendCustomMessageEntry(
			REMINDER_TYPE,
			stringValue(reminder["content"]),
			true,
			reminder["details"],
		);
		f.sent.length = 0;
		await turn(threshold);
		assert.equal(f.sent.length, 0, "only one reminder per window and budget");
		f.manager.branch(windowId);
		await turn(threshold + 1);
		assert.equal(f.sent.length, 0, "Pi owns the first token that triggers rollover");
	});
}

await test("a stopping turn is reminded only when it has pending work", async (t) => {
	const f = await rolloverFixture(t);
	const event = { ...boundary(f), continue: false };
	const context = {
		...f.context,
		getContextUsage: () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 }),
	};
	await f.turn(event, context);
	assert.equal(f.sent.length, 0);
	await f.turn(event, { ...context, hasPendingMessages: () => true });
	assert.equal(f.sent.length, 1);
	const message = fauxAssistantMessage(
		[{ type: "toolCall", id: "usage", name: "get_context_remaining", arguments: {} }],
		{ stopReason: "stop" },
	);
	await f.turn({ ...event, message }, context);
	assert.equal(f.sent.length, 2);
});

await test("a failed sibling cancels the reset but leaves the reminder eligible", async (t) => {
	const f = await rolloverFixture(t);
	const context = {
		...f.context,
		getContextUsage: () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 }),
	};
	for (const isError of [true, false]) {
		const id = isError ? "failed-batch" : "successful-batch";
		await executeFixtureTool(f.extension, "new_context", { handoff: "continue" }, context, {
			id,
		});
		const response = await f.turn(
			{
				...boundary(f),
				toolResults: [{ toolCallId: id }, { toolCallId: "sibling", isError }],
			},
			context,
		);
		if (isError) {
			assert.equal(response, undefined);
			assert.equal(record(f.sent.shift())["customType"], REMINDER_TYPE);
		} else {
			assert.ok(
				Array.isArray(record(response)["entries"]),
				"the successful reset drafts a boundary",
			);
			assert.equal(f.sent.length, 0);
		}
	}
});

await test("aborted, failed, and already compacted turns send no reminder", async (t) => {
	const f = await rolloverFixture(t);
	const event = boundary(f);
	const context = {
		...f.context,
		getContextUsage: () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 }),
	};
	for (const [label, change] of [
		[
			"draft",
			{ entries: [{ type: "compaction", summary: "prior draft", firstKeptEntryId: null }] },
		],
		["error outcome", { outcome: "error" }],
		["aborted outcome", { outcome: "aborted" }],
		["error stop reason", { message: { ...event.message, stopReason: "error" } }],
		["aborted stop reason", { message: { ...event.message, stopReason: "aborted" } }],
	] as const) {
		await f.turn({ ...event, ...change }, context);
		assert.equal(f.sent.length, 0, label);
	}
	await f.turn(event, { ...context, signal: AbortSignal.abort() });
	assert.equal(f.sent.length, 0, "aborted signal");
	await f.turn(event, context);
	assert.equal(f.sent.length, 1);
});
