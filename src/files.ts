import { isAscii } from "node:buffer";
import { hash, randomUUID } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	createReadStream,
	existsSync,
	fchmodSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
	type BigIntStats,
} from "node:fs";
import {
	access,
	constants,
	lstat,
	open,
	readlink,
	realpath,
	rename,
	stat,
	unlink,
	type FileHandle,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as sdk from "@earendil-works/pi-coding-agent";
import { matchesStat, StatCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { codePointBoundary } from "./message-text.ts";
import { errorCode } from "./contracts.ts";
import { availableAgentDir, requireAgentDir } from "./host.ts";
import { CONFIG_DIR_NAME, isCaseInsensitiveNotesRoot } from "./note-scopes.ts";
import { pathComparisonKey, samePath } from "./paths.ts";

const resolveGitPackagePath: unknown = Reflect.get(sdk, "resolveGitPackagePath");

/** A discovered entry or one of its parent directories can disappear before use. */
export function ignoreMissingPath(error: unknown): undefined {
	const code = errorCode(error);
	if (code !== "ENOENT" && code !== "ENOTDIR") {
		throw error instanceof Error ? error : new Error(String(error));
	}
}

async function lstatOrMissing(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return;
		}
		throw error;
	}
}
/** Resolve every link before normalization, preserving path traversal constraints. */
async function resolveFileTarget(absolutePath: string): Promise<string> {
	let target = absolutePath;
	const links = new Set<string>();
	for (;;) {
		if (target.endsWith(sep) || target.endsWith("/")) {
			// Trailing separators require an existing directory, never a new regular file.
			// Resolution follows dependent links in filesystem order.
			await stat(target);
			return realpath(target);
		}
		const parentInput = dirname(target);
		// stat enforces regular-file/.. traversal that macOS realpath alone accepts.
		if (!(await stat(parentInput)).isDirectory()) {
			throw Object.assign(new Error(`Not a directory: ${parentInput}`), { code: "ENOTDIR" });
		}
		const parent = await realpath(parentInput);
		target = join(parent, basename(target));
		const info = await lstatOrMissing(target);
		if (info === undefined) {
			return target;
		}
		if (!info.isSymbolicLink()) {
			return realpath(target);
		}
		if (links.has(target)) {
			throw Object.assign(new Error(`Symlink cycle: ${absolutePath}`), { code: "ELOOP" });
		}
		links.add(target);
		// Preserve .. until the preceding directory symlink has been followed.
		const link = await readlink(target);
		target = isAbsolute(link) ? link : `${parent}${sep}${link}`;
	}
}
async function existingNote(target: string) {
	const previous = await lstatOrMissing(target);
	if (previous !== undefined && !previous.isFile()) {
		throw Object.assign(new Error(`Cannot publish to a non-regular file: ${target}`), {
			code: previous.isDirectory() ? "EISDIR" : "EINVAL",
			path: target,
		});
	}
	if (previous !== undefined) {
		await access(target, constants.W_OK);
	}
	return previous;
}
/** Reserved by publishFile; inventories hide these names without deleting their contents. */
export function isPublicationTemporaryName(name: string): boolean {
	return /^\.posthorse-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(
		name,
	);
}
export const APPEND_METADATA_PREFIX = ".posthorse-append-";
export function isAppendMetadataName(name: string): boolean {
	return name.toLowerCase().startsWith(APPEND_METADATA_PREFIX);
}
export function isHiddenNoteName(name: string): boolean {
	return isPublicationTemporaryName(name) || isAppendMetadataName(name);
}
export function hasHiddenNoteSegment(path: string): boolean {
	return path.split(/[/\\]/u).some((segment) => segment !== "" && isHiddenNoteName(segment));
}
export function publicationTemporaryPath(target: string): string {
	return join(dirname(target), `.posthorse-${randomUUID()}.tmp`);
}
/** Same-directory replacement; pre-rename failures preserve the old note and its metadata. */
export async function publishFile(
	path: string,
	content: string,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const target = await resolveFileTarget(path);
	const previous = await existingNote(target);
	const temporary = publicationTemporaryPath(target);
	const file = await open(temporary, "wx", previous === undefined ? 0o666 : 0o600);
	try {
		await file.writeFile(content, { signal });
		if (previous !== undefined) {
			const staged = await file.stat();
			if (staged.uid !== previous.uid || staged.gid !== previous.gid) {
				await file.chown(previous.uid, previous.gid);
			}
			await file.chmod(previous.mode & 0o777);
		}
		await file.close();
		signal?.throwIfAborted();
		await rename(temporary, target);
	} catch (error) {
		await file.close().catch(() => {
			/* Preserve the publication failure if closing also fails. */
		});
		await unlink(temporary).catch(() => {
			/* Cleanup must not replace the original publication failure. */
		});
		throw error;
	}
}
/** Bounded LF-delimited segments; end also closes an unterminated final line at EOF. */
export async function* lfChunks(
	file: string,
	signal?: AbortSignal,
	highWaterMark = 64 * 1024,
	handle?: Readonly<Pick<FileHandle, "createReadStream">>,
): AsyncGenerator<{ readonly bytes: Buffer; readonly end: boolean }> {
	const stream =
		handle === undefined
			? createReadStream(file, { signal, highWaterMark })
			: handle.createReadStream({ signal, highWaterMark, autoClose: false });
	let openLine = false;
	for await (const chunk of stream) {
		if (!Buffer.isBuffer(chunk)) {
			throw new Error("Expected a byte stream.");
		}
		let start = 0;
		for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
			yield { bytes: chunk.subarray(start, end), end: true };
			openLine = false;
			start = end + 1;
		}
		if (start < chunk.length) {
			yield { bytes: chunk.subarray(start), end: false };
			openLine = true;
		}
	}
	if (openLine) {
		yield { bytes: Buffer.alloc(0), end: true };
	}
}
/** Git's heuristic: a NUL in the first 8,000 bytes marks binary content. */
const BINARY_SAMPLE_BYTES = 8_000;
/** Exact UTF-16 lengths of recently read notes, validated against file stat metadata. */
const noteLengths = new StatCache<number>(1024);
function binarySampleHasNul(bytes: Uint8Array, bytesSeen: number): boolean {
	return (
		bytesSeen < BINARY_SAMPLE_BYTES &&
		bytes.subarray(0, BINARY_SAMPLE_BYTES - bytesSeen).includes(0)
	);
}
function asciiWindowSlice(bytes: Buffer, total: number, start: number, limit: number): string {
	if (total > start + limit || total + bytes.length <= start) {
		return "";
	}
	const from = Math.max(0, start - total);
	const to = Math.min(bytes.length, start + limit + 1 - total);
	return from < to ? bytes.toString("latin1", from, to) : "";
}
function cachedEndTotal(offset: number, cachedTotal: number | undefined): number | undefined {
	return cachedTotal !== undefined && offset >= cachedTotal ? cachedTotal : undefined;
}
function cachedReadingTotal(
	total: number,
	start: number,
	limit: number,
	cachedTotal: number | undefined,
): number | undefined {
	if (cachedTotal === undefined) {
		return undefined;
	}
	return total >= cachedTotal || total > start + limit ? cachedTotal : undefined;
}
type OpenFileCheck = {
	readonly file: FileHandle;
	readonly info: FileStatFingerprint;
	readonly signal: AbortSignal | undefined;
};
async function fileStatMatches(check: OpenFileCheck): Promise<boolean> {
	const current = await check.file.stat();
	check.signal?.throwIfAborted();
	return matchesStat(current, check.info);
}
type NotePage = {
	readonly window: string;
	readonly offset: number;
	readonly total: number;
};
type NoteRead = OpenFileCheck & {
	readonly path: string;
	readonly offset: number;
	readonly limit: number;
};
class NoteWindowReader {
	readonly buffer = Buffer.alloc(64 * 1024);
	readonly #decoder = new StringDecoder("utf8");
	readonly #limit: number;
	bytesSeen = 0;
	total = 0;
	window = "";
	start: number;
	#decoderMayHavePending = false;
	constructor(offset: number, limit: number) {
		this.start = offset;
		this.#limit = limit;
	}
	accumulate(text: string): void {
		// Keep one unit of lookahead until the final, budget-dependent cut.
		if (this.total <= this.start + this.#limit && this.total + text.length > this.start) {
			if (this.start >= this.total) {
				this.start = this.total + codePointBoundary(text, this.start - this.total);
			}
			this.window += text.slice(
				Math.max(0, this.start - this.total),
				this.start + this.#limit + 1 - this.total,
			);
		}
		this.total += text.length;
	}
	consume(bytes: Buffer): boolean {
		if (binarySampleHasNul(bytes, this.bytesSeen)) {
			return false;
		}
		this.bytesSeen += bytes.length;
		const ascii = isAscii(bytes);
		// Pending UTF-8 bytes must flush through the decoder before an ASCII fast path.
		if (ascii && !this.#decoderMayHavePending) {
			this.window += asciiWindowSlice(bytes, this.total, this.start, this.#limit);
			this.total += bytes.length;
		} else {
			this.accumulate(this.#decoder.write(bytes));
			this.#decoderMayHavePending = !ascii;
		}
		return true;
	}
	flush(): void {
		this.accumulate(this.#decoder.end());
	}
	stopTotal(cachedTotal: number | undefined): number | undefined {
		return cachedReadingTotal(this.total, this.start, this.#limit, cachedTotal);
	}
	result(total = this.total) {
		return { window: this.window, offset: this.start, total };
	}
}
async function scanNoteWindow(
	read: NoteRead,
	cachedTotal: number | undefined,
): Promise<NotePage | undefined> {
	const { file, info, signal, offset, limit } = read;
	let total = cachedTotal;
	const reader = new NoteWindowReader(offset, limit);
	while (true) {
		const { bytesRead } = await file.read(reader.buffer);
		signal?.throwIfAborted();
		if (bytesRead === 0) {
			reader.flush();
			noteLengths.set(read.path, info, reader.total);
			return reader.result();
		}
		if (!reader.consume(reader.buffer.subarray(0, bytesRead))) {
			noteLengths.delete(read.path);
			return;
		}
		const completeTotal = reader.stopTotal(total);
		if (completeTotal !== undefined) {
			if (await fileStatMatches(read)) {
				return reader.result(completeTotal);
			}
			total = undefined;
		}
	}
}
/** Count UTF-16 code units, retaining only the requested page. Binary notes have no text window. */
export async function readNoteWindow(
	path: string,
	offset: number,
	limit: number,
	signal?: AbortSignal,
): Promise<
	{ readonly window: string; readonly offset: number; readonly total: number } | undefined
> {
	signal?.throwIfAborted();
	const file = await open(path, "r");
	try {
		const info = await file.stat();
		signal?.throwIfAborted();
		const read: NoteRead = { path, file, info, signal, offset, limit };
		let cachedTotal = noteLengths.get(path, info)?.value;
		const earlyTotal = cachedEndTotal(offset, cachedTotal);
		if (earlyTotal !== undefined) {
			if (await fileStatMatches(read)) {
				return { window: "", offset, total: earlyTotal };
			}
			cachedTotal = undefined;
		}
		return await scanNoteWindow(read, cachedTotal);
	} finally {
		await file.close();
	}
}
export function isBinary(bytes: Buffer): boolean {
	return bytes.subarray(0, BINARY_SAMPLE_BYTES).includes(0);
}
function gitRoot(dir: string, marker: string): string {
	let target = marker;
	if (!statSync(marker).isDirectory()) {
		const gitdir = readFileSync(marker, "utf8").match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
		if (gitdir === undefined || gitdir === "") {
			return dir;
		}
		target = resolve(dir, gitdir);
	}
	target = realpathSync(target);
	const commonFile = join(target, "commondir");
	const common = existsSync(commonFile)
		? realpathSync(resolve(target, readFileSync(commonFile, "utf8").trim()))
		: target;
	return basename(common) === ".git" ? dirname(common) : common;
}
function lexicalGitWorktreeRoot(cwd: string): string | undefined {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) {
			return dir;
		}
		if (dirname(dir) === dir) {
			return undefined;
		}
	}
}
export function gitWorktreeRoot(cwd: string): string | undefined {
	const lexical = lexicalGitWorktreeRoot(cwd);
	let resolved: string;
	try {
		resolved = realpathSync(cwd);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
			return lexical;
		}
		throw error instanceof Error ? error : new Error(String(error));
	}
	if (samePath(resolved, cwd)) {
		return lexical;
	}
	const physical = lexicalGitWorktreeRoot(resolved);
	if (lexical === undefined) {
		return physical;
	}
	if (physical === undefined) {
		return lexical;
	}
	try {
		return samePath(realpathSync(lexical), realpathSync(physical)) ? lexical : physical;
	} catch {
		return lexical;
	}
}
/** Conventional repos share the primary checkout; separate Git directories own their shared root. */
function notesRoot(root: string): string {
	try {
		return gitRoot(root, join(root, ".git"));
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
			return root;
		}
		throw error instanceof Error ? error : new Error(String(error));
	} // Orphaned worktrees retain local notes.
}
function isPackageResolver(value: unknown): value is (path: string) => string {
	return typeof value === "function";
}
function packageInstallPath(root: string): string {
	// Only the store key follows Pi's selector. Git discovery and migration use the pinned checkout.
	let install = root;
	if (isPackageResolver(resolveGitPackagePath)) {
		// The host resolves the innermost package first when installs are nested.
		for (;;) {
			const next = resolveGitPackagePath(install);
			if (next === install) {
				break;
			}
			install = next;
		}
	}
	return install;
}
function packageRelativePath(
	installs: string,
	root: string,
	caseInsensitive = process.platform === "win32",
): string | undefined {
	if (!caseInsensitive) {
		const path = relative(installs, root);
		return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
			? path
			: undefined;
	}
	const resolvedInstalls = resolve(installs);
	const resolvedRoot = resolve(root);
	const path = relative(resolvedInstalls.toLowerCase(), resolvedRoot.toLowerCase());
	if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
		return undefined;
	}
	const depth = path.split(sep).length;
	const rootParts = resolvedRoot.split(sep);
	return rootParts.slice(rootParts.length - depth).join(sep);
}
type PackageStore = { readonly destination: string; readonly previous: readonly string[] };
function packageStore(
	installs: string,
	checkout: string,
	pinned: string,
	directory: (path: string, foldCase: boolean) => string,
	caseInsensitive = isCaseInsensitiveNotesRoot(installs),
): PackageStore | undefined {
	const install = packageInstallPath(checkout);
	const path = packageRelativePath(installs, install, caseInsensitive);
	if (path === undefined) {
		return;
	}
	const destination = directory(path, caseInsensitive);
	const previous: string[] = [];
	const pushPrevious = (candidate: string) => {
		if (
			!samePath(candidate, destination) &&
			!previous.some((item) => samePath(item, candidate))
		) {
			previous.push(candidate);
		}
	};
	if (caseInsensitive) {
		pushPrevious(directory(path, false));
		// Also check the on-disk canonical casing so opening a lowercase alias migrates a legacy mixed-case store.
		const nativeInstalls = existsSync(installs) ? realpathSync.native(installs) : installs;
		const nativeInstall = existsSync(install) ? realpathSync.native(install) : install;
		const nativePath = packageRelativePath(nativeInstalls, nativeInstall, true);
		if (nativePath !== undefined) {
			pushPrevious(directory(nativePath, false));
		}
	}
	// Older versions keyed notes by the pinned generation, even when cwd uses the live symlink.
	const logicalRoot = checkout === pinned ? install : packageInstallPath(pinned);
	if (logicalRoot !== pinned) {
		const canonicalInstalls = existsSync(installs) ? realpathSync.native(installs) : installs;
		const canonicalPinned = existsSync(pinned) ? realpathSync.native(pinned) : pinned;
		const priorPath = packageRelativePath(canonicalInstalls, canonicalPinned, caseInsensitive);
		if (priorPath !== undefined) {
			pushPrevious(directory(priorPath, false));
			if (caseInsensitive) {
				pushPrevious(directory(priorPath, true));
			}
		}
	}
	return { destination, previous };
}
function projectPackageNotes(root: string, cwd: string): PackageStore | undefined {
	// Ordinary projects cannot be package installs. Avoid probing every ancestor again.
	if (!cwd.toLowerCase().includes(CONFIG_DIR_NAME.toLowerCase())) {
		return undefined;
	}
	let moved: PackageStore | undefined;
	let checkout = root;
	for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
		// Retain the logical checkout path when a package container or source segment is linked.
		if (existsSync(join(dir, ".git")) && samePath(realpathSync(dir), root)) {
			checkout = dir;
		}
		const dirName = basename(dir);
		const parentDir = dirname(dir);
		const parentName = basename(parentDir);
		if (
			dirName.toLowerCase() !== "git" ||
			parentName.toLowerCase() !== CONFIG_DIR_NAME.toLowerCase()
		) {
			continue;
		}
		const caseInsensitive = isCaseInsensitiveNotesRoot(parentDir);
		if (!caseInsensitive && (dirName !== "git" || parentName !== CONFIG_DIR_NAME)) {
			continue;
		}
		moved =
			packageStore(
				dir,
				checkout,
				root,
				(path, foldCase) => {
					// Flat full keys keep arbitrary Git URL prefix paths out of one another's note stores.
					const normalized = path.replaceAll(sep, "/");
					const key = hash(
						"sha256",
						foldCase ? normalized.toLowerCase() : normalized,
						"hex",
					);
					return join(realpathSync.native(parentDir), "package-notes", key, "notes");
				},
				caseInsensitive,
			) ?? moved;
	}
	// The outermost package container also protects packages installed inside another package.
	return moved;
}
function isPiCheckout(checkout: string): boolean {
	const path = pathComparisonKey(checkout);
	const folded = isCaseInsensitiveNotesRoot(checkout) ? path.toLowerCase() : path;
	const configDir = isCaseInsensitiveNotesRoot(checkout)
		? CONFIG_DIR_NAME.toLowerCase()
		: CONFIG_DIR_NAME;
	return (
		folded.includes(`${sep}${join(configDir, "agent", "git")}${sep}`) ||
		folded.includes(`${sep}${join(configDir, "git")}${sep}`) ||
		packageInstallPath(checkout) !== checkout
	);
}
/**
 * Pi's package manager installs Git sources in <agent>/git or <project>/.pi/git and runs
 * `git clean -fdx` inside their checkouts on update. Keep notes alongside, not inside, that tree.
 */
