import assert from "node:assert/strict";
import { test } from "node:test";
import {
	appendFileSync,
	linkSync,
	mkdirSync,
	mkdtempDisposableSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteReadHeader, type EntryLike, type MessageLike } from "../../src/core-contracts.ts";
import { addressOf, NOTES_TOUCH, scopeNoteRelative } from "../../src/note-scopes.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { scope, record, evidence } from "./note-evidence-fixture.ts";

await test("note scopes follow the filesystem's case rules for existing and missing paths", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-case-"));
	const root = join(dir.path, "Notes");
	const alias = join(dir.path, "notes");
	mkdirSync(root);
	writeFileSync(join(root, "Task.md"), "checkpoint");
	const stat = statSync(root);
	const aliasStat = statSync(alias, { throwIfNoEntry: false });
	const insensitive = stat.ino === aliasStat?.ino && stat.dev === aliasStat.dev;
	const project = { root, scope: "" };
	for (const name of ["Task.md", "New/Next.md"]) {
		const expected = { ...project, path: name };
		assert.deepEqual(addressOf(join(root, name), [project]), expected);
		assert.equal(scopeNoteRelative(project, join(root, name)), name);
		const alternate = join(alias, name);
		if (insensitive) {
			assert.deepEqual(addressOf(alternate, [project]), expected);
			assert.equal(scopeNoteRelative(project, alternate), name);
		} else {
			assert.equal(addressOf(alternate, [project]), undefined);
			assert.throws(() => scopeNoteRelative(project, alternate), /use a relative path/u);
		}
	}
});

