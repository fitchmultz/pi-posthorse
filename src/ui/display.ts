import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { formatCount, type ImageLike, type Immutable } from "../core-contracts.ts";

const nonNegativeInteger = Type.Integer({ minimum: 0 });
const nonNegativeNumber = Type.Number({ minimum: 0 });
const positiveNumber = Type.Number({ exclusiveMinimum: 0 });
const pageRangeSchema = Type.Object({
	offset: nonNegativeInteger,
	end: nonNegativeInteger,
	total: nonNegativeInteger,
});
const historySpanSchema = Type.Object({
	headerLength: nonNegativeInteger,
	length: nonNegativeInteger,
});
const usageSchema = Type.Object({
	tokens: Type.Union([nonNegativeNumber, Type.Null()]),
	contextWindow: positiveNumber,
	percent: Type.Union([nonNegativeNumber, Type.Null()]),
});
/** The saved-result contract: one schema decides which display facts a renderer may trust. */
export const displaySchema = Type.Union([
	Type.Object({
		kind: Type.Literal("context"),
		usage: Type.Optional(usageSchema),
		rollover: Type.Optional(Type.Enum(["enabled", "disabled", "unsupported"])),
		rolloverAt: Type.Optional(nonNegativeNumber),
	}),
	Type.Object({
		kind: Type.Enum(["notes-list", "notes-search"]),
		count: nonNegativeInteger,
		warningCount: Type.Optional(nonNegativeInteger),
		skipped: Type.Optional(nonNegativeInteger),
		headerLength: Type.Optional(nonNegativeInteger),
		noticeLength: Type.Optional(nonNegativeInteger),
		page: Type.Optional(pageRangeSchema),
		more: Type.Optional(Type.Boolean()),
		truncated: Type.Optional(Type.Boolean()),
	}),
	Type.Object({
		...pageRangeSchema.properties,
		kind: Type.Literal("note-read"),
		headerLength: Type.Optional(nonNegativeInteger),
		readOnly: Type.Optional(Type.Boolean()),
	}),
	Type.Object({
		kind: Type.Enum(["note-write", "note-append"]),
		replayed: Type.Optional(Type.Boolean()),
	}),
	Type.Object({ kind: Type.Literal("new-context") }),
	Type.Object({
		kind: Type.Literal("history-search"),
		entries: Type.Array(historySpanSchema),
		footerLength: Type.Optional(nonNegativeInteger),
		more: Type.Optional(Type.Boolean()),
		skipped: Type.Optional(nonNegativeInteger),
	}),
	Type.Object({
		...pageRangeSchema.properties,
		kind: Type.Literal("history-read"),
		headerLength: nonNegativeInteger,
		footerLength: Type.Optional(nonNegativeInteger),
		imageOffset: Type.Optional(nonNegativeInteger),
		imageEnd: Type.Optional(nonNegativeInteger),
		imageTotal: Type.Optional(nonNegativeInteger),
	}),
]);

