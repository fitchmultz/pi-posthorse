import { statSync, type Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorCode, isRecord, type EntryLike } from "./contracts.ts";
import { sessionBranchMetadata, sessionEntriesMetadata } from "./host.ts";
import { noteLookupKey, pathComparisonKey, toPosixSlashes } from "./paths.ts";
import { sessionLines } from "./session-lines.ts";
import { parseSessionLine } from "./session-files.ts";
import { sessionNoteTouches } from "./note-evidence.ts";
import { mapBatch, readManifest, snapshot, type SnapshotNote } from "./note-snapshots.ts";
import {
	NOTES_BINDING,
	NOTES_TOUCH,
	addressIn,
	addressOf,
	bindingsOf,
	canonicalPath,
	forkScope,
	notePath,
	sameOwner,
	sameScope,
	scopeDirectory,
	ownedPaths,
	seedsOf,
	type ForkBinding,
	type NoteAddress,
	type NoteBinding,
	type NoteScope,
} from "./note-scopes.ts";

type NotesManager = ExtensionContext["sessionManager"];
export type NoteSource = {
	readonly entries: readonly EntryLike[];
	readonly file: string | undefined;
	readonly missing: readonly string[];
};
export type SourceScan = {
	readonly entries: readonly EntryLike[];
	readonly missing: readonly string[];
};
type Candidate = SnapshotNote & { readonly cleared: boolean };
type CachedJournalMetadata = {
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	readonly ctimeMs: number;
	readonly entries: readonly EntryLike[];
};
const MAX_CACHED_JOURNAL_METADATA = 128;
const journalMetadataCache = new Map<string, CachedJournalMetadata>();

