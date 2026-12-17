import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { BoundedCache, matchesStat } from "./bounded-cache.ts";
import { errorCode, presentText } from "./contracts.ts";
import { isPublicationTemporaryName } from "./files.ts";
import { notePath, scopeDirectory, type NoteIdentity, type NoteScope } from "./note-scopes.ts";
import { fileIdentity } from "./note-snapshots.ts";
import { canonicalPath, inside } from "./paths.ts";

export type NoteFile = NoteIdentity & { readonly path: string };
/** Maximum overlapped stats; 16, 64 and 256 were equivalent on the measured 212,751-note tree. */
const WALK_BATCH = 64;
async function statIfPresent(path: string) {
	try {
		return await stat(path);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") {
			return;
		}
		throw error;
	}
}
/** Preserve depth-first listing order and recheck later entries after visiting each folder. */
async function* folderEntries(
	directory: string,
	signal: AbortSignal | undefined,
	aliases: Map<string, string | undefined>,
) {
	const entries = (await readdir(directory, { withFileTypes: true })).filter(
		(entry) => !isPublicationTemporaryName(entry.name),
	);
	let start = 0;
	while (start < entries.length) {
		signal?.throwIfAborted();
		const batch = entries.slice(start, start + WALK_BATCH);
		const firstFolder = batch.findIndex(
			(entry) => entry.isDirectory() || entry.isSymbolicLink(),
		);
		const listed = await Promise.all(
			batch
				.slice(0, firstFolder === -1 ? batch.length : firstFolder + 1)
				.map(async (entry) => {
					const path = join(directory, entry.name);
					return { path, info: await statIfPresent(path), alias: entry.isSymbolicLink() };
				}),
		);
		for (const { path, info, alias } of listed) {
			start += 1;
			if (alias) {
				aliases.set(path, info === undefined ? undefined : canonicalPath(path));
			}
			if (info !== undefined) {
				yield { path, info, alias };
			}
			if (info?.isDirectory() === true) {
				break;
			}
		}
	}
}
type WalkState = {
	readonly directories: NoteFile[];
	readonly aliases: Map<string, string | undefined>;
	readonly ancestors: readonly string[];
	readonly scope: NoteScope;
	readonly notice: (text: string) => void;
};
function allowedTarget(path: string, state: WalkState): boolean {
	const scopeRoot = canonicalPath(scopeDirectory(state.scope));
	if (state.scope.scope === "") {
		return !inside(canonicalPath(join(state.scope.root, ".forks")), path);
	}
	if (inside(scopeRoot, path)) {
		return true;
	}
	state.notice(`Not indexed: alias outside private notes scope (${path}).`);
	return false;
}
async function walk(
	directory: string,
	signal: AbortSignal | undefined,
	state: WalkState,
): Promise<NoteFile[]> {
	signal?.throwIfAborted();
	const root = await realpath(directory);
	if (state.ancestors.includes(root) || !allowedTarget(root, state)) {
		return [];
	}
	const next: WalkState = { ...state, ancestors: [...state.ancestors, root] };
	const files: NoteFile[] = [];
	for await (const { path, info, alias } of folderEntries(directory, signal, state.aliases)) {
		if (info.isDirectory()) {
			state.directories.push({ path, ...fileIdentity(info) });
			for (const file of await walk(path, signal, next)) {
				files.push(file);
			}
		} else if (!alias || allowedTarget(canonicalPath(path), state)) {
			files.push({ path, ...fileIdentity(info) });
		}
	}
	return files;
}
type Inventory = {
	readonly directories: readonly NoteFile[];
	readonly files: readonly NoteFile[];
	readonly aliases: ReadonlyMap<string, string | undefined>;
};

/** A dangling link can become readable, or an ancestor link retargeted, without touching the scope. */
async function unchangedAliases(aliases: Inventory["aliases"]): Promise<boolean> {
	for (const [path, target] of aliases) {
		if (
			target === undefined
				? (await statIfPresent(path)) !== undefined
				: canonicalPath(path) !== target
		) {
			return false;
		}
	}
	return true;
}

/** A directory timestamp covers names, not in-place writes or changes below a child directory. */
async function unchanged(
	items: readonly NoteFile[],
	signal: AbortSignal | undefined,
): Promise<boolean> {
	for (let start = 0; start < items.length; start += WALK_BATCH) {
		signal?.throwIfAborted();
		const batch = items.slice(start, start + WALK_BATCH);
		const current = await Promise.all(batch.map((item) => statIfPresent(item.path)));
		if (
			!batch.every((item, index) => {
				const info = current[index];
				return info !== undefined && matchesStat(item, info);
			})
		) {
			return false;
		}
	}
	return true;
}

export class NoteInventory {
	readonly #scopes = new BoundedCache<string, Inventory>({ maxEntries: 64 });

	invalidate(scope: NoteScope): void {
		this.#scopes.delete(scopeDirectory(scope));
	}

	async #lookup(target: string, signal: AbortSignal | undefined, full: boolean) {
		if (!full) {
			return;
		}
		const cached = this.#scopes.get(target);
		if (
			cached !== undefined &&
			(await unchanged(cached.directories, signal)) &&
			(await unchangedAliases(cached.aliases)) &&
			(await unchanged(cached.files, signal))
		) {
			signal?.throwIfAborted();
			return cached.files;
		}
		this.#scopes.delete(target);
		return;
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
		const full = requested === undefined || requested === ".";
		const target = full ? scopeDirectory(scope) : notePath(scope, requested);
		if (isPublicationTemporaryName(basename(target))) {
			return [];
		}
		const cached = await this.#lookup(target, options.signal, full);
		if (cached !== undefined) {
			return cached;
		}
		const info = await statIfPresent(target);
		options.signal?.throwIfAborted();
		if (info === undefined) {
			return [];
		}
		let cacheable = full;
		const directories = [{ path: target, ...fileIdentity(info) }];
		const aliases = new Map<string, string | undefined>();
		const notice = (text: string) => {
			cacheable = false;
			options.notice(text);
		};
		const files = info.isDirectory()
			? await walk(target, options.signal, {
					scope,
					ancestors: [],
					notice,
					directories,
					aliases,
				})
			: [{ path: target, ...fileIdentity(info) }];
		options.signal?.throwIfAborted();
		files.sort((a, b) => b.mtimeMs - a.mtimeMs);
		if (cacheable) {
			this.#scopes.set(target, { directories, files, aliases });
		}
		return files;
	}
}
