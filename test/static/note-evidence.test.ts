import assert from "node:assert/strict";
import {
	appendFileSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { noteReadHeader, type EntryLike, type MessageLike } from "../../src/core-contracts.ts";
import { FILE_TARGET } from "../../src/core-tool-paths.ts";
import { sessionNoteTouches } from "../../src/note-evidence.ts";
import { verifiedNoteOperations } from "../../src/note-tool-effects.ts";
import {
	addressOf,
	NOTES_TOUCH,
	scopeNoteRelative,
	type NoteTouchRecord,
} from "../../src/note-scopes.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";

const scope = { root: "/workspace/.pi/notes", scope: "" };
const owner = { id: "child", timestamp: "2026-11-12T00:00:00Z" };
function record(
	id: string,
	toolCallId: string,
	files: NoteTouchRecord["files"],
	rootToolCallId = "batch",
): EntryLike {
	return {
		type: "custom",
		id,
		customType: NOTES_TOUCH,
		data: { version: 1, owner, scope, rootToolCallId, toolCallId, files },
	};
}
function evidence(entries: readonly EntryLike[]) {
	return {
		branch: entries,
		allEntries: entries,
		projected: entries.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		})),
		retained: new Set<string>(),
	};
}

await test("note scopes follow the filesystem's case rules for existing and missing paths", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-case-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "Notes");
	const alias = join(dir, "notes");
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

await test("bare writes use branch file targets even when custom entries project no messages", () => {
	const notePath = "task\u00a0plan.md";
	const path = join(scope.root, notePath);
	const call = {
		type: "toolCall",
		id: "write",
		name: "write",
		arguments: { path, content: "plan" },
	};
	const entries: EntryLike[] = [
		{ type: "message", id: "call", message: { role: "assistant", content: [call] } },
		record("touch", call.id, [{ ...scope, path: notePath, kind: "write" }], call.id),
		{
			type: "custom",
			id: "target",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: call.id, path },
		},
		{
			type: "message",
			id: "result",
			message: { role: "toolResult", toolName: "write", toolCallId: call.id, isError: false },
		},
	];
	const input = evidence(entries);
	assert.deepEqual(
		sessionNoteTouches(input).touches.map((touch) => [touch.notePath, touch.kind, touch.owner]),
		[[notePath, "full-write", owner]],
	);
	const projected = input.projected.map((item) =>
		item.sourceEntry.id === "result" ? { ...item, messages: [] } : item,
	);
	assert.deepEqual(sessionNoteTouches({ ...input, projected }).touches, []);
});

await test("native note inference follows recorded targets rather than an aliased argument", () => {
	const path = `${scope.root}/plain name.md`;
	const exact = `${scope.root}/\u3000plain\u00a0name.md\u202f`;
	const entries = [exact, "/workspace/@.pi/notes/plain name.md"].flatMap<EntryLike>(
		(workingTarget, index) => {
			const id = `write-${index}`;
			const call = {
				type: "toolCall",
				id,
				name: "write",
				arguments: { path, content: "kept" },
			};
			return [
				{ type: "message", id, message: { role: "assistant", content: [call] } },
				{
					type: "message",
					id: `${id}-result`,
					message: {
						role: "toolResult",
						toolCallId: id,
						toolName: "write",
						details: { workingPath: path, workingTarget },
					},
				},
			];
		},
	);
	assert.deepEqual(
		sessionNoteTouches(evidence(entries)).touches.map((touch) => [
			touch.absPath,
			touch.notePath,
		]),
		[[exact, "\u3000plain\u00a0name.md\u202f"]],
	);
});

await test("absolute write_files receipts prove retained full writes despite aliased inputs", () => {
	const files = [
		{ path: "~/.pi/notes/note-a.md", mode: "create", content: "home checkpoint" },
		{ path: "note-b.md", mode: "replace", content: "relative checkpoint" },
		{ path: "./note-c.md", mode: "replace", content: "rewritten checkpoint" },
		{ path: "cleared.md", mode: "replace", content: "" },
	];
	const receipts = [
		["/home/user/.pi/notes/note-a.md", "create", 15],
		[`${scope.root}/note-b.md`, "replace", 19],
		[`${scope.root}/note-c.md`, "rewrite", 20],
		[`${scope.root}/cleared.md`, "rewrite", 0],
	] as const;
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "batch-call",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "batch", name: "write_files", arguments: { files } },
				],
			},
		},
		{
			type: "message",
			id: "batch-result",
			message: {
				role: "toolResult",
				toolCallId: "batch",
				toolName: "write_files",
				details: {
					modifiedFiles: receipts.map(([path]) => path),
					files: receipts.map(([path, operation, bytesAfter]) => ({
						path,
						operation,
						bytesAfter,
						status: "applied",
					})),
				},
			},
		},
	];
	const input = { ...evidence(entries), retained: new Set(["batch-call", "batch-result"]) };
	assert.deepEqual(
		sessionNoteTouches(input).touches.map(({ notePath, kind }) => [notePath, kind]),
		[
			["note-a.md", "full-write"],
			["note-b.md", "full-write"],
			["note-c.md", "full-write"],
			["cleared.md", "clear"],
		],
	);
	const rendered = sessionNotesEvidence(entries, entries, input.projected, {
		retained: input.retained,
		span: { firstId: "batch-call", lastId: "batch-result" },
	}).section(10_000);
	assert.match(rendered ?? "", /latest full write .* already visible above at entry batch-call/u);
	assert.doesNotMatch(rendered ?? "", /partial edits|read full note|cleared\.md/u);
});

