/** Move a UTF-16 cut back one unit only when it splits a surrogate pair. */
export function codePointBoundary(text: string, offset: number): number {
	return (text.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

/** Offsets count UTF-16 units. A one-unit page still delivers a whole first code point. */
export function pageEnd(text: string, start: number, requestedEnd: number): number {
	const end = codePointBoundary(text, Math.min(text.length, requestedEnd));
	return end === start && start < text.length ? start + 2 : end;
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
