import assert from "node:assert/strict";
import { test } from "node:test";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_HANDOFF_CHARS,
	posthorseDetails,
	type EntryLike,
	type MessageLike,
} from "../../src/core-contracts.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { FILE_TARGET } from "../../src/core-tool-paths.ts";
import {
	entryDirectories,
	sessionHasChangeDir,
	workingSet,
} from "../../src/recovery-working-set.ts";

const cwd = process.cwd();

function reply(id: string, content: unknown = []): EntryLike {
	return { type: "message", id, message: { role: "assistant", content } };
}

function operation(
	id: string,
	name: string,
	args: unknown,
	result: Pick<MessageLike, "content" | "details" | "isError" | "nestedCalls"> = {},
): EntryLike[] {
	return [
		reply(`${id}-call`, [{ type: "toolCall", id, name, arguments: args }]),
		{
			type: "message",
			id: `${id}-result`,
			message: { role: "toolResult", toolCallId: id, toolName: name, ...result },
		},
	];
}

function recover(
	entries: readonly EntryLike[],
	retainedEntryIds = new Set<string>(),
	limit = MAX_HANDOFF_CHARS,
) {
	const projected = entries.map((sourceEntry) => ({
		sourceEntry,
		messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
	}));
	return buildAutoRecovery(entries, projected, limit, {
		ownerQuestionRegistered: false,
		retainedEntryIds,
		cwd,
	});
}

function handoff(
	entries: readonly EntryLike[],
	retainedEntryIds = new Set<string>(),
	limit = MAX_HANDOFF_CHARS,
): string {
	return recover(entries, retainedEntryIds, limit).handoff;
}

function indexLines(record: string): readonly string[] {
	const section = record.split("\n\n").find((part) => part.startsWith("Working set ("));
	return section?.split("\n").slice(1) ?? [];
}

await test("nested covered receipts stay out of the index and prepared failures are reconciled", () => {
	const [launch, result] = operation(
		"script",
		"codemode",
		{},
		{
			details: {
				calls: [
					{
						name: "write",
						status: "ok",
						error: "disk full",
						arguments: { path: "failed.ts" },
					},
					{
						name: "edit",
						status: "ok",
						isError: true,
						arguments: { path: "also-failed.ts" },
					},
					{ name: "edit", input: { path: "covered.ts" } },
				],
			},
		},
	);
	assert.ok(launch && result);
	const caller = { ...launch, retained: false, prepared: true, cwd };
	const receipt = { ...result, retained: false, prepared: false, cwd };
	const fileOps = { written: ["failed.ts"], edited: ["also-failed.ts"] };
	const hidden = workingSet([caller, receipt], new Set(), 2_000, { cwd, fileOps });
	assert.deepEqual(hidden.fileLists.modifiedFiles, [join(cwd, "covered.ts")]);
	assert.deepEqual(indexLines(hidden.index ?? ""), [`${join(cwd, "covered.ts")} (edited)`]);
	const covered = workingSet([caller, receipt], new Set([receipt]), 2_000, { cwd, fileOps });
	assert.deepEqual(covered.fileLists, hidden.fileLists);
	assert.equal(covered.index, undefined);
});