function matchingJournalCache(key: string, info: Stats): readonly EntryLike[] | undefined {
	const cached = journalMetadataCache.get(key);
	if (cached === undefined) {
		return undefined;
	}
	if (
		cached.dev === info.dev &&
		cached.ino === info.ino &&
		cached.size === info.size &&
		cached.mtimeMs === info.mtimeMs &&
		cached.ctimeMs === info.ctimeMs
	) {
		journalMetadataCache.delete(key);
		journalMetadataCache.set(key, cached);
		return cached.entries;
	}
	journalMetadataCache.delete(key);
	return undefined;
}
function rememberJournalCache(key: string, info: Stats, entries: readonly EntryLike[]): void {
	journalMetadataCache.delete(key);
	if (journalMetadataCache.size >= MAX_CACHED_JOURNAL_METADATA) {
		const oldest = journalMetadataCache.keys().next().value;
		if (oldest !== undefined) {
			journalMetadataCache.delete(oldest);
		}
	}
	journalMetadataCache.set(key, {
		dev: info.dev,
		ino: info.ino,
		size: info.size,
		mtimeMs: info.mtimeMs,
		ctimeMs: info.ctimeMs,
		entries,
	});
}
function isNoteCustomType(customType: string | undefined): boolean {
	return customType === NOTES_BINDING || customType === NOTES_TOUCH;
}
function includedJournalHead(head: string, legacy: boolean): boolean {
	if (legacy) {
		return true;
	}
	const type = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/u.exec(head)?.[1];
	if (type === undefined || type === "session") {
		return true;
	}
	if (type !== "custom") {
		return false;
	}
	const customType = /"customType"\s*:\s*"([^"]+)"/u.exec(head)?.[1];
	return customType === undefined || isNoteCustomType(customType);
}
function includedJournalEntry(entry: EntryLike, legacy: boolean): boolean {
	if (legacy || entry.type === "session") {
		return true;
	}
	return entry.type === "custom" && isNoteCustomType(entry.customType);
}
async function readJournalMetadataEntries(
	file: string,
	legacy: boolean,
	signal?: AbortSignal,
): Promise<readonly EntryLike[]> {
	const entries: EntryLike[] = [];
	for await (const line of sessionLines(file, signal)) {
		if (!includedJournalHead(line.head, legacy)) {
			continue;
		}
		const entry = parseSessionLine(await line.text());
		if (entry !== undefined && includedJournalEntry(entry, legacy)) {
			entries.push(entry);
		}
	}
	return entries;
}
async function journalMetadata(
	file: string,
	legacy: boolean,
	signal?: AbortSignal,
): Promise<{ readonly entries: readonly EntryLike[]; readonly found: boolean }> {
	const key = pathComparisonKey(resolve(file));
	try {
		if (!legacy) {
			const info = await stat(file);
			const cached = matchingJournalCache(key, info);
			if (cached !== undefined) {
				return { entries: cached, found: true };
			}
			const entries = await readJournalMetadataEntries(file, false, signal);
			rememberJournalCache(key, info, entries);
			return { entries, found: true };
		}
		return { entries: await readJournalMetadataEntries(file, true, signal), found: true };
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
		journalMetadataCache.delete(key);
		return { entries: [], found: false };
	}
}
/** Read only; opening a SessionManager here could migrate or create an archived source. */
export async function scanSourceEntries(
	file: string | undefined,
	signal?: AbortSignal,
): Promise<SourceScan> {
	let current = file;
	const seen = new Set<string>();
	const entries: EntryLike[] = [];
	const missing: string[] = [];
	while (current !== undefined && !seen.has(current)) {
		seen.add(current);
		// Each ancestor's current ownership prevents falling through a deleted owned file.
		const metadata = await journalMetadata(current, false, signal);
		if (!metadata.found) {
			missing.push(current);
		}
		entries.push(...metadata.entries);
		current = metadata.entries.find((entry) => entry.type === "session")?.parentSession;
	}
	return { entries, missing };
}
/** Read only; opening a SessionManager here could migrate or create an archived source. */
export async function sourceEntries(
	file: string | undefined,
	signal?: AbortSignal,
): Promise<readonly EntryLike[]> {
	return (await scanSourceEntries(file, signal)).entries;
}
function legacySource(entries: readonly EntryLike[]): NoteScope | undefined {
	const { touches, defaultDir } = sessionNoteTouches({
		branch: entries,
		allEntries: entries,
		projected: [],
		retained: new Set(),
	});
	const roots = new Set(defaultDir === undefined ? [] : [defaultDir]);
	for (const touch of touches) {
		if (
			touch.absPath !== undefined &&
			toPosixSlashes(touch.absPath).endsWith(`/${touch.notePath}`)
		) {
			roots.add(touch.absPath.slice(0, -touch.notePath.length - 1));
		}
	}
	if ([...roots].some((root) => !isAbsolute(root))) {
		return;
	}
	const canonical = new Set([...roots].map(canonicalPath));
	const [root] = canonical;
	return canonical.size === 1 && root !== undefined ? { root, scope: "" } : undefined;
}
function parentBinding(
	bindings: readonly NoteBinding[],
	binding: ForkBinding,
	parentHeader: EntryLike | undefined,
): NoteBinding | undefined {
	const foreign = bindings.filter((candidate) => !sameOwner(candidate.owner, binding.owner));
	if (parentHeader?.id === undefined || parentHeader.timestamp === undefined) {
		return foreign.findLast((candidate) => candidate.root === binding.root) ?? foreign.at(-1);
	}
	const parentOwner = { id: parentHeader.id, timestamp: parentHeader.timestamp };
	const owned = foreign.filter((candidate) => sameOwner(candidate.owner, parentOwner));
	return owned.findLast((candidate) => candidate.root === binding.root) ?? owned.at(-1);
}
async function sourceScope(
	manager: NotesManager,
	source: NoteSource,
	binding: ForkBinding,
): Promise<NoteScope | undefined> {
	const header = source.entries.find((entry) => entry.type === "session");
	const bindings = bindingsOf([...sessionEntriesMetadata(manager), ...source.entries]);
	const parent = parentBinding(bindings, binding, header);
	if (parent !== undefined) {
		return parent;
	}
	const legacy =
		source.file === undefined
			? sessionEntriesMetadata(manager)
			: (await journalMetadata(source.file, true)).entries;
	return legacySource(legacy.length > 0 ? legacy : sessionEntriesMetadata(manager));
}
function hasReferencedTarget(
	current: NoteScope,
	path: string,
	includeDirectories: boolean,
): boolean {
	const info = statSync(notePath(current, path), { throwIfNoEntry: false });
	if (info === undefined) {
		return false;
	}
	return info.isFile() || (includeDirectories && info.isDirectory());
}
export async function resolveReference(
	scope: NoteScope,
	path: string,
	entries: readonly EntryLike[],
	options: { readonly includeDirectories?: boolean | undefined } = {},
): Promise<NoteAddress | undefined> {
	let source: NoteScope | null = scope;
	const bindings = bindingsOf(entries);
	const visited = new Set<string>();
	while (source !== null) {
		const current: NoteScope = source;
		const directory = scopeDirectory(current);
		if (visited.has(directory)) {
			throw new Error(`Cyclic note provenance at ${directory}.`);
		}
		visited.add(directory);
		if (hasReferencedTarget(current, path, options.includeDirectories === true)) {
			return addressIn(current, path);
		}
		// A manifest includes later adoptions; the journal includes later writes and deletions.
		const binding: NoteBinding | undefined =
			(await readManifest(directory)) ??
			bindings.findLast((candidate) => sameScope(candidate, current));
		if (
			binding === undefined ||
			binding.kind === "project" ||
			ownedPaths(binding, entries).has(noteLookupKey(path))
		) {
			return;
		}
		source = binding.source;
	}
	return;
}
function touchedCandidates(
	evidence: ReturnType<typeof sessionNoteTouches>,
	scopes: readonly NoteScope[],
	allEntries: readonly EntryLike[],
): Map<string, Candidate> {
	const bindings = bindingsOf(allEntries);
	const selected = new Map<string, Candidate>();
	for (const touch of evidence.touches) {
		const absolute =
			touch.absPath ??
			(evidence.defaultDir === undefined
				? undefined
				: join(evidence.defaultDir, touch.notePath));
		const address = absolute === undefined ? undefined : addressOf(absolute, scopes);
		if (address === undefined) {
			continue;
		}
		const owner = bindings.findLast((binding) => sameScope(binding, address));
		const lineage =
			owner === undefined
				? address
				: (seedsOf(owner, allEntries).find((seed) => seed.path === address.path)?.lineage ??
					address);
		selected.set(address.path, {
			path: address.path,
			source: address,
			lineage,
			anchors: [touch.receiptId ?? touch.entryId],
			cleared: touch.kind === "clear",
		});
	}
	return selected;
}
function seedCandidates(
	manager: NotesManager,
	source: NoteSource,
	scope: NoteScope | undefined,
): Candidate[] {
	const allEntries = [...sessionEntriesMetadata(manager), ...source.entries];
	const bindings = bindingsOf(allEntries);
	const scopes = scope === undefined ? bindings : [...bindings, scope];
	const evidence = sessionNoteTouches({
		branch: sessionBranchMetadata(manager),
		allEntries,
		projected: manager.buildSessionProjection().entries,
		retained: new Set(),
		directories: new Set(scopes.map(scopeDirectory)),
	});
	const selected = touchedCandidates(evidence, scopes, allEntries);
	for (const binding of bindings) {
		for (const seed of seedsOf(binding, allEntries)) {
			if (
				!selected.has(seed.path) &&
				seed.anchors.some((id) => evidence.visibleIds.has(id))
			) {
				selected.set(seed.path, {
					...seed,
					source: addressIn(binding, seed.path),
					cleared: false,
				});
			}
		}
	}
	return [...selected.values()];
}
async function isReadOnlySubagent(manager: NotesManager, ownerId: string): Promise<boolean> {
	const sessionFile = manager.getSessionFile();
	if (sessionFile === undefined || sessionFile === "") {
		return false;
	}
	try {
		const raw: unknown = JSON.parse(
			await readFile(join(dirname(sessionFile), "launch.json"), "utf8"),
		);
		return (
			isRecord(raw) &&
			raw.readOnly === true &&
			(raw.sessionFile === sessionFile || raw.sessionId === ownerId)
		);
	} catch (error) {
		const code = errorCode(error);
		if (error instanceof SyntaxError || code === "ENOENT" || code === "ENOTDIR") {
			return false;
		}
		throw error;
	}
}
async function forkBinding(
	manager: NotesManager,
	binding: ForkBinding,
	source: NoteSource,
	readOnly: boolean,
): Promise<ForkBinding> {
	const scope = await sourceScope(manager, source, binding);
	const candidates = seedCandidates(manager, source, scope);
	const entries = [...sessionEntriesMetadata(manager), ...source.entries];
	const files: SnapshotNote[] = [];
	const absent: string[] = [];
	const addressed = await mapBatch(candidates, async (candidate) => ({
		candidate,
		address: await resolveReference(scope ?? candidate.source, candidate.path, entries),
	}));
	for (const { candidate, address } of addressed) {
		// Resolve against the immediate parent's files, not a historical ancestor's version.
		// A missing source note is not copied; a known source scope still resolves it later.
		if (address !== undefined) {
			files.push({
				path: candidate.path,
				source: address,
				lineage: candidate.lineage,
				anchors: candidate.anchors,
			});
		} else if (candidate.cleared) {
			absent.push(candidate.path);
		}
	}
	const resolved: ForkBinding = {
		...binding,
		source: scope === undefined ? null : { root: scope.root, scope: scope.scope },
		absent,
	};
	return readOnly ? resolved : snapshot(resolved, files);
}
export async function loadNotesBinding(
	manager: NotesManager,
	root: string,
): Promise<{
	readonly binding: NoteBinding;
	readonly source: NoteSource;
	readonly created: boolean;
}> {
	const header = manager.getHeader();
	if (header === null) {
		throw new Error("Pi did not supply the session header for notes ownership.");
	}
	const owner = { id: header.id, timestamp: header.timestamp };
	const own = bindingsOf(sessionEntriesMetadata(manager)).findLast(
		(binding) => sameOwner(binding.owner, owner) && binding.root === root,
	);
	if (own !== undefined) {
		return {
			binding: own,
			source: { entries: [], file: header.parentSession, missing: [] },
			created: false,
		};
	}
	const scan =
		header.parentSession === undefined
			? { entries: [], missing: [] }
			: await scanSourceEntries(header.parentSession);
	const source: NoteSource = {
		entries: scan.entries,
		file: header.parentSession,
		missing: scan.missing,
	};
	const inherited = bindingsOf([...sessionEntriesMetadata(manager), ...source.entries]).filter(
		(binding) => !sameOwner(binding.owner, owner),
	);
	const fork = header.parentSession !== undefined || inherited.length > 0;
	const binding: NoteBinding = fork
		? await forkBinding(
				manager,
				{
					version: 1,
					kind: "fork",
					owner,
					root,
					scope: forkScope(owner),
					source: null,
					seeds: [],
					absent: [],
				},
				source,
				await isReadOnlySubagent(manager, owner.id),
			)
		: { version: 1, kind: "project", owner, root, scope: "" };
	return { binding, source, created: true };
}
