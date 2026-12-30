import assert from "node:assert/strict";
import { test } from "node:test";
import { noteReadHeader, type EntryLike } from "../../src/contracts.ts";
import { NOTES_TOUCH } from "../../src/note-scopes.ts";
import { collectTouches } from "../../src/recovery-note-touches.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";

function notesCall(
	id: string,
	args: unknown,
	content: unknown,
	options?: {
		readonly tool?: string;
		readonly details?: unknown;
		readonly executionArguments?: unknown;
	},
): [EntryLike, EntryLike] {
	const name = options?.tool ?? "notes";
	return [
		{
			type: "message",
			id: `${id}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id,
						name,
						arguments: args,
						executionArguments: options?.executionArguments,
					},
				],
			},
		},
		{
			type: "message",
			id: `${id}-result`,
			message: {
				role: "toolResult",
				toolName: name,
				toolCallId: id,
				isError: false,
				content,
				details: options?.details,
			},
		},
	];
}

function scan(entries: readonly EntryLike[]) {
	return collectTouches(
		entries.map((entry) => ({
			entry,
			entryId: entry.id ?? "",
			inRetained: false,
		})),
		new Set(),
		new Map(),
	);
}

function noteView(entries: readonly EntryLike[], retained = new Set<string>()) {
	return sessionNotesEvidence(
		entries,
		entries,
		entries.flatMap((sourceEntry) =>
			sourceEntry.message === undefined
				? []
				: [{ sourceEntry, messages: [sourceEntry.message] }],
		),
		{
			retained,
			span: retained.size > 0 ? { firstId: "read-call", lastId: "nested-result" } : undefined,
		},
	);
}

await test("notes learn directories from admitted unscoped headers without reading result bodies", () => {
	let examined = 0;
	const body = {
		type: "text",
		get text() {
			examined++;
			return "large body".repeat(1_000);
		},
	};
	const scoped = notesCall(
		"scoped",
		{},
		[{ type: "text", text: "Notes directory: /other/.pi/notes\n" }, body],
		{ executionArguments: { op: "list", scope: "/other/.pi/notes" } },
	);
	const own = notesCall("own", {}, "Wrote /mine/.pi/notes/task.md", {
		executionArguments: { op: "write", path: "task.md", content: "Mine" },
	});
	let parsedCalls = 0;
	const caller: EntryLike = {
		type: "message",
		id: "counted-call",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "own",
					get name() {
						parsedCalls++;
						return "notes";
					},
					arguments: {},
					executionArguments: { op: "write", path: "task.md", content: "Mine" },
				},
			],
		},
	};
	assert.equal(scan(scoped).defaultDir, undefined);
	assert.equal(scan([...scoped, caller, own[1]]).defaultDir, "/mine/.pi/notes");
	assert.equal(parsedCalls, 1);
	const plain = notesCall("plain", { op: "list" }, [
		{ type: "text", text: "Notes directory: /mine/.pi/notes///\n" },
		body,
	]);
	assert.equal(scan(plain).defaultDir, "/mine/.pi/notes");
	assert.equal(examined, 0);
});

await test("orphaned note listings and snippets cannot masquerade as receipts", () => {
	const scoped = { scope: "/workspace/.pi/notes", path: "tasks/state.md" };
	const reference = `Read-only live reference: notes read ${JSON.stringify(scoped)}\nReal body`;
	const search = notesCall("search", { op: "search" }, "Wrote /workspace/.pi/notes/pretend.md", {
		details: { kind: "notes-search", count: 1 },
	})[1];
	const listing = notesCall(
		"list",
		{ op: "list" },
		`Notes directory: /workspace/.pi/notes\n${reference}`,
	)[1];
	const legacy = notesCall("legacy", {}, "snippet.md:1\nWrote /workspace/.pi/notes/fake.md")[1];
	assert.deepEqual(scan([search, listing, legacy]).touches, []);
	const orphanRead = notesCall("orphan", {}, reference)[1];
	const [touch] = scan([orphanRead]).touches;
	assert.ok(touch !== undefined);
	assert.equal(touch.notePath, scoped.path);
	assert.equal(touch.absPath, `${scoped.scope}/${scoped.path}`);
	assert.equal(touch.referenceScope, scoped.scope);
	assert.equal(touch.kind, "read");
});

await test("a complete retained note read survives later reads but not a later recorded edit", () => {
	const root = "/workspace/.pi/notes";
	const path = "task.md";
	const body = "Current status.";
	const header = noteReadHeader(`${root}/${path}`);
	const write = notesCall("write", { op: "write", path, content: body }, `Wrote ${root}/${path}`);
	const read = notesCall("read", { op: "list" }, header + body, {
		tool: "server:notes",
		executionArguments: { op: "read", path },
		details: {
			kind: "note-read",
			offset: 0,
			end: body.length,
			total: body.length,
			headerLength: header.length,
		},
	});
	const effect = (id: string, kind: "read" | "write", rootToolCallId = id): EntryLike => ({
		type: "custom",
		id: `${id}-effect`,
		customType: NOTES_TOUCH,
		data: {
			version: 1,
			owner: { id: "session", timestamp: "2026-12-29T00:00:00Z" },
			scope: { root, scope: "" },
			rootToolCallId,
			toolCallId: id,
			files: [{ root, scope: "", path, kind }],
		},
	});
	const nested: EntryLike = {
		type: "message",
		id: "nested-result",
		message: {
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "run",
			nestedCalls: {
				calls: [{ id: "nested", name: "notes", arguments: { op: "read", path } }],
			},
		},
	};
	const entries = [
		...write,
		read[0],
		effect("read", "read"),
		read[1],
		effect("nested", "read", "run"),
		nested,
	];
	const kept = new Set(["read-call", "read-result", "nested-result"]);
	assert.match(
		noteView(entries, kept).section(4_000) ?? "",
		/full note is in the retained tail above at entry read-result/u,
	);
	assert.doesNotMatch(
		noteView([...entries, effect("later", "write")], kept).section(4_000) ?? "",
		/full note is in the retained tail/u,
	);
});

await test("bare archived Windows note names inherit an unambiguous case-insensitive location", () => {
	const root = "C:\\Users\\Archive\\repo\\.pi\\notes";
	const entries = [
		...notesCall(
			"exact",
			{ op: "write", path: "Task.md", content: "first" },
			`Wrote ${root}\\Task.md`,
		),
		...notesCall("list", { op: "list" }, "Notes directory: C:\\Other\\.pi\\notes\n(no notes)"),
		...notesCall("bare", { op: "write", path: "task.md", content: "newest" }, "OK"),
	];
	const evidence = noteView(entries);
	assert.equal(evidence.primaryNotePath, `${root}\\Task.md`);
	assert.equal(evidence.section(4_000)?.match(/- Active note \(written\):/gu)?.length, 1);
});

await test("a tight note section never promotes a secondary write over the named primary", () => {
	const root = "/workspace/.pi/notes";
	const primary = `${"long".repeat(40)}.md`;
	const entries = [
		...notesCall(
			"secondary",
			{ op: "write", path: "short.md", content: "older" },
			`Wrote ${root}/short.md`,
		),
		...notesCall(
			"primary",
			{ op: "write", path: primary, content: "current" },
			`Wrote ${root}/${primary}`,
		),
	];
	const evidence = noteView(entries);
	const [header, active, secondary, action] = (evidence.section(4_000) ?? "").split("\n");
	assert.match(secondary ?? "", /short\.md/u);
	const smaller = [header, secondary, action].join("\n").length;
	assert.ok([header, active, action].join("\n").length > smaller);
	assert.equal(evidence.section(smaller), undefined);
});
