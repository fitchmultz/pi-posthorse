import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EntryLike, ProjectedEntry } from "./contracts.ts";
import { notesDir } from "./files.ts";
import {
	queryExecutionCwd,
	sessionBranchMetadata,
	sessionEntriesMetadata,
	type EventHost,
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
	sameOwner,
	sameScope,
	scopeDirectory,
	scopeNoteRelative,
	scopesOf,
	type NoteAddress,
	type NoteBinding,
	type NoteScope,
	type NoteTouchRecord,
} from "./note-scopes.ts";
import { noteLookupKey } from "./paths.ts";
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
	readonly missing: readonly string[];
};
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
	#ancestorScan: AncestorScan | undefined;
	#ancestorScanPending: Promise<readonly NoteScope[]> | undefined;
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
		if (source.file === undefined || source.entries.length > 0 || source.missing.length > 0) {
			this.#ancestorScan = { scopes: [], missing: source.missing };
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
	async #scanAncestors(): Promise<readonly NoteScope[]> {
		const file = this.#source.file;
		if (file === undefined) {
			return [];
		}
		if (this.#ancestorScanPending === undefined) {
			const pending = scanSourceEntries(file)
				.then(({ entries, missing }) => {
					const scopes = scopesOf(entries);
					this.#ancestorScan = { scopes, missing };
					return scopes;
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
		readonly scopes: readonly NoteScope[];
		readonly cached: boolean;
	}> {
		if (this.#ancestorScanPending !== undefined) {
			return { scopes: await this.#ancestorScanPending, cached: false };
		}
		if (
			this.#ancestorScan !== undefined &&
			!this.#ancestorScan.missing.some((path) => existsSync(path))
		) {
			return { scopes: this.#ancestorScan.scopes, cached: true };
		}
		return { scopes: await this.#scanAncestors(), cached: false };
	}
	async ancestorScopes(): Promise<readonly NoteScope[]> {
		return (await this.#loadAncestorScopes()).scopes;
	}
	async selectScope(selector: string): Promise<NoteScope> {
		const directory = canonicalPath(selector);
		const matches = (scope: NoteScope) => canonicalPath(scopeDirectory(scope)) === directory;
		const known = this.scopes.find(matches);
		if (known !== undefined) {
			return known;
		}
		const manifest = await readManifest(directory);
		if (
			manifest !== undefined &&
			manifest.root === this.binding.root &&
			inside(join(this.binding.root, ".forks"), directory)
		) {
			return manifest;
		}
		const { scopes, cached } = await this.#loadAncestorScopes();
		const ancestor = scopes.find(matches);
		if (ancestor !== undefined) {
			return ancestor;
		}
		if (cached && this.#source.file !== undefined) {
			const refreshed = (await this.#scanAncestors()).find(matches);
			if (refreshed !== undefined) {
				return refreshed;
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
	readonly call: (id: string) => NoteCall;
};
type SessionState =
	| { readonly kind: "initializing"; readonly value: Promise<SessionNotes> }
	| { readonly kind: "ready"; readonly value: SessionNotes };
function targetNotesRoot(pi: NotesApi, ctx: ExtensionContext): string {
	const queried = queryExecutionCwd(pi.events, ctx);
	if (queried.active) {
		return canonicalPath(notesDir(queried.resolve()));
	}
	const bindings = bindingsOf(sessionEntriesMetadata(ctx.sessionManager));
	const header = ctx.sessionManager.getHeader();
	return (
		bindings.findLast((binding) => header !== null && sameOwner(binding.owner, header))?.root ??
		canonicalPath(notesDir(ctx.cwd))
	);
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

	const get = (ctx: ExtensionContext): Promise<SessionNotes> => {
		const ownerKey = sessionKey(ctx);
		let root: string;
		try {
			root = targetNotesRoot(pi, ctx);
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
			calls.set(id, rootId);
			return { id, rootId };
		},
		finishCall(id) {
			calls.delete(id);
		},
		call: (id) => ({ id, rootId: calls.get(id) ?? id }),
		recovery: (ctx: ExtensionContext) => {
			const ownerKey = sessionKey(ctx);
			try {
				const root = targetNotesRoot(pi, ctx);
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
