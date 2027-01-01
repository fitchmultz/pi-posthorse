import { hash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { BoundedCache } from "./bounded-cache.ts";
import { errorCode, isRecord, type EntryLike, type Immutable } from "./core-contracts.ts";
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

export { CONFIG_DIR_NAME };
export const NOTES_BINDING = "posthorse-notes-scope";
export const NOTES_TOUCH = "posthorse-note-touch";
export const FORKS_DIR = ".forks";
const FORK_SCOPE_PATTERN = new RegExp(`^${RegExp.escape(FORKS_DIR)}/[^/\\\\]+/notes$`, "u");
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
	return `${FORKS_DIR}/${new Date(owner.timestamp).toISOString().replace(/[:.]/gu, "-")}_${encodeURIComponent(owner.id)}/notes`;
}
export function forksDirectory(root: string): string {
	return join(root, FORKS_DIR);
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
/**
 * Relative note-path key for ownership and seed lookups. The volume probe handles
 * case-insensitive macOS APFS trees; Windows is always case-insensitive.
 */
export function noteOwnershipKey(
	relativePath: string,
	caseInsensitive: boolean,
	platform: NodeJS.Platform = process.platform,
): string {
	return caseInsensitive ? relativePath.toLowerCase() : noteLookupKey(relativePath, platform);
}
const caseSensitivity = new BoundedCache<string, boolean>({ maxEntries: 64 });
function swapAsciiCase(text: string): string {
	return text.replace(/[a-zA-Z]/gu, (character) => {
		const code = character.charCodeAt(0);
		return String.fromCharCode(code >= 65 && code <= 90 ? code + 32 : code - 32);
	});
}
function probeCaseInsensitive(root: string): boolean {
	let current = resolve(root);
	for (;;) {
		const parent = dirname(current);
		if (parent === current) {
			return false;
		}
		const info = statSync(current, { throwIfNoEntry: false });
		if (info !== undefined) {
			const name = basename(current);
			const alternate = swapAsciiCase(name);
			if (alternate !== name) {
				const other = statSync(join(parent, alternate), { throwIfNoEntry: false });
				return other !== undefined && other.dev === info.dev && other.ino === info.ino;
			}
		}
		current = parent;
	}
}
export function isCaseInsensitiveNotesRoot(root: string): boolean {
	if (process.platform === "win32") {
		return true;
	}
	const key = resolve(root);
	const cached = caseSensitivity.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const probed = probeCaseInsensitive(key);
	caseSensitivity.set(key, probed);
	return probed;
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
export function noteRelative(
	path: string,
	platform: NodeJS.Platform = process.platform,
	caseInsensitive = platform === "win32",
): string {
	if (isDisallowedNoteInput(path, platform)) {
		throw new Error(`Invalid note path ${JSON.stringify(path)}: use a relative path.`);
	}
	const api = platformPath(platform);
	const base = platform === "win32" ? "C:\\" : "/";
	const normalized = api.relative(base, api.resolve(base, path)).replaceAll(api.sep, "/");
	if (
		path.split(/[/\\]/u).includes("..") ||
		normalized === "" ||
		isManagedForksPath(normalized, caseInsensitive ? "win32" : platform)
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
	const caseInsensitive = isCaseInsensitiveNotesRoot(scope.root);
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
			return noteRelative(relative(matched, resolved), process.platform, caseInsensitive);
		}
	}
	return noteRelative(path, process.platform, caseInsensitive);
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
export class NoteAliasEscape extends Error {}

export function notePath(
	scope: NoteScope,
	path: string,
	paths = new Map<string, string>(),
): string {
	const directory = scopeDirectory(scope);
	const target = join(
		directory,
		noteRelative(path, process.platform, isCaseInsensitiveNotesRoot(scope.root)),
	);
	const canonical = canonicalPath(target, paths);
	const escapesPrivate =
		scope.scope !== "" && !inside(canonicalPath(directory, paths), canonical);
	const entersManaged =
		scope.scope === "" && inside(canonicalPath(forksDirectory(scope.root), paths), canonical);
	if (escapesPrivate || entersManaged) {
		throw new NoteAliasEscape(
			`Note path leaves its scope through a filesystem alias: ${target}`,
		);
	}
	return target;
}

export function noteMutationTarget(
	scope: NoteScope,
	relativePath: string,
): { readonly path: string; readonly canonicalTarget: string; readonly targetHash: string } {
	// Keep the requested spelling for receipts, but serialize and recover by physical target.
	const paths = new Map<string, string>();
	const path = notePath(scope, relativePath, paths);
	const original = canonicalPath(path, paths);
	let canonicalTarget = original;
	// realpath stops at a missing destination. Follow dangling links before creation
	// so the first mutation uses the same claim as every subsequent mutation.
	for (
		let hops = 0;
		lstatSync(canonicalTarget, { throwIfNoEntry: false })?.isSymbolicLink() === true;
		hops++
	) {
		if (hops >= 16) {
			throw Object.assign(new Error(`Too many symbolic links: ${path}`), { code: "ELOOP" });
		}
		const link = readlinkSync(canonicalTarget);
		canonicalTarget = canonicalPath(
			isAbsolute(link) ? link : `${dirname(canonicalTarget)}${sep}${link}`,
			paths,
		);
	}
	if (canonicalTarget !== original) {
		// Reapply the scope checks to the destination realpath could not resolve.
		paths.set(path, canonicalTarget);
		notePath(scope, relativePath, paths);
	}
	const target = relative(canonicalPath(scopeDirectory(scope), paths), canonicalTarget);
	const key = noteLookupKey(target.replaceAll(sep, "/"));
	const targetHash = hash(
		"sha256",
		process.platform === "darwin" || isCaseInsensitiveNotesRoot(scope.root)
			? key.toLowerCase()
			: key,
	).slice(0, 16);
	return { path, canonicalTarget, targetHash };
}
function validScope(scope: NoteScope): boolean {
	return isAbsolute(scope.root) && (scope.scope === "" || FORK_SCOPE_PATTERN.test(scope.scope));
}
function validSeed(seed: NoteSeed): boolean {
	return (
		validNoteName(seed.path) &&
		validScope(seed.source) &&
		validScope(seed.lineage) &&
		validNoteName(seed.source.path) &&
		validNoteName(seed.lineage.path)
	);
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
	const bindings: NoteBinding[] = [];
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === NOTES_BINDING) {
			const binding = parseBinding(entry.data);
			if (binding !== undefined) {
				bindings.push(binding);
			}
		}
	}
	return bindings;
}
export type NoteJournal = {
	readonly entries: readonly EntryLike[];
	readonly bindings: readonly NoteBinding[];
};
export function scopesOf(bindings: readonly NoteBinding[]): NoteScope[] {
	return bindings.flatMap((binding) =>
		binding.kind === "fork" && binding.source !== null ? [binding, binding.source] : [binding],
	);
}
export function parseTouchRecord(entry: EntryLike): NoteTouchRecord | undefined {
	if (
		entry.type !== "custom" ||
		entry.customType !== NOTES_TOUCH ||
		!Check(touchSchema, entry.data) ||
		!validScope(entry.data.scope)
	) {
		return undefined;
	}
	return entry.data.files.every(
		(file) =>
			validScope(file) &&
			validNoteName(file.path) &&
			(file.seed === undefined || validSeed(file.seed)),
	)
		? entry.data
		: undefined;
}
function rawTouchData(entry: EntryLike): Readonly<Record<string, unknown>> | undefined {
	return entry.type === "custom" && entry.customType === NOTES_TOUCH && isRecord(entry.data)
		? entry.data
		: undefined;
}
function rawMatchesOwner(data: Readonly<Record<string, unknown>>, owner: NoteOwner): boolean {
	const candidate = data["owner"];
	return (
		isRecord(candidate) &&
		candidate["id"] === owner.id &&
		candidate["timestamp"] === owner.timestamp
	);
}
function rawHasSeed(data: Readonly<Record<string, unknown>>): boolean {
	const files = data["files"];
	return (
		Array.isArray(files) && files.some((file) => isRecord(file) && file["seed"] !== undefined)
	);
}
function rawHasMutation(data: Readonly<Record<string, unknown>>): boolean {
	const files = data["files"];
	return Array.isArray(files) && files.some((file) => isRecord(file) && file["kind"] !== "read");
}
export function touchRecords(entries: readonly EntryLike[]): NoteTouchRecord[] {
	const records: NoteTouchRecord[] = [];
	for (const entry of entries) {
		const record = parseTouchRecord(entry);
		if (record !== undefined) {
			records.push(record);
		}
	}
	return records;
}
/** Parse only `NOTES_TOUCH` entries carrying an adoption seed. */
export function seedTouchRecords(entries: readonly EntryLike[]): NoteTouchRecord[] {
	const records: NoteTouchRecord[] = [];
	for (const entry of entries) {
		const data = rawTouchData(entry);
		if (data === undefined || !rawHasSeed(data)) {
			continue;
		}
		const record = parseTouchRecord(entry);
		if (record !== undefined) {
			records.push(record);
		}
	}
	return records;
}
export function ownerTouchRecords(
	entries: readonly EntryLike[],
	owner: NoteOwner,
	options: {
		readonly requireSeed?: boolean | undefined;
		readonly requireMutation?: boolean | undefined;
	} = {},
): NoteTouchRecord[] {
	const records: NoteTouchRecord[] = [];
	for (const entry of entries) {
		const data = rawTouchData(entry);
		if (data === undefined || !rawMatchesOwner(data, owner)) {
			continue;
		}
		if (options.requireSeed === true && !rawHasSeed(data)) {
			continue;
		}
		if (options.requireMutation === true && !rawHasMutation(data)) {
			continue;
		}
		const record = parseTouchRecord(entry);
		if (record !== undefined) {
			records.push(record);
		}
	}
	return records;
}
/** Replay journal effects oldest first so later same-path adoption seeds replace earlier ones. */
export function seedsOf(
	binding: NoteBinding,
	entries: readonly EntryLike[],
	caseInsensitive = process.platform === "win32",
	records: readonly NoteTouchRecord[] = ownerTouchRecords(entries, binding.owner, {
		requireSeed: true,
	}),
): readonly NoteSeed[] {
	const keyOf = (path: string): string => noteOwnershipKey(path, caseInsensitive);
	const seeds = new Map(
		binding.kind === "fork" ? binding.seeds.map((seed) => [keyOf(seed.path), seed]) : [],
	);
	for (const record of records) {
		if (!sameOwner(record.owner, binding.owner)) {
			continue;
		}
		for (const file of record.files) {
			if (file.seed !== undefined && sameScope(file, binding)) {
				seeds.set(keyOf(file.path), file.seed);
			}
		}
	}
	return [...seeds.values()];
}
export function addOwnedTouchPaths(
	binding: NoteBinding,
	records: readonly NoteTouchRecord[],
	paths: Set<string>,
	keyOf: (path: string) => string,
): Set<string> {
	for (const record of records) {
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
export function ownedPaths(
	binding: NoteBinding,
	entries: readonly EntryLike[],
	platform: NodeJS.Platform = process.platform,
	caseInsensitive = platform === "win32",
	records: readonly NoteTouchRecord[] = ownerTouchRecords(entries, binding.owner, {
		requireMutation: true,
	}),
): Set<string> {
	const keyOf = (path: string): string => noteOwnershipKey(path, caseInsensitive, platform);
	const paths = new Set(
		binding.kind === "fork"
			? [...binding.absent.map(keyOf), ...binding.seeds.map((seed) => keyOf(seed.path))]
			: [],
	);
	return addOwnedTouchPaths(binding, records, paths, keyOf);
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
				scope.scope === "" ? canonicalPath(forksDirectory(scope.root), paths) : undefined,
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
			: resolvedScopes.find((item) => samePath(item.canonicalDirectory, match.directory));
	if (match !== undefined && candidate !== undefined) {
		if (
			isCaseInsensitiveNotesRoot(candidate.scope.root) &&
			isManagedForksPath(match.path, "win32")
		) {
			return null;
		}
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
