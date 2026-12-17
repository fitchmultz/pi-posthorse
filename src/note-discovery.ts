import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { StatCache } from "./bounded-cache.ts";
import { errorCode, presentText, type EntryLike } from "./contracts.ts";
import { isPublicationTemporaryName } from "./files.ts";
import { sessionNoteTouches } from "./note-evidence.ts";
import type { NoteFile } from "./note-inventory.ts";
import {
	fileDigest,
	fileIdentity,
	mapBatch,
	readManifest,
	sameIdentity,
} from "./note-snapshots.ts";
import {
	noteRelative,
	sameScope,
	scopeDirectory,
	scopesOf,
	type ForkBinding,
	type NoteAddress,
	type NoteIdentity,
	type NoteScope,
	type NoteSeed,
} from "./note-scopes.ts";
import type { SessionNotes } from "./note-store.ts";

export type DiscoveredNote = NoteFile & {
	readonly address: NoteAddress;
	readonly lineage: NoteAddress;
	readonly seed: NoteSeed | undefined;
	readonly copies: readonly NoteAddress[];
};
type ScopeInventory = { readonly scope: NoteScope; readonly manifest: ForkBinding | undefined };
type DiscoveryOptions = {
	readonly path?: string | undefined;
	readonly scope?: string | undefined;
	readonly signal: AbortSignal | undefined;
};
type ComparisonOptions = DiscoveryOptions & { readonly notice: (message: string) => void };
type DigestCache = {
	readonly identity: NoteIdentity;
	readonly digest: string;
	readonly revision: number;
};
async function projectScopes(
	session: SessionNotes,
	notice: (message: string) => void,
	manifestsByPath: StatCache<ForkBinding>,
): Promise<ScopeInventory[]> {
	const scopes: ScopeInventory[] = [
		{ scope: { root: session.binding.root, scope: "" }, manifest: undefined },
	];
	const directory = join(session.binding.root, ".forks");
	const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
		if (errorCode(error) === "ENOENT") {
			return [];
		}
		throw error;
	});
	const candidates = entries.filter(
		(entry) =>
			!entry.name.startsWith(".staging-") && !(entry.isFile() && entry.name === ".DS_Store"),
	);
	const manifests = await mapBatch(candidates, async (entry) => ({
		entry,
		manifest: entry.isDirectory()
			? await discoverManifest(join(directory, entry.name, "notes"), manifestsByPath)
			: undefined,
	}));
	for (const { entry, manifest } of manifests) {
		const path = join(directory, entry.name);
		if (manifest === undefined || manifest.root !== session.binding.root) {
			notice(`Not indexed: unmanaged or incomplete notes data at ${path}.`);
		} else {
			scopes.push({ scope: manifest, manifest });
		}
	}
	if (!scopes.some(({ scope }) => sameScope(scope, session.binding))) {
		scopes.push({
			scope: session.binding,
			manifest: session.binding.kind === "fork" ? session.binding : undefined,
		});
	}
	return scopes;
}
async function discoverManifest(directory: string, cache: StatCache<ForkBinding>) {
	const path = join(dirname(directory), "manifest.json");
	const info = await stat(path).catch((error: unknown) => {
		if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") {
			throw error;
		}
	});
	if (info === undefined) {
		cache.delete(directory);
		return;
	}
	const known = cache.get(directory, info);
	if (known !== undefined) {
		return known.value;
	}
	const manifest = await readManifest(directory);
	if (manifest !== undefined) {
		cache.set(directory, info, manifest);
	}
	return manifest;
}

