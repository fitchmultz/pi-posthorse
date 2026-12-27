import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { FileStatFingerprint } from "../../src/bounded-cache.ts";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { sessionListing } from "../../src/session-project-scope.ts";
import { sessionScan } from "../../src/session-files.ts";
import { openArchive } from "../../src/sqlite-archive.ts";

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
	const cold = (query: string) => {
		const probe = fileURLToPath(new URL("../archive-probe.ts", import.meta.url));
		const text = execFileSync(process.execPath, [probe, dir, root, query], {
			encoding: "utf8",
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
	assert.ok(archive);
	const fileInfo = statSync(journalPath);
	assert.equal(archive.header(journalPath, fileInfo), undefined);
	const scan = sessionScan(undefined, archive);
	assert.deepEqual(await scan.readHeader(journalPath), {
		id: "a",
		cwd: root,
		parentSession: undefined,
	});
	await sessionListing(dir, archive);
	await archive.persist();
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
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.n, 0);
	assert.equal(db.prepare("SELECT count(*) AS n FROM listings").get()?.n, 1);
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
	assert.ok(archive);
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
	assert.ok(reopened);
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
	assert.ok(writer);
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
		.map((row) => join(String(row.dir), String(row.name)))
		.sort();
	const listings = db
		.prepare("SELECT path FROM listings")
		.all()
		.map((row) => String(row.path))
		.sort();
	assert.deepEqual(headers, [keptListing]);
	assert.deepEqual(listings, [dir, kept].sort());
	const updated = db.prepare("SELECT dirs, files FROM listings WHERE path=?").get(dir);
	assert.ok(updated);
	assert.equal(updated.dirs, JSON.stringify(["kept"]));
	assert.equal(updated.files, JSON.stringify(["new.jsonl"]));
});
