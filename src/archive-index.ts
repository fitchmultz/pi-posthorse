import { open, type FileHandle } from "node:fs/promises";
import { MAX_INDEX_ROWS, type ArchiveOffsets } from "./archive-filter.ts";
import { matchesStat, StatCache } from "./bounded-cache.ts";
import type { EntryLike, WindowedEntry } from "./core-contracts.ts";
import { toWindowedEntry, windowProjection, type HistoryState } from "./history-entries.ts";
import { RECOVERY_TOOLS } from "./message-text.ts";
import { pathComparisonKey } from "./paths.ts";
import {
	canCarryOrigin,
	entryHead,
	JournalOriginProbe,
	mayHaveJournalOrigin,
	parseSessionLine,
	rangeText,
	SessionFileChanged,
	withoutJournalBom,
} from "./session-lines.ts";
import { isIgnorableDiscoveryError } from "./session-discovery.ts";

const BLOCK = 1024 * 1024;
const HEAD = 512;
const MAX_ID_CHARS = 1024 * 1024;
type Range = { readonly start: number; readonly end: number };
type Row = Range & {
	readonly state: HistoryState;
	readonly id: string | undefined;
	/** Target id for context edits, otherwise the entry's own id. */
	readonly visibleId: string | undefined;
	/** Messages spanning blocks can only be checked after reading the whole line. */
	readonly echo: boolean | "check";
};
type Index = {
	readonly rows: ReadonlyMap<number, Row>;
	readonly idChars: number;
};
// Keep the row and ID budgets of eight full indexes, shared across smaller journals.
const indexes = new StatCache<Index | undefined>({
	maxEntries: 512,
	maxWeight: 8 * MAX_INDEX_ROWS,
	weight: (index) =>
		index === undefined
			? 1
			: Math.max(index.rows.size, (index.idChars / MAX_ID_CHARS) * MAX_INDEX_ROWS),
});

// Once originals fill their lookahead, only a recovery call or result can make another
// message relevant. Escaped names stay eligible. Classify exact priority in historyHit.
const recoveryMarkers = [...RECOVERY_TOOLS.map((tool) => JSON.stringify(tool)), "\\u"];
function mayEcho(line: string | Buffer): boolean {
	return recoveryMarkers.some((marker) => line.includes(marker));
}
function echoEligible(entry: EntryLike, bytes: Buffer | undefined): Row["echo"] {
	if (entry.type !== "message") {
		return (
			entry.type === "compaction" ||
			entry.type === "branch_summary" ||
			entry.type === "custom_message"
		);
	}
	const role = entry.message?.role;
	if (role !== "assistant" && role !== "toolResult") {
		return false;
	}
	return bytes === undefined ? "check" : mayEcho(bytes);
}

/** Lines crossing the block edge may have only part of their prefix in either block. */
async function splitEntry(
	handle: FileHandle,
	range: Range,
	mayHaveOrigin: boolean,
	signal?: AbortSignal,
) {
	const prefix = await rangeText(
		handle,
		{ start: range.start, end: Math.min(range.start + HEAD, range.end) },
		signal,
	);
	const head = entryHead(prefix);
	if (head !== undefined && (!mayHaveOrigin || !canCarryOrigin(head))) {
		return head;
	}
	const text = range.end - range.start <= HEAD ? prefix : await rangeText(handle, range, signal);
	return parseSessionLine(text) ?? head;
}

function bufferedEntry(bytes: Buffer, start: number): EntryLike | undefined {
	const head = entryHead(withoutJournalBom(bytes.toString("utf8", 0, HEAD), start));
	return head !== undefined && (!canCarryOrigin(head) || !mayHaveJournalOrigin(bytes))
		? head
		: (parseSessionLine(withoutJournalBom(bytes.toString("utf8"), start)) ?? head);
}

