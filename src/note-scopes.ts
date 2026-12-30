import { hash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { BoundedCache } from "./bounded-cache.ts";
import { errorCode, type EntryLike, type Immutable } from "./contracts.ts";
import {
	hasWindowsDrivePrefix,
	isFullyQualifiedWindowsPath,
	pathComparisonKey,
	platformPath,
	samePath,
	isManagedForksPath,
	noteLookupKey,
	isArchivedManagedForksPath,
	toPosixSlashes,
} from "./paths.ts";

export { CONFIG_DIR_NAME };
export const NOTES_BINDING = "posthorse-notes-scope";
export const NOTES_TOUCH = "posthorse-note-touch";
export const FORKS_DIR = ".forks";
const FORK_SCOPE_PATTERN = new RegExp(
	`^${RegExp.escape(FORKS_DIR)}/(?!\\.{1,2}/)(?!\\.staging-)[^/\\\\]+/notes$`,
	"u",
);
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
function isForeignWindowsRoot(path: string): boolean {
	return process.platform !== "win32" && (hasWindowsDrivePrefix(path) || path.startsWith("\\\\"));
}
export function foldUnicodeCase(
	text: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform !== "darwin" || /^[\t\n\r -~]*$/u.test(text)) {
		return text.toLowerCase();
	}
	// APFS applies full Unicode case folding per code point (ß/ẞ -> ss, ς/Σ -> σ, etc.)
	// with canonical normalization, while keeping Turkish dotless ı (\u0131) distinct from i.
	let folded = "";
	for (const ch of text.normalize("NFC")) {
		folded += ch === "\u0131" ? ch : ch.toLowerCase().toUpperCase().toLowerCase();
	}
	return folded.normalize("NFC");
}
function sameResolvedPath(left: string, right: string, caseInsensitive: boolean): boolean {
	const normalize = (value: string) => {
		const key = pathComparisonKey(value);
		if (caseInsensitive) {
			return foldUnicodeCase(key, process.platform);
		}
		return process.platform === "darwin" ? key.normalize("NFC") : key;
	};
	return normalize(left) === normalize(right);
}
export function safeCanonicalPath(path: string, paths?: Map<string, string>): string {
	try {
		return canonicalPath(path, paths);
	} catch (error) {
		const code = errorCode(error);
		if (
			code === "ENOENT" ||
			code === "ENOTDIR" ||
			code === "ELOOP" ||
			code === "EACCES" ||
			code === "EPERM"
		) {
			return path;
		}
		throw error;
	}
}
export function safeCanonicalForksDir(root: string, paths?: Map<string, string>): string {
	const directory = forksDirectory(root);
	try {
		return canonicalPath(directory, paths);
	} catch (error) {
		const code = errorCode(error);
		if (
			code === "ENOENT" ||
			code === "ENOTDIR" ||
			code === "ELOOP" ||
			code === "EACCES" ||
			code === "EPERM"
		) {
			return join(safeCanonicalPath(root, paths), FORKS_DIR);
		}
		throw error;
	}
}
export function sameCanonicalScope(
	left: NoteScope,
	right: NoteScope,
	paths?: Map<string, string>,
): boolean {
	if (left.scope !== right.scope) {
		return false;
	}
	if (samePath(left.root, right.root)) {
		return true;
	}
	if (isForeignWindowsRoot(left.root) || isForeignWindowsRoot(right.root)) {
		return samePath(left.root, right.root, "win32");
	}
	const leftCanonical = safeCanonicalPath(left.root, paths);
	const rightCanonical = safeCanonicalPath(right.root, paths);
	const caseInsensitive =
		isCaseInsensitiveNotesRoot(leftCanonical) || isCaseInsensitiveNotesRoot(rightCanonical);
	return sameResolvedPath(leftCanonical, rightCanonical, caseInsensitive);
}
export function canonicalScopeKey(scope: NoteScope, paths?: Map<string, string>): string {
	if (isForeignWindowsRoot(scope.root)) {
		return JSON.stringify([pathComparisonKey(scope.root, "win32"), scope.scope]);
	}
	const canonical = safeCanonicalPath(scope.root, paths);
	const key = pathComparisonKey(canonical);
	let folded = process.platform === "darwin" ? key.normalize("NFC") : key;
	if (isCaseInsensitiveNotesRoot(canonical)) {
		folded = foldUnicodeCase(key, process.platform);
	}
	return JSON.stringify([folded, scope.scope]);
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
	if (caseInsensitive) {
		return foldUnicodeCase(relativePath, platform);
	}
	if (platform === "darwin") {
		return relativePath.normalize("NFC");
	}
	return noteLookupKey(relativePath, platform);
}
const caseSensitivity = new BoundedCache<string, boolean>({ maxEntries: 64 });
function swapAsciiCase(text: string): string {
	return text.replace(/[a-zA-Z]/gu, (character) => {
		const code = character.charCodeAt(0);
		return String.fromCharCode(code >= 65 && code <= 90 ? code + 32 : code - 32);
	});
}
function statAccessible(path: string): ReturnType<typeof statSync> {
	try {
		return statSync(path, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}
function probeDirectoryCaseInsensitive(directory: string): boolean | undefined {
	let entries: readonly string[];
	try {
		entries = readdirSync(directory);
	} catch {
		return undefined;
	}
	for (const name of entries) {
		if (name === "." || name === "..") {
			continue;
		}
		const alternate = swapAsciiCase(name);
		if (alternate === name) {
			continue;
		}
		const info = statAccessible(join(directory, name));
		if (info === undefined) {
			continue;
		}
		const other = statAccessible(join(directory, alternate));
		return other !== undefined && other.dev === info.dev && other.ino === info.ino;
	}
	return undefined;
}
function probeMountBoundary(
	current: string,
	isDirectory: boolean,
	fallbackDirectory: string | undefined,
): boolean | undefined {
	const insideMount = isDirectory ? probeDirectoryCaseInsensitive(current) : undefined;
	if (insideMount !== undefined) {
		return insideMount;
	}
	return fallbackDirectory === undefined
		? undefined
		: probeDirectoryCaseInsensitive(fallbackDirectory);
}
function probeCaseInsensitive(root: string): boolean | undefined {
	let current = resolve(root);
	let fallbackDirectory: string | undefined;
	for (;;) {
		const parent = dirname(current);
		if (parent === current) {
			return fallbackDirectory === undefined
				? undefined
				: probeDirectoryCaseInsensitive(fallbackDirectory);
		}
		const info = statAccessible(current);
		if (info !== undefined) {
			const parentInfo = statAccessible(parent);
			if (parentInfo === undefined || parentInfo.dev !== info.dev) {
				return probeMountBoundary(current, info.isDirectory(), fallbackDirectory);
			}
			const name = basename(current);
			const alternate = swapAsciiCase(name);
			if (alternate !== name) {
				const other = statAccessible(join(parent, alternate));
				return other !== undefined && other.dev === info.dev && other.ino === info.ino;
			}
			if (fallbackDirectory === undefined && info.isDirectory()) {
				fallbackDirectory = current;
			}
		}
		current = parent;
	}
}
export function isCaseInsensitiveNotesRoot(root: string): boolean {
	if (process.platform === "win32" || hasWindowsDrivePrefix(root) || root.startsWith("\\\\")) {
		return true;
	}
	const key = resolve(root);
	const cached = caseSensitivity.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const probed = probeCaseInsensitive(key);
	if (probed !== undefined) {
		caseSensitivity.set(key, probed);
		return probed;
	}
	return false;
}
export function inside(
	directory: string,
	path: string,
	caseInsensitive = process.platform === "win32",
): boolean {
	const normalize = (value: string) => {
		if (caseInsensitive) {
			return foldUnicodeCase(value, process.platform);
		}
		return process.platform === "darwin" ? value.normalize("NFC") : value;
	};
	const part = relative(normalize(directory), normalize(path));
	return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
}
function isDisallowedNoteInput(path: string, platform: NodeJS.Platform): boolean {
	if (path === "" || path.includes("\0") || platformPath(platform).isAbsolute(path)) {
		return true;
	}
	return platform === "win32" && hasWindowsDrivePrefix(path);
}
function isReservedForksSegment(
	slashPath: string,
	platform: NodeJS.Platform,
	caseInsensitive: boolean,
): boolean {
	if (isManagedForksPath(slashPath, caseInsensitive ? "win32" : platform)) {
		return true;
	}
	if (platform !== "win32") {
		return false;
	}
	const first = slashPath.split("/")[0] ?? "";
	const colon = first.indexOf(":");
	const base = (colon === -1 ? first : first.slice(0, colon)).replace(/[. ]+$/u, "");
	return base.toLowerCase() === FORKS_DIR;
}
export function isRootNoteFolder(
	path: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (path === ".") {
		return true;
	}
	if (isDisallowedNoteInput(path, platform) || path.split(/[/\\]/u).includes("..")) {
		return false;
	}
	const api = platformPath(platform);
	const base = platform === "win32" ? "C:\\" : "/";
	return api.relative(base, api.resolve(base, path)) === "";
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
		isReservedForksSegment(normalized, platform, caseInsensitive)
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
		if (sameResolvedPath(canonicalPath(resolved, paths), targetDirectory, caseInsensitive)) {
			return ".";
		}
		const matched = ancestorsOf(resolved).find((ancestor) =>
			sameResolvedPath(canonicalPath(ancestor, paths), targetDirectory, caseInsensitive),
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
	const caseInsensitive = isCaseInsensitiveNotesRoot(scope.root);
	const directory = scopeDirectory(scope);
	const target =
		path === "."
			? directory
			: join(directory, noteRelative(path, process.platform, caseInsensitive));
	const canonical = canonicalPath(target, paths);
	const escapesPrivate =
		scope.scope !== "" &&
		!inside(safeCanonicalPath(directory, paths), canonical, caseInsensitive);
	const entersManaged =
		scope.scope === "" &&
		inside(safeCanonicalForksDir(scope.root, paths), canonical, caseInsensitive);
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
	const normalized = noteRelative(
		relativePath,
		process.platform,
		isCaseInsensitiveNotesRoot(scope.root),
	);
	const path = notePath(scope, normalized, paths);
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
	return (
		(isAbsolute(scope.root) || isFullyQualifiedWindowsPath(scope.root)) &&
		(scope.scope === "" || FORK_SCOPE_PATTERN.test(scope.scope))
	);
}
function validSeed(seed: NoteSeed, ownerRoot: string): boolean {
	return (
		validNoteName(seed.path, ownerRoot) &&
		validScope(seed.source) &&
		validScope(seed.lineage) &&
		validNoteName(seed.source.path, seed.source.root) &&
		validNoteName(seed.lineage.path, seed.lineage.root)
	);
}
function validNoteName(path: string, root?: string): boolean {
	const windowsRoot =
		root !== undefined && (hasWindowsDrivePrefix(root) || root.startsWith("\\\\"));
	const platform: NodeJS.Platform = windowsRoot ? "win32" : process.platform;
	let caseInsensitive = windowsRoot || platform === "win32";
	if (!caseInsensitive && root !== undefined) {
		try {
			caseInsensitive = isCaseInsensitiveNotesRoot(root);
		} catch {
			caseInsensitive = false;
		}
	}
	try {
		return noteRelative(path, platform, caseInsensitive) === path;
	} catch {
		return false;
	}
}
function validFork(binding: ForkBinding): boolean {
	return (
		binding.scope === forkScope(binding.owner) &&
		(binding.source === null || validScope(binding.source)) &&
		binding.seeds.every((seed) => validSeed(seed, binding.root)) &&
		binding.absent.every((path) => validNoteName(path, binding.root))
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
				validNoteName(file.path, file.root) &&
				(file.seed === undefined || validSeed(file.seed, file.root)),
		)
			? [entry.data]
			: [];
	});
}
/** Replay journal effects oldest first so later same-path adoption seeds replace earlier ones. */
export function seedsOf(
	binding: NoteBinding,
	entries: readonly EntryLike[],
	caseInsensitive = process.platform === "win32",
	records: readonly NoteTouchRecord[] = touchRecords(entries),
): readonly NoteSeed[] {
	const keyOf = (path: string): string => noteOwnershipKey(path, caseInsensitive);
	const seeds = new Map(
		binding.kind === "fork" ? binding.seeds.map((seed) => [keyOf(seed.path), seed]) : [],
	);
	const canonicalPaths = new Map<string, string>();
	for (const record of records) {
		if (!sameOwner(record.owner, binding.owner)) {
			continue;
		}
		for (const file of record.files) {
			if (file.seed !== undefined && sameCanonicalScope(file, binding, canonicalPaths)) {
				seeds.set(keyOf(file.path), file.seed);
			}
		}
	}
	return [...seeds.values()];
}
export function ownedPaths(
	binding: NoteBinding,
	entries: readonly EntryLike[],
	platform: NodeJS.Platform = process.platform,
	caseInsensitive = platform === "win32",
	records: readonly NoteTouchRecord[] = touchRecords(entries),
): Set<string> {
	const keyOf = (path: string): string => noteOwnershipKey(path, caseInsensitive, platform);
	const paths = new Set(
		binding.kind === "fork"
			? [...binding.absent.map(keyOf), ...binding.seeds.map((seed) => keyOf(seed.path))]
			: [],
	);
	const canonicalPaths = new Map<string, string>();
	const matchesBinding = (file: NoteScope): boolean =>
		platform === process.platform
			? sameCanonicalScope(binding, file, canonicalPaths)
			: file.scope === binding.scope && samePath(binding.root, file.root, platform);
	for (const record of records) {
		if (!sameOwner(record.owner, binding.owner)) {
			continue;
		}
		for (const file of record.files) {
			if (file.kind !== "read" && matchesBinding(file)) {
				paths.add(keyOf(file.path));
			}
		}
	}
	return paths;
}
function isUncSlashPath(slash: string): boolean {
	return /^\/\/[^/]+\/[^/]+(?:\/|$)/u.test(slash);
}
function normalizeDirectoryPrefix(directory: string): string {
	return toPosixSlashes(directory).replace(/\/+$/u, "");
}
type SlashComponent = { readonly name: string; readonly end: number };
type ParsedSlashPath = {
	readonly root: string;
	readonly components: readonly SlashComponent[];
};
function parseSlashPath(slash: string): ParsedSlashPath {
	let root = "";
	let cursor = 0;
	if (isUncSlashPath(slash)) {
		const match = /^\/\/[^/]+\/[^/]+/u.exec(slash);
		if (match !== null) {
			root = match[0];
			cursor = root.length;
		}
	} else if (hasWindowsDrivePrefix(slash)) {
		root = slash.slice(0, 2);
		cursor = 2;
	} else if (slash.startsWith("/")) {
		root = "/";
		cursor = 1;
	}
	const components: SlashComponent[] = [];
	while (cursor < slash.length) {
		while (cursor < slash.length && slash[cursor] === "/") {
			cursor++;
		}
		if (cursor >= slash.length) {
			break;
		}
		const start = cursor;
		while (cursor < slash.length && slash[cursor] !== "/") {
			cursor++;
		}
		components.push({ name: slash.slice(start, cursor), end: cursor });
	}
	return { root, components };
}
function directoryComponentsMatch(
	pathParsed: ParsedSlashPath,
	dirParsed: ParsedSlashPath,
	foldCase: boolean,
	comparePlatform: NodeJS.Platform,
): boolean {
	if (
		pathParsed.components.length <= dirParsed.components.length ||
		noteOwnershipKey(pathParsed.root, foldCase, comparePlatform) !==
			noteOwnershipKey(dirParsed.root, foldCase, comparePlatform)
	) {
		return false;
	}
	return dirParsed.components.every((dirPart, index) => {
		const pathPart = pathParsed.components[index];
		return (
			pathPart !== undefined &&
			noteOwnershipKey(pathPart.name, foldCase, comparePlatform) ===
				noteOwnershipKey(dirPart.name, foldCase, comparePlatform)
		);
	});
}
/** Pure longest-prefix matching is also used for historical paths on unavailable filesystems. */
function matchSingleNoteDirectory(
	slash: string,
	pathParsed: ParsedSlashPath,
	directory: string,
	dirParsed: ParsedSlashPath,
	platform: NodeJS.Platform,
	caseInsensitive?: boolean,
): string | undefined {
	const normalized = normalizeDirectoryPrefix(directory);
	const windowsContext =
		platform === "win32" ||
		hasWindowsDrivePrefix(slash) ||
		hasWindowsDrivePrefix(normalized) ||
		isUncSlashPath(slash) ||
		isUncSlashPath(normalized);
	const foldCase = caseInsensitive ?? windowsContext;
	const comparePlatform: NodeJS.Platform = windowsContext ? "win32" : platform;
	if (!directoryComponentsMatch(pathParsed, dirParsed, foldCase, comparePlatform)) {
		return undefined;
	}
	const boundary =
		dirParsed.components.length === 0
			? pathParsed.root.length
			: (pathParsed.components[dirParsed.components.length - 1]?.end ??
				pathParsed.root.length);
	const part = slash.slice(boundary).replace(/^\/+/u, "");
	return part === "" ||
		isArchivedManagedForksPath(part, slash, comparePlatform) ||
		isReservedForksSegment(part, comparePlatform, foldCase)
		? undefined
		: part;
}
export function matchNoteDirectory(
	path: string,
	directories: readonly string[],
	platform: NodeJS.Platform = process.platform,
	caseInsensitive?: boolean,
): { readonly directory: string; readonly path: string } | undefined {
	const slash = toPosixSlashes(path);
	const pathParsed = parseSlashPath(slash);
	const ordered = directories
		.map((directory) => {
			const normalized = normalizeDirectoryPrefix(directory);
			return {
				directory,
				parsed: parseSlashPath(normalized),
				normalizedLength: normalized.length,
			};
		})
		.toSorted((a, b) => {
			const byDepth = b.parsed.components.length - a.parsed.components.length;
			return byDepth !== 0 ? byDepth : b.normalizedLength - a.normalizedLength;
		});
	for (const { directory, parsed } of ordered) {
		const part = matchSingleNoteDirectory(
			slash,
			pathParsed,
			directory,
			parsed,
			platform,
			caseInsensitive,
		);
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
		const canonicalRoot = safeCanonicalPath(scope.root, paths);
		return {
			scope,
			directory,
			canonicalDirectory:
				scope.scope === "" ? canonicalRoot : safeCanonicalPath(directory, paths),
			canonicalRoot,
			canonicalForksDir:
				scope.scope === "" ? safeCanonicalForksDir(scope.root, paths) : undefined,
		};
	});
}
function matchResolvedTarget(
	target: string,
	resolvedScopes: readonly ResolvedNoteScope[],
): NoteAddress | null | undefined {
	const slash = toPosixSlashes(target);
	const pathParsed = parseSlashPath(slash);
	const ordered = resolvedScopes
		.map((item) => {
			const normalized = normalizeDirectoryPrefix(item.canonicalDirectory);
			return {
				item,
				caseInsensitive: isCaseInsensitiveNotesRoot(item.scope.root),
				parsed: parseSlashPath(normalized),
				normalizedLength: normalized.length,
			};
		})
		.toSorted((a, b) => {
			const byDepth = b.parsed.components.length - a.parsed.components.length;
			return byDepth !== 0 ? byDepth : b.normalizedLength - a.normalizedLength;
		});
	for (const { item, caseInsensitive, parsed } of ordered) {
		const part = matchSingleNoteDirectory(
			slash,
			pathParsed,
			item.canonicalDirectory,
			parsed,
			process.platform,
			caseInsensitive,
		);
		if (part !== undefined) {
			if (caseInsensitive && isManagedForksPath(part, "win32")) {
				return null;
			}
			return addressIn(item.scope, part);
		}
	}
	if (
		ordered.some(
			({ item, caseInsensitive }) =>
				item.canonicalForksDir !== undefined &&
				inside(item.canonicalForksDir, target, caseInsensitive),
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
	for (const target of [canonicalTarget ?? canonicalPath(path), resolve(path)]) {
		const matched = matchResolvedTarget(target, resolvedScopes);
		if (matched !== undefined) {
			return matched ?? undefined;
		}
	}
	return undefined;
}
export function addressOf(path: string, scopes: readonly NoteScope[]): NoteAddress | undefined {
	return addressOfResolved(path, resolveNoteScopes(scopes));
}
