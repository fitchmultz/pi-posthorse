import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readObject, resolvedLint, settingsProblems } from "../../scripts/quality-settings.ts";
import { commandGroups } from "../../src/archive-filter.ts";
import { isRecord, type EntryLike, type ProjectedEntry } from "../../src/core-contracts.ts";
import { corePathCandidates, normalizeCoreToolPath } from "../../src/core-tool-paths.ts";
import { shortKey } from "../../src/message-text.ts";
import { isAbsoluteToolPath, resolveGuardedToolPath } from "../../src/note-guards.ts";
import {
	NOTES_BINDING,
	forkScope,
	matchNoteDirectory,
	noteRelative,
	ownedPaths,
	type NoteBinding,
} from "../../src/note-scopes.ts";
import { ensureManifest, readManifest } from "../../src/note-snapshots.ts";
import {
	isFullyQualifiedWindowsPath,
	normalizeWindowsShellPath,
	noteLookupKey,
	ripgrepArgumentBudget,
	ripgrepBinaryName,
	samePath,
	toPosixSlashes,
	uniquePaths,
} from "../../src/paths.ts";
import { collectTouches } from "../../src/recovery-note-touches.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { matchesFileKey } from "../../src/session-files.ts";
import { fixture, repository } from "../quality-support.ts";

await test("Windows notes normalize separators but reject rooted, escaping, and private paths", () => {
	assert.equal(noteRelative(".\\sub/nested\\task.md", "win32"), "sub/nested/task.md");
	for (const invalid of [
		"",
		"C:\\repo\\notes\\task.md",
		"C:task.md",
		"\\\\server\\share\\task.md",
		"\\rooted\\task.md",
		"sub\\..\\..\\outside.md",
		".\\.FoRkS\\child\\notes\\task.md",
	]) {
		assert.throws(() => noteRelative(invalid, "win32"), /Invalid note path/u, invalid);
	}
});

await test("Windows tools resolve native paths, shell aliases, and file URLs", () => {
	const home = "C:\\Users\\agent";
	const place = (path: string) => normalizeCoreToolPath(path, "win32", home);
	for (const [input, output] of [
		["~", home],
		["~\\.pi\\notes\\task.md", home + "\\.pi\\notes\\task.md"],
		["~/.pi/notes/task.md", home + "\\.pi\\notes\\task.md"],
		["/c/Users/agent/repo/task.md", home + "\\repo\\task.md"],
		["/mnt/d/work/notes/plan.md", "D:\\work\\notes\\plan.md"],
		["/cygdrive/e/notes/plan.md", "E:\\notes\\plan.md"],
		["file:///C:/Users/agent/repo/task.md", home + "\\repo\\task.md"],
	] as const) {
		assert.equal(place(input), output, input);
	}
	for (const [path, fullyQualified] of [
		["C:\\repo\\file.md", true],
		["\\\\server\\share\\file.md", true],
		["C:relative.md", false],
		["\\rooted-without-drive.md", false],
	] as const) {
		assert.equal(isFullyQualifiedWindowsPath(path), fullyQualified, path);
	}
	const alias = "@/c/repo/a\u00A0b.md";
	assert.deepEqual(corePathCandidates("write", alias, place, "literal", "win32"), [alias]);
	assert.deepEqual(corePathCandidates("write", alias, place, "legacy", "win32"), [
		"C:\\repo\\a b.md",
	]);
	assert.equal(normalizeWindowsShellPath("//server/share/file.md"), "//server/share/file.md");
});

await test("note guards resolve drive-less roots on Pi's launch drive, not the tool cwd", () => {
	const options = { platform: "win32", processCwd: "C:\\Users\\agent\\launch" } as const;
	const rooted = "\\repo\\.pi\\notes\\task.md";
	const relative = ".pi\\notes\\task.md";
	for (const tool of ["read", "write", "edit"]) {
		assert.equal(isAbsoluteToolPath(tool, rooted, "win32"), true, tool);
		assert.equal(isAbsoluteToolPath(tool, relative, "win32"), false, tool);
		assert.equal(
			resolveGuardedToolPath(
				tool,
				rooted,
				() => assert.fail("absolute path queried tool cwd"),
				options,
			),
			"C:\\repo\\.pi\\notes\\task.md",
			tool,
		);
		assert.equal(
			resolveGuardedToolPath(tool, relative, () => "D:\\worktrees\\feature", options),
			"D:\\worktrees\\feature\\.pi\\notes\\task.md",
			tool,
		);
	}
});

