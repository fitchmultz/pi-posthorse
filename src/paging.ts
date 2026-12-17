import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { pageCapacity } from "./budget.ts";
import {
	ESTIMATED_IMAGE_CHARS,
	MAX_PAGE_CHARS,
	MIN_PAGE_CHARS,
	PAGE_MARGIN_TOKENS,
	type PolicyContext,
} from "./contracts.ts";
import { codePointBoundary, excerpt, pageEnd } from "./message-text.ts";
import { skippedNotesNotice, textResult, type TextResult } from "./ui/display.ts";

/** What else the page carries: images share the budget, and the header comes out of the body. */
export type PageRequest = {
	readonly imageCount?: number;
	readonly headerChars?: number;
};
export type NotesPage = {
	readonly notices: readonly string[];
	readonly maxRows: number;
	readonly offset: number;
	readonly empty: string;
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
	| { readonly kind: "notes-search"; readonly skipped: number; readonly rows: readonly string[] }
);
export type PageAccess = {
	/** Reconcile, build synchronously, and reserve before another page can be admitted. */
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
	const baseline = usage ?? null;
	// Native usage may already include serial results, but not parallel siblings.
	const counted =
		accounting.kind === "pending" &&
		typeof baseline === "number" &&
		typeof accounting.baseline === "number"
			? Math.max(0, baseline - accounting.baseline)
			: 0;
	return { kind: "pending", baseline, tokens: Math.max(0, accounting.tokens - counted) };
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
		this.settle(ctx);
		const remaining = pageCapacity(ctx, this.toolTokens) - this.accounting.tokens;
		const budget = Math.min(
			MAX_PAGE_CHARS,
			Math.max(0, remaining - PAGE_MARGIN_TOKENS) * 4 -
				(request.imageCount ?? 0) * ESTIMATED_IMAGE_CHARS,
		);
		return Math.max(MIN_PAGE_CHARS, budget - (request.headerChars ?? 0));
	}
	private settle(ctx: PolicyContext): void {
		this.accounting = reconcile(this.accounting, ctx.getContextUsage()?.tokens);
	}
	private reserve(content: TextResult["content"] | string): void {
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
		this.reserve(result.content);
		return result;
	}
	error(ctx: PolicyContext, message: string): never {
		this.settle(ctx);
		this.reserve(message);
		throw new Error(message);
	}
	notes(ctx: PolicyContext, page: NotesPage): TextResult {
		const { notices, kind, more } = page;
		const skipped = kind === "notes-search" && page.skipped > 0 ? page.skipped : undefined;
		const prefix = kind === "notes-list" ? page.header : "";
		const header =
			prefix +
			(skipped === undefined ? "" : `${skippedNotesNotice(skipped)}\n`) +
			discoveryHeader(notices);
		return this.deliver(ctx, { headerChars: header.length }, (chars) => {
			const { base, rows, text, total } = notesWindow(page, chars);
			const local = codePointBoundary(text, page.offset - base);
			const offset = base + local;
			const footer = (end: number) =>
				`\n[chars ${offset}-${end}${more === true ? "; more matches follow" : ` of ${total}`}; continue with offset ${end}]`;
			if (offset > 0 && offset >= total) {
				return textResult(
					`Offset ${offset} is at or past the end (${total} chars); no more entries. Restart with offset 0.`,
				);
			}
			const range = notesRange(rows, {
				offset: local,
				end: Math.min(text.length, local + chars),
				maxRows: page.maxRows,
			});
			const end =
				base +
				pageEnd(
					text,
					local,
					base + range.end < total
						? Math.min(range.end, local + chars - footer(total).length)
						: range.end,
				);
			return textResult(
				header + text.slice(local, end - base) + (end < total ? footer(end) : ""),
				[],
				{
					kind,
					headerLength: header.length,
					...(skipped === undefined ? {} : { skipped }),
					...(notices.length > 0 ? { warningCount: notices.length } : {}),
					count: range.starts.filter((start) => base + start < end).length,
					page: { offset, end, total },
					...(more === true ? { more } : {}),
				},
			);
		});
	}
}
function notesWindow(page: NotesPage, chars: number) {
	const window =
		page.kind === "notes-list" ? page.window(chars) : { rows: page.rows, start: 0, total: 0 };
	const text = window.rows.length > 0 ? window.rows.join("\n") : page.empty;
	return {
		base: window.start,
		rows: window.rows,
		text,
		total: window.total === 0 ? text.length : window.total,
	};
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