export type PageRange = Immutable<Static<typeof pageRangeSchema>>;
type HistorySpan = Immutable<Static<typeof historySpanSchema>>;
/** Display-only facts and offsets into content, never a second copy of a note or history page. */
export type PosthorseDisplay = Immutable<Static<typeof displaySchema>>;
type HistoryReadDisplay = Extract<PosthorseDisplay, { readonly kind: "history-read" }>;
export type TextResult = {
	content: Array<
		{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
	>;
	details: PosthorseDisplay | undefined;
};

export function textResult(
	text: string,
	images: readonly ImageLike[] = [],
	display?: PosthorseDisplay,
): TextResult {
	return { content: [{ type: "text", text }, ...images], details: display };
}

/** Saved sessions and streamed tool results can predate the display contract. */
export function displayOf(value: unknown): PosthorseDisplay | undefined {
	if (!Check(displaySchema, value)) {
		return undefined;
	}
	switch (value.kind) {
		case "note-read":
			return validPageRange(value) ? value : undefined;
		case "notes-list":
		case "notes-search":
			return value.page === undefined || validPageRange(value.page) ? value : undefined;
		case "history-read":
			return validHistoryReadRanges(value) ? value : undefined;
		case "context":
		case "history-search":
		case "new-context":
		case "note-append":
		case "note-write":
			return value;
	}
}

function validPageRange({ offset, end, total }: PageRange): boolean {
	return offset <= end && end <= total;
}

function validHistoryReadRanges(display: HistoryReadDisplay): boolean {
	const { imageOffset = 0, imageEnd, imageTotal } = display;
	return (
		validPageRange(display) &&
		(imageTotal === undefined || imageOffset <= imageTotal) &&
		(imageEnd === undefined ||
			(imageOffset <= imageEnd && (imageTotal === undefined || imageEnd <= imageTotal)))
	);
}

export interface HistorySection {
	readonly body: string;
	readonly header: string;
}

function spansOf(
	bodyLength: number,
	display: PosthorseDisplay | undefined,
): readonly HistorySpan[] | undefined {
	if (display?.kind === "history-search") {
		return display.entries;
	}
	if (display?.kind === "history-read") {
		return [{ headerLength: display.headerLength, length: bodyLength }];
	}
	return undefined;
}

export function historySections(
	raw: string,
	display: PosthorseDisplay | undefined,
): readonly HistorySection[] | undefined {
	const footerLength =
		display?.kind === "history-search" || display?.kind === "history-read"
			? (display.footerLength ?? 0)
			: 0;
	if (!validLength(footerLength, raw.length)) {
		return undefined;
	}
	const bodyLength = raw.length - footerLength;
	const spans = spansOf(bodyLength, display);
	if (spans === undefined || spans.length === 0) {
		return undefined;
	}
	let start = 0;
	const sections: HistorySection[] = [];
	for (const [index, span] of spans.entries()) {
		if (!validSpan(span, start, bodyLength)) {
			return undefined;
		}
		const end = start + span.length;
		if (index + 1 < spans.length && raw[end] !== "\n") {
			return undefined;
		}
		sections.push({
			header: raw.slice(start, start + span.headerLength).trimEnd(),
			body: raw.slice(start + span.headerLength, end),
		});
		start = end + 1;
	}
	return start === bodyLength + 1 ? sections : undefined;
}

function validLength(length: number, rawLength: number): boolean {
	return Number.isInteger(length) && length >= 0 && length <= rawLength;
}

function validSpan(span: HistorySpan, start: number, bodyLength: number): boolean {
	return (
		Number.isInteger(span.headerLength) &&
		Number.isInteger(span.length) &&
		span.headerLength >= 0 &&
		span.headerLength <= span.length &&
		start + span.length <= bodyLength
	);
}

export interface SummaryLine {
	readonly text: string;
	readonly priority?: boolean;
}

interface DisplaySummary {
	readonly lines: readonly SummaryLine[];
	readonly coversAttachments?: boolean;
}

interface SummaryContext {
	readonly toolName?: string;
	readonly args?: Readonly<Record<string, unknown>>;
	readonly validSections?: boolean;
	readonly raw?: string;
	readonly imageCount?: number;
	readonly showImages?: boolean;
}

const READ_ONLY_REFERENCE: SummaryLine = { text: "Read-only reference", priority: true };

export interface NotePreview {
	readonly body: string;
	readonly trimmed: boolean;
}

function noteBodyEnd(
	raw: string,
	headerAndNoticeLength: number,
	start: number,
	range: PageRange | undefined,
	truncated: boolean,
): number {
	if (range === undefined) {
		return raw.length;
	}
	const bodyLength = range.end - range.offset;
	const candidate = headerAndNoticeLength + bodyLength;
	if (
		!Number.isInteger(bodyLength) ||
		bodyLength < 0 ||
		candidate < start ||
		candidate > raw.length
	) {
		return raw.length;
	}
	if (range.end < range.total) {
		return raw.startsWith("\n[chars ", candidate) ? candidate : raw.length;
	}
	if (truncated && raw.startsWith("\n[Search truncated at offset ", candidate)) {
		return candidate;
	}
	return raw.length;
}

function validNoteHeader(raw: string, headerLength: number | undefined): headerLength is number {
	return (
		headerLength !== undefined &&
		validLength(headerLength, raw.length) &&
		(headerLength === 0 || raw[headerLength - 1] === "\n")
	);
}

export function notePreview(
	raw: string,
	display: PosthorseDisplay | undefined,
): NotePreview | undefined {
	if (
		display === undefined ||
		(display.kind !== "note-read" &&
			display.kind !== "notes-list" &&
			display.kind !== "notes-search")
	) {
		return undefined;
	}
	const rawHeader = display.headerLength;
	if (!validNoteHeader(raw, rawHeader)) {
		return { body: raw, trimmed: false };
	}
	const stripHeader =
		display.kind !== "notes-search" ||
		Math.max(display.warningCount ?? 0, display.skipped ?? 0) > 0;
	const start = stripHeader ? rawHeader : 0;
	const range = display.kind === "note-read" ? display : display.page;
	const truncated = display.kind === "notes-search" && display.truncated === true;
	const noticeLength = display.kind === "note-read" ? 0 : (display.noticeLength ?? 0);
	const end = noteBodyEnd(raw, rawHeader + noticeLength, start, range, truncated);
	return { body: raw.slice(start, end), trimmed: start > 0 || end < raw.length };
}

function pageLines(page: PageRange, more = false, truncated = false): readonly SummaryLine[] {
	if (page.offset === 0 && page.end === page.total && !more && !truncated) {
		return [
			{
				text: `${formatCount(page.total)} ${page.total === 1 ? "char" : "chars"} · complete`,
			},
		];
	}
	const range = `Chars ${formatCount(page.offset)}–${formatCount(page.end)} of ${formatCount(page.total)}${more ? "+" : ""}`;
	if (page.end < page.total) {
		return [{ text: range }, { text: `Next offset ${formatCount(page.end)}`, priority: true }];
	}
	if (truncated) {
		return [{ text: `${range} · truncated; refine query`, priority: true }];
	}
	if (more) {
		return [{ text: range }, { text: `Next offset ${formatCount(page.end)}`, priority: true }];
	}
	return [{ text: `${range} · final page` }];
}

function contextSummary(
	display: Extract<PosthorseDisplay, { readonly kind: "context" }>,
): readonly SummaryLine[] {
	const usage = display.usage;
	if (usage === undefined || usage.tokens === null) {
		return [{ text: "Context usage unknown" }];
	}
	const configured = `≈${formatCount(Math.max(0, usage.contextWindow - usage.tokens))} tokens to configured context limit`;
	const rollover =
		display.rollover === "enabled" && display.rolloverAt !== undefined
			? `≈${formatCount(Math.max(0, display.rolloverAt - usage.tokens))} tokens to rollover`
			: `Automatic rollover ${display.rollover ?? "unknown"}`;
	const used = `≈${formatCount(usage.tokens)} / ${formatCount(usage.contextWindow)} used${usage.percent === null ? "" : ` (≈${Math.round(usage.percent)}%)`}`;
	return [{ text: rollover }, { text: configured }, { text: used }];
}

function historyReadSummary(
	display: HistoryReadDisplay,
	imageCount: number,
	showImages: boolean,
): DisplaySummary {
	if (!validHistoryReadRanges(display)) {
		return { lines: [] };
	}
	const { imageTotal, imageEnd } = display;
	const imageStart = display.imageOffset ?? 0;
	const imagesRemain =
		imageTotal !== undefined &&
		imageTotal > 0 &&
		imageEnd !== undefined &&
		imageEnd < imageTotal;
	const complete = display.end >= display.total && !imagesRemain;
	const lines: SummaryLine[] = [{ text: historyCharsLine(display, complete) }];
	let coversAttachments = false;
	if (
		imageTotal !== undefined &&
		imageTotal > 0 &&
		imageEnd !== undefined &&
		imageEnd > imageStart
	) {
		const hidden = imageCount > 0 && !showImages ? " (hidden)" : "";
		lines.push({
			text: `Images ${formatCount(imageStart + 1)}–${formatCount(imageEnd)} of ${formatCount(imageTotal)}${hidden}`,
			priority: true,
		});
		coversAttachments = imageCount > 0;
	}
	if (!complete) {
		lines.push({ text: `Next offset ${formatCount(display.end)}`, priority: true });
		if (imagesRemain) {
			lines.push({ text: `Image offset ${formatCount(imageEnd)}`, priority: true });
		}
	}
	return { lines, coversAttachments };
}

function historyCharsLine(display: HistoryReadDisplay, complete: boolean): string {
	if (display.total === 0) {
		return (display.imageTotal ?? 0) > 0 ? "No text" : "Empty entry";
	}
	if (display.offset === 0 && display.end === display.total) {
		return complete
			? `${formatCount(display.total)} ${display.total === 1 ? "char" : "chars"} · complete`
			: `Chars 0–${formatCount(display.total)} of ${formatCount(display.total)}`;
	}
	return `Chars ${formatCount(display.offset)}–${formatCount(display.end)} of ${formatCount(display.total)}${complete ? " · final page" : ""}`;
}

function historySearchSummary(
	display: Extract<PosthorseDisplay, { readonly kind: "history-search" }>,
	all: boolean,
	validSections: boolean,
): readonly SummaryLine[] {
	if (display.entries.length > 0 && !validSections) {
		return [];
	}
	const skipped = display.skipped ?? 0;
	const more = display.more ?? (display.footerLength ?? 0) > 0;
	const matches =
		display.entries.length > 0
			? `${formatCount(display.entries.length)} ${display.entries.length === 1 ? "match" : "matches"}`
			: "No matches";
	const lines: SummaryLine[] = [
		{
			text: `${matches} · ${all ? "all sessions" : "current branch"}${skipped > 0 ? ` · ${formatCount(skipped)} in context skipped` : ""}`,
		},
	];
	if (more) {
		lines.push({ text: "More results; continue with cursor", priority: true });
	}
	return lines;
}

export function skippedNotesNotice(skipped: number): string {
	return `[Not searched: ${skipped} note${skipped === 1 ? "" : "s"} over 1 MiB.]`;
}

type NotesDisplay = Extract<PosthorseDisplay, { readonly kind: "notes-list" | "notes-search" }>;

function notesPageLines({ page, more, truncated }: NotesDisplay): readonly SummaryLine[] {
	return page !== undefined &&
		page.total > 0 &&
		(page.offset > 0 || page.end < page.total || more === true || truncated === true)
		? pageLines(page, more, truncated)
		: [];
}

function notesSummary(display: NotesDisplay): readonly SummaryLine[] {
	const { count, warningCount = 0, skipped = 0, page } = display;
	const warning =
		warningCount > 0
			? ` · ${formatCount(warningCount)} warning${warningCount === 1 ? "" : "s"}`
			: "";
	const list = display.kind === "notes-list";
	const [singular, plural] = list ? ["note", "notes"] : ["match", "matches"];
	const heading =
		count === 0 && (page?.total ?? 0) === 0
			? `${list ? "No notes yet" : "No matches"}${warning}`
			: `${formatCount(count)} ${count === 1 ? singular : plural} returned${warning}`;
	const lines: SummaryLine[] = [{ text: heading }];
	if (skipped > 0) {
		lines.push({ text: skippedNotesNotice(skipped) });
	}
	return [...lines, ...notesPageLines(display)];
}

function isReadOnlyNote(
	display: Extract<PosthorseDisplay, { readonly kind: "note-read" }>,
	raw: string | undefined,
): boolean {
	if (display.readOnly !== undefined) {
		return display.readOnly;
	}
	if (raw === undefined) {
		return false;
	}
	const headerLength = display.headerLength ?? 0;
	const header = headerLength > 0 ? raw.slice(0, headerLength) : raw;
	return header.startsWith("Read-only live reference:");
}

function noteReadSummary(
	display: Extract<PosthorseDisplay, { readonly kind: "note-read" }>,
	raw: string | undefined,
): readonly SummaryLine[] {
	const lines = display.total === 0 ? [{ text: "Empty note" }] : pageLines(display);
	return isReadOnlyNote(display, raw) ? [READ_ONLY_REFERENCE, ...lines] : lines;
}

export function displaySummary(
	display: PosthorseDisplay | undefined,
	context: SummaryContext = {},
): DisplaySummary {
	const args = context.args ?? {};
	switch (display?.kind) {
		case "context":
			return { lines: contextSummary(display) };
		case "notes-list":
		case "notes-search":
			return { lines: notesSummary(display) };
		case "note-read":
			return { lines: noteReadSummary(display, context.raw) };
		case "note-write":
		case "note-append": {
			const write = args["content"] === "" ? "Cleared note" : "Saved note";
			const action = display.kind === "note-write" ? write : "Appended to note";
			return {
				lines: [{ text: `${action}${display.replayed === true ? " (replayed)" : ""}` }],
			};
		}
		case "history-search":
			return {
				lines: historySearchSummary(
					display,
					args["all"] === true,
					context.validSections === true,
				),
			};
		case "history-read":
			return historyReadSummary(display, context.imageCount ?? 0, context.showImages ?? true);
		case "new-context":
			return {
				lines: [
					{ text: "Requested after foreground tools succeed." },
					{ text: "Background work continues." },
				],
			};
		case undefined:
			return {
				lines:
					context.toolName === "notes" &&
					args["op"] === "read" &&
					context.raw?.startsWith("Read-only live reference:") === true
						? [READ_ONLY_REFERENCE]
						: [],
			};
	}
}

export function summaryOnly(display: PosthorseDisplay | undefined): boolean {
	switch (display?.kind) {
		case "context":
		case "new-context":
		case "note-write":
		case "note-append":
			return true;
		case "notes-list":
		case "notes-search":
			return display.count === 0 && (display.noticeLength ?? 0) === 0;
		case "note-read":
			return display.total === 0;
		case "history-search":
			return display.entries.length === 0;
		case "history-read":
		case undefined:
			return false;
	}
}
