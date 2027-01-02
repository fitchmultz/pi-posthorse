import { existsSync, lstatSync } from "node:fs";
import { join, relative as pathRelative } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BoundedCache, StatCache } from "./bounded-cache.ts";
import { errorCode, type EntryLike, type ProjectedEntry } from "./core-contracts.ts";
import { notesDir } from "./files.ts";
import {
	availableAgentDir,
	queryExecutionCwd,
	sessionBranchMetadata,
	sessionEntriesMetadata,
	type EventHost,
	type ExecutionCwdQuery,
} from "./host.ts";
import { NoteInventory } from "./note-inventory.ts";
import {
	NOTES_ARCHIVE_RESOLVE_EVENT,
	type NotesArchiveProvider,
	type NotesArchiveResolveRequest,
} from "./note-archive.ts";
import { adoptNote, ensureManifest, readManifest, saveAdoption } from "./note-snapshots.ts";
import {
	createReferenceResolver,
	loadNotesBinding,
	mergeNoteEntries,
	referenceSourceEntries,
	scanSourceEntries,
	type NoteSource,
} from "./note-provenance.ts";
import {
	CONFIG_DIR_NAME,
	FORKS_DIR,
	NOTES_BINDING,
	NOTES_TOUCH,
	NoteAliasEscape,
	addressIn,
	bindingsOf,
	canonicalPath,
	forksDirectory,
	inside,
	isCaseInsensitiveNotesRoot,
	noteOwnershipKey,
	notePath,
	noteRelative,
	ownedPaths,
	resolveNoteScopes,
	sameOwner,
	sameScope,
	scopeDirectory,
	scopeNoteRelative,
	scopesOf,
	type ForkBinding,
	type NoteAddress,
	type NoteBinding,
	type NoteJournal,
	type NoteOwner,
	type NoteScope,
	type NoteTouchRecord,
	type ResolvedNoteScope,
} from "./note-scopes.ts";
import { samePath, toPosixSlashes } from "./paths.ts";
import type { NotesRecovery } from "./note-evidence.ts";

type NotesManager = ExtensionContext["sessionManager"];
/** The journal and event members the notes store borrows; the host's full API satisfies these. */
type NotesApi = Pick<ExtensionAPI, "appendEntry"> & {
	readonly events?: EventHost | undefined;
};
export function resolveNotesArchiveProvider(
	pi: Pick<NotesApi, "events">,
): NotesArchiveProvider | null {
	if (pi.events === undefined) {
		return null;
	}
	let provider: NotesArchiveProvider | null = null;
	const request: NotesArchiveResolveRequest = {
		register(value) {
			provider ??= value;
		},
	};
	pi.events.emit(NOTES_ARCHIVE_RESOLVE_EVENT, request);
	return provider;
}
export type NoteCall = { readonly id: string; readonly rootId: string };
type Adoption = "owned" | "adopted";
type AncestorScan = {
	readonly resolvedScopes: readonly ResolvedNoteScope[];
	readonly lexicalRoots: readonly string[];
	readonly missing: readonly string[];
};
function collectLexicalRoots(
	resolvedScopes: readonly ResolvedNoteScope[],
	extraRoots: readonly string[] = [],
): readonly string[] {
	const roots = new Set<string>();
	for (const item of resolvedScopes) {
		roots.add(item.scope.root);
		roots.add(item.canonicalRoot);
	}
	for (const root of extraRoots) {
		roots.add(root);
	}
	return [...roots];
}
function matchesAnyRoot(resolvedPath: string, roots: readonly string[]): boolean {
	for (const root of roots) {
		if (inside(root, resolvedPath)) {
			return true;
		}
	}
	return false;
}
function insideAnyRoot(resolvedPath: string, roots: readonly string[]): boolean {
	if (matchesAnyRoot(resolvedPath, roots)) {
		return true;
	}
	if (process.platform === "darwin") {
		const alternate = darwinAlternatePath(resolvedPath);
		if (alternate !== undefined) {
			return matchesAnyRoot(alternate, roots);
		}
	}
	return false;
}
function darwinAlternatePath(resolvedPath: string): string | undefined {
	if (resolvedPath.startsWith("/var/") || resolvedPath.startsWith("/tmp/")) {
		return `/private${resolvedPath}`;
	}
	if (resolvedPath.startsWith("/private/var/") || resolvedPath.startsWith("/private/tmp/")) {
		return resolvedPath.slice("/private".length);
	}
	return undefined;
}
function hasNotesPathSegment(resolvedPath: string): boolean {
	const slash = toPosixSlashes(resolvedPath);
	const text = process.platform === "win32" ? slash.toLowerCase() : slash;
	return (
		text.includes(`/${CONFIG_DIR_NAME}/notes/`) ||
		text.includes(`/${FORKS_DIR}/`) ||
		text.includes(`/${CONFIG_DIR_NAME}/agent/notes/`) ||
		text.includes(`/${CONFIG_DIR_NAME}/package-notes/`)
	);
}
export function isUnusableNotePath(error: unknown): boolean {
	const code = errorCode(error);
	return (
		code === "ELOOP" ||
		code === "EACCES" ||
		code === "EPERM" ||
		code === "ERR_INVALID_ARG_VALUE"
	);
}
/**
 * One note path as this session may use it: a private copy it can write (own scope, whether or not
 * the file exists yet), or an inherited file it reads in place and copies on first edit.
 */