await test("only an intact retained read restores the full text of a previously written note", () => {
	const path = "task.md";
	const header = noteReadHeader(`${scope.root}/${path}`);
	const body = "current state";
	const write: EntryLike = {
		type: "message",
		id: "write",
		message: {
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "batch",
			nestedCalls: {
				calls: [
					{
						name: "notes",
						status: "ok",
						arguments: { op: "write", path, content: body },
						result: `Wrote ${scope.root}/${path}`,
					},
				],
			},
		},
	};
	const readCall = {
		type: "toolCall",
		id: "read",
		name: "notes",
		arguments: { op: "read", path },
	};
	const readRecord = record("read-record", "read", [{ ...scope, path, kind: "read" }], "read");
	const call: EntryLike = {
		type: "message",
		id: "call",
		message: { role: "assistant", content: [readCall] },
	};
	const details = {
		kind: "note-read",
		offset: 0,
		end: body.length,
		total: body.length,
		headerLength: header.length,
	};
	const read: MessageLike = {
		role: "toolResult",
		toolName: "notes",
		toolCallId: "read",
		isError: false,
		content: header + body,
		details,
	};
	function render({
		message = read,
		shown = message,
		later = [],
		kept = true,
		before = [call, readRecord],
	}: {
		message?: MessageLike;
		shown?: MessageLike;
		later?: readonly EntryLike[];
		kept?: boolean;
		before?: readonly EntryLike[];
	} = {}): string {
		const result = { type: "message", id: "result", message };
		const entries = [write, ...before, result, ...later];
		const projected = evidence(entries).projected.map((item) =>
			item.sourceEntry === result ? { sourceEntry: result, messages: [shown] } : item,
		);
		return (
			sessionNotesEvidence(entries, entries, projected, {
				retained: new Set([
					"call",
					...(kept ? ["result"] : []),
					...later.map((e) => e.id ?? ""),
				]),
				span: { firstId: "call", lastId: later.at(-1)?.id ?? "result" },
			}).section(10_000) ?? ""
		);
	}
	const restored = render();
	assert.match(restored, /full note.*entry result/u);
	assert.doesNotMatch(restored, /read this note|Read task\.md|latest full write/u);
	const append: EntryLike = {
		type: "message",
		id: "append",
		message: {
			role: "toolResult",
			toolName: "notes",
			toolCallId: "append",
			content: `Appended to ${scope.root}/${path}`,
		},
	};
	const edited = render({ later: [append] });
	assert.match(edited, /read full note now/u);
	assert.match(edited, /Read task\.md /u);
	const newer = render({
		later: [
			{
				...append,
				message: { ...append.message, content: `Appended to ${scope.root}/next.md` },
			},
		],
	});
	assert.match(newer, /task\.md .*full note.*entry result/u);
	assert.match(newer, /Read next\.md /u);
	const other = noteReadHeader("/another/.pi/notes/task.md");
	const appendCall = {
		...readCall,
		id: "append",
		arguments: { op: "append", path, content: " more" },
	};
	const mutation = record("mutation", "append", [{ ...scope, path, kind: "write" }], "append");
	const omitted = [
		{ ...call, id: "change", message: { role: "assistant", content: [appendCall] } },
		mutation,
		append,
		{ type: "context_edit", targetId: "change", replacement: null },
		{ type: "context_edit", targetId: "append", replacement: null },
	];
	const parallel = [
		{ ...call, message: { role: "assistant", content: [appendCall, readCall] } },
		readRecord,
		mutation,
		append,
	];
	const namespaced = {
		...call,
		message: { role: "assistant", content: [{ ...readCall, namespace: "other" }] },
	};
	const partial = {
		type: "message",
		id: "page",
		message: {
			...read,
			toolCallId: "next",
			content: header + "new",
			details: { ...details, end: 3, total: 25 },
		},
	};
	const laterRead = {
		...call,
		id: "next-call",
		message: { role: "assistant", content: [{ ...readCall, id: "next" }] },
	};
	const laterRecord = record("next-record", "next", [{ ...scope, path, kind: "read" }], "next");
	const hidden = render({ later: omitted });
	assert.doesNotMatch(hidden, / more|mutation|entry append/u);
	const sameLength = {
		...partial,
		message: { ...partial.message, details: { ...details, end: 3 } },
	};
	for (const missing of [
		hidden,
		render({ before: parallel }),
		render({ later: [laterRead, laterRecord, partial] }),
		render({ later: [laterRead, laterRecord, sameLength] }),
		render({ before: [namespaced, readRecord] }),
		render({ before: [call] }),
		render({ message: { ...read, details: { ...details, end: body.length - 1 } } }),
		render({ message: { ...read, details: { ...details, offset: 1 } } }),
		render({ message: { ...read, content: header + body.slice(1) } }),
		render({
			message: {
				...read,
				content: other + body,
				details: { ...details, headerLength: other.length },
			},
		}),
		render({ message: { ...read, isError: true } }),
		render({ message: { ...read, namespace: "other" } }),
		render({ message: { ...read, details: undefined } }),
		render({ shown: { ...read, content: header + "x".repeat(body.length) } }),
		render({ kept: false }),
		render({ later: [{ ...write, id: "later-write" }] }),
	]) {
		assert.match(missing, /read (?:this|full) note(?: on its path)? now/u);
		assert.match(missing, /Read (?:\/workspace\/\.pi\/notes\/)?task\.md /u);
	}
});

