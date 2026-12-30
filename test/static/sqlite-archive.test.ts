import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { FileStatFingerprint } from "../../src/bounded-cache.ts";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { sessionListing } from "../../src/session-project-scope.ts";
import { scopedSessionFiles, sessionScan } from "../../src/session-files.ts";
import { shortKey } from "../../src/message-text.ts";
import { archiveDatabasePath, openArchive } from "../../src/sqlite-archive.ts";

const ARCHIVE_SCHEMA_VERSION = 3;
const FUTURE_SCHEMA_VERSION = ARCHIVE_SCHEMA_VERSION + 1;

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
	const cold = (query: string, fork?: { dir: string; currentFile: string }) => {
		const probe = fileURLToPath(new URL("../archive-probe.ts", import.meta.url));
		const args = [probe, fork?.dir ?? dir, root, query];
		if (fork !== undefined) {
			args.push(fork.currentFile);
		}
		const text = execFileSync(process.execPath, args, {
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, PI_CODING_AGENT_DIR: root },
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

await test("reading a child result by file key touches only the selected run, not its siblings", async (t) => {
	const { root, dir, sessions, journal, cold } = fixture(t);
	writeFileSync(join(dir, "owner.jsonl"), journal("owner"));
	for (let i = 0; i < 100; i++) {
		const run = join(sessions, "agent-runs", "owner", `run-${i}`);
		const sibling = join(sessions, `project-${i}`, "nested");
		mkdirSync(run, { recursive: true });
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(run, "child.jsonl"), journal(`child-${i}`));
		writeFileSync(join(sibling, "other.jsonl"), journal(`other-${i}`));
	}
	const source = "agent-runs/owner/run-73/child.jsonl";
	const fileKey = shortKey(source);
	// Search in a separate process: this reader has no listings, headers or locators in memory.
	assert.ok(JSON.stringify(cold("child-73").result).includes(`child-73@${fileKey}`));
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
	const { root, sessions } = fixture(t);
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
	const { root, dir, sessions, journal, cold } = fixture(t);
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
	assert.ok(JSON.stringify(cold("child", fork).result).includes(`child@${fileKey}`));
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
	const { root, dir, journal, cold } = fixture(t);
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
	const search = async (scope: typeof first) =>
		historyMatches(
			{
				launchScope: scope,
				projectScope: () => scope,
				agentDir: () => root,
				branch: () => [],
				projection: () => [],
				entry: () => undefined,
			},
			{ op: "search", all: true, query: "parent" },
			undefined,
			(message) => {
				throw new Error(message);
			},
		);
	await search(first);
	await search(second);
	// The last writer's close can checkpoint each root's WAL.
	await search(first);
	await search(second);
	const close = t.mock.method(DatabaseSync.prototype, "close");
	await search(first);
	await search(second);
	assert.equal(close.mock.callCount(), 0);
	const replay = cold("parent", second);
	assert.ok(JSON.stringify(replay.result).includes("shared-marker parent"));
	assert.equal(replay.discoveryOpens, 0);
});

await test("shared headers retain only the 16 most recently used archive identities", async (t) => {
	const { root, dir, journal } = fixture(t);
	const parent = join(dir, "ancestor.jsonl");
	writeFileSync(parent, journal("ancestor"));
	const read = async (index: number) => {
		const archive = openArchive(root, join(root, `custom-${index}`));
		try {
			assert.equal(
				(await sessionScan(undefined, archive).readHeader(parent))?.id,
				"ancestor",
			);
		} finally {
			archive.close();
		}
	};
	for (let i = 0; i < 16; i++) {
		await read(i);
		await read(i);
	}
	await read(0);
	const close = t.mock.method(DatabaseSync.prototype, "close");
	await read(16);
	await read(0);
	assert.equal(close.mock.callCount(), 1);
	await read(1);
	assert.equal(close.mock.callCount(), 2);
});

await test("a pre-index child lookup stops at the matching directory instead of launching every probe", async (t) => {
	const { root, dir, sessions, journal } = fixture(t);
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

await test("a recreated archive receives unchanged in-memory headers from the next search", async (t) => {
	const { root, dir, sessions, database, search, journal, cold } = fixture(t);
	const path = join(dir, "unchanged.jsonl");
	writeFileSync(path, journal("unchanged"));
	await search("unchanged");
	unlinkSync(database);
	// Another process may have already initialized the new database at this path.
	const replacement = openArchive(root, sessions);
	try {
		assert.equal(replacement.header(path, statSync(path)), undefined);
	} finally {
		replacement.close();
	}
	assert.equal((await search("unchanged")).hits.length, 1);
	const replay = cold("unchanged");
	assert.equal(replay.discoveryOpens, 0);
	assert.ok(JSON.stringify(replay.result).includes("shared-marker unchanged"));
});

for (const timing of ["between searches", "after commit before close", "at connection close"]) {
	await test(`rebuilding the headers table ${timing} repopulates unchanged journals`, async (t) => {
		const { root, sessions, dir, database, journal, search } = fixture(t);
		const file = join(dir, "unchanged.jsonl");
		writeFileSync(file, journal("unchanged"));
		await search("unchanged");
		const db = new DatabaseSync(database);
		t.after(() => db.close());
		const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE name='headers'").get()?.["sql"];
		assert.ok(typeof ddl === "string");
		const rebuild = () =>
			db.exec(
				`DROP TABLE headers; ${ddl}; CREATE INDEX runs ON headers(run_key) WHERE run_key IS NOT NULL;`,
			);
		const pending = timing === "between searches" ? undefined : openArchive(root, sessions);
		try {
			if (pending !== undefined) {
				pending.saveHeader(file, statSync(file), { id: "unchanged", cwd: root });
				await pending.persist();
			}
			if (timing === "at connection close") {
				const close = t.mock.method(
					DatabaseSync.prototype,
					"close",
					function (this: DatabaseSync) {
						close.mock.restore();
						this.close();
						rebuild();
					},
				);
			} else {
				rebuild();
			}
		} finally {
			pending?.close();
		}
		const count = db.prepare("SELECT count(*) AS n FROM headers");
		assert.equal(count.get()?.["n"], 0);
		await search("unchanged");
		assert.equal(count.get()?.["n"], 1);
	});
}

await test("warm project searches skip SQLite and cold opens do not renegotiate WAL", async (t) => {
	const { dir, journal, search } = fixture(t);
	const exec = t.mock.method(DatabaseSync.prototype, "exec");
	const close = t.mock.method(DatabaseSync.prototype, "close");
	writeFileSync(join(dir, "first.jsonl"), journal("first"));
	// Discovery reads headers before ripgrep starts; hosts without rg then stream
	// eligible journals, so count only journal opens that precede the first spawn.
	let spawns = 0;
	const onSpawn = () => {
		spawns++;
	};
	subscribe("child_process", onSpawn);
	t.after(() => unsubscribe("child_process", onSpawn));
	const rawOpen = fs.open.bind(fs);
	let discoveryOpens = 0;
	const open = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
		if (spawns === 0 && String(args[0]).endsWith(".jsonl")) {
			discoveryOpens++;
		}
		return rawOpen(...args);
	});
	syncBuiltinESMExports();
	const searchFresh = (query: string) => {
		spawns = 0;
		return search(query);
	};
	try {
		await searchFresh("absent");
		assert.equal(close.mock.callCount(), 1);
		assert.equal(discoveryOpens, 1);
		await searchFresh("absent");
		assert.equal(close.mock.callCount(), 1);
		await searchFresh("absent");
		assert.equal(close.mock.callCount(), 1);
		assert.equal(discoveryOpens, 1);
	} finally {
		open.mock.restore();
		syncBuiltinESMExports();
	}
	writeFileSync(join(dir, "second.jsonl"), journal("second"));
	assert.equal((await search("second")).hits.length, 1);
	assert.equal(close.mock.callCount(), 2);
	assert.equal(
		exec.mock.calls.filter((call) => /journal_mode\s*=\s*wal/iu.test(call.arguments[0])).length,
		1,
	);
});

await test("removing a zero-byte WAL on the last close keeps the next search warm", async (t) => {
	const { dir, database, journal, search } = fixture(t);
	writeFileSync(join(dir, "archive.jsonl"), journal("archive"));
	const wal = `${database}-wal`;
	let sizeBeforeClose: number | undefined;
	const observe = t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
		observe.mock.restore();
		sizeBeforeClose = statSync(wal, { throwIfNoEntry: false })?.size;
		this.close();
	});
	await search("absent");
	assert.equal(sizeBeforeClose, 0);
	assert.equal(statSync(wal, { throwIfNoEntry: false }), undefined);
	const close = t.mock.method(DatabaseSync.prototype, "close");
	await search("absent");
	assert.equal(close.mock.callCount(), 0);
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
	const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
	rmSync(removed, { recursive: true });
	assert.equal((await search("shared-marker")).hits.length, 2);
	const deletes = prepare.mock.calls
		.map(({ arguments: [sql] }) => sql)
		.filter((sql) =>
			/^DELETE FROM (?:headers WHERE dir=\? OR|listings WHERE path=\? OR)/u.test(sql),
		);
	assert.equal(deletes.length, 2);
	for (const sql of deletes) {
		const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
		const plans = plan.all(
			removed,
			removed + sep,
			removed + String.fromCharCode(sep.charCodeAt(0) + 1),
		);
		assert.ok(plans.some(({ detail }) => String(detail).includes("USING PRIMARY KEY")));
		assert.ok(plans.every(({ detail }) => !String(detail).startsWith("SCAN ")));
	}
	for (const query of ["SELECT path FROM listings", "SELECT dir AS path FROM headers"]) {
		const paths = db
			.prepare(query)
			.all()
			.map((row) => String(row["path"]));
		assert.equal(
			paths.some((path) => path === removed || path.startsWith(removed + sep)),
			false,
		);
		assert.ok(paths.some((path) => path.startsWith(kept)));
	}
	rmSync(join(kept, "root.jsonl"));
	assert.equal((await search("shared-marker")).hits.length, 1);
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 1);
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
	assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], ARCHIVE_SCHEMA_VERSION);
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 1);
	assert.equal(
		db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get()?.["n"],
		2,
	);
	assert.equal(cold("absent").discoveryOpens, 0);
});

