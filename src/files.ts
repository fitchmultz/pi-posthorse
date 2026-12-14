import { hash, randomUUID } from "node:crypto";
import {
	createReadStream,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	symlinkSync,
} from "node:fs";
import {
	access,
	constants,
	lstat,
	open,
	readFile,
	readlink,
	realpath,
	rename,
	stat,
	unlink,
	type FileHandle,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorCode } from "./contracts.ts";
import { samePath } from "./paths.ts";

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
/** Same-directory replacement; pre-rename failures preserve the old note and its metadata. */
export async function publishFile(
	path: string,
	content: string,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const target = await resolveFileTarget(path);
	const previous = await existingNote(target);
	const temporary = join(dirname(target), `.posthorse-${randomUUID()}.tmp`);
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
/** Count UTF-16 code units, retaining only the requested page. Binary notes have no text window. */
export async function readNoteWindow(
	path: string,
	offset: number,
	limit: number,
	signal?: AbortSignal,
): Promise<{ readonly window: string; readonly total: number } | undefined> {
	signal?.throwIfAborted();
	const file = await open(path, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const decoder = new StringDecoder("utf8");
		let bytesSeen = 0;
		let total = 0;
		let window = "";
		while (true) {
			const { bytesRead } = await file.read(buffer);
			signal?.throwIfAborted();
			const bytes = buffer.subarray(0, bytesRead);
			if (
				bytesSeen < BINARY_SAMPLE_BYTES &&
				bytes.subarray(0, BINARY_SAMPLE_BYTES - bytesSeen).includes(0)
			) {
				return;
			}
			bytesSeen += bytesRead;
			const text = bytesRead === 0 ? decoder.end() : decoder.write(bytes);
			if (total < offset + limit && total + text.length > offset) {
				window += text.slice(Math.max(0, offset - total), offset + limit - total);
			}
			total += text.length;
			if (bytesRead === 0) {
				return { window, total };
			}
		}
	} finally {
		await file.close();
	}
}
/** A whole file as UTF-8 text, or undefined for binary content. */
export async function readText(path: string, signal?: AbortSignal): Promise<string | undefined> {
	const bytes = await readFile(path, { signal });
	return bytes.subarray(0, BINARY_SAMPLE_BYTES).includes(0) ? undefined : bytes.toString("utf8");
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
	const common = realpathSync(
		existsSync(commonFile) ? resolve(target, readFileSync(commonFile, "utf8").trim()) : target,
	);
	return basename(common) === ".git" ? dirname(common) : common;
}
export function gitWorktreeRoot(cwd: string): string | undefined {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) {
			return dir;
		}
		if (dirname(dir) === dir) {
			return undefined;
		}
	}
}
/** Conventional repos share the primary checkout; separate Git directories own their shared root. */
function notesRoot(cwd: string): string {
	const root = gitWorktreeRoot(cwd);
	if (root === undefined) {
		return cwd;
	}
	try {
		return gitRoot(root, join(root, ".git"));
	} catch {
		return root;
	} // Orphaned worktrees retain local notes.
}
function packageRelativePath(installs: string, root: string): string | undefined {
	const path = relative(installs, root);
	return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
		? path
		: undefined;
}
function projectPackageNotes(root: string, cwd: string): string | undefined {
	let moved: string | undefined;
	let checkout = root;
	for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
		// Retain the logical checkout path when a package container or source segment is linked.
		if (existsSync(join(dir, ".git")) && samePath(realpathSync(dir), root)) {
			checkout = dir;
		}
		if (basename(dir) !== "git" || basename(dirname(dir)) !== CONFIG_DIR_NAME) {
			continue;
		}
		const path = packageRelativePath(dir, checkout);
		if (path !== undefined) {
			// Flat full keys keep arbitrary Git URL prefix paths out of one another's note stores.
			const key = hash("sha256", path.replaceAll(sep, "/"), "hex");
			moved = join(realpathSync(dirname(dir)), "package-notes", key, "notes");
		}
	}
	// The outermost package container also protects packages installed inside another package.
	return moved;
}
/**
 * Pi's package manager installs Git sources in <agent>/git or <project>/.pi/git and runs
 * `git clean -fdx` inside their checkouts on update. Keep notes alongside, not inside, that tree.
 * ponytail: notes a package commits under `.pi/notes` return with each update and move into
 * another `from-checkout-*` folder; skip tracked files if a package ever commits its notes.
 */
