import { hash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { MAX_INDEX_ROWS } from "./archive-filter.ts";
import type { Candidates, ArchiveRow } from "./archive-types.ts";
import { matchesStat } from "./bounded-cache.ts";
import { lfChunks } from "./files.ts";
import { optionalString } from "./contracts.ts";
import { flattenEntry, windowProjection } from "./history-entries.ts";
import { entryHead, parseSessionLine } from "./session-files.ts";
import type { SessionFile } from "./session-project-scope.ts";

export function createIndex(db: DatabaseSync): void {
	db.exec(`CREATE TABLE IF NOT EXISTS journals(file_id INTEGER PRIMARY KEY AUTOINCREMENT,path TEXT UNIQUE,dev,ino,size,mtime_ms,ctime_ms,indexed_bytes,head_sha);
		CREATE TABLE IF NOT EXISTS lines(line_id INTEGER PRIMARY KEY,file_id INTEGER REFERENCES journals ON DELETE CASCADE,byte_start,byte_end,window_id,entry_id,type);
		CREATE INDEX IF NOT EXISTS line_offsets ON lines(file_id,byte_start);
		CREATE VIRTUAL TABLE IF NOT EXISTS trigrams USING fts5(text,tokenize='trigram case_sensitive 1',detail=none,content='',contentless_delete=1);
		CREATE TRIGGER IF NOT EXISTS remove_trigrams AFTER DELETE ON lines BEGIN DELETE FROM trigrams WHERE rowid=old.line_id; END;
		CREATE TRIGGER IF NOT EXISTS prune_journals AFTER DELETE ON headers BEGIN DELETE FROM journals WHERE path=old.path; END;`);
}

// Match JavaScript's full lowercase expansion (not SQLite's older Unicode tables).
// Fold both sigma forms: lowercasing depends on their position within the word.
function fold(text: string): string {
	return text.toLowerCase().replaceAll("ſ", "s").replaceAll("ς", "σ");
}

function searchable(line: string): string {
	let raw = line;
	if (line.includes('"data":"') && line.includes('"type":"image"')) {
		raw = line.replace(/"data":"([^"]*)"/gu, (match: string, data: string) =>
			data.length >= 256 && !/[^A-Za-z0-9+/=]/u.test(data) ? '"data":""' : match,
		);
		// A tool argument can itself contain a data property. Preserve anything rendered.
		if (raw !== line) {
			const entry = parseSessionLine(line);
			if (entry !== undefined) {
				raw += `\n${flattenEntry(entry) ?? ""}`;
			}
		}
	}
	return fold(raw);
}

/** detail=none stores a set, not positions. Require each trigram and verify the exact line later. */
function expression(needles: readonly string[]): string | undefined {
	const groups: string[] = [];
	for (const needle of needles) {
		if (needle === "İ") {
			continue;
		}
		const chars = Array.from(fold(needle));
		if (chars.length < 3) {
			return;
		}
		const grams = new Set<string>();
		for (let i = 2; i < chars.length; i++) {
			const gram = chars
				.slice(i - 2, i + 1)
				.join("")
				.replaceAll('"', '""');
			grams.add(`"${gram}"`);
		}
		groups.push(`(${[...grams].join(" AND ")})`);
	}
	return groups.length === 0 ? undefined : groups.join(" OR ");
}

function numberValue(value: unknown): number {
	if (typeof value !== "number") {
		throw new Error("Invalid archive index number");
	}
	return value;
}
function windowId(value: unknown): string {
	if (typeof value !== "string") {
		throw new Error("Invalid archive window");
	}
	return value;
}

async function head(handle: FileHandle, size: number): Promise<Buffer> {
	const bytes = Buffer.alloc(Math.min(4096, size));
	const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
	if (bytesRead !== bytes.length) {
		throw new Error("Short journal header");
	}
	return bytes;
}

async function* lines(handle: FileHandle, from: number, end: number, signal?: AbortSignal) {
	let start = from;
	if (start === end) {
		return;
	}
	let carry: Buffer[] = [];
	let length = 0;
	for await (const part of lfChunks(handle, signal, { start, end: end - 1 })) {
		length += part.bytes.length;
		// Keep giant records on the streaming fallback, below V8's string limit.
		if (length > 256 * 1024 * 1024) {
			throw new Error("Stream oversized records instead");
		}
		if (!part.end) {
			carry.push(part.bytes);
			continue;
		}
		const line = carry.length === 0 ? part.bytes : Buffer.concat([...carry, part.bytes]);
		yield { start, end: start + length, text: line.toString("utf8") };
		start += length + 1;
		length = 0;
		carry = [];
	}
}

