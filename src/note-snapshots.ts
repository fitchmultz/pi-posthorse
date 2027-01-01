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
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { matchesStat, type StatCache } from "./bounded-cache.ts";
import { errorCode, isRecord } from "./core-contracts.ts";
import {
	APPEND_METADATA_PREFIX,
	ignoreMissingPath,
	publicationTemporaryPath,
	unsupportedNoteLink,
	withAbortableFileMutationQueue,
} from "./files.ts";
import { hasProcStartTime, processStart, publisherStart } from "./note-publisher-identity.ts";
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
function isMissingManifestError(error: unknown): boolean {
	const code = errorCode(error);
	return (
		error instanceof SyntaxError ||
		code === "ENOENT" ||
		code === "ENOTDIR" ||
		code === "EISDIR" ||
		code === "ELOOP"
	);
}
export async function readManifest(
	directory: string,
	cache?: StatCache<ForkBinding>,
	options: { readonly cacheWrite?: boolean | undefined } = {},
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
		if (binding !== undefined && options.cacheWrite !== false) {
			cache?.set(directory, info, binding);
		}
		return binding;
	} catch (error) {
		if (isMissingManifestError(error)) {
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

// A suspended owner keeps its claim, but cannot hold our local mutation queue forever.
const CLAIM_WAIT_MS = 1_000;
type ClaimWait = {
	deadline: number;
	delay: number;
	ownerToken: string | undefined;
	verified: { readonly pid: number; readonly start: string } | undefined;
	readonly signal: AbortSignal | undefined;
};
function matchesPublisherStart(recorded: string, live: string, hashed: boolean): boolean {
	return recorded === (hashed ? hash("sha256", live) : live);
}
async function recycledPublisher(
	wait: ClaimWait,
	pid: number,
	recorded: string,
	hashed: boolean,
	lastBackoff: boolean,
): Promise<boolean> {
	const verified = wait.verified;
	if (
		!lastBackoff &&
		verified?.pid === pid &&
		matchesPublisherStart(recorded, verified.start, hashed)
	) {
		// A different marker from the same verified publisher is still a handoff.
		return false;
	}
	const live = await processStart(pid, wait.deadline, wait.signal);
	if (live === "") {
		return false;
	}
	if (!matchesPublisherStart(recorded, live, hashed)) {
		return true;
	}
	wait.verified = { pid, start: live };
	return false;
}
async function deadPublisher(
	path: string,
	pid: number,
	takeover: string | undefined,
	wait: ClaimWait,
	changedOwner: boolean,
): Promise<boolean> {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return errorCode(error) === "ESRCH";
	}
	const subprocess = pid !== process.pid && !hasProcStartTime();
	const remaining = wait.deadline - performance.now();
	const lastBackoff = wait.delay >= remaining;
	if (subprocess) {
		// Check each new owner for PID reuse, then recheck only in the last
		// backoff interval if that same owner hasn't released.
		if (remaining <= 0 || (!changedOwner && !lastBackoff)) {
			return false;
		}
	}
	// A takeover renames the previous marker, so its new owner's start is in the name.
	const recorded = takeover ?? (await readClaimIdentity(path, wait.signal));
	if (recorded === "" || takeover === "unknown") {
		return false;
	}
	wait.signal?.throwIfAborted();
	if (subprocess) {
		return recycledPublisher(wait, pid, recorded, takeover !== undefined, lastBackoff);
	}
	const live =
		pid === process.pid
			? await publisherStart(wait.deadline, wait.signal)
			: await processStart(pid, wait.deadline, wait.signal);
	return live !== "" && !matchesPublisherStart(recorded, live, takeover !== undefined);
}
async function readClaimIdentity(path: string, signal?: AbortSignal): Promise<string> {
	if (!(await lstat(path)).isFile()) {
		return "";
	}
	const { handle } = await openRegularNote(path, true);
	try {
		return await handle.readFile({ encoding: "utf8", signal });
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
function retryableClaimRace(error: unknown): boolean {
	return errorCode(error) === "ENOENT" || windowsClaimContention(error);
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

// An abandoned marker can still name this live process until recovery replaces it.
const abandonedOwnerTokens = new Set<string>();

async function recoverClaim(
	claim: string,
	owner: string,
	wait: ClaimWait,
): Promise<string | undefined> {
	const [marker, ...other] = await readdir(claim);
	if (marker === undefined || other.length !== 0) {
		return;
	}
	const match = /^([1-9]\d*)-[\da-f-]{36}(?:-([\da-f]{64}|unknown))?$/u.exec(marker);
	if (match === null) {
		return;
	}
	const changedOwner = marker !== wait.ownerToken;
	if (wait.ownerToken !== undefined && changedOwner) {
		// A handoff proves progress, including successive claims by the same process.
		wait.deadline = performance.now() + CLAIM_WAIT_MS;
		wait.delay = 10;
	}
	wait.ownerToken = marker;
	const previous = join(claim, marker);
	if (
		abandonedOwnerTokens.has(marker) ||
		(await deadPublisher(previous, Number(match[1]), match[2], wait, changedOwner))
	) {
		// Exchange the stale marker in place so a loser cannot remove the winner's claim.
		const start = await publisherStart(wait.deadline, wait.signal);
		const identity = start === "" ? "unknown" : hash("sha256", start);
		const successor = join(claim, `${owner}-${identity}`);
		wait.signal?.throwIfAborted();
		await rename(previous, successor);
		abandonedOwnerTokens.delete(marker);
		return successor;
	}
	return undefined;
}

async function installClaim(
	claim: string,
	owner: string,
	start: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	signal?.throwIfAborted();
	const staged = await mkdtemp(join(dirname(claim), APPEND_METADATA_PREFIX + "stage-"));
	try {
		await writeFile(join(staged, owner), start, { flag: "wx" });
		signal?.throwIfAborted();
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

async function tryClaim(claim: string, wait: ClaimWait): Promise<string | undefined> {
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
	try {
		if (info !== undefined) {
			return await recoverClaim(claim, owner, wait);
		}
		const start = await publisherStart(wait.deadline, wait.signal);
		return await installClaim(claim, owner, start, wait.signal);
	} catch (error) {
		if (!retryableClaimRace(error)) {
			throw error;
		}
		return undefined;
	}
}

async function waitForClaim<T extends string | false>(
	claim: string,
	attempt: (wait: ClaimWait) => Promise<T | undefined>,
	target?: string,
	signal?: AbortSignal,
): Promise<T> {
	const wait: ClaimWait = {
		deadline: performance.now() + CLAIM_WAIT_MS,
		delay: 10,
		ownerToken: undefined,
		verified: undefined,
		signal,
	};
	let recheckedDeadline: number | undefined;
	for (;;) {
		signal?.throwIfAborted();
		const result = await attempt(wait);
		if (typeof result === "string" || result === false) {
			return result;
		}
		signal?.throwIfAborted();
		const remaining = wait.deadline - performance.now();
		if (remaining <= 0) {
			if (recheckedDeadline !== wait.deadline) {
				// A vanished marker or a lost installation may hide a handoff.
				recheckedDeadline = wait.deadline;
				continue;
			}
			const where = target === undefined ? "" : ` for ${target}`;
			const message = (await isUnmarkedClaim(claim))
				? `Publication claim ${claim}${where} has no owner metadata and cannot be verified stale. Confirm no other Pi process is using it, then remove that directory and retry.`
				: `Timed out waiting for publication claim ${claim}${where}. Wait for the other Pi process to finish and retry.`;
			signal?.throwIfAborted();
			throw Object.assign(new Error(message), { code: "EBUSY" });
		}
		await setTimeout(Math.min(wait.delay, Math.ceil(remaining)), undefined, { signal });
		wait.delay *= 2;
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
	signal?: AbortSignal,
): Promise<T> {
	const marker = await waitForClaim(claim, (wait) => tryClaim(claim, wait), target, signal);
	try {
		signal?.throwIfAborted();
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
	signal?: AbortSignal,
): Promise<boolean> {
	if (createOnly === undefined) {
		await withMutationClaim(claim, publish, undefined, signal);
		return true;
	}
	const exists = () => {
		signal?.throwIfAborted();
		return lstat(createOnly).catch(ignoreMissingPath);
	};
	const marker = await waitForClaim(
		claim,
		async (wait) => {
			if (await exists()) {
				return false;
			}
			const result = await tryClaim(claim, wait);
			if (typeof result !== "string" && (await exists())) {
				return false;
			}
			return result;
		},
		createOnly,
		signal,
	);
	if (marker !== false) {
		try {
			if (!(await exists())) {
				signal?.throwIfAborted();
				await publish();
				return true;
			}
		} finally {
			await releaseMutationClaim(claim, marker);
		}
	}
	signal?.throwIfAborted();
	return false;
}

export async function withNoteMutationClaim<T>(
	scope: NoteScope,
	targetHash: string,
	target: string,
	publish: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	// A retargeted scope must not redirect cleanup to a successor's claim.
	const directory = canonicalPath(scopeDirectory(scope));
	await ensureNoteDirectory(directory);
	const claim = join(directory, APPEND_METADATA_PREFIX + "claim-" + targetHash);
	return withMutationClaim(claim, publish, target, signal);
}

/** A link publishes complete bytes without replacing a competing writer's manifest. */
async function publishManifest(
	temporary: string,
	path: string,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	signal?.throwIfAborted();
	try {
		await link(temporary, path);
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") {
			return false;
		}
		if (!unsupportedNoteLink(error)) {
			throw error;
		}
	}
	// Queue local creators on the fork directory (saveAdoption holds the manifest queue).
	return withAbortableFileMutationQueue(dirname(path), signal, () =>
		withPublicationClaim(`${path}.claim`, () => rename(temporary, path), path, signal),
	);
}
/** Empty initialized scopes publish their manifest when the first note is created. */
export async function ensureManifest(
	binding: NoteBinding,
	cache?: StatCache<ForkBinding>,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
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
		(temporary) => publishManifest(temporary, path, signal),
	);
	if (published) {
		await syncDirectory(dirname(path));
		return;
	}
	signal?.throwIfAborted();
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
