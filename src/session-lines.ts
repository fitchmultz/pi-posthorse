import { open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { isRecord, optionalString, type EntryLike, type MessageLike } from "./core-contracts.ts";
import { lfChunks } from "./files.ts";
import { messageOrigin } from "./message-origin.ts";

export function withoutJournalBom(line: string, start: number): string {
	return start === 0 && line.startsWith("\uFEFF") ? line.slice(1) : line;
}

export class SessionFileChanged extends Error {
	constructor() {
		super("Session file changed while reading a history entry.");
	}
}

/** Pi writes these keys first on ordinary messages. Unusual field orders need JSON.parse. */
const ENTRY_HEAD =
	/^\{"type":"([^"\\]*)","id":"([^"\\]*)","parentId":(?:null|"([^"\\]*)")(?:,"timestamp":"[^"\\]*")?(?:,"message":\{"role":"([^"\\]*)"|,"targetId":"([^"\\]*)")?[,}]/u;

/** A usable prefix includes all ancestry metadata; user and custom origin can occur after it. */
export function entryHead(prefix: string): EntryLike | undefined {
	const head = ENTRY_HEAD.exec(prefix);
	if (head === null) {
		return;
	}
	const [, type, id, parentId = null, role, targetId] = head;
	if (
		type === "compaction" ||
		type === "custom_message" ||
		(type === "message" && (role === undefined || role === "system" || role === "user")) ||
		(type === "context_edit" && targetId === undefined)
	) {
		return undefined;
	}
	return { type, id, parentId, message: role === undefined ? undefined : { role }, targetId };
}

function messageFrom(value: unknown): MessageLike | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	return {
		role: optionalString(value["role"]),
		origin: messageOrigin(value),
		stopReason: optionalString(value["stopReason"]),
		errorMessage: optionalString(value["errorMessage"]),
		content: value["content"],
		sections: value["sections"],
		summary: optionalString(value["summary"]),
		toolName: optionalString(value["toolName"]),
		namespace: optionalString(value["namespace"]),
		toolCallId: optionalString(value["toolCallId"]),
		details: value["details"],
		nestedCalls: value["nestedCalls"],
		isError: value["isError"] === true,
		command: optionalString(value["command"]),
		output: optionalString(value["output"]),
		excludeFromContext: value["excludeFromContext"] === true,
	};
}
export function parseSessionLine(line: string): EntryLike | undefined {
	try {
		const value: unknown = JSON.parse(line);
		if (!isRecord(value)) {
			return undefined;
		}
		const replacement = isRecord(value["replacement"])
			? { content: value["replacement"]["content"] }
			: undefined;
		const type = optionalString(value["type"]);
		return {
			type,
			origin: type === "custom_message" ? messageOrigin(value) : undefined,
			id: optionalString(value["id"]),
			parentId: value["parentId"] === null ? null : optionalString(value["parentId"]),
			timestamp: optionalString(value["timestamp"]),
			message: messageFrom(value["message"]),
			summary: optionalString(value["summary"]),
			customType: optionalString(value["customType"]),
			content: value["content"],
			details: value["details"],
			data: value["data"],
			cwd: optionalString(value["cwd"]),
			parentSession: optionalString(value["parentSession"]),
			display: value["display"] === true,
			firstKeptEntryId: optionalString(value["firstKeptEntryId"]),
			providerSummary:
				type === "compaction" || type === "branch_summary"
					? value["providerSummary"]
					: undefined,
			targetId: optionalString(value["targetId"]),
			replacement: value["replacement"] === null ? null : replacement,
		};
	} catch {
		return undefined;
	} // Pi skips malformed journal lines too.
}

export type LineMatcher = {
	readonly test: (text: string) => boolean;
	readonly encoding: "latin1" | "utf8";
	/** Enough characters to include every case-fold alternative of any needle. */
	readonly overlap: number;
};
export type SessionLine = {
	readonly start: number;
	readonly end: number;
	readonly head: string;
	readonly matches: boolean;
	/** Read while the owning iterator is open; advancing alone does not close its handle. */
	readonly text: () => Promise<string>;
};
type LineRange = {
	readonly start: number;
	readonly end: number;
	readonly head: string;
	readonly matches: boolean;
	readonly bytes?: Readonly<Pick<Buffer, "toString">> | undefined;
};
async function* lineRanges(
	file: string,
	handle: Readonly<Pick<FileHandle, "createReadStream">>,
	signal: AbortSignal | undefined,
	matcher: LineMatcher | undefined,
	highWaterMark = 1024 * 1024,
): AsyncGenerator<LineRange> {
	let start = 0;
	let position = 0;
	let head = Buffer.alloc(0);
	let tail = "";
	const decoder = matcher?.encoding === "utf8" ? new StringDecoder("utf8") : undefined;
	let matches = matcher === undefined;
	for await (const { bytes, end } of lfChunks(file, signal, highWaterMark, handle)) {
		if (head.length < 512) {
			head = Buffer.concat([head, bytes.subarray(0, 512 - head.length)]);
		}
		if (!matches && matcher !== undefined) {
			const chunk =
				decoder === undefined
					? bytes.toString("latin1")
					: decoder.write(bytes) + (end ? decoder.end() : "");
			const window = tail + chunk;
			matches = matcher.test(window);
			tail = window.slice(-matcher.overlap);
		}
		position += bytes.length;
		if (end) {
			yield {
				start,
				end: position,
				head: withoutJournalBom(head.toString("utf8"), start),
				matches,
				bytes: position - start === bytes.length ? bytes : undefined,
			};
			position++;
			start = position;
			head = Buffer.alloc(0);
			tail = "";
			decoder?.end();
			matches = matcher === undefined;
		}
	}
}
export async function rangeText(
	handle: Readonly<Pick<FileHandle, "read">>,
	line: Pick<LineRange, "start" | "end" | "bytes">,
	signal?: AbortSignal,
): Promise<string> {
	signal?.throwIfAborted();
	if (line.bytes !== undefined) {
		return withoutJournalBom(line.bytes.toString("utf8"), line.start);
	}
	const buffer = Buffer.alloc(line.end - line.start);
	let offset = 0;
	while (offset < buffer.length) {
		signal?.throwIfAborted();
		// Positioned reads may be short; each continues the same selected record.
		const { bytesRead } = await handle.read(
			buffer,
			offset,
			buffer.length - offset,
			line.start + offset,
		);
		if (bytesRead === 0) {
			throw new SessionFileChanged();
		}
		offset += bytesRead;
	}
	return withoutJournalBom(buffer.toString("utf8"), line.start);
}
/** Irrelevant lines retain only their prefix, byte range and needle overlap, not their payload. */
export async function* sessionLines(
	file: string,
	signal?: AbortSignal,
	matcher?: LineMatcher,
	highWaterMark = 1024 * 1024,
): AsyncGenerator<SessionLine> {
	const handle = await open(file, "r");
	try {
		for await (const line of lineRanges(file, handle, signal, matcher, highWaterMark)) {
			yield {
				start: line.start,
				end: line.end,
				head: line.head,
				matches: line.matches,
				text: () => rangeText(handle, line, signal),
			};
		}
	} finally {
		await handle.close();
	}
}
