import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { historyHit } from "../../src/history-entries.ts";
import { sessionWindowEntries } from "../../src/session-files.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "posthorse-cache-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessions = join(root, "sessions");
	const dir = join(sessions, "project");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "archive.jsonl");
	const scope = { dir, cwd: root };
	const source: HistorySource = {
		launchScope: scope,
		agentDir: () => root,
		projectScope: () => scope,
		projection: () => [],
		branch: () => [],
		entry: () => undefined,
	};
	const search = (query: string) =>
		historyMatches(source, { op: "search", all: true, query }, undefined, (message) => {
			throw new Error(message);
		});
	const database = join(root, "cache", "posthorse", `${hash("sha256", sessions)}.sqlite`);
	const journal = (window: string, content: unknown) =>
		[
			{ type: "session", version: 3, id: "archive", cwd: root },
			{
				type: "compaction",
				id: window,
				parentId: null,
				details: { posthorse: 1, reason: "explicit" },
				summary: "checkpoint",
			},
			user("message", window, content),
		]
			.map((line) => JSON.stringify(line) + "\n")
			.join("");
	return { scope, root, path, database, search, journal };
}
function user(id: string, parentId: string, content: unknown) {
	return { type: "message", id, parentId, message: { role: "user", content } };
}
function inspect(file: string) {
	const db = new DatabaseSync(file);
	db.exec("PRAGMA foreign_keys=ON");
	return db;
}
function checkRows(db: DatabaseSync, expected: number) {
	const count = (table: string) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
	assert.equal(count("lines"), expected);
	assert.equal(count("trigrams"), expected);
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
	assert.deepEqual(
		db.prepare("SELECT rowid FROM trigrams EXCEPT SELECT line_id FROM lines").all(),
		[],
	);
	assert.deepEqual(
		db.prepare("SELECT line_id FROM lines EXCEPT SELECT rowid FROM trigrams").all(),
		[],
	);
}
async function oracle(path: string, query: string) {
	const hits = [];
	for await (const entry of sessionWindowEntries(path)) {
		const hit = historyHit(entry, query.toLowerCase(), { source: "archive.jsonl" });
		if (hit !== undefined) {
			hits.push(hit);
		}
	}
	return hits.reverse();
}

await test("truncation, replaced heads and pruning remove both line and trigram rows without recycling journal ids", async (t) => {
	const { path, scope, database, search, journal } = fixture(t);
	writeFileSync(path, journal("old-window", "qzx-marker".repeat(512)));
	assert.deepEqual((await search("qzx-marker")).hits, await oracle(path, "qzx-marker"));
	const db = inspect(database);
	t.after(() => db.close());
	const id = () => db.prepare("SELECT file_id FROM journals").get()?.file_id;
	const original = id();
	assert.equal(typeof original, "number");
	checkRows(db, 3);
	for (const [window, marker] of [
		["short", "short-marker"],
		["grown", "grown-marker-longer"],
	] as const) {
		writeFileSync(path, journal(window, marker));
		const result = await search(marker);
		assert.deepEqual(result.hits, await oracle(path, marker));
		assert.equal(result.hits[0]?.text.includes(`[window ${window}]`), true);
		assert.equal(id(), original);
		checkRows(db, 3);
		assert.deepEqual(
			db.prepare(`SELECT rowid FROM trigrams WHERE trigrams MATCH 'qzx' AND rowid=3`).all(),
			[],
		);
	}
	rmSync(path);
	assert.deepEqual((await search("grown-marker")).hits, []);
	assert.equal(id(), undefined);
	checkRows(db, 0);
	const next = join(scope.dir, "another.jsonl");
	writeFileSync(next, journal("fresh", "new-marker"));
	const result = await search("new-marker");
	assert.equal(result.hits[0]?.text.includes("[window fresh]"), true);
	assert.ok(Number(id()) > Number(original));
	checkRows(db, 3);
	db.exec("DELETE FROM journals");
	checkRows(db, 0);
});

await test("removing a run tree prunes all descendants without deleting a similarly named neighbor", async (t) => {
	const { scope, search, database, journal } = fixture(t);
	const removed = join(scope.dir, "run");
	const kept = join(scope.dir, "run-next");
	for (const dir of [removed, kept]) {
		mkdirSync(join(dir, "nested"), { recursive: true });
		writeFileSync(join(dir, "root.jsonl"), journal("parent", "shared-marker"));
		writeFileSync(join(dir, "nested", "child.jsonl"), journal("child", "shared-marker"));
	}
	assert.equal((await search("shared-marker")).hits.length, 4);
	const db = inspect(database);
	t.after(() => db.close());
	checkRows(db, 12);
	rmSync(removed, { recursive: true });
	assert.equal((await search("shared-marker")).hits.length, 2);
	checkRows(db, 6);
	for (const table of ["listings", "headers", "journals"]) {
		const paths = db
			.prepare(`SELECT path FROM ${table}`)
			.all()
			.map((row) => String(row.path));
		assert.equal(
			paths.some((path) => path === removed || path.startsWith(removed + sep)),
			false,
		);
		assert.ok(paths.some((path) => path.startsWith(kept)));
	}
});

