import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import {
	MAX_NOTE_BYTES,
	MAX_PAGE_CHARS,
	NOTE_LIST_DEFAULT_LIMIT,
	NOTE_RECEIPT,
	DEFAULT_SEARCH_LIMIT as NOTE_SEARCH_DEFAULT_LIMIT,
	MAX_SEARCH_LIMIT as NOTE_SEARCH_MAX_LIMIT,
	formatCount,
	isRecord,
	noteDeleteReceipt,
	optionalString,
	presentText,
	validateRelativeNotePath,
} from "../core-contracts.ts";
import {
	ARCHIVE_READ_ONLY,
	NOTES_ARCHIVE_DESCRIPTION,
	archiveHandlesScope,
	archiveListText,
	archiveReadTarget,
	archiveReadText,
	archiveSearchNotice,
	archiveSearchRows,
	listNotesArchive,
	readNotesArchive,
	searchLocalWithArchive,
	searchNotesArchive,
} from "../note-archive-access.ts";
import type { NotesArchiveProvider } from "../note-archive.ts";
import { codePointBoundary, lowerCaseIndexOf, pageEnd } from "../text-boundaries.ts";
import {
	type ReadPageDetails,
	ToolValidationError,
	buildSnippet,
	compareNoteIndexEntries,
	formatBytes,
	parseNonNegativeInt,
	parsePositiveInt,
	readPageResult,
	textResult,
} from "./tool-support.ts";
import type {
	NoteBodyState,
	NoteIndexEntry,
	NoteReceiptState,
	NotesIndexState,
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseToolRegistration,
} from "./types.ts";

const DEFAULT_MAX_NOTE_BYTES = MAX_NOTE_BYTES;
const encoder = new TextEncoder();

type NotesOp = "list" | "read" | "search" | "write" | "append";
type NotesDetails = { readonly conversation: string } & Partial<ReadPageDetails>;

type ParsedNotesArgs = {
	readonly op: NotesOp;
	readonly path?: string;
	readonly scope?: string;
	readonly content?: string;
	readonly query?: string;
	readonly offset: number;
	readonly limit: number;
	readonly idempotencyKey?: string;
};

function sortedIndexedNotes(
	index: Readonly<NotesIndexState> | undefined,
): readonly NoteIndexEntry[] {
	if (index === undefined) {
		return [];
	}
	return index.entries.toSorted(compareNoteIndexEntries);
}