await test("archived Windows file paths and directory receipts use Windows syntax on any host", () => {
	const directory = {
		type: "custom_message",
		id: "directory",
		customType: "change-working-dir:context",
		details: { cwd: "C:\\Users\\Archive\\repo" },
	};
	const [launch, result] = operation(
		"script",
		"codemode",
		{},
		{
			nestedCalls: {
				calls: [
					{ name: "read", args: { path: "src\\File.ts" } },
					{ name: "read", args: '{"path":"file:///C:/Users/Archive/repo/src/file.ts"}' },
					{ name: "change_dir", input: { path: "@/mnt/c/Users/Archive/repo" } },
					{
						name: "read",
						executionArguments: { path: "c:/users/archive/repo/src/file.ts" },
						arguments: { path: "wrong.ts" },
					},
					{ name: "change_dir", args: { path: "/c/Users/Archive/repo" } },
					{ name: "write", arguments: { path: "~\\state.txt" } },
				],
			},
		},
	);
	assert.ok(launch && result && launch.id !== undefined);
	const directories = entryDirectories([directory, launch, result], cwd);
	const archived = directories.get(launch.id);
	assert.equal(archived, directory.details.cwd);
	assert.equal(sessionHasChangeDir([launch, result]), true);
	const recovered = workingSet(
		[
			{ ...launch, cwd: archived, retained: false },
			{ ...result, cwd: archived, retained: false },
		],
		new Set(),
		2_000,
	);
	assert.deepEqual(
		recovered.fileLists.readFiles.map((file) => file.toLowerCase()),
		["c:\\users\\archive\\repo\\src\\file.ts"],
	);
	assert.deepEqual(recovered.fileLists.modifiedFiles, [
		win32.join(process.platform === "win32" ? homedir() : "C:\\Users\\Archive", "state.txt"),
	]);
});

await test("double leading slashes do not turn POSIX recovery paths into Windows shares", (t) => {
	t.mock.property(process, "platform", "linux");
	const entries = operation(
		"read",
		"read",
		{ path: "//repo/src/app.ts" },
		{ content: "line" },
	).map((entry) => Object.assign(entry, { retained: false }));
	const recovered = workingSet(entries, new Set(), 2_000);
	assert.deepEqual(recovered.fileLists.readFiles, ["/repo/src/app.ts"]);
	assert.deepEqual(indexLines(recovered.index ?? ""), ["/repo/src/app.ts (read L1)"]);
	const windows = entries.map((entry) => Object.assign(entry, { cwd: "C:\\project" }));
	assert.deepEqual(workingSet(windows, new Set(), 2_000).fileLists.readFiles, [
		"\\\\repo\\src\\app.ts",
	]);
});

await test("Windows skips drive-less receipt targets and recorded working directories", (t) => {
	t.mock.property(process, "platform", "win32");
	const base = "C:\\repo";
	const directory = {
		type: "custom_message",
		id: "directory",
		customType: "change-working-dir:context",
		details: { cwd: "/foo/bar" },
	};
	const fromDetail = operation(
		"detail",
		"read",
		{ path: "unresolved.ts" },
		{
			details: { workingTarget: "/foo/bar", workingPath: "D:\\live\\detail.ts" },
			content: "line",
		},
	);
	const fromMarker = operation(
		"marker",
		"read",
		{ path: "unresolved.ts" },
		{
			details: { workingTarget: "/foo/bar" },
			content: "line",
		},
	);
	const entries = [...fromDetail, ...fromMarker].map((entry) =>
		Object.assign(entry, { retained: false, cwd: base }),
	);
	const recovered = workingSet(entries, new Set(), 2_000, {
		fileTargets: new Map([["marker", "D:\\live\\marker.ts"]]),
	});
	assert.deepEqual(recovered.fileLists.readFiles, ["D:\\live\\detail.ts", "D:\\live\\marker.ts"]);
	assert.equal(entryDirectories([directory, ...entries], base).size, 0);
	assert.equal(sessionHasChangeDir([directory]), false);
});

await test("ranged receipts cannot hide separate JSON reads on the same file", () => {
	const path = join(cwd, "state.json");
	const entries = [
		...operation("json", "read", { path, json: { path: "/rows" } }, { content: "[]" }),
		...operation("different-lines", "read", { path, offset: 8 }, { content: "other line" }),
		...operation("visible", "read", { path, limit: 1 }, { content: "first line" }),
	].map((entry) =>
		Object.assign(entry, { cwd, retained: entry.id?.startsWith("visible-") === true }),
	);
	assert.deepEqual(indexLines(workingSet(entries, new Set(), 2_000, { cwd }).index ?? ""), [
		`${path} (read; read L8)`,
	]);
});

