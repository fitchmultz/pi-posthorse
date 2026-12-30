import type { Stats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { BoundedCache, matchesStat } from "./bounded-cache.ts";
import { errorCode, presentText } from "./contracts.ts";
import { hasHiddenNoteSegment, isHiddenNoteName } from "./files.ts";
import {
	inside,
	isCaseInsensitiveNotesRoot,
	isRootNoteFolder,
	noteOwnershipKey,
	notePath,
	safeCanonicalForksDir,
	safeCanonicalPath,
	scopeDirectory,
	type NoteIdentity,
	type NoteScope,
} from "./note-scopes.ts";
import { fileIdentity } from "./note-snapshots.ts";

export type NoteFile = NoteIdentity & {
	readonly path: string;
	readonly resolvedPath?: string | undefined;
};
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
function compareCodeUnits(left: string, right: string): number {
	if (left < right) {
		return -1;
	}
	return left > right ? 1 : 0;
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
	#generation = 0;

	constructor(caseInsensitive: boolean) {
		this.#caseInsensitive = caseInsensitive;
	}

	get generation(): number {
		return this.#generation;
	}

	#key(path: string): string {
		return noteOwnershipKey(path, this.#caseInsensitive);
	}

	// A recorded edit must replace even a file whose filesystem timestamps did not tick,
	// and must not skip clearing ancestor listings that may not have included a single-file read.
	invalidate(root: string, path: string, deleted: boolean): void {
		this.#generation++;
		const fileKey = this.#key(path);
		this.#files.delete(fileKey);
		// An unlisted leaf may have created several missing directories. Refresh the
		// first cached parent even on filesystems with coarse directory timestamps.
		let refreshNames = true;
		for (let parent = dirname(path); ; parent = dirname(parent)) {
			const key = this.#key(parent);
			this.#listings.delete(key);
			const directory = this.#directories.get(key);
			if (refreshNames && directory !== undefined) {
				if (
					deleted ||
					!directory.entries.some((entry) => this.#key(entry.path) === fileKey)
				) {
					directory.identity = undefined;
				}
				refreshNames = false;
			}
			if (key === this.#key(root) || parent === dirname(parent)) {
				break;
			}
		}
	}

	file(path: string, info: NoteIdentity, resolvedPath?: string): NoteFile {
		const key = this.#key(path);
		const prior = this.#files.get(key);
		if (
			prior?.path === path &&
			prior.resolvedPath === resolvedPath &&
			matchesStat(prior, info)
		) {
			return prior;
		}
		const file: NoteFile =
			resolvedPath === undefined
				? { path, ...fileIdentity(info) }
				: { path, resolvedPath, ...fileIdentity(info) };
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
		const generation = this.#generation;
		const entries = await readDirectoryEntries(directory);
		if (this.#generation === generation) {
			if (prior !== undefined) {
				const current = new Set(entries.map((entry) => this.#key(entry.path)));
				for (const entry of prior.entries) {
					if (!current.has(this.#key(entry.path))) {
						this.remove(entry.path);
					}
				}
			}
			this.#directories.set(key, { identity: fileIdentity(info), entries });
		}
		return entries;
	}

	/** With no links or name changes we can batch stats across folder boundaries. */
	async revalidate(target: string, signal: AbortSignal | undefined) {
		const generation = this.#generation;
		const prior = this.#listings.get(this.#key(target));
		if (prior === undefined || !(await validate(prior.directories, signal, matchesStat))) {
			return;
		}
		let changed: NoteFile[] | undefined;
		const complete = await validate(prior.ordered, signal, (file, info, index) => {
			if (!info.isFile()) {
				return false;
			}
			const current = this.file(file.path, info, file.resolvedPath);
			if (current !== file) {
				changed ??= prior.ordered.slice();
				changed[index] = current;
			}
			return true;
		});
		if (!complete || this.#generation !== generation) {
			return;
		}
		signal?.throwIfAborted();
		return changed === undefined
			? prior.sorted
			: this.listing(target, changed, prior.directories, generation);
	}

	listing(
		target: string,
		ordered: readonly NoteFile[],
		directories: readonly NoteFile[],
		generation = this.#generation,
	): readonly NoteFile[] {
		const sorted = ordered.toSorted((a, b) => {
			const mtime = b.mtimeMs - a.mtimeMs;
			if (mtime !== 0) {
				return mtime;
			}
			const keyOrder = compareCodeUnits(this.#key(a.path), this.#key(b.path));
			return keyOrder !== 0 ? keyOrder : compareCodeUnits(a.path, b.path);
		});
		// Alias targets, concurrent invalidations, and transient notices must not cache listings.
		if (
			this.#generation === generation &&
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

async function readDirectoryEntries(directory: string): Promise<readonly Entry[]> {
	try {
		const names = await readdir(directory, { withFileTypes: true });
		return names
			.filter((entry) => !isHiddenNoteName(entry.name))
			.map((entry) => ({
				path: join(directory, entry.name),
				// DT_UNKNOWN dirents (XFS/NFS/FUSE) have all type predicates false; treat them as aliases.
				alias: entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()),
				folder: entry.isDirectory(),
			}));
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
			throw error;
		}
		// If a single entry vanished during withFileTypes, plain readdir + per-entry lstat preserves healthy siblings.
		const names = await readdir(directory);
		const entries: Entry[] = [];
		for (const name of names) {
			if (isHiddenNoteName(name)) {
				continue;
			}
			const path = join(directory, name);
			const info = await lstat(path).catch(ignoreMissingOrLoop);
			if (info === undefined) {
				continue;
			}
			entries.push({
				path,
				alias: info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()),
				folder: info.isDirectory(),
			});
		}
		return entries;
	}
}

type WalkState = {
	readonly cache: ScopeInventory;
	readonly files: NoteFile[];
	readonly directories: NoteFile[];
	readonly ancestors: Set<string>;
	readonly scopeRoot: string;
	readonly caseInsensitive: boolean;
	readonly allowed: (path: string) => boolean;
	readonly signal: AbortSignal | undefined;
};
function suffixAfterCommonPrefix(base: string, target: string, caseInsensitive: boolean): string {
	const baseParts = base.split(/[/\\]/u);
	const targetParts = target.split(/[/\\]/u);
	let shared = 0;
	while (
		shared < baseParts.length &&
		shared < targetParts.length &&
		noteOwnershipKey(baseParts[shared] ?? "", caseInsensitive) ===
			noteOwnershipKey(targetParts[shared] ?? "", caseInsensitive)
	) {
		shared++;
	}
	return targetParts.slice(shared).join("/");
}
export function isHiddenResolvedTarget(
	resolved: string,
	scopeRoot: string,
	caseInsensitive: boolean,
): boolean {
	if (isHiddenNoteName(basename(resolved))) {
		return true;
	}
	const suffix = inside(scopeRoot, resolved, caseInsensitive)
		? relative(scopeRoot, resolved)
		: suffixAfterCommonPrefix(scopeRoot, resolved, caseInsensitive);
	return hasHiddenNoteSegment(suffix);
}
function allowedTarget(scope: NoteScope, notice: (text: string) => void) {
	const caseInsensitive = isCaseInsensitiveNotesRoot(scope.root);
	if (scope.scope === "") {
		const managed = safeCanonicalForksDir(scope.root);
		return (path: string) => !inside(managed, path, caseInsensitive);
	}
	const root = safeCanonicalPath(scopeDirectory(scope));
	return (path: string) => {
		if (inside(root, path, caseInsensitive)) {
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
	if (
		state.ancestors.has(root) ||
		isHiddenResolvedTarget(root, state.scopeRoot, state.caseInsensitive) ||
		!state.allowed(root)
	) {
		return;
	}
	const entries = await state.cache.entries(directory, info).catch(ignoreMissingOrLoop);
	if (entries === undefined) {
		state.cache.remove(directory);
		return;
	}
	state.ancestors.add(root);
	state.directories.push({ path: directory, ...fileIdentity(info) });
	await visit(entries, state, root === directory ? undefined : root);
	state.ancestors.delete(root);
}
async function visitFile(
	entry: Entry,
	current: Stats,
	state: WalkState,
	canonicalDirectory: string | undefined,
): Promise<void> {
	if (entry.alias) {
		const resolved = await visibleAlias(entry.path, state);
		if (resolved !== undefined) {
			state.files.push(state.cache.file(entry.path, resolved.info, resolved.target));
		}
		return;
	}
	const resolvedPath =
		canonicalDirectory === undefined
			? undefined
			: join(canonicalDirectory, basename(entry.path));
	state.files.push(state.cache.file(entry.path, current, resolvedPath));
}
async function visit(
	entries: readonly Entry[],
	state: WalkState,
	canonicalDirectory: string | undefined,
): Promise<void> {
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
			} else if (current.isFile()) {
				await visitFile(entry, current, state, canonicalDirectory);
			}
		}
	}
}

async function visibleAlias(
	path: string,
	state: WalkState,
): Promise<{ readonly target: string; readonly info: Stats } | undefined> {
	const target = await realpath(path).catch(ignoreMissingOrLoop);
	if (
		target === undefined ||
		isHiddenResolvedTarget(target, state.scopeRoot, state.caseInsensitive) ||
		!state.allowed(target)
	) {
		return;
	}
	const info = await lstat(target).catch(ignoreMissingOrLoop);
	if (info?.isFile() !== true) {
		return;
	}
	return { target, info };
}

async function resolveSingleFile(
	target: string,
	info: Readonly<Stats>,
	cache: ScopeInventory,
	options: {
		readonly scopeRoot: string;
		readonly caseInsensitive: boolean;
		readonly allowed: (path: string) => boolean;
		readonly signal: AbortSignal | undefined;
	},
): Promise<readonly NoteFile[]> {
	if (!info.isFile()) {
		return [];
	}
	const resolved = await realpath(target).catch(ignoreMissingOrLoop);
	options.signal?.throwIfAborted();
	if (
		resolved === undefined ||
		isHiddenResolvedTarget(resolved, options.scopeRoot, options.caseInsensitive) ||
		!options.allowed(resolved)
	) {
		cache.remove(target);
		return [];
	}
	const resolvedInfo = await lstat(resolved).catch(ignoreMissingOrLoop);
	options.signal?.throwIfAborted();
	if (resolvedInfo?.isFile() !== true) {
		cache.remove(target);
		return [];
	}
	return [cache.file(target, resolvedInfo, resolved === target ? undefined : resolved)];
}

export class NoteInventory {
	readonly #scopes = new BoundedCache<string, ScopeInventory>({ maxEntries: 64 });

	invalidate(scope: NoteScope, relativePath: string, deleted: boolean): void {
		const directory = scopeDirectory(scope);
		const key = noteOwnershipKey(directory, isCaseInsensitiveNotesRoot(scope.root));
		this.#scopes.get(key)?.invalidate(directory, join(directory, relativePath), deleted);
	}

	async under(
		scope: NoteScope,
		folder: string | undefined,
		options: {
			readonly signal: AbortSignal | undefined;
			readonly notice: (text: string) => void;
		},
	): Promise<readonly NoteFile[]> {
		const requested = presentText(folder);
		const directory = scopeDirectory(scope);
		const isRootFolder = requested === undefined || isRootNoteFolder(requested);
		const target = isRootFolder ? directory : notePath(scope, requested);
		if (
			isHiddenNoteName(basename(target)) ||
			(!isRootFolder && hasHiddenNoteSegment(relative(directory, target)))
		) {
			return [];
		}
		const caseInsensitive = isCaseInsensitiveNotesRoot(scope.root);
		const key = noteOwnershipKey(directory, caseInsensitive);
		const cache = this.#scopes.get(key) ?? new ScopeInventory(caseInsensitive);
		this.#scopes.set(key, cache);
		const cached = await cache.revalidate(target, options.signal);
		if (cached !== undefined) {
			return cached;
		}
		const generation = cache.generation;
		const info = await statIfPresent(target);
		options.signal?.throwIfAborted();
		if (info === undefined) {
			cache.remove(target);
			return [];
		}
		const scopeRoot = safeCanonicalPath(directory);
		const allowed = allowedTarget(scope, options.notice);
		if (!info.isDirectory()) {
			return resolveSingleFile(target, info, cache, {
				scopeRoot,
				caseInsensitive,
				allowed,
				signal: options.signal,
			});
		}
		const state: WalkState = {
			cache,
			files: [],
			directories: [],
			ancestors: new Set(),
			scopeRoot,
			caseInsensitive,
			allowed,
			signal: options.signal,
		};
		await walk(target, info, state);
		options.signal?.throwIfAborted();
		return cache.listing(target, state.files, state.directories, generation);
	}
}
