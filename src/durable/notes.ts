import {
	DEFAULT_SEARCH_LIMIT,
	MAX_NOTE_BYTES,
	MAX_PAGE_CHARS,
	MAX_SEARCH_LIMIT,
	formatCount,
	isRecord,
	optionalString,
	presentText,
	validateRelativeNotePath,
} from "../core-contracts.ts";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import type {
	NoteBodyState,
	NoteIndexEntry,
	NoteReceiptState,
	NotesIndexState,
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurablePrimitives,
	PosthorseToolRegistration,
} from "./types.ts";

export const DEFAULT_MAX_NOTE_BYTES = MAX_NOTE_BYTES;
const SNIPPET_RADIUS_CHARS = 80;
const MAX_SNIPPET_CHARS = 240;
const encoder = new TextEncoder();

class NoteValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NoteValidationError";
	}
}

type NotesOp = "list" | "read" | "search" | "write" | "append";

type ParsedNotesArgs = {
	readonly op: NotesOp;
	readonly path?: string;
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
	return index.entries.toSorted((left, right) => {
		if (right.updatedAt !== left.updatedAt) {
			return right.updatedAt - left.updatedAt;
		}
		return left.path.localeCompare(right.path);
	});
}

function utf8ByteLength(text: string): number {
	return encoder.encode(text).byteLength;
}

function textResult(text: string, isError = false): ToolExecutionResult {
	return isError
		? { output: [{ type: "text", text }], isError: true }
		: { output: [{ type: "text", text }] };
}

function parseNonNegativeInt(value: unknown, name: string, fallback: number): number {
	if (value === undefined) {
		return fallback;
	}
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new NoteValidationError(`"${name}" must be a non-negative integer.`);
	}
	return value;
}

function parsePositiveInt(value: unknown, name: string, fallback: number, max: number): number {
	if (value === undefined) {
		return fallback;
	}
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		throw new NoteValidationError(`"${name}" must be a positive integer.`);
	}
	return Math.min(value, max);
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

function parseNotesArgs(raw: unknown): ParsedNotesArgs {
	if (!isRecord(raw)) {
		throw new NoteValidationError("Arguments must be an object.");
	}
	if (!isNotesOp(raw.op)) {
		throw new NoteValidationError('"op" must be one of list, read, search, write, or append.');
	}
	const op = raw.op;
	const defaultLimit = op === "read" ? MAX_PAGE_CHARS : DEFAULT_SEARCH_LIMIT;
	const maxLimit = op === "read" ? MAX_PAGE_CHARS : MAX_SEARCH_LIMIT;
	const path = optionalString(raw.path);
	const content = optionalString(raw.content);
	const query = optionalString(raw.query);
	const idempotencyKey = presentText(raw.idempotencyKey);
	if (idempotencyKey !== undefined && idempotencyKey.includes("\0")) {
		throw new NoteValidationError('"idempotencyKey" cannot contain NUL characters.');
	}
	return {
		op,
		offset: parseNonNegativeInt(raw.offset, "offset", 0),
		limit: parsePositiveInt(raw.limit, "limit", defaultLimit, maxLimit),
		...(path === undefined ? {} : { path }),
		...(content === undefined ? {} : { content }),
		...(query === undefined ? {} : { query }),
		...(idempotencyKey === undefined ? {} : { idempotencyKey }),
	};
}

function requireValidPath(rawPath: string | undefined, op: NotesOp): string {
	if (rawPath === undefined) {
		throw new NoteValidationError(
			`"${op}" requires a relative "path" (for example: "task.md").`,
		);
	}
	const checked = validateRelativeNotePath(rawPath);
	if (!checked.ok) {
		throw new NoteValidationError(checked.error);
	}
	return checked.path;
}

