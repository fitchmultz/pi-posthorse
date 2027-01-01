import type {
	Cursor,
	EntryId,
	EntryRecord,
	ToolExecutionApi,
	ToolExecutionResult,
	Tx,
} from "@earendil-works/pi-durable";
import {
	HISTORY_SEARCH_DEFAULT_LIMIT,
	HISTORY_SEARCH_MAX_LIMIT,
	MAX_PAGE_CHARS,
	formatCount,
	isRecord,
	optionalString,
	prepareHistoryArguments,
	presentText,
	safeJsonStringify,
	unknownArray,
} from "../core-contracts.ts";
import { messageOrigin, originLabel } from "../message-origin.ts";
import { codePointBoundary, lowerCaseIndexOf, pageEnd } from "../text-boundaries.ts";
import { projectedEditOrigin, replacementSource } from "./edit-origin.ts";
import { storedProviderSummary } from "./host.ts";
import {
	ToolValidationError,
	buildSnippet,
	parseNonNegativeInt,
	parsePositiveInt,
	readPageResult,
	textResult,
} from "./tool-support.ts";
import type {
	PosthorseContext,
	PosthorseDurablePrimitives,
	PosthorseToolRegistration,
} from "./types.ts";

const SCAN_PAGE_SIZE = 200;

type HistoryOp = "search" | "read";
type DurableMessage = NonNullable<EntryRecord["model"]>[number];

type ParsedHistoryArgs = {
	readonly op: HistoryOp;
	readonly query?: string;
	readonly id?: string;
	readonly offset: number;
	readonly limit: number;
};

const ENTRY_LABELS: Readonly<Record<string, string>> = {
	"pi.user": "user",
	"pi.assistant": "assistant",
	"pi.tool-result": "toolResult",
	"pi.compaction": "compaction",
	"pi.reset": "reset",
	"pi.system": "system",
};

