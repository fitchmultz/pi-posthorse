/** Move a UTF-16 cut back one unit only when it splits a surrogate pair. */
export function codePointBoundary(text: string, offset: number): number {
	const pos = Number.isFinite(offset) ? Math.trunc(offset) : 0;
	if (pos <= 0) {
		return pos === 0 ? 0 : pos;
	}
	return (text.codePointAt(pos - 1) ?? 0) > 0xffff ? pos - 1 : pos;
}

function clampOffset(text: string, offset: number, fallback: number): number {
	if (Number.isNaN(offset)) {
		return fallback;
	}
	if (offset <= 0) {
		return 0;
	}
	if (offset >= text.length) {
		return text.length;
	}
	return Math.trunc(offset);
}

/**
 * Offsets count UTF-16 units. Always returns a code-point boundary and delivers at least one whole
 * code point from the normalized start when space remains. Callers slicing `text.slice(start, end)`
 * must normalize `start` with `codePointBoundary(text, start)` so both endpoints stay well-formed.
 */
export function pageEnd(text: string, start: number, requestedEnd: number): number {
	const from = codePointBoundary(text, clampOffset(text, start, 0));
	const requested = clampOffset(text, requestedEnd, from);
	const end = Math.max(from, codePointBoundary(text, requested));
	return end === from && from < text.length
		? from + ((text.codePointAt(from) ?? 0) > 0xffff ? 2 : 1)
		: end;
}

/** Map a lowercase match back to the original text when casing expands a character (e.g. İ). */
export function lowerCaseIndexOf(text: string, lowerQuery: string): number {
	const lower = text.toLowerCase();
	let index = lower.indexOf(lowerQuery);
	if (index <= 0 || lower.length === text.length) {
		return index;
	}
	let offset = 0;
	for (const char of text) {
		index -= char.toLowerCase().length;
		if (index < 0) {
			break;
		}
		offset += char.length;
	}
	return offset;
}