function indexBuilder(handle: FileHandle, signal?: AbortSignal) {
	const project = windowProjection();
	const rows = new Map<number, Row>();
	let ids = 0;
	let start = 0;
	const origin = new JournalOriginProbe();
	const add = (entry: EntryLike, range: Range, bytes: Buffer | undefined) => {
		const visibleId = entry.type === "context_edit" ? entry.targetId : entry.id;
		ids += (entry.id?.length ?? 0) + (visibleId !== entry.id ? (visibleId?.length ?? 0) : 0);
		rows.set(range.start, {
			...range,
			state: project(entry),
			id: entry.id,
			visibleId,
			echo: echoEligible(entry, bytes),
		});
		return ids <= MAX_ID_CHARS && rows.size <= MAX_INDEX_ROWS;
	};
	const append = async (chunk: Buffer, position: number, last: boolean) => {
		let cursor = 0;
		while (cursor < chunk.length) {
			const lf = chunk.indexOf(10, cursor);
			if (lf < 0 && !last) {
				origin.append(chunk.subarray(cursor));
				break;
			}
			const end = lf < 0 ? chunk.length : lf;
			const range = { start, end: position + end };
			const part = chunk.subarray(cursor, end);
			const bytes = start >= position ? part : undefined;
			const entry =
				bytes === undefined
					? await splitEntry(handle, range, origin.finish(part), signal)
					: bufferedEntry(bytes, start);
			if (entry !== undefined && !add(entry, range, bytes)) {
				return false;
			}
			cursor = end + 1;
			start = position + cursor;
		}
		return true;
	};
	return { append, finish: () => ({ rows, idChars: ids }) };
}

/** One byte pass for ancestry, shared by all queries. Parse entries whose window or origin metadata
 * may extend past the prefix. Never retain a slice of the read buffer in the index. */
async function buildIndex(
	handle: FileHandle,
	size: number,
	signal?: AbortSignal,
): Promise<Index | "too-large" | "changed"> {
	const buffer = Buffer.alloc(Math.min(size, BLOCK));
	const { append, finish } = indexBuilder(handle, signal);
	for (let position = 0; position < size;) {
		signal?.throwIfAborted();
		const { bytesRead } = await handle.read(
			buffer,
			0,
			Math.min(BLOCK, size - position),
			position,
		);
		if (bytesRead === 0) {
			return "changed";
		}
		if (
			!(await append(buffer.subarray(0, bytesRead), position, position + bytesRead === size))
		) {
			return "too-large";
		}
		position += bytesRead;
	}
	return finish();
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
		return withoutJournalBom(
			buffer.toString("utf8", row.start - from, row.end - from),
			row.start,
		);
	};
}

type Visit = {
	readonly needed: (
		id: string | undefined,
		visibleId: string | undefined,
		echo: boolean,
	) => "all" | "echoes" | "done" | "skip";
	readonly match: (item: WindowedEntry) => void;
};
function windowedLine(line: string, row: Row) {
	const entry = parseSessionLine(line);
	return entry === undefined ? undefined : toWindowedEntry(entry, row.state);
}
async function newestMatches(
	index: Index,
	starts: readonly number[],
	read: ReturnType<typeof rowReader>,
	visit: Visit,
) {
	for (let i = starts.length - 1; i >= 0; i--) {
		const row = index.rows.get(starts[i] ?? -1);
		if (row === undefined) {
			continue;
		}
		const needed = visit.needed(row.id, row.visibleId, row.echo !== false);
		if (needed === "done") {
			break;
		}
		if (needed === "skip" || (needed === "echoes" && row.echo === false)) {
			continue;
		}
		const line = await read(row);
		if (needed === "echoes" && row.echo === "check" && !mayEcho(line)) {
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
	const key = pathComparisonKey(file);
	let handle: FileHandle | undefined;
	let emitted = false;
	try {
		signal?.throwIfAborted();
		handle = await open(file, "r");
		const { info, starts } = candidates;
		if (!matchesStat(await handle.stat(), info)) {
			indexes.delete(key);
			return false;
		}
		const cached = indexes.get(key, info);
		const result =
			cached === undefined ? await buildIndex(handle, info.size, signal) : cached.value;
		if (result === "changed") {
			return false;
		}
		const index = result === "too-large" ? undefined : result;
		if (cached === undefined) {
			indexes.set(key, info, index);
		}
		if (index === undefined) {
			return false;
		}
		await newestMatches(index, starts, rowReader(handle, info.size, signal), {
			needed: visit.needed,
			match: (item) => {
				visit.match(item);
				emitted = true;
			},
		});
		return true;
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof SessionFileChanged) {
			indexes.delete(key);
			// Once the visitor has consumed matches, a streaming replay would count them twice.
			return emitted;
		}
		if (isIgnorableDiscoveryError(error)) {
			indexes.delete(key);
			return true;
		}
		throw error;
	} finally {
		await handle?.close();
	}
}
