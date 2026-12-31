import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import type { FileStatFingerprint } from "../../src/bounded-cache.ts";
import { shortKey } from "../../src/message-text.ts";
import { scopedSessionFiles } from "../../src/session-files.ts";
import {
	encodedCwd,
	headerReader,
	newestFirst,
	resolveProjectLayout,
} from "../../src/session-project-scope.ts";
import { setFixtureEnv } from "../harness.ts";
import {
	archiveHistory,
	historyJournal,
	historyLayout,
	listHistoryScope,
	historyRoot,
	historyUser,
	projectHits,
} from "./history-fixtures.ts";

const discoveryFixture = historyLayout;

await test("warm searches follow nested journal moves and in-place fork changes", async (t) => {
	const { root, cwd, dir, sessions } = historyLayout(t);
	const main = historyJournal(join(dir, "main.jsonl"), { id: "main", cwd }, [
		historyUser("m", "scope needle main"),
	]);
	const nested = join(sessions, "sibling", "nested");
	const fork = join(nested, "fork.jsonl");
	for (const directory of ["background-commands", ".pi-agent-browser-artifacts"]) {
		historyJournal(join(dir, directory, "capture.jsonl"), { id: directory, cwd }, [
			historyUser("capture", "scope needle non-journal artifact"),
		]);
	}
	const writeFork = (parentSession?: string) =>
		historyJournal(
			fork,
			{ id: "fork", cwd: nested, ...(parentSession === undefined ? {} : { parentSession }) },
			[historyUser("f", "scope needle fork")],
		);
	writeFork();
	const { tools, select } = await archiveHistory(root);
	const ctx = select(main, { id: "main", cwd });
	const search = () => projectHits(tools, ctx);
	const initial = await search();
	assert.match(initial, /scope needle main/u);
	assert.doesNotMatch(initial, /scope needle (?:fork|non-journal artifact)/u);

	writeFork(main);
	const found = await search();
	assert.match(found, /scope needle fork/u);
	const moved = join(sessions, "new-project", "moved.jsonl");
	mkdirSync(dirname(moved));
	renameSync(fork, moved);
	const relocated = await search();
	assert.match(relocated, /scope needle fork/u);
	assert.notEqual(relocated.match(/\[f@[^\]]+\]/u)?.[0], found.match(/\[f@[^\]]+\]/u)?.[0]);
	rmSync(moved);
	assert.doesNotMatch(await search(), /scope needle fork/u);
	writeFork(main);
	assert.match(await search(), /scope needle fork/u);
});

for (const change of ["rewrite", "replace", "remove and restore"] as const) {
	await test(`ownerless agent-run discovery reacts when the selected project journal changes: ${change}`, async (t) => {
		const { root, cwd, sessions, runs } = historyLayout(t);
		const stale = join(sessions, "stale", "stale.jsonl");
		const active = join(sessions, "active", "active.jsonl");
		const child = join(runs, "missing-owner", "run", "child.jsonl");
		const write = (file: string, id: string, label: string, mtime: number, launchCwd = cwd) =>
			historyJournal(
				file,
				{ id, cwd: launchCwd },
				[historyUser(id, `scope needle ${label}`)],
				mtime,
			);
		write(stale, "stale", "stale", 1_000);
		write(active, "active", "selected", 2_000);
		write(child, "child", "child", 3_000);
		const { tools, select } = await archiveHistory(root);
		const ctx = select(child, { id: "child", cwd });
		const search = () => projectHits(tools, ctx);
		const initial = await search();
		assert.match(initial, /scope needle selected/u);
		assert.doesNotMatch(initial, /scope needle stale/u);
		const other = join(root, "different-project");
		if (change === "rewrite") {
			write(active, "active", "wrong", 4_000, other);
		} else if (change === "replace") {
			renameSync(write(`${active}.new`, "active", "wrong", 4_000, other), active);
		} else {
			rmSync(dirname(active), { recursive: true });
		}
		const fallback = await search();
		assert.match(fallback, /scope needle stale/u);
		assert.match(fallback, /scope needle child/u);
		assert.doesNotMatch(fallback, /scope needle (?:selected|wrong)/u);
		if (change === "remove and restore") {
			write(active, "active", "recreated", 4_000);
			const restored = await search();
			assert.match(restored, /scope needle recreated/u);
			assert.doesNotMatch(restored, /scope needle stale/u);
		}
	});
}

