import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { formatCount, isRecord } from "../core-contracts.ts";
import { codePointBoundary } from "../text-boundaries.ts";
import type { PageRange } from "../ui/display.ts";
import type { NoteIndexEntry } from "./types.ts";

const SNIPPET_RADIUS_CHARS = 80;
const MAX_SNIPPET_CHARS = 240;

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
			isRecord(part) && part.type === "text" && typeof part.text === "string"
				? [part.text]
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