function previousFile(row: Record<string, unknown> | undefined, info: SessionFile["info"]) {
	if (row === undefined || row.dev !== info.dev || row.ino !== info.ino) {
		return;
	}
	return {
		id: numberValue(row.file_id),
		size: numberValue(row.size),
		start: numberValue(row.indexed_bytes),
		head: row.head_sha,
		unchanged:
			row.size === info.size &&
			row.mtime_ms === info.mtimeMs &&
			row.ctime_ms === info.ctimeMs,
	};
}
function resumeOffset(previous: ReturnType<typeof previousFile>, size: number, prefix: Buffer) {
	if (previous === undefined || size <= previous.size) {
		return 0;
	}
	return hash("sha256", prefix.subarray(0, previous.size)) === previous.head ? previous.start : 0;
}
function updater(db: DatabaseSync, signal?: AbortSignal) {
	const find = db.prepare("SELECT * FROM journals WHERE path=?");
	const save =
		db.prepare(`INSERT INTO journals(path,dev,ino,size,mtime_ms,ctime_ms,head_sha,indexed_bytes) VALUES(?,?,?,?,?,?,?,0)
		ON CONFLICT(path) DO UPDATE SET dev=excluded.dev,ino=excluded.ino,size=excluded.size,mtime_ms=excluded.mtime_ms,ctime_ms=excluded.ctime_ms,head_sha=excluded.head_sha RETURNING file_id`);
	const remove = db.prepare("DELETE FROM lines WHERE file_id=? AND byte_start>=?");
	const ancestry = db.prepare(
		"SELECT entry_id,window_id FROM lines WHERE file_id=? ORDER BY byte_start",
	);
	const add = db.prepare(
		"INSERT INTO lines(file_id,byte_start,byte_end,window_id,entry_id,type) VALUES(?,?,?,?,?,?)",
	);
	const index = db.prepare("INSERT INTO trigrams(rowid,text) VALUES(?,?)");
	const finish = db.prepare("UPDATE journals SET indexed_bytes=? WHERE file_id=?");
	const projection = (id: number) => {
		const windows = new Map<string, string>();
		for (const row of ancestry.iterate(id)) {
			const key = optionalString(row.entry_id);
			if (key !== undefined && key !== "") {
				windows.set(key, windowId(row.window_id));
			}
		}
		return windowProjection(windows);
	};
	const append = async (handle: FileHandle, id: number, from: number, size: number) => {
		const project = projection(id);
		let indexed = from;
		for await (const line of lines(handle, from, size, signal)) {
			signal?.throwIfAborted();
			const entry = entryHead(line.text.slice(0, 512)) ?? parseSessionLine(line.text);
			if (entry !== undefined) {
				const row = add.run(
					id,
					line.start,
					line.end,
					project(entry),
					entry.id ?? null,
					entry.type ?? null,
				);
				index.run(row.lastInsertRowid, searchable(line.text));
			}
			if (line.end < size) {
				indexed = line.end + 1;
			}
		}
		finish.run(indexed, id);
	};
	return async ({ file, info }: SessionFile) => {
		const previous = previousFile(find.get(file), info);
		if (previous?.unchanged === true) {
			return previous.id;
		}
		const { dev, ino, size, mtimeMs, ctimeMs } = info;
		const handle = await open(file, "r");
		try {
			const prefix = await head(handle, size);
			const start = resumeOffset(previous, size, prefix);
			const id = numberValue(
				save.get(file, dev, ino, size, mtimeMs, ctimeMs, hash("sha256", prefix))?.file_id,
			);
			remove.run(id, start);
			await append(handle, id, start, size);
			if (!matchesStat(await handle.stat(), info)) {
				throw new Error("Journal changed during indexing");
			}
			return id;
		} finally {
			await handle.close();
		}
	};
}

function matches(
	db: DatabaseSync,
	files: ReadonlyMap<number, SessionFile>,
	query: string,
): Candidates {
	const rows =
		db.prepare(`SELECT file_id,byte_start,byte_end,window_id,entry_id,type FROM trigrams JOIN lines ON line_id=trigrams.rowid
		WHERE trigrams MATCH ? AND file_id IN (SELECT value FROM json_each(?)) ORDER BY trigrams.rowid`);
	const groups = new Map<string, { starts: number[]; rows: Map<number, ArchiveRow> }>();
	const result: Candidates = new Map();
	for (const row of rows.iterate(query, JSON.stringify([...files.keys()]))) {
		const item = files.get(numberValue(row.file_id));
		if (!item) {
			throw new Error("Invalid archive file");
		}
		let group = groups.get(item.file);
		if (!group) {
			group = { starts: [], rows: new Map() };
			groups.set(item.file, group);
			result.set(item.file, { ...group, info: item.info });
		}
		if (group.starts.length >= MAX_INDEX_ROWS) {
			result.set(item.file, undefined);
			continue;
		}
		const start = numberValue(row.byte_start);
		group.starts.push(start);
		group.rows.set(start, {
			start,
			end: numberValue(row.byte_end),
			window: windowId(row.window_id),
			message: row.type === "message",
			visibleId: row.type === "context_edit" ? undefined : optionalString(row.entry_id),
		});
	}
	return result;
}

export function filterIndex(db: DatabaseSync) {
	return async (
		files: readonly SessionFile[],
		needles: readonly string[],
		signal?: AbortSignal,
	): Promise<Candidates | undefined> => {
		const query = expression(needles);
		if (query === undefined) {
			return;
		}
		db.exec("BEGIN");
		const update = updater(db, signal);
		const ids = new Map<number, SessionFile>();
		for (const item of files) {
			signal?.throwIfAborted();
			ids.set(await update(item), item);
		}
		const result = matches(db, ids, query);
		db.exec("COMMIT");
		return result;
	};
}
