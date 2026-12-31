import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import {
	mkdirSync,
	mkdtempDisposableSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { FileStatFingerprint } from "../../src/bounded-cache.ts";
import { sessionListing } from "../../src/session-project-scope.ts";
import { sessionScan } from "../../src/session-files.ts";
import { archiveDatabasePath, openArchive } from "../../src/sqlite-archive.ts";
import { sqliteArchiveFixture } from "./sqlite-archive-fixture.ts";

await test("removing a run tree prunes all descendants without deleting a similarly named neighbor", async (t) => {
	const { dir, search, database, journal } = sqliteArchiveFixture(t);
	const removed = join(dir, "run");
	const kept = join(dir, "run-next");
	for (const path of [removed, kept]) {
		mkdirSync(join(path, "nested"), { recursive: true });
		writeFileSync(join(path, "root.jsonl"), journal("parent"));
		writeFileSync(join(path, "nested", "child.jsonl"), journal("child"));
	}
	assert.equal((await search("shared-marker")).hits.length, 4);
	using db = new DatabaseSync(database);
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

await test("a persisted listing is visible on the same cache and later pruning removes orphan headers", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-persisted-listing-"));
	const root = temp.path;
	const dir = join(root, "sessions", "project");
	mkdirSync(dir, { recursive: true });
	const journalPath = join(dir, "a.jsonl");
	writeFileSync(
		journalPath,
		`${JSON.stringify({ type: "session", version: 3, id: "a", cwd: root })}\n${JSON.stringify({ type: "message", id: "m", parentId: null, message: { role: "user", content: "hello" } })}\n`,
	);
	using caches = new DisposableStack();
	const archive = caches.adopt(openArchive(root, root), (item) => item.close());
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
	using db = new DatabaseSync(archiveDatabasePath(root, root));
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 0);
	assert.equal(db.prepare("SELECT count(*) AS n FROM listings").get()?.["n"], 1);
});

await test("point lookups validate individual rows and saveListing prunes only its path", () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-point-archive-"));
	const root = temp.path;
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
	const database = archiveDatabasePath(root, root);
	using caches = new DisposableStack();
	const archive = caches.adopt(openArchive(root, root), (item) => item.close());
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

	const reopened = caches.adopt(openArchive(root, root), (item) => item.close());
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
	const writer = caches.adopt(openArchive(root, root), (item) => item.close());
	writer.saveListing(dir, fingerprint(1, 3_000), {
		dirs: ["kept"],
		files: [join(dir, "new.jsonl")],
	});
	writer.close();

	using db = new DatabaseSync(database);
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

await test("concurrent ArchiveCache writers prune newly committed subtrees under BEGIN IMMEDIATE", () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-concurrent-prune-"));
	const root = temp.path;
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

	using caches = new DisposableStack();
	const seed = caches.adopt(openArchive(root, root), (item) => item.close());
	seed.saveListing(dir, fp(1, 1_000), { dirs: [], files: [] });
	seed.close();

	// Handle A caches the old pre-lock listing row in memory.
	const handleA = caches.adopt(openArchive(root, root), (item) => item.close());
	assert.deepEqual(handleA.listing(dir, fp(1, 1_000)), { dirs: [], files: [] });

	// Handle B commits a new subdir and header inside it.
	const handleB = caches.adopt(openArchive(root, root), (item) => item.close());
	handleB.saveHeader(addedFile, fp(2, 2_000), { id: "child", cwd: root });
	handleB.saveListing(addedSubdir, fp(3, 2_000), { dirs: [], files: [addedFile] });
	handleB.saveListing(dir, fp(1, 2_000), { dirs: ["ephemeral-run"], files: [] });
	handleB.close();

	// Handle A now commits a listing where ephemeral-run is gone; it must read live DB state under lock.
	handleA.saveListing(dir, fp(1, 3_000), { dirs: [], files: [] });
	handleA.close();

	using db = new DatabaseSync(archiveDatabasePath(root, root));
	assert.equal(db.prepare("SELECT count(*) AS n FROM headers").get()?.["n"], 0);
	assert.deepEqual(
		db
			.prepare("SELECT path FROM listings")
			.all()
			.map((row) => String(row["path"])),
		[dir],
	);
});

await test("shared headers retain only the 16 most recently used archive identities", async (t) => {
	const { root, dir, journal } = sqliteArchiveFixture(t);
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
	}
	await read(0);
	const close = t.mock.method(DatabaseSync.prototype, "close");
	await read(16);
	await read(0);
	assert.equal(close.mock.callCount(), 1);
	await read(1);
	assert.equal(close.mock.callCount(), 2);
});

await test("a recreated archive receives unchanged in-memory headers from the next search", async (t) => {
	const { root, dir, sessions, database, search, journal, cold } = sqliteArchiveFixture(t);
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

for (const timing of ["before close", "during close"] as const) {
	await test(`rebuilding the headers table ${timing} repopulates unchanged journals`, async (t) => {
		const { root, sessions, dir, database, journal, search } = sqliteArchiveFixture(t);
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
		const pending = openArchive(root, sessions);
		try {
			pending.saveHeader(file, statSync(file), { id: "unchanged", cwd: root });
			await pending.persist();
			if (timing === "during close") {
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
			pending.close();
		}
		const count = db.prepare("SELECT count(*) AS n FROM headers");
		assert.equal(count.get()?.["n"], 0);
		await search("unchanged");
		assert.equal(count.get()?.["n"], 1);
	});
}

await test("warm project searches skip SQLite and cold opens do not renegotiate WAL", async (t) => {
	const { dir, journal, search } = sqliteArchiveFixture(t);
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
	const { dir, database, journal, search } = sqliteArchiveFixture(t);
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

await test("warm directory listings use normalized paths and repopulate a recreated archive", async (t) => {
	const { root, dir, sessions, database, journal } = sqliteArchiveFixture(t);
	const file = join(dir, "keep.jsonl");
	writeFileSync(file, journal("keep"));
	using caches = new DisposableStack();
	const archive = caches.adopt(openArchive(root, sessions), (item) => item.close());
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
