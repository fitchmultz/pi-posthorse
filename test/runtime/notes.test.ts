import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
	appendFileSync,
	utimesSync,
	type StatOptions,
} from "node:fs";
import { tmpdir } from "node:os";
import pathModule, { join } from "node:path";
import { test, mock } from "node:test";
import { createEditTool, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	fixtureTempRoot,
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	requireValue,
} from "../harness.ts";
import { createPosthorse } from "../../index.ts";
import {
	bindingsOf,
	isCaseInsensitiveNotesRoot,
	forkScope,
	NOTES_BINDING,
} from "../../src/note-scopes.ts";
import { setup, toolText, notesIn, run } from "../posthorse-helpers.ts";
import {
	temporaryNotes,
	noteRunner,
	notesTempDirectory,
	withObservedStats,
	forkBindingOf,
	recordNotesReceipt,
} from "./notes-test-helpers.ts";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { ensureManifest, readManifest } from "../../src/note-snapshots.ts";
import { NoteInventory } from "../../src/note-inventory.ts";

await test("notes explains when a path must be relative", async (t) => {
	const cwd = notesTempDirectory(t);
	const { notes } = await noteRunner(cwd);
	for (const op of ["write", "append"]) {
		await assert.rejects(
			notes({
				op,
				path: join(cwd, ".pi", "notes", "task.md"),
				content: "x",
			}),
			/relative path/u,
		);
	}
});