await test("working-set line counting matches Pi without measuring read body bytes", (t) => {
	const large = "🌲 data about the project\n".repeat(2_500);
	const byteLength = t.mock.method(Buffer, "byteLength");
	const bodyMeasurements = () =>
		byteLength.mock.calls.filter(({ arguments: [value] }) => value === large).length;
	for (const content of ["", "\n", "a", "a\n", "a\r\n\r\n", large]) {
		const path = join(cwd, "logs");
		const lines = truncateHead(content).totalLines;
		const before = bodyMeasurements();
		const entries = operation("count", "read", { path }, { content }).map((entry) =>
			Object.assign(entry, { cwd, retained: false }),
		);
		let label = "read";
		if (lines > 0) {
			label = lines === 1 ? "read L1" : `read L1-${lines}`;
		}
		assert.deepEqual(indexLines(workingSet(entries, new Set(), 2_000).index ?? ""), [
			`${path} (${label})`,
		]);
		assert.equal(bodyMeasurements(), before);
	}
});

await test("working-set ranges count returned lines, not the slot after a final newline", () => {
	const record = handoff([
		...operation("whole", "read", { path: "whole" }, { content: "line\n".repeat(60) }),
		...operation("blank", "read", { path: "blank", offset: 4 }, { content: "a\r\n\r\n" }),
		...operation("last", "read", { path: "last", offset: 9, limit: 4 }, { content: "z\n" }),
		...operation(
			"tail",
			"read",
			{ path: "tail", offset: 99 },
			{
				content:
					"[Offset 99 is past the end: the file has 3 lines. Reading from line 2 instead.]\n\nb\nc\n",
			},
		),
		reply("answered"),
	]);
	assert.deepEqual(indexLines(record), [
		`${join(cwd, "tail")} (read L2-3)`,
		`${join(cwd, "last")} (read L9)`,
		`${join(cwd, "blank")} (read L4-5)`,
		`${join(cwd, "whole")} (read L1-60)`,
	]);
});

await test("the working set counts file text, not attachment captions or image omission notices", () => {
	function read(path: string, text: string, ...attachments: unknown[]): EntryLike[] {
		const content = [{ type: "text", text }, ...attachments];
		return operation(path, "read", { path }, { content });
	}
	const omitted = "[Image omitted: could not be converted to a supported inline image format.]";
	const reads = [
		...read("old.bmp", `Read image file [image/bmp]\n${omitted}`),
		...read("broken image.bmp", `Read image file broken image.bmp [image/bmp]\n${omitted}`),
		...read("help.txt", "Read image file [image/png]\nExample text."),
	];
	for (const attachment of [
		{ type: "image", mimeType: "image/png", data: "YQ==" },
		{ type: "audio", mimeType: "audio/wav", data: "YQ==" },
		{ type: "video", mimeType: "video/mp4", data: "YQ==" },
		{ type: "document", mimeType: "application/pdf", filename: "document", data: "YQ==" },
	]) {
		const { type, mimeType } = attachment;
		reads.push(...read(type, `Read ${type} file [${mimeType}]`, attachment));
	}
	assert.deepEqual(indexLines(handoff([...reads, reply("answered")])), [
		`${join(cwd, "document")} (read)`,
		`${join(cwd, "video")} (read)`,
		`${join(cwd, "audio")} (read)`,
		`${join(cwd, "image")} (read)`,
		`${join(cwd, "help.txt")} (read L1-2)`,
		`${join(cwd, "broken image.bmp")} (read)`,
		`${join(cwd, "old.bmp")} (read)`,
	]);
});