function utf8ByteLength(text: string): number {
	return encoder.encode(text).byteLength;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

function isNotesOp(value: unknown): value is NotesOp {
	return (
		value === "list" ||
		value === "read" ||
		value === "search" ||
		value === "write" ||
		value === "append"
	);
}

function notesPageLimit(op: NotesOp): { readonly defaultLimit: number; readonly maxLimit: number } {
	if (op === "read") {
		return { defaultLimit: MAX_PAGE_CHARS, maxLimit: MAX_PAGE_CHARS };
	}
	if (op === "list") {
		return { defaultLimit: NOTE_LIST_DEFAULT_LIMIT, maxLimit: NOTE_LIST_DEFAULT_LIMIT };
	}
	return { defaultLimit: NOTE_SEARCH_DEFAULT_LIMIT, maxLimit: NOTE_SEARCH_MAX_LIMIT };
}

function parseNotesArgs(raw: unknown): ParsedNotesArgs {
	if (!isRecord(raw)) {
		throw new ToolValidationError("Arguments must be an object.");
	}
	if (!isNotesOp(raw["op"])) {
		throw new ToolValidationError('"op" must be one of list, read, search, write, or append.');
	}
	const op = raw["op"];
	const { defaultLimit, maxLimit } = notesPageLimit(op);
	const path = optionalString(raw["path"]);
	const scope = presentText(raw["scope"]);
	const content = optionalString(raw["content"]);
	const query = optionalString(raw["query"]);
	const idempotencyKey = presentText(raw["idempotencyKey"]);
	if (idempotencyKey !== undefined) {
		if (idempotencyKey.includes("\0")) {
			throw new ToolValidationError('"idempotencyKey" cannot contain NUL characters.');
		}
		if (!idempotencyKey.isWellFormed()) {
			throw new ToolValidationError(
				'"idempotencyKey" cannot contain lone UTF-16 surrogates.',
			);
		}
	}
	return {
		op,
		offset: parseNonNegativeInt(raw["offset"], "offset", 0),
		limit: parsePositiveInt(raw["limit"], "limit", defaultLimit, maxLimit),
		...(path === undefined ? {} : { path }),
		...(scope === undefined ? {} : { scope }),
		...(content === undefined ? {} : { content }),
		...(query === undefined ? {} : { query }),
		...(idempotencyKey === undefined ? {} : { idempotencyKey }),
	};
}

function requireValidPath(rawPath: string | undefined, op: NotesOp): string {
	if (rawPath === undefined) {
		throw new ToolValidationError(
			`"${op}" requires a relative "path" (for example: "task.md").`,
		);
	}
	const checked = validateRelativeNotePath(rawPath);
	if (!checked.ok) {
		throw new ToolValidationError(checked.error);
	}
	return checked.path;
}

function parseListPrefix(rawPath: string | undefined): string | undefined {
	if (rawPath === undefined || rawPath === "") {
		return undefined;
	}
	if (rawPath.startsWith("/")) {
		return requireValidPath(rawPath, "list");
	}
	const trimmed = rawPath.replace(/\/+$/u, "");
	if (trimmed === "" || trimmed === ".") {
		return undefined;
	}
	return requireValidPath(trimmed, "list");
}

function upsertNoteEntry(index: NotesIndexState, next: NoteIndexEntry): void {
	const existingIndex = index.entries.findIndex((entry) => entry.path === next.path);
	if (existingIndex >= 0) {
		index.entries[existingIndex] = next;
	} else {
		index.entries.push(next);
	}
}

function removeNoteEntry(index: NotesIndexState, path: string): boolean {
	const existingIndex = index.entries.findIndex((entry) => entry.path === path);
	if (existingIndex < 0) {
		return false;
	}
	index.entries.splice(existingIndex, 1);
	return true;
}

type ReceiptFields = {
	readonly op: "none" | "write" | "append";
	readonly path: string;
	readonly contentDigest?: string | undefined;
	readonly content?: string | undefined;
	readonly receiptText: string;
};

function replayReceiptResult(
	prior: ReceiptFields,
	op: "write" | "append",
	path: string,
	content: string,
	contentDigest: string,
): ToolExecutionResult<never> {
	const sameContent =
		prior.contentDigest !== undefined
			? prior.contentDigest === contentDigest
			: prior.content === content;
	if (prior.op === op && prior.path === path && sameContent) {
		return textResult(prior.receiptText);
	}
	return textResult(
		`Idempotency key was already used for ${prior.op} on ${prior.path}; use a new idempotencyKey for ${op} on ${path}.`,
		true,
	);
}

function makeReceiptKey(args: ParsedNotesArgs, api: ToolExecutionApi): string {
	return args.idempotencyKey !== undefined
		? `key:${args.idempotencyKey}`
		: `task:${String(api.taskId)}`;
}

function appendContent(existing: string, added: string): string {
	const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
	return `${existing}${separator}${added.replace(/\n?$/u, "\n")}`;
}

/** Create conversation-scoped, rewindable, `asOf`-forkable Durable note docs. */
export function createDurableNoteDocs(
	primitives: PosthorseDurablePrimitives,
): PosthorseDurableNoteDocs {
	const index = primitives.defineDoc<NotesIndexState>({
		kind: "posthorse.notes.index",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		initial: () => ({ entries: [] }),
		checkpointWhen: (_value, ops) => ops.length >= 16,
	});
	const body = primitives.defineDocFamily<NoteBodyState, string>({
		kind: "posthorse.notes.body",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		family: true,
		initial: () => ({ exists: false, content: "", bytes: 0, updatedAt: 0, version: 0 }),
		checkpointWhen: (_value, ops) => ops.length >= 16,
	});
	const receipt = primitives.defineDocFamily<NoteReceiptState, string>({
		kind: "posthorse.notes.receipt",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		family: true,
		initial: () => ({
			applied: false,
			op: "none",
			path: "",
			contentDigest: "",
			version: 0,
			receiptText: "",
		}),
		checkpointWhen: (_value, ops) => ops.length >= 1,
	});
	return { index, body, receipt };
}

async function handleList(
	docs: PosthorseDurableNoteDocs,
	args: ParsedNotesArgs,
	api: ToolExecutionApi,
	context: PosthorseContext,
): Promise<ToolExecutionResult<never>> {
	const prefix = parseListPrefix(args.path);
	const index = await api.snapshot(docs.index, api.conversationId, context);
	const matching = sortedIndexedNotes(index).filter(
		(entry) =>
			prefix === undefined || entry.path === prefix || entry.path.startsWith(`${prefix}/`),
	);
	if (matching.length === 0) {
		return textResult(prefix === undefined ? "No notes." : `No notes under ${prefix}.`);
	}
	const page = matching.slice(args.offset, args.offset + args.limit);
	if (page.length === 0) {
		return textResult(
			`No notes at offset ${formatCount(args.offset)} (${formatCount(matching.length)} total).`,
		);
	}
	const lines = page.map(
		(entry) => `- ${entry.path} (v${entry.version}, ${formatBytes(entry.bytes)})`,
	);
	const nextOffset = args.offset + page.length;
	if (nextOffset < matching.length) {
		lines.push(
			`[Showing ${formatCount(args.offset + 1)}-${formatCount(nextOffset)} of ${formatCount(matching.length)}. Pass offset=${nextOffset} to continue.]`,
		);
	}
	return textResult(lines.join("\n"));
}

async function handleRead(
	docs: PosthorseDurableNoteDocs,
	args: ParsedNotesArgs,
	api: ToolExecutionApi,
	context: PosthorseContext,
): Promise<ToolExecutionResult<ReadPageDetails>> {
	const path = requireValidPath(args.path, "read");
	const body = await api.snapshot(docs.body, api.conversationId, path, context);
	if (body === undefined || !body.exists) {
		return textResult(`Note not found: ${path}`, true);
	}
	const content = body.content;
	const offset = codePointBoundary(content, args.offset);
	if (offset > 0 && offset >= content.length) {
		return textResult(
			`Offset ${formatCount(args.offset)} is past the end of ${path} (${formatCount(content.length)} chars). Restart with offset 0.`,
		);
	}
	const end = pageEnd(content, offset, offset + args.limit);
	const header = `${NOTE_RECEIPT.file}${path} (v${body.version}, ${formatBytes(body.bytes)})\n`;
	return readPageResult(header, content, offset, end);
}

async function localSearch(
	docs: PosthorseDurableNoteDocs,
	args: { readonly offset: number; readonly limit: number },
	query: string,
	api: ToolExecutionApi,
	context: PosthorseContext,
) {
	const needle = query.toLowerCase();
	const existingIndex = await api.snapshot(docs.index, api.conversationId, context);
	if (existingIndex === undefined) {
		return { hits: [], skipped: 0, hasMore: false };
	}
	return api.commit(async (tx) => {
		const index = await tx.doc(docs.index, api.conversationId);
		const hits: string[] = [];
		let skipped = 0;
		for (const entry of sortedIndexedNotes(index)) {
			const body = await tx.doc(docs.body, api.conversationId, entry.path, entry.path);
			if (!body.exists) {
				continue;
			}
			const matchIndex = lowerCaseIndexOf(body.content, needle);
			if (matchIndex < 0) {
				continue;
			}
			if (skipped < args.offset) {
				skipped++;
				continue;
			}
			if (hits.length === args.limit) {
				return { hits, skipped, hasMore: true };
			}
			hits.push(
				`- ${entry.path} (v${body.version}): ${buildSnippet(body.content, matchIndex, query.length)}`,
			);
		}
		return { hits, skipped, hasMore: false };
	}, context);
}

function searchText(
	{ hits, skipped, hasMore }: Awaited<ReturnType<typeof localSearch>>,
	offset: number,
	query: string,
	notice = "",
): string {
	const suffix = notice === "" ? "" : `\n${notice}`;
	if (hits.length === 0) {
		const empty =
			skipped === 0
				? `No notes match "${query}".`
				: `No matches at offset ${formatCount(offset)} (${formatCount(skipped)} total).`;
		return empty + suffix;
	}
	const next = hasMore
		? `\n[More matches available. Pass offset=${offset + hits.length} to continue.]`
		: "";
	return hits.join("\n") + suffix + next;
}

async function handleSearch(
	docs: PosthorseDurableNoteDocs,
	args: ParsedNotesArgs,
	api: ToolExecutionApi,
	context: PosthorseContext,
	provider: NotesArchiveProvider | undefined,
	scope: string | undefined,
): Promise<ToolExecutionResult<never>> {
	const query = presentText(args.query);
	if (query === undefined) {
		throw new ToolValidationError('"search" requires a non-empty "query".');
	}
	if (provider === undefined) {
		return textResult(
			searchText(await localSearch(docs, args, query, api, context), args.offset, query),
		);
	}
	// Durable offsets count the combined local and remote rows. Request the archive prefix
	// through this page plus one lookahead, capped even when the local count isn't known yet.
	const limit = Math.min(NOTE_SEARCH_MAX_LIMIT, args.offset + args.limit + 1);
	const { page: local, archive } =
		scope === undefined
			? await searchLocalWithArchive(
					provider,
					{ query, limit },
					{
						search: () => localSearch(docs, args, query, api, context),
						hasMore: (page) => page.hasMore,
					},
					context.abortSignal,
				)
			: {
					page: { hits: [], skipped: 0, hasMore: false },
					archive: await searchNotesArchive(
						provider,
						{ query, limit, scope },
						context.abortSignal,
					),
				};
	if (archive === undefined) {
		return textResult(searchText(local, args.offset, query));
	}
	if (scope !== undefined && archive.error !== undefined) {
		return textResult(archive.error, true);
	}
	return archiveSearchPage(local, archive, {
		offset: args.offset,
		limit: args.limit,
		query,
		archiveLimit: limit,
	});
}

function archiveSearchPage(
	local: Awaited<ReturnType<typeof localSearch>>,
	archive: Awaited<ReturnType<typeof searchNotesArchive>>,
	{
		offset,
		limit,
		query,
		archiveLimit,
	}: { offset: number; limit: number; query: string; archiveLimit: number },
): ToolExecutionResult<never> {
	const remote = archiveSearchRows(archive, archiveLimit);
	const archiveOffset = offset - local.skipped;
	const total = archive.value?.total;
	if (
		local.hits.length === 0 &&
		archiveOffset >= remote.rows.length &&
		(total === undefined ? remote.incomplete : archiveOffset < total)
	) {
		return textResult(
			`No more matches in the archive search window.\n${archiveSearchNotice(remote)}`.trimEnd(),
		);
	}
	const available = remote.rows.slice(archiveOffset);
	const hits = [...local.hits, ...available.slice(0, limit - local.hits.length)];
	const skipped = local.skipped + Math.min(archiveOffset, total ?? remote.rows.length);
	let chars = archiveSearchNotice(remote).length + 1;
	let count = 0;
	for (const row of hits) {
		chars += row.length + 1;
		if (count > 0 && chars > MAX_PAGE_CHARS - 100) {
			break;
		}
		count++;
	}
	const hasMore = available.length + local.hits.length > count;
	const text = searchText(
		{ hits: hits.slice(0, count), skipped, hasMore },
		offset,
		query,
		archiveSearchNotice(remote, hasMore),
	);
	return textResult(archiveListText(text, MAX_PAGE_CHARS));
}

async function handleScopedArchive(
	provider: NotesArchiveProvider,
	scope: string,
	args: ParsedNotesArgs,
	signal: AbortSignal | undefined,
): Promise<ToolExecutionResult<never> | undefined> {
	const { limit, offset, path } = args;
	switch (args.op) {
		case "write":
		case "append":
			return textResult(ARCHIVE_READ_ONLY, true);
		case "read": {
			if (path === undefined || presentText(path) === undefined) {
				throw new ToolValidationError('"read" requires a non-empty "path".');
			}
			const result = await readNotesArchive(provider, { scope, path, limit, offset }, signal);
			return result.value === undefined || result.value === null
				? textResult(
						result.error ?? `No remote note at ${archiveReadTarget(scope, path)}.`,
						true,
					)
				: textResult(archiveReadText(result.value, offset, limit, MAX_PAGE_CHARS));
		}
		case "list": {
			const result = await listNotesArchive(
				provider,
				{
					scope,
					limit,
					offset,
					...(path === undefined ? {} : { path }),
				},
				signal,
			);
			return result.value === undefined || result.value === null
				? textResult(
						result.error ??
							`No remote notes at ${archiveReadTarget(scope, path ?? ".")}.`,
						true,
					)
				: textResult(archiveListText(result.value.text, MAX_PAGE_CHARS));
		}
		case "search":
			return undefined;
	}
}

async function handleWrite(
	docs: PosthorseDurableNoteDocs,
	args: ParsedNotesArgs,
	api: ToolExecutionApi,
	context: PosthorseContext,
	maxNoteBytes: number,
): Promise<ToolExecutionResult<never>> {
	const path = requireValidPath(args.path, "write");
	if (args.content === undefined) {
		throw new ToolValidationError(
			'"write" requires "content" (an empty string deletes the note).',
		);
	}
	const content = args.content;
	const encoded = encoder.encode(content);
	const receiptKey = makeReceiptKey(args, api);
	const prior = await api.snapshot(docs.receipt, api.conversationId, receiptKey, context);
	if (prior?.applied === true) {
		return replayReceiptResult(prior, "write", path, content, await sha256Hex(encoded));
	}
	const bytes = encoded.byteLength;
	if (bytes > maxNoteBytes) {
		return textResult(
			`Note ${path} exceeds ${formatCount(maxNoteBytes)} UTF-8 bytes (${formatCount(bytes)} bytes).`,
			true,
		);
	}
	const contentDigest = await sha256Hex(encoded);
	const now = api.now();
	return api.commit(async (tx) => {
		const receipt = await tx.doc(docs.receipt, api.conversationId, receiptKey, receiptKey);
		if (receipt.applied) {
			return replayReceiptResult(receipt, "write", path, content, contentDigest);
		}
		const index = await tx.doc(docs.index, api.conversationId);
		let nextVersion = 0;
		let text: string;
		if (content.length === 0) {
			const existed = removeNoteEntry(index, path);
			if (existed) {
				const body = await tx.doc(docs.body, api.conversationId, path, path);
				nextVersion = body.version + 1;
				body.exists = false;
				body.content = "";
				body.bytes = 0;
				body.updatedAt = now;
				body.version = nextVersion;
			}
			text = noteDeleteReceipt(path, existed);
		} else {
			const body = await tx.doc(docs.body, api.conversationId, path, path);
			nextVersion = body.version + 1;
			body.exists = true;
			body.content = content;
			body.bytes = bytes;
			body.updatedAt = now;
			body.version = nextVersion;
			upsertNoteEntry(index, { path, updatedAt: now, bytes, version: nextVersion });
			text = `Wrote ${path} (v${nextVersion}, ${formatBytes(bytes)})`;
		}
		receipt.applied = true;
		receipt.op = "write";
		receipt.path = path;
		receipt.contentDigest = contentDigest;
		receipt.version = nextVersion;
		receipt.receiptText = text;
		return textResult(text);
	}, context);
}

async function handleAppend(
	docs: PosthorseDurableNoteDocs,
	args: ParsedNotesArgs,
	api: ToolExecutionApi,
	context: PosthorseContext,
	maxNoteBytes: number,
): Promise<ToolExecutionResult<never>> {
	const path = requireValidPath(args.path, "append");
	if (args.content === undefined || args.content.length === 0) {
		throw new ToolValidationError('"append" requires non-empty "content".');
	}
	const added = args.content;
	const encoded = encoder.encode(added);
	const receiptKey = makeReceiptKey(args, api);
	const prior = await api.snapshot(docs.receipt, api.conversationId, receiptKey, context);
	if (prior?.applied === true) {
		return replayReceiptResult(prior, "append", path, added, await sha256Hex(encoded));
	}
	const addedBytes = encoded.byteLength;
	if (addedBytes > maxNoteBytes) {
		return textResult(
			`Append to ${path} exceeds ${formatCount(maxNoteBytes)} UTF-8 bytes (${formatCount(addedBytes)} bytes).`,
			true,
		);
	}
	const contentDigest = await sha256Hex(encoded);
	const now = api.now();
	return api.commit(async (tx) => {
		const receipt = await tx.doc(docs.receipt, api.conversationId, receiptKey, receiptKey);
		if (receipt.applied) {
			return replayReceiptResult(receipt, "append", path, added, contentDigest);
		}
		const index = await tx.doc(docs.index, api.conversationId);
		const body = await tx.doc(docs.body, api.conversationId, path, path);
		const existing = body.exists ? body.content : "";
		const nextContent = appendContent(existing, added);
		const bytes = utf8ByteLength(nextContent);
		if (bytes > maxNoteBytes) {
			throw new ToolValidationError(
				`Note ${path} would exceed ${formatCount(maxNoteBytes)} UTF-8 bytes (${formatCount(bytes)} bytes).`,
			);
		}
		const nextVersion = body.version + 1;
		body.exists = true;
		body.content = nextContent;
		body.bytes = bytes;
		body.updatedAt = now;
		body.version = nextVersion;
		upsertNoteEntry(index, { path, updatedAt: now, bytes, version: nextVersion });
		const text = `Appended to ${path} (v${nextVersion}, ${formatBytes(bytes)})`;
		receipt.applied = true;
		receipt.op = "append";
		receipt.path = path;
		receipt.contentDigest = contentDigest;
		receipt.version = nextVersion;
		receipt.receiptText = text;
		return textResult(text);
	}, context);
}

const NOTES_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["op"],
	properties: {
		op: {
			type: "string",
			enum: ["list", "read", "search", "write", "append"],
			description: "Operation to perform.",
		},
		path: {
			type: "string",
			description:
				"Relative note path (e.g. task.md) for read, write, and append; optional folder prefix for list.",
		},
		scope: {
			type: "string",
			description:
				'Archive selector from search, or "local" for local list, read, or search.',
		},
		content: {
			type: "string",
			description:
				"Full note content for write (an empty string deletes the note), or text to add for append.",
		},
		query: {
			type: "string",
			description: "Case-insensitive substring to search for.",
		},
		offset: {
			type: "integer",
			minimum: 0,
			description:
				"Entry offset for list/search (default 0) or UTF-16 character offset for read (default 0).",
		},
		limit: {
			type: "integer",
			minimum: 1,
			description: `Maximum entries for list (default ${NOTE_LIST_DEFAULT_LIMIT}, max ${NOTE_LIST_DEFAULT_LIMIT}) or search (default ${NOTE_SEARCH_DEFAULT_LIMIT}, max ${NOTE_SEARCH_MAX_LIMIT}), or maximum UTF-16 characters for read (default ${formatCount(MAX_PAGE_CHARS)}, max ${formatCount(MAX_PAGE_CHARS)}). Larger values are clamped.`,
		},
		idempotencyKey: {
			type: "string",
			description:
				"Optional stable key for exact-once write/append deduplication across retries.",
		},
	},
} as const;