function scopedFiles(inventory: ScopeInventory, files: readonly NoteFile[]): DiscoveredNote[] {
	const seeds = new Map(inventory.manifest?.seeds.map((seed) => [seed.path, seed]));
	return files.map((file) => {
		const path = relative(scopeDirectory(inventory.scope), file.path).replaceAll(sep, "/");
		const address = { root: inventory.scope.root, scope: inventory.scope.scope, path };
		const seed = seeds.get(path);
		return Object.assign({}, file, {
			address,
			seed,
			lineage: seed?.lineage ?? address,
			copies: [],
		});
	});
}
function noteKey(address: NoteAddress): string {
	return JSON.stringify([address.root, address.scope, address.path]);
}
function noteReadTarget(address: NoteAddress): string {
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
async function readReference(
	session: SessionNotes,
	path: string,
	signal: AbortSignal | undefined,
	sourceEntries: readonly EntryLike[],
): Promise<DiscoveredNote | undefined> {
	if (isPublicationTemporaryName(basename(path))) {
		return;
	}
	const target = await session.access(path, { signal, sourceEntries });
	if (target.kind === "own") {
		return;
	}
	const info = await stat(target.path).catch((error: unknown) => {
		if (errorCode(error) === "ENOENT") {
			return;
		}
		throw error;
	});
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

export class NoteDiscovery {
	readonly #manifests = new StatCache<ForkBinding>(64);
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
	readonly #digests = new Map<string, DigestCache>();
	#knownDigest(note: DiscoveredNote, revision: number): string | undefined {
		const cached = this.#digests.get(note.path);
		if (
			cached !== undefined &&
			cached.revision === revision &&
			sameIdentity(cached.identity, note)
		) {
			return cached.digest;
		}
		if (revision === 0 && note.seed !== undefined && sameIdentity(note.seed.identity, note)) {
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
			if (!sameIdentity(note, await stat(note.path))) {
				return;
			}
			this.#digests.set(note.path, { identity: note, digest, revision });
			return digest;
		} catch (error) {
			signal?.throwIfAborted();
			options.notice(
				`Duplicate comparison unavailable for ${noteReadTarget(note.address)}: ${error instanceof Error ? error.message : String(error)}. Copies remain separate.`,
			);
			return;
		}
	}
	async #collapse(
		files: readonly DiscoveredNote[],
		session: SessionNotes,
		options: ComparisonOptions,
	): Promise<DiscoveredNote[]> {
		const groups = Map.groupBy(files, (file) => `${noteKey(file.lineage)}\0${file.size}`);
		const selected: DiscoveredNote[] = [];
		for (const group of groups.values()) {
			if (group.length === 1) {
				selected.push(...group);
				continue;
			}
			const matches = new Map<string, DiscoveredNote>();
			group.sort(
				(a, b) =>
					Number(sameScope(b.address, session.binding)) -
					Number(sameScope(a.address, session.binding)),
			);
			const results = await mapBatch(group, async (file) => {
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
					matches.set(digest ?? noteKey(file.address), file);
				} else {
					matches.set(digest, {
						...previous,
						copies: [...previous.copies, file.address],
					});
				}
			}
			selected.push(...matches.values());
		}
		return selected;
	}
	async #references(
		session: SessionNotes,
		options: DiscoveryOptions,
		notice: (message: string) => void,
	): Promise<DiscoveredNote[]> {
		if (session.binding.kind !== "fork" || options.scope !== undefined) {
			return [];
		}
		const entries = session.entries;
		let sourceEntries: readonly EntryLike[];
		try {
			sourceEntries = await session.ancestorEntries(options.signal);
		} catch (error) {
			options.signal?.throwIfAborted();
			notice(
				`Ancestor note references unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
			return [];
		}
		const { touches } = sessionNoteTouches({
			branch: session.branch,
			allEntries: entries,
			projected: session.projection,
			retained: new Set(),
			directories: new Set(
				[...session.scopes, ...scopesOf(sourceEntries)].map(scopeDirectory),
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
		const resolved = await mapBatch(candidates, (path) =>
			readReference(session, path, options.signal, sourceEntries),
		);
		return resolved.filter((file): file is DiscoveredNote => file !== undefined);
	}
	async list(
		session: SessionNotes,
		options: DiscoveryOptions,
	): Promise<{
		readonly files: readonly DiscoveredNote[];
		readonly notices: readonly string[];
		readonly labeled: boolean;
	}> {
		const notices: string[] = [];
		const notice = (text: string) => {
			notices.push(text);
		};
		const requestedScope = options.scope;
		const [scopes, references] = await Promise.all([
			requestedScope === undefined
				? projectScopes(session, notice, this.#manifests)
				: (async () => [
						{
							scope: await session.selectScope(requestedScope),
							manifest: await discoverManifest(requestedScope, this.#manifests),
						},
					])(),
			this.#references(session, options, notice),
		]);
		const scoped = await mapBatch(scopes, async (inventory) => {
			const scopeNotices: string[] = [];
			const files = await session.inventory.under(inventory.scope, options.path, {
				signal: options.signal,
				notice: (text) => scopeNotices.push(text),
			});
			return { inventory, files, scopeNotices };
		});
		const labeled =
			scopes.length > 1 || scopes.some(({ scope }) => !sameScope(scope, session.binding));
		notices.push(...scoped.flatMap((group) => group.scopeNotices));
		// Never memoize transient notices, including failures from duplicate comparisons.
		const cacheable = () => references.length === 0 && notices.length === 0;
		const previous = cacheable() ? this.#previous(session, scoped, requestedScope) : undefined;
		if (previous !== undefined) {
			return { files: previous, notices, labeled };
		}
		const files = scoped.flatMap((group) => scopedFiles(group.inventory, group.files));
		for (const reference of references) {
			if (!files.some((file) => noteKey(file.address) === noteKey(reference.address))) {
				files.push(reference);
			}
		}
		const selected =
			options.scope === undefined
				? await this.#collapse(files, session, { ...options, notice })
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
		return { files: selected, notices, labeled };
	}
}
