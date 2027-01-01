import type { Stats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BoundedCache, matchesStat } from "./bounded-cache.ts";
import { errorCode, presentText } from "./core-contracts.ts";
import { isHiddenNoteName } from "./files.ts";
import {
	canonicalPath,
	forksDirectory,
	inside,
	isCaseInsensitiveNotesRoot,
	noteOwnershipKey,
	notePath,
	scopeDirectory,
	type NoteIdentity,
	type NoteScope,
} from "./note-scopes.ts";
import { fileIdentity } from "./note-snapshots.ts";

export type NoteFile = NoteIdentity & { readonly path: string };
/** Maximum overlapped stats; 256 measured equivalent on the 212,751-note tree and faster on small temp trees. */
const WALK_BATCH = 256;
/** A dangling alias or symlink loop cannot be inventoried; skip it without aborting the walk. */
function ignoreMissingOrLoop(error: unknown): undefined {
	const code = errorCode(error);
	if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
		throw error instanceof Error ? error : new Error(String(error));
	}
}
function statIfPresent(path: string) {
	return stat(path).catch(ignoreMissingOrLoop);
}

type Entry = {
	readonly path: string;
	readonly alias: boolean;
	readonly folder: boolean;
};
type Directory = {
	identity: NoteIdentity | undefined;
	readonly entries: readonly Entry[];
};
type Listing = {
	readonly directories: readonly NoteFile[];
	readonly ordered: readonly NoteFile[];
	readonly sorted: readonly NoteFile[];
};

async function validate(
	items: readonly NoteFile[],
	signal: AbortSignal | undefined,
	accept: (item: NoteFile, info: Readonly<Stats>, index: number) => boolean,
) {
	for (let start = 0; start < items.length; start += WALK_BATCH) {
		signal?.throwIfAborted();
		const batch = items.slice(start, start + WALK_BATCH);
		const stats = await Promise.all(batch.map((item) => statIfPresent(item.path)));
		if (
			!batch.every((item, index) => {
				const current = stats[index];
				return current !== undefined && accept(item, current, start + index);
			})
		) {
			return false;
		}
	}
	return true;
}

class ScopeInventory {
	readonly #directories = new Map<string, Directory>();
	readonly #files = new Map<string, NoteFile>();
	readonly #listings = new BoundedCache<string, Listing>({ maxEntries: 64 });
	readonly #caseInsensitive: boolean;

	constructor(caseInsensitive: boolean) {
		this.#caseInsensitive = caseInsensitive;
	}

	#key(path: string): string {
		return noteOwnershipKey(path, this.#caseInsensitive);
	}

	// A recorded edit must replace even a file whose filesystem timestamps did not tick.
	// Ancestor views compare their ordered leaves, including this new object, on the next walk.
	invalidate(root: string, path: string, deleted: boolean): void {
		const known = this.#files.delete(this.#key(path));
		if (known && !deleted) {
			return;
		}
		// An unlisted leaf may have created several missing directories. Refresh the
		// first cached parent even on filesystems with coarse directory timestamps.
		let refreshNames = true;
		for (let parent = dirname(path); ; parent = dirname(parent)) {
			const key = this.#key(parent);
			this.#listings.delete(key);
			const directory = this.#directories.get(key);
			if (refreshNames && directory !== undefined) {
				directory.identity = undefined;
				refreshNames = false;
			}
			if (key === this.#key(root) || parent === dirname(parent)) {
				break;
			}
		}
	}

	file(path: string, info: NoteIdentity): NoteFile {
		const key = this.#key(path);
		const prior = this.#files.get(key);
		if (prior?.path === path && matchesStat(prior, info)) {
			return prior;
		}
		const file = { path, ...fileIdentity(info) };
		this.#files.set(key, file);
		return file;
	}

	remove(path: string): void {
		const key = this.#key(path);
		this.#files.delete(key);
		this.#listings.delete(key);
		const directory = this.#directories.get(key);
		if (directory !== undefined) {
			this.#directories.delete(key);
			for (const entry of directory.entries) {
				this.remove(entry.path);
			}
		}
	}

