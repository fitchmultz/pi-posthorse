import type {
	Cursor,
	EntryId,
	EntryRecord,
	ToolExecutionApi,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { classifyUniversalBoundary } from "../boundary-adapter.ts";
import {
	DEFAULT_SEARCH_LIMIT,
	MAX_PAGE_CHARS,
	MAX_SEARCH_LIMIT,
	formatCount,
	isRecord,
	optionalString,
	presentText,
} from "../core-contracts.ts";
import { storedProviderSummary } from "./host.ts";
import type {
	PosthorseContext,
	PosthorseDurablePrimitives,
	PosthorseToolRegistration,
} from "./types.ts";

const SCAN_PAGE_SIZE = 200;
const SNIPPET_RADIUS_CHARS = 80;
const MAX_SNIPPET_CHARS = 240;

type HistoryOp = "search" | "read";

type ParsedHistoryArgs = {
	readonly op: HistoryOp;
	readonly query?: string;
	readonly id?: string;
	readonly offset: number;
	readonly limit: number;
};

class HistoryValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HistoryValidationError";
	}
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
		throw new HistoryValidationError(`"${name}" must be a non-negative integer.`);
	}
	return value;
}

function parsePositiveInt(value: unknown, name: string, fallback: number, max: number): number {
	if (value === undefined) {
		return fallback;
	}
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		throw new HistoryValidationError(`"${name}" must be a positive integer.`);
	}
	return Math.min(value, max);
}

function parseHistoryArgs(raw: unknown): ParsedHistoryArgs {
	if (!isRecord(raw)) {
		throw new HistoryValidationError("Arguments must be an object.");
	}
	if (raw.op !== "search" && raw.op !== "read") {
		throw new HistoryValidationError('"op" must be "search" or "read".');
	}
	const op = raw.op;
	const defaultLimit = op === "read" ? MAX_PAGE_CHARS : DEFAULT_SEARCH_LIMIT;
	const maxLimit = op === "read" ? MAX_PAGE_CHARS : MAX_SEARCH_LIMIT;
	const query = optionalString(raw.query);
	const id = optionalString(raw.id);
	return {
		op,
		offset: parseNonNegativeInt(raw.offset, "offset", 0),
		limit: parsePositiveInt(raw.limit, "limit", defaultLimit, maxLimit),
		...(query === undefined ? {} : { query }),
		...(id === undefined ? {} : { id }),
	};
}

function isEntryId(value: number): value is EntryId {
	return Number.isSafeInteger(value) && value > 0;
}

function parseEntryId(raw: string): EntryId | undefined {
	const cleaned = raw.startsWith("#") ? raw.slice(1) : raw;
	if (!/^\d+$/u.test(cleaned)) {
		return undefined;
	}
	const parsed = Number.parseInt(cleaned, 10);
	return isEntryId(parsed) ? parsed : undefined;
}

function extractPartText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	const parts: string[] = [];
	for (const item of content) {
		if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
		}
	}
	return parts.join("\n");
}

function entryLabel(entry: EntryRecord): string {
	const boundary = classifyUniversalBoundary(entry);
	if (boundary !== undefined) {
		const detail =
			boundary.reason === undefined ? boundary.kind : `${boundary.kind}:${boundary.reason}`;
		return `boundary/${detail}`;
	}
	return entry.kind;
}

function extractSearchableEntryText(entry: EntryRecord, historyToolName: string): string {
	const summary = storedProviderSummary(entry);
	if (summary !== undefined) {
		return `Provider summary: ${summary.mode}`;
	}
	const lines: string[] = [];
	for (const message of entry.model ?? []) {
		if (message.role === "toolResult" && message.toolName === historyToolName) {
			continue;
		}
		if (message.role === "user" || message.role === "toolResult") {
			const text = extractPartText(message.content).trim();
			if (text.length > 0) {
				lines.push(text);
			}
		} else if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim().length > 0) {
					lines.push(block.text.trim());
				} else if (block.type === "toolCall" && block.name !== historyToolName) {
					lines.push(`${block.name}(${JSON.stringify(block.arguments)})`);
				}
			}
		}
	}
	return lines.join("\n");
}

function buildSnippet(text: string, matchIndex: number, queryLength: number): string {
	const start = Math.max(0, matchIndex - SNIPPET_RADIUS_CHARS);
	const end = Math.min(
		text.length,
		matchIndex + queryLength + SNIPPET_RADIUS_CHARS,
		start + MAX_SNIPPET_CHARS,
	);
	const prefix = start > 0 ? "..." : "";
	const suffix = end < text.length ? "..." : "";
	return `${prefix}${text.slice(start, end).replaceAll("\n", " ")}${suffix}`;
}