await test("upgrading a v2 archive rescans a cached null header for a BOM-prefixed journal", async (t) => {
	const { root, dir, sessions, database, search, journal } = fixture(t);
	const path = join(dir, "bom.jsonl");
	writeFileSync(path, `\uFEFF${journal("bom")}`);
	const archive = openArchive(root, sessions);
	try {
		archive.saveHeader(path, statSync(path), undefined);
	} finally {
		archive.close();
	}
	{
		using db = new DatabaseSync(database);
		db.exec("PRAGMA user_version=2;");
		assert.equal(
			db.prepare("SELECT header_id FROM headers WHERE name='bom.jsonl'").get()?.["header_id"],
			null,
		);
	}
	assert.equal((await search("shared-marker bom")).hits.length, 1);
	using db = new DatabaseSync(database, { readOnly: true });
	assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], ARCHIVE_SCHEMA_VERSION);
	assert.equal(
		db.prepare("SELECT header_id FROM headers WHERE name='bom.jsonl'").get()?.["header_id"],
		"bom",
	);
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
		assert.equal(db.prepare("SELECT header_id FROM headers").get()?.["header_id"], "old");
	} finally {
		db.close();
	}
	writeFileSync(database, "corrupt");
	assert.deepEqual(cold("new-marker").result, busy);
	const live = await search("new-marker");
	assert.equal(live.hits.length, 1);
	assert.deepEqual(busy, JSON.parse(JSON.stringify(live)));
	using repaired = new DatabaseSync(database);
	assert.equal(
		repaired.prepare("SELECT header_id FROM headers WHERE name='archive.jsonl'").get()?.[
			"header_id"
		],
		"new-marker",
	);
});

