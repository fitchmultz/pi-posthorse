import assert from "node:assert/strict";
import { test } from "node:test";
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { ResetRequests } from "../../src/reset-requests.ts";
import { loadFixture, requireValue } from "../harness.ts";

type TurnToolResults = TurnEndEvent["toolResults"];

async function createHarness() {
	let requests: ResetRequests | undefined;
	const { extension } = await loadFixture((pi) => {
		requests = new ResetRequests(pi);
	});
	const onStart = requireValue(extension.handlers.get("tool_execution_start")?.[0]);
	const onEnd = requireValue(extension.handlers.get("tool_execution_end")?.[0]);
	return {
		requests: requireValue(requests),
		async start(event: {
			readonly toolCallId: string;
			readonly parentToolCallId?: string | undefined;
		}) {
			await onStart(
				{
					type: "tool_execution_start",
					toolName: "tool",
					args: {},
					...event,
				},
				{},
			);
		},
		async end(event: {
			readonly toolCallId: string;
			readonly isError: boolean;
			readonly result: unknown;
		}) {
			await onEnd(
				{
					type: "tool_execution_end",
					toolName: "tool",
					...event,
				},
				{},
			);
		},
		result(toolCallId: string, isError = false): TurnToolResults[number] {
			return {
				role: "toolResult",
				toolCallId,
				toolName: "tool",
				content: [],
				isError,
				timestamp: 0,
			};
		},
	};
}

await test("nested tool failure cancels a foreground root's reset even when the root succeeds", async () => {
	const h = await createHarness();
	await h.start({ toolCallId: "root-1" });
	await h.start({ toolCallId: "child-reset", parentToolCallId: "root-1" });
	h.requests.request("child-reset", "handoff from child");
	await h.end({ toolCallId: "child-reset", isError: false, result: {} });
	await h.start({ toolCallId: "child-fail", parentToolCallId: "root-1" });
	await h.end({ toolCallId: "child-fail", isError: true, result: {} });
	await h.end({ toolCallId: "root-1", isError: false, result: {} });

	const outcome = h.requests.settle([h.result("root-1")], { aborted: false });
	assert.deepEqual(outcome, {
		reset: { kind: "no-reset", reason: "failed" },
		terminates: false,
	});
});

await test("parallel foreground roots settle in host batch order rather than completion order", async () => {
	const h = await createHarness();
	await h.start({ toolCallId: "root-a" });
	await h.start({ toolCallId: "root-b" });
	// root-b finishes first, but root-a appears first in TurnEndEvent.toolResults.
	h.requests.request("root-b", "handoff B");
	await h.end({ toolCallId: "root-b", isError: false, result: {} });
	h.requests.request("root-a", "handoff A");
	await h.end({ toolCallId: "root-a", isError: false, result: {} });

	const outcome = h.requests.settle([h.result("root-a"), h.result("root-b")], { aborted: false });
	assert.deepEqual(outcome, {
		reset: { kind: "reset", handoff: "handoff A" },
		terminates: false,
	});
});

await test("a failing parallel sibling root cancels the batch reset and aborts preserve context", async () => {
	const h = await createHarness();
	await h.start({ toolCallId: "root-a" });
	await h.start({ toolCallId: "root-b" });
	h.requests.request("root-a", "handoff A");
	await h.end({ toolCallId: "root-a", isError: false, result: {} });
	await h.end({ toolCallId: "root-b", isError: false, result: {} });
	assert.deepEqual(
		h.requests.settle([h.result("root-a"), h.result("root-b", true)], { aborted: false }),
		{
			reset: { kind: "no-reset", reason: "failed" },
			terminates: false,
		},
	);

	await h.start({ toolCallId: "root-c" });
	h.requests.request("root-c", "handoff C");
	await h.end({ toolCallId: "root-c", isError: false, result: { terminate: true } });
	assert.deepEqual(h.requests.settle([h.result("root-c")], { aborted: true }), {
		reset: { kind: "no-reset", reason: "aborted" },
		terminates: true,
	});
});

await test("settle clears tracked roots, first nested request wins, and late requests are rejected", async () => {
	const h = await createHarness();
	assert.throws(
		() => h.requests.request("unknown", "too early"),
		/Request new_context from the current foreground tool batch\./u,
	);

	await h.start({ toolCallId: "root-1" });
	await h.start({ toolCallId: "nested-1", parentToolCallId: "root-1" });
	h.requests.request("nested-1", "first wins");
	await h.end({ toolCallId: "nested-1", isError: false, result: {} });
	await h.start({ toolCallId: "nested-2", parentToolCallId: "root-1" });
	h.requests.request("nested-2", "second ignored");
	await h.end({ toolCallId: "nested-2", isError: false, result: {} });
	await h.end({ toolCallId: "root-1", isError: false, result: { terminate: true } });

	assert.throws(
		() => h.requests.request("root-1", "too late"),
		/Request new_context from the current foreground tool batch\./u,
	);
	assert.throws(
		() => h.requests.request("nested-2", "too late"),
		/Request new_context from the current foreground tool batch\./u,
	);

	assert.deepEqual(h.requests.settle([h.result("root-1")], { aborted: false }), {
		reset: { kind: "reset", handoff: "first wins" },
		terminates: true,
	});
	// Settling consumes every tracked root.
	assert.deepEqual(h.requests.settle([h.result("root-1")], { aborted: false }), {
		reset: { kind: "no-reset", reason: "absent" },
		terminates: false,
	});
});

