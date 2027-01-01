import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { StatCache } from "./bounded-cache.ts";
import { errorCode, isRecord, type EntryLike } from "./core-contracts.ts";
import { sessionBranchMetadata } from "./host.ts";
import { pathComparisonKey, samePath } from "./paths.ts";
import { sessionNoteTouches } from "./note-evidence.ts";
import {
	hasVerifiedTombstoneWitness,
	mergeNoteEntries,
	readSessionHeaderEntry,
	recordTombstoneWitness,
	referenceSourceEntries,
	scanSourceEntries,
	sourceEntries,
} from "./note-journal-source.ts";
import { mapBatch, readManifest, snapshot, type SnapshotNote } from "./note-snapshots.ts";
import {
	NoteAliasEscape,
	addOwnedTouchPaths,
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
	ownerTouchRecords,
	seedTouchRecords,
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

export { mergeNoteEntries, referenceSourceEntries, scanSourceEntries, sourceEntries };

type NotesManager = ExtensionContext["sessionManager"];
export type NoteSource = NoteJournal & {
	readonly file: string | undefined;
	readonly missing: readonly string[];
};
type Candidate = SnapshotNote & { readonly cleared: boolean; readonly rank: number };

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
	readonly resolvedScopes: readonly ResolvedNoteScope[];
	readonly bindingsByScope: ReadonlyMap<string, NoteBinding>;
	readonly seedsByBinding: ReadonlyMap<NoteBinding, BindingSeeds>;
};
function scopeLookupKey(scope: NoteScope): string {
	return JSON.stringify([pathComparisonKey(scope.root), scope.scope]);
}
function bindingIdentityKey(binding: NoteBinding): string {
	return JSON.stringify([
		binding.owner.id,
		binding.owner.timestamp,
		pathComparisonKey(binding.root),
		binding.scope,
	]);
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
	const records = seedTouchRecords(entries);
	const byIdentity = new Map<string, NoteBinding>();
	for (const binding of bindings) {
		const identity = bindingIdentityKey(binding);
		// Preserve last-seen precedence so bindingsByScope and seedsByBinding share exact objects.
		byIdentity.delete(identity);
		byIdentity.set(identity, binding);
	}
	const uniqueBindings = [...byIdentity.values()];
	const bindingsByScope = new Map<string, NoteBinding>();
	const seedsByBinding = new Map<NoteBinding, BindingSeeds>();
	for (const binding of uniqueBindings) {
		bindingsByScope.set(scopeLookupKey(binding), binding);
		seedsByBinding.set(binding, bindingSeeds(binding, entries, records));
	}
	const seenScopes = new Set<string>();
	const uniqueScopes = scopesOf(uniqueBindings).filter((scope) => {
		const key = scopeLookupKey(scope);
		if (seenScopes.has(key)) {
			return false;
		}
		seenScopes.add(key);
		return true;
	});
	return {
		bindings: uniqueBindings,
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
type OwnedIndex = {
	readonly paths: Set<string>;
	readonly keyOf: (path: string) => string;
	localEnriched: boolean;
	journalEnriched: boolean;
};
function stopsBeforeJournal(
	source: NoteScope | null,
	path: string,
	includeDirectories: boolean,
	visited: ReadonlySet<string>,
	paths: Map<string, string>,
): boolean {
	if (source === null) {
		return true;
	}
	if (source.scope !== "" || visited.has(pathComparisonKey(scopeDirectory(source)))) {
		return false;
	}
	try {
		return hasReferencedTarget(source, path, includeDirectories, paths) !== true;
	} catch {
		return false;
	}
}
export function createReferenceResolver(
	entries: readonly EntryLike[],
	precomputed: {
		readonly bindings?: readonly NoteBinding[] | undefined;
		readonly records?: readonly NoteTouchRecord[] | undefined;
		readonly manifests?: StatCache<ForkBinding> | undefined;
		readonly loadEntries?: (() => Promise<readonly EntryLike[]>) | undefined;
		readonly localEntries?: (() => readonly EntryLike[]) | undefined;
		readonly sourceFile?: string | undefined;
		readonly signal?: AbortSignal | undefined;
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
	const owned = new Map<NoteBinding, OwnedIndex>();
	const paths = new Map<string, string>();
	let cachedLocalEntries: readonly EntryLike[] | undefined;
	const readLocalEntries = (): readonly EntryLike[] | undefined => {
		if (precomputed.localEntries === undefined) {
			return undefined;
		}
		cachedLocalEntries ??= precomputed.localEntries();
		return cachedLocalEntries;
	};
	const manifestOf = (directory: string): Promise<ForkBinding | undefined> => {
		let pending = manifests.get(directory);
		if (pending === undefined) {
			pending = readManifest(directory, precomputed.manifests);
			manifests.set(directory, pending);
		}
		return pending;
	};
	const ownedOf = (binding: NoteBinding, state?: ResolverJournalState): OwnedIndex => {
		let item = owned.get(binding);
		if (item === undefined) {
			const caseInsensitive = isCaseInsensitiveNotesRoot(binding.root);
			item = {
				paths: ownedPaths(
					binding,
					state?.entries ?? [],
					process.platform,
					caseInsensitive,
					state?.records ?? [],
				),
				keyOf: (path: string) => noteOwnershipKey(path, caseInsensitive),
				localEnriched: state !== undefined,
				journalEnriched: state !== undefined,
			};
			owned.set(binding, item);
		} else if (state !== undefined && !item.journalEnriched) {
			addOwnedTouchPaths(binding, state.records, item.paths, item.keyOf);
			item.localEnriched = true;
			item.journalEnriched = true;
		}
		return item;
	};
	const manifestStopsLookup = async (
		manifest: ForkBinding,
		path: string,
		includeDirectories: boolean,
		visited: ReadonlySet<string>,
		hop: number,
	): Promise<{ readonly stop: boolean; readonly pathKey: string }> => {
		const index = ownedOf(manifest);
		const pathKey = index.keyOf(path);
		if (
			index.paths.has(pathKey) ||
			stopsBeforeJournal(manifest.source, path, includeDirectories, visited, paths)
		) {
			return { stop: true, pathKey };
		}
		if (!index.localEnriched) {
			index.localEnriched = true;
			const local = readLocalEntries();
			if (local !== undefined && local.length > 0) {
				addOwnedTouchPaths(
					manifest,
					ownerTouchRecords(local, manifest.owner, { requireMutation: true }),
					index.paths,
					index.keyOf,
				);
				if (index.paths.has(pathKey)) {
					return { stop: true, pathKey };
				}
			}
		}
		const verified = await hasVerifiedTombstoneWitness(
			manifest,
			pathKey,
			index.keyOf,
			precomputed.sourceFile,
			hop,
			precomputed.signal,
		);
		return { stop: verified, pathKey };
	};
	const anyDeferredTombstonedInState = (
		deferred: readonly { readonly manifest: ForkBinding; readonly pathKey: string }[],
		state: ResolverJournalState,
	): boolean => {
		for (const { manifest, pathKey } of deferred) {
			const ownedBinding = ownedOf(manifest, state);
			if (ownedBinding.paths.has(pathKey)) {
				recordTombstoneWitness(state.entries, manifest, pathKey, ownedBinding.keyOf);
				return true;
			}
		}
		return false;
	};
	const anyDeferredTombstoned = async (
		deferred: readonly { readonly manifest: ForkBinding; readonly pathKey: string }[],
	): Promise<boolean> => {
		if (deferred.length === 0) {
			return false;
		}
		return anyDeferredTombstonedInState(deferred, await loadJournalState());
	};
	const readTargetOrStop = async (
		current: NoteScope,
		path: string,
		includeDirectories: boolean,
		deferred: readonly { readonly manifest: ForkBinding; readonly pathKey: string }[],
	): Promise<"absent" | "stop" | "found"> => {
		let available: boolean | undefined;
		try {
			available = hasReferencedTarget(current, path, includeDirectories, paths);
		} catch (error) {
			if (await anyDeferredTombstoned(deferred)) {
				return "stop";
			}
			throw error;
		}
		if (available === undefined) {
			return "stop";
		}
		if (!available) {
			return "absent";
		}
		return (await anyDeferredTombstoned(deferred)) ? "stop" : "found";
	};
	const readManifestOrStop = async (
		directory: string,
		deferred: readonly { readonly manifest: ForkBinding; readonly pathKey: string }[],
	): Promise<
		| { readonly stop: true }
		| { readonly stop: false; readonly manifest: ForkBinding | undefined }
	> => {
		try {
			return { stop: false, manifest: await manifestOf(directory) };
		} catch (error) {
			if (await anyDeferredTombstoned(deferred)) {
				return { stop: true };
			}
			throw error;
		}
	};
	const resolveAddress = async (
		scope: NoteScope,
		path: string,
		options: { readonly includeDirectories?: boolean | undefined } = {},
	): Promise<NoteAddress | undefined> => {
		const includeDirectories = options.includeDirectories === true;
		let source: NoteScope | null = scope;
		let hop = 0;
		const visited = new Set<string>();
		const deferred: { readonly manifest: ForkBinding; readonly pathKey: string }[] = [];
		while (source !== null) {
			const current: NoteScope = source;
			const directory = scopeDirectory(current);
			const key = pathComparisonKey(directory);
			if (visited.has(key)) {
				if (await anyDeferredTombstoned(deferred)) {
					return;
				}
				throw new Error(`Cyclic note provenance at ${directory}.`);
			}
			visited.add(key);
			const target = await readTargetOrStop(current, path, includeDirectories, deferred);
			if (target === "stop") {
				return;
			}
			if (target === "found") {
				return addressIn(current, path);
			}
			if (current.scope === "") {
				return;
			}
			// A manifest includes later adoptions; defer full journal scans until a further ancestor
			// actually supplies a target or error, so an O(1) deeper tombstone can terminate early.
			const loaded = await readManifestOrStop(directory, deferred);
			if (loaded.stop) {
				return;
			}
			if (loaded.manifest !== undefined) {
				const checked = await manifestStopsLookup(
					loaded.manifest,
					path,
					includeDirectories,
					visited,
					hop,
				);
				if (checked.stop) {
					return;
				}
				deferred.push({ manifest: loaded.manifest, pathKey: checked.pathKey });
				source = loaded.manifest.source;
				hop += 1;
				continue;
			}
			const state = await loadJournalState();
			if (anyDeferredTombstonedInState(deferred, state)) {
				return;
			}
			deferred.length = 0;
			const binding: NoteBinding | undefined = state.bindingsByScope.get(
				scopeLookupKey(current),
			);
			if (binding === undefined || binding.kind === "project") {
				return;
			}
			const ownedBinding = ownedOf(binding, state);
			if (ownedBinding.paths.has(ownedBinding.keyOf(path))) {
				return;
			}
			source = binding.source;
			hop += 1;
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
	options: {
		readonly parentHeader?: EntryLike | undefined;
		readonly lazySource?: boolean | undefined;
	} = {},
): Promise<ForkBinding> {
	const entries = mergeNoteEntries(journal.entries, source.entries);
	const bindings = source.bindings.length === 0 ? journal.bindings : bindingsOf(entries);
	const index = provenanceIndex(entries, bindings);
	const scope = parentBinding(
		bindings,
		binding,
		options.parentHeader ?? source.entries.find((entry) => entry.type === "session"),
	);
	const candidates = seedCandidates(manager, entries, index, scope ?? binding);
	const toResolve = readOnly ? candidates.filter((candidate) => candidate.cleared) : candidates;
	const files: SnapshotNote[] = [];
	const absent: string[] = [];
	if (toResolve.length > 0) {
		const loadEntries =
			options.lazySource === true && source.file !== undefined && scope !== undefined
				? async (): Promise<readonly EntryLike[]> =>
						mergeNoteEntries(entries, await referenceSourceEntries(source.file, scope))
				: undefined;
		const resolver = createReferenceResolver(entries, {
			bindings: index.bindings,
			localEntries: () => entries,
			sourceFile: source.file,
			loadEntries,
		});
		const addressed = await mapBatch(toResolve, async (candidate) => {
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
	}
	const resolved: ForkBinding = {
		...binding,
		source: scope === undefined ? null : { root: scope.root, scope: scope.scope },
		absent,
	};
	return readOnly ? resolved : snapshot(resolved, files);
}
async function resolveStartupSource(
	parentSession: string | undefined,
	root: string,
	journal: NoteJournal,
): Promise<{
	readonly source: NoteSource;
	readonly parentHeader: EntryLike | undefined;
	readonly lazySource: boolean;
}> {
	if (parentSession === undefined) {
		return {
			source: { entries: [], bindings: [], file: undefined, missing: [] },
			parentHeader: undefined,
			lazySource: false,
		};
	}
	const parentHead = await readSessionHeaderEntry(parentSession);
	if (!parentHead.found) {
		return {
			source: { entries: [], bindings: [], file: parentSession, missing: [parentSession] },
			parentHeader: undefined,
			lazySource: false,
		};
	}
	const header = parentHead.entry;
	if (
		header?.id !== undefined &&
		header.timestamp !== undefined &&
		header.parentSession === undefined
	) {
		const parentOwner = { id: header.id, timestamp: header.timestamp };
		const parentBound = journal.bindings.findLast(
			(candidate) =>
				sameOwner(candidate.owner, parentOwner) && samePath(candidate.root, root),
		);
		// Only a root project parent cannot hold fork adoptions on uncopied sibling branches.
		if (parentBound?.kind === "project") {
			return {
				source: { entries: [], bindings: [], file: parentSession, missing: [] },
				parentHeader: header,
				lazySource: true,
			};
		}
	}
	const scan = await scanSourceEntries(parentSession);
	return {
		source: {
			entries: scan.entries,
			bindings: bindingsOf(scan.entries),
			file: parentSession,
			missing: scan.missing,
		},
		parentHeader: header,
		lazySource: false,
	};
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
	const { source, parentHeader, lazySource } = await resolveStartupSource(
		header.parentSession,
		root,
		journal,
	);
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
				{ parentHeader, lazySource },
			)
		: { version: 1, kind: "project", owner, root, scope: "" };
	return { binding, source, created: true };
}
