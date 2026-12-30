import type { Message } from "@earendil-works/pi-ai";
import type {
	Cursor,
	EntryId,
	EntryRecord,
	HookApi,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { formatCount, isRecord, optionalString } from "../core-contracts.ts";
import { codePointBoundary } from "../text-boundaries.ts";
import type { PageRange } from "../ui/display.ts";
import type { NoteIndexEntry, PosthorseContext } from "./types.ts";

const SNIPPET_RADIUS_CHARS = 80;
const MAX_SNIPPET_CHARS = 240;
const DELTA_SCAN_PAGE_SIZE = 16;

export class ToolValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolValidationError";
	}
}

export function textResult(text: string, isError = false): ToolExecutionResult<never> {
	return isError
		? { output: [{ type: "text", text }], isError: true }
		: { output: [{ type: "text", text }] };
}

export type ReadPageDetails = {
	readonly page: PageRange;
};

/** Display character positions inclusively, while continuations use a zero-based offset. */
export function readPageResult(
	header: string,
	content: string,
	offset: number,
	end: number,
): ToolExecutionResult<ReadPageDetails> {
	const range = `Showing chars ${formatCount(offset + 1)}-${formatCount(end)} of ${formatCount(content.length)}`;
	const continuation = end < content.length ? `; continue with offset ${end}` : "";
	const footer = offset > 0 || continuation !== "" ? `\n[${range}${continuation}]` : "";
	return {
		output: [{ type: "text", text: `${header}${content.slice(offset, end)}${footer}` }],
		details: { page: { offset, end, total: content.length } },
	};
}

export function parseNonNegativeInt(value: unknown, name: string, fallback: number): number {
	if (value === undefined) {
		return fallback;
	}
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new ToolValidationError(`"${name}" must be a non-negative integer.`);
	}
	return value;
}

export function parsePositiveInt(
	value: unknown,
	name: string,
	fallback: number,
	max: number,
): number {
	if (value === undefined) {
		return fallback;
	}
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		throw new ToolValidationError(`"${name}" must be a positive integer.`);
	}
	return Math.min(value, max);
}

export function buildSnippet(content: string, matchIndex: number, queryLength: number): string {
	let start = Math.max(0, matchIndex - SNIPPET_RADIUS_CHARS);
	if (codePointBoundary(content, start) < start) {
		start++;
	}
	const end = codePointBoundary(
		content,
		Math.min(
			content.length,
			matchIndex + queryLength + SNIPPET_RADIUS_CHARS,
			start + MAX_SNIPPET_CHARS,
		),
	);
	const prefix = start > 0 ? "..." : "";
	const suffix = end < content.length ? "..." : "";
	return `${prefix}${content.slice(start, end).replaceAll("\n", " ")}${suffix}`;
}

export function messageText(content: string | readonly unknown[]): string {
	if (typeof content === "string") {
		return content;
	}
	return content
		.flatMap((part) =>
			isRecord(part) && part["type"] === "text" && typeof part["text"] === "string"
				? [part["text"]]
				: [],
		)
		.join("\n");
}

export function compareNoteIndexEntries(left: NoteIndexEntry, right: NoteIndexEntry): number {
	if (right.updatedAt !== left.updatedAt) {
		return right.updatedAt - left.updatedAt;
	}
	if (left.path < right.path) {
		return -1;
	}
	return left.path > right.path ? 1 : 0;
}

export function formatBytes(bytes: number): string {
	return `${formatCount(bytes)} ${bytes === 1 ? "byte" : "bytes"}`;
}

export type EntryCheckpoint = {
	readonly id: EntryId;
	readonly kind: string;
	readonly head: EntryId | undefined;
	readonly timestamp: number;
};

export type DeltaScanResult =
	| { readonly kind: "unchanged"; readonly tip: EntryCheckpoint }
	| { readonly kind: "rescan" };

export function entryCheckpoint(entry: EntryRecord): EntryCheckpoint {
	return {
		id: entry.id,
		kind: entry.kind,
		head: entry.head,
		timestamp: entry.model?.[0]?.timestamp ?? 0,
	};
}

export function matchesCheckpoint(entry: EntryRecord, checkpoint: EntryCheckpoint): boolean {
	return (
		entry.id === checkpoint.id &&
		entry.kind === checkpoint.kind &&
		entry.head === checkpoint.head &&
		(entry.model?.[0]?.timestamp ?? 0) === checkpoint.timestamp
	);
}

export function checkpointsEqual(left: EntryCheckpoint, right: EntryCheckpoint): boolean {
	return (
		left.id === right.id &&
		left.kind === right.kind &&
		left.head === right.head &&
		left.timestamp === right.timestamp
	);
}

function compactHash(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ code, 0x01000193);
		h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
	}
	return `${text.length.toString(36)}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

export function requestHeadTag(messages: readonly Message[]): string {
	const first = messages[0];
	if (first?.role === "system") {
		const ps: unknown = Reflect.get(first, "providerSummary");
		if (isRecord(ps)) {
			const block = isRecord(ps["block"]) ? ps["block"] : undefined;
			const body =
				optionalString(block?.["content"]) ??
				optionalString(block?.["encrypted_content"]) ??
				"";
			const ts = typeof ps["timestamp"] === "number" ? ps["timestamp"] : 0;
			return `ps:${optionalString(ps["scope"]) ?? ""}:${optionalString(ps["cacheIdentity"]) ?? ""}:${String(ts)}:${compactHash(body)}`;
		}
	}
	for (const message of messages) {
		if (message.role === "system") {
			continue;
		}
		return `m:${message.role}:${String(message.timestamp)}:${compactHash(messageText(message.content))}`;
	}
	return "empty";
}

export async function scanEntriesDeltaSince(
	api: HookApi,
	checkpoint: EntryCheckpoint,
	invalidates: (entry: EntryRecord) => boolean,
	context: PosthorseContext,
): Promise<DeltaScanResult> {
	let tipEntry: EntryRecord | undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await api.entries(
			{ order: "descending" },
			DELTA_SCAN_PAGE_SIZE,
			cursor,
			context,
		);
		if (page.items.length === 0) {
			return { kind: "rescan" };
		}
		for (const entry of page.items) {
			if (tipEntry === undefined) {
				tipEntry = entry;
				if (tipEntry.id < checkpoint.id) {
					return { kind: "rescan" };
				}
			}
			if (entry.id === checkpoint.id) {
				if (!matchesCheckpoint(entry, checkpoint)) {
					return { kind: "rescan" };
				}
				return {
					kind: "unchanged",
					tip: entry === tipEntry ? checkpoint : entryCheckpoint(tipEntry),
				};
			}
			if (entry.id < checkpoint.id || invalidates(entry)) {
				return { kind: "rescan" };
			}
		}
		if (page.next === undefined) {
			return { kind: "rescan" };
		}
		cursor = page.next;
	}
}