await test("a corrupt archive is recreated on the same open and saves fresh rows", (t) => {
	const { root, dir, sessions, database, journal } = fixture(t);
	mkdirSync(dirname(database), { recursive: true });
	writeFileSync(database, "not a SQLite database");
	writeFileSync(`${database}-wal`, "abandoned");
	writeFileSync(`${database}-shm`, "abandoned");
	const file = join(dir, "keep.jsonl");
	writeFileSync(file, journal("keep"));
	const archive = openArchive(root, sessions);
	try {
		archive.saveHeader(file, statSync(file), { id: "keep", cwd: root });
	} finally {
		archive.close();
	}
	using db = new DatabaseSync(database, { readOnly: true });
	assert.equal(db.prepare("SELECT header_id FROM headers").get()?.["header_id"], "keep");
});

await test("a corrupt rollback-journal archive rebuilds after switching the same file to WAL", (t) => {
	const { root, dir, sessions, database, journal } = fixture(t);
	mkdirSync(dirname(database), { recursive: true });
	{
		using db = new DatabaseSync(database);
		db.exec(
			"PRAGMA journal_mode=DELETE; CREATE TABLE headers(legacy); INSERT INTO headers VALUES ('old');",
		);
		assert.equal(db.prepare("PRAGMA journal_mode").get()?.["journal_mode"], "delete");
		assert.equal(
			db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='headers'").get()?.[
				"rootpage"
			],
			2,
		);
	}
	const bytes = readFileSync(database);
	const pageSize = bytes.readUInt16BE(16);
	// Page 2 starts with a table b-tree page type. Zero is invalid.
	assert.equal(bytes[pageSize], 13);
	bytes[pageSize] = 0;
	writeFileSync(database, bytes);
	utimesSync(database, 1, 1);
	const file = join(dir, "keep.jsonl");
	writeFileSync(file, journal("keep"));
	const archive = openArchive(root, sessions);
	try {
		archive.saveHeader(file, statSync(file), { id: "keep", cwd: root });
	} finally {
		archive.close();
	}
	using db = new DatabaseSync(database, { readOnly: true });
	assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], ARCHIVE_SCHEMA_VERSION);
	assert.equal(db.prepare("SELECT header_id FROM headers").get()?.["header_id"], "keep");
});

