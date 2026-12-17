import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "posthorse-cache-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessions = join(root, "sessions");
	const dir = join(sessions, "project");
	mkdirSync(dir, { recursive: true });
	const scope = { dir, cwd: root };
	const source: HistorySource = {
		launchScope: scope,
		agentDir: () => root,
		projectScope: () => scope,
		projection: () => [],
		branch: () => [],
		entry: () => undefined,
	};
	const search = (query: string, all = true) =>
		historyMatches(source, { op: "search", all, query }, undefined, (message) => {
			throw new Error(message);
		});
	const database = join(root, "cache", "posthorse", `${hash("sha256", sessions)}.sqlite`);
	const journal = (id: string, parentSession?: string) =>
		[
			JSON.stringify({ type: "session", version: 3, id, cwd: root, parentSession }),
			JSON.stringify({
				type: "message",
				id,
				parentId: null,
				message: { role: "user", content: `shared-marker ${id}` },
			}),
			"",
		].join("\n");
	const cold = (query: string, tempDir = tmpdir()) => {
		const probe = fileURLToPath(new URL("../archive-probe.ts", import.meta.url));
		const text = execFileSync(process.execPath, [probe, dir, root, query], {
			encoding: "utf8",
			env: { ...process.env, PI_CODING_AGENT_DIR: root, TMPDIR: tempDir, TEMP: tempDir },
		});
		const output: unknown = JSON.parse(text);
		assert.ok(
			typeof output === "object" &&
				output !== null &&
				"spawns" in output &&
				"result" in output &&
				"discoveryOpens" in output &&
				"listings" in output,
		);
		return output;
	};
	return { root, dir, sessions, database, search, cold, journal };
}

await test("temporary sessions stay searchable without creating a cache outside the temp directory", async (t) => {
	const { root, dir, sessions, cold, search, journal } = fixture(t);
	writeFileSync(join(dir, "archive.jsonl"), journal("archive"));
	// Narrow the child process's temp directory so the fixture's agent directory is outside it.
	const uncached = cold("shared-marker", realpathSync(sessions));
	assert.equal(statSync(join(root, "cache"), { throwIfNoEntry: false }), undefined);
	const cached = await search("shared-marker");
	assert.equal(cached.hits.length, 1);
	assert.deepEqual(uncached.result, JSON.parse(JSON.stringify(cached)));
});

await test("only project searches persist discovery; a new process skips every unchanged directory read and header open but still uses ripgrep", async (t) => {
	const { root, dir, sessions, database, search, cold, journal } = fixture(t);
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
	assert.ok(Number(replay.spawns) > 0);
	const db = new DatabaseSync(database);
	t.after(() => db.close());
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.n, 3);
	assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
	assert.deepEqual(
		db
			.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
			.all()
			.map((row) => row.name),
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
		db.prepare("SELECT parent_session FROM headers WHERE header_id='other'").get()
			?.parent_session,
		main,
	);
	const result = await search("shared-marker");
	assert.equal(result.hits.length, 2);
	assert.deepEqual(changed.result, JSON.parse(JSON.stringify(result)));
});

await test("removing a run tree prunes all descendants without deleting a similarly named neighbor", async (t) => {
	const { dir, search, database, journal } = fixture(t);
	const removed = join(dir, "run");
	const kept = join(dir, "run-next");
	for (const path of [removed, kept]) {
		mkdirSync(join(path, "nested"), { recursive: true });
		writeFileSync(join(path, "root.jsonl"), journal("parent"));
		writeFileSync(join(path, "nested", "child.jsonl"), journal("child"));
	}
	assert.equal((await search("shared-marker")).hits.length, 4);
	const db = new DatabaseSync(database);
	t.after(() => db.close());
	rmSync(removed, { recursive: true });
	assert.equal((await search("shared-marker")).hits.length, 2);
	for (const query of ["SELECT path FROM listings", "SELECT dir AS path FROM headers"]) {
		const paths = db
			.prepare(query)
			.all()
			.map((row) => String(row.path));
		assert.equal(
			paths.some((path) => path === removed || path.startsWith(removed + sep)),
			false,
		);
		assert.ok(paths.some((path) => path.startsWith(kept)));
	}
	rmSync(join(kept, "root.jsonl"));
	assert.equal((await search("shared-marker")).hits.length, 1);
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.n, 1);
});

await test("a fresh process replaces an obsolete schema and preserves the rebuilt discovery cache", async (t) => {
	const { dir, database, search, cold, journal } = fixture(t);
	writeFileSync(join(dir, "archive.jsonl"), journal("archive"));
	const miss = await search("absent");
	const db = new DatabaseSync(database);
	t.after(() => db.close());
	db.exec(`DROP TABLE headers;
		DROP TABLE listings;
		CREATE TABLE headers(path TEXT PRIMARY KEY);
		CREATE TABLE listings(path TEXT PRIMARY KEY);
		PRAGMA user_version=0;`);
	assert.deepEqual(cold("absent").result, JSON.parse(JSON.stringify(miss)));
	assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.n, 1);
	assert.equal(
		db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get()?.n,
		2,
	);
	assert.equal(cold("absent").discoveryOpens, 0);
});

await test("a busy writer or corrupt database cannot hide a changed journal", async (t) => {
	const { dir, database, search, journal, cold } = fixture(t);
	const path = join(dir, "archive.jsonl");
	writeFileSync(path, journal("old"));
	assert.equal((await search("new-marker")).hits.length, 0);
	const db = new DatabaseSync(database);
	let busy: unknown;
	try {
		db.exec("BEGIN IMMEDIATE");
		writeFileSync(path, journal("new-marker"));
		busy = cold("new-marker").result;
		assert.equal(db.prepare("SELECT header_id FROM headers").get()?.header_id, "old");
	} finally {
		db.close();
	}
	writeFileSync(database, "corrupt");
	assert.deepEqual(cold("new-marker").result, busy);
	const live = await search("new-marker");
	assert.equal(live.hits.length, 1);
	assert.deepEqual(busy, JSON.parse(JSON.stringify(live)));
});
