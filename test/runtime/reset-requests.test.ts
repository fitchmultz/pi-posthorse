import assert from "node:assert/strict";
import { test } from "node:test";
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { RESET_DEFERRED_TYPE, unknownArray } from "../../src/core-contracts.ts";
import { ResetRequests } from "../../src/reset-requests.ts";
import { executeFixtureTool, loadFixture, record, requireValue } from "../harness.ts";
import { textOf } from "../host-helpers.ts";
import { boundary, policy, prepareEvent, rolloverFixture } from "./rollover-test-helpers.ts";

async function resetHarness() {
	let pending: ResetRequests | undefined;
	const { extension } = await loadFixture((pi) => {
		pending = new ResetRequests(pi);
	});
	const requests = requireValue(pending);
	const onStart = requireValue(extension.handlers.get("tool_execution_start")?.[0]);
	const onEnd = requireValue(extension.handlers.get("tool_execution_end")?.[0]);
	return {
		requests,
		start: (toolCallId: string, parentToolCallId?: string) =>
			onStart(
				{
					type: "tool_execution_start",
					toolName: "tool",
					args: {},
					toolCallId,
					parentToolCallId,
				},
				{},
			),
		end: (toolCallId: string, { isError = false, terminate = false } = {}) =>
			onEnd(
				{
					type: "tool_execution_end",
					toolName: "tool",
					toolCallId,
					isError,
					result: { terminate },
				},
				{},
			),
	};
}

function receipt(toolCallId: string, isError = false): TurnEndEvent["toolResults"][number] {
	return { role: "toolResult", toolCallId, toolName: "tool", content: [], isError, timestamp: 0 };
}

await test("parallel resets are settled in host batch order, not completion order", async () => {
	const { start, end, requests } = await resetHarness();
	await start("a");
	await start("b");
	requests.request("b", "handoff B");
	await end("b", { terminate: true });
	requests.request("a", "handoff A");
	await end("a");
	assert.deepEqual(requests.settle([receipt("a"), receipt("b")], { aborted: false }), {
		reset: { kind: "reset", handoff: "handoff A" },
		terminates: false,
	});
	assert.deepEqual(requests.settle([receipt("a"), receipt("b")], { aborted: false }), {
		reset: { kind: "no-reset", reason: "absent" },
		terminates: false,
	});
});

for (const [aborted, reset] of [
	[false, { kind: "reset", handoff: "next window" }],
	[true, { kind: "no-reset", reason: "aborted" }],
] as const) {
	await test(`a terminating batch ${aborted ? "discards an aborted reset" : "commits its reset"}`, async () => {
		const { start, end, requests } = await resetHarness();
		await start("root");
		requests.request("root", "next window");
		await end("root", { terminate: true });
		assert.deepEqual(requests.settle([receipt("root")], { aborted }), {
			reset,
			terminates: true,
		});
	});
}

await test("a root failure vetoes a settled sibling and rejects a later request", async () => {
	const { start, end, requests } = await resetHarness();
	await start("a");
	await start("b");
	await start("c");
	requests.request("a", "do not commit");
	await end("a");
	await end("b", { isError: true });
	assert.throws(() => requests.request("c", "late retry"), /cancelled the new_context request/u);
	await end("c");
	assert.deepEqual(
		requests.settle([receipt("a"), receipt("b", true), receipt("c")], { aborted: false }),
		{
			reset: { kind: "no-reset", reason: "failed" },
			terminates: false,
		},
	);
});

for (const timing of ["before request", "after request"] as const) {
	await test(`a caught nested failure vetoes the reset: ${timing}`, async () => {
		const { start, end, requests } = await resetHarness();
		await start("root");
		const request = async () => {
			await start("request", "root");
			requests.request("request", "do not commit");
			await end("request");
		};
		if (timing === "after request") {
			await request();
		}
		await start("failure", "root");
		await end("failure", { isError: true });
		if (timing === "before request") {
			await request();
		}
		await end("root");
		assert.deepEqual(requests.settle([receipt("root")], { aborted: false }), {
			reset: { kind: "no-reset", reason: "failed" },
			terminates: false,
		});
	});
}