await test("notes resolve the repository root from nested directories, worktrees, and plain folders", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
	const repo = join(dir, "repo");
	const main = join(dir, "main");
	const worktree = join(dir, "wt");
	const plain = join(dir, "plain", "sub");
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(join(repo, "packages", "app"), { recursive: true });
	mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
	writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
	mkdirSync(join(worktree, "packages", "app"), { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
	mkdirSync(plain, { recursive: true });
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const write = (cwd: string) => notes(cwd, { op: "write", path: "state.md", content: cwd });

	await write(join(repo, "packages", "app"));
	assert.equal(
		readFileSync(join(repo, ".pi", "notes", "state.md"), "utf8"),
		join(repo, "packages", "app"),
	);
	assert.equal(existsSync(join(repo, "packages", "app", ".pi")), false);
	await write(worktree);
	assert.equal(readFileSync(join(main, ".pi", "notes", "state.md"), "utf8"), worktree);
	const notePath = join(main, ".pi", "notes", "state.md");
	const listing = toolText(await notes(worktree, { op: "list" }));
	assert.ok(listing.startsWith(`Notes directory: ${join(main, ".pi", "notes")}\n`));
	assert.match(
		requireValue(listing.split("\n")[1]),
		/^state\.md  \d+B  \d{4}-\d\d-\d\dT\d\d:\d\dZ$/,
	);
	const read = toolText(await notes(worktree, { op: "read", path: "state.md" }));
	const editPath = requireValue(read.split("\n")[0]).replace(/^File: /, "");
	assert.equal(editPath, notePath);
	await createEditTool(worktree).execute("edit-note", {
		path: editPath,
		edits: [{ oldText: worktree, newText: "Updated continuation." }],
	});
	assert.equal(
		readFileSync(notePath, "utf8"),
		"Updated continuation.",
		"the returned absolute path edits the shared note, not a worktree-local copy",
	);
	writeFileSync(join(worktree, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
	await write(join(worktree, "packages", "app"));
	assert.equal(
		readFileSync(join(main, ".pi", "notes", "state.md"), "utf8"),
		join(worktree, "packages", "app"),
	);
	assert.equal(existsSync(join(worktree, ".pi")), false);
	await write(plain);
	assert.equal(readFileSync(join(plain, ".pi", "notes", "state.md"), "utf8"), plain);

	// A copied or orphaned worktree must still be able to keep local notes.
	const orphan = join(dir, "orphan");
	mkdirSync(join(orphan, "nested"), { recursive: true });
	writeFileSync(join(orphan, ".git"), "gitdir: ../missing/.git/worktrees/orphan\n");
	await write(join(orphan, "nested"));
	assert.equal(
		readFileSync(join(orphan, ".pi", "notes", "state.md"), "utf8"),
		join(orphan, "nested"),
	);
	assert.equal(
		toolText(await notes(orphan, { op: "read", path: "state.md" })),
		`File: ${join(orphan, ".pi", "notes", "state.md")}\n${join(orphan, "nested")}`,
	);
});

for (const marker of ["file", "directory symlink"]) {
	await test(`separate Git directories share notes in the common Git directory (${marker})`, async () => {
		using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
		const dir = realpathSync(directory.path);
		const main = join(dir, "main");
		const gitdir = join(dir, "git-storage");
		const worktree = join(dir, "worktree");
		const git = (...args: readonly string[]) => execFileSync("git", args, { stdio: "pipe" });
		git("init", "--separate-git-dir", gitdir, main);
		if (marker === "directory symlink") {
			unlinkSync(join(main, ".git"));
			symlinkSync(gitdir, join(main, ".git"), "dir");
		}
		git(
			"-C",
			main,
			"-c",
			"user.name=Posthorse test",
			"-c",
			"user.email=test@example.invalid",
			"-c",
			"commit.gpgSign=false",
			"commit",
			"--allow-empty",
			"-m",
			"fixture",
		);
		git("-C", main, "worktree", "add", "--detach", worktree);
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		const header = `File: ${join(gitdir, ".pi", "notes", "shared.md")}\n`;
		await notes(main, { op: "write", path: "shared.md", content: "original state" });
		assert.equal(
			toolText(await notes(worktree, { op: "read", path: "shared.md" })),
			header + "original state",
		);
		const append = toolText(
			await notes(worktree, {
				op: "append",
				path: "shared.md",
				content: "worktree update",
			}),
		);
		assert.ok(append.includes(join(gitdir, ".pi", "notes", "shared.md")));
		assert.equal(
			toolText(await notes(main, { op: "read", path: "shared.md" })),
			header + "original state\nworktree update\n",
		);
		assert.equal(
			existsSync(join(main, ".pi")),
			false,
			"notes live in the common Git directory",
		);
		assert.equal(
			existsSync(join(worktree, ".pi")),
			false,
			"writes do not create a worktree-local copy",
		);
	});
}

await test("case-insensitive scopes reserve all spellings of .forks", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	if (!isCaseInsensitiveNotesRoot(root)) {
		t.skip("requires a case-insensitive notes filesystem");
		return;
	}
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	for (const op of ["read", "write", "append", "list"]) {
		await assert.rejects(
			notes(cwd, { op, path: ".FoRkS/unmanaged/notes/task.md", content: "blocked" }),
			/managed \.forks/u,
		);
	}
	assert.deepEqual(readdirSync(root), []);
});

await test(
	"reserved metadata segments are rejected for reads, appends, and missing project clears",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const { notes } = await noteRunner(cwd);
		const metadata = ".posthorse-append-claim-example";
		mkdirSync(join(root, metadata));
		writeFileSync(join(root, metadata, "poison"), "owner");
		symlinkSync(metadata, join(root, "alias"));
		for (const path of [`${metadata}/poison`, "alias/poison"]) {
			await assert.rejects(notes({ op: "read", path }), /reserved/u);
			await assert.rejects(notes({ op: "append", path, content: "no" }), /reserved/u);
		}
		await assert.rejects(
			notes({ op: "write", path: `${metadata}/missing`, content: "" }),
			/reserved/u,
		);
		assert.equal(readFileSync(join(root, metadata, "poison"), "utf8"), "owner");
	},
);

await test("invalid tool calls never bind a writable fork or create a private directory", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: join(cwd, "parent.jsonl") });
	const { ctx } = await noteRunner(cwd, manager);
	const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
	runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const notes = (params: Readonly<Record<string, unknown>>) =>
		executeFixtureTool(extension, "notes", params, ctx);
	for (const [params, failure] of [
		[{ op: "write", path: "task", content: "attempt", scope: root }, /scope is only valid/u],
		[{ op: "append", content: "attempt" }, /requires "path"/u],
		[{ op: "write", path: "task" }, /"content" is required/u],
		[{ op: "append", path: "task", content: "" }, /"content" is required/u],
		[{ op: "append", path: "task" }, /"content" is required/u],
	] as const) {
		await assert.rejects(notes(params), failure);
	}
	assert.deepEqual(bindingsOf(manager.getEntries()), []);
	assert.equal(existsSync(join(root, ".forks")), false);
	await notes({ op: "write", path: "task", content: "valid" });
	assert.equal(bindingsOf(manager.getEntries()).length, 1);
});