function parseListPrefix(rawPath: string | undefined): string | undefined {
	if (rawPath === undefined || rawPath === "" || rawPath === ".") {
		return undefined;
	}
	const trimmed = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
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

function makeReceiptKey(args: ParsedNotesArgs, api: ToolExecutionApi): string {
	return args.idempotencyKey !== undefined
		? `key:${args.idempotencyKey}`
		: `task:${String(api.taskId)}`;
}

function replayReceiptResult(
	prior: Readonly<NoteReceiptState>,
	op: "write" | "append",
	path: string,
	content: string,
): ToolExecutionResult {
	if (prior.op === op && prior.path === path && prior.content === content) {
		return textResult(prior.receiptText);
	}
	return textResult(
		`Idempotency key was already used for ${prior.op} on ${prior.path}; use a new idempotencyKey for ${op} on ${path}.`,
		true,
	);
}

function appendContent(existing: string, added: string): string {
	const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
	return `${existing}${separator}${added.replace(/\n?$/u, "\n")}`;
}

function buildSnippet(content: string, matchIndex: number, queryLength: number): string {
	const start = Math.max(0, matchIndex - SNIPPET_RADIUS_CHARS);
	const end = Math.min(
		content.length,
		matchIndex + queryLength + SNIPPET_RADIUS_CHARS,
		start + MAX_SNIPPET_CHARS,
	);
	const prefix = start > 0 ? "..." : "";
	const suffix = end < content.length ? "..." : "";
	return `${prefix}${content.slice(start, end).replaceAll("\n", " ")}${suffix}`;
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
			content: "",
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
): Promise<ToolExecutionResult> {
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
		(entry) => `- ${entry.path} (v${entry.version}, ${formatCount(entry.bytes)} bytes)`,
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
): Promise<ToolExecutionResult> {
	const path = requireValidPath(args.path, "read");
	const body = await api.snapshot(docs.body, api.conversationId, path, context);
	if (body === undefined || !body.exists) {
		return textResult(`Note not found: ${path}`, true);
	}
	const content = body.content;
	if (args.offset >= content.length && content.length > 0) {
		return textResult(
			`Offset ${formatCount(args.offset)} is past end of ${path} (${formatCount(content.length)} chars).`,
			true,
		);
	}
	const end = Math.min(content.length, args.offset + args.limit);
	const slice = content.slice(args.offset, end);
	const header = `File: ${path} (v${body.version}, ${formatCount(body.bytes)} bytes)\n`;
	const footer =
		end < content.length
			? `\n[Showing chars ${formatCount(args.offset)}-${formatCount(end)} of ${formatCount(content.length)}. Pass offset=${end} to continue.]`
			: "";
	return textResult(`${header}${slice}${footer}`);
}

async function handleSearch(
	docs: PosthorseDurableNoteDocs,
	args: ParsedNotesArgs,
	api: ToolExecutionApi,
	context: PosthorseContext,
): Promise<ToolExecutionResult> {
	const query = presentText(args.query);
	if (query === undefined) {
		throw new NoteValidationError('"search" requires a non-empty "query".');
	}
	const needle = query.toLowerCase();
	const existingIndex = await api.snapshot(docs.index, api.conversationId, context);
	if (existingIndex === undefined) {
		return textResult(`No notes match "${query}".`);
	}
	const page = await api.commit(async (tx) => {
		const index = await tx.doc(docs.index, api.conversationId);
		const hits: string[] = [];
		let skipped = 0;
		for (const entry of sortedIndexedNotes(index)) {
			const body = await tx.doc(docs.body, api.conversationId, entry.path, entry.path);
			if (!body.exists) {
				continue;
			}
			const matchIndex = body.content.toLowerCase().indexOf(needle);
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
	const { hits, skipped, hasMore } = page;
	if (hits.length === 0) {
		return textResult(
			skipped === 0
				? `No notes match "${query}".`
				: `No matches at offset ${formatCount(args.offset)} (${formatCount(skipped)} total).`,
		);
	}
	if (hasMore) {
		hits.push(
			`[More matches available. Pass offset=${args.offset + hits.length} to continue.]`,
		);
	}
	return textResult(hits.join("\n"));
}

async function handleWrite(
	docs: PosthorseDurableNoteDocs,
	args: ParsedNotesArgs,
	api: ToolExecutionApi,
	context: PosthorseContext,
	maxNoteBytes: number,
): Promise<ToolExecutionResult> {
	const path = requireValidPath(args.path, "write");
	if (args.content === undefined) {
		throw new NoteValidationError(
			'"write" requires "content" (empty string deletes the note).',
		);
	}
	const content = args.content;
	const receiptKey = makeReceiptKey(args, api);
	const prior = await api.snapshot(docs.receipt, api.conversationId, receiptKey, context);
	if (prior?.applied === true) {
		return replayReceiptResult(prior, "write", path, content);
	}
	const bytes = utf8ByteLength(content);
	if (bytes > maxNoteBytes) {
		return textResult(
			`Note ${path} exceeds ${formatCount(maxNoteBytes)} UTF-8 bytes (${formatCount(bytes)} bytes).`,
			true,
		);
	}
	const now = api.now();
	return api.commit(async (tx) => {
		const receipt = await tx.doc(docs.receipt, api.conversationId, receiptKey, receiptKey);
		if (receipt.applied) {
			return replayReceiptResult(receipt, "write", path, content);
		}
		const index = await tx.doc(docs.index, api.conversationId);
		let nextVersion = 0;
		let text: string;
		if (content.length === 0) {
			if (removeNoteEntry(index, path)) {
				const body = await tx.doc(docs.body, api.conversationId, path, path);
				nextVersion = body.version + 1;
				body.exists = false;
				body.content = "";
				body.bytes = 0;
				body.updatedAt = now;
				body.version = nextVersion;
				text = `Deleted ${path}`;
			} else {
				text = `Deleted ${path} (not present)`;
			}
		} else {
			const body = await tx.doc(docs.body, api.conversationId, path, path);
			nextVersion = body.version + 1;
			body.exists = true;
			body.content = content;
			body.bytes = bytes;
			body.updatedAt = now;
			body.version = nextVersion;
			upsertNoteEntry(index, { path, updatedAt: now, bytes, version: nextVersion });
			text = `Wrote ${path} (v${nextVersion}, ${formatCount(bytes)} bytes)`;
		}
		receipt.applied = true;
		receipt.op = "write";
		receipt.path = path;
		receipt.content = content;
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
): Promise<ToolExecutionResult> {
	const path = requireValidPath(args.path, "append");
	if (args.content === undefined || args.content.length === 0) {
		throw new NoteValidationError('"append" requires non-empty "content".');
	}
	const added = args.content;
	const receiptKey = makeReceiptKey(args, api);
	const prior = await api.snapshot(docs.receipt, api.conversationId, receiptKey, context);
	if (prior?.applied === true) {
		return replayReceiptResult(prior, "append", path, added);
	}
	const addedBytes = utf8ByteLength(added);
	if (addedBytes > maxNoteBytes) {
		return textResult(
			`Append to ${path} exceeds ${formatCount(maxNoteBytes)} UTF-8 bytes (${formatCount(addedBytes)} bytes).`,
			true,
		);
	}
	const now = api.now();
	return api.commit(async (tx) => {
		const receipt = await tx.doc(docs.receipt, api.conversationId, receiptKey, receiptKey);
		if (receipt.applied) {
			return replayReceiptResult(receipt, "append", path, added);
		}
		const index = await tx.doc(docs.index, api.conversationId);
		const body = await tx.doc(docs.body, api.conversationId, path, path);
		const existing = body.exists ? body.content : "";
		const nextContent = appendContent(existing, added);
		const bytes = utf8ByteLength(nextContent);
		if (bytes > maxNoteBytes) {
			throw new NoteValidationError(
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
		const text = `Appended to ${path} (v${nextVersion}, ${formatCount(bytes)} bytes)`;
		receipt.applied = true;
		receipt.op = "append";
		receipt.path = path;
		receipt.content = added;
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
		content: {
			type: "string",
			description: "Full note content for write (empty deletes) or text to add for append.",
		},
		query: {
			type: "string",
			description: "Case-insensitive substring to search for.",
		},
		offset: {
			type: "integer",
			minimum: 0,
			description: "Entry offset (list/search) or UTF-16 character offset (read).",
		},
		limit: {
			type: "integer",
			minimum: 1,
			description: "Maximum entries (list/search) or UTF-16 characters (read).",
		},
		idempotencyKey: {
			type: "string",
			description:
				"Optional stable key for exact-once write/append deduplication across retries.",
		},
	},
} as const;

/** Build the Durable-native `notes` tool with exact-once per-key ACID receipts. */
export function createDurableNotesTool(
	primitives: PosthorseDurablePrimitives,
	docs: PosthorseDurableNoteDocs,
	toolName: string,
	options: { readonly direct: boolean; readonly maxNoteBytes?: number },
): PosthorseToolRegistration {
	const maxNoteBytes = options.maxNoteBytes ?? DEFAULT_MAX_NOTE_BYTES;
	const base = primitives.defineTool({
		name: toolName,
		description:
			"Durable conversation-scoped task notes; forks inherit isolated as-of copies. " +
			"Ops: list (newest first), read, search (case-insensitive), write (replace; empty deletes), " +
			"append (exact-once per explicit idempotencyKey or execution task identity).",
		parameters: NOTES_PARAMETERS,
		replay: "safe",
		async execute(rawArgs, api, context) {
			try {
				const args = parseNotesArgs(rawArgs);
				switch (args.op) {
					case "list":
						return await handleList(docs, args, api, context);
					case "read":
						return await handleRead(docs, args, api, context);
					case "search":
						return await handleSearch(docs, args, api, context);
					case "write":
						return await handleWrite(docs, args, api, context, maxNoteBytes);
					case "append":
						return await handleAppend(docs, args, api, context, maxNoteBytes);
				}
			} catch (error) {
				if (error instanceof NoteValidationError) {
					return textResult(error.message, true);
				}
				throw error;
			}
		},
	});
	return options.direct ? { ...base, direct: true } : base;
}
