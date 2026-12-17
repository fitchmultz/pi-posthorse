import { isAscii } from "node:buffer";
import {
	appendFileSync,
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readSync,
	statSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	formatSize,
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { toolCards } from "../ui.ts";
import {
	MAX_PAGE_CHARS,
	errorCode,
	noteAppendReceipt,
	noteReadHeader,
	noteWriteReceipt,
	notesDirectoryHeader,
	presentText,
	requireValue,
	type Immutable,
	type PolicyContext,
} from "./contracts.ts";
import { textResult, type TextResult } from "./ui/display.ts";
import { isBinary, publishFile, readNoteWindow } from "./files.ts";
import { notePath, scopeDirectory } from "./note-scopes.ts";
import type { NoteCall, NotesStore, SessionNotes } from "./note-store.ts";
import {
	NoteDiscovery,
	noteLabel,
	noteLabelLength,
	type DiscoveredNote,
} from "./note-discovery.ts";
import { excerpt, excerptAround, pageEnd } from "./message-text.ts";
import type { PageAccess } from "./paging.ts";

type NoteHits = {
	readonly rows: string[];
	readonly notices: readonly string[];
	readonly more: boolean;
	readonly skipped: number;
};
/** Paged operations take a fresh policy snapshot after their filesystem awaits. */
type NotesAccess = {
	readonly host: () => PolicyContext;
	readonly pages: PageAccess;
	readonly signal: AbortSignal | undefined;
	readonly call: NoteCall;
	readonly discovery: NoteDiscovery;
};
/** Larger files are logs or evidence rather than notes; reading them would dominate a search. */
const SEARCH_FILE_BYTES = 1024 * 1024;
/** Overlapping reads cut a full search of a 212,000-file notes tree from 39 s to 14 s. */
const SEARCH_BATCH = 16;
/** Formatting all 212,751 rows of one listing at once stalled Pi for 156-163 ms. */
const FORMAT_BATCH = 10_000;
/** Search rescans up to the requested offset, so this also caps the matches one call keeps. */
const SEARCH_OFFSET_LIMIT = 1_000_000;
type Listing = {
	readonly files: readonly DiscoveredNote[];
	readonly session: SessionNotes;
	readonly labeled: boolean;
};
// Discovery shares the result array only for an unchanged inventory and the same session.
const listingEnds = new WeakMap<readonly DiscoveredNote[], readonly number[]>();
const rowLengths = new WeakMap<
	DiscoveredNote,
	{ readonly labeled: boolean; readonly length: number }
>();
function rowLength(file: DiscoveredNote, session: SessionNotes, labeled: boolean): number {
	const cached = rowLengths.get(file);
	if (cached?.labeled === labeled) {
		return cached.length;
	}
	const length =
		noteLabelLength(file, session, labeled) +
		formatSize(file.size).length +
		"    YYYY-MM-DDTHH:mmZ".length;
	rowLengths.set(file, { labeled, length });
	return length;
}
async function rowEnds({ files, session, labeled }: Listing, signal: AbortSignal | undefined) {
	const cached = listingEnds.get(files);
	if (cached !== undefined) {
		return cached;
	}
	const ends: number[] = [];
	let total = -1;
	for (const file of files) {
		if (ends.length % FORMAT_BATCH === 0) {
			await setImmediate();
			signal?.throwIfAborted();
		}
		total += 1 + rowLength(file, session, labeled);
		ends.push(total);
	}
	listingEnds.set(files, ends);
	return ends;
}

function listingWindow(
	listing: Listing,
	ends: readonly number[],
	page: { offset: number; maxRows: number },
	chars: number,
) {
	const total = ends.at(-1) ?? 0;
	const rows: string[] = [];
	const first = ends.findIndex((end) => end >= page.offset);
	if (first < 0) {
		return { rows, start: 0, total };
	}
	// A page ending at a row boundary leaves the newline for the following page.
	const separator = ends[first] === page.offset;
	let start = (ends[first - 1] ?? -1) + 1;
	if (separator) {
		start = page.offset;
		rows.push("");
	}
	const from = first + Number(separator);
	for (let index = from; index < from + page.maxRows; index++) {
		const file = listing.files[index];
		if (file === undefined || (ends[index - 1] ?? -1) + 1 >= page.offset + chars) {
			break;
		}
		rows.push(
			`${noteLabel(file, listing.session, listing.labeled)}  ${formatSize(file.size)}  ${new Date(file.mtimeMs).toISOString().slice(0, 16)}Z`,
		);
	}
	return { rows, start, total };
}

async function listNotes(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const { host, pages, signal } = access;
	const folder = presentText(params.path);
	const [inventory, selectedScope] = await Promise.all([
		access.discovery.list(session, {
			path: folder,
			scope: params.scope,
			signal,
		}),
		(async () =>
			params.scope === undefined ? undefined : session.selectScope(params.scope))(),
	]);
	const { files } = inventory;
	const dir = selectedScope === undefined ? session.directory : scopeDirectory(selectedScope);
	const listing = { files, session, labeled: inventory.labeled };
	const ends = await rowEnds(listing, signal);
	const page = { offset: params.offset ?? 0, maxRows: params.limit ?? 100 };
	return pages.notes(host(), {
		...page,
		window: (chars) => listingWindow(listing, ends, page, chars),
		notices: inventory.notices,
		kind: "notes-list",
		empty: folder === undefined ? "(no notes yet)" : `(no notes in ${folder})`,
		header: notesDirectoryHeader(dir),
	});
}
async function readNote(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const { pages } = access;
	const requested = requireNotePath(params);
	const target = await session.access(requested, {
		scope: params.scope,
		includeDirectories: true,
		signal: access.signal,
	});
	const relative = target.address.path;
	const path = target.path;
	const info = statSync(path, { throwIfNoEntry: false });
	if (info === undefined) {
		throw new Error(`No note at ${relative}. Use op "list" to see available notes.`);
	}
	if (info.isDirectory()) {
		return listNotes(
			session,
			{ ...params, path: relative, scope: scopeDirectory(target.address) },
			access,
		);
	}
	const limit = Math.min(params.limit ?? MAX_PAGE_CHARS, MAX_PAGE_CHARS);
	const page = await readNoteWindow(path, params.offset ?? 0, limit, access.signal);
	if (page === undefined) {
		throw new Error(
			`${relative} is a binary file (${formatSize(info.size)}); notes read returns text only.`,
		);
	}
	const { window, offset, total } = page;
	if (offset > 0 && offset >= total) {
		return pages.deliver(access.host(), {}, () =>
			textResult(
				`Offset ${offset} is past the end of ${relative} (${total} chars). Restart with offset 0.`,
			),
		);
	}
	const header =
		target.kind === "own"
			? noteReadHeader(path)
			: `Read-only live reference: notes read ${JSON.stringify({ scope: scopeDirectory(target.address), path: target.address.path })}\n`;
	return pages.deliver(access.host(), { headerChars: header.length }, (chars) => {
		const end = offset + pageEnd(window, 0, Math.min(chars, limit));
		const more =
			end < total
				? `\n[chars ${offset}-${end} of ${total}; continue with offset ${end}]`
				: "";
		session.record([{ ...target.address, kind: "read" }], access.call);
		return textResult(`${header}${window.slice(0, end - offset)}${more}`, [], {
			kind: "note-read",
			headerLength: header.length,
			offset,
			end,
			total,
		});
	});
}
async function writeNote(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const relative = requireNotePath(params);
	const content = params.content;
	if (content === undefined) {
		throw new Error('"content" is required for op "write" (use "" to clear a note).');
	}
	const path = notePath(session.binding, relative);
	await withFileMutationQueue(path, async () => {
		await session.prepareWrite();
		mkdirSync(dirname(path), { recursive: true });
		await publishFile(path, content, access.signal);
		session.record(
			[
				{
					root: session.binding.root,
					scope: session.binding.scope,
					path: relative,
					kind: content === "" ? "clear" : "write",
				},
			],
			access.call,
		);
	});
	return textResult(noteWriteReceipt(path), [], { kind: "note-write" });
}
function appendSeparator(path: string): string {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return "";
		}
		throw error;
	}
	try {
		const { size } = fstatSync(fd);
		const last = Buffer.alloc(1);
		return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10 ? "\n" : "";
	} finally {
		closeSync(fd);
	}
}
async function appendNote(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const relative = requireNotePath(params);
	const content = requireValue(params.content, "content", params.op);
	const path = notePath(session.binding, relative);
	await withFileMutationQueue(path, async () => {
		access.signal?.throwIfAborted();
		await session.adopt(relative, access.call);
		access.signal?.throwIfAborted();
		await session.prepareWrite();
		mkdirSync(dirname(path), { recursive: true });
		const separator = appendSeparator(path);
		// One O_APPEND write keeps records separate across processes. A racing
		// unterminated write can at worst introduce an extra blank separator.
		appendFileSync(path, `${separator}${content.replace(/\n?$/, "\n")}`);
		session.record(
			[
				{
					root: session.binding.root,
					scope: session.binding.scope,
					path: relative,
					kind: "write",
				},
			],
			access.call,
		);
	});
	return textResult(noteAppendReceipt(path), [], { kind: "note-append" });
}
/** Native byte search can reject a missing literal portion of an ID, path or error code. */
function invariantBytes(lower: string) {
	let literal = "";
	for (const [part] of lower.matchAll(/[^a-z]+/gu)) {
		if (part.length > literal.length) {
			literal = part;
		}
	}
	return literal.length === 0 ? undefined : Buffer.from(literal);
}
/** Both cases share a Horspool skip distance. Candidates and expensive partial
 * matches go through the exact JS matcher. */