await test("a hidden change through another spelling invalidates only the same live note", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-alias-"));
	const root = join(dir.path, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const path = "café-ß-İ.md";
	const file = join(root, path);
	const header = noteReadHeader(file);
	const read: EntryLike[] = [
		{
			type: "message",
			id: "write",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "write",
				content: `Wrote ${file}`,
			},
		},
		{
			type: "message",
			id: "call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "notes",
						id: "read",
						arguments: { op: "read", path },
					},
				],
			},
		},
		record("read-record", "read", [{ root, scope: "", path, kind: "read" }], "read"),
		{
			type: "message",
			id: "result",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "read",
				isError: false,
				content: `${header}old`,
				details: {
					kind: "note-read",
					headerLength: header.length,
					offset: 0,
					end: 3,
					total: 3,
				},
			},
		},
	];
	function afterChange(alias: string): string {
		const changed = record(
			"change",
			"append",
			[{ root, scope: "", path: alias, kind: "write" }],
			"append",
		);
		const text = sessionNotesEvidence(read, [...read, changed], evidence(read).projected, {
			retained: new Set(["call", "result"]),
			span: { firstId: "call", lastId: "result" },
		}).section(10_000);
		assert.ok(text !== undefined);
		assert.doesNotMatch(text, /entry change/u);
		return text;
	}
	assert.ok(afterChange("Café-ß-İ.md").includes(`Read ${path} `));
	for (const alias of [
		"Café-ß-İ.md",
		"cafe\u0301-ß-İ.md",
		"café-ẞ-İ.md",
		"café-ß-i\u0307.md",
		"different.md",
	]) {
		writeFileSync(file, "old");
		const target = join(root, alias);
		writeFileSync(target, "new");
		const a = statSync(file);
		const b = statSync(target);
		const sameFile = a.dev === b.dev && a.ino === b.ino;
		const expected = sameFile ? `Read ${path} ` : `Use the retained text of ${path} `;
		assert.ok(afterChange(alias).includes(expected), alias);
	}
	const real = join(root, "target.md");
	unlinkSync(file);
	writeFileSync(real, "old");
	symlinkSync(real, file);
	appendFileSync(real, " more");
	assert.ok(afterChange("target.md").includes(`Read ${path} `));
	unlinkSync(file);
	writeFileSync(file, "old");
	for (const link of [symlinkSync, linkSync]) {
		unlinkSync(real);
		link(file, real);
		appendFileSync(real, " more");
		assert.ok(afterChange("target.md").includes(`Read ${path} `));
	}
});

await test("a retained note read is recognized by admitted arguments and its original caller", () => {
	const root = "/workspace/.pi/notes";
	const path = "task.md";
	const body = "Current status.";
	const header = noteReadHeader(`${root}/${path}`);
	const write: EntryLike = {
		type: "message",
		id: "write-result",
		message: {
			role: "toolResult",
			toolName: "codemode",
			nestedCalls: {
				calls: [
					{
						name: "notes",
						status: "ok",
						arguments: { op: "write", path, content: body },
						result: `Wrote ${root}/${path}`,
					},
				],
			},
		},
	};
	const effect: EntryLike = {
		type: "custom",
		id: "read-effect",
		customType: NOTES_TOUCH,
		data: {
			version: 1,
			owner: { id: "session", timestamp: "2026-12-29T00:00:00Z" },
			scope: { root, scope: "" },
			rootToolCallId: "read",
			toolCallId: "read",
			files: [{ root, scope: "", path, kind: "read" }],
		},
	};
	const result: EntryLike = {
		type: "message",
		id: "read-result",
		message: {
			role: "toolResult",
			toolName: "notes",
			toolCallId: "read",
			isError: false,
			content: header + body,
			details: {
				kind: "note-read",
				offset: 0,
				end: body.length,
				total: body.length,
				headerLength: header.length,
			},
		},
	};
	for (const edited of [false, true]) {
		const read = {
			type: "toolCall",
			id: "read",
			name: "notes",
			arguments: { op: edited ? "read" : "list", path },
			executionArguments: { op: "read", path },
		};
		const replacement = [{ type: "text", text: "Read the current state." }, read];
		const call: EntryLike = {
			type: "message",
			id: "read-call",
			message: { role: "assistant", content: [read] },
		};
		const edit: EntryLike = {
			type: "context_edit",
			id: "edit",
			targetId: "read-call",
			replacement: { content: replacement },
		};
		const entries = [write, call, effect, result, ...(edited ? [edit] : [])];
		const projected = entries.flatMap((sourceEntry) =>
			sourceEntry.message === undefined
				? []
				: [
						{
							sourceEntry,
							messages: [
								sourceEntry === call && edited
									? { ...sourceEntry.message, content: replacement }
									: sourceEntry.message,
							],
						},
					],
		);
		const section =
			sessionNotesEvidence(entries, entries, projected, {
				retained: new Set(["read-call", "read-result"]),
				span: { firstId: "read-call", lastId: "read-result" },
			}).section(10_000) ?? "";
		assert.match(section, /full note.*entry read-result/u);
		assert.doesNotMatch(section, /read full note now/u);
	}
});