await test("folder pages and local writes reuse siblings, including their search misses", async (t) => {
	const cwd = notesTempDirectory(t);
	const root = join(cwd, ".pi", "notes");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const list = async (path?: string) => toolText(await notes(cwd, { op: "list", path }));
	const search = async () => toolText(await notes(cwd, { op: "search", query: "found" }));
	for (const name of ["left/a", "left/b", "right/deep/😀", "right/deep/z"]) {
		await notes(cwd, { op: "write", path: name, content: "old" });
		utimesSync(join(root, name), 1, 1);
	}
	const first = await list();
	const folder = [first.split("\n")[0], ...first.split("\n").slice(3)].join("\n");
	assert.match(await search(), /No notes match/u);
	const listing = mock.method(fsPromises, "readdir");
	const reads = mock.method(fsPromises, "readFile");
	syncBuiltinESMExports();
	try {
		assert.equal(await list("right"), folder);
		await notes(cwd, { op: "write", path: "left/a", content: "new" });
		await list();
		await notes(cwd, { op: "append", path: "left/a", content: "found" });
		assert.equal(await search(), "left/a:2: found");
		assert.equal(await list("right"), folder);
		assert.equal(
			listing.mock.calls.some(({ arguments: [path] }) =>
				String(path).startsWith(join(root, "right")),
			),
			false,
		);
		assert.deepEqual(
			reads.mock.calls.map(({ arguments: [path] }) => path),
			[join(root, "left/a")],
		);
	} finally {
		listing.mock.restore();
		reads.mock.restore();
		syncBuiltinESMExports();
	}
	writeFileSync(join(root, "right/deep/z"), "found");
	assert.match(await search(), /right\/deep\/z:1: found/u);
	const cold = await setup();
	for (const offset of [0, 1, folder.indexOf("😀") - folder.indexOf("\n")]) {
		const params = { op: "list", path: "right", offset, limit: 1 };
		assert.deepEqual(
			await notes(cwd, params),
			await notesIn(cold.tools, cold.context)(cwd, params),
		);
	}
});

await test("cached notes listings stay live across nested changes, appends and alias retargets", async (t) => {
	const dir = notesTempDirectory(t);
	const root = join(dir, ".pi", "notes");
	const nested = join(root, "nested");
	const file = join(nested, "one.md");
	mkdirSync(nested, { recursive: true });
	writeFileSync(file, "old");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const list = async () => toolText(await notes(dir, { op: "list" }));
	assert.match(await list(), /one\.md  3B/u);
	const search = async () => toolText(await notes(dir, { op: "search", query: "match" }));
	assert.doesNotMatch(await search(), /one\.md/u);
	appendFileSync(file, " match");
	assert.match(await list(), /one\.md  9B/u);
	assert.match(await search(), /one\.md:1: old match/u);
	await notes(dir, { op: "append", path: "nested/one.md", content: "more" });
	assert.match(await list(), /one\.md  15B/u);
	await notes(dir, { op: "write", path: "nested/two.md", content: "new" });
	assert.match(await list(), /two\.md  3B/u);
	rmSync(file);
	assert.doesNotMatch(await list(), /one\.md/u);
	const alias = join(root, "alias.md");
	symlinkSync(join(nested, "two.md"), alias);
	assert.match(await list(), /alias\.md  3B/u);
	unlinkSync(alias);
	const outside = join(dir, "outside.md");
	symlinkSync(outside, alias);
	assert.doesNotMatch(await list(), /alias\.md/u);
	writeFileSync(outside, "restored");
	assert.match(await list(), /alias\.md  8B/u);
});