await test("only JSON selection suppresses the original file's line ranges", () => {
	const plain = operation(
		"plain",
		"read",
		{ path: "plain.json", json: false, offset: 2 },
		{
			content: "a\nb",
		},
	);
	const selected = operation(
		"select",
		"read",
		{ path: "select.json", json: { path: "/rows" } },
		{
			content: "[\n  4\n]",
		},
	);
	assert.deepEqual(indexLines(handoff([...plain, ...selected, reply("answered")])), [
		`${join(cwd, "select.json")} (read)`,
		`${join(cwd, "plain.json")} (read L2-3)`,
	]);
});

await test("the working set merges actual read ranges and marks confirmed edits", () => {
	const path = join(cwd, "src", "file.ts");
	const entries = [
		...operation("a", "read", { path: "./src/file.ts", limit: 3 }, { content: "a\nb\nc" }),
		...operation(
			"b",
			"read",
			{ path, offset: 3, limit: 20 },
			{
				content: "c\nd\ne\n\n[Showing lines 3-5 of 30. Use offset=6 to continue.]",
				details: { truncation: { outputLines: 3 } },
			},
		),
		...operation(
			"c",
			"read",
			{ path, offset: 6, limit: 2 },
			{
				content: "f\ng\n\n[23 more lines in file. Use offset=8 to continue.]",
			},
		),
		...operation("d", "read", { path, offset: 12 }, { content: "l\nm" }),
		...operation("edit", "edit", { path }),
		...operation("patch", "apply_patch", {
			input: "*** Begin Patch\n*** Add File: patch.ts\n+x\n*** End Patch",
		}),
		...operation("replace", "replace_text", { files: [{ path: "replace.ts" }] }),
		...operation("batch", "write_files", { files: [{ path: "batch.ts", mode: "create" }] }),
		...operation("write", "write", { path: "write.ts" }),
		...operation("failed", "read", { path: "failed.ts" }, { isError: true }),
		...operation("preview", "replace_text", { preview: true, files: [{ path: "preview.ts" }] }),
		...operation(
			"nested",
			"codemode",
			{ code: "Read and edit files" },
			{
				nestedCalls: {
					calls: [
						{
							name: "read",
							status: "ok",
							arguments: { path: "nested-read.ts", offset: 22 },
						},
						{ name: "edit", status: "ok", arguments: { path: "nested-edit.ts" } },
						{
							name: "read",
							status: "unfinished",
							arguments: { path: "unfinished.ts" },
						},
					],
				},
			},
		),
		reply("answered"),
		...operation("tail-overlap", "read", { path, offset: 2 }, { content: "b\nc" }),
		...operation("tail-only", "read", { path: "tail.ts" }, { content: "visible" }),
		...operation("evidence", "read", { path: "evidence.ts" }, { content: "still visible" }),
	];
	const record = handoff(
		entries,
		new Set(["tail-overlap-call", "tail-overlap-result", "tail-only-call", "tail-only-result"]),
	);
	assert.deepEqual(indexLines(record), [
		`${path} (read L1, L4-7, L12-13; edited)`,
		`${join(cwd, "nested-edit.ts")} (edited)`,
		`${join(cwd, "nested-read.ts")} (read)`,
		`${join(cwd, "write.ts")} (edited)`,
		`${join(cwd, "batch.ts")} (edited)`,
		`${join(cwd, "replace.ts")} (edited)`,
		`${join(cwd, "patch.ts")} (edited)`,
	]);
	assert.match(record, /still visible/);
	assert.doesNotMatch(record, /\[result entry (?:tail-only|tail-overlap)-result\]/u);
});

