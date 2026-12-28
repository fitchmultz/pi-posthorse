import { isAscii } from "node:buffer";
import { hash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	readlinkSync,
	statSync,
} from "node:fs";
import { readFile, readdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative as relativeTo, sep } from "node:path";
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
	DEFAULT_SEARCH_LIMIT,
	MAX_PAGE_CHARS,
	errorCode,
	isRecord,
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
import {
	APPEND_METADATA_PREFIX,
	ignoreMissingPath,
	isAppendMetadataName,
	isBinary,
	publishFile,
	readNoteWindow,
} from "./files.ts";
import { canonicalPath, notePath, noteRelative, scopeDirectory } from "./note-scopes.ts";
import { withPublicationClaim } from "./note-snapshots.ts";
import { noteLookupKey } from "./paths.ts";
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
// V8 can reject large escaped literals on the first RegExp.test call.
const MAX_ASCII_REGEX_QUERY = 2048;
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
function checkUserNote(path: string, canonicalTarget = canonicalPath(path)): void {
	if (isAppendMetadataName(basename(path)) || isAppendMetadataName(basename(canonicalTarget))) {
		throw new Error(
			"This path is reserved for Posthorse append metadata. Use a different note path.",
		);
	}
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
	checkUserNote(path);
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
type MutationIdentity = {
	readonly op: "write" | "append";
	readonly relativePath: string;
	readonly contentHash: string;
};
type KeyedMutation = {
	readonly idempotencyKey: string;
	readonly identity: MutationIdentity;
	readonly files: ReturnType<typeof mutationFiles>;
};
type NoteMutation = {
	readonly session: SessionNotes;
	readonly access: NotesAccess;
	readonly relative: string;
	readonly path: string;
	readonly canonicalTarget: string;
	readonly targetHash: string;
	readonly op: "write" | "append";
	readonly content: string;
	readonly keyed: KeyedMutation | undefined;
};

function mutationTarget(session: SessionNotes, relative: string) {
	// Keep the requested spelling for receipts, but serialize and recover by physical target.
	// Reuse notePath's resolution of symlinks and existing ancestors of missing notes.
	const paths = new Map<string, string>();
	const path = notePath(session.binding, relative, paths);
	const original = canonicalPath(path, paths);
	let canonicalTarget = original;
	// realpath stops at a missing destination. Follow dangling links before creation
	// so the first mutation uses the same claim as every subsequent mutation.
	for (
		let hops = 0;
		lstatSync(canonicalTarget, { throwIfNoEntry: false })?.isSymbolicLink() === true;
		hops++
	) {
		if (hops >= 16) {
			throw Object.assign(new Error(`Too many symbolic links: ${path}`), { code: "ELOOP" });
		}
		const link = readlinkSync(canonicalTarget);
		canonicalTarget = canonicalPath(
			isAbsolute(link) ? link : `${dirname(canonicalTarget)}${sep}${link}`,
			paths,
		);
	}
	if (canonicalTarget !== original) {
		// Reapply notePath's private-fork and managed-directory checks to the destination
		// that realpath could not resolve before the first write.
		paths.set(path, canonicalTarget);
		notePath(session.binding, relative, paths);
	}
	const target = relativeTo(canonicalPath(session.directory, paths), canonicalTarget);
	const key = noteLookupKey(target.replaceAll(sep, "/"));
	const targetHash = hash(
		"sha256",
		process.platform === "darwin" ? key.toLowerCase() : key,
	).slice(0, 16);
	return { path, canonicalTarget, targetHash };
}
function intentPrefix(targetHash: string): string {
	return APPEND_METADATA_PREFIX + "intent-" + targetHash + "-";
}
function mutationFiles(directory: string, targetHash: string, idempotencyKey: string) {
	const key = hash("sha256", idempotencyKey);
	return {
		claim: join(directory, APPEND_METADATA_PREFIX + "key-" + key),
		intent: join(directory, intentPrefix(targetHash) + key + ".json"),
		receipt: join(directory, APPEND_METADATA_PREFIX + "receipt-" + key + ".json"),
		suffix: key + ".json",
	};
}
async function readAppendMetadata(
	path: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
	if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
		throw new Error("Cannot use a symbolic link for Posthorse append metadata: " + path);
	}
	const text = await readFile(path, "utf8").catch(ignoreMissingPath);
	if (text === undefined) {
		return;
	}
	const value: unknown = JSON.parse(text);
	if (!isRecord(value)) {
		throw new Error("Invalid Posthorse append metadata at " + path);
	}
	return value;
}
class IdempotencyConflict extends Error {
	constructor() {
		super(
			"Idempotency key conflict: use the original path, operation, and content, or choose a new key.",
		);
	}
}
function readIdentity(value: Readonly<Record<string, unknown>>): MutationIdentity {
	const { op, relativePath, contentHash } = value;
	if (
		(op !== "append" && op !== "write") ||
		typeof relativePath !== "string" ||
		typeof contentHash !== "string" ||
		!/^[\da-f]{64}$/u.test(contentHash)
	) {
		throw new Error("Invalid Posthorse mutation identity.");
	}
	return { op, relativePath, contentHash };
}
function checkIdentity(left: MutationIdentity, right: MutationIdentity) {
	if (
		left.op !== right.op ||
		left.relativePath !== right.relativePath ||
		left.contentHash !== right.contentHash
	) {
		throw new IdempotencyConflict();
	}
}
type MutationReceipt = MutationIdentity &
	(
		| { readonly status: "committed"; readonly appliedAt: number }
		| { readonly status: "conflict"; readonly message: string }
	);
