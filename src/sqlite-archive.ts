import { hash } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { SessionHeaderInfo, SessionListing } from "./archive-types.ts";
import { BoundedCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { isRecord, optionalString } from "./core-contracts.ts";
import { shortKey } from "./message-text.ts";
import { pathComparisonKey } from "./paths.ts";

// Rebuild v2 rows that cached BOM-prefixed journals as having no header.
const SCHEMA_VERSION = 3;
// Absorb short startup/write races without blocking the JS thread on a long writer.
const BUSY_TIMEOUT_MS = 25;
// BINARY collation orders every string starting with the separator below its successor.
const PREFIX_END = String.fromCharCode(sep.charCodeAt(0) + 1);

function statements(db: DatabaseSync) {
	return {
		saveHeader: db.prepare(
			`INSERT OR REPLACE INTO headers (name,dev,ino,size,mtime_ms,ctime_ms,dir,header_id,header_cwd,parent_session,run_key) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		),
		saveListing: db.prepare(
			`INSERT OR REPLACE INTO listings (path,dev,ino,size,mtime_ms,ctime_ms,dirs,files) VALUES (?,?,?,?,?,?,?,?)`,
		),
		getHeader: db.prepare(
			`SELECT dir,name,dev,ino,size,mtime_ms,ctime_ms,header_id,header_cwd,parent_session FROM headers WHERE dir=? AND name=?`,
		),
		getListing: db.prepare(`SELECT * FROM listings WHERE path=?`),
		prune: db.prepare(
			`DELETE FROM headers WHERE dir=? AND name NOT IN (SELECT value FROM json_each(?))`,
		),
		pruneHeaders: db.prepare("DELETE FROM headers WHERE dir=? OR (dir>=? AND dir<?)"),
		pruneListings: db.prepare("DELETE FROM listings WHERE path=? OR (path>=? AND path<?)"),
	};
}

type Row = Record<string, SQLOutputValue>;
export type CachedHeader = {
	readonly header: SessionHeaderInfo | undefined;
};
type ArchiveIdentity = {
	readonly token: string;
	readonly headers: WeakSet<CachedHeader>;
	readonly listings: WeakSet<SessionListing>;
	stamp?: string | undefined;
};
// Invert the membership map: each of the last 16 archives remembers live cache
// entries weakly, so no shared ancestor accumulates an unbounded list of roots.
const identities = new BoundedCache<string, ArchiveIdentity>({ maxEntries: 16, touchOnGet: true });
function inodeIdentity(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
function fileIdentity(file: string): string | undefined {
	const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
	return stat === undefined ? undefined : inodeIdentity(stat);
}
function fileStamp(stat: BigIntStats): string {
	return `${inodeIdentity(stat)}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}
function archiveStamp(file: string): string | undefined {
	try {
		const main = statSync(file, { bigint: true, throwIfNoEntry: false });
		if (main === undefined || main.size === 0n) {
			return undefined;
		}
		// A TRUNCATE checkpoint leaves an empty WAL until SQLite closes its last connection.
		const wal = statSync(`${file}-wal`, { bigint: true, throwIfNoEntry: false });
		return `${fileStamp(main)}|${wal === undefined || wal.size === 0n ? "" : fileStamp(wal)}`;
	} catch {
		return;
	}
}
function warmIdentity(file: string): ArchiveIdentity | undefined {
	const known = identities.get(file);
	return known?.stamp !== undefined && known.stamp === archiveStamp(file) ? known : undefined;
}
function schemaToken(db: DatabaseSync, file: string): string {
	const info = statSync(file, { bigint: true });
	// SQLite persists and increments this cookie on every schema change, including
	// DROP/CREATE with unchanged user_version: https://sqlite.org/pragma.html#pragma_schema_version
	const version = db.prepare("PRAGMA schema_version").get()?.["schema_version"];
	if (typeof version !== "number") {
		throw new Error("Missing SQLite schema version");
	}
	return `${inodeIdentity(info)}:${version}`;
}
function schemaIdentity(db: DatabaseSync, file: string): ArchiveIdentity {
	const token = schemaToken(db, file);
	const known = identities.get(file);
	if (known?.token === token) {
		return known;
	}
	const identity = {
		token,
		headers: new WeakSet<CachedHeader>(),
		listings: new WeakSet<SessionListing>(),
	};
	identities.set(file, identity);
	return identity;
}
function valid(row: Row | undefined, info: FileStatFingerprint): row is Row {
	return (
		row !== undefined &&
		row["dev"] === info.dev &&
		row["ino"] === info.ino &&
		row["size"] === info.size &&
		row["mtime_ms"] === info.mtimeMs &&
		row["ctime_ms"] === info.ctimeMs
	);
}
function names(json: unknown): string[] | undefined {
	if (typeof json === "string") {
		try {
			const value: unknown = JSON.parse(json);
			if (Array.isArray(value) && value.every((name: unknown) => typeof name === "string")) {
				return value;
			}
		} catch {
			// A malformed row is a cache miss, not a database failure.
		}
	}
	return undefined;
}

/** Point lookups stay indexed; stat validation stays in the asynchronous discovery walk. */
export class ArchiveCache {
	private connection: ReturnType<typeof connect> | undefined;
	private identity: ArchiveIdentity | undefined;
	private readonly file: string;
	private readonly root: string;
	private readonly writes: ((sql: ReturnType<typeof statements>) => void)[] = [];
	private readonly pendingHeaders = new Set<CachedHeader>();
	private readonly pendingListings = new Set<SessionListing>();
	private headers?: Map<string, Row | undefined>;
	private listings?: Map<string, Row | undefined>;
	constructor(agentDir: string, root: string) {
		this.file = archiveDatabasePath(agentDir, root);
		this.root = root;
	}
	// Stat-cache hits never need SQLite. A failed connection stays disabled for this search.
	private database() {
		if (this.connection === undefined) {
			this.connection = connect(this.file);
			this.identity = this.connection?.identity;
		}
		return this.connection;
	}
	private headerRow(path: string): Row | undefined {
		this.headers ??= new Map();
		if (!this.headers.has(path)) {
			this.headers.set(
				path,
				this.database()?.sql.getHeader.get(dirname(path), basename(path)),
			);
		}
		return this.headers.get(path);
	}
	private listingRow(path: string): Row | undefined {
		this.listings ??= new Map();
		const key = pathComparisonKey(path);
		if (!this.listings.has(key)) {
			this.listings.set(key, this.database()?.sql.getListing.get(path));
		}
		return this.listings.get(key);
	}
	private disable(): void {
		const db = this.connection?.db;
		this.connection = null;
		this.headers?.clear();
		this.listings?.clear();
		this.writes.length = 0;
		this.pendingHeaders.clear();
		this.pendingListings.clear();
		try {
			db?.close();
		} catch {
			/* Never fail a search on cache cleanup. */
		}
	}
	private commit(): void {
		if (!this.connection || this.writes.length === 0) {
			return;
		}
		const { db, sql, identity } = this.connection;
		try {
			db.exec("BEGIN IMMEDIATE");
			for (const write of this.writes) {
				write(sql);
			}
			db.exec("COMMIT");
			for (const header of this.pendingHeaders) {
				identity.headers.add(header);
			}
			for (const listing of this.pendingListings) {
				identity.listings.add(listing);
			}
			this.pendingHeaders.clear();
			this.pendingListings.clear();
			this.writes.length = 0;
			this.headers?.clear();
			this.listings?.clear();
		} catch {
			try {
				if (db.isTransaction) {
					db.exec("ROLLBACK");
				}
			} catch {
				// Closing the failed connection also releases its transaction.
			}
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
		const connection = this.connection;
		if (!connection) {
			this.disable();
			return;
		}
		const { db, identity } = connection;
		identity.stamp = undefined;
		let verified: string | undefined;
		try {
			// Checkpoint before certifying the schema so the last close can remove
			// the empty WAL without invalidating the verified stamp.
			db.exec("PRAGMA busy_timeout=0; PRAGMA wal_checkpoint(TRUNCATE); BEGIN IMMEDIATE");
			if (schemaToken(db, this.file) === identity.token) {
				verified = archiveStamp(this.file);
			}
			db.exec("ROLLBACK");
		} catch {
			// A busy archive or a checkpoint on close just requires revalidation.
		} finally {
			this.disable();
		}
		const closed = archiveStamp(this.file);
		if (verified !== undefined && closed === verified) {
			identity.stamp = closed;
		}
	}
	header(
		path: string,
		info: FileStatFingerprint,
	): { value: SessionHeaderInfo | undefined } | undefined {
		try {
			const row = this.headerRow(path);
			if (!valid(row, info)) {
				return;
			}
			const id = optionalString(row["header_id"]);
			return {
				value:
					id === undefined || id === ""
						? undefined
						: {
								id,
								cwd: optionalString(row["header_cwd"]),
								parentSession: optionalString(row["parent_session"]),
							},
			};
		} catch {
			this.disable();
			return;
		}
	}
	/** A stat-validated header can belong to several archives. Only remember committed rows. */
	rememberHeader(path: string, info: FileStatFingerprint, entry: CachedHeader): void {
		if (this.connection === null || this.pendingHeaders.has(entry)) {
			return;
		}
		try {
			// Check once per search, not per header. A discarded cache can be recreated
			// at the same path without changing any journal's fingerprint.
			this.identity ??= warmIdentity(this.file);
			if (this.identity?.headers.has(entry) === true) {
				return;
			}
			if (valid(this.headerRow(path), info) && this.connection !== undefined) {
				this.connection.identity.headers.add(entry);
				return;
			}
			this.saveHeader(path, info, entry.header);
			this.pendingHeaders.add(entry);
		} catch {
			this.disable();
		}
	}
	saveHeader(
		path: string,
		info: FileStatFingerprint,
		header: SessionHeaderInfo | undefined,
	): void {
		if (!this.database()) {
			return;
		}
		// Keep hashing outside the writer lock.
		const source = relative(this.root, path).replaceAll(sep, "/");
		const runKey = source.startsWith("agent-runs/") ? shortKey(source) : null;
		this.writes.push((sql) => {
			sql.saveHeader.run(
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
				runKey,
			);
		});
	}
	listing(path: string, info: FileStatFingerprint): SessionListing | undefined {
		const dir = resolve(path);
		try {
			const row = this.listingRow(dir);
			if (!valid(row, info)) {
				return;
			}
			const dirs = names(row["dirs"]);
			const files = names(row["files"]);
			if (dirs === undefined || files === undefined) {
				return;
			}
			const listing = { dirs, files: files.map((name) => join(dir, name)) };
			this.identity?.listings.add(listing);
			return listing;
		} catch {
			this.disable();
			return;
		}
	}
	rememberListing(path: string, info: FileStatFingerprint, listing: SessionListing): void {
		if (this.connection === null || this.pendingListings.has(listing)) {
			return;
		}
		this.identity ??= warmIdentity(this.file);
		if (this.identity?.listings.has(listing) === true) {
			return;
		}
		if (this.listing(path, info) !== undefined && this.connection) {
			this.connection.identity.listings.add(listing);
			return;
		}
		this.saveListing(path, info, listing);
		if (this.connection) {
			this.pendingListings.add(listing);
		}
	}
	saveListing(path: string, info: FileStatFingerprint, listing: SessionListing): void {
		if (!this.database()) {
			return;
		}
		const dir = resolve(path);
		this.writes.push((sql) => {
			const files = JSON.stringify(listing.files.map((file) => basename(file)));
			const previous = names(sql.getListing.get(dir)?.["dirs"]);
			if (previous !== undefined) {
				this.prune(sql, dir, previous, listing.dirs);
			}
			sql.prune.run(dir, files);
			sql.saveListing.run(
				dir,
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
	private prune(
		sql: ReturnType<typeof statements>,
		path: string,
		previous: readonly string[],
		current: readonly string[],
	): void {
		const present = new Set(current);
		for (const name of previous) {
			if (!present.has(name)) {
				// Missing subtrees won't be visited. Keep similarly named siblings.
				const child = join(path, name);
				sql.pruneHeaders.run(child, child + sep, child + PREFIX_END);
				sql.pruneListings.run(child, child + sep, child + PREFIX_END);
			}
		}
	}
}

export function openArchive(agentDir: string, root: string): ArchiveCache {
	return new ArchiveCache(agentDir, root);
}

export function archiveDatabasePath(
	agentDir: string,
	root: string,
	platform: NodeJS.Platform = process.platform,
): string {
	return join(
		agentDir,
		"cache",
		"posthorse",
		`${hash("sha256", pathComparisonKey(root, platform))}.sqlite`,
	);
}

/** A locator is a hint, never evidence of current project membership. */
export function archivedRun(agentDir: string, root: string, key: string): string | undefined {
	try {
		const sqlite = process.getBuiltinModule("node:sqlite");
		using db = new sqlite.DatabaseSync(archiveDatabasePath(agentDir, root), {
			readOnly: true,
			timeout: BUSY_TIMEOUT_MS,
		});
		const row = db.prepare("SELECT dir,name FROM headers WHERE run_key=?").get(key);
		if (typeof row?.["dir"] === "string" && typeof row["name"] === "string") {
			return join(row["dir"], row["name"]);
		}
	} catch {
		// Missing, old or busy cache: use ordinary filesystem discovery.
	}
	return undefined;
}

function sqlitePrimaryCode(error: unknown): number | undefined {
	// SQLite stores the primary code in the low byte of an extended result code.
	return isRecord(error) &&
		error["code"] === "ERR_SQLITE_ERROR" &&
		typeof error["errcode"] === "number"
		? error["errcode"] % 256
		: undefined;
}

function existingStatements(db: DatabaseSync): ReturnType<typeof statements> | undefined {
	try {
		return statements(db);
	} catch (error) {
		if (sqlitePrimaryCode(error) !== 1) {
			throw error;
		}
		// SQLITE_ERROR from preparing fixed SQL means required schema is missing.
		return undefined;
	}
}

function connectDatabase(file: string) {
	const sqlite = process.getBuiltinModule("node:sqlite");
	const db = new sqlite.DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
	try {
		const version = db.prepare("PRAGMA user_version");
		const current = version.get()?.["user_version"];
		if (typeof current === "number" && current > SCHEMA_VERSION) {
			db.close();
			return null;
		}
		db.exec("PRAGMA synchronous=NORMAL;");
		let sql = current === SCHEMA_VERSION ? existingStatements(db) : undefined;
		if (sql === undefined) {
			// WAL persists across connections. Recheck the version after winning the writer lock.
			db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;");
			const locked = version.get()?.["user_version"];
			if (typeof locked === "number" && locked > SCHEMA_VERSION) {
				db.exec("ROLLBACK");
				db.close();
				return null;
			}
			sql = locked === SCHEMA_VERSION ? existingStatements(db) : undefined;
			if (sql === undefined) {
				db.exec(`
				DROP TABLE IF EXISTS headers;
				DROP TABLE IF EXISTS listings;
				CREATE TABLE headers(name TEXT,dev,ino,size,mtime_ms,ctime_ms,dir TEXT,header_id,header_cwd,parent_session,run_key TEXT,PRIMARY KEY(dir,name)) WITHOUT ROWID;
				CREATE INDEX runs ON headers(run_key) WHERE run_key IS NOT NULL;
				CREATE TABLE listings(path TEXT PRIMARY KEY,dev,ino,size,mtime_ms,ctime_ms,dirs,files) WITHOUT ROWID;
				PRAGMA user_version=${SCHEMA_VERSION};`);
				sql = statements(db);
			}
			db.exec("COMMIT");
		}
		return { db, sql, identity: schemaIdentity(db, file) };
	} catch (error) {
		try {
			db.close();
		} catch {
			/* Opening failed. */
		}
		throw error;
	}
}

function connect(file: string) {
	try {
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		closeSync(openSync(file, "a", 0o600));
		const original = fileIdentity(file);
		try {
			return connectDatabase(file);
		} catch (error) {
			const code = sqlitePrimaryCode(error);
			// SQLITE_CORRUPT/NOTADB can follow an in-place WAL header update.
			// Compare the inode so only a replacement, not that write, cancels repair.
			if (
				(code !== 11 && code !== 26) ||
				original === undefined ||
				original !== fileIdentity(file)
			) {
				return null;
			}
			rmSync(`${file}-wal`, { force: true });
			rmSync(`${file}-shm`, { force: true });
			rmSync(file, { force: true });
			closeSync(openSync(file, "a", 0o600));
			return connectDatabase(file);
		}
	} catch {
		return null;
	}
}
