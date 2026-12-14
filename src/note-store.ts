import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EntryLike, ProjectedEntry } from "./contracts.ts";
import { createEpochCache, type EpochValue } from "./epoch-cache.ts";
import { notesDir } from "./files.ts";
import {
	queryExecutionCwd,
	sessionBranchMetadata,
	sessionEntriesMetadata,
	sessionEntry,
	type EventHost,
	type SessionHost,
} from "./host.ts";
import { adoptNote, ensureManifest, readManifest, saveAdoption } from "./note-snapshots.ts";
import {
	loadNotesBinding,
	resolveReference,
	scanSourceEntries,
	sourceEntries,
	type NoteSource,
} from "./note-provenance.ts";
import {
	NOTES_BINDING,
	NOTES_TOUCH,
	addressIn,
	bindingsOf,
	canonicalPath,
	inside,
	notePath,
	noteRelative,
	ownedPaths,
	parseBinding,
	resolveNoteScopes,
	sameOwner,
	sameScope,
	scopeDirectory,
	scopeNoteRelative,
	scopesOf,
	type NoteAddress,
	type NoteBinding,
	type NoteOwner,
	type NoteScope,
	type NoteTouchRecord,
	type ResolvedNoteScope,
} from "./note-scopes.ts";
import { noteLookupKey, toPosixSlashes } from "./paths.ts";
import type { NotesRecovery } from "./note-evidence.ts";

type NotesManager = ExtensionContext["sessionManager"];
/** The journal and event members the notes store borrows; the host's full API satisfies these. */
type NotesApi = Pick<ExtensionAPI, "appendEntry"> & {
	readonly events?: EventHost | undefined;
};
export type NoteCall = { readonly id: string; readonly rootId: string };
type Adoption = "owned" | "adopted";
type AncestorScan = {
	readonly scopes: readonly NoteScope[];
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
		text.includes("/.pi/notes/") ||
		text.includes("/.forks/") ||
		text.includes("/.pi/package-notes/")
	);
}
/**
 * One note path as this session may use it: a private copy it can write (own scope, whether or not
 * the file exists yet), or an inherited file it reads in place and copies on first edit.
 */
export type NoteAccess =
	| { readonly kind: "own"; readonly address: NoteAddress; readonly path: string }
	| { readonly kind: "inherited"; readonly address: NoteAddress; readonly path: string };
