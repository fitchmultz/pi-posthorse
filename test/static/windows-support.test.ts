import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test } from "node:test";
import { readObject, resolvedLint, settingsProblems } from "../../scripts/quality-settings.ts";
import { isRecord, type EntryLike, type ProjectedEntry } from "../../src/core-contracts.ts";
import { isAbsoluteToolPath, resolveGuardedToolPath } from "../../src/note-guards.ts";
import { shortKey } from "../../src/message-text.ts";
import {
	NOTES_BINDING,
	forkScope,
	matchNoteDirectory,
	noteRelative,
	ownedPaths,
	type NoteBinding,
} from "../../src/note-scopes.ts";
import { ensureManifest, readManifest } from "../../src/note-snapshots.ts";
import { corePathCandidates, normalizeCoreToolPath } from "../../src/core-tool-paths.ts";
import {
	isFullyQualifiedWindowsPath,
	normalizeWindowsShellPath,
	noteLookupKey,
	pathComparisonKey,
	ripgrepArgumentBudget,
	ripgrepBinaryName,
	samePath,
	uniquePaths,
} from "../../src/paths.ts";
import { collectTouches, noteTargetKey } from "../../src/recovery-note-touches.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { commandGroups } from "../../src/archive-filter.ts";
import { matchesFileKey } from "../../src/session-files.ts";
import { fixture, repository } from "../quality-support.ts";

await test("package manifests omit os allowlists so Windows and other Node platforms install without EBADPLATFORM", () => {
	const pkg = readObject(join(repository, "package.json"));
	const lock = readObject(join(repository, "package-lock.json"));
	const packages = lock["packages"];
	assert.ok(isRecord(packages), "expected packages map in package-lock.json");
	const rootLock = packages[""];
	assert.ok(isRecord(rootLock), "expected root package entry in package-lock.json");
	assert.equal(pkg["os"], undefined);
	assert.equal(rootLock["os"], undefined);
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
		".FORKS\\child\\notes\\task.md",
		".\\.FoRkS\\child\\notes\\task.md",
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
		normalizeCoreToolPath("~/.pi/notes/task.md", "win32", home),
		"C:\\Users\\proweb\\.pi\\notes\\task.md",
	);
	assert.equal(
		normalizeCoreToolPath("/c/Users/proweb/repo/.pi/notes/task.md", "win32", home),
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
	const place = (path: string): string => normalizeCoreToolPath(path, "win32", home);
	for (const path of ["@~/.pi/notes/task.md", "@/c/repo/a\u00A0b.md"]) {
		assert.deepEqual(corePathCandidates("write", path, place, "literal"), [path]);
	}
	assert.deepEqual(corePathCandidates("write", "@/c/repo/a\u00A0b.md", place, "legacy"), [
		"C:\\repo\\a b.md",
	]);
	assert.equal(normalizeWindowsShellPath("//server/share/file.md"), "//server/share/file.md");
	assert.equal(isFullyQualifiedWindowsPath("C:\\repo\\file.md"), true);
	assert.equal(isFullyQualifiedWindowsPath("\\\\server\\share\\file.md"), true);
	assert.equal(isFullyQualifiedWindowsPath("C:relative.md"), false);
	assert.equal(isFullyQualifiedWindowsPath("\\rooted-without-drive.md"), false);
});

await test("invalid file URLs have no alternate core paths and Windows variants retain URL escaping", () => {
	for (const platform of ["darwin", "win32"] as const) {
		for (const url of ["file:///%ZZ", "file://remote/etc/hosts", "file:///C:/a%2Fb.md"]) {
			assert.equal(normalizeCoreToolPath(url, platform), url);
			for (const mode of ["legacy", "literal"] as const) {
				assert.deepEqual(
					corePathCandidates("read", url, (path) => path, mode, platform),
					[url],
				);
			}
		}
	}
	const url = "file:///c:/Repo/owner's%20%C3%A9%25%23%3F%252F.md";
	const alternates = corePathCandidates("edit", url, (path) => path, "literal", "win32");
	assert.deepEqual(alternates, [
		url,
		"file:///c:/Repo/owner's%20e%CC%81%25%23%3F%252F.md",
		"file:///c:/Repo/owner%E2%80%99s%20%C3%A9%25%23%3F%252F.md",
		"file:///c:/Repo/owner%E2%80%99s%20e%CC%81%25%23%3F%252F.md",
	]);
	assert.ok(
		samePath(
			normalizeCoreToolPath(alternates[1] ?? "", "win32"),
			"C:\\repo\\owner's e\u0301%#?%2F.md",
			"win32",
		),
	);
});

await test(
	"Windows manifests resolve a selector whose drive letter casing differs from its binding",
	{ skip: process.platform !== "win32" },
	async (t) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-mixed-drive-")));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		if (!/^[A-Za-z]:/u.test(root)) {
			t.skip("requires a drive-letter temp directory");
			return;
		}
		const owner = { id: "mixed-case", timestamp: "2026-12-29T00:00:00Z" };
		const scope = forkScope(owner);
		const binding = {
			version: 1,
			kind: "fork",
			owner,
			root,
			scope,
			source: null,
			seeds: [],
			absent: [],
		} as const;
		await ensureManifest(binding);
		const directory = join(root, scope);
		const drive = directory.charAt(0);
		const other = drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase();
		assert.deepEqual(await readManifest(other + directory.slice(1)), binding);
	},
);

