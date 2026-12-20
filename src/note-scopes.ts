import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { errorCode, type EntryLike, type Immutable } from "./contracts.ts";
import {
	hasWindowsDrivePrefix,
	isFullyQualifiedWindowsPath,
	platformPath,
	samePath,
	isManagedForksPath,
	noteLookupKey,
	isArchivedManagedForksPath,
	samePlatformText,
	toPosixSlashes,
} from "./paths.ts";

export const NOTES_BINDING = "posthorse-notes-scope";
export const NOTES_TOUCH = "posthorse-note-touch";
const ownerSchema = Type.Object({ id: Type.String(), timestamp: Type.String() });
const scopeSchema = Type.Object({ root: Type.String(), scope: Type.String() });
const addressSchema = Type.Object({ ...scopeSchema.properties, path: Type.String() });
const identitySchema = Type.Object({
	size: Type.Number(),
	mtimeMs: Type.Number(),
	ctimeMs: Type.Number(),
	ino: Type.Number(),
	dev: Type.Number(),
});
const seedSchema = Type.Object({
	path: Type.String(),
	source: addressSchema,
	lineage: addressSchema,
	digest: Type.String(),
	identity: identitySchema,
	anchors: Type.Array(Type.String()),
});
const sharedBinding = {
	version: Type.Literal(1),
	owner: ownerSchema,
	root: Type.String(),
};
const bindingSchema = Type.Union([
	Type.Object({ ...sharedBinding, kind: Type.Literal("project"), scope: Type.Literal("") }),
	Type.Object({
		...sharedBinding,
		kind: Type.Literal("fork"),
		scope: Type.String(),
		source: Type.Union([scopeSchema, Type.Null()]),
		seeds: Type.Array(seedSchema),
		absent: Type.Array(Type.String()),
	}),
]);
const touchSchema = Type.Object({
	version: Type.Literal(1),
	owner: ownerSchema,
	scope: scopeSchema,
	rootToolCallId: Type.String(),
	toolCallId: Type.String(),
	files: Type.Array(
		Type.Object({
			...addressSchema.properties,
			seed: Type.Optional(seedSchema),
			kind: Type.Enum(["read", "write", "clear", "delete", "adopt"]),
		}),
	),
});
export type NoteOwner = Immutable<Static<typeof ownerSchema>>;
export type NoteScope = Immutable<Static<typeof scopeSchema>>;
export type NoteAddress = Immutable<Static<typeof addressSchema>>;
export type NoteIdentity = Immutable<Static<typeof identitySchema>>;
export type NoteSeed = Immutable<Static<typeof seedSchema>>;
export type NoteBinding = Immutable<Static<typeof bindingSchema>>;
export type NoteTouchRecord = Immutable<Static<typeof touchSchema>>;
export type ForkBinding = Extract<NoteBinding, { readonly kind: "fork" }>;

export function sameOwner(left: NoteOwner, right: NoteOwner): boolean {
	return left.id === right.id && left.timestamp === right.timestamp;
}
export function forkScope(owner: NoteOwner): string {
	return `.forks/${new Date(owner.timestamp).toISOString().replace(/[:.]/gu, "-")}_${encodeURIComponent(owner.id)}/notes`;
}
export function scopeDirectory(scope: NoteScope): string {
	return join(scope.root, scope.scope);
}
/**
 * An address is stored in the journal, and a scope value is often a whole binding. Build an
 * address here, never by spreading a scope, so it holds the two location fields and nothing else.
 */
