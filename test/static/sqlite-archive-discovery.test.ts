import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { scopedSessionFiles } from "../../src/session-files.ts";
import { shortKey } from "../../src/message-text.ts";
import { sqliteArchiveFixture } from "./sqlite-archive-fixture.ts";

await test("reading a child result by file key touches only the selected run, not its siblings", async (t) => {
	const { root, dir, sessions, journal, cold } = sqliteArchiveFixture(t);
	writeFileSync(join(dir, "owner.jsonl"), journal("owner"));
	for (let i = 0; i < 16; i++) {
		const run = join(sessions, "agent-runs", "owner", `run-${i}`);
		const sibling = join(sessions, `project-${i}`, "nested");
		mkdirSync(run, { recursive: true });
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(run, "child.jsonl"), journal(`child-${i}`));
		writeFileSync(join(sibling, "other.jsonl"), journal(`other-${i}`));
	}
	const source = "agent-runs/owner/run-7/child.jsonl";
	const fileKey = shortKey(source);
	// Search in a separate process: this reader has no listings, headers or locators in memory.
	assert.ok(JSON.stringify(cold("child-7").result).includes(`child-7@${fileKey}`));
	const stats = t.mock.method(fs, "stat");
	const reads = t.mock.method(fs, "readdir");
	const opens = t.mock.method(fs, "open");
	syncBuiltinESMExports();
	try {
		for (const agentDir of [root, undefined]) {
			const found: string[] = [];
			for await (const item of scopedSessionFiles({
				dir,
				cwd: root,
				currentSessionId: "owner",
				fileKey,
				agentDir,
			})) {
				found.push(item.source);
			}
			assert.deepEqual(found, [source]);
		}
		assert.equal(reads.mock.callCount(), 0);
		const touched = new Set(
			[...stats.mock.calls, ...opens.mock.calls].map((call) => String(call.arguments[0])),
		);
		assert.deepEqual([...touched], [join(sessions, source)]);
	} finally {
		stats.mock.restore();
		reads.mock.restore();
		opens.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("an agent-run search satisfied by its branch skips sibling layout discovery", async (t) => {
	const { root, sessions } = sqliteArchiveFixture(t);
	const scope = { dir: join(sessions, "agent-runs", "owner", "run"), cwd: root };
	mkdirSync(scope.dir, { recursive: true });
	const source: HistorySource = {
		launchScope: scope,
		agentDir: () => root,
		projectScope: () => scope,
		projection: () => [],
		branch: () =>
			["one", "two"].map((id) => ({
				type: "message",
				id,
				message: { role: "user", content: `branch marker ${id}` },
			})),
		entry: () => undefined,
	};
	const reads = t.mock.method(fs, "readdir");
	syncBuiltinESMExports();
	try {
		const result = await historyMatches(
			source,
			{ op: "search", all: true, query: "branch marker", limit: 1 },
			undefined,
			(message) => {
				throw new Error(message);
			},
		);
		assert.ok(result.hits.some((hit) => hit.id === "two"));
		assert.equal(reads.mock.callCount(), 0);
	} finally {
		reads.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("a fork outside the sessions root persists its child locator under the ancestor layout", async (t) => {
	const { root, dir, sessions, journal, search, cold } = sqliteArchiveFixture(t);
	const local = join(root, "custom", "local");
	const fork = { dir: local, currentFile: join(local, "fork.jsonl") };
	mkdirSync(fork.dir, { recursive: true });
	const parent = join(dir, "parent.jsonl");
	writeFileSync(parent, journal("parent"));
	writeFileSync(fork.currentFile, journal("fork", parent));
	const source = "agent-runs/fork/run/child.jsonl";
	mkdirSync(join(sessions, "agent-runs", "fork", "run"), { recursive: true });
	writeFileSync(join(sessions, source), journal("child"));
	const fileKey = shortKey(source);
	assert.equal((await search("child", true, fork)).hits[0]?.id, `child@${fileKey}`);
	const replay = cold("child", fork);
	assert.equal(replay.discoveryOpens, 0);
	assert.ok(JSON.stringify(replay.result).includes(`child@${fileKey}`));
	const reads = t.mock.method(fs, "readdir");
	syncBuiltinESMExports();
	try {
		const found: string[] = [];
		for await (const file of scopedSessionFiles({
			...fork,
			cwd: root,
			currentSessionId: "fork",
			agentDir: root,
			fileKey,
		})) {
			found.push(file.source);
		}
		assert.deepEqual(found, [source]);
		assert.equal(reads.mock.callCount(), 0);
	} finally {
		reads.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("two custom launch roots each persist their shared ancestor from one process", async (t) => {
	const { root, dir, journal, search, cold } = sqliteArchiveFixture(t);
	const parent = join(dir, "parent.jsonl");
	writeFileSync(parent, journal("parent"));
	const fork = (id: string) => {
		const home = join(root, id, "local");
		mkdirSync(home, { recursive: true });
		const currentFile = join(home, "fork.jsonl");
		writeFileSync(currentFile, journal(id, parent));
		return { dir: home, currentFile, cwd: root };
	};
	const first = fork("first");
	const second = fork("second");
	for (const launch of [first, second, first, second]) {
		assert.equal((await search("parent", true, launch)).hits.length, 1);
	}
	const close = t.mock.method(DatabaseSync.prototype, "close");
	for (const launch of [first, second]) {
		assert.equal((await search("parent", true, launch)).hits.length, 1);
	}
	assert.equal(close.mock.callCount(), 0);
	const replay = cold("parent", second);
	assert.ok(JSON.stringify(replay.result).includes("shared-marker parent"));
	assert.equal(replay.discoveryOpens, 0);
});

await test("a pre-index child lookup stops at the matching directory instead of launching every probe", async (t) => {
	const { root, dir, sessions, journal } = sqliteArchiveFixture(t);
	const owner = join(sessions, "agent-runs", "owner");
	for (let i = 0; i < 50; i++) {
		const run = join(owner, `run-${i}`);
		mkdirSync(run, { recursive: true });
		writeFileSync(join(run, "child.jsonl"), journal(`child-${i}`));
	}
	const runs = await fs.readdir(owner, { withFileTypes: true });
	const middle = Math.floor(runs.length / 2);
	const target = runs[middle];
	assert.ok(target);
	const source = `agent-runs/owner/${target.name}/child.jsonl`;
	const stats = t.mock.method(fs, "stat");
	const reads = t.mock.method(fs, "readdir");
	syncBuiltinESMExports();
	try {
		const found: string[] = [];
		for await (const item of scopedSessionFiles({
			dir,
			cwd: root,
			currentSessionId: "owner",
			fileKey: shortKey(source),
		})) {
			found.push(item.source);
		}
		assert.deepEqual(found, [source]);
		const expected = runs.slice(0, middle + 1).map((run) => join(owner, run.name));
		for (const calls of [stats.mock.calls, reads.mock.calls]) {
			const entered = calls
				.map((call) => String(call.arguments[0]))
				.filter((path) => path.startsWith(owner + sep) && !path.endsWith(".jsonl"));
			assert.deepEqual(entered, expected);
		}
	} finally {
		stats.mock.restore();
		reads.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("only project searches persist discovery; a new process skips every unchanged directory read and header open but still attempts ripgrep", async (t) => {
	const { root, dir, sessions, database, search, cold, journal } = sqliteArchiveFixture(t);
	const other = join(sessions, "sibling");
	mkdirSync(other);
	const main = join(dir, "main.jsonl");
	const sibling = join(other, "sibling.jsonl");
	writeFileSync(main, journal("main"));
	writeFileSync(sibling, journal("other"));
	writeFileSync(join(other, "malformed.jsonl"), "not a session\n");
	await search("unrelated", false);
	assert.equal(statSync(database, { throwIfNoEntry: false }), undefined);
	const miss = await search("unrelated");
	const replay = cold("unrelated");
	assert.deepEqual(replay.result, JSON.parse(JSON.stringify(miss)));
	assert.equal(replay.discoveryOpens, 0);
	assert.equal(replay.listings, 0);
	assert.ok(replay.spawns > 0);
	using db = new DatabaseSync(database);
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 3);
	assert.equal(db.prepare("PRAGMA journal_mode").get()?.["journal_mode"], "wal");
	assert.deepEqual(
		db
			.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
			.all()
			.map((row) => row["name"]),
		["headers", "listings"],
	);
	if (process.platform !== "win32") {
		assert.equal(statSync(database).mode & 0o777, 0o600);
		assert.equal(statSync(join(root, "cache", "posthorse")).mode & 0o777, 0o700);
	}
	assert.equal((await search("shared-marker")).hits.length, 1);
	writeFileSync(sibling, journal("other", main));
	const changed = cold("shared-marker");
	assert.equal(changed.discoveryOpens, 1);
	assert.equal(changed.listings, 0);
	assert.equal(
		db.prepare("SELECT parent_session FROM headers WHERE header_id='other'").get()?.[
			"parent_session"
		],
		main,
	);
	const result = await search("shared-marker");
	assert.equal(result.hits.length, 2);
	assert.deepEqual(changed.result, JSON.parse(JSON.stringify(result)));
});

await test("warm SQLite archivedRun hit for a sibling worktree fork skips agent-runs traversal", async (t) => {
	const { root, dir, sessions, journal, cold } = sqliteArchiveFixture(t);
	const mainFile = join(dir, "main.jsonl");
	writeFileSync(mainFile, journal("main"));
	const siblingDir = join(sessions, "worktree-fork");
	mkdirSync(siblingDir, { recursive: true });
	const forkFile = join(siblingDir, "fork-owner.jsonl");
	writeFileSync(forkFile, journal("fork-owner", mainFile));
	const agentRunsDir = join(sessions, "agent-runs");
	for (let i = 0; i < 20; i++) {
		const run = join(agentRunsDir, "fork-owner", `run-${i}`);
		mkdirSync(run, { recursive: true });
		writeFileSync(join(run, "child.jsonl"), journal(`sibling-child-${i}`));
	}
	const source = "agent-runs/fork-owner/run-11/child.jsonl";
	const fileKey = shortKey(source);
	// Warm SQLite in a separate process so in-memory caches start empty here.
	assert.ok(
		JSON.stringify(cold("sibling-child-11").result).includes(`sibling-child-11@${fileKey}`),
	);

	const reads = t.mock.method(fs, "readdir");
	syncBuiltinESMExports();
	try {
		const found: string[] = [];
		for await (const item of scopedSessionFiles({
			dir,
			cwd: root,
			currentFile: mainFile,
			currentSessionId: "main",
			fileKey,
			agentDir: root,
		})) {
			found.push(item.source);
		}
		assert.deepEqual(found, [source]);
		assert.equal(
			reads.mock.calls.some((call) => String(call.arguments[0]).startsWith(agentRunsDir)),
			false,
			"warm sibling-fork archivedRun lookup must not traverse agent-runs/",
		);
	} finally {
		reads.mock.restore();
		syncBuiltinESMExports();
	}
});
