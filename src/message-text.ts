import { hash } from "node:crypto";
import { parseSkillBlock } from "@earendil-works/pi-coding-agent";
import {
	isRecord,
	optionalString,
	safeJsonStringify,
	unknownArray,
	type EntryLike,
	type JournalImage,
	type JournalMedia,
	type MediaKind,
	type MessageLike,
	type ReplyBlock,
	type ToolCallLike,
} from "./core-contracts.ts";
import { codePointBoundary } from "./text-boundaries.ts";

export { codePointBoundary, pageEnd } from "./text-boundaries.ts";

export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function isMediaPart(part: unknown): part is { readonly type: string } {
	if (!isRecord(part) || typeof part["type"] !== "string") {
		return false;
	}
	return part["type"] !== "text" && part["type"] !== "thinking" && part["type"] !== "toolCall";
}

const BLOB_REF = /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/u;
const MEDIA_ORDER: readonly MediaKind[] = ["image", "audio", "video", "document"];

function hasBlobRef(part: Readonly<Record<string, unknown>>): part is { readonly blobRef: string } {
	return (
		part["data"] === undefined &&
		typeof part["blobRef"] === "string" &&
		BLOB_REF.test(part["blobRef"])
	);
}
function hasMediaSource(
	part: Readonly<Record<string, unknown>>,
): part is { readonly source: { readonly kind: string } } {
	return (
		part["data"] === undefined &&
		isRecord(part["source"]) &&
		typeof part["source"]["kind"] === "string"
	);
}
function hasInlineOrBlob(part: Readonly<Record<string, unknown>>): boolean {
	return typeof part["data"] === "string" || hasBlobRef(part);
}
function hasMediaPayload(part: Readonly<Record<string, unknown>>): boolean {
	return hasInlineOrBlob(part) || hasMediaSource(part);
}
function isJournalImage(part: unknown): part is JournalImage {
	return (
		isRecord(part) &&
		part["type"] === "image" &&
		typeof part["mimeType"] === "string" &&
		hasInlineOrBlob(part)
	);
}
function isJournalMedia(part: unknown): part is JournalMedia {
	if (!isRecord(part) || typeof part["mimeType"] !== "string") {
		return false;
	}
	if (part["type"] === "image" || part["type"] === "audio") {
		return hasInlineOrBlob(part);
	}
	if (part["type"] === "video") {
		return hasMediaPayload(part);
	}
	return (
		part["type"] === "document" &&
		(part["filename"] === undefined || typeof part["filename"] === "string") &&
		hasMediaPayload(part)
	);
}
/** Archive JSONL can carry a content-addressed reference instead of the inline bytes. */
export function journalImages(content: unknown): JournalImage[] {
	return (unknownArray(content) ?? []).filter(isJournalImage);
}
/** Collect inline, blob-referenced, and source-backed media blocks for budgeting, search, and recovery. */
export function journalMedia(content: unknown): JournalMedia[] {
	const media: JournalMedia[] = [];
	for (const part of unknownArray(content) ?? []) {
		const normalized =
			isRecord(part) && part["type"] === "document" && part["filename"] === null
				? { ...part, filename: undefined }
				: part;
		if (isJournalMedia(normalized)) {
			media.push(normalized);
		}
	}
	return media;
}
function mediaLabel(part: JournalMedia): string {
	const mime = part.mimeType === "" ? "unknown type" : part.mimeType;
	if (part.type === "document" && part.filename !== undefined && part.filename !== "") {
		return `${part.filename} (${mime})`;
	}
	return mime;
}
function mediaCountLabel(kind: MediaKind, count: number): string {
	return kind === "audio" || count === 1 ? `${count} ${kind}` : `${count} ${kind}s`;
}
export function mediaSummary(media: readonly JournalMedia[]): string {
	if (media.length === 0) {
		return "";
	}
	const grouped = Map.groupBy(media, (part) => part.type);
	return MEDIA_ORDER.flatMap((kind) => {
		const items = grouped.get(kind);
		if (items === undefined || items.length === 0) {
			return [];
		}
		const labels = [...new Set(items.map(mediaLabel))].join(", ");
		return [`[${mediaCountLabel(kind, items.length)}: ${labels}]`];
	}).join(" ");
}
export function mediaRecoveryLine(media: readonly JournalMedia[], id: string): string {
	if (media.length === 0) {
		return "";
	}
	const images = media.filter((part) => part.type === "image");
	if (images.length === 0) {
		return `${mediaSummary(media)} (summary only)`;
	}
	const recover = `${mediaSummary(images)} — recover with history read id ${id}`;
	const other = media.filter((part) => part.type !== "image");
	return other.length === 0 ? recover : `${recover}; ${mediaSummary(other)} (summary only)`;
}
export function toolIdentity(name?: string, namespace?: string): string {
	const identity = name ?? "";
	return `${identity === "" ? "tool" : identity}${namespace === undefined ? "" : ` (namespace: ${safeJsonStringify(namespace)})`}`;
}
export function executionArgumentsText(call: ToolCallLike): string {
	const execution =
		call.executionArguments === undefined
			? ""
			: `\nExecution arguments: ${safeJsonStringify(call.executionArguments)}`;
	const error = call.argumentsError;
	return `${execution}${error === undefined || error === "" ? "" : `\nArguments error: ${error}`}`;
}
function toolCallOf(part: unknown): ToolCallLike | undefined {
	if (!isRecord(part) || part["type"] !== "toolCall") {
		return undefined;
	}
	const argumentsError = optionalString(part["argumentsError"]);
	return {
		type: "toolCall",
		id: optionalString(part["id"]),
		name: optionalString(part["name"]),
		namespace: optionalString(part["namespace"]),
		arguments: part["arguments"],
		executionArguments: part["executionArguments"],
		...(argumentsError === undefined ? {} : { argumentsError }),
		async: part["async"] === true,
	};
}
export function toolCalls(content: unknown): ToolCallLike[] {
	const parts = unknownArray(content);
	const calls: ToolCallLike[] = [];
	if (parts === undefined) {
		return calls;
	}
	for (const part of parts) {
		const call = toolCallOf(part);
		if (call !== undefined) {
			calls.push(call);
		}
	}
	return calls;
}
export function nestedToolCalls(value: unknown): readonly unknown[] | undefined {
	return isRecord(value) ? unknownArray(value["calls"]) : undefined;
}
export function nestedResultCalls(message: MessageLike): readonly unknown[] | undefined {
	const details = isRecord(message.details) ? message.details : undefined;
	return (
		nestedToolCalls(message.nestedCalls) ??
		unknownArray(details?.["calls"]) ??
		nestedToolCalls(details?.["nestedCalls"])
	);
}
export function backgroundCodemodeCalls(entry: EntryLike): readonly unknown[] | undefined {
	if (entry.type !== "custom_message" || entry.customType !== "codemode-background") {
		return undefined;
	}
	const { details } = entry;
	return isRecord(details) ? nestedToolCalls(details["nestedCalls"]) : undefined;
}
function blockText(part: unknown): string {
	if (!isRecord(part)) {
		return "";
	}
	if (part["type"] === "text") {
		return optionalString(part["text"]) ?? "";
	}
	if (part["type"] === "thinking") {
		return optionalString(part["thinking"]) ?? "";
	}
	const call = toolCallOf(part);
	if (call === undefined) {
		return "";
	}
	return `${toolIdentity(call.name, call.namespace)} ${safeJsonStringify(call.arguments ?? {})}${call.id === undefined ? "" : `\nCall ID: ${call.id}`}${executionArgumentsText(call)}`;
}
export function contentTextParts(content: unknown): readonly string[] {
	if (typeof content === "string") {
		return content === "" ? [] : [content];
	}
	const parts: string[] = [];
	for (const part of unknownArray(content) ?? []) {
		const text = blockText(part);
		if (text !== "") {
			parts.push(text);
		}
	}
	return parts;
}
export function contentText(content: unknown): string {
	return typeof content === "string" ? content : contentTextParts(content).join("\n");
}
export type SkillInvocation = { name: string; start: number; argsStart: number; end: number };
/** Pi restores queued prompts joined by blank lines. Only look for another command
 * in the caller's trailing text, never in examples inside the parsed guide. */