function notesArchiveProvider(
	{ scope, op }: ParsedNotesArgs,
	configured: PosthorseDurableOptions["archiveProvider"],
): NotesArchiveProvider | undefined {
	if (scope === "local" || (scope === undefined && op !== "search")) {
		return undefined;
	}
	return typeof configured === "function" ? configured() : configured;
}

function validateLocalScope({ scope, op }: ParsedNotesArgs, scoped: boolean): void {
	if (scope !== undefined && !scoped && scope !== "local") {
		throw new ToolValidationError(
			"No notes archive handles that scope. Use a returned archive scope or omit it.",
		);
	}
	if (scope !== undefined && (op === "write" || op === "append")) {
		throw new ToolValidationError("Omit scope to write to this conversation's notes.");
	}
}

/** Build the Durable-native `notes` tool with exact-once per-key ACID receipts. */
export function createDurableNotesTool(
	primitives: PosthorseDurablePrimitives,
	docs: PosthorseDurableNoteDocs,
	toolName: string,
	options: Pick<PosthorseDurableOptions, "maxNoteBytes" | "archiveProvider"> & {
		readonly direct: boolean;
	},
): PosthorseToolRegistration {
	const maxNoteBytes = options.maxNoteBytes ?? DEFAULT_MAX_NOTE_BYTES;
	const base = primitives.defineTool<typeof NOTES_PARAMETERS, NotesDetails>({
		name: toolName,
		description:
			"Durable conversation-scoped task notes; forks inherit isolated as-of copies. " +
			"Ops: list (newest first), read, search (case-insensitive), write (replace; empty string deletes), " +
			"append (exact-once per explicit idempotencyKey or execution task identity)." +
			NOTES_ARCHIVE_DESCRIPTION,
		parameters: NOTES_PARAMETERS,
		replay: "safe",
		subject(
			{ op, path, query, scope }: Pick<ParsedNotesArgs, "op" | "path" | "query" | "scope">,
			outcome,
		) {
			const conversation = outcome?.details?.conversation;
			const target = { op, ...(conversation === undefined ? {} : { conversation }) };
			const subject = {
				...target,
				...(path === undefined ? {} : { path }),
				...(query === undefined ? {} : { query }),
				...(scope === undefined ? {} : { scope }),
			};
			// Durable drops the whole subject above 1,024 JSON characters. Never link a partial path.
			return JSON.stringify(subject).length <= 1_024 ? subject : target;
		},
		async execute(rawArgs, api, context) {
			let result: ToolExecutionResult<ReadPageDetails>;
			try {
				const args = parseNotesArgs(rawArgs);
				const { scope, op } = args;
				const provider = notesArchiveProvider(args, options.archiveProvider);
				const scoped =
					scope !== undefined &&
					provider !== undefined &&
					archiveHandlesScope(provider, scope);
				const remote = scoped
					? await handleScopedArchive(provider, scope, args, context.abortSignal)
					: undefined;
				if (remote !== undefined) {
					return remote;
				}
				validateLocalScope(args, scoped);
				switch (op) {
					case "list":
						result = await handleList(docs, args, api, context);
						break;
					case "read":
						result = await handleRead(docs, args, api, context);
						break;
					case "search":
						result = await handleSearch(
							docs,
							args,
							api,
							context,
							provider,
							scoped ? scope : undefined,
						);
						break;
					case "write":
						result = await handleWrite(docs, args, api, context, maxNoteBytes);
						break;
					case "append":
						result = await handleAppend(docs, args, api, context, maxNoteBytes);
						break;
				}
			} catch (error) {
				if (!(error instanceof ToolValidationError)) {
					throw error;
				}
				result = textResult(error.message, true);
			}
			return {
				...result,
				details: { ...result.details, conversation: String(api.conversationId) },
			};
		},
	});
	return options.direct ? { ...base, direct: true } : base;
}
