import { hash } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { FileStatFingerprint } from "./bounded-cache.ts";
import { optionalString } from "./contracts.ts";
import type {
	ArchiveCache,
	SessionHeaderInfo,
	SessionListing,
	Candidates,
} from "./archive-types.ts";
import { createIndex, filterIndex } from "./sqlite-archive-index.ts";

function statements(db: DatabaseSync) {
	return {
		root: db.prepare(
			`SELECT 1 FROM headers WHERE path=? AND dev=? AND ino=? AND size=? AND mtime_ms=? AND ctime_ms=? AND parent_session IS NULL`,
		),
		header: db.prepare(`SELECT header_id, header_cwd, parent_session FROM headers
			WHERE path=? AND dev=? AND ino=? AND size=? AND mtime_ms=? AND ctime_ms=?`),
		saveHeader: db.prepare(`INSERT INTO headers VALUES (?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(path) DO UPDATE SET dev=excluded.dev,ino=excluded.ino,size=excluded.size,
			mtime_ms=excluded.mtime_ms,ctime_ms=excluded.ctime_ms,header_id=excluded.header_id,
			header_cwd=excluded.header_cwd,parent_session=excluded.parent_session`),
		listing: db.prepare(`SELECT dirs, files FROM listings
			WHERE path=? AND dev=? AND ino=? AND size=? AND mtime_ms=? AND ctime_ms=?`),
		saveListing: db.prepare(`INSERT OR REPLACE INTO listings VALUES (?,?,?,?,?,?,?,?)`),
		prune: db.prepare(
			`DELETE FROM headers WHERE dir=? AND path NOT IN (SELECT value FROM json_each(?))`,
		),
		removedDirs:
			db.prepare(`SELECT value FROM json_each((SELECT dirs FROM listings WHERE path=?))
			EXCEPT SELECT value FROM json_each(?)`),
		pruneHeaders: db.prepare("DELETE FROM headers WHERE dir=? OR instr(dir,?)=1"),
		pruneListings: db.prepare("DELETE FROM listings WHERE path=? OR instr(path,?)=1"),
	};
}

function names(json: unknown): string[] {
	if (typeof json === "string") {
		const value: unknown = JSON.parse(json);
		if (Array.isArray(value) && value.every((name: unknown) => typeof name === "string")) {
			return value;
		}
	}
	throw new Error("Invalid archive listing");
}

/** One search owns the connection. A failed cache operation disables it for the rest of that search. */
class SqliteArchive implements ArchiveCache {
	private db: DatabaseSync | undefined;
	private readonly sql: ReturnType<typeof statements>;
	constructor(db: DatabaseSync) {
		this.db = db;
		this.sql = statements(db);
		db.exec("BEGIN");
	}
	close(): void {
		const db = this.db;
		this.db = undefined;
		try {
			db?.close();
		} catch {
			/* The cache is disposable. */
		}
	}
	/** The directory timestamp cannot certify that a journal is still unforked. */
	unchangedRoot(file: string): boolean {
		if (this.db === undefined) {
			return false;
		}
		let info;
		try {
			info = statSync(file, { throwIfNoEntry: false });
		} catch {
			return false;
		}
		if (info === undefined) {
			return false;
		}
		try {
			return (
				this.sql.root.get(
					file,
					info.dev,
					info.ino,
					info.size,
					info.mtimeMs,
					info.ctimeMs,
				) !== undefined
			);
		} catch {
			this.close();
			return false;
		}
	}
	header(
		path: string,
		info: FileStatFingerprint,
	): { value: SessionHeaderInfo | undefined } | undefined {
		if (!this.db) {
			return;
		}
		try {
			const row = this.sql.header.get(
				path,
				info.dev,
				info.ino,
				info.size,
				info.mtimeMs,
				info.ctimeMs,
			);
			if (!row) {
				return;
			}
			const id = optionalString(row.header_id);
			return {
				value:
					id === undefined
						? undefined
						: {
								id,
								cwd: optionalString(row.header_cwd),
								parentSession: optionalString(row.parent_session),
							},
			};
		} catch {
			this.close();
			return;
		}
	}
	saveHeader(
		path: string,
		info: FileStatFingerprint,
		header: SessionHeaderInfo | undefined,
	): void {
		if (!this.db) {
			return;
		}
		try {
			this.sql.saveHeader.run(
				path,
				info.dev,
				info.ino,
				info.size,
				info.mtimeMs,
				info.ctimeMs,
				dirname(path),
				header?.id ?? null,
				header?.cwd ?? null,
				header?.parentSession ?? null,
			);
		} catch {
			this.close();
		}
	}
	listing(path: string, info: FileStatFingerprint): SessionListing | undefined {
		if (!this.db) {
			return;
		}
		try {
			const row = this.sql.listing.get(
				path,
				info.dev,
				info.ino,
				info.size,
				info.mtimeMs,
				info.ctimeMs,
			);
			return row === undefined
				? undefined
				: { dirs: names(row.dirs), files: names(row.files) };
		} catch {
			this.close();
			return;
		}
	}
	saveListing(path: string, info: FileStatFingerprint, listing: SessionListing): void {
		if (!this.db) {
			return;
		}
		try {
			const files = JSON.stringify(listing.files);
			const dirs = JSON.stringify(listing.dirs);
			// Missing subtrees won't be visited. Include the separator to keep prefix neighbors.
			for (const row of this.sql.removedDirs.all(path, dirs)) {
				const child = join(path, String(row.value));
				this.sql.pruneHeaders.run(child, child + sep);
				this.sql.pruneListings.run(child, child + sep);
			}
			this.sql.saveListing.run(
				path,
				info.dev,
				info.ino,
				info.size,
				info.mtimeMs,
				info.ctimeMs,
				dirs,
				files,
			);
			this.sql.prune.run(path, files);
		} catch {
			this.close();
		}
	}
	finishDiscovery(): void {
		try {
			this.db?.exec("COMMIT");
		} catch {
			this.close();
		}
	}
	async filter(...args: Parameters<ArchiveCache["filter"]>): Promise<Candidates | undefined> {
		if (!this.db) {
			return;
		}
		try {
			return await filterIndex(this.db)(...args);
		} catch {
			this.close();
			return;
		}
	}
}

export function openArchive(agentDir: string, root: string): ArchiveCache | undefined {
	let db: DatabaseSync | undefined;
	try {
		const sqlite = process.getBuiltinModule("node:sqlite");

		const dir = join(agentDir, "cache", "posthorse");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = join(dir, `${hash("sha256", root)}.sqlite`);
		closeSync(openSync(file, "a", 0o600));
		db = new sqlite.DatabaseSync(file);
		db.exec(
			`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=250; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;`,
		);
		if (db.prepare("PRAGMA user_version").get()?.user_version === 0) {
			db.exec(`BEGIN IMMEDIATE;
				CREATE TABLE IF NOT EXISTS headers(path TEXT PRIMARY KEY,dev,ino,size,mtime_ms,ctime_ms,dir,header_id,header_cwd,parent_session) WITHOUT ROWID;
				CREATE INDEX IF NOT EXISTS header_dir ON headers(dir);
				CREATE TABLE IF NOT EXISTS listings(path TEXT PRIMARY KEY,dev,ino,size,mtime_ms,ctime_ms,dirs,files) WITHOUT ROWID;`);
			createIndex(db);
			db.exec("PRAGMA user_version=1; COMMIT");
		}
		return new SqliteArchive(db);
	} catch {
		try {
			db?.close();
		} catch {
			/* Opening failed. */
		}
		return;
	}
}