for (const withArguments of [false, true]) {
	await test(`completed clear/delete effects replace adoption without losing other files (arguments=${withArguments})`, () => {
		const entries: EntryLike[] = [
			record("adopt-clear", "edit", [{ ...scope, path: "clear.md", kind: "adopt" }]),
			record("adopt-delete", "edit", [{ ...scope, path: "delete.md", kind: "adopt" }]),
			record("separate-adoption", "edit", [{ ...scope, path: "keep.md", kind: "adopt" }]),
			record("finished", "edit", [
				{ ...scope, path: "clear.md", kind: "clear" },
				{ ...scope, path: "delete.md", kind: "delete" },
			]),
			{
				type: "message",
				id: "receipt",
				message: {
					role: "toolResult",
					toolName: "codemode",
					toolCallId: "batch",
					content: "Finished",
					nestedCalls: {
						calls: [
							{
								id: "edit",
								name: "replace_text",
								status: "ok",
								...(withArguments
									? {
											arguments: {
												files: [
													{
														path: "/workspace/.pi/notes/clear.md",
														edits: [
															{
																oldText: "small existing note",
																newText: "",
															},
														],
													},
												],
											},
										}
									: {}),
							},
						],
					},
				},
			},
		];
		const input = evidence(entries);
		const touches = sessionNoteTouches(input).touches;
		assert.deepEqual(
			touches.map(({ notePath, kind }) => [notePath, kind]),
			[
				["keep.md", "observed-write"],
				["clear.md", "clear"],
				["delete.md", "clear"],
			],
		);
		const rendered = sessionNotesEvidence(entries, entries, input.projected, {
			retained: input.retained,
			span: undefined,
		}).section(10_000);
		assert.doesNotMatch(rendered ?? "", /clear\.md|delete\.md/u);
		assert.match(rendered ?? "", /keep\.md/u);
	});
}

await test("same-receipt calls replay a clear before a later write", () => {
	const entries: EntryLike[] = [
		record("clear", "first", [{ ...scope, path: "task.md", kind: "clear" }]),
		record("write", "second", [{ ...scope, path: "task.md", kind: "write" }]),
		{
			type: "message",
			id: "receipt",
			message: {
				role: "toolResult",
				toolName: "codemode",
				toolCallId: "batch",
				content: "Finished",
				nestedCalls: {
					calls: [
						{
							id: "first",
							name: "notes",
							status: "ok",
							arguments: { op: "write", path: "task.md", content: "" },
							result: "Wrote /workspace/.pi/notes/task.md",
						},
						{
							id: "second",
							name: "notes",
							status: "ok",
							arguments: { op: "write", path: "task.md", content: "restored" },
							result: "Wrote /workspace/.pi/notes/task.md",
						},
					],
				},
			},
		},
	];
	const input = evidence(entries);
	const touches = sessionNoteTouches(input).touches;
	assert.deepEqual(
		touches.map(({ kind }) => kind),
		["clear", "observed-write"],
	);
	assert.match(
		sessionNotesEvidence(entries, entries, input.projected, {
			retained: input.retained,
			span: undefined,
		}).section(10_000) ?? "",
		/Active note \(written\): task\.md/u,
	);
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

await test("a hidden change through another spelling invalidates only the same live note", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-alias-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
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

await test("rollover recovers notes written in a background codemode completion", () => {
	const done: EntryLike = {
		type: "custom_message",
		id: "completed",
		customType: "codemode-background",
		display: true,
		content: "Background run finished",
		details: {
			runId: "script",
			isError: false,
			nestedCalls: {
				complete: true,
				calls: [
					{
						id: "script/1",
						name: "notes",
						status: "ok",
						arguments: { op: "write", path: "task.md", content: "resume here" },
					},
					{
						id: "script/2",
						name: "notes",
						status: "error",
						arguments: { op: "write", path: "failed.md", content: "failed" },
					},
				],
			},
		},
	};
	const input = evidence([done]);
	const projected = [
		{
			sourceEntry: done,
			messages: [{ role: "custom", customType: done.customType, details: done.details }],
		},
	];
	const rendered = sessionNotesEvidence(input.branch, input.allEntries, projected, {
		retained: new Set(["completed"]),
		span: undefined,
	}).section(10_000);
	assert.match(rendered ?? "", /Active note \(written\): task\.md.*read this note now/u);
	assert.doesNotMatch(rendered ?? "", /failed\.md/u);
});

await test("write_files empty replacement preserving a 3-byte UTF-8 BOM stays classified as clear", () => {
	const target = "/workspace/.pi/notes/bom-clear.md";
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "call-bom",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-bom",
						name: "write_files",
						arguments: {
							files: [{ path: target, content: "", mode: "replace" }],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "result-bom",
			message: {
				role: "toolResult",
				toolCallId: "tc-bom",
				toolName: "write_files",
				content: "Replaced bom-clear.md",
				details: {
					modifiedFiles: [target],
					files: [
						{ path: target, operation: "rewrite", status: "applied", bytesAfter: 3 },
					],
				},
			},
		},
	];
	const input = evidence(entries);
	assert.deepEqual(
		sessionNoteTouches(input).touches.map(({ notePath, kind }) => [notePath, kind]),
		[["bom-clear.md", "clear"]],
	);
});

await test("apply_patch relative update after a move in the same batch stays classified as edit", () => {
	const movedSource = "/workspace/src/old.ts";
	const movedDest = "/workspace/src/new.ts";
	const noteTarget = "/workspace/.pi/notes/task.md";
	const patchArgs = {
		input: [
			"*** Begin Patch",
			"*** Update File: src/old.ts",
			"*** Move to: src/new.ts",
			"@@",
			"-a",
			"+b",
			"*** Update File: .pi/notes/task.md",
			"@@",
			"-old line",
			"+new line",
			"*** End Patch",
		].join("\n"),
	};
	const patchDetails = {
		modifiedFiles: [movedSource, movedDest, noteTarget],
		files: [
			{
				path: movedSource,
				moveTo: movedDest,
				operation: "move",
				status: "applied",
				bytesAfter: 2,
			},
			{
				path: noteTarget,
				operation: "patch",
				status: "applied",
				bytesAfter: 9,
			},
		],
	};
	assert.deepEqual(
		verifiedNoteOperations("apply_patch", patchArgs, {
			isError: false,
			details: patchDetails,
		}),
		[
			{ path: movedSource, action: "delete" },
			{ path: movedDest, action: "create" },
			{ path: noteTarget, action: "edit" },
		],
	);
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "call-patch",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-patch",
						name: "apply_patch",
						arguments: patchArgs,
					},
				],
			},
		},
		{
			type: "message",
			id: "result-patch",
			message: {
				role: "toolResult",
				toolCallId: "tc-patch",
				toolName: "apply_patch",
				content: "Patched 2 files",
				details: patchDetails,
			},
		},
	];
	const input = evidence(entries);
	assert.deepEqual(
		sessionNoteTouches(input).touches.map(({ notePath, kind }) => [notePath, kind]),
		[["task.md", "partial-write"]],
	);
});

