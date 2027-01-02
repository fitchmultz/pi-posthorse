import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { pageCapacity } from "./budget.ts";
import {
	ESTIMATED_IMAGE_CHARS,
	MAX_PAGE_CHARS,
	MIN_PAGE_CHARS,
	PAGE_MARGIN_TOKENS,
	formatCount,
} from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import { codePointBoundary, excerpt, pageEnd } from "./message-text.ts";
import {
	skippedNotesNotice,
	textResult,
	type PageRange,
	type PosthorseDisplay,
	type TextResult,
} from "./ui/display.ts";

/** What else the page carries: images share the budget, and the header comes out of the body. */
type PageRequest = {
	readonly imageCount?: number;
	readonly headerChars?: number;
};
type NotesPage = {
	readonly notices: readonly string[];
	readonly maxRows: number;
	readonly offset: number;
	readonly empty: string;
	/** A diagnostic below the results, outside their paging offsets. */
	readonly suffix?: string;
	/** Rows stop before the last match, so their joined length is only a lower bound. */
	readonly more?: boolean;
} & (
	| {
			readonly kind: "notes-list";
			readonly header: string;
			/** Absolute position of the first formatted row and length of the entire listing. */
			readonly window: (chars: number) => {
				readonly start: number;
				readonly total: number;
				readonly rows: readonly string[];
			};
	  }
	| {
			readonly kind: "notes-search";
			readonly skipped: number;
			readonly rows: readonly string[];
			readonly truncated?: boolean;
			readonly offsetLimit?: number;
	  }
);
export type PageAccess = {
	/** Build synchronously, reconciling and reserving model-turn budget when present. */
	readonly deliver: (
		ctx: PolicyContext,
		request: PageRequest,
		build: (chars: number) => TextResult,
	) => TextResult;
	readonly error: (ctx: PolicyContext, message: string) => never;
	readonly notes: (ctx: PolicyContext, page: NotesPage) => TextResult;
};
/**
 * Reservations start as estimates. A settle marks that native usage was read, and from then on the
 * number is what Pi has not counted yet: each new reading absorbs the reservations it covers.
 */
type PageAccounting =
	| { readonly kind: "estimated"; readonly tokens: number }
	| { readonly kind: "pending"; readonly baseline: number | null; readonly tokens: number };
const NO_RESERVATIONS: PageAccounting = { kind: "estimated", tokens: 0 };

