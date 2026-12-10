import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readObject, resolvedLint, settingsProblems } from "../scripts/quality-settings.ts";
import { isRecord, type EntryLike, type ProjectedEntry } from "../src/contracts.ts";
import { matchNoteDirectory, noteRelative } from "../src/note-scopes.ts";
import { normalizeCoreToolPath } from "../src/note-tool-effects.ts";
import {
	isFullyQualifiedWindowsPath,
	normalizeWindowsShellPath,
	pathComparisonKey,
	ripgrepArgumentBudget,
	ripgrepBinaryName,
	samePath,
	uniquePaths,
} from "../src/paths.ts";
import { noteTargetKey } from "../src/recovery-note-touches.ts";
import { renderSessionNotes } from "../src/recovery-notes.ts";
import { commandGroups } from "../src/session-files.ts";
import { fixture, repository } from "./quality-support.ts";

await test("package manifests include win32 alongside darwin, linux, and android", () => {
	const pkg = readObject(join(repository, "package.json"));
	const lock = readObject(join(repository, "package-lock.json"));
	const packages = lock.packages;
	assert.ok(isRecord(packages), "expected packages map in package-lock.json");
	const rootLock = packages[""];
	assert.ok(isRecord(rootLock), "expected root package entry in package-lock.json");
	assert.deepEqual(pkg.os, ["darwin", "linux", "android", "win32"]);
	assert.deepEqual(rootLock.os, ["darwin", "linux", "android", "win32"]);
});

await test("noteRelative normalizes Windows backslashes to forward slashes and rejects Windows absolute or drive-relative paths", () => {
	assert.equal(noteRelative("task.md", "win32"), "task.md");
	assert.equal(noteRelative("sub\\nested\\task.md", "win32"), "sub/nested/task.md");
	assert.equal(noteRelative(".\\sub/nested\\task.md", "win32"), "sub/nested/task.md");

	for (const invalid of [
		"",
		"C:\\repo\\notes\\task.md",
		"C:task.md",
		"d:sub\\task.md",
		"\\\\server\\share\\task.md",
		"\\rooted\\task.md",
		"..\\outside.md",
		"sub\\..\\..\\outside.md",
		".forks\\child\\notes\\task.md",
		".\\.forks\\child\\notes\\task.md",
	]) {
		assert.throws(() => noteRelative(invalid, "win32"), /Invalid note path/u, invalid);
	}
});

await test("normalizeCoreToolPath expands Windows tildes, shell drive paths, and file URLs", () => {
	const home = "C:\\Users\\proweb";
	assert.equal(normalizeCoreToolPath("~", "win32", home), "C:\\Users\\proweb");
	assert.equal(
		normalizeCoreToolPath("~\\.pi\\notes\\task.md", "win32", home),
		"C:\\Users\\proweb\\.pi\\notes\\task.md",
	);
	assert.equal(
		normalizeCoreToolPath("@~/.pi/notes/task.md", "win32", home),
		"C:\\Users\\proweb\\.pi\\notes\\task.md",
	);
	assert.equal(
		normalizeCoreToolPath("@/c/Users/proweb/repo/.pi/notes/task.md", "win32", home),
		"C:\\Users\\proweb\\repo\\.pi\\notes\\task.md",
	);
	assert.equal(
		normalizeCoreToolPath("/mnt/d/work/notes/plan.md", "win32", home),
		"D:\\work\\notes\\plan.md",
	);
	assert.equal(
		normalizeCoreToolPath("/cygdrive/e/notes/plan.md", "win32", home),
		"E:\\notes\\plan.md",
	);
	assert.equal(
		normalizeCoreToolPath("file:///C:/Users/proweb/repo/.pi/notes/task.md", "win32", home),
		"C:\\Users\\proweb\\repo\\.pi\\notes\\task.md",
	);
	assert.equal(normalizeWindowsShellPath("//server/share/file.md"), "//server/share/file.md");
	assert.equal(isFullyQualifiedWindowsPath("C:\\repo\\file.md"), true);
	assert.equal(isFullyQualifiedWindowsPath("\\\\server\\share\\file.md"), true);
	assert.equal(isFullyQualifiedWindowsPath("C:relative.md"), false);
	assert.equal(isFullyQualifiedWindowsPath("\\rooted-without-drive.md"), false);
});