export function addressIn(scope: NoteScope, path: string): NoteAddress {
	return { root: scope.root, scope: scope.scope, path };
}
export function sameScope(left: NoteScope, right: NoteScope): boolean {
	return samePath(left.root, right.root) && left.scope === right.scope;
}
export function inside(directory: string, path: string): boolean {
	const part = relative(directory, path);
	return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
}
function isDisallowedNoteInput(path: string, platform: NodeJS.Platform): boolean {
	if (path === "" || path.includes("\0") || platformPath(platform).isAbsolute(path)) {
		return true;
	}
	return platform === "win32" && hasWindowsDrivePrefix(path);
}
export function noteRelative(path: string, platform: NodeJS.Platform = process.platform): string {
	if (isDisallowedNoteInput(path, platform)) {
		throw new Error(`Invalid note path ${JSON.stringify(path)}: use a relative path.`);
	}
	const api = platformPath(platform);
	const base = platform === "win32" ? "C:\\" : "/";
	const normalized = api.relative(base, api.resolve(base, path)).replaceAll(api.sep, "/");
	if (
		path.split(/[/\\]/u).includes("..") ||
		normalized === "" ||
		isManagedForksPath(normalized, platform)
	) {
		throw new Error(
			`Invalid note path ${JSON.stringify(path)}: must stay outside managed .forks paths and inside its scope.`,
		);
	}
	return normalized;
}
function ancestorsOf(path: string): string[] {
	const ancestors: string[] = [];
	let current = dirname(path);
	while (true) {
		ancestors.push(current);
		const parent = dirname(current);
		if (parent === current) {
			return ancestors.toReversed();
		}
		current = parent;
	}
}
export function scopeNoteRelative(scope: NoteScope, path: string): string {
	if (
		path !== "" &&
		isAbsolute(path) &&
		!path.includes("\0") &&
		!path.split(/[/\\]/u).includes("..")
	) {
		const paths = new Map<string, string>();
		const targetDirectory = canonicalPath(scopeDirectory(scope), paths);
		const resolved = resolve(path);
		const matched = ancestorsOf(resolved).find((ancestor) =>
			samePath(canonicalPath(ancestor, paths), targetDirectory),
		);
		if (matched !== undefined) {
			return noteRelative(relative(matched, resolved));
		}
	}
	return noteRelative(path);
}
function absoluteSpelling(path: string): string {
	if (
		process.platform === "win32" &&
		(hasWindowsDrivePrefix(path) || isAbsolute(path)) &&
		!isFullyQualifiedWindowsPath(path)
	) {
		return resolve(path);
	}
	// Do not collapse ".." before the OS traverses symlinks.
	return isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
}
/** Use on-disk spelling for existing ancestors, leaving missing segments unchanged. */
export function canonicalPath(path: string, paths?: Map<string, string>): string {
	const absolute = absoluteSpelling(path);
	const cached = paths?.get(absolute);
	if (cached !== undefined) {
		return cached;
	}
	let canonical: string;
	try {
		canonical = realpathSync.native(absolute);
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR") {
			throw error;
		}
		const parent = dirname(absolute);
		canonical =
			parent === absolute
				? absolute
				: join(canonicalPath(parent, paths), relative(parent, absolute));
	}
	paths?.set(absolute, canonical);
	return canonical;
}
export function notePath(
	scope: NoteScope,
	path: string,
	paths = new Map<string, string>(),
): string {
	const directory = scopeDirectory(scope);
	const target = join(directory, noteRelative(path));
	const canonical = canonicalPath(target, paths);
	const escapesPrivate =
		scope.scope !== "" && !inside(canonicalPath(directory, paths), canonical);
	const entersManaged =
		scope.scope === "" && inside(canonicalPath(join(scope.root, ".forks"), paths), canonical);
	if (escapesPrivate || entersManaged) {
		throw new Error(`Note path leaves its scope through a filesystem alias: ${target}`);
	}
	return target;
}
function validScope(scope: NoteScope): boolean {
	return (
		isAbsolute(scope.root) &&
		(scope.scope === "" || /^\.forks\/[^/\\]+\/notes$/u.test(scope.scope))
	);
}
function validSeed(seed: NoteSeed): boolean {
	try {
		return (
			noteRelative(seed.path) === seed.path &&
			validScope(seed.source) &&
			validScope(seed.lineage) &&
			noteRelative(seed.source.path) === seed.source.path &&
			noteRelative(seed.lineage.path) === seed.lineage.path
		);
	} catch {
		return false;
	}
}
function validNoteName(path: string): boolean {
	try {
		return noteRelative(path) === path;
	} catch {
		return false;
	}
}
function validFork(binding: ForkBinding): boolean {
	return (
		binding.scope === forkScope(binding.owner) &&
		(binding.source === null || validScope(binding.source)) &&
		binding.seeds.every(validSeed) &&
		binding.absent.every(validNoteName)
	);
}
export function parseBinding(value: unknown): NoteBinding | undefined {
	if (
		!Check(bindingSchema, value) ||
		!validScope(value) ||
		value.owner.id === "" ||
		!Number.isFinite(Date.parse(value.owner.timestamp))
	) {
		return;
	}
	if (value.kind === "fork" && !validFork(value)) {
		return;
	}
	return value;
}
/** Preserve the caller's journal precedence; consumers select the last matching binding. */
export function bindingsOf(entries: readonly EntryLike[]): NoteBinding[] {
	return entries.flatMap((entry) => {
		const binding =
			entry.type === "custom" && entry.customType === NOTES_BINDING
				? parseBinding(entry.data)
				: undefined;
		return binding === undefined ? [] : [binding];
	});
}
export function scopesOf(entries: readonly EntryLike[]): NoteScope[] {
	return bindingsOf(entries).flatMap((binding) =>
		binding.kind === "fork" && binding.source !== null ? [binding, binding.source] : [binding],
	);
}
export function touchRecords(entries: readonly EntryLike[]): NoteTouchRecord[] {
	return entries.flatMap((entry) => {
		if (
			entry.type !== "custom" ||
			entry.customType !== NOTES_TOUCH ||
			!Check(touchSchema, entry.data) ||
			!validScope(entry.data.scope)
		) {
			return [];
		}
		return entry.data.files.every(
			(file) =>
				validScope(file) &&
				validNoteName(file.path) &&
				(file.seed === undefined || validSeed(file.seed)),
		)
			? [entry.data]
			: [];
	});
}
/** Replay journal effects oldest first so later same-path adoption seeds replace earlier ones. */
export function seedsOf(binding: NoteBinding, entries: readonly EntryLike[]): readonly NoteSeed[] {
	const seeds = new Map(
		binding.kind === "fork" ? binding.seeds.map((seed) => [seed.path, seed]) : [],
	);
	for (const record of touchRecords(entries)) {
		if (!sameOwner(record.owner, binding.owner)) {
			continue;
		}
		for (const file of record.files) {
			if (file.seed !== undefined && sameScope(file, binding)) {
				seeds.set(file.path, file.seed);
			}
		}
	}
	return [...seeds.values()];
}
export function ownedPaths(
	binding: NoteBinding,
	entries: readonly EntryLike[],
	platform: NodeJS.Platform = process.platform,
): Set<string> {
	const keyOf = (path: string): string => noteLookupKey(path, platform);
	const paths = new Set(
		binding.kind === "fork"
			? [...binding.absent.map(keyOf), ...binding.seeds.map((seed) => keyOf(seed.path))]
			: [],
	);
	for (const record of touchRecords(entries)) {
		if (!sameOwner(record.owner, binding.owner)) {
			continue;
		}
		for (const file of record.files) {
			if (file.kind !== "read" && sameScope(binding, file)) {
				paths.add(keyOf(file.path));
			}
		}
	}
	return paths;
}
/** Pure longest-prefix matching is also used for historical paths on unavailable filesystems. */
function matchSingleNoteDirectory(
	slash: string,
	directory: string,
	platform: NodeJS.Platform,
): string | undefined {
	const normalized = toPosixSlashes(directory).replace(/\/+$/u, "");
	const prefix = `${normalized}/`;
	const foldCase =
		platform === "win32" || hasWindowsDrivePrefix(slash) || hasWindowsDrivePrefix(normalized);
	if (!samePlatformText(slash.slice(0, prefix.length), prefix, foldCase ? "win32" : platform)) {
		return undefined;
	}
	const part = slash.slice(prefix.length);
	return part === "" || isArchivedManagedForksPath(part, slash, foldCase ? "win32" : platform)
		? undefined
		: part;
}
export function matchNoteDirectory(
	path: string,
	directories: readonly string[],
	platform: NodeJS.Platform = process.platform,
): { readonly directory: string; readonly path: string } | undefined {
	const slash = toPosixSlashes(path);
	for (const directory of directories.toSorted((a, b) => b.length - a.length)) {
		const part = matchSingleNoteDirectory(slash, directory, platform);
		if (part !== undefined) {
			return { directory, path: part };
		}
	}
	return;
}
export type ResolvedNoteScope = {
	readonly scope: NoteScope;
	readonly directory: string;
	readonly canonicalDirectory: string;
	readonly canonicalRoot: string;
	readonly canonicalForksDir: string | undefined;
};
export function resolveNoteScopes(scopes: readonly NoteScope[]): readonly ResolvedNoteScope[] {
	const paths = new Map<string, string>();
	return scopes.map((scope) => {
		const directory = scopeDirectory(scope);
		const canonicalRoot = canonicalPath(scope.root, paths);
		return {
			scope,
			directory,
			canonicalDirectory:
				scope.scope === "" ? canonicalRoot : canonicalPath(directory, paths),
			canonicalRoot,
			canonicalForksDir:
				scope.scope === "" ? canonicalPath(join(scope.root, ".forks"), paths) : undefined,
		};
	});
}
function matchResolvedTarget(
	target: string,
	resolvedScopes: readonly ResolvedNoteScope[],
	directories: readonly string[],
): NoteAddress | null | undefined {
	const match = matchNoteDirectory(target, directories);
	const candidate =
		match === undefined
			? undefined
			: resolvedScopes.find((item) => item.canonicalDirectory === match.directory);
	if (match !== undefined && candidate !== undefined) {
		return addressIn(candidate.scope, match.path);
	}
	if (
		resolvedScopes.some(
			(item) =>
				item.canonicalForksDir !== undefined && inside(item.canonicalForksDir, target),
		)
	) {
		return null;
	}
	return undefined;
}
export function addressOfResolved(
	path: string,
	resolvedScopes: readonly ResolvedNoteScope[],
	canonicalTarget?: string,
): NoteAddress | undefined {
	if (resolvedScopes.length === 0) {
		return undefined;
	}
	const directories = resolvedScopes.map((item) => item.canonicalDirectory);
	for (const target of [canonicalTarget ?? canonicalPath(path), resolve(path)]) {
		const matched = matchResolvedTarget(target, resolvedScopes, directories);
		if (matched !== undefined) {
			return matched ?? undefined;
		}
	}
	return undefined;
}
export function addressOf(path: string, scopes: readonly NoteScope[]): NoteAddress | undefined {
	return addressOfResolved(path, resolveNoteScopes(scopes));
}