await test("a large working set fits only in spare handoff room without clipping recovery evidence", () => {
	const historical = Array.from({ length: 300 }, (_, index) =>
		operation(`file-${index}`, "read", { path: `file-${index}.ts` }, { content: "line" }),
	).flat();
	const priorities = [
		{
			type: "message",
			id: "owner",
			message: { role: "user", content: "Owner request.".repeat(500) },
		},
		...operation(
			"task-note",
			"notes",
			{ op: "write", path: "task.md", content: "Goal and progress." },
			{
				content: `Wrote ${join(cwd, ".pi", "notes", "task.md")}`,
			},
		),
		...operation(
			"recent",
			"bash",
			{ command: "npm test" },
			{ content: "Recent evidence.".repeat(200) },
		),
	];
	const baseline = handoff(priorities);
	assert.match(baseline, /Task notes in this session:/u);
	const record = handoff([...historical, ...priorities]);
	assert.ok(record.startsWith(`${baseline}\n\nWorking set (`));
	assert.ok(record.length <= MAX_HANDOFF_CHARS);
	const lines = indexLines(record);
	assert.ok(lines.length > 0 && lines.length < 300);
	assert.equal(lines[0], `${join(cwd, "file-299.ts")} (read L1)`);
	const tightBaseline = handoff(priorities, new Set(), 1_100);
	const tight = handoff([...historical, ...priorities], new Set(), 1_100);
	assert.ok(tight.startsWith(tightBaseline));
	assert.ok(tightBaseline.length <= 1_100);
	assert.match(tightBaseline, /entry owner\]\nOwner request\./u);
	assert.match(tight, /entry owner\]\nOwner request\./u);
	assert.ok(tight.length <= 1_100);
	assert.ok(indexLines(tight).length < lines.length);
});

await test("historical @ references stay legacy even if a literal namesake exists today", () => {
	const modules = join(cwd, "node_modules");
	const entries = [
		...operation("plain", "read", { path: "package.json" }, { content: "first" }),
		...operation(
			"reference",
			"read",
			{ path: "@package.json", offset: 2 },
			{ content: "second" },
		),
		...operation("edit", "edit", { path: "@package.json" }),
		...operation("write", "write", { path: "@README.md" }),
		...operation("unicode", "write", { path: "some\u3000file.md" }),
		...operation("literal", "write_files", {
			files: [{ path: "@literal.md", mode: "create" }],
		}),
		{
			type: "custom_message",
			id: "cwd-modules",
			customType: "change-working-dir:context",
			details: { cwd: modules },
		},
		...operation(
			"scoped-package",
			"read",
			{ path: "@types/node/package.json" },
			{ content: "first" },
		),
		reply("answered"),
	];
	assert.deepEqual(indexLines(handoff(entries)), [
		`${join(modules, "types", "node", "package.json")} (read L1)`,
		`${join(cwd, "@literal.md")} (edited)`,
		`${join(cwd, "some file.md")} (edited)`,
		`${join(cwd, "README.md")} (edited)`,
		`${join(cwd, "package.json")} (read L1-2; edited)`,
	]);
});

await test("deleted literal targets and alternate spellings agree across handoff and prepared file lists", () => {
	const written = join(cwd, "@gone\u00a0file.md");
	const read = join(cwd, "@gone file.md");
	const edited = join(cwd, "@deleted.ts");
	const entries: EntryLike[] = [
		...operation(
			"write",
			"write",
			{ path: "@gone\u00a0file.md" },
			{ details: { workingTarget: written } },
		),
		...operation(
			"read",
			"read",
			{ path: "@gone\u00a0file.md" },
			{ content: "value", details: { workingPath: written, workingTarget: read } },
		),
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "script/1", path: edited },
		},
		...operation(
			"script",
			"codemode",
			{},
			{
				nestedCalls: {
					calls: [
						{
							id: "script/1",
							name: "edit",
							status: "ok",
							arguments: { path: "@deleted.ts" },
						},
					],
				},
			},
		),
		reply("done"),
	];
	const result = buildAutoRecovery(
		entries,
		entries.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		})),
		MAX_HANDOFF_CHARS,
		{
			ownerQuestionRegistered: false,
			cwd,
			fileOps: {
				read: ["@gone\u00a0file.md"],
				written: ["@gone\u00a0file.md"],
				edited: ["@deleted.ts"],
			},
		},
	);
	assert.deepEqual(indexLines(result.handoff), [
		`${edited} (edited)`,
		`${read} (read L1)`,
		`${written} (edited)`,
	]);
	assert.deepEqual(result.fileLists, { readFiles: [read], modifiedFiles: [edited, written] });
});

