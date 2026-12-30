import { execFile } from "node:child_process";
import { createHash, hash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	copyFile,
	link,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { BoundedCache, matchesStat, type StatCache } from "./bounded-cache.ts";
import { errorCode } from "./contracts.ts";
import {
	APPEND_METADATA_PREFIX,
	ignoreMissingPath,
	publicationTemporaryPath,
	publishFile,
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
async function parseManifest(directory: string, path: string): Promise<ForkBinding | undefined> {
	const raw: unknown = JSON.parse(await readFile(path, "utf8"));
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
		if (cache === undefined) {
			return await parseManifest(directory, path);
		}
		const info = await stat(path);
		const cached = cache.get(directory, info);
		if (cached !== undefined) {
			return cached.value;
		}
		const binding = await parseManifest(directory, path);
		if (binding !== undefined) {
			cache.set(directory, info, binding);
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
	| { readonly kind: "unverified"; readonly error: Error };
async function writeNewNote(source: string, destination: string, mode: number): Promise<void> {
	const output = await open(destination, "wx", mode);
	try {
		await output.writeFile(createReadStream(source));
		await output.chmod(mode);
	} catch (error) {
		try {
			const owned = await output.stat({ bigint: true });
			const current = await lstat(destination, { bigint: true }).catch(ignoreMissingPath);
			if (current?.dev === owned.dev && current.ino === owned.ino) {
				await unlink(destination);
			}
		} catch {
			/* Preserve the copy error if cleanup also fails. */
		}
		throw error;
	} finally {
		await output.close();
	}
}
async function copyNewNote(source: string, destination: string, mode: number): Promise<void> {
	const temporary = publicationTemporaryPath(destination);
	const staging = await open(temporary, "wx");
	try {
		await staging.close();
		await copyFile(source, temporary);
		try {
			await link(temporary, destination);
		} catch (error) {
			if (!unsupportedNoteLink(error)) {
				throw error;
			}
			await writeNewNote(temporary, destination, mode);
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => {
			/* A staging cleanup failure must not replace the copy outcome. */
		});
	}
}
async function copyNote(note: SnapshotNote, destination: string): Promise<CopyResult> {
	const source = notePath(note.source, note.source.path);
	const [before] = await Promise.all([
		stat(source),
		mkdir(dirname(destination), { recursive: true }),
	]);
	await copyNewNote(source, destination, before.mode & 0o777);
	try {
		const after = await stat(source);
		if (!matchesStat(before, after)) {
			throw new Error(
				`Source note changed during snapshot: ${source}. Retry initialization.`,
			);
		}
		await utimes(destination, before.atimeMs / 1000, before.mtimeMs / 1000);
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
			kind: "unverified",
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
	await mkdir(dirname(container), { recursive: true });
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
			if (result.kind === "unverified") {
				throw result.error;
			}
			return result.seed;
		});
		const complete: ForkBinding = { ...binding, seeds };
		await writeFile(join(stage, "manifest.json"), JSON.stringify(complete), { flag: "wx" });
		try {
			await rename(stage, container);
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
		await rm(stage, { recursive: true, force: true });
	}
}
/** Called inside the destination's native mutation queue, never queues that path recursively. */
export async function adoptNote(binding: NoteBinding, note: SnapshotNote): Promise<CopyResult> {
	return copyNote(note, notePath(binding, note.path));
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
	const recorded = takeover ?? (await readFile(join(claim, marker), "utf8"));
	if (recorded === "" || takeover === "unknown") {
		return false;
	}
	const live = pid === process.pid ? attempt.start : await processStart(pid, attempt.deadline);
	return live !== "" && recorded !== (takeover === undefined ? live : hash("sha256", live));
}
async function isUnmarkedClaim(claim: string): Promise<boolean> {
	const info = await lstat(claim).catch(ignoreMissingPath);
	if (info === undefined || !info.isDirectory()) {
		return false;
	}
	try {
		return (await readdir(claim)).length === 0;
	} catch (error) {
		ignoreMissingPath(error);
		return false;
	}
}
async function recoverClaim(claim: string, attempt: ClaimAttempt): Promise<void> {
	const info = await lstat(claim).catch(ignoreMissingPath);
	if (!info) {
		return;
	}
	if (info.isDirectory()) {
		const markers = await readdir(claim);
		const [marker] = markers;
		if (
			markers.length === 1 &&
			marker !== undefined &&
			(await deadPublisher(claim, marker, attempt))
		) {
			// A competing reaper cannot unlink a successor's unique marker.
			await unlink(join(claim, marker));
		} else {
			// An unmarked legacy claim cannot be distinguished from a paused older publisher.
			throw Object.assign(new Error(`Publication already claimed: ${claim}`), {
				code: "EEXIST",
			});
		}
		await rmdir(claim);
	}
}
async function tryClaim(claim: string, attempt: ClaimAttempt): Promise<string | undefined> {
	try {
		await recoverClaim(claim, attempt);
	} catch (error) {
		const code = errorCode(error);
		// Another publisher removed the old marker or installed a successor.
		if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") {
			return undefined;
		}
		throw error;
	}
	return installClaim(claim, attempt.start);
}

const abandonedOwnerTokens = new BoundedCache<string, true>({ maxEntries: 1024 });

async function canTakeOverMutationClaim(
	claim: string,
	marker: string,
	attempt: ClaimAttempt,
): Promise<boolean> {
	return abandonedOwnerTokens.get(marker) ?? (await deadPublisher(claim, marker, attempt));
}

async function tryMutationClaim(claim: string, attempt: ClaimAttempt): Promise<string | undefined> {
	const owner = `${process.pid}-${randomUUID()}`;
	const info = await lstat(claim).catch(ignoreMissingPath);
	if (info !== undefined) {
		// POSIX rename can replace an empty directory. Preserve legacy unmarked claims.
		if (!info.isDirectory()) {
			return undefined;
		}
		try {
			const markers = await readdir(claim);
			const [marker] = markers;
			if (
				markers.length !== 1 ||
				marker === undefined ||
				!(await canTakeOverMutationClaim(claim, marker, attempt))
			) {
				return undefined;
			}
			// Only one contender can rename this exact previous owner's marker. Renaming the
			// directory itself here could instead steal a live successor's claim.
			const start = attempt.start === "" ? "unknown" : hash("sha256", attempt.start);
			const successor = join(claim, `${owner}-${start}`);
			await rename(join(claim, marker), successor);
			abandonedOwnerTokens.delete(marker);
			return successor;
		} catch (error) {
			ignoreMissingPath(error);
			return undefined;
		}
	}
	const staged = publicationTemporaryPath(claim);
	await mkdir(staged);
	let marked = false;
	try {
		await writeFile(join(staged, owner), attempt.start, { flag: "wx" });
		marked = true;
		await rename(staged, claim);
		return join(claim, owner);
	} catch (error) {
		await rm(staged, { recursive: true, force: true });
		const code = errorCode(error);
		if (
			marked &&
			(code === "ENOTEMPTY" ||
				code === "EEXIST" ||
				(process.platform === "win32" && (code === "EPERM" || code === "EACCES")))
		) {
			return undefined;
		}
		throw error;
	}
}

// A suspended owner keeps its claim, but cannot hold our local mutation queue forever.
const CLAIM_WAIT_MS = 1_000;
async function claimPublication(
	claim: string,
	path?: string,
	target?: string,
): Promise<string | undefined> {
	const deadline = performance.now() + CLAIM_WAIT_MS;
	let delay = 10;
	for (;;) {
		if (path !== undefined && (await lstat(path).catch(ignoreMissingPath))) {
			return undefined;
		}
		const start = await publisherStart(deadline);
		// A slow identity lookup can exhaust the wait budget without any contention.
		const marker =
			path === undefined
				? await tryMutationClaim(claim, { start, deadline })
				: await tryClaim(claim, { start, deadline });
		if (marker !== undefined) {
			return marker;
		}
		if (performance.now() >= deadline) {
			if (path !== undefined && (await lstat(path).catch(ignoreMissingPath))) {
				return undefined;
			}
			if (await isUnmarkedClaim(claim)) {
				throw Object.assign(
					new Error(
						target === undefined
							? `Publication claim ${claim} has no owner metadata and cannot be verified stale. Confirm no other Pi process is using it, then remove that directory and retry.`
							: `Cannot continue updating note ${target}: publication claim ${claim} has no owner metadata and cannot be verified stale. Wait for any other Pi process updating this note to finish and retry; if none is running, remove that directory and retry.`,
					),
					{ code: "EBUSY" },
				);
			}
			throw Object.assign(
				new Error(
					target === undefined
						? `Timed out waiting for publication at ${path ?? claim}.`
						: `Timed out waiting for another Pi process updating note ${target}. Wait for it to finish and retry (publication claim ${claim}).`,
				),
				{
					code: "EBUSY",
				},
			);
		}
		await setTimeout(Math.min(delay, remainingMs(deadline)));
		delay *= 2;
	}
}
async function installClaim(claim: string, start: string): Promise<string | undefined> {
	// Stage the complete owner marker in one sibling file, then reserve the claim with an
	// atomic mkdir so no existing claim, including an unmarked legacy one, can be replaced.
	const marker = `${process.pid}-${randomUUID()}`;
	const staged = join(dirname(claim), `.staging-${marker}`);
	const discardStaged = () =>
		unlink(staged).catch(() => {
			/* Cleanup must not replace claim contention or failure. */
		});
	// Exclusive open establishes ownership before writing: a collision never unlinks another
	// publisher's marker, while a write or close failure still discards our own file.
	const handle = await open(staged, "wx");
	let closed = false;
	try {
		await handle.writeFile(start, "utf8");
		await handle.close();
		closed = true;
		try {
			await mkdir(claim);
		} catch (error) {
			const code = errorCode(error);
			if (
				code === "EEXIST" ||
				(process.platform === "win32" && (code === "EPERM" || code === "EACCES"))
			) {
				await discardStaged();
				return undefined;
			}
			throw error;
		}
		try {
			await rename(staged, join(claim, marker));
		} catch (error) {
			await rmdir(claim).catch(ignoreMissingPath);
			throw error;
		}
		return join(claim, marker);
	} catch (error) {
		if (!closed) {
			await handle.close().catch(() => {
				/* Preserve the staging failure if closing also fails. */
			});
		}
		await discardStaged();
		throw error;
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
					abandonedOwnerTokens.set(basename(marker), true);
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

/** An optional create-only target lets waiting manifest publishers accept an earlier winner. */
export async function withPublicationClaim(
	claim: string,
	publish: () => Promise<void>,
	createOnly?: string,
	target?: string,
): Promise<boolean> {
	const marker = await claimPublication(claim, createOnly, target);
	if (marker === undefined) {
		return false;
	}
	if (createOnly === undefined) {
		try {
			await publish();
			return true;
		} finally {
			await releaseMutationClaim(claim, marker);
		}
	}
	try {
		// A competing publisher may have finished just before we acquired the claim.
		if (await lstat(createOnly).catch(ignoreMissingPath)) {
			return false;
		}
		await publish();
		return true;
	} finally {
		await unlink(marker).catch(ignoreMissingPath);
		await rmdir(claim).catch((error: unknown) => {
			// Another publisher may already own the nonempty successor.
			const code = errorCode(error);
			if (code !== "ENOTEMPTY" && code !== "EEXIST") {
				ignoreMissingPath(error);
			}
		});
	}
}

export async function withNoteMutationClaim(
	scope: NoteScope,
	targetHash: string,
	target: string,
	publish: () => Promise<void>,
): Promise<void> {
	const directory = scopeDirectory(scope);
	await mkdir(directory, { recursive: true });
	const claim = join(directory, APPEND_METADATA_PREFIX + "claim-" + targetHash);
	const acquired = await withPublicationClaim(claim, publish, undefined, target);
	if (!acquired) {
		throw new Error(`Could not acquire note mutation claim for note ${target} (${claim}).`);
	}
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
	if (cache !== undefined) {
		const existing = await readManifest(directory, cache);
		if (existing !== undefined && sameOwner(existing.owner, binding.owner)) {
			return;
		}
	}
	await mkdir(dirname(path), { recursive: true });
	const temporary = publicationTemporaryPath(path);
	try {
		await writeFile(temporary, JSON.stringify(binding), { flag: "wx" });
		if (await publishManifest(temporary, path)) {
			return;
		}
		const existing = await readManifest(directory, cache);
		if (existing === undefined || !sameOwner(existing.owner, binding.owner)) {
			throw new Error(`Preserving unexpected notes manifest at ${path}.`);
		}
	} finally {
		await rm(temporary, { force: true });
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
		withPublicationClaim(`${path}.update-claim`, async () => {
			const previous = await readManifest(directory);
			if (previous === undefined || !sameOwner(previous.owner, binding.owner)) {
				throw new Error(`Preserving unexpected notes manifest at ${path}.`);
			}
			const seeds = new Map(previous.seeds.map((item) => [keyOf(item), item]));
			seeds.set(keyOf(seed), seed);
			await publishFile(path, JSON.stringify({ ...previous, seeds: [...seeds.values()] }));
		}),
	);
}