function packageNotes(
	root: string,
	cwd: string,
	checkout: string,
	dir: string | null,
): PackageStore | undefined {
	// Pi cleans only the checkouts; folders that hold several of them keep their own notes.
	if (root !== checkout && !existsSync(join(root, ".git"))) {
		return;
	}
	// A directory named git alone does not identify a Pi package.
	if (dir === null && !isPiCheckout(checkout) && !isPiCheckout(root)) {
		return;
	}
	const agentDir = requireAgentDir(dir);
	const installs = join(agentDir, "git");
	const canonicalInstalls = existsSync(installs) ? realpathSync(installs) : installs;
	const globalDir = (path: string) => join(agentDir, "notes", path);
	const global =
		packageStore(canonicalInstalls, root, root, globalDir) ??
		(samePath(canonicalInstalls, installs)
			? undefined
			: packageStore(installs, root, root, globalDir));
	return (
		global ??
		projectPackageNotes(root, cwd) ??
		(root === cwd ? undefined : projectPackageNotes(root, root))
	);
}
/** A hard link publishes a complete note without replacing a concurrent writer's file. */
function tryLinkNote(source: string, target: string): boolean {
	try {
		linkSync(source, target);
		return true;
	} catch (error) {
		if (unsupportedNoteLink(error)) {
			return false;
		}
		throw error;
	}
}
export function unsupportedNoteLink(error: unknown): boolean {
	const code = errorCode(error);
	return code === "EXDEV" || code === "EPERM" || code === "ENOTSUP";
}
function publishStagedCheckoutFile(staged: string, destination: string): void {
	const claim = join(
		dirname(destination),
		`${APPEND_METADATA_PREFIX}claim-${hash("sha256", basename(destination)).slice(0, 16)}`,
	);
	try {
		mkdirSync(claim);
	} catch (error) {
		const code = errorCode(error);
		if (code === "EEXIST") {
			throw error;
		}
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
			throw Object.assign(new Error(`Destination publication claimed: ${destination}`), {
				code: "EEXIST",
			});
		}
		throw error;
	}
	try {
		if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
			throw Object.assign(new Error(`Destination already exists: ${destination}`), {
				code: "EEXIST",
			});
		}
		renameSync(staged, destination);
	} finally {
		try {
			rmdirSync(claim);
		} catch {
			/* Preserve the publication outcome if claim cleanup fails. */
		}
	}
}
/** A volume without links still publishes atomically via sibling temp + exclusive claim + rename. */
function writeNewCheckoutFile(source: string, destination: string): void {
	const input = openSync(source, "r");
	try {
		const mode = fstatSync(input).mode & 0o777;
		const staged = publicationTemporaryPath(destination);
		const output = openSync(staged, "wx", mode);
		let closed = false;
		try {
			const buffer = Buffer.alloc(64 * 1024);
			for (let read = readSync(input, buffer); read > 0; read = readSync(input, buffer)) {
				writeFileSync(output, buffer.subarray(0, read));
			}
			fchmodSync(output, mode);
			closeSync(output);
			closed = true;
			publishStagedCheckoutFile(staged, destination);
		} catch (error) {
			if (!closed) {
				try {
					closeSync(output);
				} catch {
					/* Preserve the copy error if closing also fails. */
				}
			}
			try {
				rmSync(staged, { force: true });
			} catch {
				/* Preserve the copy error if cleanup also fails. */
			}
			throw error;
		}
	} finally {
		closeSync(input);
	}
}
function sameCheckoutSnapshot(left: Readonly<BigIntStats>, right: Readonly<BigIntStats>): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}
function copyCheckoutFile(local: string, moved: string, original: Readonly<BigIntStats>): boolean {
	const temporary = publicationTemporaryPath(moved);
	// Own the staging file before the copy can fail, even before it opens its destination.
	const staging = openSync(temporary, "wx");
	try {
		closeSync(staging);
		copyFileSync(local, temporary);
		// Verify the source snapshot did not change during the copy before publishing.
		const afterCopy = lstatSync(local, { bigint: true });
		if (!sameCheckoutSnapshot(original, afterCopy)) {
			return false;
		}
		const staged = lstatSync(temporary, { bigint: true });
		if (staged.size !== original.size) {
			return false;
		}
		// Some destination volumes do not support even same-directory hard links.
		if (!tryLinkNote(temporary, moved)) {
			writeNewCheckoutFile(temporary, moved);
		}
		return true;
	} finally {
		try {
			rmSync(temporary, { force: true });
		} catch {
			/* A staging cleanup failure must not replace the copy outcome. */
		}
	}
}
function mergeCheckoutFile(local: string, moved: string): void {
	try {
		const linked = tryLinkNote(local, moved);
		// The link identifies the published inode. A copy needs a snapshot before staging.
		const original = lstatSync(linked ? moved : local, { bigint: true });
		if (!linked && !copyCheckoutFile(local, moved, original)) {
			return;
		}
		const current = lstatSync(local, { bigint: true });
		if (sameCheckoutSnapshot(current, original)) {
			unlinkSync(local);
		}
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "EEXIST") {
			throw error;
		}
	}
}
function moveCheckoutNotes(local: string, moved: string): void {
	let destination = lstatSync(moved, { throwIfNoEntry: false });
	if (destination === undefined) {
		mkdirSync(dirname(moved), { recursive: true });
		try {
			renameSync(local, moved);
			return;
		} catch (error) {
			const code = errorCode(error);
			if (code === "ENOENT") {
				return;
			}
			const windowsContention =
				process.platform === "win32" && (code === "EPERM" || code === "EACCES");
			if (code === "EXDEV") {
				mkdirSync(moved, { recursive: true });
			} else if (code !== "EEXIST" && code !== "ENOTEMPTY" && !windowsContention) {
				throw error;
			}
			destination = lstatSync(moved, { throwIfNoEntry: false });
			if (windowsContention && destination?.isDirectory() !== true) {
				throw error;
			}
		}
	}
	if (destination?.isDirectory() === true) {
		mergeCheckoutNotes(local, moved);
	}
}
type CheckoutEntry = {
	readonly name: string;
	readonly source: string;
	readonly isDir: boolean;
	readonly isFile: boolean;
};
function classifyCheckoutEntry(source: string, name: string): CheckoutEntry | undefined {
	const info = lstatSync(source, { throwIfNoEntry: false });
	if (info === undefined) {
		return undefined;
	}
	return { name, source, isDir: info.isDirectory(), isFile: info.isFile() };
}
function readCheckoutEntries(local: string): readonly CheckoutEntry[] {
	try {
		const entries: CheckoutEntry[] = [];
		for (const entry of readdirSync(local, { withFileTypes: true })) {
			const source = join(local, entry.name);
			if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink()) {
				const classified = classifyCheckoutEntry(source, entry.name);
				if (classified !== undefined) {
					entries.push(classified);
				}
				continue;
			}
			entries.push({
				name: entry.name,
				source,
				isDir: entry.isDirectory(),
				isFile: entry.isFile(),
			});
		}
		return entries;
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
			throw error;
		}
		const entries: CheckoutEntry[] = [];
		for (const name of readdirSync(local)) {
			const classified = classifyCheckoutEntry(join(local, name), name);
			if (classified !== undefined) {
				entries.push(classified);
			}
		}
		return entries;
	}
}
function mergeCheckoutNotes(local: string, moved: string): void {
	try {
		for (const entry of readCheckoutEntries(local)) {
			const target = join(moved, entry.name);
			if (entry.isDir) {
				moveCheckoutNotes(entry.source, target);
			} else if (entry.isFile && !isPublicationTemporaryName(entry.name)) {
				mergeCheckoutFile(entry.source, target);
			}
		}
		rmdirSync(local);
	} catch (error) {
		// Another session may have moved the directory, or conflicts may still be there.
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
			throw error;
		}
	}
}
function migrateDir(source: string, destination: string): void {
	if (
		!samePath(source, destination) &&
		lstatSync(source, { throwIfNoEntry: false })?.isDirectory() === true
	) {
		moveCheckoutNotes(source, destination);
	}
}
/** The notes directory for `cwd`, moving any notes found inside a Pi package checkout. */
export function notesDir(cwd: string, agentDir = availableAgentDir()): string {
	const checkout = gitWorktreeRoot(cwd);
	if (checkout === undefined) {
		return join(cwd, CONFIG_DIR_NAME, "notes");
	}
	const root = notesRoot(checkout);
	const local = join(root, CONFIG_DIR_NAME, "notes");
	const store = packageNotes(root, cwd, checkout, agentDir);
	if (store === undefined) {
		return local;
	}
	for (const previous of store.previous) {
		migrateDir(previous, store.destination);
	}
	migrateDir(local, store.destination);
	return store.destination;
}