await test("nested project-package notes do not leak through outer package list or search", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const project = realpathSync(directory.path);
	const outer = join(join(project, ".pi"), "git", "github.com", "acme", "outer");
	const inner = join(outer, ".pi", "git", "github.com", "acme", "inner");
	mkdirSync(inner, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: outer });
	execFileSync("git", ["init", "-q"], { cwd: inner });
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	await notes(outer, { op: "write", path: "outer.md", content: "outer checkpoint" });
	await notes(inner, { op: "write", path: "inner.md", content: "inner checkpoint" });
	const outerList = toolText(await notes(outer, { op: "list" }));
	assert.match(outerList, /outer\.md/);
	assert.doesNotMatch(outerList, /inner\.md/);
	assert.doesNotMatch(
		toolText(await notes(outer, { op: "search", query: "checkpoint" })),
		/inner checkpoint/,
	);
	assert.match(
		toolText(await notes(inner, { op: "search", query: "checkpoint" })),
		/inner checkpoint/,
	);
	assert.doesNotMatch(toolText(await notes(inner, { op: "list" })), /outer\.md/);
	// An outer note named like the nested checkout's path remains only an outer note.
	await notes(outer, {
		op: "write",
		path: ".pi/git/github.com/acme/inner/notes/inner.md",
		content: "not the inner note",
	});
	assert.match(
		toolText(await notes(inner, { op: "read", path: "inner.md" })),
		/inner checkpoint$/,
	);
});

await test("notes list and search follow aliases while skipping cycles and missing targets", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
	const notesDir = join(dir, ".pi", "notes");
	mkdirSync(join(notesDir, "nested"), { recursive: true });
	writeFileSync(join(notesDir, "nested", "state.md"), "checkpoint");
	symlinkSync("nested", join(notesDir, "alias"), "dir");
	symlinkSync("..", join(notesDir, "nested", "back"), "dir");
	symlinkSync("deleted.md", join(notesDir, "missing.md"));
	symlinkSync("deleted-directory", join(notesDir, "missing-directory"), "dir");
	const { tools, context } = await setup();
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, { ...context, cwd: dir });

	assert.equal(
		toolText(await notes({ op: "list" })).split("\n")[0],
		`Notes directory: ${notesDir}`,
	);
	assert.match(
		toolText(await notes({ op: "list" }))
			.split("\n")
			.slice(1)
			.join("\n"),
		/^alias\/state\.md  10B  \S+\nnested\/state\.md  10B  \S+$/,
	);
	assert.equal(
		toolText(await notes({ op: "search", query: "checkpoint" })),
		"alias/state.md:1: checkpoint\nnested/state.md:1: checkpoint",
	);
});

for (const change of ["remove file", "remove folder", "replace folder with file"]) {
	await test(`notes search keeps sibling hits after stat: ${change}`, async (t) => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-search-")));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const root = join(cwd, ".pi", "notes");
		const target = join(root, "gone");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "kept"), "needle");
		if (change === "remove file") {
			writeFileSync(target, "needle");
		} else {
			mkdirSync(target);
		}
		const { tools, context } = await setup();
		const result = await withObservedStats(
			(path) => {
				if (path === target) {
					rmSync(target, { recursive: true });
					if (change === "replace folder with file") {
						writeFileSync(target, "replacement");
					}
				}
			},
			() => run(tools, "notes", { op: "search", query: "needle" }, { ...context, cwd }),
		);
		assert.equal(toolText(result), "kept:1: needle");
	});
}

