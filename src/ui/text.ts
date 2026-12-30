import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { isRecord } from "../core-contracts.ts";
import { graphemes } from "../message-text.ts";

export type OutputColor =
	| "toolOutput"
	| "muted"
	| "dim"
	| "error"
	| "warning"
	| "customMessageText";

export const PREVIEW_ROWS = 3;

export function caret(expanded: boolean): "▸" | "▾" {
	return expanded ? "▾" : "▸";
}

function isBellTerminatedOpener(token: string): boolean {
	return token === "\x1b]" || token === "\x1b_" || token === "\x9d" || token === "\x9f";
}

function closesControlString(token: string, acceptsBell: boolean): boolean {
	return (
		token === "\x1b\\" ||
		token === "\x9c" ||
		token === "\x18" ||
		token === "\x1a" ||
		(acceptsBell && token === "\x07")
	);
}

function isControlStringTerminator(token: string): boolean {
	return (
		token === "\x1b\\" ||
		token === "\x9c" ||
		token === "\x18" ||
		token === "\x1a" ||
		token === "\x07"
	);
}

function shouldOpenControlString(
	token: string,
	index: number,
	acceptsBell: boolean,
	lastEnds: { readonly st: number; readonly bell: number; readonly cancel: number },
): boolean {
	return (
		token.startsWith("\x1b") ||
		index < lastEnds.st ||
		index < lastEnds.cancel ||
		(acceptsBell && index < lastEnds.bell)
	);
}

function stripControlStrings(value: string): string {
	// Find the last terminators once so a run of unterminated C1 openers cannot rescan the suffix.
	const lastEnds = {
		st: Math.max(value.lastIndexOf("\x1b\\"), value.lastIndexOf("\x9c")),
		bell: value.lastIndexOf("\x07"),
		cancel: Math.max(value.lastIndexOf("\x18"), value.lastIndexOf("\x1a")),
	};
	if (Math.max(lastEnds.st, lastEnds.bell, lastEnds.cancel) < 0 && !value.includes("\x1b")) {
		return value;
	}
	let result = "";
	let from = 0;
	let start = -1;
	let acceptsBell = false;
	for (const { 0: token, index } of value.matchAll(
		/\x1b[\]_PX^\\]|\x1b|[\x07\x18\x1a\x90\x98\x9c-\x9f]/g,
	)) {
		if (isControlStringTerminator(token)) {
			if (start >= 0 && closesControlString(token, acceptsBell)) {
				result += value.slice(from, start);
				from = index + token.length;
				start = -1;
			}
			continue;
		}
		if (start >= 0) {
			if (!token.startsWith("\x1b")) {
				continue;
			}
			// A new ESC aborts an in-progress control string and starts the next sequence.
			result += value.slice(from, start);
			from = index;
			start = -1;
		}
		if (token === "\x1b") {
			continue;
		}
		acceptsBell = isBellTerminatedOpener(token);
		if (shouldOpenControlString(token, index, acceptsBell, lastEnds)) {
			start = index;
		}
	}
	return start >= 0 ? result + value.slice(from, start) : result + value.slice(from);
}

const CONTROL_OR_ESCAPE =
	/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]|\u034f|[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b\u2028\u2029\u2060\u3164\ufeff\ufff9-\ufffb\p{Bidi_Control}]/gu;

const HINT_CONTROL_OR_ESCAPE =
	/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]|\u034f|[\x00-\x1f\x7f-\x9f\u00ad\u200b\u2028\u2029\u2060\u3164\ufeff\ufff9-\ufffb\p{Bidi_Control}]/gu;

export function clean(value: string): string {
	return stripControlStrings(value.toWellFormed()).replace(CONTROL_OR_ESCAPE, "");
}

function sanitizeKeyHint(value: string): string {
	return stripControlStrings(value.toWellFormed()).replace(HINT_CONTROL_OR_ESCAPE, (match) =>
		/^\x1b\[[\d;:]*m$/u.test(match) ? match : "",
	);
}

export function argsOf(value: unknown): Readonly<Record<string, unknown>> {
	return isRecord(value) ? value : {};
}

export function argument(value: unknown, name: string): string {
	if (typeof value === "string") {
		return clean(value);
	}
	return value === null || value === undefined ? "…" : `[invalid ${name}]`;
}

export function textOf(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.flatMap((part: unknown) => {
			return isRecord(part) && part["type"] === "text" && typeof part["text"] === "string"
				? [part["text"]]
				: [];
		})
		.join("\n");
}

export function textBlock(text: string, theme: Theme, color: OutputColor = "toolOutput"): Text {
	const cleaned = clean(text);
	return new Text(cleaned.length > 0 ? theme.fg(color, cleaned) : "", 0, 0);
}

/**
 * Rows of `textBlock(text)` wrapped only as far as a preview needs, so resizing long text stays
 * cheap: the first `count` rows are exact, and any further row means the full text has more.
 */
export function leadingRows(
	text: string,
	theme: Theme,
	color: OutputColor,
	count: number,
): (width: number) => readonly string[] {
	if (!Number.isFinite(count) || count <= 0) {
		return () => [];
	}
	const limitCount = Math.floor(count);
	if (limitCount <= 0) {
		return () => [];
	}
	// One line past `limitCount` already wraps to more rows when the text continues.
	const head = clean(text)
		.split("\n", limitCount + 1)
		.join("\n");
	if (head.length === 0) {
		return () => [];
	}
	const segments = graphemes.segment(head);
	const wrap = (width: number): readonly string[] => {
		const initial = Math.max(1, (limitCount + 1) * width + 1024);
		for (let limit = initial; ; limit *= 2) {
			// pi-tui wraps by word and breaks tokens wider than `width`, so growing `limit`
			// exponentially across grapheme boundaries reaches `limitCount + 1` rows cheaply.
			const end = segments.containing(limit)?.index ?? head.length;
			const rows =
				end > 0 ? new Text(theme.fg(color, head.slice(0, end)), 0, 0).render(width) : [];
			if (end === head.length || rows.length > limitCount) {
				return rows;
			}
		}
	};
	let cached: { readonly width: number; readonly rows: readonly string[] } | undefined;
	return (width) => {
		if (!Number.isFinite(width) || width < 1) {
			return [];
		}
		if (cached?.width !== width) {
			cached = { width, rows: wrap(width) };
		}
		return cached.rows;
	};
}

export function hint(theme: Theme, width: number, keyHint: string): string {
	if (!Number.isFinite(width) || width < 1) {
		return "";
	}
	const safeHint = sanitizeKeyHint(keyHint);
	const plain = stripTerminalSequences(safeHint).trim();
	const text =
		plain.length === 0 || plain === "to expand"
			? theme.fg("dim", "… details hidden")
			: `${theme.fg("dim", "… ")}${safeHint}`;
	return truncateToWidth(text, width);
}
