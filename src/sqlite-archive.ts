import { hash } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { SessionHeaderInfo, SessionListing } from "./archive-types.ts";
import { BoundedCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { optionalString } from "./contracts.ts";
import { shortKey } from "./message-text.ts";
import { pathComparisonKey } from "./paths.ts";

const SCHEMA_VERSION = 2;
// Absorb short startup/write races without blocking the JS thread on a long writer.
const BUSY_TIMEOUT_MS = 25;

function statements(db: DatabaseSync) {
	return {
		saveHeader: db.prepare(`INSERT OR REPLACE INTO headers VALUES (?,?,?,?,?,?,?,?,?,?,?)`),
		saveListing: db.prepare(`INSERT OR REPLACE INTO listings VALUES (?,?,?,?,?,?,?,?)`),
		getHeader: db.prepare(
			`SELECT dir,name,dev,ino,size,mtime_ms,ctime_ms,header_id,header_cwd,parent_session FROM headers WHERE dir=? AND name=?`,
		),
		getListing: db.prepare(`SELECT * FROM listings WHERE path=?`),
		prune: db.prepare(
			`DELETE FROM headers WHERE dir=? AND name NOT IN (SELECT value FROM json_each(?))`,
		),
		pruneHeaders: db.prepare("DELETE FROM headers WHERE dir=? OR instr(dir,?)=1"),
		pruneListings: db.prepare("DELETE FROM listings WHERE path=? OR instr(path,?)=1"),
	};
}

type Row = Record<string, SQLOutputValue>;
export type CachedHeader = {
	readonly header: SessionHeaderInfo | undefined;
};
type ArchiveIdentity = {
	readonly token: string;
	readonly headers: WeakSet<CachedHeader>;
	stamp?: string | undefined;
};
// Invert the membership map: each of the last 16 archives remembers live cache
// entries weakly, so no shared ancestor accumulates an unbounded list of roots.
const identities = new BoundedCache<string, ArchiveIdentity>({ maxEntries: 16, touchOnGet: true });
function fileStamp(file: string): string | undefined {
	const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
	// A read-only connection can create and then remove an empty WAL.
	return stat === undefined || stat.size === 0n
		? undefined
		: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}
function archiveStamp(file: string): string | undefined {
	try {
		const main = fileStamp(file);
		return main === undefined ? undefined : `${main}|${fileStamp(`${file}-wal`) ?? ""}`;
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
	const version = db.prepare("PRAGMA schema_version").get()?.schema_version;
	if (typeof version !== "number") {
		throw new Error("Missing SQLite schema version");
	}
	return `${info.dev}:${info.ino}:${info.birthtimeNs}:${version}`;
}
function schemaIdentity(db: DatabaseSync, file: string): ArchiveIdentity {
	const token = schemaToken(db, file);
	const known = identities.get(file);
	if (known?.token === token) {
		return known;
	}
	const identity = { token, headers: new WeakSet<CachedHeader>() };
	identities.set(file, identity);
	return identity;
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

/** Point lookups stay indexed; stat validation stays in the asynchronous discovery walk. */
export class ArchiveCache {
	private connection: ReturnType<typeof connect> | undefined;
	private identity: ArchiveIdentity | undefined;
	private readonly file: string;
	private readonly root: string;
	private readonly writes: ((sql: ReturnType<typeof statements>) => void)[] = [];
	private readonly pendingHeaders = new Set<CachedHeader>();
	private headers?: Map<string, Row | undefined>;
	private listings?: Map<string, Row | undefined>;
	constructor(agentDir: string, root: string) {
		this.file = databasePath(agentDir, root);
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
		if (!this.listings.has(path)) {
			this.listings.set(path, this.database()?.sql.getListing.get(path));
		}
		return this.listings.get(path);
	}
	private disable(): void {
		const db = this.connection?.db;
		this.connection = null;
		this.headers?.clear();
		this.listings?.clear();
		this.writes.length = 0;
		this.pendingHeaders.clear();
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
		try {
			const { db, sql, identity } = this.connection;
			db.exec("BEGIN IMMEDIATE");
			for (const write of this.writes) {
				write(sql);
			}
			db.exec("COMMIT");
			for (const header of this.pendingHeaders) {
				identity.headers.add(header);
			}
			this.pendingHeaders.clear();
			this.writes.length = 0;
			this.headers?.clear();
			this.listings?.clear();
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
		const connection = this.connection;
		try {
			if (!connection) {
				return;
			}
			const { db, identity } = connection;
			identity.stamp = undefined;
			// WAL readers don't block DDL. Reserve the writer only while checking
			// the schema and sampling both files, without waiting on another writer.
			db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
			if (schemaToken(db, this.file) === identity.token) {
				identity.stamp = archiveStamp(this.file);
			}
			db.exec("ROLLBACK");
		} catch {
			// A busy archive or a checkpoint on close just requires revalidation.
		} finally {
			this.disable();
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
			const id = optionalString(row.header_id);
			return {
				value:
					id === undefined || id === ""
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
		try {
			const row = this.listingRow(path);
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
		if (!this.database()) {
			return;
		}
		this.writes.push((sql) => {
			const files = JSON.stringify(listing.files.map((file) => basename(file)));
			const previous = sql.getListing.get(path);
			if (previous !== undefined) {
				this.prune(sql, path, names(previous.dirs), listing.dirs);
			}
			sql.prune.run(path, files);
			sql.saveListing.run(
				path,
				info.dev,
				info.ino,
				info.size,
				info.mtimeMs,
				info.ctimeMs,
				JSON.stringify(listing.dirs),
				files,
			);
			this.listings?.delete(path);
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
				sql.pruneHeaders.run(child, child + sep);
				sql.pruneListings.run(child, child + sep);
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

function databasePath(agentDir: string, root: string): string {
	return archiveDatabasePath(agentDir, root);
}

/** A locator is a hint, never evidence of current project membership. */
export function archivedRun(agentDir: string, root: string, key: string): string | undefined {
	try {
		const sqlite = process.getBuiltinModule("node:sqlite");
		using db = new sqlite.DatabaseSync(databasePath(agentDir, root), {
			readOnly: true,
			timeout: BUSY_TIMEOUT_MS,
		});
		const row = db.prepare("SELECT dir,name FROM headers WHERE run_key=?").get(key);
		if (typeof row?.dir === "string" && typeof row.name === "string") {
			return join(row.dir, row.name);
		}
	} catch {
		// Missing, old or busy cache: use ordinary filesystem discovery.
	}
	return undefined;
}

function connect(file: string) {
	let db: DatabaseSync | undefined;
	try {
		const sqlite = process.getBuiltinModule("node:sqlite");
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		closeSync(openSync(file, "a", 0o600));
		db = new sqlite.DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
		db.exec("PRAGMA synchronous=NORMAL;");
		const version = db.prepare("PRAGMA user_version");
		if (version.get()?.user_version !== SCHEMA_VERSION) {
			// WAL persists across connections. Recheck the version after winning the writer lock.
			db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;");
			if (version.get()?.user_version !== SCHEMA_VERSION) {
				db.exec(`
				DROP TABLE IF EXISTS headers;
				DROP TABLE IF EXISTS listings;
				CREATE TABLE headers(name TEXT,dev,ino,size,mtime_ms,ctime_ms,dir TEXT,header_id,header_cwd,parent_session,run_key TEXT,PRIMARY KEY(dir,name)) WITHOUT ROWID;
				CREATE INDEX runs ON headers(run_key) WHERE run_key IS NOT NULL;
				CREATE TABLE listings(path TEXT PRIMARY KEY,dev,ino,size,mtime_ms,ctime_ms,dirs,files) WITHOUT ROWID;
				PRAGMA user_version=${SCHEMA_VERSION};`);
			}
			db.exec("COMMIT");
		}
		return { db, sql: statements(db), identity: schemaIdentity(db, file) };
	} catch {
		try {
			db?.close();
		} catch {
			/* Opening failed. */
		}
		return null;
	}
}
