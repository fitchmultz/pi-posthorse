import { wrapGuidanceSection } from "./guidance-placement.ts";

const TOP_LEVEL_SECTION_OPEN = /^<([a-z][a-z0-9_-]*)>$/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;
const GUIDANCE_HEADING = "## Automatic context management (Posthorse)";

type TopLevelSectionMatch = {
	readonly start: number;
	readonly end: number;
	readonly section: string;
};
export type SeededStripTargets = {
	readonly mode: "all" | "last";
	readonly expected: ReadonlySet<string>;
};

function normalizeLineEndings(text: string): string {
	return text.replaceAll("\r\n", "\n");
}
function blankSeparatorBefore(text: string, index: number): number {
	if (index >= 4 && text.slice(index - 4, index) === "\r\n\r\n") {
		return 4;
	}
	if (
		index >= 3 &&
		(text.slice(index - 3, index) === "\r\n\n" || text.slice(index - 3, index) === "\n\r\n")
	) {
		return 3;
	}
	return index >= 2 && text.slice(index - 2, index) === "\n\n" ? 2 : 0;
}
function blankSeparatorAfter(text: string, index: number): number {
	if (text.startsWith("\r\n\r\n", index)) {
		return 4;
	}
	if (text.startsWith("\r\n\n", index) || text.startsWith("\n\r\n", index)) {
		return 3;
	}
	return text.startsWith("\n\n", index) ? 2 : 0;
}
function trailingNewlineAtEnd(text: string, index: number): number {
	const rest = text.slice(index);
	return rest === "\n" || rest === "\r\n" ? rest.length : 0;
}
function isTopLevelSectionEnd(text: string, index: number): boolean {
	return (
		index === text.length ||
		blankSeparatorAfter(text, index) > 0 ||
		trailingNewlineAtEnd(text, index) > 0
	);
}
function nextLineBreak(
	text: string,
	cursor: number,
): {
	readonly line: string;
	readonly lineEnd: number;
	readonly next: number;
	readonly hasNewline: boolean;
} {
	const nl = text.indexOf("\n", cursor);
	if (nl === -1) {
		return {
			line: text.slice(cursor),
			lineEnd: text.length,
			next: text.length,
			hasNewline: false,
		};
	}
	const lineEnd = nl > cursor && text[nl - 1] === "\r" ? nl - 1 : nl;
	return { line: text.slice(cursor, lineEnd), lineEnd, next: nl + 1, hasNewline: true };
}
function isClosingFence(line: string, ch: string, minLen: number): boolean {
	let start = 0;
	while (start < 3 && line[start] === " ") {
		start++;
	}
	if (line.length - start < minLen) {
		return false;
	}
	for (let index = start; index < line.length; index++) {
		if (line[index] !== ch) {
			return false;
		}
	}
	return true;
}
function findFenceClose(text: string, marker: string, from: number): number {
	let cursor = from;
	const ch = marker[0] ?? "`";
	const minLen = marker.length;
	while (cursor < text.length) {
		const { line, next, hasNewline } = nextLineBreak(text, cursor);
		if (isClosingFence(line.trimEnd(), ch, minLen)) {
			return next;
		}
		if (!hasNewline) {
			break;
		}
		cursor = next;
	}
	return -1;
}
function findSectionClose(text: string, tag: string, from: number): number {
	const openLine = `<${tag}>`;
	const closeLine = `</${tag}>`;
	let depth = 1;
	let cursor = from;
	while (cursor < text.length) {
		const { line, lineEnd, next, hasNewline } = nextLineBreak(text, cursor);
		const fence = FENCE_OPEN.exec(line)?.[1];
		const fenceClose =
			fence === undefined || !hasNewline ? -1 : findFenceClose(text, fence, next);
		if (fenceClose !== -1) {
			cursor = fenceClose;
			continue;
		}
		if (line === openLine) {
			depth += 1;
		} else if (line === closeLine) {
			depth -= 1;
			if (depth === 0) {
				if (isTopLevelSectionEnd(text, lineEnd)) {
					return lineEnd;
				}
				depth = 1;
			}
		}
		if (!hasNewline) {
			break;
		}
		cursor = next;
	}
	return -1;
}
function matchPosthorseBlock(
	text: string,
	cursor: number,
	bodyStart: number,
	matchesSection: (section: string, firstLine: string) => boolean,
): { readonly next: number; readonly match?: TopLevelSectionMatch } | undefined {
	const closeEnd = findSectionClose(text, "posthorse", bodyStart);
	if (closeEnd === -1) {
		return undefined;
	}
	const afterSep = blankSeparatorAfter(text, closeEnd);
	const trailingEof = afterSep > 0 ? 0 : trailingNewlineAtEnd(text, closeEnd);
	const next = closeEnd + afterSep + trailingEof;
	const section = text.slice(cursor, closeEnd);
	if (!matchesSection(section, nextLineBreak(text, bodyStart).line)) {
		return { next };
	}
	return { next, match: { start: cursor, end: closeEnd, section } };
}
function findTopLevelPosthorseSections(
	text: string,
	matchesSection: (section: string, firstLine: string) => boolean,
): TopLevelSectionMatch[] {
	let cursor = 0;
	const matches: TopLevelSectionMatch[] = [];
	while (cursor < text.length) {
		const { line, next, hasNewline } = nextLineBreak(text, cursor);
		if (!hasNewline) {
			break;
		}
		const fence = FENCE_OPEN.exec(line)?.[1];
		const fenceClose = fence === undefined ? -1 : findFenceClose(text, fence, next);
		if (fenceClose !== -1) {
			cursor = fenceClose;
			continue;
		}
		const atBlockStart = cursor === 0 || blankSeparatorBefore(text, cursor) > 0;
		const tag = atBlockStart ? TOP_LEVEL_SECTION_OPEN.exec(line)?.[1] : undefined;
		if (tag === "posthorse") {
			const result = matchPosthorseBlock(text, cursor, next, matchesSection);
			if (result !== undefined) {
				if (result.match !== undefined) {
					matches.push(result.match);
				}
				cursor = result.next;
				continue;
			}
		} else if (tag !== undefined) {
			const closeEnd = findSectionClose(text, tag, next);
			if (closeEnd !== -1) {
				cursor =
					closeEnd +
					blankSeparatorAfter(text, closeEnd) +
					trailingNewlineAtEnd(text, closeEnd);
				continue;
			}
		}
		cursor = next;
	}
	return matches;
}
function removeSectionMatches(text: string, matches: readonly TopLevelSectionMatch[]): string {
	let result = text;
	for (let index = matches.length - 1; index >= 0; index--) {
		const match = matches[index];
		if (match === undefined) {
			continue;
		}
		const beforeSep = blankSeparatorBefore(result, match.start);
		const removeStart = match.start - beforeSep;
		let removeEnd = match.end;
		if (removeStart === 0) {
			const afterSep = blankSeparatorAfter(result, match.end);
			const trailingEof = afterSep > 0 ? 0 : trailingNewlineAtEnd(result, match.end);
			removeEnd = match.end + afterSep + trailingEof;
		}
		result = result.slice(0, removeStart) + result.slice(removeEnd);
	}
	return result;
}
export function stripSeededSections(forced: string, targets: SeededStripTargets): string {
	const matches = findTopLevelPosthorseSections(forced, (section) =>
		targets.expected.has(normalizeLineEndings(section)),
	);
	if (matches.length === 0) {
		return forced;
	}
	if (targets.mode === "last") {
		const last = matches.at(-1);
		return last === undefined ? forced : removeSectionMatches(forced, [last]);
	}
	return removeSectionMatches(forced, matches);
}
export function preForcedStripTargets(
	forcedPrompt: string | undefined,
	replayBody: string | undefined,
): SeededStripTargets | undefined {
	if (forcedPrompt === undefined) {
		return undefined;
	}
	const replayNormalized =
		replayBody === undefined
			? undefined
			: normalizeLineEndings(wrapGuidanceSection(replayBody));
	const matches = findTopLevelPosthorseSections(
		forcedPrompt,
		(section, firstLine) =>
			firstLine === GUIDANCE_HEADING ||
			(replayNormalized !== undefined && normalizeLineEndings(section) === replayNormalized),
	);
	if (matches.length === 0) {
		return undefined;
	}
	return {
		mode: "all",
		expected: new Set(matches.map((match) => normalizeLineEndings(match.section))),
	};
}

export function lastSeededSection(body: string | undefined): SeededStripTargets | undefined {
	return body === undefined
		? undefined
		: { mode: "last", expected: new Set([normalizeLineEndings(wrapGuidanceSection(body))]) };
}