await test("corruption repair does not remove an archive replaced while the old database closes", (t) => {
	const { root, dir, sessions, database, journal } = fixture(t);
	mkdirSync(dirname(database), { recursive: true });
	writeFileSync(database, "not a SQLite database");
	const replacement = join(root, "replacement.sqlite");
	{
		using db = new DatabaseSync(replacement);
		db.exec(
			`PRAGMA user_version=${FUTURE_SCHEMA_VERSION}; CREATE TABLE future(value); INSERT INTO future VALUES ('keep');`,
		);
	}
	const file = join(dir, "keep.jsonl");
	writeFileSync(file, journal("keep"));
	const close = t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
		close.mock.restore();
		this.close();
		renameSync(replacement, database);
	});
	const archive = openArchive(root, sessions);
	try {
		archive.saveHeader(file, statSync(file), { id: "keep", cwd: root });
	} finally {
		archive.close();
	}
	using db = new DatabaseSync(database, { readOnly: true });
	assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], FUTURE_SCHEMA_VERSION);
	assert.equal(db.prepare("SELECT value FROM future").get()?.["value"], "keep");
});

for (const missing of ["tables", "columns"]) {
	await test(`matching archive version repairs missing ${missing}`, async (t) => {
		const { dir, database, search, journal } = fixture(t);
		mkdirSync(dirname(database), { recursive: true });
		if (missing === "columns") {
			await search("initialize");
		}
		{
			using db = new DatabaseSync(database);
			db.exec(
				missing === "tables"
					? `PRAGMA user_version=${ARCHIVE_SCHEMA_VERSION};`
					: "DROP TABLE listings; CREATE TABLE listings(path TEXT PRIMARY KEY);",
			);
		}
		writeFileSync(join(dir, "archive.jsonl"), journal("repaired"));
		assert.equal((await search("repaired")).hits.length, 1);
		using db = new DatabaseSync(database);
		assert.equal(db.prepare("SELECT header_id FROM headers").get()?.["header_id"], "repaired");
		assert.equal(
			db.prepare("SELECT files FROM listings WHERE path=?").get(dir)?.["files"],
			'["archive.jsonl"]',
		);
	});
}

await test("older clients leave newer archive schemas untouched", async (t) => {
	const { dir, database, search, journal } = fixture(t);
	mkdirSync(dirname(database), { recursive: true });
	using db = new DatabaseSync(database);
	db.exec(
		`PRAGMA user_version=${FUTURE_SCHEMA_VERSION}; CREATE TABLE headers(future); INSERT INTO headers VALUES ('keep');`,
	);
	writeFileSync(join(dir, "archive.jsonl"), journal("future"));
	assert.equal((await search("future")).hits.length, 1);
	assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], FUTURE_SCHEMA_VERSION);
	assert.equal(db.prepare("SELECT future FROM headers").get()?.["future"], "keep");
});

