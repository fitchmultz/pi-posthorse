import { isAscii } from "node:buffer";
import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { matchesStat } from "./bounded-cache.ts";
import {
	MAX_NOTE_BYTES,
	MAX_PAGE_CHARS,
	errorCode,
	presentText,
	type EntryLike,
} from "./contracts.ts";
import { hasHiddenNoteSegment, ignoreMissingPath, isBinary, isHiddenNoteName } from "./files.ts";
import { excerptAround } from "./message-text.ts";
import { lowerCaseIndexOf } from "./text-boundaries.ts";
import { noteLookupKey, pathComparisonKey } from "./paths.ts";
import { sessionNoteTouches } from "./note-evidence.ts";
import { isHiddenResolvedTarget, type NoteFile } from "./note-inventory.ts";
import { fileDigest, fileIdentity, mapBatch, readManifest } from "./note-snapshots.ts";
import {
	bindingsOf,
	canonicalPath,
	forksDirectory,
	isCaseInsensitiveNotesRoot,
	isRootNoteFolder,
	noteOwnershipKey,
	noteRelative,
	safeCanonicalPath,
	sameCanonicalScope,
	sameScope,
	scopeDirectory,
	scopesOf,
	type ForkBinding,
	type NoteAddress,
	type NoteScope,
	type NoteSeed,
} from "./note-scopes.ts";
import type { SessionNotes } from "./note-store.ts";