await test("notes list and search skip entries removed while an earlier folder is walked", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
	const root = join(dir, ".pi", "notes");
	mkdirSync(join(root, "a-many"), { recursive: true });
	writeFileSync(join(root, "a-many", "first.md"), "needle in a-many");
	const { tools, context } = await setup();
	// Another session's cleanup removes later entries once the walk is inside a-many.
	const cleanupDuring = async (params: Readonly<Record<string, unknown>>) => {
		mkdirSync(join(root, "z-doomed"), { recursive: true });
		writeFileSync(join(root, "z-doomed", "note.md"), "needle in a removed folder");
		writeFileSync(join(root, "z-doomed.md"), "needle in a removed note");
		let removed = false;
		const result = await withObservedStats(
			(path) => {
				if (path === join(root, "a-many", "first.md") && !removed) {
					rmSync(join(root, "z-doomed"), { recursive: true });
					rmSync(join(root, "z-doomed.md"));
					removed = true;
				}
			},
			async () => run(tools, "notes", params, { ...context, cwd: dir }),
		);
		assert.equal(removed, true, "the cleanup ran during the walk");
		return toolText(result);
	};
	assert.match(
		await cleanupDuring({ op: "list" }),
		/^Notes directory: .+\na-many\/first\.md {2}16B {2}\S+$/,
	);
	assert.equal(
		await cleanupDuring({ op: "search", query: "needle" }),
		"a-many/first.md:1: needle in a-many",
	);
});

await test("notes list, folder reads and search let Pi keep running and stop when cancelled mid-walk", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
	const root = join(dir, ".pi", "notes", "project");
	for (let topic = 0; topic < 20; topic++) {
		mkdirSync(join(root, `topic-${topic}`), { recursive: true });
		for (let note = 0; note < 50; note++) {
			writeFileSync(join(root, `topic-${topic}`, `note-${note}.md`), "checkpoint");
		}
	}
	const { tools, context } = await setup();
	const execute = (params: Readonly<Record<string, unknown>>, signal: AbortSignal) =>
		run(tools, "notes", params, { ...context, cwd: dir }, signal);
	const exercise = async (params: Readonly<Record<string, unknown>>) => {
		let turned = false;
		setImmediate(() => {
			turned = true;
		});
		const result = toolText(await execute(params, new AbortController().signal));
		assert.equal(turned, true, `${JSON.stringify(params)} let Pi run other work meanwhile`);
		return result;
	};
	const cancelMidWalk = async (params: Readonly<Record<string, unknown>>) => {
		const controller = new AbortController();
		await withObservedStats(
			(path) => {
				if (path.endsWith("note-0.md")) {
					controller.abort();
				}
			},
			async () => assert.rejects(execute(params, controller.signal), { name: "AbortError" }),
		);
	};
	const listed = /^project\/topic-\d+\/note-\d+\.md {2}10B /m;
	assert.match(await exercise({ op: "list" }), listed);
	assert.match(await exercise({ op: "read", path: "project" }), listed);
	assert.match(
		await exercise({ op: "search", query: "checkpoint" }),
		/^project\/topic-\d+\/note-\d+\.md:1: checkpoint$/m,
	);

	// A walk that continues after the abort reaches this loop and fails with ELOOP instead.
	symlinkSync("zz-loop", join(root, "zz-loop"));
	await cancelMidWalk({ op: "list" });
	await cancelMidWalk({ op: "read", path: "project" });
	await cancelMidWalk({ op: "search", query: "checkpoint" });
});