await test("invalid listing JSON is repaired without discarding sibling header writes", async (t) => {
	const { root, dir, sessions, database, journal } = fixture(t);
	const file = join(dir, "keep.jsonl");
	writeFileSync(file, journal("keep"));
	const info = statSync(dir);
	const initial = openArchive(root, sessions);
	initial.saveListing(dir, info, { dirs: [], files: [file] });
	initial.close();
	using db = new DatabaseSync(database);
	db.exec("UPDATE listings SET dirs = 'corrupt'");
	const archive = openArchive(root, sessions);
	try {
		assert.equal(archive.listing(dir, info), undefined);
		archive.saveListing(dir, info, { dirs: [], files: [file] });
		archive.saveHeader(file, statSync(file), { id: "keep", cwd: root });
		await archive.persist();
		assert.deepEqual(archive.listing(dir, info), { dirs: [], files: [file] });
		assert.equal(db.prepare("SELECT header_id FROM headers").get()?.["header_id"], "keep");
	} finally {
		archive.close();
	}
});

await test("archive commit explicitly rolls back a failed write batch", async (t) => {
	const { root, dir, sessions, database, journal } = fixture(t);
	const file = join(dir, "keep.jsonl");
	writeFileSync(file, journal("keep"));
	const archive = openArchive(root, sessions);
	try {
		archive.saveHeader(file, statSync(file), { id: "keep", cwd: root });
		archive.saveListing(dir, statSync(dir), { dirs: [], files: [file] });
		using db = new DatabaseSync(database);
		db.exec(
			"CREATE TRIGGER fail_listing BEFORE INSERT ON listings BEGIN SELECT RAISE(ABORT, 'test write failure'); END;",
		);
		const exec = t.mock.method(DatabaseSync.prototype, "exec");
		await archive.persist();
		assert.ok(exec.mock.calls.some(({ arguments: [sql] }) => sql === "ROLLBACK"));
		assert.equal(db.prepare("SELECT COUNT(*) AS count FROM headers").get()?.["count"], 0);
	} finally {
		archive.close();
	}
});

