import { isAscii } from "node:buffer";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { matchesStat } from "./bounded-cache.ts";
import { MAX_NOTE_BYTES, MAX_PAGE_CHARS, presentText, type EntryLike } from "./core-contracts.ts";
import { ignoreMissingPath, isBinary, isHiddenNoteName } from "./files.ts";
import { excerptAround } from "./message-text.ts";
import { lowerCaseIndexOf } from "./text-boundaries.ts";
import { noteLookupKey, pathComparisonKey, samePath } from "./paths.ts";
import { sessionNoteTouches } from "./note-evidence.ts";
import { MAX_CACHED_SCOPES, type NoteFile } from "./note-inventory.ts";
import { fileDigest, fileIdentity, mapBatch, readManifest } from "./note-snapshots.ts";
import {
	bindingsOf,
	canonicalPath,
	forksDirectory,
	isCaseInsensitiveNotesRoot,
	noteOwnershipKey,
	noteRelative,
	sameScope,
	scopeDirectory,
	scopesOf,
	type ForkBinding,
	type NoteAddress,
	type NoteScope,
	type NoteSeed,
} from "./note-scopes.ts";
import { MAX_CACHED_MANIFESTS, type SessionNotes } from "./note-store.ts";

export type DiscoveredNote = NoteFile & {
	readonly address: NoteAddress;
	readonly lineage: NoteAddress;
	readonly seed: NoteSeed | undefined;
	readonly copies: readonly NoteAddress[];
};
type ScopeInventory = {
	readonly scope: NoteScope;
	readonly manifest: ForkBinding | undefined;
	readonly cacheWrite?: boolean | undefined;
};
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
/**
 * Keep the root scope plus the newest/active front forks resident and reserve a small headroom
 * slice for direct scope lookups, so enumerating an unbounded tail never evicts the working set.
 */
const SCAN_RESIDENT_FORK_LIMIT = Math.min(MAX_CACHED_MANIFESTS, MAX_CACHED_SCOPES) - 9;

