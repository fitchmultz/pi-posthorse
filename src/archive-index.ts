import { open, type FileHandle } from "node:fs/promises";
import { MAX_INDEX_ROWS, type ArchiveOffsets } from "./archive-filter.ts";
import { matchesStat, StatCache } from "./bounded-cache.ts";
import type { EntryLike, WindowedEntry } from "./contracts.ts";
import { ignoreMissingPath } from "./files.ts";
import { toWindowedEntry, windowProjection, type HistoryState } from "./history-entries.ts";
import { RECOVERY_TOOLS } from "./message-text.ts";
import { entryHead } from "./session-files.ts";
import { parseSessionLine, rangeText } from "./session-lines.ts";

const BLOCK = 1024 * 1024;
const HEAD = 512;
const MAX_ID_CHARS = 1024 * 1024;
type Range = { readonly start: number; readonly end: number };
type Row = Range & {
	readonly state: HistoryState;
	readonly message: boolean;
	/** Edits may target a visible entry not named in their prefix. */
	readonly visibleId: string | undefined;
};
type Index = ReadonlyMap<number, Row>;
const indexes = new StatCache<Index | undefined>(32);

// Once originals fill their lookahead, only a recovery call or result can make another
// message relevant. Escaped names stay eligible. Classify exact priority in historyHit.
const recoveryNames = RECOVERY_TOOLS.map((tool) => JSON.stringify(tool));
function mayEcho(line: string): boolean {
	return line.includes("\\u") || recoveryNames.some((name) => line.includes(name));
}

/** Lines crossing the block edge may have only part of their prefix in either block. */
async function splitEntry(handle: FileHandle, range: Range, signal?: AbortSignal) {
	const prefix = await rangeText(
		handle,
		{ start: range.start, end: Math.min(range.start + HEAD, range.end) },
		signal,
	);
	return entryHead(prefix) ?? parseSessionLine(await rangeText(handle, range, signal));
}
function indexBuilder(handle: FileHandle, signal?: AbortSignal) {
	const project = windowProjection();
	const rows = new Map<number, Row>();
	let ids = 0;
	let start = 0;
	const add = (entry: EntryLike, range: Range) => {
		ids += entry.id?.length ?? 0;
		rows.set(range.start, {
			...range,
			state: project(entry),
			message: entry.type === "message",
			visibleId: entry.type === "context_edit" ? undefined : entry.id,
		});
		return ids <= MAX_ID_CHARS && rows.size <= MAX_INDEX_ROWS;
	};
	const append = async (chunk: Buffer, position: number, last: boolean) => {
		let cursor = 0;
		while (cursor < chunk.length) {
			const lf = chunk.indexOf(10, cursor);
			if (lf < 0 && !last) {
				break;
			}
			const end = lf < 0 ? chunk.length : lf;
			const range = { start, end: position + end };
			const bytes = start >= position ? chunk.subarray(cursor, end) : undefined;
			const entry =
				bytes === undefined
					? await splitEntry(handle, range, signal)
					: (entryHead(bytes.toString("utf8", 0, HEAD)) ??
						parseSessionLine(bytes.toString("utf8")));
			if (entry !== undefined && !add(entry, range)) {
				return false;
			}
			cursor = end + 1;
			start = position + cursor;
		}
		return true;
	};
	return { rows, append };
}

/** One byte pass for ancestry, shared by all queries. Only unusual heads, system patches and compactions
 * need JSON parsing. Never retain a slice of the read buffer in the index. */
async function buildIndex(
	handle: FileHandle,
	size: number,
	signal?: AbortSignal,
): Promise<Index | undefined> {
	const buffer = Buffer.alloc(Math.min(size, BLOCK));
	const { rows, append } = indexBuilder(handle, signal);
	for (let position = 0; position < size;) {
		signal?.throwIfAborted();
		const { bytesRead } = await handle.read(
			buffer,
			0,
			Math.min(BLOCK, size - position),
			position,
		);
		if (
			bytesRead === 0 ||
			!(await append(buffer.subarray(0, bytesRead), position, position + bytesRead === size))
		) {
			return undefined;
		}
		position += bytesRead;
	}
	return rows;
}

/** Read nearby hits together while walking backwards. Distant matches never read the gap. */
function rowReader(handle: FileHandle, size: number, signal?: AbortSignal) {
	const buffer = Buffer.alloc(Math.min(size, 128 * 1024));
	let from = 0;
	let to = 0;
	return async (row: Row) => {
		signal?.throwIfAborted();
		if (row.end - row.start > buffer.length) {
			return rangeText(handle, row, signal);
		}
		if (row.start < from || row.end > to) {
			from = Math.max(0, row.end - buffer.length);
			const { bytesRead } = await handle.read(buffer, 0, row.end - from, from);
			to = from + bytesRead;
			if (to < row.end) {
				return rangeText(handle, row, signal);
			}
		}
		return buffer.toString("utf8", row.start - from, row.end - from);
	};
}

type Visit = {
	readonly needed: (id: string | undefined) => "all" | "echoes" | "done" | "skip";
	readonly match: (item: WindowedEntry) => void;
};
function windowedLine(line: string, row: Row) {
	const entry = parseSessionLine(line);
	return entry === undefined ? undefined : toWindowedEntry(entry, row.state);
}
async function newestMatches(
	rows: Index,
	starts: readonly number[],
	read: ReturnType<typeof rowReader>,
	visit: Visit,
) {
	for (let i = starts.length - 1; i >= 0; i--) {
		const row = rows.get(starts[i] ?? -1);
		if (row === undefined) {
			continue;
		}
		const needed = visit.needed(row.visibleId);
		if (needed === "done") {
			break;
		}
		if (needed === "skip") {
			continue;
		}
		const line = await read(row);
		if (needed === "echoes" && row.message && !mayEcho(line)) {
			continue;
		}
		const item = windowedLine(line, row);
		if (item !== undefined) {
			visit.match(item);
		}
	}
}

/** Return false before yielding anything if the bounded index cannot cover this file. */
export async function searchIndexed(
	file: string,
	candidates: ArchiveOffsets,
	signal: AbortSignal | undefined,
	visit: Visit,
): Promise<boolean> {
	const handle = await open(file, "r").catch(ignoreMissingPath);
	if (handle === undefined) {
		return true;
	}
	try {
		const { info, starts } = candidates;
		if (!matchesStat(await handle.stat(), info)) {
			indexes.delete(file);
			return false;
		}
		const cached = indexes.get(file, info);
		const rows =
			cached === undefined ? await buildIndex(handle, info.size, signal) : cached.value;
		if (cached === undefined) {
			indexes.set(file, info, rows);
		}
		if (rows === undefined) {
			return false;
		}
		await newestMatches(rows, starts, rowReader(handle, info.size, signal), visit);
		return true;
	} finally {
		await handle.close();
	}
}