await test("apply_patch treats the intermediate destination of chained moves as a deletion", () => {
	const a = join(scope.root, "a.md");
	const b = join(scope.root, "b.md");
	const c = join(scope.root, "c.md");
	const input = {
		input: `*** Begin Patch\n*** Update File: ${a}\n*** Move to: ${b}\n*** Update File: ${b}\n*** Move to: ${c}\n*** End Patch`,
	};
	assert.deepEqual(
		verifiedNoteOperations("apply_patch", input, {
			isError: false,
			details: {
				modifiedFiles: [a, b, c],
				files: [
					{ path: a, moveTo: b, operation: "move", status: "applied", bytesAfter: 10 },
					{ path: b, moveTo: c, operation: "move", status: "applied", bytesAfter: 10 },
				],
			},
		}),
		[
			{ path: a, action: "delete" },
			{ path: b, action: "delete" },
			{ path: c, action: "create" },
		],
	);
});

await test("a move receipt recognizes normalized destination paths without a matching operation", () => {
	const from = `${scope.root}/first.md`;
	const to = `${scope.root}/final.md`;
	assert.deepEqual(
		verifiedNoteOperations("apply_patch", "", {
			isError: true,
			details: {
				modifiedFiles: [from, to],
				files: [
					{
						path: `${scope.root}/./first.md`,
						moveTo: `${scope.root}/dir/../final.md`,
						operation: "move",
						bytesAfter: 0,
					},
				],
			},
		}),
		[
			{ path: from, action: "delete" },
			{ path: to, action: "create" },
		],
	);
});

await test("repeated paths use the last action and a clear needs matching byte evidence", () => {
	const path = `${scope.root}/task.md`;
	const files = [
		{ path, content: "old" },
		{ path: `${scope.root}/./task.md`, content: "" },
	];
	const committed = (bytesAfter: number) =>
		verifiedNoteOperations(
			"write_files",
			{ files },
			{
				isError: false,
				details: {
					modifiedFiles: [path],
					files: [
						{ path, operation: "rewrite", bytesAfter: 99 },
						{ path, operation: "rewrite", bytesAfter },
					],
				},
			},
		);
	assert.deepEqual(committed(3), [{ path, action: "clear" }]);
	assert.deepEqual(committed(4), [{ path, action: "write" }]);

	const partial = verifiedNoteOperations(
		"write_files",
		{
			files: [
				{ path: "missing-relative.md", content: "" },
				{ path: "task.md", content: "new" },
			],
		},
		{
			isError: true,
			details: {
				modifiedFiles: [path],
				files: [{ path, operation: "rewrite", bytesAfter: 3 }],
			},
		},
	);
	assert.deepEqual(partial, [{ path, action: "write" }]);
});