await test("background codemode completions reconcile prepared paths and retained coverage", () => {
	const base = join(cwd, "project");
	const target = join(base, "@literal");
	const read = join(base, "sub", "input");
	const completion = {
		type: "custom_message",
		id: "receipt",
		customType: "codemode-background",
		content: "completed",
		details: {
			runId: "job",
			nestedCalls: {
				calls: [
					{ id: "job/1", name: "write", status: "ok", arguments: { path: "@literal" } },
					{ id: "job/2", name: "write", status: "error", arguments: { path: "failed" } },
					{ id: "job/3", name: "change_dir", status: "ok", arguments: { path: "sub" } },
					{ id: "job/4", name: "read", status: "ok", arguments: { path: "input" } },
				],
			},
		},
	};
	const entries = [
		{
			type: "custom_message",
			id: "cwd",
			customType: "change-working-dir:context",
			details: { cwd: base },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "job/1", path: target },
		},
		...operation("job", "codemode", { code: "background" }),
		// The final snapshot is delivered before the background receipt. Start replay at
		// the linked caller's directory so the nested change isn't applied twice.
		{
			type: "custom_message",
			id: "moved",
			customType: "change-working-dir:context",
			details: { cwd: join(base, "sub") },
		},
		completion,
	];
	const projected = entries.map((sourceEntry) => {
		if (sourceEntry === completion) {
			return { sourceEntry, messages: [{ ...completion, role: "custom" }] };
		}
		const message = "message" in sourceEntry ? sourceEntry.message : undefined;
		return { sourceEntry, messages: message === undefined ? [] : [message] };
	});
	for (const retained of [false, true]) {
		const result = buildAutoRecovery(entries, projected, MAX_HANDOFF_CHARS, {
			cwd,
			ownerQuestionRegistered: false,
			retainedEntryIds: new Set(retained ? ["receipt"] : []),
			fileOps: { written: ["@literal", "failed"], read: ["input"] },
		});
		assert.deepEqual(result.fileLists, { modifiedFiles: [target], readFiles: [read] });
		assert.deepEqual(
			indexLines(result.handoff),
			retained ? [] : [`${read} (read)`, `${target} (edited)`],
		);
	}
});

await test("nested file tools resolve against the directory at each call, not the final receipt", () => {
	const destination = join(cwd, "next");
	const script = operation(
		"script",
		"codemode",
		{ code: "Read across directories" },
		{
			nestedCalls: {
				calls: [
					{ name: "read", status: "ok", arguments: { path: "README.md" } },
					{ name: "change_dir", status: "ok", arguments: { path: "next" } },
					{ name: "change_dir", status: "error", arguments: { path: "missing" } },
					{ name: "read", status: "ok", arguments: { path: "README.md" } },
					{ name: "change_dir", status: "ok" },
					{ name: "read", status: "ok", arguments: { path: "unknown.md" } },
					{ name: "change_dir", status: "ok", arguments: { path: destination } },
					{ name: "edit", status: "ok", arguments: { path: "README.md" } },
				],
			},
		},
	);
	const receiptDirectory = {
		type: "custom_message",
		id: "cwd-change",
		customType: "change-working-dir:context",
		details: { cwd: destination },
	};
	const entries = [
		...script.slice(0, 1),
		receiptDirectory,
		...script.slice(1),
		reply("answered"),
	];
	assert.deepEqual(indexLines(handoff(entries)), [
		`${join(destination, "README.md")} (read; edited)`,
		`${join(cwd, "README.md")} (read)`,
	]);
});