await test("note guards resolve drive-less rooted Windows paths on Pi's process drive across cross-drive tool cwds", () => {
	const processCwd = "C:\\Users\\proweb\\launch";
	const executionCwd = "D:\\worktrees\\feature";
	const home = "C:\\Users\\proweb";
	const piCoreResolve = (rawPath: string): string => {
		const normalized = normalizeCoreToolPath(rawPath, "win32", home);
		return win32.isAbsolute(normalized)
			? win32.resolve(processCwd, normalized)
			: win32.resolve(executionCwd, normalized);
	};

	for (const tool of ["read", "write", "edit"] as const) {
		let queriedExecutionCwd = false;
		const resolveCwd = (): string => {
			queriedExecutionCwd = true;
			return executionCwd;
		};
		assert.equal(isAbsoluteToolPath(tool, "\\repo\\.pi\\notes\\task.md", "win32", home), true);
		const guardedRooted = resolveGuardedToolPath(
			tool,
			"\\repo\\.pi\\notes\\task.md",
			resolveCwd,
			{
				platform: "win32",
				processCwd,
				home,
			},
		);
		assert.equal(guardedRooted, "C:\\repo\\.pi\\notes\\task.md");
		assert.equal(guardedRooted, piCoreResolve("\\repo\\.pi\\notes\\task.md"));
		assert.equal(queriedExecutionCwd, false);

		assert.equal(isAbsoluteToolPath(tool, ".pi\\notes\\task.md", "win32", home), false);
		const guardedRelative = resolveGuardedToolPath(tool, ".pi\\notes\\task.md", resolveCwd, {
			platform: "win32",
			processCwd,
			home,
		});
		assert.equal(guardedRelative, "D:\\worktrees\\feature\\.pi\\notes\\task.md");
		assert.equal(guardedRelative, piCoreResolve(".pi\\notes\\task.md"));
		assert.equal(queriedExecutionCwd, true);
	}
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

await test("Windows fork ownership, .FORKS exclusion, known-dir deduplication, and portable history fileKey hashes hold", () => {
	assert.equal(
		matchNoteDirectory(
			"C:\\Users\\ProWeb\\repo\\.pi\\notes\\.FORKS\\child\\notes\\Task.md",
			["C:\\Users\\ProWeb\\repo\\.pi\\notes"],
			"win32",
		),
		undefined,
	);

	const forkBinding: NoteBinding = {
		version: 1,
		kind: "fork",
		owner: { id: "fork-1", timestamp: "2026-12-10T00:00:00.000Z" },
		root: "C:\\Users\\ProWeb\\repo\\.pi\\notes",
		scope: ".forks/2026-12-10T00-00-00-000Z_fork-1/notes",
		source: { root: "C:\\Users\\ProWeb\\repo\\.pi\\notes", scope: "" },
		seeds: [],
		absent: ["Sub/Plan.md"],
	};
	const winOwned = ownedPaths(forkBinding, [], "win32");
	assert.equal(winOwned.has(noteLookupKey("sub/plan.md", "win32")), true);
	const posixOwned = ownedPaths(
		{
			...forkBinding,
			root: "/workspace/.pi/notes",
			source: { root: "/workspace/.pi/notes", scope: "" },
		},
		[],
		"linux",
	);
	assert.equal(posixOwned.has(noteLookupKey("sub/plan.md", "linux")), false);
	assert.equal(posixOwned.has(noteLookupKey("Sub/Plan.md", "linux")), true);

	const bindingEntry: EntryLike = {
		type: "custom",
		id: "b1",
		customType: NOTES_BINDING,
		data: {
			version: 1,
			kind: "project",
			owner: { id: "main-1", timestamp: "2026-12-10T00:00:00.000Z" },
			root: "C:\\Users\\ProWeb\\repo\\.pi\\notes",
			scope: "",
		},
	};
	const listResult: EntryLike = {
		type: "message",
		id: "r1",
		message: {
			role: "toolResult",
			toolName: "notes",
			toolCallId: "c1",
			content: "Notes directory: c:\\users\\proweb\\repo\\.pi\\notes\n(no notes yet)",
		},
	};
	const collected = collectTouches(
		[
			{ entry: bindingEntry, entryId: "b1", inRetained: false },
			{ entry: listResult, entryId: "r1", inRetained: false },
		],
		new Set(["C:\\Users\\ProWeb\\repo\\.pi\\notes"]),
		new Map(),
	);
	assert.equal(collected.defaultDir, "C:\\Users\\ProWeb\\repo\\.pi\\notes");

	const portableSource = "agent-runs/owner-1/run-2/2026-12-10_child.jsonl";
	const legacyWinSource = "agent-runs\\owner-1\\run-2\\2026-12-10_child.jsonl";
	assert.equal(matchesFileKey(portableSource, shortKey(portableSource)), true);
	assert.equal(matchesFileKey(portableSource, shortKey(legacyWinSource)), false);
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
	const rendered = sessionNotesEvidence(entries, entries, projected, {
		retained: new Set<string>(),
		span: undefined,
	}).section(10_000);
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
		writeFileSync(join(project.root, ".gitignore"), "node_modules/\r\n/dist/\r\n");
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