function reconcile(accounting: PageAccounting, usage: number | null | undefined): PageAccounting {
	const baseline = typeof usage === "number" && Number.isFinite(usage) ? usage : null;
	// Native usage may already include serial results, but not parallel siblings.
	const counted =
		accounting.kind === "pending" &&
		baseline !== null &&
		accounting.baseline !== null &&
		Number.isFinite(accounting.baseline)
			? Math.max(0, baseline - accounting.baseline)
			: 0;
	const tokens = Number.isFinite(accounting.tokens)
		? Math.max(0, accounting.tokens - counted)
		: 0;
	return { kind: "pending", baseline, tokens };
}
function withTokens(accounting: PageAccounting, tokens: number): PageAccounting {
	return accounting.kind === "estimated"
		? { kind: "estimated", tokens }
		: { kind: "pending", baseline: accounting.baseline, tokens };
}
/** Shared by note and history tools. Reservations precede delivery and reset at a turn boundary. */
export class PageReservations {
	private accounting: PageAccounting = NO_RESERVATIONS;
	private readonly toolTokens: () => number;
	constructor(toolTokens: () => number) {
		this.toolTokens = toolTokens;
	}
	reset(): void {
		this.accounting = NO_RESERVATIONS;
	}
	/**
	 * Body characters for the next page. Near the rollover line pages shrink to MIN_PAGE_CHARS
	 * instead of refusing, so reading keeps making progress; Pi's rollover handles the overshoot.
	 */
	private size(ctx: PolicyContext, request: PageRequest): number {
		const reserved = this.settle(ctx);
		const remaining = pageCapacity(ctx, this.toolTokens) - reserved;
		const budget = Math.min(
			MAX_PAGE_CHARS,
			Math.max(0, remaining - PAGE_MARGIN_TOKENS) * 4 -
				(request.imageCount ?? 0) * ESTIMATED_IMAGE_CHARS,
		);
		return Math.max(MIN_PAGE_CHARS, budget - (request.headerChars ?? 0));
	}
	private settle(ctx: PolicyContext): number {
		// Independent tool-host calls never contribute to a shared local model turn.
		if (ctx.toolHostOnly === true) {
			return 0;
		}
		this.accounting = reconcile(this.accounting, ctx.getContextUsage()?.tokens);
		return this.accounting.tokens;
	}
	private reserve(ctx: PolicyContext, content: TextResult["content"] | string): void {
		if (ctx.toolHostOnly === true) {
			return;
		}
		this.accounting = withTokens(
			this.accounting,
			this.accounting.tokens + estimateTokens({ role: "user", content, timestamp: 0 }),
		);
	}
	deliver(
		ctx: PolicyContext,
		request: PageRequest,
		build: (chars: number) => TextResult,
	): TextResult {
		const result = build(this.size(ctx, request));
		this.reserve(ctx, result.content);
		return result;
	}
	error(ctx: PolicyContext, message: string): never {
		this.settle(ctx);
		this.reserve(ctx, message);
		throw new Error(message);
	}
	notes(ctx: PolicyContext, page: NotesPage): TextResult {
		const { header, diagnostics, skipped } = notesHeader(page);
		const suffix = page.suffix === undefined || page.suffix === "" ? "" : `\n${page.suffix}`;
		return this.deliver(ctx, { headerChars: header.length + suffix.length }, (chars) =>
			renderNotesPage(page, header, diagnostics, skipped, chars, suffix),
		);
	}
}
function notesDiagnostics(page: NotesPage, skipped: number | undefined): string {
	const notice = skipped === undefined ? "" : `${skippedNotesNotice(skipped)}\n`;
	return notice + discoveryHeader(page.notices);
}
function notesHeader(page: NotesPage): {
	readonly header: string;
	readonly diagnostics: string;
	readonly skipped: number | undefined;
} {
	const skipped = page.kind === "notes-search" && page.skipped > 0 ? page.skipped : undefined;
	const prefix = page.kind === "notes-list" ? page.header : "";
	const diagnostics = notesDiagnostics(page, skipped);
	return { header: prefix + diagnostics, diagnostics, skipped };
}
function notesDetails(
	page: NotesPage,
	headerLength: number,
	skipped: number | undefined,
	count: number,
	range: PageRange,
	more?: boolean,
): PosthorseDisplay {
	return {
		kind: page.kind,
		count,
		headerLength,
		page: range,
		...(page.suffix === undefined || page.suffix === ""
			? {}
			: { noticeLength: page.suffix.length + 1 }),
		...(more === true ? { more: true } : {}),
		...(page.kind === "notes-search" && page.truncated === true ? { truncated: true } : {}),
		...(skipped === undefined ? {} : { skipped }),
		...(page.notices.length > 0 ? { warningCount: page.notices.length } : {}),
	};
}
function notesPastEnd(
	page: NotesPage,
	total: number,
	diagnostics: string,
	suffix: string,
): TextResult {
	const notice = notesTruncatedNotice(page);
	const message =
		notice === ""
			? `Offset ${page.offset} is at or past the end (${total} chars); no more entries. Restart with offset 0.`
			: notice.trimStart();
	return textResult(diagnostics + message + suffix);
}
function notesTruncatedNotice(page: NotesPage): string {
	if (page.kind !== "notes-search" || page.truncated !== true || page.offsetLimit === undefined) {
		return "";
	}
	return `\n[Search truncated at offset ${formatCount(page.offsetLimit)}; refine the query to see more matches.]`;
}
function notesFooter(offset: number, end: number, total: number, more: boolean): string {
	return `\n[chars ${offset}-${end}${more ? "; more matches follow" : ` of ${total}`}; continue with offset ${end}]`;
}
function notesBodyEnd(
	text: string,
	local: number,
	chars: number,
	edges: {
		readonly base: number;
		readonly rangeEnd: number;
		readonly total: number;
		readonly footerLength: number;
		readonly noticeLength: number;
	},
): number {
	let reserve = 0;
	if (edges.base + edges.rangeEnd < edges.total) {
		reserve = Math.max(edges.footerLength, edges.noticeLength);
	} else if (edges.noticeLength > 0) {
		reserve = edges.noticeLength;
	}
	const requested =
		reserve > 0 ? Math.min(edges.rangeEnd, local + chars - reserve) : edges.rangeEnd;
	return edges.base + pageEnd(text, local, requested);
}
function emptyNotesPage(
	page: NotesPage,
	header: string,
	diagnostics: string,
	skipped: number | undefined,
	suffix: string,
): TextResult {
	if (page.offset > 0) {
		return notesPastEnd(page, 0, diagnostics, suffix);
	}
	return textResult(
		header + page.empty + suffix,
		[],
		notesDetails(page, header.length, skipped, 0, { offset: 0, end: 0, total: 0 }),
	);
}
function renderNotesPage(
	page: NotesPage,
	header: string,
	diagnostics: string,
	skipped: number | undefined,
	chars: number,
	suffix: string,
): TextResult {
	const window =
		page.kind === "notes-list" ? page.window(chars) : { rows: page.rows, start: 0, total: 0 };
	const empty = page.kind === "notes-list" ? window.total === 0 : window.rows.length === 0;
	if (empty) {
		return emptyNotesPage(page, header, diagnostics, skipped, suffix);
	}
	if (page.kind === "notes-list" && window.rows.length === 0) {
		return notesPastEnd(page, window.total, diagnostics, suffix);
	}
	const text = window.rows.join("\n");
	const total = window.total === 0 ? text.length : window.total;
	const base = window.start;
	const local = codePointBoundary(text, page.offset - base);
	const offset = base + local;
	if (offset > 0 && offset >= total) {
		return notesPastEnd(page, total, diagnostics, suffix);
	}
	const notice = notesTruncatedNotice(page);
	const more = page.more === true;
	const footer = (end: number) => notesFooter(offset, end, total, more);
	const range = notesRange(window.rows, {
		offset: local,
		end: Math.min(text.length, local + chars),
		maxRows: page.maxRows,
	});
	const end = notesBodyEnd(text, local, chars, {
		base,
		rangeEnd: range.end,
		total,
		footerLength: footer(total).length,
		noticeLength: notice.length,
	});
	const continues = end < total;
	const tail = continues ? footer(end) : notice;
	const truncated = page.kind === "notes-search" && page.truncated === true;
	const displayMore = more && (!truncated || continues);
	const count = range.starts.filter((start) => base + start < end).length;
	return textResult(
		header + text.slice(local, end - base) + suffix + tail,
		[],
		notesDetails(page, header.length, skipped, count, { offset, end, total }, displayMore),
	);
}
/** Warnings repeat outside the row offsets, so keep their cost bounded even near rollover. */
function discoveryHeader(notices: readonly string[]): string {
	let header = "";
	for (const [index, notice] of notices.entries()) {
		if (index > 0 && header.length + notice.length > MIN_PAGE_CHARS) {
			return `${header}[Additional discovery warnings omitted: ${notices.length - index}.]\n`;
		}
		header += `${excerpt(notice, MIN_PAGE_CHARS)}\n`;
	}
	return header;
}
function notesRange(
	rows: readonly string[],
	range: { readonly offset: number; readonly end: number; readonly maxRows: number },
): { end: number; starts: number[] } {
	let end = range.end;
	let start = 0;
	const starts: number[] = [];
	for (const row of rows) {
		if (start >= end) {
			break;
		}
		if (start + row.length > range.offset) {
			starts.push(start);
		}
		start += row.length + 1;
		if (starts.length === range.maxRows) {
			end = Math.min(end, start - 1);
			break;
		}
	}
	return { end, starts };
}
