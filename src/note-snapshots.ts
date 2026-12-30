import { execFile } from "node:child_process";
import { createHash, hash, randomUUID, type Hash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	createReadStream,
	fstatSync,
	openSync,
	readSync,
	type Stats,
} from "node:fs";
import {
	link,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	unlink,
	writeFile,
	type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { matchesStat, type StatCache } from "./bounded-cache.ts";
import { errorCode, isRecord } from "./contracts.ts";
import {
	APPEND_METADATA_PREFIX,
	ignoreMissingPath,
	publicationTemporaryPath,
	unsupportedNoteLink,
} from "./files.ts";
import { samePath } from "./paths.ts";
import {
	addressIn,
	canonicalPath,
	isCaseInsensitiveNotesRoot,
	noteOwnershipKey,
	notePath,
	parseBinding,
	sameOwner,
	scopeDirectory,
	type ForkBinding,
	type NoteAddress,
	type NoteBinding,
	type NoteIdentity,
	type NoteSeed,
	type NoteScope,
} from "./note-scopes.ts";

export function fileIdentity(info: NoteIdentity): NoteIdentity {
	return {
		size: info.size,
		mtimeMs: info.mtimeMs,
		ctimeMs: info.ctimeMs,
		ino: info.ino,
		dev: info.dev,
	};
}
export async function fileDigest(path: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const hasher = createHash("sha256");
	await pipeline(createReadStream(path, { signal }), hasher);
	return hasher.digest("hex");
}
function ignoreCleanupFailure(): void {
	// A failed cleanup cannot replace the primary operation's result.
}
function requireRegularNote(info: Stats, path: string): void {
	if (!info.isFile()) {
		throw Object.assign(new Error(`Not a regular file: ${path}`), {
			code: info.isDirectory() ? "EISDIR" : "EINVAL",
		});
	}
}
/** Prevent a swapped-in FIFO from blocking open and verify the actual descriptor. */
async function openRegularNote(path: string, noFollow = false) {
	const flags =
		constants.O_RDONLY |
		(process.platform === "win32"
			? 0
			: constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0));
	const handle = await open(path, flags);
	try {
		const info = await handle.stat();
		requireRegularNote(info, path);
		return { handle, info };
	} catch (error) {
		await handle.close().catch(ignoreCleanupFailure);
		throw error;
	}
}
const unsupportedDirectorySync = new Set([
	"EINVAL",
	"EBADF",
	"EROFS",
	"EPERM",
	"EACCES",
	"ENOSYS",
	"ENOTSUP",
	"EOPNOTSUPP",
	"EISDIR",
]);
export async function syncDirectory(directory: string): Promise<void> {
	try {
		const handle = await open(directory, "r");
		try {
			await handle.sync();
		} catch (error) {
			await handle.close().catch(ignoreCleanupFailure);
			throw error;
		}
		await handle.close();
	} catch (error) {
		const code = errorCode(error);
		// The platform may not support directory fsync. Storage failures aren't success.
		if (code === undefined || !unsupportedDirectorySync.has(code)) {
			throw error;
		}
	}
}
export async function ensureNoteDirectory(directory: string): Promise<void> {
	const created = await mkdir(directory, { recursive: true });
	if (created !== undefined) {
		const parent = dirname(created);
		for (let current = dirname(directory); ; current = dirname(current)) {
			await syncDirectory(current);
			if (current === parent || dirname(current) === current) {
				break;
			}
		}
	}
}
/** Hold an exclusive sibling until its fully synced contents can be published. */
export async function withSyncedTemporary<Staged, Result>(
	path: string,
	mode: number,
	stage: (file: FileHandle) => Promise<Staged>,
	publish: (temporary: string, staged: Staged) => Promise<Result>,
): Promise<Result> {
	const temporary = publicationTemporaryPath(path);
	const file = await open(temporary, "wx", mode);
	try {
		const staged = await stage(file);
		await file.sync();
		await file.close();
		return await publish(temporary, staged);
	} finally {
		await file.close().catch(ignoreCleanupFailure);
		await rm(temporary, { force: true }).catch(ignoreCleanupFailure);
	}
}
async function appendMetadataInfo(path: string) {
	const info = await lstat(path).catch(ignoreMissingPath);
	if (info !== undefined && !info.isFile()) {
		const kind = info.isSymbolicLink() ? "a symbolic link" : "a non-regular file";
		throw new Error(`Cannot use ${kind} for Posthorse append metadata: ${path}`);
	}
	return info;
}
export async function readAppendMetadata(
	path: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
	if ((await appendMetadataInfo(path)) === undefined) {
		return;
	}
	const opened = await openRegularNote(path, true).catch(ignoreMissingPath);
	if (opened === undefined) {
		return;
	}
	const { handle } = opened;
	try {
		const text = await handle.readFile("utf8");
		const value: unknown = JSON.parse(text);
		if (isRecord(value)) {
			return value;
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
	} finally {
		await handle.close();
	}
	throw new Error(
		`Invalid Posthorse append metadata at ${path}. Restore the metadata before retrying.`,
	);
}
export async function publishAppendMetadata(path: string, content: string): Promise<void> {
	await appendMetadataInfo(path);
	await withSyncedTemporary(
		path,
		0o666,
		(file) => file.writeFile(content),
		async (temporary) => {
			await appendMetadataInfo(path);
			await rename(temporary, path);
		},
	);
	await syncDirectory(dirname(path));
}
export async function readMutationBytes(
	path: string,
	signal?: AbortSignal,
	output?: FileHandle,
): Promise<
	| { readonly digest: Hash; readonly info: Stats; readonly lastByte: number | undefined }
	| undefined
> {
	signal?.throwIfAborted();
	const opened = await openRegularNote(path, true).catch(ignoreMissingPath);
	if (opened === undefined) {
		return;
	}
	const { handle, info } = opened;
	const digest = createHash("sha256");
	let lastByte: number | undefined;
	try {
		for await (const chunk of handle.createReadStream({ signal, autoClose: false })) {
			if (!Buffer.isBuffer(chunk)) {
				throw new Error(`Expected a byte stream from ${path}.`);
			}
			digest.update(chunk);
			lastByte = chunk.at(-1);
			await output?.writeFile(chunk, { signal });
		}
	} finally {
		await handle.close();
	}
	return { digest, info, lastByte };
}
export function needsNewlineSeparator(size: number, lastByte: number | undefined): boolean {
	return size > 0 && lastByte !== 10;
}
export function appendNote(path: string, content: string): void {
	const flags =
		constants.O_RDWR |
		constants.O_CREAT |
		constants.O_APPEND |
		(process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
	const fd = openSync(path, flags);
	try {
		const info = fstatSync(fd);
		requireRegularNote(info, path);
		const last = Buffer.alloc(1);
		const separator =
			info.size > 0 &&
			readSync(fd, last, 0, 1, info.size - 1) === 1 &&
			needsNewlineSeparator(info.size, last[0])
				? "\n"
				: "";
		appendFileSync(fd, separator + content, "utf8");
	} finally {
		closeSync(fd);
	}
}
async function parseManifest(directory: string, path: string): Promise<ForkBinding | undefined> {
	const { handle } = await openRegularNote(path);
	let raw: unknown;
	try {
		raw = JSON.parse(await handle.readFile("utf8"));
	} finally {
		await handle.close();
	}
	const binding = parseBinding(raw);
	if (binding?.kind !== "fork") {
		return undefined;
	}
	const expected = scopeDirectory(binding);
	return samePath(expected, directory) ||
		samePath(canonicalPath(expected), canonicalPath(directory))
		? binding
		: undefined;
}
export async function readManifest(
	directory: string,
	cache?: StatCache<ForkBinding>,
): Promise<ForkBinding | undefined> {
	const path = join(dirname(directory), "manifest.json");
	try {
		const info = await stat(path);
		if (!info.isFile()) {
			cache?.delete(directory);
			return;
		}
		const cached = cache?.get(directory, info);
		if (cached !== undefined) {
			return cached.value;
		}
		const binding = await parseManifest(directory, path);
		if (binding !== undefined) {
			cache?.set(directory, info, binding);
		}
		return binding;
	} catch (error) {
		const code = errorCode(error);
		if (
			error instanceof SyntaxError ||
			code === "ENOENT" ||
			code === "ENOTDIR" ||
			code === "EISDIR" ||
			code === "ELOOP"
		) {
			cache?.delete(directory);
			return;
		}
		throw error;
	}
}
export type SnapshotNote = {
	readonly path: string;
	readonly source: NoteAddress;
	readonly lineage: NoteAddress;
	readonly anchors: readonly string[];
};
const NOTE_IO_BATCH = 16;
/** Results retain input order. A failed batch settles all launched work before propagating failure. */
export async function mapBatch<Input, Output>(
	items: readonly Input[],
	fn: (item: Input) => Promise<Output>,
	batchSize = NOTE_IO_BATCH,
): Promise<Output[]> {
	const results: Output[] = [];
	for (let start = 0; start < items.length; start += batchSize) {
		const settled = await Promise.allSettled(
			items.slice(start, start + batchSize).map((item) => fn(item)),
		);
		for (const item of settled) {
			if (item.status === "rejected") {
				throw item.reason instanceof Error ? item.reason : new Error(String(item.reason));
			}
			results.push(item.value);
		}
	}
	return results;
}
type CopyResult =
	| { readonly kind: "verified"; readonly seed: NoteSeed }
	| { readonly kind: "failed"; readonly error: Error }
	| { readonly kind: "unverified"; readonly error: Error };
async function removeOwnedCopy(output: FileHandle, destination: string): Promise<void> {
	const owned = await output.stat({ bigint: true });
	const current = await lstat(destination, { bigint: true }).catch(ignoreMissingPath);
	if (current?.dev === owned.dev && current.ino === owned.ino) {
		await unlink(destination);
	}
}
async function writeNewNote(
	temporary: string,
	destination: string,
	onPublished: () => void,
): Promise<void> {
	const { handle, info } = await openRegularNote(temporary, true);
	try {
		// Only the exclusive open can arbitrate with writers outside our claim protocol.
		const output = await open(destination, "wx", 0o600);
		try {
			await output.writeFile(handle.createReadStream({ autoClose: false }));
			await output.chmod(info.mode & 0o777);
			await output.utimes(info.atimeMs / 1000, info.mtimeMs / 1000);
			await output.sync();
		} catch (error) {
			await removeOwnedCopy(output, destination).catch(ignoreCleanupFailure);
			await output.close().catch(ignoreCleanupFailure);
			throw error;
		}
		onPublished();
		await output.close();
	} finally {
		await handle.close().catch(ignoreCleanupFailure);
	}
}
async function publishNewNote(
	temporary: string,
	destination: string,
	onPublished: () => void,
): Promise<void> {
	try {
		await link(temporary, destination);
	} catch (error) {
		if (!unsupportedNoteLink(error)) {
			throw error;
		}
		return writeNewNote(temporary, destination, onPublished);
	}
	onPublished();
}
async function stageCopy(
	source: string,
	before: Stats,
	destination: string,
	mode: number,
	onPublished: () => void,
): Promise<void> {
	const { handle, info } = await openRegularNote(source);
	try {
		if (!matchesStat(before, info)) {
			throw new Error(
				`Source note changed before snapshot: ${source}. Retry initialization.`,
			);
		}
		await withSyncedTemporary(
			destination,
			0o600,
			async (file) => {
				await file.writeFile(handle.createReadStream({ autoClose: false }));
				await file.chmod(mode);
				await file.utimes(before.atimeMs / 1000, before.mtimeMs / 1000);
			},
			(temporary) => publishNewNote(temporary, destination, onPublished),
		);
	} finally {
		await handle.close().catch(ignoreCleanupFailure);
	}
}
async function copyNote(
	note: SnapshotNote,
	destination: string,
	writable = false,
): Promise<CopyResult> {
	const publication = { published: false };
	try {
		const source = notePath(note.source, note.source.path);
		const before = await stat(source);
		requireRegularNote(before, source);
		await ensureNoteDirectory(dirname(destination));
		await stageCopy(
			source,
			before,
			destination,
			(before.mode & 0o777) | (writable ? 0o200 : 0),
			() => {
				publication.published = true;
			},
		);
		await syncDirectory(dirname(destination));
		const after = await stat(source);
		if (!matchesStat(before, after)) {
			throw new Error(
				`Source note changed during snapshot: ${source}. Retry initialization.`,
			);
		}
		const [digest, destInfo] = await Promise.all([fileDigest(destination), stat(destination)]);
		return {
			kind: "verified",
			seed: {
				path: note.path,
				source: addressIn(note.source, note.source.path),
				lineage: addressIn(note.lineage, note.lineage.path),
				digest,
				identity: fileIdentity(destInfo),
				anchors: note.anchors,
			},
		};
	} catch (error) {
		return {
			kind: publication.published ? "unverified" : "failed",
			error: error instanceof Error ? error : new Error(String(error)),
		};
	}
}
type SnapshotPreparation =
	| { readonly kind: "existing"; readonly binding: ForkBinding }
	| { readonly kind: "empty" }
	| { readonly kind: "staging"; readonly stage: string; readonly container: string };
async function prepareSnapshot(
	binding: ForkBinding,
	notes: readonly SnapshotNote[],
): Promise<SnapshotPreparation> {
	const directory = scopeDirectory(binding);
	const existing = await readManifest(directory);
	if (existing !== undefined && sameOwner(existing.owner, binding.owner)) {
		return { kind: "existing", binding: existing };
	}
	const container = dirname(directory);
	if (
		await lstat(container).catch((error: unknown) => {
			if (errorCode(error) === "ENOENT") {
				return;
			}
			throw error;
		})
	) {
		const winner = await readManifest(directory);
		if (winner !== undefined && sameOwner(winner.owner, binding.owner)) {
			return { kind: "existing", binding: winner };
		}
		throw new Error(`Incomplete notes snapshot: preserving unexpected data at ${container}.`);
	}
	if (notes.length === 0) {
		return { kind: "empty" };
	}
	await ensureNoteDirectory(dirname(container));
	const stage = await mkdtemp(join(dirname(container), ".staging-"));
	return { kind: "staging", stage, container };
}
/** Publication is the ownership boundary. An existing unrelated directory is never overwritten. */
export async function snapshot(
	binding: ForkBinding,
	notes: readonly SnapshotNote[],
): Promise<ForkBinding> {
	const preparation = await prepareSnapshot(binding, notes);
	if (preparation.kind !== "staging") {
		return preparation.kind === "existing" ? preparation.binding : binding;
	}
	const { stage, container } = preparation;
	try {
		// Keep each file's identity and digest paired with the bytes actually copied.
		const seeds = await mapBatch(notes, async (note) => {
			const result = await copyNote(
				note,
				notePath({ root: stage, scope: "notes" }, note.path),
			);
			if (result.kind !== "verified") {
				throw result.error;
			}
			return result.seed;
		});
		const complete: ForkBinding = { ...binding, seeds };
		await writeFile(join(stage, "manifest.json"), JSON.stringify(complete), {
			flag: "wx",
			flush: true,
		});
		await syncDirectory(stage);
		try {
			await rename(stage, container);
			await syncDirectory(dirname(container));
		} catch (error) {
			const code = errorCode(error);
			if (
				code === "ENOTEMPTY" ||
				code === "EEXIST" ||
				code === "EPERM" ||
				code === "EACCES"
			) {
				const winner = await readManifest(scopeDirectory(binding));
				if (winner !== undefined && sameOwner(winner.owner, binding.owner)) {
					return winner;
				}
			}
			throw error;
		}
		return complete;
	} catch (error) {
		throw new Error(
			`Incomplete notes snapshot for ${scopeDirectory(binding)}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	} finally {
		await rm(stage, { recursive: true, force: true }).catch(ignoreCleanupFailure);
	}
}
/** Called inside the destination's native mutation queue, never queues that path recursively. */
export async function adoptNote(binding: NoteBinding, note: SnapshotNote): Promise<CopyResult> {
	return copyNote(note, notePath(binding, note.path), true);
}

function remainingMs(deadline: number): number {
	return Math.max(0, Math.ceil(deadline - performance.now()));
}
let ownStart: string | undefined;
let pendingStart: { deadline: number; promise: Promise<string> } | undefined;
async function waitForStart(promise: Promise<string>, deadline: number): Promise<string> {
	const remaining = Math.max(0, deadline - performance.now());
	if (remaining === 0) {
		return "";
	}
	const timer = new AbortController();
	try {
		return await Promise.race([promise, setTimeout(remaining, "", { signal: timer.signal })]);
	} finally {
		timer.abort();
	}
}
async function publisherStart(deadline: number): Promise<string> {
	if (ownStart !== undefined) {
		return ownStart;
	}
	// Equal relative timeouts can expire at different instants across concurrent forks.
	if (pendingStart !== undefined && pendingStart.deadline >= deadline) {
		return pendingStart.deadline === deadline
			? pendingStart.promise
			: waitForStart(pendingStart.promise, deadline);
	}
	const probe = { deadline, promise: processStart(process.pid, deadline) };
	pendingStart = probe;
	const start = await probe.promise;
	if (pendingStart === probe) {
		pendingStart = undefined;
	}
	if (start !== "") {
		ownStart = start;
	}
	return start;
}
type ClaimAttempt = { readonly start: string; readonly deadline: number };
function parseProcStartTime(statLine: string): string {
	const close = statLine.lastIndexOf(")");
	if (close === -1) {
		return "";
	}
	const fields = statLine
		.slice(close + 1)
		.trimStart()
		.split(/\s+/u);
	return fields[19] ?? "";
}
async function processStart(pid: number, deadline: number): Promise<string> {
	try {
		if (process.platform === "linux" || process.platform === "android") {
			const statLine = await readFile(`/proc/${pid}/stat`, "utf8");
			return parseProcStartTime(statLine);
		}
		// Check at spawn time: execFile treats a zero timeout as unlimited.
		const now = performance.now();
		if (deadline <= now) {
			return "";
		}
		const options = { timeout: Math.ceil(deadline - now), killSignal: "SIGKILL" } as const;
		const { stdout } =
			process.platform === "win32"
				? await promisify(execFile)(
						"powershell.exe",
						[
							"-NoProfile",
							"-Command",
							`(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`,
						],
						options,
					)
				: await promisify(execFile)("ps", ["-p", String(pid), "-o", "lstart="], {
						...options,
						env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
					});
		return stdout.trim();
	} catch {
		// A restricted host may allow a liveness probe but not access to process metadata.
		return "";
	}
}
async function deadPublisher(
	claim: string,
	marker: string,
	attempt: ClaimAttempt,
): Promise<boolean> {
	const match = /^([1-9]\d*)-[\da-f-]{36}(?:-([\da-f]{64}|unknown))?$/u.exec(marker);
	if (match === null) {
		return false;
	}
	const pid = Number(match[1]);
	try {
		process.kill(pid, 0);
	} catch (error) {
		return errorCode(error) === "ESRCH";
	}
	// A takeover renames the previous marker, so its new owner's start is in the name.
	const takeover = match[2];
	const recorded = takeover ?? (await readClaimIdentity(join(claim, marker)));
	if (recorded === "" || takeover === "unknown") {
		return false;
	}
	const live = pid === process.pid ? attempt.start : await processStart(pid, attempt.deadline);
	return live !== "" && recorded !== (takeover === undefined ? live : hash("sha256", live));
}
async function readClaimIdentity(path: string): Promise<string> {
	if (!(await lstat(path)).isFile()) {
		return "";
	}
	const { handle } = await openRegularNote(path, true);
	try {
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}
function windowsClaimContention(error: unknown): boolean {
	const code = errorCode(error);
	return (
		process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")
	);
}
async function isUnmarkedClaim(claim: string): Promise<boolean> {
	try {
		return (await lstat(claim)).isDirectory() && (await readdir(claim)).length === 0;
	} catch (error) {
		if (!windowsClaimContention(error)) {
			ignoreMissingPath(error);
		}
		return false;
	}
}

const abandonedOwnerTokens = new Set<string>();

async function recoverClaim(
	claim: string,
	owner: string,
	attempt: ClaimAttempt,
): Promise<string | undefined> {
	const [marker, ...other] = await readdir(claim);
	if (
		marker === undefined ||
		other.length !== 0 ||
		(!abandonedOwnerTokens.has(marker) && !(await deadPublisher(claim, marker, attempt)))
	) {
		return;
	}
	// A stale marker is exchanged in place. Losing contenders cannot remove a successor,
	// and an interruption cannot leave an unmarked directory between owners.
	const start = attempt.start === "" ? "unknown" : hash("sha256", attempt.start);
	const successor = join(claim, `${owner}-${start}`);
	await rename(join(claim, marker), successor);
	abandonedOwnerTokens.delete(marker);
	return successor;
}

async function installClaim(
	claim: string,
	owner: string,
	start: string,
): Promise<string | undefined> {
	const staged = await mkdtemp(join(dirname(claim), APPEND_METADATA_PREFIX + "stage-"));
	try {
		await writeFile(join(staged, owner), start, { flag: "wx" });
		try {
			await rename(staged, claim);
			return join(claim, owner);
		} catch (error) {
			const code = errorCode(error);
			if (
				code !== "ENOTEMPTY" &&
				code !== "EEXIST" &&
				code !== "ENOTDIR" &&
				!windowsClaimContention(error)
			) {
				throw error;
			}
			return undefined;
		}
	} finally {
		await rm(staged, { recursive: true, force: true }).catch(ignoreCleanupFailure);
	}
}

async function tryClaim(claim: string, deadline: number): Promise<string | undefined> {
	const owner = `${process.pid}-${randomUUID()}`;
	const info = await lstat(claim).catch((error: unknown): null | undefined => {
		if (!windowsClaimContention(error)) {
			ignoreMissingPath(error);
			return;
		}
		return null;
	});
	if (info === null) {
		return;
	}
	if (info !== undefined && !info.isDirectory()) {
		throw Object.assign(
			new Error(`Cannot acquire publication claim ${claim}: not a directory.`),
			{ code: "EBUSY" },
		);
	}
	const start = await publisherStart(deadline);
	try {
		return info === undefined
			? await installClaim(claim, owner, start)
			: await recoverClaim(claim, owner, { start, deadline });
	} catch (error) {
		if (errorCode(error) !== "ENOENT" && !windowsClaimContention(error)) {
			throw error;
		}
		return undefined;
	}
}

// A suspended owner keeps its claim, but cannot hold our local mutation queue forever.
const CLAIM_WAIT_MS = 1_000;
async function waitForClaim<T>(
	claim: string,
	attempt: (deadline: number) => Promise<T | undefined>,
	target?: string,
): Promise<T> {
	const deadline = performance.now() + CLAIM_WAIT_MS;
	let delay = 10;
	for (;;) {
		const acquired = await attempt(deadline);
		if (acquired !== undefined) {
			return acquired;
		}
		if (performance.now() >= deadline) {
			const where = target === undefined ? "" : ` for ${target}`;
			const message = (await isUnmarkedClaim(claim))
				? `Publication claim ${claim}${where} has no owner metadata and cannot be verified stale. Confirm no other Pi process is using it, then remove that directory and retry.`
				: `Timed out waiting for publication claim ${claim}${where}. Wait for the other Pi process to finish and retry.`;
			throw Object.assign(new Error(message), { code: "EBUSY" });
		}
		await setTimeout(Math.min(delay, remainingMs(deadline)));
		delay *= 2;
	}
}

async function releaseMutationClaim(claim: string, marker: string): Promise<void> {
	const released = publicationTemporaryPath(claim);
	for (let attempt = 0; ; attempt++) {
		try {
			await rename(claim, released);
			break;
		} catch (error) {
			const code = errorCode(error);
			if (attempt >= 4 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
				// Leave the marker on disk for other processes. This process can
				// take over this exact token now that its publisher has finished.
				if (code !== "ENOENT" && code !== "ENOTDIR") {
					abandonedOwnerTokens.add(basename(marker));
				}
				return;
			}
			await setTimeout(10 * (attempt + 1));
		}
	}
	await rm(released, { recursive: true, force: true }).catch(() => {
		/* The live claim was already released. */
	});
}

export async function withMutationClaim<T>(
	claim: string,
	publish: () => Promise<T>,
	target?: string,
): Promise<T> {
	const marker = await waitForClaim(claim, (deadline) => tryClaim(claim, deadline), target);
	try {
		return await publish();
	} finally {
		await releaseMutationClaim(claim, marker);
	}
}

/** An optional create-only target lets waiting publishers accept an earlier winner. */
export async function withPublicationClaim(
	claim: string,
	publish: () => Promise<void>,
	createOnly?: string,
): Promise<boolean> {
	if (createOnly === undefined) {
		await withMutationClaim(claim, publish);
		return true;
	}
	const exists = () => lstat(createOnly).catch(ignoreMissingPath);
	const marker = await waitForClaim(
		claim,
		async (deadline) => {
			if (await exists()) {
				return false;
			}
			const acquired = await tryClaim(claim, deadline);
			return acquired ?? ((await exists()) ? false : undefined);
		},
		createOnly,
	);
	if (marker === false) {
		return false;
	}
	try {
		if (await exists()) {
			return false;
		}
		await publish();
		return true;
	} finally {
		await releaseMutationClaim(claim, marker);
	}
}

export async function withNoteMutationClaim<T>(
	scope: NoteScope,
	targetHash: string,
	target: string,
	publish: () => Promise<T>,
): Promise<T> {
	// A retargeted scope must not redirect cleanup to a successor's claim.
	const directory = canonicalPath(scopeDirectory(scope));
	await ensureNoteDirectory(directory);
	const claim = join(directory, APPEND_METADATA_PREFIX + "claim-" + targetHash);
	return withMutationClaim(claim, publish, target);
}

/** A link publishes complete bytes without replacing a competing writer's manifest. */
async function publishManifest(temporary: string, path: string): Promise<boolean> {
	try {
		await link(temporary, path);
		return true;
	} catch (error) {
		const code = errorCode(error);
		if (code === "EEXIST") {
			return false;
		}
		if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") {
			throw error;
		}
	}
	// Queue local creators on the fork directory (saveAdoption holds the manifest queue).
	return withFileMutationQueue(dirname(path), () =>
		withPublicationClaim(`${path}.claim`, () => rename(temporary, path), path),
	);
}
/** Empty initialized scopes publish their manifest when the first note is created. */
export async function ensureManifest(
	binding: NoteBinding,
	cache?: StatCache<ForkBinding>,
): Promise<void> {
	if (binding.kind !== "fork") {
		return;
	}
	const directory = scopeDirectory(binding);
	const path = join(dirname(directory), "manifest.json");
	const current = await readManifest(directory, cache);
	if (current !== undefined && sameOwner(current.owner, binding.owner)) {
		return;
	}
	await ensureNoteDirectory(dirname(path));
	const published = await withSyncedTemporary(
		path,
		0o666,
		(file) => file.writeFile(JSON.stringify(binding)),
		(temporary) => publishManifest(temporary, path),
	);
	if (published) {
		await syncDirectory(dirname(path));
		return;
	}
	const existing = await readManifest(directory, cache);
	if (existing === undefined || !sameOwner(existing.owner, binding.owner)) {
		throw new Error(`Preserving unexpected notes manifest at ${path}.`);
	}
}

export async function saveAdoption(binding: NoteBinding, seed: NoteSeed): Promise<void> {
	if (binding.kind !== "fork") {
		return;
	}
	await ensureManifest(binding);
	const directory = scopeDirectory(binding);
	const path = join(dirname(directory), "manifest.json");
	const caseInsensitive = isCaseInsensitiveNotesRoot(binding.root);
	const keyOf = (item: NoteSeed) => noteOwnershipKey(item.path, caseInsensitive);
	await withFileMutationQueue(path, () =>
		withMutationClaim(`${path}.update-claim`, async () => {
			const previous = await readManifest(directory);
			if (previous === undefined || !sameOwner(previous.owner, binding.owner)) {
				throw new Error(`Preserving unexpected notes manifest at ${path}.`);
			}
			const seeds = new Map(previous.seeds.map((item) => [keyOf(item), item]));
			seeds.set(keyOf(seed), seed);
			await withSyncedTemporary(
				path,
				0o666,
				(file) =>
					file.writeFile(JSON.stringify({ ...previous, seeds: [...seeds.values()] })),
				(temporary) => rename(temporary, path),
			);
			await syncDirectory(dirname(path));
		}),
	);
}