export function skillInvocations(text: string): SkillInvocation[] {
	const skills: SkillInvocation[] = [];
	const end = text.trimEnd().length;
	let start = 0;
	while (start < end) {
		const skill = text.startsWith("<skill ", start)
			? parseSkillBlock(text.slice(start, end))
			: null;
		if (skill !== null) {
			const previous = skills.at(-1);
			if (previous !== undefined) {
				previous.end = start;
			}
			const argsStart = end - (skill.userMessage?.length ?? 0);
			skills.push({ name: skill.name, start, argsStart, end });
			start = argsStart - 2;
		}
		const next = text.indexOf("\n\n<skill ", start);
		if (next === -1) {
			break;
		}
		start = next + 2;
	}
	return skills;
}
/** Keep owner words and quoted context separate, using matching numbers for sequential replies. */
export function replyContent(block: ReplyBlock): {
	text: string;
	quote: string | readonly string[];
} {
	if (block.parts === undefined) {
		return { text: block.reply, quote: block.quote };
	}
	const quote: string[] = [];
	const replies = block.parts.map((part) => {
		if (part.quote === null) {
			return part.reply;
		}
		quote.push(part.quote);
		const text = part.reply.trim();
		return `[${quote.length}] ${text === "" ? "(no reply text)" : text}`;
	});
	return { text: replies.join("\n"), quote };
}
export function textOf(message: MessageLike): string {
	const text = contentText(message.content);
	if (message.role !== "system" || !isRecord(message.sections)) {
		return text;
	}
	return [text, ...Object.values(message.sections)]
		.filter((section) => typeof section === "string" && section.trim() !== "")
		.join("\n\n");
}
export function assistantFailure(message: MessageLike): string {
	if (message.role !== "assistant") {
		return "";
	}
	const error = message.errorMessage ?? "";
	const reason = message.stopReason?.trim();
	if (reason !== "error" && reason !== "aborted" && error === "") {
		return "";
	}
	return `[${reason === undefined || reason === "" ? "error" : reason}]${error === "" ? "" : ` ${error}`}`;
}
export const RECOVERY_TOOLS = ["history", "notes", "new_context"] as const;
export function isRecoveryTool(name: unknown, namespace?: unknown): boolean {
	return namespace === undefined && RECOVERY_TOOLS.some((tool) => tool === name);
}
export function isRecoveryCall(part: unknown): boolean {
	const block = toolCallOf(part);
	return block !== undefined && isRecoveryTool(block.name, block.namespace);
}
/** Archive locators use ten base64url characters of SHA-256. */
export function shortKey(text: string): string {
	return hash("sha256", text, "base64url").slice(0, 10);
}
/** Genuine subagent runs carry a provenance tag because their input came from a parent agent. */
export function sourceTag(subagent: boolean): string {
	return subagent ? " [subagent]" : "";
}
export function excerptAround(text: string, index: number, before: number, length: number): string {
	const start = codePointBoundary(text, Math.max(0, index - before));
	const end = codePointBoundary(text, Math.min(text.length, start + length));
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
export function excerpt(text: string, limit: number): string {
	if (text.length <= limit) {
		return text;
	}
	const marker = "\n… middle omitted …\n";
	if (limit <= marker.length) {
		return limit < 1 ? "" : `${text.slice(0, codePointBoundary(text, limit - 1))}…`;
	}
	const head = Math.floor((limit - marker.length) / 2);
	const tail = text.length - (limit - marker.length - head);
	const start = codePointBoundary(text, tail) === tail ? tail : tail + 1;
	return `${text.slice(0, codePointBoundary(text, head))}${marker}${text.slice(start)}`;
}
export function boundedBlock(header: string, text: string, limit: number): string {
	const textLimit = Math.max(0, limit - header.length - 1);
	return textLimit > 0 ? `${header}\n${excerpt(text, textLimit)}` : header;
}
