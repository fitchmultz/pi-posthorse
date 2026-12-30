import {
	MIN_PAGE_CHARS,
	ESTIMATED_IMAGE_CHARS,
	type HistoryHit,
	type ImageLike,
	type PolicyContext,
	type WindowedEntry,
} from "./contracts.ts";
import { textResult, type TextResult } from "./ui/display.ts";
import { codePointBoundary, excerpt, pageEnd, shortKey, sourceTag } from "./message-text.ts";
import { cursorFor as cursorAt, MAX_HISTORY_CURSOR_LENGTH } from "./history-cursor.ts";
import { entrySkills } from "./history-entries.ts";
import type { HistoryParams } from "./history.ts";
import type { HistoryMatches } from "./history-search.ts";
import type { PageAccess } from "./paging.ts";

type Continuation<Position> =
	| { readonly kind: "complete" }
	| { readonly kind: "more"; readonly next: Position };
type SearchPage = {
	readonly parts: readonly string[];
	readonly spans: readonly { readonly headerLength: number; readonly length: number }[];
	readonly continuation: Continuation<string>;
};
function searchFooter(next: string): string {
	return `\n[More results; continue with cursor "${next}" and the same query/scope.]`;
}
function hitFragment(
	hit: HistoryHit,
	cursor: HistoryMatches["cursor"],
	available: number,
	first: boolean,
):
	| {
			readonly part: string;
			readonly end: number;
			readonly headerLength: number;
	  }
	| undefined {
	const offset = codePointBoundary(hit.text, cursor?.[0] === hit.id ? cursor[2] : 0);
	if (!first && hit.text.length - offset > available) {
		return undefined;
	}
	const label = offset > hit.headerLength ? hit.continuationLabel : "";
	const prefix =
		offset > 0 || hit.text.length > available
			? `[entry ${hit.id}; from char ${offset}]${label} `
			: "";
	if (prefix.length >= available) {
		return undefined;
	}
	const end = pageEnd(hit.text, offset, offset + available - prefix.length);
	return {
		part: prefix + hit.text.slice(offset, end),
		end,
		headerLength:
			prefix.length + Math.max(0, Math.min(hit.headerLength - offset, end - offset)),
	};
}
function searchParts(matches: HistoryMatches, chars: number): SearchPage {
	const parts: string[] = [];
	const spans: Array<{ headerLength: number; length: number }> = [];
	let available = chars;
	let continuation: Continuation<string> = { kind: "complete" };
	for (const hit of matches.hits) {
		const fragment = hitFragment(hit, matches.cursor, available, parts.length === 0);
		if (fragment === undefined) {
			break;
		}
		parts.push(fragment.part);
		spans.push({ headerLength: fragment.headerLength, length: fragment.part.length });
		available -= fragment.part.length + 1;
		continuation =
			fragment.end < hit.text.length || parts.length < matches.hits.length
				? { kind: "more", next: cursorAt(matches.key, hit, fragment.end) }
				: { kind: "complete" };
		if (available <= 0 || parts.length >= matches.limit) {
			break;
		}
	}
	return { parts, spans, continuation };
}
export function searchPage(
	matches: HistoryMatches,
	params: HistoryParams,
	host: PolicyContext,
	pages: PageAccess,
): TextResult {
	return pages.deliver(host, {}, (chars) => {
		const reserve = Math.max(
			0,
			...matches.hits.map(
				(hit) => searchFooter(cursorAt(matches.key, hit, hit.text.length)).length,
			),
		);
		const skippedNote =
			matches.skipped > 0 && matches.cursor === undefined
				? `\n[Skipped ${matches.skipped} match${matches.skipped === 1 ? "" : "es"} already in your active context.]`
				: "";
		const offsetNote = (params.offset ?? 0) > 0 ? "\n[Search uses cursor, not offset.]" : "";
		const notes = skippedNote + offsetNote;
		const available = chars - reserve - notes.length;
		if (available <= 0) {
			pages.error(host, "History entry id is too large for pagination.");
		}
		const page = searchParts(matches, available);
		if (
			(page.parts.length === 0 && matches.hits.length > 0) ||
			(page.continuation.kind === "more" &&
				page.continuation.next.length > MAX_HISTORY_CURSOR_LENGTH)
		) {
			pages.error(host, "History entry id is too large for pagination.");
		}
		const body =
			page.parts.length > 0
				? page.parts.join("\n")
				: `No history matches "${excerpt(params.query ?? "", 200)}".`;
		const tail =
			notes + (page.continuation.kind === "more" ? searchFooter(page.continuation.next) : "");
		return textResult(body + tail, [], {
			kind: "history-search",
			entries: [...page.spans],
			footerLength: tail.length,
			more: page.continuation.kind === "more",
			skipped: matches.skipped,
		});
	});
}
function readOffsets(
	item: WindowedEntry,
	params: HistoryParams,
	shownId: string,
): { readonly offset: number; readonly imageOffset: number } | string {
	const offset = codePointBoundary(item.text, params.offset ?? 0);
	const imageOffset = params.imageOffset ?? (offset === 0 ? 0 : item.images.length);
	const restart =
		item.images.length > 0
			? "Restart with offset 0 and imageOffset 0."
			: "Restart with offset 0.";
	if (imageOffset > item.images.length) {
		return `Image offset ${imageOffset} is past the end of history entry "${shownId}" (${item.images.length} images). ${restart}`;
	}
	if (offset > item.text.length) {
		return `Offset ${offset} is past the end of history entry "${shownId}" (${item.text.length} chars). ${restart}`;
	}
	if (offset === item.text.length && imageOffset === item.images.length) {
		const images =
			item.images.length > 0
				? `, ${item.images.length} image${item.images.length === 1 ? "" : "s"}`
				: "";
		return `End of history entry "${shownId}" (${item.text.length} chars${images}). ${restart}`;
	}
	return { offset, imageOffset };
}
function shownEntryId(item: WindowedEntry, id: string | undefined, source: string): string {
	return source === "" ? (id ?? "") : `${item.entry.id ?? "unknown"}@${shortKey(source)}`;
}
function pageAttachments(
	page: WindowedEntry["images"],
	imageOffset: number,
	readBlob: ((ref: string) => string | undefined) | undefined,
) {
	const images: ImageLike[] = [];
	let unavailable = "";
	for (const [index, image] of page.entries()) {
		if ("data" in image) {
			images.push(image);
			continue;
		}
		const data = readBlob?.(image.blobRef);
		if (data === undefined) {
			unavailable += `\n[Attachment ${imageOffset + index + 1} unavailable: this host could not read the archived image.]`;
		} else {
			images.push({ type: "image", mimeType: image.mimeType, data });
		}
	}

	return { images, unavailable };
}
function readSlice(item: WindowedEntry, offset: number, limit: number) {
	const prefix = item.label.length + 1;
	let end = pageEnd(item.text, offset, limit);
	let tag = "";
	for (const skill of entrySkills(item)) {
		const start = prefix + skill.start;
		if (start >= end) {
			break;
		}
		if (offset >= prefix + skill.end) {
			continue;
		}
		const argsStart = prefix + skill.argsStart;
		const from = Math.max(0, offset - prefix) < skill.start ? ` from char ${start}` : "";
		const args = skill.argsStart === skill.end ? "" : `; arguments from char ${argsStart}`;
		const label = offset >= argsStart ? " [skill arguments]" : ` [skill source${from}${args}]`;
		// Don't split a source from its label when adding that label would push it off the page.
		const available = limit - tag.length - label.length;
		if (available <= start) {
			end = start;
			break;
		}
		tag += label;
		end = pageEnd(item.text, offset, available);
	}
	return { end, tag };
}
export function historyReadPage(
	item: WindowedEntry,
	params: HistoryParams,
	access: { readonly host: PolicyContext; readonly pages: PageAccess },
	origin: {
		readonly source?: string | undefined;
		readonly subagent?: boolean | undefined;
		readonly readBlob?: ((ref: string) => string | undefined) | undefined;
	} = {},
): TextResult {
	const source = origin.source ?? "";
	const shownId = shownEntryId(item, params.id, source);
	const offsets = readOffsets(item, params, shownId);
	if (typeof offsets === "string") {
		return access.pages.deliver(access.host, {}, () => textResult(offsets));
	}
	const { offset, imageOffset } = offsets;
	const firstImage = imageOffset < item.images.length ? 1 : 0;
	return access.pages.deliver(access.host, { imageCount: firstImage }, (chars) => {
		const imageEnd = Math.min(
			item.images.length,
			imageOffset + firstImage + Math.floor((chars - MIN_PAGE_CHARS) / ESTIMATED_IMAGE_CHARS),
		);
		const page = item.images.slice(imageOffset, imageEnd);
		const { images, unavailable } = pageAttachments(page, imageOffset, origin.readBlob);
		const { end, tag } = readSlice(
			item,
			offset,
			offset + chars - (page.length - firstImage) * ESTIMATED_IMAGE_CHARS,
		);
		const continuation: Continuation<{
			readonly offset: number;
			readonly imageOffset: number;
		}> =
			end < item.text.length || imageEnd < item.images.length
				? { kind: "more", next: { offset: end, imageOffset: imageEnd } }
				: { kind: "complete" };
		const more =
			continuation.kind === "more"
				? `\nMore remains; call history read with id "${shownId}" and offset ${continuation.next.offset}${item.images.length > 0 ? ` and imageOffset ${continuation.next.imageOffset}` : ""}.`
				: "";
		const limitHint =
			params.limit !== undefined
				? "\n[Omit limit for history read. It sets the search result count, not the read page size.]"
				: "";
		const speaker = offset > 0 ? `${item.label} ` : "";
		const header = `${item.entry.timestamp ?? ""}${sourceTag(origin.subagent === true)}${tag} [window ${item.windowId}] [${shownId}] ${speaker}[chars ${offset}-${end} of ${item.text.length}] `;
		const footerLength = more.length + limitHint.length;
		return textResult(
			`${header}${item.text.slice(offset, end)}${unavailable}${more}${limitHint}`,
			images,
			{
				kind: "history-read",
				headerLength: header.length,
				...(footerLength > 0 ? { footerLength } : {}),
				offset,
				end,
				total: item.text.length,
				imageOffset,
				imageEnd,
				imageTotal: item.images.length,
			},
		);
	});
}
