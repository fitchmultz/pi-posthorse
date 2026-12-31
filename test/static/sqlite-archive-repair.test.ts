import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { FileStatFingerprint } from "../../src/bounded-cache.ts";
import { archiveDatabasePath, openArchive } from "../../src/sqlite-archive.ts";
import {
	ARCHIVE_SCHEMA_VERSION,
	FUTURE_SCHEMA_VERSION,
	sqliteArchiveFixture,
} from "./sqlite-archive-fixture.ts";

await test("a fresh process replaces an obsolete schema and repopulates headers", (t) => {
	const { dir, database, cold, journal } = sqliteArchiveFixture(t);
	writeFileSync(join(dir, "archive.jsonl"), journal("archive"));
	mkdirSync(dirname(database), { recursive: true });
	using db = new DatabaseSync(database);
	db.exec(`CREATE TABLE headers(path TEXT PRIMARY KEY);
		CREATE TABLE listings(path TEXT PRIMARY KEY);
		PRAGMA user_version=0;`);
	assert.ok(JSON.stringify(cold("shared-marker").result).includes("shared-marker archive"));
	assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], ARCHIVE_SCHEMA_VERSION);
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 1);
});

await test("upgrading a v2 archive rescans a cached null header for a BOM-prefixed journal", async (t) => {
	const { root, dir, sessions, database, search, journal } = sqliteArchiveFixture(t);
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
	const { dir, database, search, journal, cold } = sqliteArchiveFixture(t);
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
	const { root, dir, sessions, database, journal } = sqliteArchiveFixture(t);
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
	const { root, dir, sessions, database, journal } = sqliteArchiveFixture(t);
	mkdirSync(dirname(database), { recursive: true });
	let pageOffset: number;
	{
		using db = new DatabaseSync(database);
		db.exec(
			"PRAGMA journal_mode=DELETE; CREATE TABLE headers(legacy); INSERT INTO headers VALUES ('old');",
		);
		const size = db.prepare("PRAGMA page_size").get()?.["page_size"];
		const page = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='headers'").get()?.[
			"rootpage"
		];
		assert.ok(typeof size === "number" && typeof page === "number");
		pageOffset = (page - 1) * size;
	}
	const bytes = readFileSync(database);
	// Zero is not a valid b-tree page type.
	bytes[pageOffset] = 0;
	writeFileSync(database, bytes);
	{
		using corrupt = new DatabaseSync(database, { readOnly: true });
		assert.throws(() => corrupt.prepare("SELECT legacy FROM headers").get(), /malformed/iu);
	}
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
	const { root, dir, sessions, database, journal } = sqliteArchiveFixture(t);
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
		const { dir, database, search, journal } = sqliteArchiveFixture(t);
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
	const { dir, database, search, journal } = sqliteArchiveFixture(t);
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
	const { root, dir, sessions, database, journal } = sqliteArchiveFixture(t);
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

await test("archive commit leaves no partial write and allows a new writer to retry", async (t) => {
	const { root, dir, sessions, database, journal } = sqliteArchiveFixture(t);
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
		await archive.persist();
		assert.equal(db.prepare("SELECT COUNT(*) AS count FROM headers").get()?.["count"], 0);
		db.exec("DROP TRIGGER fail_listing");

		const retry = openArchive(root, sessions);
		try {
			retry.saveHeader(file, statSync(file), { id: "keep", cwd: root });
			retry.saveListing(dir, statSync(dir), { dirs: [], files: [file] });
		} finally {
			retry.close();
		}
		assert.equal(db.prepare("SELECT header_id FROM headers").get()?.["header_id"], "keep");
		assert.equal(db.prepare("SELECT count(*) AS n FROM listings").get()?.["n"], 1);
	} finally {
		archive.close();
	}
});

await test("archiveDatabasePath normalizes Windows root casing and ArchiveCache.header rejects empty ids", () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-win-key-"));
	const root = temp.path;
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