await test("notes list newest first with sizes, read folders as listings, and search only text notes", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
	const root = join(dir, ".pi", "notes");
	mkdirSync(join(root, "task"), { recursive: true });
	const files: Array<[string, string | Buffer, number]> = [
		["old.md", "needle old", 1_000],
		[
			"task/fixture.sqlite",
			Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.from("needle inside binary")]),
			2_000,
		],
		["task/current.md", "needle current", 3_000],
	];
	for (const [path, content, time] of files) {
		writeFileSync(join(root, path), content);
		utimesSync(join(root, path), new Date(time), new Date(time));
	}
	const { tools, context } = await setup();
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, { ...context, cwd: dir });
	assert.equal(
		toolText(await notes({ op: "list" })),
		[
			`Notes directory: ${root}`,
			"task/current.md  14B  1970-01-01T00:00Z",
			"task/fixture.sqlite  36B  1970-01-01T00:00Z",
			"old.md  10B  1970-01-01T00:00Z",
		].join("\n"),
	);
	const folder = toolText(await notes({ op: "list", path: "task" }));
	assert.match(
		folder.split("\n").slice(1).join("\n"),
		/^task\/current\.md .+\ntask\/fixture\.sqlite .+$/,
	);
	assert.equal(
		toolText(await notes({ op: "read", path: "task" })),
		folder,
		"reading a folder lists it instead of failing",
	);
	assert.equal(
		toolText(await notes({ op: "search", query: "needle" })),
		"task/current.md:1: needle current\nold.md:1: needle old",
	);
	await assert.rejects(
		notes({ op: "read", path: "task/fixture.sqlite" }),
		/binary file \(36B\); notes read returns text only/,
	);
});

// Evidence trees in .pi/notes once held tens of gigabytes. Search read every file and kept every
// match before paging, so a broad query exhausted Pi's memory.

await test("long note reads page by UTF-16 offset and honor cancellation", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
	const { tools, context: base } = await setup();
	const context = { ...base, cwd: dir };
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, context);
	const header = `File: ${join(dir, ".pi", "notes", "big.md")}\n`;
	const pageChars = 40_000 - header.length;
	// The emoji straddles the 64 KiB read boundary; offsets count UTF-16 code units.
	const body = `${"é".repeat(32_767)}😀${"c".repeat(52_231)}`;
	await notes({ op: "write", path: "big.md", content: body });
	const first = toolText(await notes({ op: "read", path: "big.md" }));
	assert.equal(
		first,
		`${header}${body.slice(0, pageChars)}\n[chars 0-${pageChars} of 85000; continue with offset ${pageChars}]`,
	);
	const second = toolText(await notes({ op: "read", path: "big.md", offset: pageChars }));
	assert.equal(
		second,
		`${header}${body.slice(pageChars, pageChars * 2)}\n[chars ${pageChars}-${pageChars * 2} of 85000; continue with offset ${pageChars * 2}]`,
	);
	const third = toolText(await notes({ op: "read", path: "big.md", offset: pageChars * 2 }));
	assert.equal(third, header + body.slice(pageChars * 2));
	assert.equal(
		toolText(await notes({ op: "read", path: "big.md", offset: 85_000 })),
		"Offset 85000 is past the end of big.md (85000 chars). Restart with offset 0.",
	);
	const controller = new AbortController();
	const opened = Promise.withResolvers<undefined>();
	const resume = Promise.withResolvers<undefined>();
	const { open } = fsPromises;
	const opens = mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (args[0] === join(dir, ".pi", "notes", "big.md") && args[1] === "r") {
			opened.resolve(undefined);
			await resume.promise;
		}
		return handle;
	});
	syncBuiltinESMExports();
	try {
		const pending = run(
			tools,
			"notes",
			{ op: "read", path: "big.md" },
			context,
			controller.signal,
		);
		await Promise.race([opened.promise, pending]);
		controller.abort();
		resume.resolve(undefined);
		await assert.rejects(pending, { name: "AbortError" });
	} finally {
		resume.resolve(undefined);
		opens.mock.restore();
		syncBuiltinESMExports();
	}
});

