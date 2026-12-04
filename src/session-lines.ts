import { randomBytes } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { lfChunks } from "./files.ts";

export type LineMatcher = {
	readonly test: (text: string) => boolean;
	readonly encoding: "latin1" | "utf8";
	/** Enough characters to include every case-fold alternative of any needle. */
	readonly overlap: number;
};
export type SessionLine = {
	readonly head: string;
	readonly matches: boolean;
	/** Read while the owning iterator is open; advancing alone does not close its handle. */
	readonly text: () => Promise<string>;
	/** Strip large base64 image payloads at the byte level when callers only inspect metadata/touches. */
	readonly textWithoutImages: () => Promise<{
		readonly text: string;
		readonly marker?: string | undefined;
	}>;
};
type LineRange = {
	readonly start: number;
	readonly end: number;
	readonly head: string;
	readonly matches: boolean;
	readonly bytes?: Buffer | undefined;
};
async function* lineRanges(
	file: string,
	handle: Readonly<Pick<FileHandle, "createReadStream">>,
	signal: AbortSignal | undefined,
	matcher: LineMatcher | undefined,
): AsyncGenerator<LineRange> {
	let start = 0;
	let position = 0;
	let head = Buffer.alloc(0);
	let tail = "";
	let decoder = new StringDecoder(matcher?.encoding);
	let matches = matcher === undefined;
	for await (const { bytes, end } of lfChunks(file, signal, 1024 * 1024, handle)) {
		if (head.length < 512) {
			head = Buffer.concat([head, bytes.subarray(0, 512 - head.length)]);
		}
		if (!matches && matcher !== undefined) {
			const window = tail + decoder.write(bytes) + (end ? decoder.end() : "");
			matches = matcher.test(window);
			tail = window.slice(-matcher.overlap);
		}
		position += bytes.length;
		if (end) {
			yield {
				start,
				end: position,
				head: head.toString("utf8"),
				matches,
				bytes: position - start === bytes.length ? bytes : undefined,
			};
			position++;
			start = position;
			head = Buffer.alloc(0);
			tail = "";
			decoder = new StringDecoder(matcher?.encoding);
			matches = matcher === undefined;
		}
	}
}
const IMAGE_TOKEN = Buffer.from('"image"');
const DATA_KEY = Buffer.from('"data"');
const DEFERRED_IMAGE_MIN_BYTES = 256;

function isBase64Byte(byte: number): boolean {
	return (
		(byte >= 0x41 && byte <= 0x5a) ||
		(byte >= 0x61 && byte <= 0x7a) ||
		(byte >= 0x30 && byte <= 0x39) ||
		byte === 0x2b ||
		byte === 0x2f ||
		byte === 0x3d
	);
}

function skipJsonWs(bytes: Buffer, index: number): number {
	let i = index;
	while (i < bytes.length) {
		const b = bytes[i];
		if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
			break;
		}
		i++;
	}
	return i;
}

function isUnescapedKey(bytes: Buffer, key: number): boolean {
	let backslashes = 0;
	for (let i = key - 1; i >= 0 && bytes[i] === 0x5c; i--) {
		backslashes++;
	}
	return backslashes % 2 === 0;
}

function nextBase64Span(
	bytes: Buffer,
	cursor: number,
): { readonly span?: { readonly start: number; readonly end: number }; readonly next: number } {
	const key = bytes.indexOf(DATA_KEY, cursor);
	if (key < 0) {
		return { next: bytes.length };
	}
	if (!isUnescapedKey(bytes, key)) {
		return { next: key + DATA_KEY.length };
	}
	const colon = skipJsonWs(bytes, key + DATA_KEY.length);
	if (bytes[colon] !== 0x3a) {
		return { next: key + DATA_KEY.length };
	}
	const openQuote = skipJsonWs(bytes, colon + 1);
	if (bytes[openQuote] !== 0x22) {
		return { next: openQuote };
	}
	const valueStart = openQuote + 1;
	let valueEnd = valueStart;
	while (valueEnd < bytes.length && isBase64Byte(bytes[valueEnd] ?? 0)) {
		valueEnd++;
	}
	if (bytes[valueEnd] === 0x22 && valueEnd - valueStart >= DEFERRED_IMAGE_MIN_BYTES) {
		return { span: { start: valueStart, end: valueEnd }, next: valueEnd + 1 };
	}
	return { next: openQuote + 1 };
}

function stripBase64Spans(bytes: Buffer): {
	readonly text: string;
	readonly marker?: string | undefined;
} {
	if (bytes.length < DEFERRED_IMAGE_MIN_BYTES || !bytes.includes(IMAGE_TOKEN)) {
		return { text: bytes.toString("utf8") };
	}
	const spans: { readonly start: number; readonly end: number }[] = [];
	let cursor = 0;
	while (cursor < bytes.length) {
		const found = nextBase64Span(bytes, cursor);
		if (found.span !== undefined) {
			spans.push(found.span);
		}
		cursor = found.next;
	}
	if (spans.length === 0) {
		return { text: bytes.toString("utf8") };
	}
	const marker = `__posthorse_img_${randomBytes(8).toString("hex")}__`;
	const parts: string[] = [];
	let pos = 0;
	for (const span of spans) {
		parts.push(bytes.subarray(pos, span.start).toString("utf8"), marker);
		pos = span.end;
	}
	parts.push(bytes.subarray(pos).toString("utf8"));
	return { text: parts.join(""), marker };
}

async function rangeBytes(
	handle: Readonly<Pick<FileHandle, "read">>,
	line: LineRange,
	signal?: AbortSignal,
): Promise<Buffer> {
	signal?.throwIfAborted();
	if (line.bytes !== undefined) {
		return line.bytes;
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
			throw new Error("Session file changed while reading a history entry.");
		}
		offset += bytesRead;
	}
	return buffer;
}
/** Irrelevant lines retain only their prefix, byte range and needle overlap, not their payload. */
export async function* sessionLines(
	file: string,
	signal?: AbortSignal,
	matcher?: LineMatcher,
): AsyncGenerator<SessionLine> {
	const handle = await open(file, "r");
	try {
		for await (const line of lineRanges(file, handle, signal, matcher)) {
			yield {
				head: line.head,
				matches: line.matches,
				text: async () => (await rangeBytes(handle, line, signal)).toString("utf8"),
				textWithoutImages: async () =>
					stripBase64Spans(await rangeBytes(handle, line, signal)),
			};
		}
	} finally {
		await handle.close();
	}
}