// Count real child-process and journal I/O in a fresh module graph. Never inherit the user's agent directory.
function cold(scope: { dir: string; cwd: string }, query: string) {
	const probe = fileURLToPath(new URL("../archive-probe.ts", import.meta.url));
	const text = execFileSync(process.execPath, [probe, scope.dir, scope.cwd, query], {
		encoding: "utf8",
		env: { ...process.env, PI_CODING_AGENT_DIR: scope.cwd },
	});
	const output: unknown = JSON.parse(text);
	assert.ok(
		typeof output === "object" &&
			output !== null &&
			"spawns" in output &&
			"result" in output &&
			"starts" in output,
	);
	return output;
}

await test("new processes reuse listings and offsets, then index only appended lines and preserve the previous window", async (t) => {
	const { path, root, database, search, journal, scope } = fixture(t);
	const other = join(root, "sessions", "other");
	mkdirSync(other);
	writeFileSync(join(other, "unrelated.jsonl"), journal("foreign", "unrelated"));
	writeFileSync(path, journal("window", "before".repeat(2000)));
	const miss = await search("unrelated");
	assert.deepEqual(miss.hits, []);
	assert.deepEqual(cold(scope, "unrelated"), {
		spawns: 0,
		opens: 0,
		listings: 0,
		starts: [],
		result: JSON.parse(JSON.stringify(miss)) as unknown,
	});
	const db = inspect(database);
	t.after(() => db.close());
	const bytes = () => db.prepare("SELECT indexed_bytes FROM journals").get()?.indexed_bytes;
	const initial = statSync(path).size;
	assert.equal(bytes(), initial);
	assert.equal(db.prepare("SELECT count(*) AS n FROM journals").get()?.n, 1);
	assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
	if (process.platform !== "win32") {
		assert.equal(statSync(database).mode & 0o777, 0o600);
		assert.equal(statSync(join(root, "cache", "posthorse")).mode & 0o777, 0o700);
	}
	appendFileSync(path, JSON.stringify(user("second", "message", "😀 pi-package-rollout")) + "\n");
	const appended = cold(scope, "pi-package-rollout");
	assert.deepEqual(appended.starts, [initial]);
	assert.equal(appended.spawns, 0);
	assert.equal(bytes(), statSync(path).size);
	const result = await search("pi-package-rollout");
	assert.deepEqual(result.hits, await oracle(path, "pi-package-rollout"));
	assert.deepEqual(appended.result, JSON.parse(JSON.stringify(result)));
	assert.equal(result.hits[0]?.text.includes("[window window]"), true);
});

await test("trigrams preserve rendered image labels, tool arguments and Unicode without retaining large inline payloads", async (t) => {
	const { path, database, search, journal } = fixture(t);
	const image = { type: "image", mimeType: "image/png", data: "QUJD".repeat(1024 * 1024) };
	writeFileSync(
		path,
		journal("unicode", [
			{ type: "text", text: 'İSTANBUL Kelvin ſail ΟΣΑ "type":"image"' },
			image,
			image,
			{
				type: "toolCall",
				id: "id",
				name: "demo",
				arguments: { data: "searchable".repeat(50) },
			},
		]),
	);
	for (const query of [
		"images",
		"2 images",
		"image/png",
		'"type":"image"',
		"İstanbul",
		"ſail",
		"kelvin",
		"οσα",
		"call id",
		"searchable",
	]) {
		const expected = await oracle(path, query);
		assert.ok(expected.length > 0, query);
		assert.deepEqual((await search(query)).hits, expected, query);
	}
	const db = inspect(database);
	t.after(() => db.close());
	checkRows(db, 3);
	assert.deepEqual(db.prepare(`SELECT rowid FROM trigrams WHERE trigrams MATCH 'quj'`).all(), []);
	assert.ok(statSync(database).size < statSync(path).size / 10);
});

await test("an unterminated last record stays searchable and is replaced rather than duplicated on append", async (t) => {
	const { path, database, search, journal } = fixture(t);
	const original = journal("window", "α first").trimEnd();
	writeFileSync(path, original);
	assert.deepEqual((await search("first")).hits, await oracle(path, "first"));
	const db = inspect(database);
	t.after(() => db.close());
	const offset = () => db.prepare("SELECT indexed_bytes FROM journals").get()?.indexed_bytes;
	assert.equal(offset(), Buffer.byteLength(original.slice(0, original.lastIndexOf("\n") + 1)));
	appendFileSync(path, `\r\n${JSON.stringify(user("next", "message", "α second"))}\r\n`);
	assert.deepEqual((await search("second")).hits, await oracle(path, "second"));
	assert.deepEqual((await search("first")).hits, await oracle(path, "first"));
	assert.equal(offset(), statSync(path).size);
	checkRows(db, 4);
});

await test("short needles, a locked writer and a corrupt sidecar fall back to ripgrep", async (t) => {
	const { path, database, search, journal, scope } = fixture(t);
	writeFileSync(path, journal("test", "pi needle"));
	const first = await search("needle");
	const fallback = (query: string) => {
		const result = cold(scope, query);
		assert.ok(Number(result.spawns) > 0);
		return result.result;
	};
	assert.deepEqual(fallback("pi"), JSON.parse(JSON.stringify(await search("pi"))));
	const db = inspect(database);
	try {
		db.exec("BEGIN IMMEDIATE");
		appendFileSync(path, "\n");
		assert.deepEqual(fallback("needle"), JSON.parse(JSON.stringify(first)));
	} finally {
		db.close();
	}
	writeFileSync(database, "corrupt");
	assert.deepEqual(fallback("needle"), JSON.parse(JSON.stringify(first)));
});