function packageNotes(root: string, cwd: string): string | undefined {
	// Pi cleans only the checkouts; folders that hold several of them keep their own notes.
	if (!existsSync(join(root, ".git"))) {
		return;
	}
	const agentDir = getAgentDir();
	const installs = join(agentDir, "git");
	const path = packageRelativePath(
		existsSync(installs) ? realpathSync(installs) : installs,
		root,
	);
	return path === undefined
		? (projectPackageNotes(root, cwd) ?? projectPackageNotes(root, root))
		: join(agentDir, "notes", path);
}
/** Preserve every existing entry, including empty directories and dangling links. */
function migrationTarget(moved: string): string {
	if (lstatSync(moved, { throwIfNoEntry: false }) === undefined) {
		return moved;
	}
	const base = join(moved, `from-checkout-${Date.now()}`);
	let target = base;
	for (let suffix = 1; lstatSync(target, { throwIfNoEntry: false }) !== undefined; suffix++) {
		target = `${base}-${suffix}`;
	}
	return target;
}
type NotesDirCacheEntry = {
	readonly local: string;
	readonly moved: string | undefined;
	readonly expiresAt: number;
};
const NOTES_DIR_CACHE_TTL_MS = 2_000;
const NOTES_DIR_CACHE_MAX = 64;
const notesDirCache = new Map<string, NotesDirCacheEntry>();

export function clearNotesDirCache(): void {
	notesDirCache.clear();
}
function migrateCheckoutNotes(local: string, moved: string): void {
	if (lstatSync(local, { throwIfNoEntry: false })?.isDirectory() !== true) {
		return;
	}
	mkdirSync(dirname(moved), { recursive: true });
	// Notes an older Posthorse wrote here after an earlier move keep a folder of their own.
	const target = migrationTarget(moved);
	try {
		renameSync(local, target);
	} catch (error) {
		if (lstatSync(local, { throwIfNoEntry: false })?.isDirectory() === true) {
			throw error;
		}
		return;
	}
	try {
		// Sessions still running an older Posthorse keep reaching the notes until they reload.
		symlinkSync(moved, local, "junction");
	} catch (error) {
		if (lstatSync(local, { throwIfNoEntry: false })?.isDirectory() === true) {
			throw error;
		}
		// Notes are already outside the checkout; the compatibility link is optional.
	}
}
function rememberNotesDir(key: string, entry: NotesDirCacheEntry): void {
	notesDirCache.delete(key);
	if (notesDirCache.size >= NOTES_DIR_CACHE_MAX) {
		const oldest = notesDirCache.keys().next().value;
		if (oldest !== undefined) {
			notesDirCache.delete(oldest);
		}
	}
	notesDirCache.set(key, entry);
}
/** The notes directory for `cwd`, moving any notes found inside a Pi package checkout. */
export function notesDir(cwd: string): string {
	const key = `${cwd}\0${getAgentDir()}`;
	const now = performance.now();
	const cached = notesDirCache.get(key);
	if (cached !== undefined && cached.expiresAt > now) {
		if (cached.moved !== undefined) {
			migrateCheckoutNotes(cached.local, cached.moved);
			return cached.moved;
		}
		return cached.local;
	}
	const root = notesRoot(cwd);
	const local = join(root, CONFIG_DIR_NAME, "notes");
	const moved = packageNotes(root, cwd);
	if (moved !== undefined) {
		migrateCheckoutNotes(local, moved);
	}
	rememberNotesDir(key, { local, moved, expiresAt: now + NOTES_DIR_CACHE_TTL_MS });
	return moved ?? local;
}