await test("warm directory listings use normalized paths and repopulate a recreated archive", async (t) => {
	const { root, dir, sessions, database, journal } = fixture(t);
	const file = join(dir, "keep.jsonl");
	writeFileSync(file, journal("keep"));
	const archive = openArchive(root, sessions);
	const alias = dir + sep;
	archive.saveHeader(join(dir, "orphan.jsonl"), statSync(file), { id: "orphan", cwd: root });
	archive.saveListing(alias, statSync(dir), { dirs: [], files: [file] });
	await archive.persist();
	assert.deepEqual(archive.listing(dir, statSync(dir)), { dirs: [], files: [file] });
	assert.equal(archive.header(join(dir, "orphan.jsonl"), statSync(file)), undefined);
	const readdir = t.mock.method(fs, "readdir");
	syncBuiltinESMExports();
	try {
		await sessionListing(alias, archive);
		archive.close();
		unlinkSync(database);
		const recreated = openArchive(root, sessions);
		try {
			assert.deepEqual(await sessionListing(dir, recreated), { dirs: [], files: [file] });
			assert.equal(readdir.mock.callCount(), 0);
		} finally {
			recreated.close();
		}
		using db = new DatabaseSync(database, { readOnly: true });
		assert.equal(db.prepare("SELECT path FROM listings").get()?.["path"], dir);
	} finally {
		archive.close();
		readdir.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("a persisted listing is visible on the same cache and later pruning removes orphan headers", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-persisted-listing-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "sessions", "project");
	mkdirSync(dir, { recursive: true });
	const journalPath = join(dir, "a.jsonl");
	writeFileSync(
		journalPath,
		`${JSON.stringify({ type: "session", version: 3, id: "a", cwd: root })}\n${JSON.stringify({ type: "message", id: "m", parentId: null, message: { role: "user", content: "hello" } })}\n`,
	);
	const archive = openArchive(root, root);
	const fileInfo = statSync(journalPath);
	assert.equal(archive.header(journalPath, fileInfo), undefined);
	const scan = sessionScan(undefined, archive);
	// A direct header lookup can precede the first directory listing.
	const orphan = join(dir, "orphan.jsonl");
	writeFileSync(orphan, JSON.stringify({ type: "session", version: 3, id: "orphan", cwd: root }));
	const orphanInfo = statSync(orphan);
	assert.equal((await scan.readHeader(orphan))?.id, "orphan");
	await archive.persist();
	assert.equal(archive.header(orphan, orphanInfo)?.value?.id, "orphan");
	unlinkSync(orphan);
	assert.deepEqual(await scan.readHeader(journalPath), {
		id: "a",
		cwd: root,
		parentSession: undefined,
	});
	await sessionListing(dir, archive);
	await archive.persist();
	assert.equal(archive.header(orphan, orphanInfo), undefined);
	const listedInfo = statSync(dir);
	assert.deepEqual(archive.listing(dir, listedInfo), {
		dirs: [],
		files: [journalPath],
	});
	assert.deepEqual(archive.header(journalPath, fileInfo), {
		value: { id: "a", cwd: root, parentSession: undefined },
	});
	unlinkSync(journalPath);
	const shifted = new Date(listedInfo.mtimeMs - 10_000);
	utimesSync(dir, shifted, shifted);
	await sessionListing(dir, archive);
	await archive.persist();
	assert.deepEqual(archive.listing(dir, statSync(dir)), { dirs: [], files: [] });
	assert.equal(archive.header(journalPath, fileInfo), undefined);
	archive.close();
	const db = new DatabaseSync(join(root, "cache", "posthorse", `${hash("sha256", root)}.sqlite`));
	t.after(() => db.close());
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 0);
	assert.equal(db.prepare("SELECT count(*) AS n FROM listings").get()?.["n"], 1);
});

await test("point lookups validate individual rows and saveListing prunes only its path", (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-point-archive-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fingerprint = (ino: number, mtimeMs = 1_000): FileStatFingerprint => ({
		dev: 1,
		ino,
		size: 10,
		mtimeMs,
		ctimeMs: mtimeMs,
	});
	const dir = join(root, "sessions", "project");
	const removed = join(dir, "gone");
	const removedChild = join(removed, "nested");
	const kept = join(dir, "kept");
	const removedListing = join(removed, "a.jsonl");
	const keptListing = join(kept, "c.jsonl");
	const dirListing = join(dir, "root.jsonl");
	const database = join(root, "cache", "posthorse", `${hash("sha256", root)}.sqlite`);
	const archive = openArchive(root, root);
	archive.saveHeader(removedListing, fingerprint(5), { id: "removed-a", cwd: root });
	archive.saveHeader(dirListing, fingerprint(6), { id: "root", cwd: root });
	archive.saveHeader(keptListing, fingerprint(7), { id: "kept-c" });
	archive.saveListing(removed, fingerprint(2), {
		dirs: ["nested"],
		files: [removedListing],
	});
	archive.saveListing(removedChild, fingerprint(3), {
		dirs: [],
		files: [join(removedChild, "child.jsonl")],
	});
	archive.saveListing(kept, fingerprint(4), { dirs: [], files: [keptListing] });
	archive.saveListing(dir, fingerprint(1), {
		dirs: ["gone", "kept"],
		files: [dirListing],
	});
	archive.close();

	const reopened = openArchive(root, root);
	assert.deepEqual(reopened.listing(dir, fingerprint(1)), {
		dirs: ["gone", "kept"],
		files: [dirListing],
	});
	assert.equal(reopened.listing(dir, fingerprint(1, 2_000)), undefined);
	assert.deepEqual(reopened.header(removedListing, fingerprint(5)), {
		value: { id: "removed-a", cwd: root, parentSession: undefined },
	});
	assert.equal(reopened.header(removedListing, fingerprint(5, 2_000)), undefined);
	assert.equal(reopened.header(join(dir, "missing.jsonl"), fingerprint(9)), undefined);
	assert.deepEqual(reopened.header(keptListing, fingerprint(7)), {
		value: { id: "kept-c", cwd: undefined, parentSession: undefined },
	});
	reopened.close();

	// A fresh cache instance has no in-memory listing yet; saving the changed directory
	// must still fetch its previous row and prune vanished files and subtrees.
	const writer = openArchive(root, root);
	writer.saveListing(dir, fingerprint(1, 3_000), {
		dirs: ["kept"],
		files: [join(dir, "new.jsonl")],
	});
	writer.close();

	const db = new DatabaseSync(database);
	t.after(() => db.close());
	const headers = db
		.prepare("SELECT dir, name FROM headers")
		.all()
		.map((row) => join(String(row["dir"]), String(row["name"])))
		.sort();
	const listings = db
		.prepare("SELECT path FROM listings")
		.all()
		.map((row) => String(row["path"]))
		.sort();
	assert.deepEqual(headers, [keptListing]);
	assert.deepEqual(listings, [dir, kept].sort());
	const updated = db.prepare("SELECT dirs, files FROM listings WHERE path=?").get(dir);
	assert.ok(updated);
	assert.equal(updated["dirs"], JSON.stringify(["kept"]));
	assert.equal(updated["files"], JSON.stringify(["new.jsonl"]));
});