await test("Windows note matching folds case but preserves display paths and hides fork scopes", () => {
	const root = "C:\\Users\\Agent\\repo\\.pi\\notes";
	assert.deepEqual(
		matchNoteDirectory("c:\\users\\agent\\repo\\.pi\\notes\\Sub\\Task.md", [root], "win32"),
		{
			directory: root,
			path: "Sub/Task.md",
		},
	);
	assert.equal(
		matchNoteDirectory(root + "\\.FORKS\\child\\notes\\Task.md", [root], "win32"),
		undefined,
	);
});

await test("history deduplicates Windows aliases while preserving their display spelling", () => {
	assert.equal(samePath("c:\\Users\\Agent\\Repo", "C:/users/agent/repo/", "win32"), true);
	assert.equal(samePath("/Users/Agent/Repo", "/users/agent/repo", "linux"), false);
	assert.deepEqual(
		uniquePaths(
			["C:\\Users\\Agent\\a.jsonl", "c:/users/agent/A.jsonl", "D:\\Other\\b.jsonl"],
			"win32",
		),
		["C:\\Users\\Agent\\a.jsonl", "D:\\Other\\b.jsonl"],
	);
	const portable = "agent-runs/owner/run/child.jsonl";
	const windows = "agent-runs\\owner\\run\\child.jsonl";
	assert.equal(matchesFileKey(toPosixSlashes(windows), shortKey(portable)), true);
	assert.equal(matchesFileKey(toPosixSlashes(windows), shortKey(windows)), false);
});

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

await test("invalid file URLs have no alternate core paths and Windows variants retain URL escaping", () => {
	for (const platform of ["darwin", "win32"] as const) {
		for (const url of ["file:///%ZZ", "file://remote/etc/hosts", "file:///C:/a%2Fb.md"]) {
			assert.equal(normalizeCoreToolPath(url, platform), url);
			assert.deepEqual(
				corePathCandidates("read", url, (path) => path, "legacy", platform),
				[url],
			);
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
		using directoryFixture = mkdtempDisposableSync(join(tmpdir(), "posthorse-mixed-drive-"));
		const root = realpathSync(directoryFixture.path);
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

await test("Windows note ownership reconciles case without changing POSIX lookups", () => {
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
});

await test("a Windows notes receipt with different casing preserves the original binding", () => {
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
});

await test("Windows ripgrep prefilter selects rg.exe and batches arguments below the 32,767 CreateProcess limit", () => {
	assert.equal(ripgrepBinaryName("win32"), "rg.exe");
	assert.equal(ripgrepBinaryName("linux"), "rg");
	const winBudget = ripgrepArgumentBudget("win32");
	assert.ok(winBudget < 32_767);
	assert.ok(ripgrepArgumentBudget("linux") > winBudget);
	const files = Array.from(
		{ length: 600 },
		(_, index) =>
			`sessions\\--C--Users-ProWeb-repo--\\2026-12-10_${String(index).padStart(4, "0")}.jsonl`,
	);
	const groups = commandGroups(files, winBudget);
	assert.ok(groups.length >= 2);
	assert.deepEqual(groups.flat(), files);
	for (const group of groups) {
		const joinedLength = group.reduce((sum, item) => sum + item.length + 3, 0);
		assert.ok(joinedLength <= winBudget);
	}
});

await test("quality settings accept CRLF .gitignore line endings from Windows checkouts", () => {
	using project = fixture({ files: { "index.ts": "export const ok = 1;\n" } });
	writeFileSync(
		join(project.root, "package.json"),
		JSON.stringify(readObject(join(repository, "package.json"))),
	);
	writeFileSync(join(project.root, ".oxfmtrc.json"), "{}\n");
	writeFileSync(join(project.root, ".gitignore"), "node_modules/\r\n/dist/\r\n");
	assert.deepEqual(
		settingsProblems(
			project.root,
			[".gitignore", ".oxfmtrc.json", ".oxlintrc.json", "index.ts", "package.json"],
			resolvedLint(repository),
		),
		[],
	);
});