	async entries(directory: string, info: NoteIdentity): Promise<readonly Entry[]> {
		const key = this.#key(directory);
		const prior = this.#directories.get(key);
		if (prior?.identity !== undefined && matchesStat(prior.identity, info)) {
			return prior.entries;
		}
		const names = await readdir(directory, { withFileTypes: true });
		const entries = names
			.filter((entry) => !isHiddenNoteName(entry.name))
			.map((entry) => ({
				path: join(directory, entry.name),
				alias: entry.isSymbolicLink(),
				folder: entry.isDirectory(),
			}));
		if (prior !== undefined) {
			const current = new Set(entries.map((entry) => this.#key(entry.path)));
			for (const entry of prior.entries) {
				if (!current.has(this.#key(entry.path))) {
					this.remove(entry.path);
				}
			}
		}
		this.#directories.set(key, { identity: fileIdentity(info), entries });
		return entries;
	}

	/** With no links or name changes we can batch stats across folder boundaries. */
	async revalidate(target: string, signal: AbortSignal | undefined) {
		const prior = this.#listings.get(this.#key(target));
		if (prior === undefined || !(await validate(prior.directories, signal, matchesStat))) {
			return;
		}
		let changed: NoteFile[] | undefined;
		const complete = await validate(prior.ordered, signal, (file, info, index) => {
			if (!info.isFile()) {
				return false;
			}
			const current = this.file(file.path, info);
			if (current !== file) {
				changed ??= prior.ordered.slice();
				changed[index] = current;
			}
			return true;
		});
		if (!complete) {
			return;
		}
		signal?.throwIfAborted();
		return changed === undefined
			? prior.sorted
			: this.listing(target, changed, prior.directories);
	}

	listing(
		target: string,
		ordered: readonly NoteFile[],
		directories: readonly NoteFile[],
	): readonly NoteFile[] {
		const sorted = ordered.toSorted((a, b) => b.mtimeMs - a.mtimeMs);
		// Alias targets and transient notices must be resolved on every walk.
		if (
			directories.length > 0 &&
			directories.every(
				({ path }) =>
					this.#directories
						.get(this.#key(path))
						?.entries.every((entry) => !entry.alias) === true,
			)
		) {
			this.#listings.set(this.#key(target), { ordered, sorted, directories });
		} else {
			this.#listings.delete(this.#key(target));
		}
		return sorted;
	}
}

type WalkState = {
	readonly cache: ScopeInventory;
	readonly files: NoteFile[];
	readonly directories: NoteFile[];
	readonly ancestors: Set<string>;
	readonly allowed: (path: string) => boolean;
	readonly signal: AbortSignal | undefined;
};
function allowedTarget(scope: NoteScope, notice: (text: string) => void) {
	if (scope.scope === "") {
		const managed = canonicalPath(forksDirectory(scope.root));
		return (path: string) => !inside(managed, path);
	}
	const root = canonicalPath(scopeDirectory(scope));
	return (path: string) => {
		if (inside(root, path)) {
			return true;
		}
		notice(`Not indexed: alias outside private notes scope (${path}).`);
		return false;
	};
}

/** A directory fingerprint covers its names only. Re-stat every descendant, including
 * dangling aliases, and resolve aliases again even when their target identity matches. */
async function walk(directory: string, info: NoteIdentity, state: WalkState): Promise<void> {
	state.signal?.throwIfAborted();
	const root = await realpath(directory).catch(ignoreMissingOrLoop);
	if (root === undefined) {
		state.cache.remove(directory);
		return;
	}
	if (state.ancestors.has(root) || !state.allowed(root)) {
		return;
	}
	const entries = await state.cache.entries(directory, info).catch(ignoreMissingOrLoop);
	if (entries === undefined) {
		state.cache.remove(directory);
		return;
	}
	state.ancestors.add(root);
	state.directories.push({ path: directory, ...fileIdentity(info) });
	await visit(entries, state);
	state.ancestors.delete(root);
}
async function visit(entries: readonly Entry[], state: WalkState): Promise<void> {
	// Preserve depth-first tie order and recheck later siblings after visiting each folder.
	let start = 0;
	while (start < entries.length) {
		state.signal?.throwIfAborted();
		const batch = entries.slice(start, start + WALK_BATCH);
		const boundary = batch.findIndex((entry) => entry.folder || entry.alias);
		if (boundary >= 0) {
			batch.length = boundary + 1;
		}
		const stats = await Promise.all(batch.map((entry) => statIfPresent(entry.path)));
		for (const [index, entry] of batch.entries()) {
			start++;
			const current = stats[index];
			if (current === undefined) {
				state.cache.remove(entry.path);
			} else if (current.isDirectory()) {
				await walk(entry.path, current, state);
				break;
			} else if (current.isFile() && (!entry.alias || visibleAlias(entry.path, state))) {
				state.files.push(state.cache.file(entry.path, current));
			}
		}
	}
}

function visibleAlias(path: string, state: WalkState): boolean {
	const target = canonicalPath(path);
	return !isHiddenNoteName(basename(target)) && state.allowed(target);
}

export const MAX_CACHED_SCOPES = 128;

export class NoteInventory {
	readonly #scopes = new BoundedCache<string, ScopeInventory>({
		maxEntries: MAX_CACHED_SCOPES,
		touchOnGet: true,
	});

	invalidate(scope: NoteScope, relative: string, deleted: boolean): void {
		const directory = scopeDirectory(scope);
		const key = noteOwnershipKey(directory, isCaseInsensitiveNotesRoot(scope.root));
		this.#scopes.get(key)?.invalidate(directory, join(directory, relative), deleted);
	}

	async under(
		scope: NoteScope,
		folder: string | undefined,
		options: {
			readonly signal: AbortSignal | undefined;
			readonly notice: (text: string) => void;
			readonly cacheWrite?: boolean | undefined;
		},
	): Promise<readonly NoteFile[]> {
		const requested = presentText(folder);
		const directory = scopeDirectory(scope);
		const target =
			requested === undefined || requested === "." ? directory : notePath(scope, requested);
		if (isHiddenNoteName(basename(target))) {
			return [];
		}
		const caseInsensitive = isCaseInsensitiveNotesRoot(scope.root);
		const key = noteOwnershipKey(directory, caseInsensitive);
		let cache = this.#scopes.get(key);
		if (cache === undefined) {
			cache = new ScopeInventory(caseInsensitive);
			if (options.cacheWrite !== false) {
				this.#scopes.set(key, cache);
			}
		}
		const cached = await cache.revalidate(target, options.signal);
		if (cached !== undefined) {
			return cached;
		}
		const info = await statIfPresent(target);
		options.signal?.throwIfAborted();
		if (info === undefined) {
			cache.remove(target);
			return [];
		}
		if (!info.isDirectory()) {
			return !info.isFile() || isHiddenNoteName(basename(canonicalPath(target)))
				? []
				: [cache.file(target, info)];
		}
		const state: WalkState = {
			cache,
			files: [],
			directories: [],
			ancestors: new Set(),
			allowed: allowedTarget(scope, options.notice),
			signal: options.signal,
		};
		await walk(target, info, state);
		options.signal?.throwIfAborted();
		return cache.listing(target, state.files, state.directories);
	}
}