async function readReceipt(
	path: string,
	expected: MutationIdentity,
): Promise<MutationReceipt | undefined> {
	const receipt = await readAppendMetadata(path);
	if (receipt === undefined) {
		return;
	}
	const identity = readIdentity(receipt);
	checkIdentity(identity, expected);
	const { status, appliedAt, message } = receipt;
	if (status === "committed" && typeof appliedAt === "number") {
		return { ...identity, status, appliedAt };
	}
	if (status === "conflict" && typeof message === "string") {
		return { ...identity, status, message };
	}
	throw new Error("Invalid Posthorse mutation receipt at " + path);
}
async function settleMutation(files: ReturnType<typeof mutationFiles>, receipt: MutationReceipt) {
	// Finish the receipt even when cancellation arrives after the mutation.
	await publishFile(files.receipt, JSON.stringify(receipt));
	await unlink(files.intent);
}
function commitMutation({ files, identity }: KeyedMutation) {
	return settleMutation(files, {
		...identity,
		status: "committed",
		appliedAt: Date.now(),
	});
}

function sameMutationTarget(recorded: string, current: string): boolean {
	if (recorded === current) {
		return true;
	}
	const options = { bigint: true, throwIfNoEntry: false } as const;
	const left = statSync(recorded, options);
	const right = statSync(current, options);
	return (
		left !== undefined &&
		right !== undefined &&
		left.dev === right.dev &&
		left.ino === right.ino
	);
}