await test("cold discovery reads only a bounded header from an unrelated multi-megabyte journal without ripgrep", async (t) => {
	using env = new DisposableStack();
	setFixtureEnv(env, "PATH", "");
	const { root, cwd, dir, projectDir } = historyLayout(t);
	const other = join(root, "unrelated");
	const main = historyJournal(join(dir, "main.jsonl"), { id: "main", cwd }, [
		historyUser("main", "scope needle main"),
	]);
	historyJournal(
		join(projectDir(other), "fork.jsonl"),
		{ id: "fork", cwd: other, parentSession: main },
		[historyUser("fork", "scope needle fork")],
	);
	const large = historyJournal(
		join(projectDir(other), "large.jsonl"),
		{ id: "large", cwd: other },
		[historyUser("large", `scope needle unrelated body ${"x".repeat(6 * 1024 * 1024)}`)],
	);
	const otherFork = historyJournal(
		join(projectDir(join(root, "unrelated-worktree")), "other-fork.jsonl"),
		{ id: "other-fork", cwd: join(root, "unrelated-worktree"), parentSession: large },
		[historyUser("other-fork", "scope needle unrelated fork")],
	);
	const { open } = fsPromises;
	const observed = new Map<string, number>();
	const spy = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const file = await open(...args);
		const path = String(args[0]);
		if (path === large || path === otherFork) {
			const read = file.read.bind(file);
			t.mock.method(file, "read", async (...readArgs: Parameters<typeof file.read>) => {
				const result = await read(...readArgs);
				observed.set(path, (observed.get(path) ?? 0) + result.bytesRead);
				return result;
			});
			t.mock.method(file, "createReadStream", () =>
				assert.fail("unrelated bodies must never be streamed"),
			);
		}
		return file;
	});
	syncBuiltinESMExports();
	try {
		const { tools, select } = await archiveHistory(root);
		const ctx = select(main, { id: "main", cwd });
		const cold = await projectHits(tools, ctx);
		assert.match(cold, /scope needle fork/u);
		assert.doesNotMatch(cold, /scope needle unrelated (?:body|fork)/u);
		for (const path of [large, otherFork]) {
			const bytes = observed.get(path) ?? 0;
			assert.ok(bytes > 0 && bytes <= 4096, `${path}: ${bytes} header bytes read`);
		}
		observed.clear();
		assert.equal(await projectHits(tools, ctx), cold);
		assert.equal(observed.size, 0, "repeat discovery reuses unchanged headers");
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

for (const parentIsRun of [false, true]) {
	await test(`warm run layout follows an in-place rewrite of its ${parentIsRun ? "ancestor run" : "ancestor journal"}`, async (t) => {
		const { root, cwd, dir, projectDir, runs, write } = historyLayout(t);
		const other = join(root, "other");
		const updated = join(root, "updated-project");
		const ancestor = parentIsRun
			? join(runs, "missing-owner", "prior", "parent.jsonl")
			: join(dir, "parent.jsonl");
		write(ancestor, "ancestor", { cwd: parentIsRun ? other : cwd });
		write(join(projectDir(other), "owner.jsonl"), "owner", {
			cwd: other,
			parentSession: ancestor,
		});
		const child = write(join(runs, "owner", "run", "child.jsonl"), "child", { cwd: other });
		const lookup = () =>
			resolveProjectLayout(
				{ dir: dirname(child), cwd: other, currentFile: child },
				headerReader(),
			);
		assert.equal((await lookup()).projectCwd, parentIsRun ? other : cwd);
		if (parentIsRun) {
			const main = write(join(dir, "main.jsonl"), "main");
			write(ancestor, "ancestor", { cwd: other, parentSession: main });
		} else {
			write(ancestor, "ancestor", { cwd: updated });
		}
		utimesSync(ancestor, new Date(10_000), new Date(10_000));
		const refreshed = await lookup();
		assert.equal(refreshed.projectCwd, parentIsRun ? cwd : updated);
		if (parentIsRun) {
			assert.equal(refreshed.projectDir, dir);
		}
	});
}

await test("persisted headers reject an empty session ID, and equal mtimes sort by code unit", async (t) => {
	const { dir, write } = historyLayout(t);
	assert.equal(await headerReader()(write(join(dir, "empty.jsonl"), "")), undefined);
	const z = write(join(dir, "Z.jsonl"), "z");
	const a = write(join(dir, "a.jsonl"), "a");
	for (const file of [z, a]) {
		utimesSync(file, 1_700_000_000, 1_700_000_000);
	}
	assert.deepEqual(
		(await newestFirst([a, z])).map(({ file }) => file),
		[z, a],
	);
});

await test("EACCES/EPERM discovery errors in sibling or agent-runs dirs do not abort project history search", async (t) => {
	const root = historyRoot(t);
	const sessionsRoot = join(root, "sessions");
	const projectDir = join(sessionsRoot, encodedCwd(root));
	const agentRunsDir = join(sessionsRoot, "agent-runs");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentRunsDir, { recursive: true });
	const mainFile = join(projectDir, "main.jsonl");
	writeFileSync(
		mainFile,
		`${JSON.stringify({ type: "session", version: 3, id: "main", cwd: root })}\n`,
	);

	const realReaddir = fsPromises.readdir.bind(fsPromises);
	const spy = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof fsPromises.readdir>) => {
			const target = String(args[0]);
			if (target === sessionsRoot || target === agentRunsDir) {
				throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			}
			return realReaddir(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		const found: string[] = [];
		for await (const item of scopedSessionFiles({
			dir: projectDir,
			cwd: root,
			currentFile: mainFile,
			currentSessionId: "main",
		})) {
			found.push(item.file);
		}
		assert.deepEqual(found, [resolve(mainFile)]);

		// Also verify agent-run sibling layout fallback ignores EPERM on sessionsRoot.
		const childDir = join(agentRunsDir, "missing-owner", "run-1");
		mkdirSync(childDir, { recursive: true });
		const childFile = join(childDir, "child.jsonl");
		writeFileSync(
			childFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", cwd: root })}\n`,
		);
		const layout = await resolveProjectLayout(
			{ dir: childDir, cwd: root, currentFile: childFile },
			headerReader(),
		);
		assert.equal(layout.projectCwd, resolve(root));
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("sibling discovery ignores the shared blob tree, including when a run resolves its owner", async (t) => {
	const { sessions, runs, cwd, write } = discoveryFixture(t);
	const owner = write(join(sessions, "custom-project", "owner.jsonl"), "owner");
	write(join(sessions, "blobs", "capture.jsonl"), "not-a-journal");
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	const readdir = t.mock.method(fsPromises, "readdir");
	syncBuiltinESMExports();
	try {
		assert.equal(
			(await resolveProjectLayout({ dir: dirname(child), cwd }, headerReader())).projectDir,
			dirname(owner),
		);
		assert.ok(
			(await listHistoryScope({ dir: dirname(owner), cwd })).some(
				({ file }) => file === child,
			),
		);
		assert.ok(
			readdir.mock.calls.every(({ arguments: [dir] }) => dir !== join(sessions, "blobs")),
		);
	} finally {
		readdir.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("agent-run layout notices a late owner and a restored parent in existing sibling directories", async (t) => {
	const { sessions, runs, cwd, write } = discoveryFixture(t);
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	const fallbackDir = join(sessions, "fallback");
	const ownerDir = join(sessions, "owning");
	const parent = join(sessions, "original", "parent.jsonl");
	mkdirSync(ownerDir);
	mkdirSync(dirname(parent));
	write(join(fallbackDir, "fallback.jsonl"), "fallback");
	const lookup = () => resolveProjectLayout({ dir: dirname(child), cwd }, headerReader());
	assert.equal((await lookup()).projectDir, fallbackDir);
	write(join(ownerDir, "owner.jsonl"), "owner", { parentSession: parent });
	assert.equal((await lookup()).projectDir, ownerDir);
	write(parent, "parent");
	assert.equal((await lookup()).projectDir, dirname(parent));
});

await test("newestFirst skips inaccessible journals without suppressing aborts", async (t) => {
	const { dir, write } = discoveryFixture(t);
	const good = write(join(dir, "good.jsonl"), "good");
	const bad = write(join(dir, "bad.jsonl"), "bad");
	const { stat } = fsPromises;
	let failure: Error = Object.assign(new Error("denied"), { code: "EPERM" });
	const spy = t.mock.method(fsPromises, "stat", async (...args: Parameters<typeof stat>) => {
		if (args[0] === bad) {
			throw failure;
		}
		return stat(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.deepEqual(
			(await newestFirst([bad, good])).map(({ file }) => file),
			[good],
		);
		failure = new DOMException("aborted", "AbortError");
		await assert.rejects(newestFirst([bad, good]), failure);
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("a keyed agent run tests every matching owner before opening any sibling project", async (t) => {
	const { dir, sessions, runs, cwd, root, write } = discoveryFixture(t);
	write(join(dir, "00-owner-copy.jsonl"), "owner", { cwd: root });
	write(join(dir, "99-owner-main.jsonl"), "owner");
	const sibling = dirname(
		write(join(sessions, "irrelevant", "unrelated.jsonl"), "other", { cwd: root }),
	);
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	const scope = { dir, cwd };
	assert.ok((await listHistoryScope(scope)).some(({ file }) => file === child));
	const stats = t.mock.method(fsPromises, "stat");
	syncBuiltinESMExports();
	try {
		const layout = await resolveProjectLayout(scope, headerReader());
		const alias = process.platform === "win32" ? sessions.toUpperCase() : sessions + sep;
		for (const sessionsRoot of [sessions, alias]) {
			const [found] = await listHistoryScope(
				{ ...scope, fileKey: shortKey("agent-runs/owner/run/child.jsonl") },
				undefined,
				{ ...layout, sessionsRoot },
			);
			assert.equal(found?.file, child);
		}
		assert.ok(stats.mock.calls.every(({ arguments: [path] }) => path !== sibling));
	} finally {
		stats.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("cold keyed fork membership reads its owner candidates in a batch", async (t) => {
	const { dir, runs, cwd, write } = discoveryFixture(t);
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	for (let i = 0; i < 8; i++) {
		write(join(dir, `candidate-${i}.jsonl`), `candidate-${i}`);
	}
	write(join(dir, "owner.jsonl"), "owner");
	const fork = write(join(dir, "fork.jsonl"), "fork", { parentSession: child });
	const headers = headerReader();
	let active = 0;
	let max = 0;
	const readHeader = async (file: string) => {
		active++;
		max = Math.max(max, active);
		try {
			return await headers(file);
		} finally {
			active--;
		}
	};
	const [found] = await listHistoryScope(
		{ dir, cwd, fileKey: shortKey("fork.jsonl") },
		{ known: new Map(), readHeader },
	);
	assert.equal(found?.file, fork);
	assert.ok(max > 1, `only ${max} header read in flight`);
});

await test(
	"Windows header and journal stat caches share fingerprints for case-variant paths",
	{ skip: process.platform !== "win32" },
	async (t) => {
		const { dir, write } = discoveryFixture(t);
		const file = write(join(dir, "parent.jsonl"), "parent");
		const alias = join(dir, "PARENT.JSONL");
		const known = new Map<string, FileStatFingerprint>();
		const readHeader = headerReader(undefined, known);
		const header = await readHeader(file);
		assert.equal(header?.id, "parent");
		assert.equal(await readHeader(alias), header);
		const fingerprint = readHeader.fingerprint?.(file);
		assert.ok(fingerprint !== undefined);
		assert.equal(readHeader.fingerprint?.(alias), fingerprint);
		assert.equal((await newestFirst([alias], known))[0]?.info, fingerprint);
		assert.equal(known.size, 1);
	},
);