export type DiscoveredNote = NoteFile & {
	readonly address: NoteAddress;
	readonly lineage: NoteAddress;
	readonly seed: NoteSeed | undefined;
	readonly copies: readonly NoteAddress[];
};
type ScopeInventory = { readonly scope: NoteScope; readonly manifest: ForkBinding | undefined };
type DiscoveryOptions = {
	readonly path?: string | undefined;
	readonly scope?: string | undefined;
	readonly signal: AbortSignal | undefined;
};
type ComparisonOptions = DiscoveryOptions & {
	readonly notice: (message: string) => void;
	readonly paths: Map<string, string>;
};
type DigestCache = {
	readonly digest: string;
	readonly revision: number;
};
function compareCodeUnits(left: string, right: string): number {
	if (left < right) {
		return -1;
	}
	return left > right ? 1 : 0;
}
function compareDiscoveredNotes(a: DiscoveredNote, b: DiscoveredNote): number {
	const mtime = b.mtimeMs - a.mtimeMs;
	if (mtime !== 0) {
		return mtime;
	}
	const pathOrder = compareCodeUnits(a.address.path, b.address.path);
	if (pathOrder !== 0) {
		return pathOrder;
	}
	const scopeOrder = compareCodeUnits(
		pathComparisonKey(scopeDirectory(a.address)),
		pathComparisonKey(scopeDirectory(b.address)),
	);
	return scopeOrder !== 0 ? scopeOrder : compareCodeUnits(a.path, b.path);
}
const UNSEARCHABLE_NOTE_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "ENXIO"]);
function ignoreUnsearchableNote(error: unknown): undefined {
	const code = errorCode(error);
	if (code === undefined || !UNSEARCHABLE_NOTE_CODES.has(code)) {
		throw error instanceof Error ? error : new Error(String(error));
	}
}
function manifestMatchesProjectRoot(
	manifestRoot: string,
	sessionRoot: string,
	paths: Map<string, string>,
): boolean {
	try {
		const same = sameCanonicalScope(
			{ root: manifestRoot, scope: "" },
			{ root: sessionRoot, scope: "" },
			paths,
		);
		if (!same) {
			// Reject manifests whose root cannot be canonicalized cleanly (e.g. symlink loops).
			canonicalPath(manifestRoot, paths);
		}
		return same;
	} catch {
		return false;
	}
}
type ForkCandidate = {
	readonly name: string;
	readonly isDirectory: boolean | undefined;
	readonly isFile: boolean;
};
function direntIsDirectory(entry: Dirent): boolean | undefined {
	if (entry.isDirectory()) {
		return true;
	}
	return entry.isFile() || entry.isSymbolicLink() ? false : undefined;
}
async function readForkCandidates(directory: string): Promise<readonly ForkCandidate[]> {
	try {
		const entries = await readdir(directory, { withFileTypes: true });
		return entries.map((entry) => ({
			name: entry.name,
			isDirectory: direntIsDirectory(entry),
			isFile: entry.isFile(),
		}));
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR") {
			throw error;
		}
		// If only one entry vanished during withFileTypes, plain readdir preserves healthy sibling forks.
		const names = await readdir(directory).catch(ignoreMissingPath);
		if (names === undefined) {
			return [];
		}
		return names.map((name) => ({ name, isDirectory: undefined, isFile: false }));
	}
}
async function projectScopes(
	session: SessionNotes,
	notice: (message: string) => void,
	signal?: AbortSignal,
): Promise<ScopeInventory[]> {
	const paths = new Map<string, string>();
	const scopes: ScopeInventory[] = [
		{ scope: { root: session.binding.root, scope: "" }, manifest: undefined },
	];
	const appendOwnBinding = () => {
		if (!scopes.some(({ scope }) => sameCanonicalScope(scope, session.binding, paths))) {
			scopes.push({
				scope: session.binding,
				manifest: session.binding.kind === "fork" ? session.binding : undefined,
			});
		}
	};
	const directory = forksDirectory(session.binding.root);
	let entries: readonly ForkCandidate[];
	try {
		entries = await readForkCandidates(directory);
	} catch (error) {
		signal?.throwIfAborted();
		notice(
			`Cross-session notes unavailable: ${error instanceof Error ? error.message : String(error)}`,
		);
		appendOwnBinding();
		return scopes;
	}
	const candidates = entries.filter(
		(entry) =>
			!entry.name.startsWith(".staging-") &&
			!isHiddenNoteName(entry.name) &&
			!(entry.isFile && entry.name === ".DS_Store"),
	);
	const manifests = await mapBatch(candidates, async (entry) => {
		const entryPath = join(directory, entry.name);
		let isDirectory = entry.isDirectory;
		if (isDirectory === undefined) {
			const info = await lstat(entryPath).catch(ignoreMissingPath);
			if (info === undefined) {
				return { entryPath, manifest: undefined, vanished: true };
			}
			if (info.isFile() && entry.name === ".DS_Store") {
				return { entryPath, manifest: undefined, vanished: true };
			}
			isDirectory = info.isDirectory();
		}
		if (!isDirectory) {
			const exists = (await lstat(entryPath).catch(ignoreMissingPath)) !== undefined;
			return { entryPath, manifest: undefined, vanished: !exists };
		}
		let manifest: ForkBinding | undefined;
		try {
			manifest = await readManifest(join(entryPath, "notes"), session.manifests);
		} catch {
			signal?.throwIfAborted();
			return { entryPath, manifest: undefined, vanished: false };
		}
		if (manifest === undefined) {
			const exists = (await lstat(entryPath).catch(ignoreMissingPath)) !== undefined;
			return { entryPath, manifest: undefined, vanished: !exists };
		}
		return { entryPath, manifest, vanished: false };
	});
	for (const { entryPath, manifest, vanished } of manifests) {
		if (vanished) {
			continue;
		}
		if (
			manifest === undefined ||
			!manifestMatchesProjectRoot(manifest.root, session.binding.root, paths)
		) {
			notice(`Not indexed: unmanaged or incomplete notes data at ${entryPath}.`);
			continue;
		}
		const normalizedScope: NoteScope = sameCanonicalScope(manifest, session.binding, paths)
			? session.binding
			: manifest;
		if (!scopes.some(({ scope }) => sameCanonicalScope(scope, normalizedScope, paths))) {
			scopes.push({ scope: normalizedScope, manifest });
		}
	}
	appendOwnBinding();
	return scopes;
}
function noteKey(address: NoteAddress, paths: Map<string, string>): string {
	const directory = scopeDirectory(address);
	try {
		const root = canonicalPath(address.root, paths);
		return JSON.stringify([
			pathComparisonKey(canonicalPath(directory, paths)),
			noteOwnershipKey(address.path, isCaseInsensitiveNotesRoot(root)),
		]);
	} catch {
		// A stale lineage location should not prevent listing the surviving copy.
		return JSON.stringify([pathComparisonKey(directory), noteLookupKey(address.path)]);
	}
}
export function noteReadTarget(address: NoteAddress): string {
	return JSON.stringify({ scope: scopeDirectory(address), path: address.path });
}
const COPIES = "; identical copies: ";
const TARGET_OVERHEAD = JSON.stringify({ scope: "", path: "" }).length;
function escapedLength(text: string): number {
	return /["\\\p{Cc}\p{Cs}]/u.test(text) ? JSON.stringify(text).length - 2 : text.length;
}
function targetLength(address: NoteAddress): number {
	return TARGET_OVERHEAD + escapedLength(scopeDirectory(address)) + escapedLength(address.path);
}
function noteMode(note: DiscoveredNote, session: SessionNotes): string {
	return sameCanonicalScope(note.address, session.binding) ? "current" : "read-only";
}
/** Exact UTF-16 length of the label without serializing all the off-page selectors. */
export function noteLabelLength(
	note: DiscoveredNote,
	session: SessionNotes,
	labeled: boolean,
): number {
	const length = note.address.path.length;
	if (!labeled) {
		return length;
	}
	const copies =
		note.copies.length === 0
			? 0
			: COPIES.length +
				note.copies.reduce((total, address) => total + targetLength(address) + 2, -2);
	return (
		length +
		" [; read ]".length +
		noteMode(note, session).length +
		targetLength(note.address) +
		copies
	);
}
export function noteLabel(note: DiscoveredNote, session: SessionNotes, labeled: boolean): string {
	if (!labeled) {
		return note.address.path;
	}
	const mode = noteMode(note, session);
	const copies =
		note.copies.length === 0 ? "" : COPIES + note.copies.map(noteReadTarget).join(", ");
	return `${note.address.path} [${mode}; read ${noteReadTarget(note.address)}${copies}]`;
}
type NoteSearchHits = {
	readonly rows: string[];
	readonly notices: readonly string[];
	readonly more: boolean;
	readonly skipped: number;
	readonly truncated: boolean;
};
// V8 can reject large escaped literals on the first RegExp.test call.
const MAX_ASCII_REGEX_QUERY = 2048;
/** Overlapping reads cut a full search of a 212,000-file notes tree from 39 s to 14 s. */
const SEARCH_BATCH = 16;
/** Search rescans up to the requested offset, so this also caps the matches one call keeps. */
export const SEARCH_OFFSET_LIMIT = 1_000_000;
/** Page ends stay below the offset limit so every continuation offset remains valid. */
const SEARCH_TEXT_LIMIT = SEARCH_OFFSET_LIMIT - 1;
function searchFilter(query: string) {
	const ascii =
		query.length <= MAX_ASCII_REGEX_QUERY && isAscii(Buffer.from(query))
			? new RegExp(RegExp.escape(query), "i")
			: undefined;
	return { lower: query.toLowerCase(), ascii };
}
type LineAction = "continue" | "stop";
function matchingMultiline(
	name: () => string,
	text: string,
	query: string,
	emit: (row: string) => LineAction,
): LineAction {
	const lower = text.toLowerCase();
	let line = 1;
	let lineEnd = lower.indexOf("\n");
	let original = 0;
	let folded = 0;
	let label: string | undefined;
	let match = lower.indexOf(query);
	while (match !== -1) {
		while (lineEnd !== -1 && lineEnd < match) {
			line++;
			lineEnd = lower.indexOf("\n", lineEnd + 1);
		}
		if (lower.length === text.length) {
			original = match;
		} else {
			// Unicode lowercase may expand a code point. Walk forward only once.
			while (folded < match) {
				const point = String.fromCodePoint(text.codePointAt(original) ?? 0);
				const next = folded + point.toLowerCase().length;
				if (next > match) {
					break;
				}
				folded = next;
				original += point.length;
			}
		}
		label ??= name();
		const excerpt = excerptAround(text, original, 50, 200).replaceAll("\n", "\\n");
		if (emit(`${label}:${line}: ${excerpt}`) === "stop") {
			return "stop";
		}
		// As for single-line searches, emit at most one hit per starting line.
		if (lineEnd === -1) {
			break;
		}
		match = lower.indexOf(query, lineEnd + 1);
	}
	return "continue";
}
/** One note's matching lines as `path:line: excerpt` rows. */
function matchingLines(
	name: () => string,
	bytes: Buffer,
	filter: ReturnType<typeof searchFilter>,
	emit: (row: string) => LineAction,
): LineAction {
	if (isBinary(bytes)) {
		return "continue";
	}
	const query = filter.lower;
	if (query.includes("\n")) {
		return matchingMultiline(name, bytes.toString("utf8"), query, emit);
	}
	let text: string;
	if (filter.ascii !== undefined && isAscii(bytes)) {
		text = bytes.toString("latin1");
		if (!filter.ascii.test(text)) {
			return "continue";
		}
	} else {
		// Even ASCII queries can match Unicode (İ or K) after lowercasing.
		text = bytes.toString("utf8");
		if (!text.toLowerCase().includes(query)) {
			return "continue";
		}
	}
	let label: string | undefined;
	let lineNumber = 0;
	let start = 0;
	for (;;) {
		const newline = text.indexOf("\n", start);
		const end = newline === -1 ? text.length : newline;
		const line = text.slice(start, end);
		lineNumber++;
		const match = lowerCaseIndexOf(line, query);
		if (match !== -1) {
			label ??= name();
			const trimmed = line.trim();
			const leading = line.length - line.trimStart().length;
			const excerptIndex = Math.min(trimmed.length, Math.max(0, match - leading));
			if (
				emit(`${label}:${lineNumber}: ${excerptAround(trimmed, excerptIndex, 50, 200)}`) ===
				"stop"
			) {
				return "stop";
			}
		}
		if (newline === -1) {
			return "continue";
		}
		start = newline + 1;
	}
}
type SearchState = {
	readonly rows: string[];
	length: number;
	pageRows: number;
	readonly offset: number;
	readonly maxRows: number;
	more: boolean;
	truncated: boolean;
};
function collectNoteHits(
	session: SessionNotes,
	labeled: boolean,
	note: DiscoveredNote,
	bytes: Buffer,
	filter: ReturnType<typeof searchFilter>,
	state: SearchState,
): "none" | "matches" | "stop" {
	let hits = 0;
	const action = matchingLines(
		() => noteLabel(note, session, labeled),
		bytes,
		filter,
		(row) => {
			const nextLength = state.length + row.length + 1;
			if (nextLength > SEARCH_TEXT_LIMIT) {
				state.truncated = true;
				state.more = true;
				return "stop";
			}
			state.rows.push(row);
			state.length = nextLength;
			hits++;
			if (state.length > state.offset) {
				state.pageRows++;
			}
			if (state.pageRows > state.maxRows || state.length > state.offset + MAX_PAGE_CHARS) {
				state.more = true;
				return "stop";
			}
			return "continue";
		},
	);
	if (action === "stop") {
		return "stop";
	}
	return hits === 0 ? "none" : "matches";
}
type SearchRead =
	| { readonly kind: "ok"; readonly bytes: Buffer }
	| { readonly kind: "oversized" }
	| { readonly kind: "skip" };
const SEARCH_READ_CHUNK = 64 * 1024;
const SEARCH_OPEN_FLAGS =
	constants.O_RDONLY |
	(process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
async function readBoundedSearchBytes(
	handle: FileHandle,
	size: number,
	signal: AbortSignal | undefined,
): Promise<SearchRead> {
	const chunks: Buffer[] = [];
	let total = 0;
	const bufferSize = Math.min(SEARCH_READ_CHUNK, Math.max(size + 1, 1024));
	while (total <= MAX_NOTE_BYTES) {
		signal?.throwIfAborted();
		const remaining = MAX_NOTE_BYTES + 1 - total;
		const chunk = Buffer.allocUnsafe(Math.min(bufferSize, remaining));
		const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
		if (bytesRead === 0) {
			break;
		}
		total += bytesRead;
		if (total > MAX_NOTE_BYTES) {
			return { kind: "oversized" };
		}
		chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
	}
	return {
		kind: "ok",
		bytes:
			chunks.length === 1 && chunks[0] !== undefined
				? chunks[0]
				: Buffer.concat(chunks, total),
	};
}
async function readSearchableNote(
	note: DiscoveredNote,
	signal: AbortSignal | undefined,
): Promise<SearchRead> {
	const targetPath = note.resolvedPath ?? note.path;
	const handle = await open(targetPath, SEARCH_OPEN_FLAGS).catch(ignoreUnsearchableNote);
	if (handle === undefined) {
		return { kind: "skip" };
	}
	try {
		signal?.throwIfAborted();
		const info = await handle.stat();
		if (!info.isFile() || info.dev !== note.dev || info.ino !== note.ino) {
			return { kind: "skip" };
		}
		if (info.size > MAX_NOTE_BYTES) {
			return { kind: "oversized" };
		}
		return await readBoundedSearchBytes(handle, info.size, signal);
	} catch (error) {
		signal?.throwIfAborted();
		ignoreUnsearchableNote(error);
		return { kind: "skip" };
	} finally {
		await handle.close().catch(() => {
			/* Preserve the search read outcome if closing fails. */
		});
	}
}
// Keep no note content. Discovery replaces these keys on any file/lineage change.
const lastMiss = new WeakMap<DiscoveredNote, string>();
/** Keep one extra match to prove the page has a continuation. */
export async function searchNoteInventory(
	session: SessionNotes,
	inventory: {
		readonly files: readonly DiscoveredNote[];
		readonly notices: readonly string[];
		readonly labeled: boolean;
	},
	query: string,
	options: { readonly offset: number; readonly maxRows: number },
	signal: AbortSignal | undefined,
): Promise<NoteSearchHits> {
	const notes = inventory.files;
	const filter = searchFilter(query);
	let skipped = notes.filter((note) => note.size > MAX_NOTE_BYTES).length;
	const state: SearchState = {
		rows: [],
		length: -1,
		pageRows: 0,
		offset: options.offset,
		maxRows: options.maxRows,
		more: false,
		truncated: false,
	};
	search: for (let start = 0; start < notes.length; start += SEARCH_BATCH) {
		// A batch of notes over 1 MiB reads nothing that would notice cancellation.
		signal?.throwIfAborted();
		// Batches keep note order, so a search stops within one batch of the page limit.
		const batch = await Promise.all(
			notes.slice(start, start + SEARCH_BATCH).map(async (note) => {
				if (note.size > MAX_NOTE_BYTES || lastMiss.get(note) === filter.lower) {
					return { note, result: { kind: "skip" } as const };
				}
				return { note, result: await readSearchableNote(note, signal) };
			}),
		);
		for (const { note, result } of batch) {
			signal?.throwIfAborted();
			if (result.kind === "oversized") {
				skipped++;
				continue;
			}
			if (result.kind === "skip") {
				continue;
			}
			const outcome = collectNoteHits(
				session,
				inventory.labeled,
				note,
				result.bytes,
				filter,
				state,
			);
			if (outcome === "none") {
				lastMiss.set(note, filter.lower);
			} else if (outcome === "stop") {
				break search;
			}
		}
	}
	return {
		rows: state.rows,
		notices: inventory.notices,
		more: state.more,
		skipped,
		truncated: state.truncated,
	};
}
async function readReference(
	session: SessionNotes,
	path: string,
	signal: AbortSignal | undefined,
	reference: NonNullable<ReturnType<SessionNotes["referenceResolver"]>>,
): Promise<DiscoveredNote | undefined> {
	if (hasHiddenNoteSegment(path)) {
		return;
	}
	const target = await session.access(path, { signal, reference });
	if (target.kind === "own") {
		return;
	}
	const resolved = await realpath(target.path).catch(ignoreUnsearchableNote);
	const targetScopeRoot = safeCanonicalPath(scopeDirectory(target.address));
	const targetCaseInsensitive = isCaseInsensitiveNotesRoot(target.address.root);
	if (
		resolved === undefined ||
		isHiddenResolvedTarget(resolved, targetScopeRoot, targetCaseInsensitive)
	) {
		return;
	}
	const info = await lstat(resolved).catch(ignoreMissingPath);
	if (info?.isFile() !== true) {
		return;
	}
	let seed: NoteSeed | undefined;
	if (target.address.scope !== "") {
		const manifest = await readManifest(scopeDirectory(target.address), session.manifests);
		if (manifest !== undefined) {
			const caseInsensitive = isCaseInsensitiveNotesRoot(target.address.root);
			const key = noteOwnershipKey(target.address.path, caseInsensitive);
			seed = manifest.seeds.find(
				(item) => noteOwnershipKey(item.path, caseInsensitive) === key,
			);
		}
	}
	return {
		...fileIdentity(info),
		path: target.path,
		...(resolved === target.path ? {} : { resolvedPath: resolved }),
		address: target.address,
		lineage: seed?.lineage ?? target.address,
		seed,
		copies: [],
	};
}
type ScopedFiles = { readonly inventory: ScopeInventory; readonly files: readonly NoteFile[] };
type LastListing = {
	readonly session: SessionNotes;
	readonly selectedScope: string | undefined;
	readonly groups: readonly ScopedFiles[];
	readonly files: readonly DiscoveredNote[];
};
function sameGroups(groups: readonly ScopedFiles[], previous: readonly ScopedFiles[]): boolean {
	return (
		groups.length === previous.length &&
		groups.every(({ inventory, files }, index) => {
			const prior = previous[index];
			return (
				prior !== undefined &&
				files === prior.files &&
				inventory.manifest === prior.inventory.manifest &&
				sameScope(inventory.scope, prior.inventory.scope)
			);
		})
	);
}

export class NoteDiscovery {
	readonly #records = new WeakMap<NoteFile, DiscoveredNote>();
	readonly #seeds = new WeakMap<ForkBinding, ReadonlyMap<string, NoteSeed>>();
	readonly #groups = new WeakMap<
		DiscoveredNote,
		{
			readonly members: readonly DiscoveredNote[];
			readonly selected: readonly DiscoveredNote[];
		}
	>();
	#scopedFiles({ inventory: { scope, manifest }, files }: ScopedFiles): DiscoveredNote[] {
		const caseInsensitive = isCaseInsensitiveNotesRoot(scope.root);
		const keyOf = (path: string) => noteOwnershipKey(path, caseInsensitive);
		let seeds = manifest === undefined ? undefined : this.#seeds.get(manifest);
		if (manifest !== undefined && seeds === undefined) {
			seeds = new Map(manifest.seeds.map((seed) => [keyOf(seed.path), seed]));
			this.#seeds.set(manifest, seeds);
		}
		const directory = scopeDirectory(scope);
		return files.map((file) => {
			const prior = this.#records.get(file);
			const path = prior?.address.path ?? relative(directory, file.path).replaceAll(sep, "/");
			const seed = seeds?.get(keyOf(path));
			// Adoption republishes the entire manifest, including unchanged seeds.
			if (
				prior !== undefined &&
				sameScope(prior.address, scope) &&
				(prior.seed === seed || isDeepStrictEqual(prior.seed, seed))
			) {
				return prior;
			}
			const address = { root: scope.root, scope: scope.scope, path };
			const note = { ...file, address, seed, lineage: seed?.lineage ?? address, copies: [] };
			this.#records.set(file, note);
			return note;
		});
	}
	#last: LastListing | undefined;
	#previous(
		session: SessionNotes,
		groups: readonly ScopedFiles[],
		selectedScope: string | undefined,
	) {
		const previous = this.#last;
		return previous?.session === session &&
			previous.selectedScope === selectedScope &&
			sameGroups(groups, previous.groups)
			? previous.files
			: undefined;
	}
	readonly #digests = new WeakMap<DiscoveredNote, DigestCache>();
	#knownDigest(note: DiscoveredNote, revision: number): string | undefined {
		const cached = this.#digests.get(note);
		if (cached?.revision === revision) {
			return cached.digest;
		}
		if (revision === 0 && note.seed !== undefined && matchesStat(note.seed.identity, note)) {
			return note.seed.digest;
		}
		return;
	}
	async #digest(
		note: DiscoveredNote,
		session: SessionNotes,
		signal: AbortSignal | undefined,
	): Promise<
		| { readonly kind: "digest"; readonly digest: string }
		| { readonly kind: "missing" }
		| { readonly kind: "unavailable"; readonly notice?: string | undefined }
	> {
		try {
			const revision = session.revision(note.path);
			const known = this.#knownDigest(note, revision);
			if (known !== undefined) {
				return { kind: "digest", digest: known };
			}
			const digest = await fileDigest(note.path, signal);
			if (!matchesStat(note, await stat(note.path))) {
				return { kind: "unavailable" };
			}
			this.#digests.set(note, { digest, revision });
			return { kind: "digest", digest };
		} catch (error) {
			signal?.throwIfAborted();
			if (errorCode(error) === "ENOENT") {
				return { kind: "missing" };
			}
			return {
				kind: "unavailable",
				notice: `Duplicate comparison unavailable for ${noteReadTarget(note.address)}: ${error instanceof Error ? error.message : String(error)}. Copies remain separate.`,
			};
		}
	}
	#assembleGroup(
		slot: {
			readonly first: DiscoveredNote;
			readonly group: readonly DiscoveredNote[];
			readonly preferred: readonly DiscoveredNote[];
		},
		outcomes: ReadonlyMap<
			DiscoveredNote,
			| { readonly kind: "digest"; readonly digest: string }
			| { readonly kind: "missing" }
			| { readonly kind: "unavailable"; readonly notice?: string | undefined }
		>,
		options: ComparisonOptions,
	): readonly DiscoveredNote[] {
		const collapsed: DiscoveredNote[] = [];
		const byDigest = new Map<string, number>();
		let allClean = true;
		for (const file of slot.preferred) {
			const outcome = outcomes.get(file);
			if (outcome === undefined || outcome.kind === "missing") {
				allClean = false;
				continue;
			}
			if (outcome.kind === "unavailable") {
				allClean = false;
				if (outcome.notice !== undefined) {
					options.notice(outcome.notice);
				}
				collapsed.push(file);
				continue;
			}
			const existingIndex = byDigest.get(outcome.digest);
			if (existingIndex === undefined) {
				byDigest.set(outcome.digest, collapsed.length);
				collapsed.push(file);
			} else {
				const previous = collapsed[existingIndex];
				if (previous !== undefined) {
					collapsed[existingIndex] = {
						...previous,
						copies: [...previous.copies, file.address],
					};
				}
			}
		}
		if (allClean) {
			this.#groups.set(slot.first, { members: slot.group, selected: collapsed });
		}
		return collapsed;
	}
	async #collapse(
		files: readonly DiscoveredNote[],
		session: SessionNotes,
		options: ComparisonOptions,
	): Promise<DiscoveredNote[]> {
		// Only a seed can give two distinct addresses the same lineage. Unrelated
		// paths keep their exact position in the stable, newest-first merge.
		const lineages = new Set<string>();
		for (const file of files) {
			if (file.seed !== undefined) {
				lineages.add(noteKey(file.lineage, options.paths));
			}
		}
		if (lineages.size === 0) {
			return files.slice();
		}
		const groups = Map.groupBy(files, (file) => {
			const key = noteKey(file.lineage, options.paths);
			return lineages.has(key) ? `${key}\0${file.size}` : file;
		});
		type PendingGroup = {
			readonly kind: "pending";
			readonly first: DiscoveredNote;
			readonly group: readonly DiscoveredNote[];
			readonly preferred: readonly DiscoveredNote[];
		};
		type Slot =
			| { readonly kind: "ready"; readonly files: readonly DiscoveredNote[] }
			| PendingGroup;
		const slots: Slot[] = [];
		const toDigest: DiscoveredNote[] = [];
		for (const group of groups.values()) {
			const first = group[0];
			if (group.length === 1 || first === undefined) {
				slots.push({ kind: "ready", files: group });
				continue;
			}
			const cached = this.#groups.get(first);
			if (
				cached !== undefined &&
				cached.members.length === group.length &&
				group.every((member, index) => cached.members[index] === member)
			) {
				slots.push({ kind: "ready", files: cached.selected });
				continue;
			}
			const preferred = group.toSorted(
				(a, b) =>
					Number(sameCanonicalScope(b.address, session.binding, options.paths)) -
					Number(sameCanonicalScope(a.address, session.binding, options.paths)),
			);
			slots.push({ kind: "pending", first, group, preferred });
			toDigest.push(...preferred);
		}
		const outcomes = new Map(
			await mapBatch(
				toDigest,
				async (file) => [file, await this.#digest(file, session, options.signal)] as const,
			),
		);
		const selected: DiscoveredNote[] = [];
		for (const slot of slots) {
			selected.push(
				...(slot.kind === "ready"
					? slot.files
					: this.#assembleGroup(slot, outcomes, options)),
			);
		}
		return selected;
	}
	async #references(
		session: SessionNotes,
		options: DiscoveryOptions,
		notice: (message: string) => void,
	): Promise<DiscoveredNote[]> {
		if (session.binding.kind !== "fork" || options.scope !== undefined) {
			return [];
		}
		const entries = session.entries;
		let sourceEntries: readonly EntryLike[];
		try {
			sourceEntries = await session.ancestorEntries(options.signal);
		} catch (error) {
			options.signal?.throwIfAborted();
			notice(
				`Ancestor note references unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
			return [];
		}
		const { touches } = sessionNoteTouches({
			branch: session.branch,
			allEntries: entries,
			projected: session.projection,
			retained: new Set(),
			directories: new Set(
				[...session.scopes, ...scopesOf(bindingsOf(sourceEntries))].map(scopeDirectory),
			),
		});
		const paths = new Set(touches.map((touch) => touch.notePath));
		const caseInsensitive = isCaseInsensitiveNotesRoot(session.binding.root);
		const requested = presentText(options.path);
		const folder =
			requested === undefined || isRootNoteFolder(requested)
				? undefined
				: noteRelative(requested, process.platform, caseInsensitive);
		const folderKey =
			folder === undefined ? undefined : noteOwnershipKey(folder, caseInsensitive);
		const candidates = [...paths].filter((path) => {
			if (folderKey === undefined) {
				return true;
			}
			const pathKey = noteOwnershipKey(path, caseInsensitive);
			return pathKey === folderKey || pathKey.startsWith(`${folderKey}/`);
		});
		if (candidates.length === 0) {
			return [];
		}
		const reference = session.referenceResolver(sourceEntries, entries);
		if (reference === undefined) {
			return [];
		}
		const resolved = await mapBatch(candidates, async (path) => {
			try {
				options.signal?.throwIfAborted();
				return {
					file: await readReference(session, path, options.signal, reference),
					failed: false,
				};
			} catch (error) {
				options.signal?.throwIfAborted();
				if (error instanceof Error && error.name === "AbortError") {
					throw error;
				}
				return { file: undefined, failed: true };
			}
		});
		const skipped = resolved.filter(({ failed }) => failed).length;
		if (skipped > 0) {
			notice(
				`Not indexed: ${skipped} unavailable ancestor note reference${skipped === 1 ? "" : "s"}.`,
			);
		}
		return resolved.flatMap(({ file }) => (file === undefined ? [] : [file]));
	}
	async list(
		session: SessionNotes,
		options: DiscoveryOptions,
	): Promise<{
		readonly directory: string;
		readonly files: readonly DiscoveredNote[];
		readonly notices: readonly string[];
		readonly labeled: boolean;
	}> {
		const notices: string[] = [];
		const notice = (text: string) => {
			notices.push(text);
		};
		const requestedScope = options.scope;
		const [scopes, references] = await Promise.all([
			requestedScope === undefined
				? projectScopes(session, notice, options.signal)
				: (async () => {
						const selected = await session.selectScopeInventory(requestedScope);
						return [{ scope: selected.scope, manifest: selected.manifest }];
					})(),
			this.#references(session, options, notice),
		]);
		const selectedScope = requestedScope === undefined ? undefined : scopes[0]?.scope;
		const directory =
			selectedScope === undefined ? session.directory : scopeDirectory(selectedScope);
		const scoped = await mapBatch(scopes, async (inventory) => {
			const scopeNotices: string[] = [];
			const files = await session.inventory.under(inventory.scope, options.path, {
				signal: options.signal,
				notice: (text) => scopeNotices.push(text),
			});
			return { inventory, files, scopeNotices };
		});
		const paths = new Map<string, string>();
		const labeled =
			scopes.length > 1 ||
			scopes.some(({ scope }) => !sameCanonicalScope(scope, session.binding, paths));
		notices.push(...scoped.flatMap((group) => group.scopeNotices));
		// Never memoize transient notices, including failures from duplicate comparisons.
		const cacheable = () => references.length === 0 && notices.length === 0;
		const previous = cacheable() ? this.#previous(session, scoped, requestedScope) : undefined;
		if (previous !== undefined) {
			return { directory, files: previous, notices, labeled };
		}
		const files = scoped.flatMap((group) => this.#scopedFiles(group));
		if (references.length > 0) {
			const keys = new Set(files.map((file) => noteKey(file.address, paths)));
			for (const reference of references) {
				const key = noteKey(reference.address, paths);
				if (!keys.has(key)) {
					files.push(reference);
					keys.add(key);
				}
			}
		}
		const selected =
			options.scope === undefined
				? await this.#collapse(files, session, { ...options, notice, paths })
				: files;
		selected.sort(compareDiscoveredNotes);
		if (cacheable()) {
			this.#last = {
				session,
				selectedScope: requestedScope,
				groups: scoped,
				files: selected,
			};
		}
		return { directory, files: selected, notices, labeled };
	}
}