function parseHistoryArgs(raw: unknown): ParsedHistoryArgs {
	if (!isRecord(raw)) {
		throw new ToolValidationError("Arguments must be an object.");
	}
	if (raw["op"] !== "search" && raw["op"] !== "read") {
		throw new ToolValidationError('"op" must be "search" or "read".');
	}
	const op = raw["op"];
	const defaultLimit = op === "read" ? MAX_PAGE_CHARS : HISTORY_SEARCH_DEFAULT_LIMIT;
	const maxLimit = op === "read" ? MAX_PAGE_CHARS : HISTORY_SEARCH_MAX_LIMIT;
	const query = optionalString(raw["query"]);
	const id = optionalString(raw["id"]);
	return {
		op,
		offset: parseNonNegativeInt(raw["offset"], "offset", 0),
		limit: parsePositiveInt(raw["limit"], "limit", defaultLimit, maxLimit),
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

function entryLabel(entry: EntryRecord): string {
	return ENTRY_LABELS[entry.kind] ?? entry.kind;
}

function mediaSummary(part: Readonly<Record<string, unknown>>): string | undefined {
	const type = optionalString(part["type"]);
	if (type === "text" || type === "thinking" || type === "toolCall") {
		return undefined;
	}
	const mimeType = optionalString(part["mimeType"]);
	const blobRef = optionalString(part["blobRef"]);
	if (type === undefined && mimeType === undefined && blobRef === undefined) {
		return undefined;
	}
	const fields = [type ?? "media", mimeType ?? "unknown"];
	const filename = optionalString(part["filename"]);
	if (filename !== undefined && filename !== "") {
		fields.push(`filename=${filename}`);
	}
	if (blobRef !== undefined && blobRef !== "") {
		fields.push(`blobRef=${blobRef}`);
	}
	if (typeof part["size"] === "number" && Number.isFinite(part["size"])) {
		fields.push(`size=${part["size"]}`);
	}
	return `[${fields.join(" ")}]`;
}

function partText(
	item: Readonly<Record<string, unknown>>,
	historyToolName: string,
): string | undefined {
	const type = optionalString(item["type"]);
	if (type === "text" || type === "thinking") {
		const value = optionalString(type === "text" ? item["text"] : item["thinking"])?.trim();
		return value !== undefined && value.length > 0 ? value : undefined;
	}
	if (type === "toolCall") {
		const name = optionalString(item["name"]) ?? "tool";
		return name === historyToolName
			? undefined
			: `${name}(${safeJsonStringify(item["arguments"] ?? {})})`;
	}
	return mediaSummary(item);
}

function contentParts(content: unknown, historyToolName: string): string[] {
	if (typeof content === "string") {
		const trimmed = content.trim();
		return trimmed.length > 0 ? [trimmed] : [];
	}
	const parts: string[] = [];
	for (const item of unknownArray(content) ?? []) {
		if (!isRecord(item)) {
			continue;
		}
		const text = partText(item, historyToolName);
		if (text !== undefined) {
			parts.push(text);
		}
	}
	return parts;
}

function toolResultText(
	message: Extract<DurableMessage, { role: "toolResult" }>,
	historyToolName: string,
): string[] {
	if (message.toolName === historyToolName) {
		return [];
	}
	const lines = [`Tool: ${message.toolName === "" ? "tool" : message.toolName}`];
	if (message.toolCallId !== "") {
		lines.push(`Call ID: ${message.toolCallId}`);
	}
	if (message.isError) {
		lines.push("[error]");
	}
	lines.push(...contentParts(message.content, historyToolName));
	return lines;
}

function assistantText(
	message: Extract<DurableMessage, { role: "assistant" }>,
	historyToolName: string,
): string[] {
	const lines = contentParts(message.content, historyToolName);
	const error = message.errorMessage ?? "";
	if (message.stopReason !== "error" && message.stopReason !== "aborted" && error === "") {
		return lines;
	}
	lines.push(`[${message.stopReason}]${error === "" ? "" : ` ${error}`}`);
	return lines;
}

function systemText(
	message: Extract<DurableMessage, { role: "system" }>,
	historyToolName: string,
): string[] {
	const lines = contentParts(message.content, historyToolName);
	if (message.sections === undefined) {
		return lines;
	}
	for (const value of Object.values(message.sections)) {
		if (typeof value === "string" && value !== "") {
			lines.push(value);
		}
	}
	return lines;
}

function messageText(
	message: DurableMessage,
	historyToolName: string,
	edited?: ReturnType<typeof replacementSource>,
): string[] {
	switch (message.role) {
		case "user": {
			const rawOrigin = messageOrigin(message);
			const origin =
				edited === undefined ? rawOrigin : projectedEditOrigin(edited, rawOrigin);
			const parts = contentParts(message.content, historyToolName);
			return origin === undefined ? parts : [`[${originLabel(origin)}]`, ...parts];
		}
		case "toolResult":
			return toolResultText(message, historyToolName);
		case "assistant":
			return assistantText(message, historyToolName);
		case "system":
			return systemText(message, historyToolName);
	}
}

type EditSource = ReturnType<typeof replacementSource>;
type EditTargets = (target: EntryId, replacements: number) => Promise<EditSource>;

function targetSources(entry: EntryRecord | undefined): readonly [EditSource, EditSource] {
	const messages = entry?.model ?? [];
	const multiple = replacementSource(messages, 0);
	return [messages.length === 1 ? replacementSource(messages, 1) : multiple, multiple];
}

function historyEditTargets(tx: Tx, conversationId: ToolExecutionApi["conversationId"]) {
	// Cache only sender facts, including negative lookups, for the lifetime of this transaction.
	const offPage = new Map<EntryId, ReturnType<typeof targetSources>>();
	return (entries: readonly EntryRecord[]): EditTargets => {
		const onPage = new Map(entries.map((entry) => [entry.id, entry]));
		return async (target, replacements) => {
			const index = replacements === 1 ? 0 : 1;
			const visible = onPage.get(target);
			if (visible !== undefined) {
				return replacementSource(visible.model ?? [], replacements);
			}
			let sources = offPage.get(target);
			if (sources === undefined) {
				const { items } = await tx.scanEntries(
					{ conversationId, minEntryId: target, maxEntryId: target },
					1,
				);
				sources = targetSources(items[0]);
				offPage.set(target, sources);
			}
			return sources[index];
		};
	};
}

async function extractSearchableEntryText(
	entry: EntryRecord,
	historyToolName: string,
	targets: EditTargets,
): Promise<string> {
	const lines: string[] = [];
	const summary = storedProviderSummary(entry);
	if (summary !== undefined) {
		if (summary.mode === "prefix") {
			lines.push("Provider summary: prefix");
			if (summary.content !== undefined && summary.content.trim() !== "") {
				lines.push(summary.content.trim());
			}
		} else {
			lines.push("Provider summary: window (encrypted content)");
		}
	}
	for (const message of entry.model ?? []) {
		lines.push(...messageText(message, historyToolName));
	}
	for (const edit of entry.edits ?? []) {
		if (edit.action === "omit") {
			lines.push(`[edit omit #${edit.target}]`);
			continue;
		}
		lines.push(`[edit replace #${edit.target}]`);
		const edited = edit.messages.some((message) => message.role === "user")
			? await targets(edit.target, edit.messages.length)
			: undefined;
		for (const message of edit.messages) {
			lines.push(...messageText(message, historyToolName, edited));
		}
	}
	return lines.join("\n");
}

async function handleSearch(
	args: ParsedHistoryArgs,
	historyToolName: string,
	api: ToolExecutionApi,
	context: PosthorseContext,
): Promise<ToolExecutionResult> {
	const query = presentText(args.query);
	if (query === undefined) {
		throw new ToolValidationError('"search" requires a non-empty "query".');
	}
	const needle = query.toLowerCase();
	const matches: string[] = [];
	let skipped = 0;
	const hasMore = await api.commit(async (tx) => {
		const editTargets = historyEditTargets(tx, api.conversationId);
		let cursor: Cursor | undefined;
		for (;;) {
			const page = await tx.scanEntries(
				{ conversationId: api.conversationId, order: "descending" },
				SCAN_PAGE_SIZE,
				cursor,
			);
			const targets = editTargets(page.items);
			for (const entry of page.items) {
				const text = await extractSearchableEntryText(entry, historyToolName, targets);
				const matchIndex = lowerCaseIndexOf(text, needle);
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
		return textResult(
			skipped === 0
				? `No history entries match "${query}".`
				: `No matches at offset ${formatCount(args.offset)} (${formatCount(skipped)} total).`,
		);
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
		throw new ToolValidationError('"read" requires a positive entry "id" (for example: "42").');
	}
	const result = await api.commit(async (tx) => {
		const {
			items: [entry],
		} = await tx.scanEntries(
			{
				conversationId: api.conversationId,
				minEntryId: numericId,
				maxEntryId: numericId,
			},
			1,
		);
		return entry === undefined
			? undefined
			: {
					label: entryLabel(entry),
					text: await extractSearchableEntryText(
						entry,
						historyToolName,
						historyEditTargets(tx, api.conversationId)([]),
					),
				};
	}, context);
	if (result === undefined) {
		return textResult(`History entry not found: ${numericId}`, true);
	}
	const { text } = result;
	const header = `Entry #${numericId} [${result.label}]\n`;
	const offset = codePointBoundary(text, args.offset);
	if (offset > 0 && offset >= text.length) {
		return textResult(
			`Offset ${formatCount(args.offset)} is past the end of entry #${numericId} (${formatCount(text.length)} chars). Restart with offset 0.`,
		);
	}
	const end = pageEnd(text, offset, offset + args.limit);
	return readPageResult(header, text, offset, end);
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
			description:
				"Match offset for search (default 0) or UTF-16 character offset for read (default 0).",
		},
		limit: {
			type: "integer",
			minimum: 1,
			description: `Maximum matches for search (default ${HISTORY_SEARCH_DEFAULT_LIMIT}, max ${HISTORY_SEARCH_MAX_LIMIT}) or maximum UTF-16 characters for read (default ${formatCount(MAX_PAGE_CHARS)}, max ${formatCount(MAX_PAGE_CHARS)}). Larger values are clamped.`,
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
		prepareArguments: prepareHistoryArguments,
		replay: "safe",
		async execute(rawArgs, api, context) {
			try {
				const args = parseHistoryArgs(rawArgs);
				return args.op === "search"
					? await handleSearch(args, historyToolName, api, context)
					: await handleRead(args, historyToolName, api, context);
			} catch (error) {
				if (error instanceof ToolValidationError) {
					return textResult(error.message, true);
				}
				throw error;
			}
		},
	});
	return options.direct ? { ...base, direct: true } : base;
}