await test(
	"a looping or escaping parent alias blocks the older note without hiding healthy references",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const parentRoot = join(cwd, "parent-notes");
		const grandRoot = join(cwd, "grand-notes");
		mkdirSync(grandRoot);
		const grand = { root: grandRoot, scope: "" };
		for (const file of ["escape.md", "loop.md", "healthy.md"]) {
			writeFileSync(join(grandRoot, file), `grandparent ${file}`);
		}
		const parentBinding = forkBindingOf(SessionManager.inMemory(cwd), parentRoot, grand);
		await ensureManifest(parentBinding);
		const parentDirectory = join(parentRoot, parentBinding.scope);
		mkdirSync(parentDirectory, { recursive: true });
		symlinkSync(join(grandRoot, "escape.md"), join(parentDirectory, "escape.md"));
		symlinkSync("loop.md", join(parentDirectory, "loop.md"));
		const sessionManager = SessionManager.inMemory(cwd);
		sessionManager.appendCustomEntry(NOTES_BINDING, parentBinding);
		recordNotesReceipt(
			sessionManager,
			grand,
			["escape.md", "loop.md", "healthy.md"].map((path) => ({
				root: grandRoot,
				scope: "",
				path,
				kind: "read",
			})),
		);
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd, sessionManager });
		const listed = toolText(await notes({ op: "list" }));
		assert.match(listed, /healthy\.md/u);
		assert.match(listed, /1 unavailable ancestor note reference/u);
		assert.doesNotMatch(listed, /(?:escape|loop)\.md/u);
		const searched = toolText(await notes({ op: "search", query: "grandparent" }));
		assert.match(searched, /grandparent healthy\.md/u);
		assert.doesNotMatch(searched, /(?:escape|loop)\.md/u);
		const scope = forkScope(requireValue(sessionManager.getHeader()));
		const binding = requireValue(await readManifest(join(root, scope)));
		assert.deepEqual(
			binding.seeds.map(({ path }) => path),
			["healthy.md"],
		);
	},
);

await test(
	"FIFO notes never enter a listing or text read",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		execFileSync("mkfifo", [join(root, "pipe.md")], { timeout: 5_000 });
		writeFileSync(join(root, "regular.md"), "checkpoint");
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		assert.doesNotMatch(toolText(await notes(cwd, { op: "list" })), /pipe\.md/u);
		assert.match(toolText(await notes(cwd, { op: "list", path: "pipe.md" })), /no notes/u);
		assert.equal(
			toolText(await notes(cwd, { op: "search", query: "checkpoint" })),
			"regular.md:1: checkpoint",
		);
		await assert.rejects(notes(cwd, { op: "read", path: "pipe.md" }), /not a regular file/u);
	},
);

await test("recorded cache invalidations work through case aliases and forget deleted names with unchanged directory stats", async (t) => {
	const { root } = temporaryNotes(t);
	const gone = join(root, "Task.md");
	writeFileSync(gone, "original");
	writeFileSync(join(root, "kept.md"), "retained");
	const { stat } = fsPromises;
	const unchanged = await stat(root);
	let deletedStats = 0;
	let deleted = false;
	const stats = t.mock.method(
		fsPromises,
		"stat",
		async (path: string, options?: Readonly<StatOptions>) => {
			if (path === root) {
				return unchanged;
			}
			if (deleted && path === gone) {
				deletedStats++;
			}
			return stat(path, options);
		},
	);
	syncBuiltinESMExports();
	try {
		const inventory = new NoteInventory();
		const scope = { root, scope: "" };
		const list = () =>
			inventory.under(scope, undefined, {
				signal: undefined,
				notice: (message) => assert.fail(message),
			});
		const initial = requireValue((await list()).find((file) => file.path === gone));
		if (isCaseInsensitiveNotesRoot(root)) {
			inventory.invalidate(scope, "task.md", false);
			assert.notEqual(
				(await list()).find((file) => file.path === gone),
				initial,
			);
		}
		unlinkSync(gone);
		deleted = true;
		inventory.invalidate(scope, "Task.md", true);
		for (let attempt = 0; attempt < 2; attempt++) {
			assert.deepEqual(
				(await list()).map((file) => pathModule.basename(file.path)),
				["kept.md"],
			);
		}
		assert.equal(deletedStats, 0, "a delete refreshes directory names before statting files");
	} finally {
		stats.mock.restore();
		syncBuiltinESMExports();
	}
});