function sameRootForkDirName(scope: NoteScope | null, root: string): string | undefined {
	if (scope === null || scope.scope === "") {
		return undefined;
	}
	if (!samePath(scope.root, root)) {
		try {
			if (!samePath(canonicalPath(scope.root), canonicalPath(root))) {
				return undefined;
			}
		} catch {
			return undefined;
		}
	}
	return basename(dirname(scopeDirectory(scope)));
}
function pinnedForkOrder(session: SessionNotes): ReadonlyMap<string, number> {
	const pinned = new Map<string, number>();
	const current = sameRootForkDirName(session.binding, session.binding.root);
	if (current !== undefined) {
		pinned.set(current, 0);
	}
	if (session.binding.kind === "fork") {
		const parent = sameRootForkDirName(session.binding.source, session.binding.root);
		if (parent !== undefined && !pinned.has(parent)) {
			pinned.set(parent, 1);
		}
	}
	return pinned;
}
function orderForkEntries<T extends { readonly name: string }>(
	entries: readonly T[],
	pinned: ReadonlyMap<string, number>,
): T[] {
	return entries.toSorted((left, right) => {
		const leftRank = pinned.get(left.name);
		const rightRank = pinned.get(right.name);
		if (leftRank !== undefined || rightRank !== undefined) {
			return (leftRank ?? Number.POSITIVE_INFINITY) - (rightRank ?? Number.POSITIVE_INFINITY);
		}
		return right.name.localeCompare(left.name);
	});
}
async function projectScopes(
	session: SessionNotes,
	notice: (message: string) => void,
): Promise<ScopeInventory[]> {
	const scopes: ScopeInventory[] = [
		{
			scope: { root: session.binding.root, scope: "" },
			manifest: undefined,
			cacheWrite: true,
		},
	];
	const directory = forksDirectory(session.binding.root);
	const entries =
		(await readdir(directory, { withFileTypes: true }).catch(ignoreMissingPath)) ?? [];
	const candidates = orderForkEntries(
		entries.filter(
			(entry) =>
				!entry.name.startsWith(".staging-") &&
				!(entry.isFile() && entry.name === ".DS_Store"),
		),
		pinnedForkOrder(session),
	);
	const manifests = await mapBatch(
		candidates.map((entry, index) => ({ entry, cacheWrite: index < SCAN_RESIDENT_FORK_LIMIT })),
		async ({ entry, cacheWrite }) => ({
			entry,
			manifest: entry.isDirectory()
				? await readManifest(join(directory, entry.name, "notes"), session.manifests, {
						cacheWrite,
					})
				: undefined,
		}),
	);
	let cachedForks = 0;
	for (const { entry, manifest } of manifests) {
		const path = join(directory, entry.name);
		if (
			manifest === undefined ||
			(!samePath(manifest.root, session.binding.root) &&
				!samePath(canonicalPath(manifest.root), canonicalPath(session.binding.root)))
		) {
			notice(`Not indexed: unmanaged or incomplete notes data at ${path}.`);
		} else {
			const cacheWrite = cachedForks < SCAN_RESIDENT_FORK_LIMIT;
			cachedForks += 1;
			scopes.push({ scope: manifest, manifest, cacheWrite });
		}
	}
	if (!scopes.some(({ scope }) => sameScope(scope, session.binding))) {
		scopes.push({
			scope: session.binding,
			manifest: session.binding.kind === "fork" ? session.binding : undefined,
			cacheWrite: true,
		});
	}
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
	return sameScope(note.address, session.binding) ? "current" : "read-only";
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
	matched?: (path: string) => void,
): Promise<NoteSearchHits> {
	const notes = inventory.files;
	const filter = searchFilter(query);
	const skipped = notes.filter((note) => note.size > MAX_NOTE_BYTES).length;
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
					return { note, bytes: undefined };
				}
				const bytes = await readFile(note.path, { signal }).catch(ignoreMissingPath);
				return { note, bytes };
			}),
		);
		for (const { note, bytes } of batch) {
			signal?.throwIfAborted();
			if (bytes === undefined) {
				continue;
			}
			const previousCount = state.rows.length;
			const outcome = collectNoteHits(session, inventory.labeled, note, bytes, filter, state);
			if (state.rows.length > previousCount) {
				matched?.(note.path);
			}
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
	if (isHiddenNoteName(basename(path))) {
		return;
	}
	const target = await session.access(path, { signal, reference });
	if (target.kind === "own" || isHiddenNoteName(basename(canonicalPath(target.path)))) {
		return;
	}
	const info = await stat(target.path).catch(ignoreMissingPath);
	if (info?.isFile() !== true) {
		return;
	}
	return {
		...fileIdentity(info),
		path: target.path,
		address: target.address,
		lineage: target.address,
		seed: undefined,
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

/** True only when every scope reachable from binding.source is already in the indexed scope set. */
function isCoveredByIndexedScopes(
	binding: ForkBinding,
	scopes: readonly ScopeInventory[],
): boolean {
	const visited = new Set<string>();
	let current: NoteScope | null = binding.source;
	while (current !== null) {
		const scope = current;
		const match = scopes.find((entry) => sameScope(entry.scope, scope));
		if (match === undefined) {
			return false;
		}
		if (scope.scope === "") {
			return true;
		}
		const key = pathComparisonKey(scopeDirectory(scope));
		if (visited.has(key)) {
			return false;
		}
		visited.add(key);
		if (match.manifest === undefined) {
			return false;
		}
		current = match.manifest.source;
	}
	return true;
}
class AncestorReferenceUnavailable extends Error {}

async function resolveManifestChain(
	binding: ForkBinding,
	scopes: readonly ScopeInventory[],
	session: SessionNotes,
	signal?: AbortSignal,
): Promise<{ readonly complete: boolean; readonly scopes: readonly NoteScope[] }> {
	const discovered: NoteScope[] = [];
	const visited = new Set<string>();
	let current: NoteScope | null = binding.source;
	while (current !== null) {
		signal?.throwIfAborted();
		const scope = current;
		discovered.push(scope);
		if (scope.scope === "") {
			return { complete: true, scopes: discovered };
		}
		const key = pathComparisonKey(scopeDirectory(scope));
		if (visited.has(key)) {
			return { complete: false, scopes: discovered };
		}
		visited.add(key);
		const match = scopes.find((entry) => sameScope(entry.scope, scope));
		let manifest = match?.manifest;
		if (manifest === undefined) {
			try {
				manifest = await readManifest(scopeDirectory(scope), session.manifests);
			} catch {
				signal?.throwIfAborted();
				return { complete: false, scopes: discovered };
			}
		}
		if (manifest === undefined) {
			return { complete: false, scopes: discovered };
		}
		current = manifest.source;
	}
	return { complete: true, scopes: discovered };
}
async function loadReferenceSourceEntries(
	session: SessionNotes,
	signal: AbortSignal | undefined,
	notice: (message: string) => void,
): Promise<
	| { readonly ok: true; readonly entries?: readonly EntryLike[] | undefined }
	| { readonly ok: false }
> {
	if (
		session.binding.kind !== "fork" ||
		session.binding.source === null ||
		session.binding.source.scope === ""
	) {
		return { ok: true };
	}
	try {
		return { ok: true, entries: await session.ancestorEntries(signal) };
	} catch (error) {
		signal?.throwIfAborted();
		notice(
			`Ancestor note references unavailable: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { ok: false };
	}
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
		options: ComparisonOptions,
	): Promise<string | undefined> {
		const { signal } = options;
		const revision = session.revision(note.path);
		const known = this.#knownDigest(note, revision);
		if (known !== undefined) {
			return known;
		}
		try {
			const digest = await fileDigest(note.path, signal);
			if (!matchesStat(note, await stat(note.path))) {
				return;
			}
			this.#digests.set(note, { digest, revision });
			return digest;
		} catch (error) {
			signal?.throwIfAborted();
			options.notice(
				`Duplicate comparison unavailable for ${noteReadTarget(note.address)}: ${error instanceof Error ? error.message : String(error)}. Copies remain separate.`,
			);
			return;
		}
	}
	async #compare(
		group: readonly DiscoveredNote[],
		first: DiscoveredNote,
		session: SessionNotes,
		options: ComparisonOptions,
	) {
		const matches = new Map<string, DiscoveredNote>();
		const preferred = group.toSorted(
			(a, b) =>
				Number(sameScope(b.address, session.binding)) -
				Number(sameScope(a.address, session.binding)),
		);
		const results = await mapBatch(preferred, async (file) => {
			const fileNotices: string[] = [];
			const digest = await this.#digest(file, session, {
				...options,
				notice: (text) => {
					fileNotices.push(text);
				},
			});
			return { file, digest, fileNotices };
		});
		for (const { file, digest, fileNotices } of results) {
			fileNotices.forEach(options.notice);
			// Only same-lineage, same-size candidates need content comparison.
			const previous = digest === undefined ? undefined : matches.get(digest);
			if (previous === undefined || digest === undefined) {
				matches.set(digest ?? noteKey(file.address, options.paths), file);
			} else {
				matches.set(digest, {
					...previous,
					copies: [...previous.copies, file.address],
				});
			}
		}
		const collapsed = [...matches.values()];
		if (
			results.every(
				({ digest, fileNotices }) => digest !== undefined && fileNotices.length === 0,
			)
		) {
			this.#groups.set(first, { members: group, selected: collapsed });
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
		const selected: DiscoveredNote[] = [];
		for (const group of groups.values()) {
			const first = group[0];
			if (group.length === 1 || first === undefined) {
				selected.push(...group);
				continue;
			}
			const cached = this.#groups.get(first);
			if (
				cached !== undefined &&
				cached.members.length === group.length &&
				group.every((member, index) => cached.members[index] === member)
			) {
				selected.push(...cached.selected);
				continue;
			}
			selected.push(...(await this.#compare(group, first, session, options)));
		}
		return selected;
	}
	async #references(
		session: SessionNotes,
		options: DiscoveryOptions,
		scopes: readonly ScopeInventory[],
		notice: (message: string) => void,
	): Promise<DiscoveredNote[]> {
		if (
			session.binding.kind !== "fork" ||
			session.binding.source === null ||
			options.scope !== undefined ||
			isCoveredByIndexedScopes(session.binding, scopes)
		) {
			return [];
		}
		const entries = session.entries;
		const chain = await resolveManifestChain(session.binding, scopes, session, options.signal);
		let sourceEntries: readonly EntryLike[] | undefined;
		if (!chain.complete) {
			const loaded = await loadReferenceSourceEntries(session, options.signal, notice);
			if (!loaded.ok) {
				return [];
			}
			sourceEntries = loaded.entries;
		}
		const { touches } = sessionNoteTouches({
			branch: session.branch,
			allEntries: entries,
			projected: session.projection,
			retained: new Set(),
			directories: new Set(
				[
					...session.scopes,
					...chain.scopes,
					...(sourceEntries === undefined ? [] : scopesOf(bindingsOf(sourceEntries))),
				].map(scopeDirectory),
			),
		});
		const paths = new Set(touches.map((touch) => touch.notePath));
		const requested = presentText(options.path);
		const folder =
			requested === undefined || requested === "." ? undefined : noteRelative(requested);
		const candidates = [...paths].filter(
			(path) => folder === undefined || path === folder || path.startsWith(`${folder}/`),
		);
		if (candidates.length === 0) {
			return [];
		}
		let ancestorNoticeEmitted = false;
		const reference = session.referenceResolver({
			ancestorEntries: sourceEntries,
			currentEntries: entries,
			signal: options.signal,
			loadAncestorEntries:
				sourceEntries !== undefined
					? undefined
					: async (): Promise<readonly EntryLike[]> => {
							try {
								return await session.ancestorEntries(options.signal);
							} catch (error) {
								options.signal?.throwIfAborted();
								if (!ancestorNoticeEmitted) {
									ancestorNoticeEmitted = true;
									notice(
										`Ancestor note references unavailable: ${error instanceof Error ? error.message : String(error)}`,
									);
								}
								throw new AncestorReferenceUnavailable("ancestor unavailable", {
									cause: error,
								});
							}
						},
		});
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
				if (error instanceof AncestorReferenceUnavailable) {
					return { file: undefined, failed: false };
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
		const scopes: readonly ScopeInventory[] =
			requestedScope === undefined
				? await projectScopes(session, notice)
				: [await session.selectScopeInventory(requestedScope)];
		const selectedScope = requestedScope === undefined ? undefined : scopes[0]?.scope;
		const directory =
			selectedScope === undefined ? session.directory : scopeDirectory(selectedScope);
		const [scoped, references] = await Promise.all([
			mapBatch(scopes, async (inventory) => {
				const scopeNotices: string[] = [];
				const files = await session.inventory.under(inventory.scope, options.path, {
					signal: options.signal,
					notice: (text) => scopeNotices.push(text),
					cacheWrite: inventory.cacheWrite,
				});
				return { inventory, files, scopeNotices };
			}),
			this.#references(session, options, scopes, notice),
		]);
		const labeled =
			scopes.length > 1 || scopes.some(({ scope }) => !sameScope(scope, session.binding));
		notices.push(...scoped.flatMap((group) => group.scopeNotices));
		// Never memoize transient notices, including failures from duplicate comparisons.
		const cacheable = () => references.length === 0 && notices.length === 0;
		const previous = cacheable() ? this.#previous(session, scoped, requestedScope) : undefined;
		if (previous !== undefined) {
			return { directory, files: previous, notices, labeled };
		}
		const files = scoped.flatMap((group) => this.#scopedFiles(group));
		const paths = new Map<string, string>();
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
		selected.sort((a, b) => b.mtimeMs - a.mtimeMs);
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