await test("the first nested reset wins and only a live foreground root can authorize it", async () => {
	const { start, end, requests } = await resetHarness();
	const rejectsRequest = (id: string) =>
		assert.throws(() => requests.request(id, "not in batch"), /current foreground tool batch/u);
	rejectsRequest("unknown");
	await start("root");
	await start("first", "root");
	requests.request("first", "keep this");
	await end("first", { terminate: true });
	await start("second", "root");
	requests.request("second", "ignore this");
	await end("root");
	await start("late", "second");
	rejectsRequest("late");
	rejectsRequest("root");
	rejectsRequest("second");
	await end("late", { isError: true, terminate: true });
	assert.deepEqual(requests.settle([receipt("root")], { aborted: false }), {
		reset: { kind: "reset", handoff: "keep this" },
		terminates: false,
	});
});

for (const original of ["active", "finished"] as const) {
	await test(`duplicate provider IDs are ambiguous when the original is ${original}`, async () => {
		const { start, end, requests } = await resetHarness();
		await start("root");
		requests.request("root", "first handoff");
		if (original === "finished") {
			await end("root", { terminate: true });
		}
		await start("root");
		assert.throws(() => requests.request("root", "duplicate"), /foreground (?:tool )?batch/u);
		await end("root", { terminate: true });
		if (original === "active") {
			await end("root", { terminate: true });
		}
		assert.deepEqual(requests.settle([receipt("root"), receipt("root")], { aborted: false }), {
			reset: { kind: "no-reset", reason: "failed" },
			terminates: false,
		});
	});
}

await test("new_context rejects a request after an independent foreground tool failed", async (t) => {
	const f = await rolloverFixture(t);
	const context = { ...f.context, getSystemPrompt: () => "s".repeat(420_000) };
	await assert.rejects(
		executeFixtureTool(f.extension, "new_context", { handoff: "too large" }, context),
		/limit 0/u,
	);
	await assert.rejects(
		executeFixtureTool(f.extension, "new_context", {}, context),
		/cancelled the new_context request/u,
	);
});

await test("the tool requests a turn reset while ordinary manual compaction stays with Pi", async (t) => {
	const f = await rolloverFixture(t);
	const result = await executeFixtureTool(
		f.extension,
		"new_context",
		{ handoff: "continue here" },
		f.context,
		{ id: "reset" },
	);
	assert.match(textOf(result), /Requested a fresh Pi context/u);
	assert.equal(await f.prepare({ ...prepareEvent(f), reason: "manual" }, f.context), undefined);
	const response = record(
		await f.turn({ ...boundary(f), toolResults: [receipt("reset")] }, f.context),
	);
	const entries = requireValue(unknownArray(response["entries"]));
	assert.equal(record(entries.at(-1))["summary"], "continue here");
});

for (const { label, enabled, pendingMessages, notice } of [
	{
		label: "capacity only",
		enabled: true,
		pendingMessages: [],
		notice: /too little fresh context capacity/u,
	},
	{
		label: "queued prompt",
		enabled: true,
		pendingMessages: [{ role: "user", content: "queued", timestamp: 1 }],
		notice: /queued messages leave too little room/u,
	},
	{
		label: "disabled compaction",
		enabled: false,
		pendingMessages: [],
		notice: /too little fresh context capacity/u,
	},
]) {
	await test(`explicit reset deferral preserves continuation: ${label}`, async (t) => {
		const f = await rolloverFixture(t);
		const context = { ...f.context, getCompactionSettings: () => ({ ...policy, enabled }) };
		await executeFixtureTool(f.extension, "new_context", { handoff: "continue" }, context, {
			id: "reset",
		});
		const event = boundary(f);
		const response = record(
			await f.turn(
				{
					...event,
					toolResults: [receipt("reset")],
					context: { ...event.context, pendingMessages },
				},
				{ ...context, getSystemPrompt: () => "s".repeat(420_000) },
			),
		);
		assert.equal(response["continue"], true);
		const entry = record(requireValue(unknownArray(response["entries"])).at(-1));
		assert.equal(entry["customType"], RESET_DEFERRED_TYPE);
		assert.match(String(entry["content"]), notice);
		if (!enabled) {
			assert.doesNotMatch(String(entry["content"]), /reserveTokens/u);
		}
	});
}
