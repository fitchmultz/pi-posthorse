import { hash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { SessionHeaderInfo, SessionListing } from "./archive-types.ts";
import type { FileStatFingerprint } from "./bounded-cache.ts";
import { optionalString } from "./contracts.ts";
import { canonicalPath, inside } from "./paths.ts";

const SCHEMA_VERSION = 1;

function statements(db: DatabaseSync) {
	return {
		saveHeader: db.prepare(`INSERT OR REPLACE INTO headers VALUES (?,?,?,?,?,?,?,?,?,?)`),
		saveListing: db.prepare(`INSERT OR REPLACE INTO listings VALUES (?,?,?,?,?,?,?,?)`),
		prune: db.prepare(
			`DELETE FROM headers WHERE dir=? AND name NOT IN (SELECT value FROM json_each(?))`,
		),
		pruneHeaders: db.prepare("DELETE FROM headers WHERE dir=? OR instr(dir,?)=1"),
		pruneListings: db.prepare("DELETE FROM listings WHERE path=? OR instr(path,?)=1"),
	};
}

type Row = Record<string, SQLOutputValue>;
function snapshot(db: DatabaseSync, table: "headers" | "listings"): Map<string, Row> {
	const rows = new Map<string, Row>();
	const query =
		table === "headers"
			? "SELECT dir,name,dev,ino,size,mtime_ms,ctime_ms,header_id,header_cwd,parent_session FROM headers"
			: "SELECT * FROM listings";
	for (const row of db.prepare(query).iterate()) {
		if (typeof row.dir === "string" && typeof row.name === "string") {
			rows.set(join(row.dir, row.name), row);
		} else if (typeof row.path === "string") {
			rows.set(row.path, row);
		} else {
			throw new Error("Invalid archive path");
		}
	}
	return rows;
}
function valid(row: Row | undefined, info: FileStatFingerprint): row is Row {
	return (
		row !== undefined &&
		row.dev === info.dev &&
		row.ino === info.ino &&
		row.size === info.size &&
		row.mtime_ms === info.mtimeMs &&
		row.ctime_ms === info.ctimeMs
	);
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

/** One bulk read per inventory. Stat validation stays in the asynchronous discovery walk. */
export class ArchiveCache {
	private db: DatabaseSync | undefined;
	private readonly sql: ReturnType<typeof statements>;
	private readonly writes: (() => void)[] = [];
	private headers?: Map<string, Row>;
	private listings?: Map<string, Row>;
	constructor(db: DatabaseSync) {
		this.db = db;
		this.sql = statements(db);
	}
	private disable(): void {
		const db = this.db;
		this.db = undefined;
		try {
			db?.close();
		} catch {
			/* Never fail a search on cache cleanup. */
		}
	}
	private commit(): void {
		if (this.db === undefined || this.writes.length === 0) {
			return;
		}
		try {
			this.db.exec("BEGIN IMMEDIATE");
			for (const write of this.writes) {
				write();
			}
			this.db.exec("COMMIT");
			this.writes.length = 0;
		} catch {
			this.disable();
		}
	}
	/** Let the ripgrep child start before persisting discovery; never hold the writer lock over I/O. */
	async persist(): Promise<void> {
		if (this.writes.length > 0) {
			await setImmediate();
			this.commit();
		}
	}
	close(): void {
		this.commit();
		this.disable();
	}
	header(
		path: string,
		info: FileStatFingerprint,
	): { value: SessionHeaderInfo | undefined } | undefined {
		if (this.db === undefined) {
			return;
		}
		try {
			this.headers ??= snapshot(this.db, "headers");
			const row = this.headers.get(path);
			if (!valid(row, info)) {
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
			this.disable();
			return;
		}
	}
	saveHeader(
		path: string,
		info: FileStatFingerprint,
		header: SessionHeaderInfo | undefined,
	): void {
		if (this.db === undefined) {
			return;
		}
		this.writes.push(() => {
			this.sql.saveHeader.run(
				basename(path),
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
		});
	}
	listing(path: string, info: FileStatFingerprint): SessionListing | undefined {
		if (this.db === undefined) {
			return;
		}
		try {
			this.listings ??= snapshot(this.db, "listings");
			const row = this.listings.get(path);
			if (!valid(row, info)) {
				return;
			}
			return {
				dirs: names(row.dirs),
				files: names(row.files).map((name) => join(path, name)),
			};
		} catch {
			this.disable();
			return;
		}
	}
	saveListing(path: string, info: FileStatFingerprint, listing: SessionListing): void {
		if (this.db === undefined) {
			return;
		}
		this.writes.push(() => {
			const files = JSON.stringify(listing.files.map((file) => basename(file)));
			const previous = this.listings?.get(path);
			if (previous !== undefined) {
				this.prune(path, names(previous.dirs), listing.dirs);
				this.sql.prune.run(path, files);
			}
			this.sql.saveListing.run(
				path,
				info.dev,
				info.ino,
				info.size,
				info.mtimeMs,
				info.ctimeMs,
				JSON.stringify(listing.dirs),
				files,
			);
		});
	}
	private prune(path: string, previous: readonly string[], current: readonly string[]): void {
		const present = new Set(current);
		for (const name of previous) {
			if (!present.has(name)) {
				// Missing subtrees won't be visited. Keep similarly named siblings.
				const child = join(path, name);
				this.sql.pruneHeaders.run(child, child + sep);
				this.sql.pruneListings.run(child, child + sep);
			}
		}
	}
}

export function openArchive(agentDir: string, root: string): ArchiveCache | undefined {
	let db: DatabaseSync | undefined;
	try {
		const temp = canonicalPath(tmpdir());
		if (inside(temp, canonicalPath(root)) && !inside(temp, canonicalPath(agentDir))) {
			return;
		}
		const sqlite = process.getBuiltinModule("node:sqlite");
		const dir = join(agentDir, "cache", "posthorse");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = join(dir, `${hash("sha256", root)}.sqlite`);
		closeSync(openSync(file, "a", 0o600));
		db = new sqlite.DatabaseSync(file);
		db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
		if (db.prepare("PRAGMA user_version").get()?.user_version !== SCHEMA_VERSION) {
			db.exec(`BEGIN IMMEDIATE;
				DROP TABLE IF EXISTS headers;
				DROP TABLE IF EXISTS listings;
				CREATE TABLE headers(name TEXT,dev,ino,size,mtime_ms,ctime_ms,dir TEXT,header_id,header_cwd,parent_session,PRIMARY KEY(dir,name)) WITHOUT ROWID;
				CREATE TABLE listings(path TEXT PRIMARY KEY,dev,ino,size,mtime_ms,ctime_ms,dirs,files) WITHOUT ROWID;
				PRAGMA user_version=${SCHEMA_VERSION};
				COMMIT;`);
		}
		return new ArchiveCache(db);
	} catch {
		try {
			db?.close();
		} catch {
			/* Opening failed. */
		}
		return;
	}
}
