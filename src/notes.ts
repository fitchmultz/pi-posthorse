import { createHash, hash } from "node:crypto";
import { constants, lstatSync, readlinkSync, statSync } from "node:fs";
import { access as fileAccess, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative as pathRelative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	formatSize,
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { toolCards } from "./ui/cards.ts";
import {
	DEFAULT_SEARCH_LIMIT,
	MAX_PAGE_CHARS,
	MAX_SEARCH_LIMIT,
	NOTE_LIST_DEFAULT_LIMIT,
	errorCode,
	noteAppendReceipt,
	noteReadHeader,
	noteWriteReceipt,
	notesDirectoryHeader,
	presentText,
	requireValue,
	type Immutable,
	type PolicyContext,
} from "./contracts.ts";
import { textResult, type TextResult } from "./ui/display.ts";
import {
	APPEND_METADATA_PREFIX,
	ignoreMissingPath,
	isAppendMetadataName,
	publishFile,
	readNoteWindow,
} from "./files.ts";
import {
	canonicalPath,
	isCaseInsensitiveNotesRoot,
	noteMutationTarget,
	noteRelative,
	scopeDirectory,
} from "./note-scopes.ts";
import {
	appendNote,
	ensureNoteDirectory,
	needsNewlineSeparator,
	publishAppendMetadata,
	readAppendMetadata,
	readMutationBytes,
	syncDirectory,
	withMutationClaim,
	withNoteMutationClaim,
	withSyncedTemporary,
} from "./note-snapshots.ts";
import { matchesStat } from "./bounded-cache.ts";
import { samePath } from "./paths.ts";
import type { NoteCall, NotesStore, SessionNotes } from "./note-store.ts";
import {
	NoteDiscovery,
	noteLabel,
	noteLabelLength,
	noteReadTarget,
	SEARCH_OFFSET_LIMIT,
	searchNoteInventory,
	type DiscoveredNote,
} from "./note-discovery.ts";
import { excerpt, pageEnd } from "./message-text.ts";
import type { PageAccess } from "./paging.ts";

/** Paged operations take a fresh policy snapshot after their filesystem awaits. */
type NotesAccess = {
	readonly host: () => PolicyContext;
	readonly pages: PageAccess;
	readonly signal: AbortSignal | undefined;
	readonly call: NoteCall;
	readonly discovery: NoteDiscovery;
};
/** Formatting all 212,751 rows of one listing at once stalled Pi for 156-163 ms. */
const FORMAT_BATCH = 10_000;
type Listing = {
	readonly files: readonly DiscoveredNote[];
	readonly session: SessionNotes;
	readonly labeled: boolean;
};
// Discovery shares the result array only for an unchanged inventory and the same session.
const listingEnds = new WeakMap<readonly DiscoveredNote[], readonly number[]>();
const rowLengths = new WeakMap<
	DiscoveredNote,
	{ readonly labeled: boolean; readonly length: number }
>();
function rowLength(file: DiscoveredNote, session: SessionNotes, labeled: boolean): number {
	const cached = rowLengths.get(file);
	if (cached?.labeled === labeled) {
		return cached.length;
	}
	const length =
		noteLabelLength(file, session, labeled) +
		formatSize(file.size).length +
		"    YYYY-MM-DDTHH:mmZ".length;
	rowLengths.set(file, { labeled, length });
	return length;
}
async function rowEnds({ files, session, labeled }: Listing, signal: AbortSignal | undefined) {
	const cached = listingEnds.get(files);
	if (cached !== undefined) {
		return cached;
	}
	const ends: number[] = [];
	let total = -1;
	for (const file of files) {
		if (ends.length % FORMAT_BATCH === 0) {
			await setImmediate();
			signal?.throwIfAborted();
		}
		total += 1 + rowLength(file, session, labeled);
		ends.push(total);
	}
	listingEnds.set(files, ends);
	return ends;
}

function listingWindow(
	listing: Listing,
	ends: readonly number[],
	page: { offset: number; maxRows: number },
	chars: number,
) {
	const total = ends.at(-1) ?? 0;
	const rows: string[] = [];
	const first = ends.findIndex((end) => end >= page.offset);
	if (first < 0) {
		return { rows, start: 0, total };
	}
	// A page ending at a row boundary leaves the newline for the following page.
	const separator = ends[first] === page.offset;
	let start = (ends[first - 1] ?? -1) + 1;
	if (separator) {
		start = page.offset;
		rows.push("");
	}
	const from = first + Number(separator);
	for (let index = from; index < from + page.maxRows; index++) {
		const file = listing.files[index];
		if (file === undefined || (ends[index - 1] ?? -1) + 1 >= page.offset + chars) {
			break;
		}
		rows.push(
			`${noteLabel(file, listing.session, listing.labeled)}  ${formatSize(file.size)}  ${new Date(file.mtimeMs).toISOString().slice(0, 16)}Z`,
		);
	}
	return { rows, start, total };
}

async function listNotes(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const { host, pages, signal } = access;
	const folder = presentText(params.path);
	const inventory = await access.discovery.list(session, {
		path: folder,
		scope: params.scope,
		signal,
	});
	const { files, directory } = inventory;
	const listing = { files, session, labeled: inventory.labeled };
	const ends = await rowEnds(listing, signal);
	const page = {
		offset: params.offset ?? 0,
		maxRows: Math.min(params.limit ?? NOTE_LIST_DEFAULT_LIMIT, NOTE_LIST_DEFAULT_LIMIT),
	};
	return pages.notes(host(), {
		...page,
		window: (chars) => listingWindow(listing, ends, page, chars),
		notices: inventory.notices,
		kind: "notes-list",
		empty: folder === undefined ? "(no notes yet)" : `(no notes in ${folder})`,
		header: notesDirectoryHeader(directory),
	});
}
function checkUserNote(
	directory: string,
	path: string,
	canonicalTarget = canonicalPath(path),
): void {
	const logical = pathRelative(directory, path);
	const resolved = pathRelative(canonicalPath(directory), canonicalTarget);
	if ([logical, resolved].some((name) => name.split(sep).some(isAppendMetadataName))) {
		throw new Error(
			"This path is reserved for Posthorse append metadata. Use a different note path.",
		);
	}
}
async function readNote(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const { pages } = access;
	const requested = requireNotePath(params);
	const target = await session.access(requested, {
		scope: params.scope,
		includeDirectories: true,
		signal: access.signal,
	});
	const relative = target.address.path;
	const path = target.path;
	checkUserNote(scopeDirectory(target.address), path);
	const info = statSync(path, { throwIfNoEntry: false });
	if (info === undefined) {
		throw new Error(`No note at ${relative}. Use op "list" to see available notes.`);
	}
	if (info.isDirectory()) {
		const inheritedScope =
			params.scope === undefined &&
			target.kind === "inherited" &&
			!samePath(target.address.root, session.binding.root)
				? { scope: scopeDirectory(target.address) }
				: {};
		return listNotes(session, { ...params, ...inheritedScope, path: relative }, access);
	}
	if (!info.isFile()) {
		throw new Error(`${relative} is not a regular file. Use op "list" to see available notes.`);
	}
	const limit = Math.min(params.limit ?? MAX_PAGE_CHARS, MAX_PAGE_CHARS);
	const page = await readNoteWindow(path, params.offset ?? 0, limit, access.signal);
	if (page === undefined) {
		throw new Error(
			`${relative} is a binary file (${formatSize(info.size)}); notes read returns text only.`,
		);
	}
	const { window, offset, total } = page;
	if (offset > 0 && offset >= total) {
		return pages.deliver(access.host(), {}, () =>
			textResult(
				`Offset ${offset} is past the end of ${relative} (${total} chars). Restart with offset 0.`,
			),
		);
	}
	const header =
		target.kind === "own"
			? noteReadHeader(path)
			: `Read-only live reference: notes read ${noteReadTarget(target.address)}\n`;
	return pages.deliver(access.host(), { headerChars: header.length }, (chars) => {
		const end = offset + pageEnd(window, 0, Math.min(chars, limit));
		const more =
			end < total
				? `\n[chars ${offset}-${end} of ${total}; continue with offset ${end}]`
				: "";
		session.record([{ ...target.address, kind: "read" }], access.call);
		return textResult(`${header}${window.slice(0, end - offset)}${more}`, [], {
			kind: "note-read",
			...(target.kind === "own" ? {} : { readOnly: true }),
			headerLength: header.length,
			offset,
			end,
			total,
		});
	});
}
type MutationIdentity = {
	readonly op: "write" | "append";
	readonly relativePath: string;
	readonly contentHash: string;
};
type KeyedMutation = {
	readonly idempotencyKey: string;
	readonly identity: MutationIdentity;
	readonly files: ReturnType<typeof mutationFiles>;
};
type NoteMutation = {
	readonly session: SessionNotes;
	readonly access: NotesAccess;
	readonly relative: string;
	readonly op: "write" | "append";
	readonly content: string;
	readonly idempotencyKey: string | undefined;
};
type ResolvedMutation = NoteMutation &
	ReturnType<typeof noteMutationTarget> & {
		readonly directory: string;
		readonly keyed: KeyedMutation | undefined;
	};

function intentPrefix(targetHash: string): string {
	return APPEND_METADATA_PREFIX + "intent-" + targetHash + "-";
}
function mutationFiles(directory: string, targetHash: string, idempotencyKey: string) {
	const key = hash("sha256", idempotencyKey);
	return {
		claim: join(directory, APPEND_METADATA_PREFIX + "key-" + key),
		intent: join(directory, intentPrefix(targetHash) + key + ".json"),
		receipt: join(directory, APPEND_METADATA_PREFIX + "receipt-" + key + ".json"),
		suffix: key + ".json",
	};
}
class IdempotencyConflict extends Error {
	constructor() {
		super(
			"Idempotency key conflict: use the original path, operation, and content, or choose a new key.",
		);
	}
}
function readIdentity(value: Readonly<Record<string, unknown>>): MutationIdentity {
	const { op, relativePath, contentHash } = value;
	if (
		(op !== "append" && op !== "write") ||
		typeof relativePath !== "string" ||
		typeof contentHash !== "string" ||
		!/^[\da-f]{64}$/u.test(contentHash)
	) {
		throw new Error("Invalid Posthorse mutation identity.");
	}
	return { op, relativePath, contentHash };
}
function checkIdentity(left: MutationIdentity, right: MutationIdentity) {
	if (
		left.op !== right.op ||
		left.relativePath !== right.relativePath ||
		left.contentHash !== right.contentHash
	) {
		throw new IdempotencyConflict();
	}
}
type MutationReceipt = MutationIdentity &
	(
		| {
				readonly status: "committed";
				readonly appliedAt: number;
				readonly noop?: boolean;
		  }
		| { readonly status: "conflict"; readonly message: string }
	);
async function readReceipt(
	path: string,
	expected: MutationIdentity,
): Promise<MutationReceipt | undefined> {
	const receipt = await readAppendMetadata(path);
	if (receipt === undefined) {
		return;
	}
	const identity = readIdentity(receipt);
	checkIdentity(identity, expected);
	const { status, appliedAt, message } = receipt;
	if (status === "committed" && typeof appliedAt === "number") {
		return {
			...identity,
			status,
			appliedAt,
			...(receipt.noop === true ? { noop: true } : {}),
		};
	}
	if (status === "conflict" && typeof message === "string") {
		return { ...identity, status, message };
	}
	throw new Error("Invalid Posthorse mutation receipt at " + path);
}
async function settleMutation(files: ReturnType<typeof mutationFiles>, receipt: MutationReceipt) {
	// Finish the receipt even when cancellation arrives after the mutation.
	await publishAppendMetadata(files.receipt, JSON.stringify(receipt));
	await unlink(files.intent).catch(ignoreMissingPath);
}
function commitMutation({ files, identity }: KeyedMutation) {
	return settleMutation(files, {
		...identity,
		status: "committed",
		appliedAt: Date.now(),
	});
}

function sameMutationTarget(recorded: string, current: string): boolean {
	if (recorded === current) {
		return true;
	}
	const options = { bigint: true, throwIfNoEntry: false } as const;
	const left = statSync(recorded, options);
	const right = statSync(current, options);
	return (
		left !== undefined &&
		right !== undefined &&
		left.dev === right.dev &&
		left.ino === right.ino
	);
}

function intentTarget(intent: Readonly<Record<string, unknown>>, path: string) {
	if (typeof intent.idempotencyKey !== "string" || typeof intent.canonicalTarget !== "string") {
		throw new Error("Invalid Posthorse mutation intent at " + path);
	}
	return {
		intent,
		idempotencyKey: intent.idempotencyKey,
		canonicalTarget: intent.canonicalTarget,
	};
}
function intentDigestOutcome(
	digest: string | null,
	intent: Readonly<Record<string, unknown>>,
): "committed" | "pending" | "conflict" {
	if (digest !== null && digest === intent.postDigest) {
		return "committed";
	}
	return digest === intent.preDigest ? "pending" : "conflict";
}
/** Settle an interrupted mutation before another one can make its bytes ambiguous. */
async function recoverMutation(request: ResolvedMutation, path: string) {
	const rawIntent = await readAppendMetadata(path);
	if (rawIntent === undefined) {
		return;
	}
	const { intent, idempotencyKey, canonicalTarget } = intentTarget(rawIntent, path);
	// Case-folded claim names can also collide on a case-sensitive macOS volume.
	if (!sameMutationTarget(canonicalTarget, request.canonicalTarget)) {
		if (request.keyed?.files.intent === path) {
			throw new IdempotencyConflict();
		}
		return;
	}
	const identity = readIdentity(intent);
	const relative = identity.relativePath;
	// The original spelling may be a removed or retargeted alias. Inspect the locked target.
	const files = mutationFiles(request.directory, request.targetHash, idempotencyKey);
	if (files.intent !== path) {
		throw new Error("Mismatched Posthorse mutation intent at " + path);
	}
	if (await readReceipt(files.receipt, identity)) {
		await syncDirectory(request.directory);
		await unlink(path).catch(ignoreMissingPath);
		return;
	}
	const current = await readMutationBytes(request.canonicalTarget, request.access.signal);
	const outcome = intentDigestOutcome(current?.digest.digest("hex") ?? null, intent);
	if (outcome === "committed") {
		await syncDirectory(dirname(request.canonicalTarget));
		await commitMutation({ files, identity, idempotencyKey });
		return;
	}
	if (outcome === "pending") {
		if (request.keyed?.files.intent === path) {
			checkIdentity(identity, request.keyed.identity);
		}
		await unlink(path).catch(ignoreMissingPath);
		return;
	}
	await settleMutation(files, {
		...identity,
		status: "conflict",
		message: `Mutation conflict: ${relative} changed during an interrupted ${identity.op}. Read the note and use a new key only if the change is missing.`,
	});
}
async function recoverMutations(request: ResolvedMutation) {
	const { directory, targetHash, keyed } = request;
	const prefix = intentPrefix(targetHash);
	for (const name of await readdir(directory)) {
		if (name.startsWith(prefix) && name.endsWith(".json")) {
			await recoverMutation(request, join(directory, name));
		} else if (
			keyed !== undefined &&
			name.startsWith(APPEND_METADATA_PREFIX + "intent-") &&
			name.endsWith(keyed.files.suffix)
		) {
			throw new IdempotencyConflict();
		}
	}
}
async function stageMutation(request: ResolvedMutation, file: FileHandle) {
	const {
		canonicalTarget,
		access: { signal },
		op,
		content,
	} = request;
	const current = await readMutationBytes(
		canonicalTarget,
		signal,
		op === "append" ? file : undefined,
	);
	const separator =
		op === "append" &&
		current !== undefined &&
		needsNewlineSeparator(current.info.size, current.lastByte)
			? "\n"
			: "";
	const chunk = separator + content;
	const post =
		op === "append" && current !== undefined ? current.digest.copy() : createHash("sha256");
	await file.writeFile(chunk, { signal });
	if (current !== undefined) {
		const { info } = current;
		const staged = await file.stat();
		if (staged.uid !== info.uid || staged.gid !== info.gid) {
			await file.chown(info.uid, info.gid);
		}
		await file.chmod(info.mode & 0o777);
	}
	return {
		preDigest: current?.digest.digest("hex") ?? null,
		postDigest: post.update(chunk).digest("hex"),
		before: current?.info,
	};
}
async function publishKeyedMutation(
	request: ResolvedMutation,
	keyed: KeyedMutation,
): Promise<boolean> {
	const { canonicalTarget, access } = request;
	if (validateMutationTarget(request) !== undefined) {
		await fileAccess(canonicalTarget, constants.W_OK);
	}
	const applied = await withSyncedTemporary(
		canonicalTarget,
		lstatSync(canonicalTarget, { throwIfNoEntry: false }) === undefined ? 0o666 : 0o600,
		(file) => stageMutation(request, file),
		async (temporary, { before, preDigest, postDigest }) => {
			access.signal?.throwIfAborted();
			const { files, identity, idempotencyKey } = keyed;
			await publishAppendMetadata(
				files.intent,
				JSON.stringify({
					...identity,
					idempotencyKey,
					canonicalTarget,
					preDigest,
					postDigest,
				}),
			);
			try {
				access.signal?.throwIfAborted();
				if (!targetUnchanged(request)) {
					await unlink(files.intent).catch(ignoreMissingPath);
					return false;
				}
				const current = validateMutationTarget(request);
				if (
					before === undefined
						? current !== undefined
						: current === undefined || !matchesStat(before, current)
				) {
					throw new Error(
						`Note ${request.relative} changed during staging. Retry the note mutation.`,
					);
				}
				await rename(temporary, canonicalTarget);
				return true;
			} catch (error) {
				// The only note write is atomic rename. Nothing before a successful rename
				// mutates the note, and a failed rename leaves the original target intact.
				await unlink(files.intent).catch(ignoreMissingPath);
				throw error;
			}
		},
	);
	if (applied) {
		await syncDirectory(dirname(canonicalTarget));
		await commitMutation(keyed);
	}
	return applied;
}
type MutationOutcome = "applied" | "replay" | "noop";
async function keyedReplay(
	keyed: KeyedMutation | undefined,
): Promise<"replay" | "noop" | undefined> {
	if (keyed === undefined) {
		return;
	}
	const receipt = await readReceipt(keyed.files.receipt, keyed.identity);
	if (receipt === undefined) {
		return;
	}
	if (lstatSync(keyed.files.intent, { throwIfNoEntry: false }) !== undefined) {
		// A receipt rename may be visible even if its directory barrier failed.
		await syncDirectory(dirname(keyed.files.receipt));
	}
	if (receipt.status === "conflict") {
		throw new Error(receipt.message);
	}
	return receipt.noop === true ? "noop" : "replay";
}
function isProjectClear(session: SessionNotes, op: "write" | "append", content: string): boolean {
	return op === "write" && content === "" && session.binding.kind === "project";
}
async function settleNoOpClear(keyed: KeyedMutation | undefined): Promise<"noop"> {
	if (keyed !== undefined) {
		await settleMutation(keyed.files, {
			...keyed.identity,
			status: "committed",
			appliedAt: Date.now(),
			noop: true,
		});
	}
	return "noop";
}
async function publishMutation(request: ResolvedMutation): Promise<MutationOutcome | undefined> {
	const { session, canonicalTarget, relative, access, keyed, op, content } = request;
	if (!targetUnchanged(request)) {
		return;
	}
	await recoverMutations(request);
	access.signal?.throwIfAborted();
	const replay = await keyedReplay(keyed);
	if (replay !== undefined) {
		return replay;
	}
	if (isProjectClear(session, op, content) && validateMutationTarget(request) === undefined) {
		return settleNoOpClear(keyed);
	}
	if (op === "append") {
		await session.adopt(relative, access.call, access.signal);
		access.signal?.throwIfAborted();
	}
	await ensureNoteDirectory(dirname(canonicalTarget));
	if (!targetUnchanged(request)) {
		return;
	}
	checkMutationSpelling(request.path);
	if (keyed !== undefined) {
		if (!(await publishKeyedMutation(request, keyed))) {
			return;
		}
	} else if (op === "append") {
		// A racing unterminated external write can introduce an extra blank separator.
		appendNote(canonicalTarget, content);
	} else {
		await publishFile(canonicalTarget, content, access.signal);
	}
	const { root, scope } = session.binding;
	session.record(
		[{ root, scope, path: relative, kind: content === "" ? "clear" : "write" }],
		access.call,
		new Map([[request.path, canonicalTarget]]),
	);
	return "applied";
}
function targetUnchanged(request: ResolvedMutation): boolean {
	const current = noteMutationTarget(request.session.binding, request.relative);
	return (
		samePath(canonicalPath(request.session.directory), request.directory) &&
		samePath(current.canonicalTarget, request.canonicalTarget) &&
		current.targetHash === request.targetHash
	);
}
async function mutateLocked(request: ResolvedMutation): Promise<MutationOutcome | undefined> {
	const { session, path, targetHash, access, keyed, op, content } = request;
	access.signal?.throwIfAborted();
	if (!targetUnchanged(request)) {
		return;
	}
	checkUserNote(session.directory, path, request.canonicalTarget);
	const replay = await keyedReplay(keyed);
	if (replay !== undefined) {
		return replay;
	}
	const existing = validateMutationTarget(request);
	if (existing === undefined && keyed === undefined && isProjectClear(session, op, content)) {
		return "noop";
	}
	// Publish the fork manifest before creating directories or claims.
	await session.prepareWrite();
	access.signal?.throwIfAborted();
	// Always acquire the path first, then the key. Recovery never takes a second path.
	return withNoteMutationClaim(session.binding, targetHash, path, () =>
		keyed === undefined
			? publishMutation(request)
			: withMutationClaim(keyed.files.claim, () => publishMutation(request), path),
	);
}
async function mutateNote(request: NoteMutation): Promise<MutationOutcome> {
	const { session, relative, op, content, idempotencyKey, access } = request;
	for (;;) {
		access.signal?.throwIfAborted();
		const directory = canonicalPath(session.directory);
		const target = noteMutationTarget(session.binding, relative);
		const keyed = keyedMutationFor(
			directory,
			relative,
			target.targetHash,
			op,
			content,
			idempotencyKey,
		);
		const outcome = await withFileMutationQueue(target.canonicalTarget, () =>
			mutateLocked({
				...request,
				...target,
				directory,
				content: op === "append" ? content.replace(/\n?$/, "\n") : content,
				keyed,
			}),
		);
		if (outcome !== undefined) {
			return outcome;
		}
	}
}
function describeNoteMutationError(
	error: unknown,
	op: "append" | "write",
	relative: string,
	path: string,
): Error {
	const code = errorCode(error);
	if (code === "ENOTDIR") {
		return new Error(
			`Cannot ${op} note ${JSON.stringify(relative)}: a parent path segment of ${path} is not a directory. Choose another note path or replace the conflicting file.`,
			{ cause: error },
		);
	}
	if (code === "EISDIR") {
		return new Error(
			`Cannot ${op} note ${JSON.stringify(relative)}: ${path} is a directory or other non-regular file. Choose a different note path.`,
			{ cause: error },
		);
	}
	if (
		error instanceof Error &&
		error.message.startsWith("Cannot publish to a non-regular file:")
	) {
		return new Error(
			`Cannot ${op} note ${JSON.stringify(relative)}: ${path} is a non-regular file. Choose a different note path.`,
			{ cause: error },
		);
	}
	return error instanceof Error ? error : new Error(String(error));
}
/** Check the unnormalized link payload; macOS realpath can accept traversal that lstat rejects. */
function checkMutationSpelling(path: string): void {
	const seen = new Set<string>();
	let raw = path;
	while (lstatSync(raw, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
		const link = readlinkSync(raw);
		raw = isAbsolute(link) ? link : `${dirname(raw)}${sep}${link}`;
		if (raw.endsWith(sep) || raw.endsWith("/")) {
			throw Object.assign(new Error(`A note link cannot require a directory: ${path}`), {
				code: "EISDIR",
			});
		}
		const parts = process.platform === "win32" ? link.split(/[/\\]/u) : link.split("/");
		if (parts.includes("..")) {
			statSync(dirname(raw));
		}
		if (seen.has(raw)) {
			throw Object.assign(new Error(`Symlink cycle: ${path}`), { code: "ELOOP" });
		}
		seen.add(raw);
	}
}
function validateMutationTarget({ canonicalTarget, relative, op, path }: ResolvedMutation) {
	checkMutationSpelling(path);
	const existing = lstatSync(canonicalTarget, { throwIfNoEntry: false });
	if (existing !== undefined && !existing.isFile()) {
		throw Object.assign(
			new Error(
				`Cannot ${op} note ${JSON.stringify(relative)}: ${path} is a directory or other non-regular file. Choose a different note path.`,
			),
			{ code: existing.isDirectory() ? "EISDIR" : "EINVAL" },
		);
	}
	return existing;
}
function keyedMutationFor(
	directory: string,
	relative: string,
	targetHash: string,
	op: "write" | "append",
	content: string,
	idempotencyKey: string | undefined,
): KeyedMutation | undefined {
	if (idempotencyKey === undefined) {
		return;
	}
	return {
		idempotencyKey,
		files: mutationFiles(directory, targetHash, idempotencyKey),
		identity: {
			op,
			relativePath: relative,
			contentHash: hash("sha256", JSON.stringify([op, content])),
		},
	};
}
async function changeNote(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
	op: "append" | "write",
	content: string,
	rawPath: string,
): Promise<TextResult & { isError?: boolean }> {
	const relative = noteRelative(
		rawPath,
		process.platform,
		isCaseInsensitiveNotesRoot(session.binding.root),
	);
	const path = join(session.directory, relative);
	try {
		const outcome = await mutateNote({
			session,
			access,
			relative,
			op,
			content,
			idempotencyKey: params.idempotencyKey,
		});
		if (outcome === "noop") {
			return textResult(`No note at ${relative}; nothing to clear.`);
		}
		return textResult(op === "append" ? noteAppendReceipt(path) : noteWriteReceipt(path), [], {
			kind: op === "append" ? "note-append" : "note-write",
			...(outcome === "replay" ? { replayed: true } : {}),
		});
	} catch (error) {
		if (error instanceof IdempotencyConflict) {
			return { ...textResult(error.message), isError: true };
		}
		throw describeNoteMutationError(error, op, relative, path);
	}
}
async function searchNotes(
	session: SessionNotes,
	params: NotesParams,
	access: NotesAccess,
): Promise<TextResult> {
	const { host, pages, discovery, signal } = access;
	const query = requireValue(params.query, "query", params.op);
	const offset = params.offset ?? 0;
	if (offset >= SEARCH_OFFSET_LIMIT) {
		pages.error(
			host(),
			`Notes search pages end before offset ${SEARCH_OFFSET_LIMIT}; search for something more specific.`,
		);
	}
	const maxRows = Math.min(params.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
	const inventory = await discovery.list(session, { scope: params.scope, signal });
	const hits = await searchNoteInventory(session, inventory, query, { offset, maxRows }, signal);
	return pages.notes(host(), {
		...hits,
		maxRows,
		offset,
		kind: "notes-search",
		offsetLimit: SEARCH_OFFSET_LIMIT,
		empty: `No notes match "${excerpt(query, 200)}".`,
	});
}
function requireNotePath({ path, op }: NotesParams): string {
	const content = op === "write" || op === "append" ? ',"content":"..."' : "";
	return requireValue(
		path,
		"path",
		op,
		`notes ${op} requires "path" relative to the notes directory (for example: {"op":"${op}","path":"task.md"${content}})`,
	);
}
function withoutEmptyScope(params: NotesParams): NotesParams {
	const { scope, ...unscoped } = params;
	return presentText(scope) === undefined ? unscoped : params;
}
function mutationInput(params: NotesParams, op: "append" | "write") {
	if (params.scope !== undefined) {
		throw new Error(
			"scope is only valid for read/list/search; writes use this session’s notes scope.",
		);
	}
	const path = requireNotePath(params);
	if (isAbsolute(path)) {
		throw new Error(
			`notes ${op} cannot use absolute path ${JSON.stringify(path)}; use a relative path such as "task.md" (only read accepts absolute note paths).`,
		);
	}
	const content = op === "append" ? requireValue(params.content, "content", op) : params.content;
	if (content === undefined) {
		throw new Error('"content" is required for op "write" (use "" to clear a note).');
	}
	// These path errors do not depend on an initialized notes scope.
	noteRelative(path);
	return { path, content };
}
const notesParameters = Type.Object(
	{
		op: Type.Enum(["list", "read", "write", "append", "search"], {
			type: "string",
			description: "Operation to perform",
		}),
		path: Type.Optional(
			Type.String({
				description:
					"Write and append require a relative path (e.g. task.md). Read requires a path. With scope, use a relative path. Without scope, read also accepts an absolute path inside this session's notes directory. Optional folder for list; unused for search.",
			}),
		),
		scope: Type.Optional(
			Type.String({
				description:
					"Absolute scope selector from list/search; only for read/list/search. Omit for current notes and project-wide discovery.",
			}),
		),
		content: Type.Optional(
			Type.String({ description: "Full file content (write) or text to add (append)" }),
		),
		idempotencyKey: Type.Optional(
			Type.String({
				description:
					"Write or append: reuse a key only to retry the exact same path, operation, and content.",
				minLength: 1,
			}),
		),
		query: Type.Optional(Type.String({ description: "Substring to find in notes (search)" })),
		limit: Type.Optional(
			Type.Integer({
				description:
					"Maximum rows for list (default 100) or search (default 20), both capped at 100, or body characters for read. Context budget may return fewer.",
				minimum: 1,
			}),
		),
		offset: Type.Optional(
			Type.Integer({
				description: "Character offset for list/read/search (default 0)",
				minimum: 0,
			}),
		),
	},
	{ additionalProperties: false },
);
export type NotesParams = Immutable<Static<typeof notesParameters>>;
export function registerNotes(
	pi: ExtensionAPI,
	policy: (ctx: ExtensionContext) => PolicyContext,
	pages: PageAccess,
	store: NotesStore,
): void {
	const discovery = new NoteDiscovery();
	pi.registerTool({
		name: "notes",
		label: "Notes",
		...toolCards("notes"),
		description:
			"Durable task notes shared across Git worktrees and context resets; forks get private copies. Ops: list (newest first), read, search (case-insensitive), write (replace; empty clears), append (one record). list/search also cover other sessions' note scopes and show their selectors; pass scope to read, list, or search one of them. list/read/search are paged; continue with the returned offset. A read of a current note returns its file path.",
		promptSnippet: "save and recall durable state with private notes for forks",
		parameters: notesParameters,
		async execute(...[id, received, signal, , ctx]) {
			const params = withoutEmptyScope(received);
			const access: NotesAccess = {
				host: () => policy(ctx),
				pages,
				signal,
				call: store.call(id),
				discovery,
			};
			switch (params.op) {
				case "list":
					return listNotes(await store.get(ctx), params, access);
				case "read":
					requireNotePath(params);
					return params.path === "."
						? listNotes(await store.get(ctx), params, access)
						: readNote(await store.get(ctx), params, access);
				case "write":
				case "append": {
					const { content, path } = mutationInput(params, params.op);
					return changeNote(
						await store.get(ctx),
						params,
						access,
						params.op,
						content,
						path,
					);
				}
				case "search":
					requireValue(params.query, "query", params.op);
					return searchNotes(await store.get(ctx), params, access);
			}
		},
	});
}