await test("duplicate foreground IDs cannot overwrite a root or produce a reset or termination", async () => {
	for (const finished of [false, true]) {
		const h = await createHarness();
		await h.start({ toolCallId: "root" });
		h.requests.request("root", "first handoff");
		if (finished) {
			await h.end({ toolCallId: "root", isError: false, result: { terminate: true } });
		}
		await h.start({ toolCallId: "root" });
		assert.throws(
			() => h.requests.request("root", "duplicate handoff"),
			/foreground (?:tool )?batch/u,
		);
		await h.end({ toolCallId: "root", isError: false, result: { terminate: true } });
		if (!finished) {
			await h.end({ toolCallId: "root", isError: true, result: {} });
		}
		assert.deepEqual(
			h.requests.settle([h.result("root"), h.result("root")], { aborted: false }),
			{
				reset: { kind: "no-reset", reason: "failed" },
				terminates: false,
			},
		);
	}
});

await test("nested termination and late nested starts cannot change the foreground receipt", async () => {
	const h = await createHarness();
	await h.start({ toolCallId: "root" });
	await h.start({ toolCallId: "child", parentToolCallId: "root" });
	await h.start({ toolCallId: "terminating-child", parentToolCallId: "root" });
	await h.end({ toolCallId: "terminating-child", isError: false, result: { terminate: true } });
	h.requests.request("child", "valid handoff");
	await h.end({ toolCallId: "root", isError: false, result: {} });
	await h.start({ toolCallId: "grandchild", parentToolCallId: "child" });
	assert.throws(() => h.requests.request("grandchild", "late"), /current foreground tool batch/u);
	await h.end({ toolCallId: "grandchild", isError: true, result: { terminate: true } });
	assert.deepEqual(h.requests.settle([h.result("root")], { aborted: false }), {
		reset: { kind: "reset", handoff: "valid handoff" },
		terminates: false,
	});
});

await test("a composed request after a caught nested failure succeeds without resetting context", async () => {
	const h = await createHarness();
	await h.start({ toolCallId: "root" });
	await h.start({ toolCallId: "failed", parentToolCallId: "root" });
	await h.end({ toolCallId: "failed", isError: true, result: {} });
	await h.start({ toolCallId: "retry", parentToolCallId: "root" });
	assert.doesNotThrow(() => h.requests.request("retry", "conditional handoff"));
	await h.end({ toolCallId: "retry", isError: false, result: {} });
	await h.end({ toolCallId: "root", isError: false, result: {} });
	assert.deepEqual(h.requests.settle([h.result("root")], { aborted: false }).reset, {
		kind: "no-reset",
		reason: "failed",
	});
});

await test("a request after an independent foreground call failed reports that the reset was cancelled", async () => {
	const h = await createHarness();
	await h.start({ toolCallId: "root-a" });
	await h.start({ toolCallId: "root-b" });
	await h.end({ toolCallId: "root-a", isError: true, result: {} });
	assert.throws(
		() => h.requests.request("root-b", "do not claim success"),
		/cancelled the new_context request/u,
	);
	await h.end({ toolCallId: "root-b", isError: false, result: {} });
	assert.deepEqual(
		h.requests.settle([h.result("root-a", true), h.result("root-b")], { aborted: false }).reset,
		{ kind: "no-reset", reason: "failed" },
	);
});

await test("a caught nested failure is not a failed foreground receipt but still prevents settlement", async () => {
	const h = await createHarness();
	await h.start({ toolCallId: "root-a" });
	await h.start({ toolCallId: "root-b" });
	await h.start({ toolCallId: "child", parentToolCallId: "root-a" });
	await h.end({ toolCallId: "child", isError: true, result: {} });
	await h.end({ toolCallId: "root-a", isError: false, result: {} });
	assert.doesNotThrow(() => h.requests.request("root-b", "conditional handoff"));
	await h.end({ toolCallId: "root-b", isError: false, result: {} });
	assert.deepEqual(
		h.requests.settle([h.result("root-a"), h.result("root-b")], { aborted: false }).reset,
		{ kind: "no-reset", reason: "failed" },
	);
});
