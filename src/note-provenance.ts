import { statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesStat, StatCache } from "./bounded-cache.ts";
import { errorCode, isRecord, type EntryLike } from "./core-contracts.ts";
import { sessionBranchMetadata } from "./host.ts";
import { pathComparisonKey, samePath } from "./paths.ts";
import { parseSessionLine, sessionLines } from "./session-lines.ts";
import { sessionNoteTouches } from "./note-evidence.ts";
import { mapBatch, readManifest, snapshot, type SnapshotNote } from "./note-snapshots.ts";
import {
	NOTES_BINDING,
	NOTES_TOUCH,
	NoteAliasEscape,
	addressIn,
	addressOfResolved,
	bindingsOf,
	forkScope,
	isCaseInsensitiveNotesRoot,
	noteOwnershipKey,
	notePath,
	resolveNoteScopes,
	sameOwner,
	scopeDirectory,
	scopesOf,
	ownedPaths,
	seedsOf,
	touchRecords,
	type ForkBinding,
	type NoteAddress,
	type NoteBinding,
	type NoteJournal,
	type NoteScope,
	type NoteSeed,
	type NoteTouchRecord,
	type ResolvedNoteScope,
} from "./note-scopes.ts";

type NotesManager = ExtensionContext["sessionManager"];
export type NoteSource = NoteJournal & {
	readonly file: string | undefined;
	readonly missing: readonly string[];
};
type SourceScan = {
	readonly entries: readonly EntryLike[];
	readonly missing: readonly string[];
};
type Candidate = SnapshotNote & { readonly cleared: boolean; readonly rank: number };
const MAX_CACHED_JOURNAL_METADATA = 128;
const journalMetadataCache = new StatCache<readonly EntryLike[]>(MAX_CACHED_JOURNAL_METADATA);
function isNoteCustomType(customType: string | undefined): boolean {
	return customType === NOTES_BINDING || customType === NOTES_TOUCH;
}
function includedJournalHead(head: string): boolean {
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
function includedJournalEntry(entry: EntryLike): boolean {
	if (entry.type === "session") {
		return true;
	}
	return entry.type === "custom" && isNoteCustomType(entry.customType);
}
async function readJournalMetadataEntries(
	file: string,
	signal?: AbortSignal,
): Promise<readonly EntryLike[]> {
	const entries: EntryLike[] = [];
	for await (const line of sessionLines(file, signal)) {
		if (!includedJournalHead(line.head)) {
			continue;
		}
		const entry = parseSessionLine(await line.text());
		if (entry !== undefined && includedJournalEntry(entry)) {
			entries.push(entry);
		}
	}
	return entries;
}
async function journalMetadata(
	file: string,
	signal?: AbortSignal,
): Promise<{ readonly entries: readonly EntryLike[]; readonly found: boolean }> {
	const key = pathComparisonKey(resolve(file));
	try {
		const info = await stat(file);
		const cached = journalMetadataCache.get(key, info);
		if (cached !== undefined) {
			return { entries: cached.value, found: true };
		}
		const entries = await readJournalMetadataEntries(file, signal);
		if (matchesStat(info, await stat(file))) {
			journalMetadataCache.set(key, info, entries);
		}
		return { entries, found: true };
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
		const metadata = await journalMetadata(current, signal);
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
function parentBinding(
	bindings: readonly NoteBinding[],
	binding: ForkBinding,
	parentHeader: EntryLike | undefined,
): NoteBinding | undefined {
	const foreign = bindings.filter((candidate) => !sameOwner(candidate.owner, binding.owner));
	if (parentHeader?.id === undefined || parentHeader.timestamp === undefined) {
		return (
			foreign.findLast((candidate) => samePath(candidate.root, binding.root)) ??
			foreign.at(-1)
		);
	}
	const parentOwner = { id: parentHeader.id, timestamp: parentHeader.timestamp };
	const owned = foreign.filter((candidate) => sameOwner(candidate.owner, parentOwner));
	return owned.findLast((candidate) => samePath(candidate.root, binding.root)) ?? owned.at(-1);
}
type BindingSeeds = {
	readonly seeds: readonly NoteSeed[];
	readonly byPath: ReadonlyMap<string, NoteSeed>;
	readonly keyOf: (path: string) => string;
};
type ProvenanceIndex = {
	readonly bindings: readonly NoteBinding[];
	readonly records: readonly NoteTouchRecord[];
	readonly resolvedScopes: readonly ResolvedNoteScope[];
	readonly bindingsByScope: ReadonlyMap<string, NoteBinding>;
	readonly seedsByBinding: ReadonlyMap<NoteBinding, BindingSeeds>;
};
function scopeLookupKey(scope: NoteScope): string {
	return JSON.stringify([pathComparisonKey(scope.root), scope.scope]);
}
function candidateKey(path: string, root: string): string {
	return noteOwnershipKey(path, isCaseInsensitiveNotesRoot(root));
}
function bindingSeeds(
	binding: NoteBinding,
	entries: readonly EntryLike[],
	records: readonly NoteTouchRecord[],
): BindingSeeds {
	const caseInsensitive = isCaseInsensitiveNotesRoot(binding.root);
	const keyOf = (path: string) => noteOwnershipKey(path, caseInsensitive);
	const seeds = seedsOf(binding, entries, caseInsensitive, records);
	return {
		seeds,
		byPath: new Map(seeds.map((seed) => [keyOf(seed.path), seed])),
		keyOf,
	};
}
function provenanceIndex(
	entries: readonly EntryLike[],
	bindings: readonly NoteBinding[],
): ProvenanceIndex {
	const records = touchRecords(entries);
	const bindingsByScope = new Map<string, NoteBinding>();
	for (const binding of bindings) {
		bindingsByScope.set(scopeLookupKey(binding), binding);
	}
	const seedsByBinding = new Map<NoteBinding, BindingSeeds>();
	for (const binding of bindings) {
		seedsByBinding.set(binding, bindingSeeds(binding, entries, records));
	}
	const seenScopes = new Set<string>();
	const uniqueScopes = scopesOf(bindings).filter((scope) => {
		const key = scopeLookupKey(scope);
		if (seenScopes.has(key)) {
			return false;
		}
		seenScopes.add(key);
		return true;
	});
	return {
		bindings,
		records,
		resolvedScopes: resolveNoteScopes(uniqueScopes),
		bindingsByScope,
		seedsByBinding,
	};
}
function hasReferencedTarget(
	current: NoteScope,
	path: string,
	includeDirectories: boolean,
	paths?: Map<string, string>,
): boolean | undefined {
	try {
		const info = statSync(notePath(current, path, paths), { throwIfNoEntry: false });
		return info?.isFile() === true || (includeDirectories && info?.isDirectory() === true);
	} catch (error) {
		if (error instanceof NoteAliasEscape) {
			// An escaping alias occupies the parent path; do not reveal an older version.
			return undefined;
		}
		throw error;
	}
}
function unavailableReference(error: unknown): boolean {
	const code = errorCode(error);
	return code === "ELOOP" || code === "EACCES" || code === "EPERM";
}
type ResolverJournalState = {
	readonly entries: readonly EntryLike[];
	readonly records: readonly NoteTouchRecord[];
	readonly bindingsByScope: ReadonlyMap<string, NoteBinding>;
};
function buildResolverJournalState(
	entries: readonly EntryLike[],
	precomputed?: {
		readonly bindings?: readonly NoteBinding[] | undefined;
		readonly records?: readonly NoteTouchRecord[] | undefined;
	},
): ResolverJournalState {
	const bindings = precomputed?.bindings ?? bindingsOf(entries);
	const bindingsByScope = new Map<string, NoteBinding>();
	for (const binding of bindings) {
		bindingsByScope.set(scopeLookupKey(binding), binding);
	}
	return {
		entries,
		records: precomputed?.records ?? touchRecords(entries),
		bindingsByScope,
	};
}
function manifestOwnsPath(binding: ForkBinding, path: string): boolean {
	const caseInsensitive = isCaseInsensitiveNotesRoot(binding.root);
	const key = noteOwnershipKey(path, caseInsensitive);
	return (
		binding.absent.some((item) => noteOwnershipKey(item, caseInsensitive) === key) ||
		binding.seeds.some((seed) => noteOwnershipKey(seed.path, caseInsensitive) === key)
	);
}
function absentInProjectSource(
	source: NoteScope,
	path: string,
	includeDirectories: boolean,
	visited: ReadonlySet<string>,
	paths: Map<string, string>,
): boolean {
	if (source.scope !== "" || visited.has(pathComparisonKey(scopeDirectory(source)))) {
		return false;
	}
	try {
		return hasReferencedTarget(source, path, includeDirectories, paths) !== true;
	} catch {
		return false;
	}
}
function manifestStopsWalk(
	manifest: ForkBinding,
	path: string,
	includeDirectories: boolean,
	visited: ReadonlySet<string>,
	paths: Map<string, string>,
): boolean {
	return (
		manifest.source === null ||
		manifestOwnsPath(manifest, path) ||
		absentInProjectSource(manifest.source, path, includeDirectories, visited, paths)
	);
}
export function createReferenceResolver(
	entries: readonly EntryLike[],
	precomputed: {
		readonly bindings?: readonly NoteBinding[] | undefined;
		readonly records?: readonly NoteTouchRecord[] | undefined;
		readonly manifests?: StatCache<ForkBinding> | undefined;
		readonly loadEntries?: (() => Promise<readonly EntryLike[]>) | undefined;
	} = {},
): {
	readonly resolve: (
		scope: NoteScope,
		path: string,
		options?: { readonly includeDirectories?: boolean | undefined },
	) => Promise<NoteAddress | undefined>;
} {
	let journalState: Promise<ResolverJournalState> | undefined;
	const loadJournalState = (): Promise<ResolverJournalState> => {
		if (journalState === undefined) {
			journalState =
				precomputed.loadEntries === undefined
					? Promise.resolve(buildResolverJournalState(entries, precomputed))
					: precomputed
							.loadEntries()
							.then((loaded) => buildResolverJournalState(loaded))
							.catch((error: unknown) => {
								journalState = undefined;
								throw error;
							});
		}
		return journalState;
	};
	const manifests = new Map<string, Promise<ForkBinding | undefined>>();
	const owned = new Map<
		NoteBinding,
		{ readonly paths: ReadonlySet<string>; readonly keyOf: (path: string) => string }
	>();
	const paths = new Map<string, string>();
	const manifestOf = (directory: string): Promise<ForkBinding | undefined> => {
		let pending = manifests.get(directory);
		if (pending === undefined) {
			pending = readManifest(directory, precomputed.manifests);
			manifests.set(directory, pending);
		}
		return pending;
	};
	const ownedOf = (binding: NoteBinding, state: ResolverJournalState) => {
		let item = owned.get(binding);
		if (item === undefined) {
			const caseInsensitive = isCaseInsensitiveNotesRoot(binding.root);
			item = {
				paths: ownedPaths(
					binding,
					state.entries,
					process.platform,
					caseInsensitive,
					state.records,
				),
				keyOf: (path: string) => noteOwnershipKey(path, caseInsensitive),
			};
			owned.set(binding, item);
		}
		return item;
	};
	const resolveAddress = async (
		scope: NoteScope,
		path: string,
		options: { readonly includeDirectories?: boolean | undefined } = {},
	): Promise<NoteAddress | undefined> => {
		const includeDirectories = options.includeDirectories === true;
		let source: NoteScope | null = scope;
		const visited = new Set<string>();
		while (source !== null) {
			const current: NoteScope = source;
			const directory = scopeDirectory(current);
			const key = pathComparisonKey(directory);
			if (visited.has(key)) {
				throw new Error(`Cyclic note provenance at ${directory}.`);
			}
			visited.add(key);
			const available = hasReferencedTarget(current, path, includeDirectories, paths);
			if (available === undefined) {
				return;
			}
			if (available) {
				return addressIn(current, path);
			}
			if (current.scope === "") {
				return;
			}
			// A manifest includes later adoptions; the journal includes later writes and deletions.
			const manifest = await manifestOf(directory);
			if (
				manifest !== undefined &&
				manifestStopsWalk(manifest, path, includeDirectories, visited, paths)
			) {
				return;
			}
			const state = await loadJournalState();
			const binding: NoteBinding | undefined =
				manifest ?? state.bindingsByScope.get(scopeLookupKey(current));
			if (binding === undefined || binding.kind === "project") {
				return;
			}
			const ownedBinding = ownedOf(binding, state);
			if (ownedBinding.paths.has(ownedBinding.keyOf(path))) {
				return;
			}
			source = binding.source;
		}
		return;
	};
	return { resolve: resolveAddress };
}
function provenanceRoots(scope: NoteScope, index: ProvenanceIndex): ReadonlyMap<string, number> {
	const roots = new Map<string, number>();
	const seen = new Set<string>();
	let current: NoteScope | null = scope;
	while (current !== null) {
		const key = scopeLookupKey(current);
		if (seen.has(key)) {
			break;
		}
		seen.add(key);
		const root = pathComparisonKey(current.root);
		if (!roots.has(root)) {
			roots.set(root, roots.size);
		}
		const binding: NoteBinding | undefined = index.bindingsByScope.get(key);
		current = binding?.kind === "fork" ? binding.source : null;
	}
	return roots;
}
function touchedAddress(
	absolute: string,
	scopes: readonly ResolvedNoteScope[],
): NoteAddress | undefined {
	try {
		return addressOfResolved(absolute, scopes);
	} catch (error) {
		if (!unavailableReference(error)) {
			throw error;
		}
		return addressOfResolved(absolute, scopes, resolve(absolute));
	}
}
function touchedCandidates(
	evidence: ReturnType<typeof sessionNoteTouches>,
	index: ProvenanceIndex,
	scope: NoteScope,
	roots: ReadonlyMap<string, number>,
): Map<string, Candidate> {
	const selected = new Map<string, Candidate>();
	for (const touch of evidence.touches) {
		const absolute =
			touch.absPath ??
			(evidence.defaultDir === undefined
				? undefined
				: join(evidence.defaultDir, touch.notePath));
		if (absolute === undefined) {
			continue;
		}
		const address = touchedAddress(absolute, index.resolvedScopes);
		if (address === undefined) {
			continue;
		}
		const rank = roots.get(pathComparisonKey(address.root));
		const key = candidateKey(address.path, scope.root);
		const prior = selected.get(key);
		// A later ancestor touch must not undo a closer project's tombstone.
		if (rank === undefined || (prior !== undefined && prior.rank < rank)) {
			continue;
		}
		const owner = index.bindingsByScope.get(scopeLookupKey(address));
		const seeds = owner === undefined ? undefined : index.seedsByBinding.get(owner);
		const lineage = seeds?.byPath.get(seeds.keyOf(address.path))?.lineage ?? address;
		selected.set(key, {
			path: address.path,
			source: address,
			lineage,
			anchors: [touch.receiptId ?? touch.entryId],
			cleared: touch.kind === "clear",
			rank,
		});
	}
	return selected;
}
function seedCandidates(
	manager: NotesManager,
	allEntries: readonly EntryLike[],
	index: ProvenanceIndex,
	scope: NoteScope,
): Candidate[] {
	const evidence = sessionNoteTouches({
		branch: sessionBranchMetadata(manager),
		allEntries,
		bindings: index.bindings,
		projected: manager.buildSessionProjection().entries,
		retained: new Set(),
	});
	const roots = provenanceRoots(scope, index);
	const selected = touchedCandidates(evidence, index, scope, roots);
	for (const binding of index.bindings) {
		const rank = roots.get(pathComparisonKey(binding.root));
		if (rank === undefined) {
			continue;
		}
		const seeds = index.seedsByBinding.get(binding);
		if (seeds === undefined) {
			continue;
		}
		for (const seed of seeds.seeds) {
			const key = candidateKey(seed.path, scope.root);
			const prior = selected.get(key);
			if (
				(prior === undefined || prior.rank > rank) &&
				seed.anchors.some((id) => evidence.visibleIds.has(id))
			) {
				selected.set(key, {
					...seed,
					source: addressIn(binding, seed.path),
					cleared: false,
					rank,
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
			raw["readOnly"] === true &&
			(raw["sessionFile"] === sessionFile || raw["sessionId"] === ownerId)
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
	journal: NoteJournal,
	source: NoteSource,
	readOnly: boolean,
): Promise<ForkBinding> {
	const entries =
		source.entries.length === 0 ? journal.entries : [...journal.entries, ...source.entries];
	const bindings =
		source.bindings.length === 0 ? journal.bindings : [...journal.bindings, ...source.bindings];
	const index = provenanceIndex(entries, bindings);
	const scope = parentBinding(
		bindings,
		binding,
		source.entries.find((entry) => entry.type === "session"),
	);
	const candidates = seedCandidates(manager, entries, index, scope ?? binding);
	const resolver = createReferenceResolver(entries, {
		bindings,
		records: index.records,
	});
	const files: SnapshotNote[] = [];
	const absent: string[] = [];
	const addressed = await mapBatch(candidates, async (candidate) => {
		try {
			return {
				candidate,
				address: await resolver.resolve(scope ?? candidate.source, candidate.path),
			};
		} catch (error) {
			if (!unavailableReference(error)) {
				throw error;
			}
			return { candidate, address: undefined };
		}
	});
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
	journal: NoteJournal,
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
	if (!Number.isFinite(Date.parse(owner.timestamp))) {
		throw new Error("Invalid session timestamp for notes ownership.");
	}
	const own = journal.bindings.findLast(
		(binding) => sameOwner(binding.owner, owner) && samePath(binding.root, root),
	);
	if (own !== undefined) {
		return {
			binding: own,
			source: { entries: [], bindings: [], file: header.parentSession, missing: [] },
			created: false,
		};
	}
	const scan =
		header.parentSession === undefined
			? { entries: [], missing: [] }
			: await scanSourceEntries(header.parentSession);
	const source: NoteSource = {
		entries: scan.entries,
		bindings: bindingsOf(scan.entries),
		file: header.parentSession,
		missing: scan.missing,
	};
	const fork =
		header.parentSession !== undefined ||
		journal.bindings.some((binding) => !sameOwner(binding.owner, owner));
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
				journal,
				source,
				await isReadOnlySubagent(manager, owner.id),
			)
		: { version: 1, kind: "project", owner, root, scope: "" };
	return { binding, source, created: true };
}