async function handleSearch(
	args: ParsedHistoryArgs,
	historyToolName: string,
	api: ToolExecutionApi,
	context: PosthorseContext,
): Promise<ToolExecutionResult> {
	const query = presentText(args.query);
	if (query === undefined) {
		throw new HistoryValidationError('"search" requires a non-empty "query".');
	}
	const needle = query.toLowerCase();
	const matches: string[] = [];
	let skipped = 0;
	const hasMore = await api.commit(async (tx) => {
		let cursor: Cursor | undefined;
		for (;;) {
			const page = await tx.scanEntries(
				{ conversationId: api.conversationId, order: "descending" },
				SCAN_PAGE_SIZE,
				cursor,
			);
			for (const entry of page.items) {
				const text = extractSearchableEntryText(entry, historyToolName);
				const matchIndex = text.toLowerCase().indexOf(needle);
				if (matchIndex < 0) {
					continue;
				}
				if (skipped < args.offset) {
					skipped++;
					continue;
				}
				if (matches.length >= args.limit) {
					return true;
				}
				matches.push(
					`- #${entry.id} [${entryLabel(entry)}]: ${buildSnippet(text, matchIndex, query.length)}`,
				);
			}
			if (page.next === undefined) {
				return false;
			}
			cursor = page.next;
		}
	}, context);
	if (matches.length === 0) {
		return textResult(`No history entries match "${query}".`);
	}
	if (hasMore) {
		matches.push(
			`[More matches available. Pass offset=${args.offset + matches.length} to continue.]`,
		);
	}
	return textResult(matches.join("\n"));
}

async function handleRead(
	args: ParsedHistoryArgs,
	historyToolName: string,
	api: ToolExecutionApi,
	context: PosthorseContext,
): Promise<ToolExecutionResult> {
	const rawId = presentText(args.id);
	const numericId = rawId === undefined ? undefined : parseEntryId(rawId);
	if (numericId === undefined) {
		throw new HistoryValidationError(
			'"read" requires a positive entry "id" (for example: "42").',
		);
	}
	const page = await api.commit(
		(tx) =>
			tx.scanEntries(
				{
					conversationId: api.conversationId,
					minEntryId: numericId,
					maxEntryId: numericId,
				},
				1,
			),
		context,
	);
	const entry = page.items[0];
	if (entry === undefined) {
		return textResult(`History entry not found: ${numericId}`, true);
	}
	const text = extractSearchableEntryText(entry, historyToolName);
	const header = `Entry #${entry.id} [${entryLabel(entry)}]\n`;
	if (args.offset >= text.length && text.length > 0) {
		return textResult(
			`Offset ${formatCount(args.offset)} is past end of entry #${entry.id} (${formatCount(text.length)} chars).`,
			true,
		);
	}
	const end = Math.min(text.length, args.offset + args.limit);
	const slice = text.slice(args.offset, end);
	const footer =
		end < text.length
			? `\n[Showing chars ${formatCount(args.offset)}-${formatCount(end)} of ${formatCount(text.length)}. Pass offset=${end} to continue.]`
			: "";
	return textResult(`${header}${slice}${footer}`);
}

const HISTORY_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["op"],
	properties: {
		op: {
			type: "string",
			enum: ["search", "read"],
			description: "Operation to perform.",
		},
		query: {
			type: "string",
			description: "Case-insensitive substring to search for (op=search).",
		},
		id: {
			type: "string",
			description: "Entry ID to read (op=read).",
		},
		offset: {
			type: "integer",
			minimum: 0,
			description: "Match offset (search) or UTF-16 character offset (read).",
		},
		limit: {
			type: "integer",
			minimum: 1,
			description: "Maximum matches (search) or UTF-16 characters (read).",
		},
	},
} as const;

/** Build the fallback Durable-native `history` tool when no host history tool exists. */
export function createDurableHistoryTool(
	primitives: PosthorseDurablePrimitives,
	historyToolName: string,
	options: { readonly direct: boolean },
): PosthorseToolRegistration {
	const base = primitives.defineTool({
		name: historyToolName,
		description:
			"Search or read earlier entries in this conversation across compaction and reset boundaries.",
		parameters: HISTORY_PARAMETERS,
		replay: "safe",
		async execute(rawArgs, api, context) {
			try {
				const args = parseHistoryArgs(rawArgs);
				return args.op === "search"
					? await handleSearch(args, historyToolName, api, context)
					: await handleRead(args, historyToolName, api, context);
			} catch (error) {
				if (error instanceof HistoryValidationError) {
					return textResult(error.message, true);
				}
				throw error;
			}
		},
	});
	return options.direct ? { ...base, direct: true } : base;
}