/** Settle an interrupted mutation before another one can make its bytes ambiguous. */
async function recoverMutation(request: NoteMutation, path: string) {
	const intent = await readAppendMetadata(path);
	if (typeof intent?.idempotencyKey !== "string" || typeof intent.canonicalTarget !== "string") {
		throw new Error("Invalid Posthorse mutation intent at " + path);
	}
	// Case-folded claim names can also collide on a case-sensitive macOS volume.
	if (!sameMutationTarget(intent.canonicalTarget, request.canonicalTarget)) {
		if (request.keyed?.files.intent === path) {
			throw new IdempotencyConflict();
		}
		return;
	}
	const identity = readIdentity(intent);
	const relative = identity.relativePath;
	// The original spelling may be a removed or retargeted alias. Inspect the locked target.
	const files = mutationFiles(
		request.session.directory,
		request.targetHash,
		intent.idempotencyKey,
	);
	if (files.intent !== path) {
		throw new Error("Mismatched Posthorse mutation intent at " + path);
	}
	if (await readReceipt(files.receipt, identity)) {
		await unlink(path);
		return;
	}
	const bytes = await readFile(request.canonicalTarget, {
		signal: request.access.signal,
	}).catch(ignoreMissingPath);
	const digest = bytes === undefined ? null : hash("sha256", bytes);
	if (digest !== null && digest === intent.postDigest) {
		await commitMutation({ files, identity, idempotencyKey: intent.idempotencyKey });
		return;
	}
	if (digest === intent.preDigest) {
		if (request.keyed?.files.intent === path) {
			checkIdentity(identity, request.keyed.identity);
		}
		await unlink(path);
		return;
	}
	await settleMutation(files, {
		...identity,
		status: "conflict",
		message: `Mutation conflict: ${relative} changed during an interrupted ${identity.op}. Read the note and use a new key only if the change is missing.`,
	});
}
async function recoverMutations(request: NoteMutation) {
	const { session, targetHash, keyed } = request;
	const prefix = intentPrefix(targetHash);
	for (const name of await readdir(session.directory)) {
		if (name.startsWith(prefix) && name.endsWith(".json")) {
			await recoverMutation(request, join(session.directory, name));
		} else if (
			keyed !== undefined &&
			name.startsWith(APPEND_METADATA_PREFIX + "intent-") &&
			name.endsWith(keyed.files.suffix)
		) {
			throw new IdempotencyConflict();
		}
	}
}
async function stageMutation(
	request: NoteMutation,
	{ files, identity, idempotencyKey }: KeyedMutation,
) {
	const { path, access, op, content } = request;
	const current = await readFile(path, { signal: access.signal }).catch(ignoreMissingPath);
	const needsSeparator =
		op === "append" && current !== undefined && current.length > 0 && current.at(-1) !== 10;
	const chunk = needsSeparator ? "\n" + content : content;
	const bytes = Buffer.from(chunk, "utf8");
	const pending = {
		...identity,
		idempotencyKey,
		canonicalTarget: request.canonicalTarget,
		preDigest: current === undefined ? null : hash("sha256", current),
		postDigest: hash(
			"sha256",
			op === "append" && current !== undefined ? Buffer.concat([current, bytes]) : bytes,
		),
	};
	await publishFile(files.intent, JSON.stringify(pending), access.signal);
	access.signal?.throwIfAborted();
	return chunk;
}
async function publishMutation(request: NoteMutation) {
	const { session, path, relative, access, keyed, op, content } = request;
	await recoverMutations(request);
	access.signal?.throwIfAborted();
	if (keyed !== undefined) {
		const receipt = await readReceipt(keyed.files.receipt, keyed.identity);
		if (receipt?.status === "conflict") {
			throw new Error(receipt.message);
		}
		if (receipt !== undefined) {
			return;
		}
	}
	if (op === "append") {
		await session.adopt(relative, access.call);
		access.signal?.throwIfAborted();
	}
	await session.prepareWrite();
	mkdirSync(dirname(path), { recursive: true });
	let chunk = content;
	if (keyed !== undefined) {
		chunk = await stageMutation(request, keyed);
	} else if (op === "append") {
		// A racing unterminated external write can introduce an extra blank separator.
		chunk = appendSeparator(path) + chunk;
	}
	if (op === "write") {
		await publishFile(path, chunk, access.signal);
	} else {
		appendFileSync(path, chunk, "utf8");
	}
	if (keyed !== undefined) {
		await commitMutation(keyed);
	}
	const { root, scope } = session.binding;
	session.record(
		[{ root, scope, path: relative, kind: content === "" ? "clear" : "write" }],
		access.call,
	);
}
async function withMutationClaim(claim: string, publish: () => Promise<void>) {
	const acquired = await withPublicationClaim(claim, publish);
	if (!acquired) {
		throw new Error(`Could not acquire note mutation claim: ${claim}`);
	}
}
async function mutateNote(request: NoteMutation) {
	const { session, path, targetHash, access } = request;
	checkUserNote(path, request.canonicalTarget);
	const claim = join(session.directory, APPEND_METADATA_PREFIX + "claim-" + targetHash);
	await withFileMutationQueue(path, async () => {
		access.signal?.throwIfAborted();
		mkdirSync(session.directory, { recursive: true });
		// Always acquire the path first, then the key. Recovery never takes a second path.
		await withMutationClaim(claim, async () => {
			if (request.keyed === undefined) {
				await publishMutation(request);
				return;
			}
			// The same key can race on different paths, each with its own path claim.
			await withMutationClaim(request.keyed.files.claim, () => publishMutation(request));
		});
	});
}
async function changeNote(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
	op: "append" | "write",
): Promise<TextResult & { isError?: boolean }> {
	const relative = noteRelative(requireNotePath(params));
	const content = op === "append" ? requireValue(params.content, "content", op) : params.content;
	if (content === undefined) {
		throw new Error('"content" is required for op "write" (use "" to clear a note).');
	}
	const target = mutationTarget(session, relative);
	const { path, targetHash } = target;
	const { idempotencyKey } = params;
	try {
		await mutateNote({
			session,
			access,
			relative,
			...target,
			op,
			content: op === "append" ? content.replace(/\n?$/, "\n") : content,
			keyed:
				idempotencyKey === undefined
					? undefined
					: {
							idempotencyKey,
							files: mutationFiles(session.directory, targetHash, idempotencyKey),
							identity: {
								op,
								relativePath: relative,
								contentHash: hash("sha256", JSON.stringify([op, content])),
							},
						},
		});
	} catch (error) {
		if (error instanceof IdempotencyConflict) {
			return { ...textResult(error.message), isError: true };
		}
		throw error;
	}
	return op === "append"
		? textResult(noteAppendReceipt(path), [], { kind: "note-append" })
		: textResult(noteWriteReceipt(path), [], { kind: "note-write" });
}
function searchFilter(query: string) {
	const ascii =
		query.length <= MAX_ASCII_REGEX_QUERY && isAscii(Buffer.from(query))
			? new RegExp(RegExp.escape(query), "i")
			: undefined;
	return { lower: query.toLowerCase(), ascii };
}
/** One note's matching lines as `path:line: excerpt` rows. */
function matchingLines(
	name: () => string,
	bytes: Buffer,
	filter: ReturnType<typeof searchFilter>,
): string[] {
	if (isBinary(bytes)) {
		return [];
	}
	const query = filter.lower;
	let text: string;
	if (filter.ascii !== undefined && isAscii(bytes)) {
		text = bytes.toString("latin1");
		if (!filter.ascii.test(text)) {
			return [];
		}
	} else {
		// Even ASCII queries can match Unicode (İ or K) after lowercasing.
		text = bytes.toString("utf8");
		if (!text.toLowerCase().includes(query)) {
			return [];
		}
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
				const bytes = await readFile(note.path, { signal }).catch(ignoreMissingPath);
				if (bytes === undefined) {
					return [];
				}
				const hits = matchingLines(
					() => noteLabel(note, session, inventory.labeled),
					bytes,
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
	const maxRows = params.limit ?? DEFAULT_SEARCH_LIMIT;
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
		idempotencyKey: Type.Optional(
			Type.String({
				description:
					"Write or append: reuse a key only to retry the exact same path, operation, and content.",
				minLength: 1,
			}),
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
				case "append":
					return changeNote(session, params, access, params.op);
				case "search":
					return searchNotes(session, params, access);
			}
		},
	});
}