await test("concurrent ArchiveCache writers prune newly committed subtrees under BEGIN IMMEDIATE", (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-concurrent-prune-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fp = (ino: number, mtimeMs: number): FileStatFingerprint => ({
		dev: 1,
		ino,
		size: 16,
		mtimeMs,
		ctimeMs: mtimeMs,
	});
	const dir = join(root, "sessions", "project");
	const addedSubdir = join(dir, "ephemeral-run");
	const addedFile = join(addedSubdir, "child.jsonl");

	// Seed initial empty listing.
	const seed = openArchive(root, root);
	seed.saveListing(dir, fp(1, 1_000), { dirs: [], files: [] });
	seed.close();

	// Handle A caches the old pre-lock listing row in memory.
	const handleA = openArchive(root, root);
	assert.deepEqual(handleA.listing(dir, fp(1, 1_000)), { dirs: [], files: [] });

	// Handle B commits a new subdir and header inside it.
	const handleB = openArchive(root, root);
	handleB.saveHeader(addedFile, fp(2, 2_000), { id: "child", cwd: root });
	handleB.saveListing(addedSubdir, fp(3, 2_000), { dirs: [], files: [addedFile] });
	handleB.saveListing(dir, fp(1, 2_000), { dirs: ["ephemeral-run"], files: [] });
	handleB.close();

	// Handle A now commits a listing where ephemeral-run is gone; it must read live DB state under lock.
	handleA.saveListing(dir, fp(1, 3_000), { dirs: [], files: [] });
	handleA.close();

	const db = new DatabaseSync(archiveDatabasePath(root, root));
	t.after(() => db.close());
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 0);
	assert.deepEqual(
		db
			.prepare("SELECT path FROM listings")
			.all()
			.map((row) => String(row["path"])),
		[dir],
	);
});

await test("archiveDatabasePath normalizes Windows root casing and ArchiveCache.header rejects empty ids", (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-win-key-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	assert.equal(
		archiveDatabasePath(root, "C:\\Users\\Dev\\Sessions", "win32"),
		archiveDatabasePath(root, "c:\\users\\dev\\sessions", "win32"),
	);
	assert.notEqual(
		archiveDatabasePath(root, "/Users/Dev/Sessions", "linux"),
		archiveDatabasePath(root, "/users/dev/sessions", "linux"),
	);

	const fp: FileStatFingerprint = { dev: 1, ino: 42, size: 10, mtimeMs: 1_000, ctimeMs: 1_000 };
	const file = join(root, "sessions", "project", "empty-id.jsonl");
	const archive = openArchive(root, root);
	archive.saveHeader(file, fp, { id: "", cwd: root });
	archive.close();

	const reopened = openArchive(root, root);
	try {
		assert.deepEqual(reopened.header(file, fp), { value: undefined });
	} finally {
		reopened.close();
	}
});

await test("warm SQLite archivedRun hit for a sibling worktree fork skips agent-runs traversal", async (t) => {
	const { root, dir, sessions, journal, cold } = fixture(t);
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