type NoteAccess =
	| { readonly kind: "own"; readonly address: NoteAddress; readonly path: string }
	| { readonly kind: "inherited"; readonly address: NoteAddress; readonly path: string };
type ResolveReference = (
	path: string,
	options?: { readonly includeDirectories?: boolean | undefined },
) => Promise<NoteAddress | undefined>;
type NoteChange = {
	readonly file: NoteTouchRecord["files"][number];
	readonly target?: string | undefined;
	readonly alias?: string | undefined;
};
export const MAX_CACHED_MANIFESTS = 128;
const MAX_CACHED_MANIFEST_WEIGHT = 32_768;
export class SessionNotes {
	readonly inventory = new NoteInventory();
	readonly manifests = new StatCache<ForkBinding>({
		maxEntries: MAX_CACHED_MANIFESTS,
		maxWeight: MAX_CACHED_MANIFEST_WEIGHT,
		weight: (binding) => 1 + binding.seeds.length + binding.absent.length,
	});
	readonly #pi: NotesApi;
	readonly binding: NoteBinding;
	readonly #manager: NotesManager;
	readonly #source: NoteSource;
	readonly #owned: Set<string>;
	readonly #caseInsensitive: boolean;
	readonly scopes: readonly NoteScope[];
	readonly resolvedScopes: readonly ResolvedNoteScope[];
	readonly #lexicalRoots: readonly string[];
	#ancestorScan: AncestorScan | undefined;
	#ancestorScanPending: Promise<AncestorScan> | undefined;
	readonly #revisions = new Map<string, number>();
	constructor(
		pi: NotesApi,
		binding: NoteBinding,
		manager: NotesManager,
		source: NoteSource,
		journal: NoteJournal,
	) {
		this.#pi = pi;
		this.binding = binding;
		this.#manager = manager;
		this.#source = source;
		this.#caseInsensitive = isCaseInsensitiveNotesRoot(binding.root);
		this.#owned =
			binding.kind === "project"
				? new Set()
				: ownedPaths(binding, journal.entries, process.platform, this.#caseInsensitive);
		this.scopes = [
			binding,
			{ root: binding.root, scope: "" },
			...(binding.kind === "fork" && binding.source !== null ? [binding.source] : []),
			...scopesOf([...journal.bindings, ...source.bindings]),
		];
		this.resolvedScopes = resolveNoteScopes(this.scopes);
		this.#lexicalRoots = collectLexicalRoots(this.resolvedScopes);
		if (source.file === undefined || source.entries.length > 0 || source.missing.length > 0) {
			this.#ancestorScan = {
				resolvedScopes: [],
				lexicalRoots: [],
				missing: source.missing,
			};
		}
	}
	get directory(): string {
		return scopeDirectory(this.binding);
	}
	get branch(): readonly EntryLike[] {
		return sessionBranchMetadata(this.#manager);
	}
	get projection(): readonly ProjectedEntry[] {
		return this.#manager.buildSessionProjection().entries;
	}
	couldMatchPath(resolvedPath: string): boolean {
		return (
			insideAnyRoot(resolvedPath, this.#lexicalRoots) ||
			(this.#ancestorScan !== undefined &&
				insideAnyRoot(resolvedPath, this.#ancestorScan.lexicalRoots)) ||
			hasNotesPathSegment(resolvedPath)
		);
	}
	revision(path: string): number {
		try {
			return this.#revisions.get(canonicalPath(path)) ?? 0;
		} catch (error) {
			if (!isUnusableNotePath(error)) {
				throw error;
			}
			return this.#revisions.get(path) ?? 0;
		}
	}
	ownershipKey(path: string): string {
		return noteOwnershipKey(path, this.#caseInsensitive);
	}
	get entries(): readonly EntryLike[] {
		return sessionEntriesMetadata(this.#manager);
	}
	/** A project session owns its whole scope; a fork owns recorded paths and files it already has. */
	#ownsPath(path: string): boolean {
		return (
			this.binding.kind === "project" ||
			this.#owned.has(this.ownershipKey(path)) ||
			lstatSync(notePath(this.binding, path), { throwIfNoEntry: false }) !== undefined
		);
	}
	record(files: NoteTouchRecord["files"], call: NoteCall, paths?: Map<string, string>): void {
		if (files.length === 0) {
			return;
		}
		const normalized = files.map((file) => ({
			...file,
			path: noteRelative(file.path, process.platform, isCaseInsensitiveNotesRoot(file.root)),
		}));
		const resolved = paths ?? new Map<string, string>();
		const changes = normalized.flatMap<NoteChange>((file) => {
			if (file.kind === "read") {
				return [];
			}
			const directory = scopeDirectory(file);
			try {
				const target = canonicalPath(notePath(file, file.path, resolved), resolved);
				const root = canonicalPath(directory, resolved);
				return [
					{
						file,
						target,
						alias: inside(root, target) ? pathRelative(root, target) : undefined,
					},
				];
			} catch (error) {
				if (error instanceof NoteAliasEscape) {
					return [{ file, target: undefined, alias: undefined }];
				}
				if (!isUnusableNotePath(error)) {
					throw error;
				}
				return [{ file, target: join(directory, file.path), alias: undefined }];
			}
		});
		this.#pi.appendEntry(NOTES_TOUCH, {
			version: 1,
			owner: this.binding.owner,
			scope: { root: this.binding.root, scope: this.binding.scope },
			rootToolCallId: call.rootId,
			toolCallId: call.id,
			files: normalized,
		} satisfies NoteTouchRecord);
		for (const { file, target, alias } of changes) {
			const deleted = file.kind === "delete";
			this.inventory.invalidate(file, file.path, deleted);
			if (alias !== undefined && alias !== file.path) {
				this.inventory.invalidate(file, alias, deleted);
			}
			if (sameScope(file, this.binding)) {
				this.#owned.add(this.ownershipKey(file.path));
			}
			if (target !== undefined) {
				this.#revisions.set(target, (this.#revisions.get(target) ?? 0) + 1);
			}
		}
	}
	async #scanAncestors(): Promise<AncestorScan> {
		const file = this.#source.file;
		if (file === undefined) {
			return { resolvedScopes: [], lexicalRoots: [], missing: [] };
		}
		if (this.#ancestorScanPending === undefined) {
			const pending = scanSourceEntries(file)
				.then(({ entries, missing }) => {
					const scopes = scopesOf(bindingsOf(entries));
					const resolvedScopes = resolveNoteScopes(scopes);
					const scan: AncestorScan = {
						resolvedScopes,
						lexicalRoots: collectLexicalRoots(resolvedScopes),
						missing,
					};
					this.#ancestorScan = scan;
					return scan;
				})
				.finally(() => {
					if (this.#ancestorScanPending === pending) {
						this.#ancestorScanPending = undefined;
					}
				});
			this.#ancestorScanPending = pending;
		}
		return this.#ancestorScanPending;
	}
	async #loadAncestorScopes(): Promise<{
		readonly scan: AncestorScan;
		readonly cached: boolean;
	}> {
		if (this.#ancestorScanPending !== undefined) {
			return { scan: await this.#ancestorScanPending, cached: false };
		}
		if (
			this.#ancestorScan !== undefined &&
			!this.#ancestorScan.missing.some((path) => existsSync(path))
		) {
			return { scan: this.#ancestorScan, cached: true };
		}
		return { scan: await this.#scanAncestors(), cached: false };
	}
	async resolvedAncestorScopes(): Promise<readonly ResolvedNoteScope[]> {
		return (await this.#loadAncestorScopes()).scan.resolvedScopes;
	}
	async #resolveScope(selector: string): Promise<{
		readonly scope: NoteScope;
		readonly manifest: ForkBinding | undefined;
	}> {
		const directory = canonicalPath(selector);
		const matchesResolved = (item: ResolvedNoteScope) =>
			samePath(item.canonicalDirectory, directory);
		const known = this.resolvedScopes.find(matchesResolved);
		if (known !== undefined) {
			return { scope: known.scope, manifest: undefined };
		}
		const manifest = await readManifest(directory, this.manifests);
		if (
			manifest !== undefined &&
			(samePath(manifest.root, this.binding.root) ||
				samePath(canonicalPath(manifest.root), canonicalPath(this.binding.root))) &&
			inside(canonicalPath(forksDirectory(this.binding.root)), directory)
		) {
			return { scope: manifest, manifest };
		}
		const { scan, cached } = await this.#loadAncestorScopes();
		const ancestor = scan.resolvedScopes.find(matchesResolved);
		if (ancestor !== undefined) {
			return { scope: ancestor.scope, manifest: undefined };
		}
		if (cached && this.#source.file !== undefined) {
			const refreshed = (await this.#scanAncestors()).resolvedScopes.find(matchesResolved);
			if (refreshed !== undefined) {
				return { scope: refreshed.scope, manifest: undefined };
			}
		}
		throw new Error(
			`Unknown notes scope ${JSON.stringify(selector)}. Omit scope for this session's notes, or copy a scope selector from notes list/search.`,
		);
	}
	async selectScope(selector: string): Promise<NoteScope> {
		return (await this.#resolveScope(selector)).scope;
	}
	async selectScopeInventory(
		selector: string,
	): Promise<{ readonly scope: NoteScope; readonly manifest: ForkBinding | undefined }> {
		const resolved = await this.#resolveScope(selector);
		if (resolved.manifest !== undefined || resolved.scope.scope === "") {
			return { scope: resolved.scope, manifest: resolved.manifest };
		}
		return {
			scope: resolved.scope,
			manifest: await readManifest(scopeDirectory(resolved.scope), this.manifests),
		};
	}
	referenceResolver(
		options: {
			readonly ancestorEntries?: readonly EntryLike[] | undefined;
			readonly currentEntries?: readonly EntryLike[] | undefined;
			readonly signal?: AbortSignal | undefined;
			readonly swallowAncestorErrors?: boolean | undefined;
			readonly loadAncestorEntries?: (() => Promise<readonly EntryLike[]>) | undefined;
		} = {},
	): ResolveReference | undefined {
		const source = this.binding.kind === "fork" ? this.binding.source : null;
		if (source === null) {
			return undefined;
		}
		let currentEntries = options.currentEntries;
		const readCurrentEntries = (): readonly EntryLike[] => {
			currentEntries ??= this.entries;
			return currentEntries;
		};
		const combineEntries = (live: readonly EntryLike[]): readonly EntryLike[] =>
			mergeNoteEntries(readCurrentEntries(), live.length > 0 ? live : this.#source.entries);
		const fetchAncestors =
			options.loadAncestorEntries ??
			(async (): Promise<readonly EntryLike[]> =>
				options.swallowAncestorErrors === true
					? await this.ancestorEntries(options.signal).catch(() => {
							options.signal?.throwIfAborted();
							return [];
						})
					: await this.ancestorEntries(options.signal));
		const loadEntries =
			options.ancestorEntries !== undefined
				? undefined
				: async (): Promise<readonly EntryLike[]> => combineEntries(await fetchAncestors());
		const resolver = createReferenceResolver(
			options.ancestorEntries === undefined ? [] : combineEntries(options.ancestorEntries),
			{
				manifests: this.manifests,
				loadEntries,
				localEntries:
					options.ancestorEntries === undefined ? readCurrentEntries : undefined,
				sourceFile: this.#source.file,
				signal: options.signal,
			},
		);
		return (path, resolveOptions) => resolver.resolve(source, path, resolveOptions);
	}
	async ancestorEntries(signal?: AbortSignal): Promise<readonly EntryLike[]> {
		return this.binding.kind === "fork" && this.binding.source !== null
			? referenceSourceEntries(this.#source.file, this.binding.source, signal)
			: [];
	}
	async access(
		path: string,
		options: {
			readonly scope?: string | undefined;
			readonly includeDirectories?: boolean | undefined;
			readonly signal?: AbortSignal | undefined;
			readonly reference?: ResolveReference | undefined;
		} = {},
	): Promise<NoteAccess> {
		options.signal?.throwIfAborted();
		if (options.scope !== undefined) {
			const scope = await this.selectScope(options.scope);
			const relative = noteRelative(
				path,
				process.platform,
				isCaseInsensitiveNotesRoot(scope.root),
			);
			return {
				kind: sameScope(scope, this.binding) ? "own" : "inherited",
				address: addressIn(scope, relative),
				path: notePath(scope, relative),
			};
		}
		const relative = scopeNoteRelative(this.binding, path);
		if (this.#ownsPath(relative)) {
			return {
				kind: "own",
				address: addressIn(this.binding, relative),
				path: notePath(this.binding, relative),
			};
		}
		const resolver =
			options.reference ??
			this.referenceResolver({
				signal: options.signal,
				swallowAncestorErrors: true,
			});
		const reference = await resolver?.(relative, options);
		options.signal?.throwIfAborted();
		return reference === undefined
			? {
					kind: "own",
					address: addressIn(this.binding, relative),
					path: notePath(this.binding, relative),
				}
			: { kind: "inherited", address: reference, path: notePath(reference, relative) };
	}
	async adopt(path: string, call: NoteCall, signal?: AbortSignal): Promise<Adoption> {
		const relative = noteRelative(path, process.platform, this.#caseInsensitive);
		const access = await this.access(relative, { includeDirectories: false, signal });
		if (access.kind === "own") {
			return "owned";
		}
		const source = access.address;
		const sourceManifest =
			source.scope === ""
				? undefined
				: await readManifest(scopeDirectory(source), this.manifests);
		const caseInsensitive = isCaseInsensitiveNotesRoot(source.root);
		const sourceKey = noteOwnershipKey(source.path, caseInsensitive);
		const sourceSeed = sourceManifest?.seeds.find(
			(seed) => noteOwnershipKey(seed.path, caseInsensitive) === sourceKey,
		);
		const result = await adoptNote(this.binding, {
			path: relative,
			source,
			lineage: sourceSeed?.lineage ?? source,
			anchors: [],
		});
		if (result.kind === "failed") {
			throw result.error;
		}
		this.record(
			[
				{
					root: this.binding.root,
					scope: this.binding.scope,
					path: relative,
					kind: "adopt",
					...(result.kind === "verified" ? { seed: result.seed } : {}),
				},
			],
			call,
		);
		if (result.kind === "unverified") {
			throw new Error(
				`Private copy created at ${notePath(this.binding, relative)}; source not edited, but copy verification failed. Read the private copy before retrying.`,
				{ cause: result.error },
			);
		}
		try {
			await saveAdoption(this.binding, result.seed);
		} catch (error) {
			throw new Error(
				`Private copy created at ${notePath(this.binding, relative)}; source not edited, but its adoption manifest could not be saved. Read the private copy before retrying.`,
				{ cause: error },
			);
		}
		return "adopted";
	}
	async prepareWrite(signal?: AbortSignal): Promise<void> {
		await ensureManifest(this.binding, this.manifests, signal);
	}
}
function sessionKey(ctx: ExtensionContext): string {
	const header = ctx.sessionManager.getHeader();
	if (header === null) {
		throw new Error("Pi session header is required for notes.");
	}
	return `${header.id}\0${header.timestamp}`;
}
export type NotesStore = {
	readonly get: (ctx: ExtensionContext, tracking?: ExecutionCwdQuery) => Promise<SessionNotes>;
	readonly recovery: (ctx: ExtensionContext) => NotesRecovery;
	readonly startCall: (id: string, parent: string | undefined) => NoteCall;
	readonly finishCall: (id: string) => void;
	readonly clearCalls: () => void;
	readonly call: (id: string) => NoteCall;
};
type SessionState =
	| { readonly kind: "initializing"; readonly value: Promise<SessionNotes> }
	| { readonly kind: "ready"; readonly value: SessionNotes };
/** A visited project's later binding does not relocate the session's launch project. */
function launchOverride(
	manager: NotesManager,
	root: string,
	bindings: readonly NoteBinding[],
): string | undefined {
	const header = manager.getHeader();
	if (header === null) {
		return;
	}
	const own = bindings.filter((item) => sameOwner(item.owner, header));
	return own.some((item) => samePath(item.root, root)) ? undefined : own.at(-1)?.root;
}
/** Share a snapshot within one lookup without scanning the journal on a warm store lookup. */
function lazyNoteJournal(manager: NotesManager): () => NoteJournal {
	let journal: NoteJournal | undefined;
	return () => {
		if (journal === undefined) {
			const entries = sessionEntriesMetadata(manager);
			journal = { entries, bindings: bindingsOf(entries) };
		}
		return journal;
	};
}
/** Foreign bindings are ancestry, never writable destinations. A fork has one owner across roots. */
function recoveryScopes(
	header: NoteOwner & { readonly parentSession?: string | undefined },
	journal: NoteJournal,
	destination: string | undefined,
	sessions: ReadonlyMap<string, SessionState>,
): NotesRecovery {
	const persisted = journal.bindings;
	const own = persisted.filter((binding) => sameOwner(binding.owner, header));
	const inherited = own.length !== persisted.length;
	for (const state of sessions.values()) {
		if (state.kind === "ready" && sameOwner(state.value.binding.owner, header)) {
			own.push(state.value.binding);
		}
	}
	const privateBindings = own.filter((item) => item.kind === "fork");
	const isFork = header.parentSession !== undefined || inherited || privateBindings.length > 0;
	const candidates = isFork ? privateBindings : own;
	const binding =
		destination === undefined
			? undefined
			: candidates.findLast((item) => samePath(item.root, destination));
	return {
		...journal,
		binding,
		destination,
		fork: isFork
			? { owner: header, directories: [...new Set(privateBindings.map(scopeDirectory))] }
			: undefined,
	};
}
const MAX_TRACKED_CALLS = 1_024;
/** Only file classification may reuse a resolution. A cwd change evicts the entire lookup. */
export function createNotesRootResolver() {
	const cache = new BoundedCache<string, string>({ maxEntries: 1, ttlMs: 2_000 });
	return (cwd: string, purpose?: "tracking", agentDir = availableAgentDir()): string => {
		const key = `${agentDir ?? ""}\0${cwd}`;
		const cached = purpose === "tracking" ? cache.get(key) : undefined;
		if (cached !== undefined) {
			return cached;
		}
		cache.clear();
		const root = canonicalPath(notesDir(cwd, agentDir));
		cache.set(key, root);
		return root;
	};
}
export function createNotesStore(pi: NotesApi): NotesStore {
	const sessions = new Map<string, SessionState>();
	const calls = new BoundedCache<string, string>({
		maxEntries: MAX_TRACKED_CALLS,
		touchOnGet: true,
	});
	const resolveRoot = createNotesRootResolver();
	// Without a directory owner, preserve a resumed session's explicitly different binding.
	// A binding created here must never pin a checkout or symlink to its previous target.
	let owner: string | undefined;
	let launch: { readonly pinned: string | undefined } | undefined;
	// Recovery can be the first operation after a resume. Select ownership before either
	// lookup, without creating a writable binding or publishing a fork snapshot.
	const selectOwner = (ctx: ExtensionContext) => {
		const key = sessionKey(ctx);
		if (owner !== key) {
			sessions.clear();
			launch = undefined;
			owner = key;
		}
	};
	const targetNotesRoot = (
		ctx: ExtensionContext,
		readJournal: () => NoteJournal,
		tracking?: ExecutionCwdQuery,
	): string => {
		selectOwner(ctx);
		const queried = tracking ?? queryExecutionCwd(pi.events, ctx);
		const cwd = queried.resolve();
		const agentDir = availableAgentDir(ctx);
		let root = resolveRoot(cwd, tracking === undefined ? undefined : "tracking", agentDir);
		if (tracking !== undefined && !sessions.has(root)) {
			root = resolveRoot(cwd, undefined, agentDir);
		}
		if (queried.active) {
			return root;
		}
		launch ??= { pinned: launchOverride(ctx.sessionManager, root, readJournal().bindings) };
		return launch.pinned ?? root;
	};

	const get = (ctx: ExtensionContext, tracking?: ExecutionCwdQuery): Promise<SessionNotes> => {
		const readJournal = lazyNoteJournal(ctx.sessionManager);
		let key: string;
		let journal: NoteJournal;
		try {
			key = targetNotesRoot(ctx, readJournal, tracking);
			const existing = sessions.get(key);
			if (existing !== undefined) {
				return existing.kind === "initializing"
					? existing.value
					: Promise.resolve(existing.value);
			}
			journal = readJournal();
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
		const initialized = loadNotesBinding(ctx.sessionManager, key, journal)
			.then(({ binding, source, created }) => {
				const session = new SessionNotes(pi, binding, ctx.sessionManager, source, journal);
				if (sessions.get(key)?.value === initialized) {
					if (created) {
						pi.appendEntry(NOTES_BINDING, binding);
					}
					sessions.set(key, { kind: "ready", value: session });
				}
				return session;
			})
			.catch((error: unknown) => {
				if (sessions.get(key)?.value === initialized) {
					sessions.delete(key);
				}
				throw error;
			});
		sessions.set(key, { kind: "initializing", value: initialized });
		return initialized;
	};
	return {
		get,
		startCall(id, parent) {
			const rootId = parent === undefined ? id : (calls.get(parent) ?? parent);
			calls.set(id, rootId);
			return { id, rootId };
		},
		finishCall(id) {
			calls.delete(id);
		},
		clearCalls() {
			calls.clear();
		},
		call: (id) => ({ id, rootId: calls.get(id) ?? id }),
		recovery: (ctx: ExtensionContext) => {
			const readJournal = lazyNoteJournal(ctx.sessionManager);
			let destination: string | undefined;
			try {
				destination = targetNotesRoot(ctx, readJournal);
			} catch {
				// No relative address is trustworthy while the execution directory is unavailable.
			}
			const header = ctx.sessionManager.getHeader();
			const journal = readJournal();
			return header === null
				? { ...journal, binding: undefined, destination: undefined, fork: undefined }
				: recoveryScopes(header, journal, destination, sessions);
		},
	};
}