export class SessionNotes {
	readonly #pi: NotesApi;
	readonly binding: NoteBinding;
	readonly #manager: NotesManager;
	readonly #source: NoteSource;
	readonly #owned: Set<string>;
	readonly scopes: readonly NoteScope[];
	readonly resolvedScopes: readonly ResolvedNoteScope[];
	readonly #lexicalRoots: readonly string[];
	#ancestorScan: AncestorScan | undefined;
	#ancestorScanPending: Promise<AncestorScan> | undefined;
	readonly #revisions = new Map<string, number>();
	constructor(pi: NotesApi, binding: NoteBinding, manager: NotesManager, source: NoteSource) {
		this.#pi = pi;
		this.binding = binding;
		this.#manager = manager;
		this.#source = source;
		const entries = sessionEntriesMetadata(manager);
		this.#owned = ownedPaths(binding, entries);
		this.scopes = [
			binding,
			{ root: binding.root, scope: "" },
			...(binding.kind === "fork" && binding.source !== null ? [binding.source] : []),
			...scopesOf([...entries, ...source.entries]),
		];
		this.resolvedScopes = resolveNoteScopes(this.scopes);
		this.#lexicalRoots = collectLexicalRoots(this.resolvedScopes);
		if (source.file === undefined || source.entries.length > 0 || source.missing.length > 0) {
			this.#ancestorScan = {
				scopes: [],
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
		return this.#revisions.get(canonicalPath(path)) ?? 0;
	}
	get recovery(): NotesRecovery {
		return { binding: this.binding, entries: sessionEntriesMetadata(this.#manager) };
	}
	/** A project session owns its whole scope; a fork owns recorded paths and files it already has. */
	#ownsPath(path: string): boolean {
		return (
			this.binding.kind === "project" ||
			this.#owned.has(noteLookupKey(path)) ||
			existsSync(notePath(this.binding, path))
		);
	}
	record(files: NoteTouchRecord["files"], call: NoteCall): void {
		if (files.length === 0) {
			return;
		}
		const normalized = files.map((file) => ({ ...file, path: noteRelative(file.path) }));
		for (const file of normalized) {
			if (file.kind !== "read" && sameScope(file, this.binding)) {
				this.#owned.add(noteLookupKey(file.path));
				const path = canonicalPath(notePath(file, file.path));
				this.#revisions.set(path, this.revision(path) + 1);
			}
		}
		this.#pi.appendEntry(NOTES_TOUCH, {
			version: 1,
			owner: this.binding.owner,
			scope: { root: this.binding.root, scope: this.binding.scope },
			rootToolCallId: call.rootId,
			toolCallId: call.id,
			files: normalized,
		} satisfies NoteTouchRecord);
	}
	async #scanAncestors(): Promise<AncestorScan> {
		const file = this.#source.file;
		if (file === undefined) {
			return { scopes: [], resolvedScopes: [], lexicalRoots: [], missing: [] };
		}
		if (this.#ancestorScanPending === undefined) {
			const pending = scanSourceEntries(file)
				.then(({ entries, missing }) => {
					const scopes = scopesOf(entries);
					const resolvedScopes = resolveNoteScopes(scopes);
					const scan: AncestorScan = {
						scopes,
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
	async ancestorScopes(): Promise<readonly NoteScope[]> {
		return (await this.#loadAncestorScopes()).scan.scopes;
	}
	async resolvedAncestorScopes(): Promise<readonly ResolvedNoteScope[]> {
		return (await this.#loadAncestorScopes()).scan.resolvedScopes;
	}
	async selectScope(selector: string): Promise<NoteScope> {
		const directory = canonicalPath(selector);
		const matchesResolved = (item: ResolvedNoteScope) => item.canonicalDirectory === directory;
		const known = this.resolvedScopes.find(matchesResolved);
		if (known !== undefined) {
			return known.scope;
		}
		const manifest = await readManifest(directory);
		if (
			manifest !== undefined &&
			manifest.root === this.binding.root &&
			inside(join(this.binding.root, ".forks"), directory)
		) {
			return manifest;
		}
		const { scan, cached } = await this.#loadAncestorScopes();
		const ancestor = scan.resolvedScopes.find(matchesResolved);
		if (ancestor !== undefined) {
			return ancestor.scope;
		}
		if (cached && this.#source.file !== undefined) {
			const refreshed = (await this.#scanAncestors()).resolvedScopes.find(matchesResolved);
			if (refreshed !== undefined) {
				return refreshed.scope;
			}
		}
		throw new Error(
			`Unknown notes scope ${JSON.stringify(selector)}. Omit scope for this session's notes, or copy a scope selector from notes list/search.`,
		);
	}
	async #reference(
		path: string,
		options: {
			readonly includeDirectories?: boolean | undefined;
			readonly signal?: AbortSignal | undefined;
			readonly sourceEntries?: readonly EntryLike[] | undefined;
		} = {},
	): Promise<NoteAddress | undefined> {
		if (this.binding.kind !== "fork" || this.binding.source === null) {
			return;
		}
		const live =
			options.sourceEntries ?? (await sourceEntries(this.#source.file, options.signal));
		const entries = [
			...sessionEntriesMetadata(this.#manager),
			...(live.length > 0 ? live : this.#source.entries),
		];
		return resolveReference(this.binding.source, path, entries, {
			includeDirectories: options.includeDirectories,
		});
	}
	async ancestorEntries(signal?: AbortSignal): Promise<readonly EntryLike[]> {
		return this.binding.kind === "fork" && this.binding.source !== null
			? sourceEntries(this.#source.file, signal)
			: [];
	}
	async access(
		path: string,
		options: {
			readonly scope?: string | undefined;
			readonly includeDirectories?: boolean | undefined;
			readonly signal?: AbortSignal | undefined;
			readonly sourceEntries?: readonly EntryLike[] | undefined;
		} = {},
	): Promise<NoteAccess> {
		if (options.scope !== undefined) {
			const relative = noteRelative(path);
			const scope = await this.selectScope(options.scope);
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
		const reference = await this.#reference(relative, {
			includeDirectories: options.includeDirectories,
			signal: options.signal,
			sourceEntries: options.sourceEntries,
		});
		return reference === undefined
			? {
					kind: "own",
					address: addressIn(this.binding, relative),
					path: notePath(this.binding, relative),
				}
			: { kind: "inherited", address: reference, path: notePath(reference, relative) };
	}
	async adopt(path: string, call: NoteCall): Promise<Adoption> {
		const relative = noteRelative(path);
		const access = await this.access(relative, { includeDirectories: false });
		if (access.kind === "own") {
			return "owned";
		}
		const result = await adoptNote(this.binding, {
			path: relative,
			source: access.address,
			lineage: access.address,
			anchors: [],
		});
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
	async prepareWrite(): Promise<void> {
		await ensureManifest(this.binding);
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
	readonly get: (ctx: ExtensionContext) => Promise<SessionNotes>;
	readonly recovery: (ctx: ExtensionContext) => NotesRecovery | undefined;
	readonly startCall: (id: string, parent: string | undefined) => NoteCall;
	readonly finishCall: (id: string) => void;
	readonly clearCalls: () => void;
	readonly call: (id: string) => NoteCall;
};
type SessionState =
	| { readonly kind: "initializing"; readonly value: Promise<SessionNotes> }
	| { readonly kind: "ready"; readonly value: SessionNotes };
type CanonicalDirCacheEntry = {
	readonly canonical: string;
	readonly expiresAt: number;
};
const CANONICAL_DIR_TTL_MS = 2_000;
const CANONICAL_DIR_MAX = 64;
function createCanonicalNotesDirCache(): (cwd: string) => string {
	const cache = new Map<string, CanonicalDirCacheEntry>();
	return (cwd) => {
		const raw = notesDir(cwd);
		const now = performance.now();
		const cached = cache.get(raw);
		if (cached !== undefined && cached.expiresAt > now) {
			return cached.canonical;
		}
		const canonical = canonicalPath(raw);
		cache.delete(raw);
		if (cache.size >= CANONICAL_DIR_MAX) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) {
				cache.delete(oldest);
			}
		}
		cache.set(raw, { canonical, expiresAt: now + CANONICAL_DIR_TTL_MS });
		return canonical;
	};
}
function bindingRootInTail(
	manager: SessionHost,
	leaf: EntryLike | undefined,
	previous: EpochValue<string | undefined>,
	owner: NoteOwner,
): { readonly extended: boolean; readonly root: string | undefined } {
	for (let entry = leaf; entry !== undefined; entry = sessionEntry(manager, entry.parentId)) {
		if (entry === previous.identity.leaf) {
			return { extended: true, root: previous.value };
		}
		if (entry.type === "custom" && entry.customType === NOTES_BINDING) {
			const parsed = parseBinding(entry.data);
			if (parsed !== undefined && sameOwner(parsed.owner, owner)) {
				return { extended: true, root: parsed.root };
			}
		}
	}
	return { extended: false, root: undefined };
}
function ownerBindingRoot(manager: NotesManager, owner: NoteOwner): string | undefined {
	const bindings = bindingsOf(sessionEntriesMetadata(manager));
	return bindings.findLast((binding) => sameOwner(binding.owner, owner))?.root;
}
function createBoundRootReader(): {
	readonly read: (ctx: ExtensionContext) => string | undefined;
	readonly reset: () => void;
} {
	let currentManager: NotesManager | undefined;
	const cache = createEpochCache<string | undefined>((ctx, identity, previous) => {
		const manager = currentManager;
		if (manager === undefined) {
			return;
		}
		const header = manager.getHeader();
		if (header === null) {
			return;
		}
		if (previous !== undefined && previous.identity.leaf !== undefined) {
			const tail = bindingRootInTail(ctx.sessionManager, identity.leaf, previous, header);
			if (tail.extended) {
				return tail.root;
			}
		}
		return ownerBindingRoot(manager, header);
	});
	return {
		read: (ctx) => {
			if (ctx.sessionManager.getLeafId() === null) {
				const header = ctx.sessionManager.getHeader();
				return header === null ? undefined : ownerBindingRoot(ctx.sessionManager, header);
			}
			currentManager = ctx.sessionManager;
			try {
				return cache.read(ctx);
			} finally {
				currentManager = undefined;
			}
		},
		reset: () => {
			cache.reset();
		},
	};
}
function pruneForeignSessionEntries(
	sessions: Map<string, SessionState>,
	ownerPrefix: string,
): void {
	for (const key of sessions.keys()) {
		if (!key.startsWith(ownerPrefix)) {
			sessions.delete(key);
		}
	}
}
function latestReadyRecovery(
	sessions: ReadonlyMap<string, SessionState>,
	ownerPrefix: string,
): NotesRecovery | undefined {
	let latest: SessionNotes | undefined;
	for (const [key, state] of sessions) {
		if (key.startsWith(ownerPrefix) && state.kind === "ready") {
			latest = state.value;
		}
	}
	return latest?.recovery;
}
export function createNotesStore(pi: NotesApi): NotesStore {
	const sessions = new Map<string, SessionState>();
	const calls = new Map<string, string>();
	const canonicalNotesDir = createCanonicalNotesDirCache();
	const boundRoot = createBoundRootReader();
	const targetNotesRoot = (ctx: ExtensionContext): string => {
		const queried = queryExecutionCwd(pi.events, ctx);
		if (queried.active) {
			return canonicalNotesDir(queried.resolve());
		}
		return boundRoot.read(ctx) ?? canonicalNotesDir(ctx.cwd);
	};

	const get = (ctx: ExtensionContext): Promise<SessionNotes> => {
		const ownerKey = sessionKey(ctx);
		let root: string;
		try {
			root = targetNotesRoot(ctx);
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
		const key = `${ownerKey}\0${root}`;
		const existing = sessions.get(key);
		if (existing !== undefined) {
			return existing.kind === "initializing"
				? existing.value
				: Promise.resolve(existing.value);
		}
		const initialized = loadNotesBinding(ctx.sessionManager, root)
			.then(({ binding, source, created }) => {
				const session = new SessionNotes(pi, binding, ctx.sessionManager, source);
				if (sessions.get(key)?.value === initialized) {
					if (created) {
						pi.appendEntry(NOTES_BINDING, binding);
						boundRoot.reset();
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
		pruneForeignSessionEntries(sessions, `${ownerKey}\0`);
		sessions.set(key, { kind: "initializing", value: initialized });
		return initialized;
	};
	return {
		get,
		startCall(id, parent) {
			const rootId = parent === undefined ? id : (calls.get(parent) ?? parent);
			calls.delete(id);
			if (calls.size >= 1_024) {
				const oldest = calls.keys().next().value;
				if (oldest !== undefined) {
					calls.delete(oldest);
				}
			}
			calls.set(id, rootId);
			return { id, rootId };
		},
		finishCall(id) {
			calls.delete(id);
		},
		clearCalls() {
			calls.clear();
			boundRoot.reset();
		},
		call: (id) => ({ id, rootId: calls.get(id) ?? id }),
		recovery: (ctx: ExtensionContext) => {
			const ownerKey = sessionKey(ctx);
			try {
				const root = targetNotesRoot(ctx);
				const state = sessions.get(`${ownerKey}\0${root}`);
				if (state?.kind === "ready") {
					return state.value.recovery;
				}
			} catch {
				return latestReadyRecovery(sessions, `${ownerKey}\0`);
			}
			return latestReadyRecovery(sessions, `${ownerKey}\0`);
		},
	};
}
