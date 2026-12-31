import assert from "node:assert/strict";
import { test } from "node:test";
import { join, win32 } from "node:path";
import { homedir, tmpdir } from "node:os";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { MAX_HANDOFF_CHARS, type EntryLike } from "../../src/core-contracts.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { FILE_TARGET } from "../../src/core-tool-paths.ts";
import {
	entryDirectories,
	sessionHasChangeDir,
	workingSet,
} from "../../src/recovery-working-set.ts";
import {
	cwd,
	handoff,
	indexLines,
	operation,
	recover,
	reply,
} from "./recovery-working-set-fixture.ts";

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

await test("double leading slashes become Windows shares only with Windows path syntax", () => {
	const target = process.platform === "win32" ? "\\\\repo\\src\\app.ts" : "/repo/src/app.ts";
	const entries = operation(
		"read",
		"read",
		{ path: "//repo/src/app.ts" },
		{ content: "line" },
	).map((entry) => Object.assign(entry, { retained: false }));
	const recovered = workingSet(entries, new Set(), 2_000);
	assert.deepEqual(recovered.fileLists.readFiles, [target]);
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
	assert.equal(entryDirectories([directory, ...entries], base).get(directory.id), undefined);
	assert.equal(sessionHasChangeDir([directory]), false);
});

await test("historical @ references stay legacy even if a literal namesake exists today", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-replay-at-"));
	const modules = join(dir.path, "node_modules");
	writeFileSync(join(dir.path, "@package.json"), "literal namesake");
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
	assert.deepEqual(indexLines(recover(entries, undefined, undefined, dir.path).handoff), [
		`${join(modules, "types", "node", "package.json")} (read L1)`,
		`${join(dir.path, "@literal.md")} (edited)`,
		`${join(dir.path, "some file.md")} (edited)`,
		`${join(dir.path, "README.md")} (edited)`,
		`${join(dir.path, "package.json")} (read L1-2; edited)`,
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