await test("namespaced nested and outer tools cannot claim local paths or directory changes", () => {
	const change = {
		name: "change_dir",
		status: "ok",
		arguments: { path: join(cwd, "foreign") },
	};
	const nestedCalls = {
		calls: [
			{ ...change, namespace: "server" },
			{ name: "write", namespace: "server", status: "ok", arguments: { path: "remote.ts" } },
			{ name: "write", status: "ok", arguments: { path: "local.ts" } },
		],
	};
	const spoofed = {
		calls: [change, { name: "write", status: "ok", arguments: { path: "spoofed.ts" } }],
	};
	const entries: EntryLike[] = [
		...operation("local", "codemode", {}, { nestedCalls }),
		reply("foreign-outer", [
			{ type: "toolCall", id: "foreign", name: "codemode", namespace: "server" },
		]),
		{
			type: "message",
			id: "foreign-result",
			message: {
				role: "toolResult",
				toolCallId: "foreign",
				toolName: "codemode",
				nestedCalls: spoofed,
			},
		},
		{
			type: "message",
			id: "namespaced-result",
			message: {
				role: "toolResult",
				toolCallId: "unlinked",
				toolName: "codemode",
				namespace: "server",
				nestedCalls: spoofed,
			},
		},
		reply("answered"),
	];
	const result = recover(entries);
	assert.deepEqual(indexLines(result.handoff), [`${join(cwd, "local.ts")} (edited)`]);
	assert.equal(sessionHasChangeDir(entries), false);
	assert.deepEqual(result.fileLists.modifiedFiles, [join(cwd, "local.ts")]);
});

await test("a namespaced background launch cannot claim local paths or directory changes", () => {
	const completion = {
		type: "custom_message",
		id: "background",
		customType: "codemode-background",
		display: true,
		content: "Script completed.",
		details: {
			runId: "script",
			nestedCalls: {
				calls: [
					{ name: "change_dir", status: "ok", arguments: { path: "sub" } },
					{ name: "edit", status: "ok", arguments: { path: "file.ts" } },
				],
			},
		},
	};
	for (const namespace of ["mcp", undefined]) {
		const launch = reply("launch", [
			{ type: "toolCall", id: "script", name: "codemode", namespace },
		]);
		const entries = [launch, completion];
		const projected = [
			{ sourceEntry: launch, messages: launch.message === undefined ? [] : [launch.message] },
			{
				sourceEntry: completion,
				messages: [{ role: "custom", content: completion.content }],
			},
		];
		const result = buildAutoRecovery(entries, projected, MAX_HANDOFF_CHARS, {
			cwd,
			ownerQuestionRegistered: false,
		});
		assert.equal(sessionHasChangeDir(entries), namespace === undefined);
		const expected = join(cwd, "sub", "file.ts");
		assert.deepEqual(
			indexLines(result.handoff),
			namespace === undefined ? [`${expected} (edited)`] : [],
		);
		assert.deepEqual(result.fileLists.modifiedFiles, namespace === undefined ? [expected] : []);
	}
});

await test("an orphaned failed nested directory change leaves the receipt cwd intact", () => {
	const completion = {
		type: "custom_message",
		id: "receipt",
		customType: "codemode-background",
		display: true,
		content: "Completed with a failed directory change.",
		details: {
			runId: "absent",
			nestedCalls: {
				calls: [
					{ name: "change_dir", status: "error", arguments: { path: "missing" } },
					{ name: "edit", status: "ok", arguments: { path: "local.ts" } },
				],
			},
		},
	};
	const result = buildAutoRecovery(
		[completion],
		[
			{
				sourceEntry: completion,
				messages: [{ role: "custom", content: completion.content }],
			},
		],
		MAX_HANDOFF_CHARS,
		{ cwd, ownerQuestionRegistered: false },
	);
	assert.deepEqual(indexLines(result.handoff), [`${join(cwd, "local.ts")} (edited)`]);
	assert.deepEqual(result.fileLists.modifiedFiles, [join(cwd, "local.ts")]);
});