function asciiFilter(lower: string) {
	const needle = invariantBytes(lower);
	const prefix = lower.slice(0, 32);
	const upper = prefix.toUpperCase();
	const last = prefix.length - 1;
	const skip = new Uint8Array(128).fill(prefix.length);
	for (let i = 0; i < last; i++) {
		skip[prefix.charCodeAt(i)] = last - i;
		skip[upper.charCodeAt(i)] = last - i;
	}
	return (data: Buffer) => {
		if (needle !== undefined && !data.includes(needle)) {
			return false;
		}
		// Repeated suffixes can match almost the whole prefix at every one-byte shift.
		let remaining = data.length * 2;
		for (let end = last; end < data.length;) {
			let index = last;
			while (index >= 0) {
				if (remaining-- === 0) {
					return true;
				}
				const value = data[end - last + index];
				if (value !== prefix.charCodeAt(index) && value !== upper.charCodeAt(index)) {
					break;
				}
				index--;
			}
			if (index < 0) {
				return true;
			}
			end += skip[data.readUInt8(end)] ?? 1;
		}
		return false;
	};
}
function searchFilter(query: string) {
	const lower = query.toLowerCase();
	const possible = isAscii(Buffer.from(query)) ? asciiFilter(lower) : undefined;
	return { lower, possible };
}
/** One note's matching lines as `path:line: excerpt` rows. */
function matchingLines(
	name: () => string,
	bytes: Buffer,
	filter: ReturnType<typeof searchFilter>,
): string[] {
	// Even ASCII queries can match Unicode (İ or K). Never byte-filter Unicode.
	if (
		isBinary(bytes) ||
		(filter.possible !== undefined && isAscii(bytes) && !filter.possible(bytes))
	) {
		return [];
	}
	const text = bytes.toString("utf8");
	const query = filter.lower;
	if (!text.toLowerCase().includes(query)) {
		return [];
	}
	const label = name();
	return text.split("\n").flatMap((line, index) => {
		const trimmed = line.trim();
		const match = trimmed.toLowerCase().indexOf(query);
		return match === -1
			? []
			: [`${label}:${index + 1}: ${excerptAround(trimmed, match, 50, 200)}`];
	});
}
// Keep no note content. Discovery replaces these keys on any file/lineage change.
const lastMiss = new WeakMap<DiscoveredNote, string>();
/** Keep one extra match to prove the page has a continuation. */
async function noteHits(
	session: SessionNotes,
	query: string,
	options: {
		readonly offset: number;
		readonly maxRows: number;
		readonly scope: string | undefined;
	},
	access: NotesAccess,
): Promise<NoteHits> {
	const { signal } = access;
	const inventory = await access.discovery.list(session, { scope: options.scope, signal });
	const notes = inventory.files;
	const filter = searchFilter(query);
	const rows: string[] = [];
	let length = -1;
	let pageRows = 0;
	let skipped = 0;
	for (let start = 0; start < notes.length; start += SEARCH_BATCH) {
		// A batch of notes over 1 MiB reads nothing that would notice cancellation.
		signal?.throwIfAborted();
		// Batches keep note order, so a search stops within one batch of the page limit.
		const batch = await Promise.all(
			notes.slice(start, start + SEARCH_BATCH).map(async (note) => {
				if (note.size > SEARCH_FILE_BYTES) {
					return;
				}
				if (lastMiss.get(note) === filter.lower) {
					return [];
				}
				const hits = matchingLines(
					() => noteLabel(note, session, inventory.labeled),
					await readFile(note.path, { signal }),
					filter,
				);
				if (hits.length === 0) {
					lastMiss.set(note, filter.lower);
				}
				return hits;
			}),
		);
		skipped += batch.filter((found) => found === undefined).length;
		for (const row of batch.flatMap((found) => found ?? [])) {
			rows.push(row);
			length += row.length + 1;
			if (length > options.offset) {
				pageRows++;
			}
			if (pageRows > options.maxRows || length > options.offset + MAX_PAGE_CHARS) {
				return { rows, notices: inventory.notices, more: true, skipped };
			}
		}
	}
	return { rows, notices: inventory.notices, more: false, skipped };
}
async function searchNotes(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const { host, pages } = access;
	const query = requireValue(params.query, "query", params.op);
	const offset = params.offset ?? 0;
	if (offset >= SEARCH_OFFSET_LIMIT) {
		pages.error(
			host(),
			`Notes search pages end before offset ${SEARCH_OFFSET_LIMIT}; search for something more specific.`,
		);
	}
	const maxRows = params.limit ?? 20;
	const hits = await noteHits(session, query, { offset, maxRows, scope: params.scope }, access);
	return pages.notes(host(), {
		...hits,
		maxRows,
		offset,
		kind: "notes-search",
		empty: `No notes match "${excerpt(query, 200)}".`,
	});
}
function requireNotePath({ path, op }: NotesParams): string {
	const content = op === "write" || op === "append" ? ',"content":"..."' : "";
	return requireValue(
		path,
		"path",
		op,
		`notes ${op} requires "path" relative to the notes directory (for example: {"op":"${op}","path":"task.md"${content}})`,
	);
}
function withoutEmptyScope(params: NotesParams): NotesParams {
	const { scope, ...unscoped } = params;
	return presentText(scope) === undefined ? unscoped : params;
}
const notesParameters = Type.Object(
	{
		op: Type.Enum(["list", "read", "write", "append", "search"], {
			type: "string",
			description: "Operation to perform",
		}),
		path: Type.Optional(
			Type.String({
				description:
					"Write and append require a relative path (e.g. task.md). Read requires a path. With scope, use a relative path. Without scope, read also accepts an absolute path inside this session's notes directory. Optional folder for list; unused for search.",
			}),
		),
		scope: Type.Optional(
			Type.String({
				description:
					"Absolute scope selector from list/search; only for read/list/search. Omit for current notes and project-wide discovery.",
			}),
		),
		content: Type.Optional(
			Type.String({ description: "Full file content (write) or text to add (append)" }),
		),
		query: Type.Optional(Type.String({ description: "Substring to find in notes (search)" })),
		limit: Type.Optional(
			Type.Integer({
				description:
					"Maximum rows for list (default 100) or search (default 20), or body characters for read. Context budget may return fewer.",
				minimum: 1,
			}),
		),
		offset: Type.Optional(
			Type.Integer({
				description: "Character offset for list/read/search (default 0)",
				minimum: 0,
			}),
		),
	},
	{ additionalProperties: false },
);
export type NotesParams = Immutable<Static<typeof notesParameters>>;
export function registerNotes(
	pi: ExtensionAPI,
	policy: (ctx: ExtensionContext) => PolicyContext,
	pages: PageAccess,
	store: NotesStore,
): void {
	const discovery = new NoteDiscovery();
	pi.registerTool({
		name: "notes",
		label: "Notes",
		...toolCards("notes"),
		description:
			"Durable task notes shared across Git worktrees and context resets; forks get private copies. Ops: list (newest first), read, search (case-insensitive), write (replace; empty clears), append (one record). list/search also cover other sessions' note scopes and show their selectors; pass scope to read, list, or search one of them. list/read/search are paged; continue with the returned offset. A read of a current note returns its file path.",
		promptSnippet: "save and recall durable state with private notes for forks",
		parameters: notesParameters,
		async execute(...[id, received, signal, , ctx]) {
			const params = withoutEmptyScope(received);
			if (
				(params.op === "write" || params.op === "append") &&
				params.path !== undefined &&
				isAbsolute(params.path)
			) {
				throw new Error(
					`notes ${params.op} cannot use absolute path ${JSON.stringify(params.path)}; use a relative path such as "task.md" (only read accepts absolute note paths).`,
				);
			}
			const session = await store.get(ctx);
			if (params.scope !== undefined && (params.op === "write" || params.op === "append")) {
				throw new Error(
					"scope is only valid for read/list/search; writes use this session’s notes scope.",
				);
			}
			const access: NotesAccess = {
				host: () => policy(ctx),
				pages,
				signal,
				call: store.call(id),
				discovery,
			};
			switch (params.op) {
				case "list":
					return listNotes(session, params, access);
				case "read":
					return params.path === "."
						? listNotes(session, params, access)
						: readNote(session, params, access);
				case "write":
					return writeNote(session, params, access);
				case "append":
					return appendNote(session, params, access);
				case "search":
					return searchNotes(session, params, access);
			}
		},
	});
}