await test("Windows path comparison and directory matching fold case while preserving display casing", () => {
	assert.equal(samePath("c:\\Users\\ProWeb\\Repo", "C:/users/proweb/repo/", "win32"), true);
	assert.equal(samePath("/Users/ProWeb/Repo", "/users/proweb/repo", "linux"), false);
	assert.equal(
		pathComparisonKey("C:/Users/ProWeb/Repo/", "win32"),
		pathComparisonKey("c:\\users\\proweb\\repo", "win32"),
	);
	assert.deepEqual(
		uniquePaths(
			["C:\\Users\\ProWeb\\a.jsonl", "c:/users/proweb/A.jsonl", "D:\\Other\\b.jsonl"],
			"win32",
		),
		["C:\\Users\\ProWeb\\a.jsonl", "D:\\Other\\b.jsonl"],
	);
	assert.deepEqual(
		matchNoteDirectory(
			"c:\\Users\\ProWeb\\repo\\.pi\\notes\\Sub\\Task.md",
			["C:\\Users\\ProWeb\\repo\\.pi\\notes"],
			"win32",
		),
		{
			directory: "C:\\Users\\ProWeb\\repo\\.pi\\notes",
			path: "Sub/Task.md",
		},
	);
	assert.equal(
		matchNoteDirectory(
			"c:\\Users\\ProWeb\\repo\\.pi\\notes\\.forks\\child\\notes\\Task.md",
			["C:\\Users\\ProWeb\\repo\\.pi\\notes"],
			"win32",
		),
		undefined,
	);
});

await test("archived Windows note receipts reconcile mixed drive casing and separators in session recovery", () => {
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "a1",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-list",
						name: "notes",
						arguments: { op: "list" },
					},
					{
						type: "toolCall",
						id: "call-write",
						name: "notes",
						arguments: { op: "write", path: "sub\\Task.md", content: "initial state" },
					},
					{
						type: "toolCall",
						id: "call-edit",
						name: "edit",
						arguments: {
							path: "C:\\Users\\ProWeb\\repo\\.pi\\notes\\sub\\Task.md",
							oldText: "initial",
							newText: "updated",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "r-list",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "call-list",
				content: "Notes directory: c:\\users\\proweb\\repo\\.pi\\notes\n(no notes yet)",
			},
		},
		{
			type: "message",
			id: "r-write",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "call-write",
				content: "Wrote C:\\Users\\ProWeb\\repo\\.pi\\notes\\sub\\Task.md",
			},
		},
		{
			type: "message",
			id: "r-edit",
			message: {
				role: "toolResult",
				toolName: "edit",
				toolCallId: "call-edit",
				content: "Edited file",
			},
		},
	];
	const projected: ProjectedEntry[] = entries.map((sourceEntry) => ({
		sourceEntry,
		messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
	}));
	const rendered = renderSessionNotes(entries, entries, projected, {
		retained: new Set<string>(),
		span: undefined,
		maxChars: 10_000,
	});
	assert.ok(rendered !== undefined);
	assert.match(
		rendered,
		/Active note \(written\): sub\/Task\.md \(C:\\Users\\ProWeb\\repo\\\.pi\\notes\\sub\\Task\.md\)/u,
	);
	assert.match(rendered, /notes read or read on its path/u);
	assert.equal((rendered.match(/Active note \(written\):/gu) ?? []).length, 1);
	assert.equal(
		noteTargetKey({
			notePath: "sub\\Task.md",
			absPath: "C:\\Users\\ProWeb\\repo\\.pi\\notes\\sub\\Task.md",
		}),
		noteTargetKey({
			notePath: "sub/task.md",
			absPath: "c:/users/proweb/repo/.pi/notes/sub/task.md",
		}),
	);
});

await test("Windows ripgrep prefilter selects rg.exe and batches arguments below the 32,767 CreateProcess limit", () => {
	assert.equal(ripgrepBinaryName("win32"), "rg.exe");
	assert.equal(ripgrepBinaryName("linux"), "rg");
	const winBudget = ripgrepArgumentBudget("win32");
	assert.ok(winBudget <= 30_000);
	assert.ok(ripgrepArgumentBudget("linux") > winBudget);
	const files = Array.from(
		{ length: 600 },
		(_, index) =>
			`sessions\\--C--Users-ProWeb-repo--\\2026-12-10_${String(index).padStart(4, "0")}.jsonl`,
	);
	const groups = commandGroups(files, winBudget);
	assert.ok(groups.length >= 2);
	for (const group of groups) {
		const joinedLength = group.reduce((sum, item) => sum + item.length + 1, 0);
		assert.ok(joinedLength <= winBudget + 200);
	}
});

await test("quality settings accept CRLF .gitignore line endings from Windows checkouts", () => {
	const project = fixture({ files: { "index.ts": "export const ok = 1;\n" } });
	try {
		writeFileSync(
			join(project.root, "package.json"),
			JSON.stringify(readObject(join(repository, "package.json"))),
		);
		writeFileSync(join(project.root, ".oxfmtrc.json"), "{}\n");
		writeFileSync(join(project.root, ".gitignore"), "node_modules/\r\n");
		const problems = settingsProblems(
			project.root,
			[".gitignore", ".oxfmtrc.json", ".oxlintrc.json", "index.ts", "package.json"],
			resolvedLint(repository),
		);
		assert.deepEqual(problems, []);
	} finally {
		project.dispose();
	}
});
