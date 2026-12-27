import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryLike, HistoryHit, MessageLike, ProjectedEntry } from "../../src/contracts.ts";
import { historyHit, toWindowedEntry, windowProjection } from "../../src/history-entries.ts";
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
function source(projection: () => readonly ProjectedEntry[] = () => []): HistorySource {
	return {
		launchScope: scope,
		agentDir: () => "/tmp",
		projectScope: () => scope,
		projection,
		branch: () => entries,
		entry: (id) => entries.find((entry) => entry.id === id),
	};
}
function expectedHits(query: string, limit = 50) {
	const project = windowProjection();
	const states = entries.map((entry) => project(entry));
	const groups: [HistoryHit[], HistoryHit[]] = [[], []];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const state = states[index];
		if (entry === undefined || state === undefined) {
			continue;
		}
		const item = toWindowedEntry(entry, state);
		if (item === undefined) {
			continue;
		}
		const hit = historyHit(item, query);
		if (hit !== undefined && groups[hit.priority].length <= limit) {
			groups[hit.priority].push(hit);
		}
	}
	return groups.flat();
}
const fail = (message: string): never => {
	throw new Error(message);
};

await test("active branch search keeps exact hits across simple, label, and Unicode queries", async () => {
	const branchSource = source();
	for (const query of [
		"needle",
		"notes.md",
		"image",
		"image/png",
		"line1",
		"quote",
		"say",
		"execution",
		"arguments",
		"call",
		"id",
		"tool",
		"read",
		"notes",
		"error",
		"quota",
		"system",
		"docs",
		"model",
		"context",
		"pi",
		"excluded",
		"cat",
		"secret",
		"digest",
		"branched",
		"custom",
		"status",
		"owner",
		"question",
		"hold",
		"publish",
		"trimmed",
		"parent",
		"task",
		"unknown",
		"no-such-text",
		"i",
		"sail",
		"kelvin",
		"istanbul",
		"é",
		"İSTANBUL",
		"[user] needle",
		'say "needle"',
		"Tool: read",
		"Call ID: call-1",
		"1 image",
		"parent task",
		"absent".repeat(20_000),
	] as const) {
		const actual = await historyMatches(
			branchSource,
			{ op: "search", query, limit: 50 },
			undefined,
			fail,
		);
		assert.deepEqual(actual.hits, expectedHits(query.toLowerCase()), query);
		assert.equal(actual.skipped, 0, query);
	}
});

await test("active branch search counts matches already in context with the same hits", async () => {
	const projected: ProjectedEntry[] = [{ sourceEntry: userEntry, messages: [userMessage] }];
	const actual = await historyMatches(
		source(() => projected),
		{ op: "search", query: "needle", limit: 50 },
		undefined,
		fail,
	);
	assert.equal(actual.skipped, 1);
	assert.equal(
		actual.hits.some((hit) => hit.id === "user"),
		false,
	);
});
