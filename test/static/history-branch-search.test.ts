import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryLike, MessageLike, ProjectedEntry } from "../../src/core-contracts.ts";
import { historyHit, toWindowedEntry } from "../../src/history-entries.ts";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";

const image = { type: "image", mimeType: "image/png", data: "AA==" };
const userMessage: MessageLike = {
	role: "user",
	content: [{ type: "text", text: "Needle original request for notes.md" }, image],
};
const userEntry: EntryLike = { type: "message", id: "user", message: userMessage };
const entries: readonly EntryLike[] = [
	{
		type: "message",
		id: "system",
		message: { role: "system", content: "", sections: { model: "System prompt docs" } },
	},
	{
		type: "message",
		id: "delegation",
		message: {
			role: "system",
			content: "",
			sections: { delegation_role: "Parent assignment" },
		},
	},
	userEntry,
	{
		type: "message",
		id: "task",
		message: { role: "user", content: "Needle parent task assignment" },
	},
	{
		type: "message",
		id: "assistant",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-1",
					name: "notes",
					namespace: "lab",
					arguments: { path: "notes.md", query: 'say "needle"' },
					executionArguments: { scope: "project" },
				},
				{ type: "text", text: "İSTANBUL KELVIN ſail" },
			],
			stopReason: "error",
			errorMessage: "quota needle",
		},
	},
	{
		type: "message",
		id: "result",
		message: {
			role: "toolResult",
			toolName: "read",
			namespace: "lab",
			toolCallId: "call-1",
			content: [{ type: "text", text: 'line1 needle with "quote"\nline2' }, image],
		},
	},
	{
		type: "message",
		id: "bash",
		message: { role: "bashExecution", command: "ls -la", output: "notes.md needle" },
	},
	{
		type: "message",
		id: "quiet",
		message: {
			role: "bashExecution",
			command: "cat secret",
			output: "x",
			excludeFromContext: true,
		},
	},
	{ type: "compaction", id: "digest", summary: "Needle summarized digest" },
	{ type: "branch_summary", id: "fork", summary: "Needle branched" },
	{
		type: "custom_message",
		id: "custom",
		customType: "status",
		content: [{ type: "text", text: "custom needle" }, image],
	},
	{
		type: "custom",
		id: "nested",
		customType: "fitch-kit-nested-question",
		data: {
			parentToolCallId: "task",
			toolCallId: "task/1",
			details: { answers: [{ question: "Publish needle?", answer: "Hold needle." }] },
		},
	},
	{
		type: "context_edit",
		id: "trim",
		targetId: "result",
		replacement: { content: [{ type: "text", text: "trimmed needle" }] },
	},
	{ type: "model_change", id: "model", provider: "p", modelId: "m" },
	{ type: "message", message: { role: "user", content: "missing id needle" } },
];
const scope = { dir: "/tmp/unused-posthorse-scope", cwd: "/tmp/unused-posthorse-scope" };
function source(
	branch: readonly EntryLike[] = entries,
	projection: readonly ProjectedEntry[] = [],
): HistorySource {
	return {
		launchScope: scope,
		agentDir: () => "/tmp",
		projectScope: () => scope,
		projection: () => projection,
		branch: () => branch,
		entry: (id) => branch.find((entry) => entry.id === id),
	};
}
const fail = (message: string): never => {
	throw new Error(message);
};

await test("active branch search ranks and matches rendered text", async () => {
	for (const [query, ids] of [
		[
			"needle",
			[
				"trim",
				"nested",
				"custom",
				"bash",
				"result",
				"assistant",
				"task",
				"user",
				"fork",
				"digest",
			],
		],
		["notes.md", ["bash", "assistant", "user"]],
		["image/png", ["custom", "result", "user"]],
		["1 image", ["custom", "result", "user"]],
		["execution arguments", ["assistant"]],
		["Call ID: call-1", ["result", "assistant"]],
		["Tool: read", ["result"]],
		["excluded from model context by pi", ["quiet"]],
		["parent task", ["task"]],
		["system prompt docs", ["system"]],
		["[user] needle", ["task", "user"]],
		["İSTANBUL", ["assistant"]],
		["istanbul", []],
		["kelvin", ["assistant"]],
		["ſail", ["assistant"]],
		["sail", []],
		["missing id needle", []],
	] as const) {
		const actual = await historyMatches(
			source(),
			{ op: "search", query, limit: 50 },
			undefined,
			fail,
		);
		assert.deepEqual(
			actual.hits.map((hit) => hit.id),
			ids,
			query,
		);
		assert.equal(actual.skipped, 0, query);
	}
});

await test("visible matches are counted and empty text is compared against the projected text", async () => {
	const empty: EntryLike = {
		type: "message",
		id: "empty-user",
		message: { role: "user", content: "" },
	};
	const clear: EntryLike = {
		type: "context_edit",
		id: "clear-edit",
		targetId: "empty-user",
		replacement: { content: "" },
	};
	for (const [query, entry, message, skipped, ids] of [
		["needle", userEntry, userMessage, 1, []],
		["user", empty, { role: "user", content: "updated body" }, 0, ["empty-user"]],
		["context_edit", empty, { role: "user", content: "updated body" }, 0, ["clear-edit"]],
		["user", empty, { role: "user", content: "" }, 1, []],
	] as const) {
		const branch = entry === userEntry ? [entry] : [entry, clear];
		const actual = await historyMatches(
			source(branch, [{ sourceEntry: entry, messages: [message] }]),
			{ op: "search", query },
			undefined,
			fail,
		);
		assert.equal(actual.skipped, skipped, query);
		assert.deepEqual(
			actual.hits.map((hit) => hit.id),
			ids,
			query,
		);
	}
});

await test("mixed assistant messages starting with a recovery call retain priority 0 on label-only matches", () => {
	const state = { windowId: "w1", delegated: false, userInput: false };
	const mixedLeadingCall = toWindowedEntry(
		{
			type: "message",
			id: "mixed-lead",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "rc-1",
						name: "notes",
						arguments: { op: "search", query: "secret recovery echo" },
					},
					{ type: "text", text: "Visible own assistant prose" },
				],
			},
		},
		state,
	);
	assert.ok(mixedLeadingCall);
	const labelHit = historyHit(mixedLeadingCall, "assistant");
	assert.ok(labelHit);
	assert.equal(labelHit.priority, 0);
	assert.doesNotMatch(labelHit.text, /secret recovery echo/u);
	assert.match(labelHit.text, /Visible own assistant prose/u);

	const echoOnlyHit = historyHit(mixedLeadingCall, "secret recovery echo");
	assert.ok(echoOnlyHit);
	assert.equal(echoOnlyHit.priority, 1);

	const pureRecoveryCall = toWindowedEntry(
		{
			type: "message",
			id: "pure-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "rc-2",
						name: "history",
						arguments: { op: "search", query: "anything" },
					},
				],
			},
		},
		state,
	);
	assert.ok(pureRecoveryCall);
	const pureLabelHit = historyHit(pureRecoveryCall, "assistant");
	assert.ok(pureLabelHit);
	assert.equal(pureLabelHit.priority, 1);
});