await test("nested receipts honor previews and partial edits in each journal representation", () => {
	const calls = [
		{ name: "change_dir", status: "ok", arguments: { path: "sub" } },
		{
			name: "apply_patch",
			status: "ok",
			arguments: { input: "*** Begin Patch\n*** Add File: preview.ts\n+x\n*** End Patch" },
			details: { preview: true },
		},
		{
			name: "replace_text",
			status: "ok",
			arguments: { files: [{ path: "failed.ts" }, { path: "modified.ts" }] },
			details: { error: "One edit failed", modifiedFiles: ["modified.ts"] },
		},
		{
			name: "write_files",
			status: "ok",
			arguments: { files: [{ path: "skipped.ts" }, { path: "written.ts" }] },
			result: { error: "One write failed", modifiedFiles: ["written.ts"] },
		},
	];
	for (const receipt of [
		{ nestedCalls: { calls } },
		{ details: { calls } },
		{
			details: { nestedCalls: { calls } },
		},
	]) {
		const entries = [...operation("batch", "codemode", {}, receipt), reply("answered")];
		const result = recover(entries);
		assert.deepEqual(indexLines(result.handoff), [
			`${join(cwd, "sub", "written.ts")} (edited)`,
			`${join(cwd, "sub", "modified.ts")} (edited)`,
		]);
		assert.deepEqual(result.fileLists.modifiedFiles, [
			join(cwd, "sub", "modified.ts"),
			join(cwd, "sub", "written.ts"),
		]);
		assert.equal(sessionHasChangeDir(entries), true);
	}
});

await test("wrapped core file reads prefer receipt workingTarget over lexical symlink spelling", () => {
	const canonical = join(cwd, "real", "target.ts");
	const discardedSymlinkRead = operation(
		"symlink-read",
		"read",
		{ path: "link-to-target.ts", offset: 1, limit: 2 },
		{
			content: [{ type: "text", text: "line 1\nline 2" }],
			details: { workingTarget: canonical },
		},
	);
	assert.deepEqual(indexLines(handoff([...discardedSymlinkRead, reply("done")])), [
		`${canonical} (read L1-2)`,
	]);

	const retainedCanonicalRead = operation(
		"real-read",
		"read",
		{ path: canonical, offset: 1, limit: 2 },
		{
			content: [{ type: "text", text: "line 1\nline 2" }],
			details: { workingTarget: canonical },
		},
	);
	assert.deepEqual(
		indexLines(
			handoff(
				[...discardedSymlinkRead, ...retainedCanonicalRead, reply("done")],
				new Set(["real-read-call", "real-read-result"]),
			),
		),
		[],
	);
});

await test("rapid rollover advice uses only assistant turns after the previous automatic boundary", () => {
	const before = Array.from({ length: 30 }, (_, index) => reply(`old-${index}`));
	const previous = {
		type: "compaction",
		id: "previous",
		details: posthorseDetails("threshold"),
		firstKeptEntryId: "old-0",
		summary: AUTO_HANDOFF_PREFIX,
	};
	const after = Array.from({ length: 21 }, (_, index) => reply(`new-${index}`));
	assert.match(
		handoff([...before, previous, ...after.slice(0, 19)]),
		/Rapid rollovers:.*offset\/limit.*grep.*notes/u,
	);
	for (const turns of [20, 21]) {
		assert.doesNotMatch(
			handoff([...before, previous, ...after.slice(0, turns)]),
			/Rapid rollovers:/u,
		);
	}
	assert.doesNotMatch(handoff(after.slice(0, 19)), /Rapid rollovers:/u);
	for (const boundary of [
		{ type: "compaction", id: "reset", details: posthorseDetails("explicit") },
		{ type: "compaction", id: "native" },
		{ type: "compaction", id: "other-posthorse", details: posthorseDetails("legacy") },
	]) {
		assert.doesNotMatch(
			handoff([previous, boundary, ...after.slice(0, 19)]),
			/Rapid rollovers:/u,
			boundary.id,
		);
	}
});
