import {
	MIN_PAGE_CHARS,
	ESTIMATED_IMAGE_CHARS,
	type HistoryHit,
	type ImageLike,
	type WindowedEntry,
} from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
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
	const offset = codePointBoundary(
		hit.text,
		cursor?.[0] === hit.id && cursor[1] === hit.priority ? cursor[2] : 0,
	);
	const base =
		offset > 0 || hit.text.length > available ? `[entry ${hit.id}; from char ${offset}] ` : "";
	const width = (hit.text.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1;
	const minimum = first ? width : hit.text.length - offset;
	if (base.length + minimum > available) {
		return undefined;
	}
	const label = offset > hit.headerLength ? hit.continuationLabel : "";
	const prefix =
		label.length > 0 && base.length + label.length + minimum <= available
			? `${base.slice(0, -1)}${label} `
			: base;
	const end = codePointBoundary(
		hit.text,
		Math.min(hit.text.length, offset + available - prefix.length),
	);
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
	for (const [index, hit] of matches.hits.entries()) {
		const last = index + 1 === matches.hits.length;
		const first = index === 0;
		const whole = last ? hitFragment(hit, matches.cursor, available, false) : undefined;
		if (whole !== undefined) {
			parts.push(whole.part);
			spans.push({ headerLength: whole.headerLength, length: whole.part.length });
			continuation = { kind: "complete" };
			break;
		}
		const anchor = cursorAt(matches.key, hit, hit.text.length);
		if (anchor.length > MAX_HISTORY_CURSOR_LENGTH) {
			break;
		}
		const room = available - searchFooter(anchor).length;
		const fragment = hitFragment(hit, matches.cursor, room, first);
		if (fragment === undefined) {
			break;
		}
		if (
			fragment.end < hit.text.length &&
			`[entry ${hit.id}; from char ${hit.text.length}] `.length + 2 >
				chars - searchFooter(anchor).length
		) {
			break;
		}
		parts.push(fragment.part);
		spans.push({ headerLength: fragment.headerLength, length: fragment.part.length });
		available -= fragment.part.length + 1;
		continuation = {
			kind: "more",
			next:
				fragment.end === hit.text.length
					? anchor
					: cursorAt(matches.key, hit, fragment.end),
		};
		if (fragment.end < hit.text.length || available <= 0 || parts.length >= matches.limit) {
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
		const skippedNote =
			matches.skipped > 0 && matches.cursor === undefined
				? `\n[Skipped ${matches.skipped} match${matches.skipped === 1 ? "" : "es"} already in your active context.]`
				: "";
		const offsetNote = (params.offset ?? 0) > 0 ? "\n[Search uses cursor, not offset.]" : "";
		const notes = skippedNote + offsetNote;
		const page = searchParts(matches, chars - notes.length);
		if (page.parts.length === 0 && matches.hits.length > 0) {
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
		if ("data" in image && typeof image.data === "string") {
			images.push({ type: "image", mimeType: image.mimeType, data: image.data });
			continue;
		}
		const data = "blobRef" in image ? readBlob?.(image.blobRef) : undefined;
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
	let first = "";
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
		// The first and last crossed skills give navigation anchors without repeating every
		// intermediate label on pages that contain many queued invocations.
		const next = first === "" || first === label ? label : first + label;
		const available = codePointBoundary(item.text, limit - next.length);
		if (available <= Math.max(start, offset)) {
			if (start > offset) {
				end = start;
			}
			break;
		}
		first ||= label;
		tag = next;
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
	const first = item.images.slice(imageOffset, imageOffset + 1);
	const initial = pageAttachments(first, imageOffset, origin.readBlob);
	return access.pages.deliver(access.host, { imageCount: initial.images.length }, (chars) => {
		const imageEnd = Math.min(
			item.images.length,
			imageOffset +
				first.length +
				Math.floor((chars - MIN_PAGE_CHARS) / ESTIMATED_IMAGE_CHARS),
		);
		const nextImage = imageOffset + first.length;
		const extra = pageAttachments(
			item.images.slice(nextImage, imageEnd),
			nextImage,
			origin.readBlob,
		);
		const unavailable = initial.unavailable + extra.unavailable;
		// History's read offsets use the body budget; the page reservation measures
		// the full result, including headers, notices, and continuation instructions.
		const { end, tag } = readSlice(
			item,
			offset,
			offset + chars - extra.images.length * ESTIMATED_IMAGE_CHARS,
		);
		const more =
			end < item.text.length || imageEnd < item.images.length
				? `\nMore remains; call history read with id "${shownId}" and offset ${end}${item.images.length > 0 ? ` and imageOffset ${imageEnd}` : ""}.`
				: "";
		const limitHint =
			params.limit !== undefined
				? "\n[Omit limit for history read. It sets the search result count, not the read page size.]"
				: "";
		const speaker = offset > 0 ? `${item.label} ` : "";
		const total = item.text.length;
		const header = `${item.entry.timestamp ?? ""}${sourceTag(origin.subagent === true)}${tag} [window ${item.windowId}] [${shownId}] ${speaker}[chars ${offset}-${end} of ${total}] `;
		const footerLength = more.length + limitHint.length;
		return textResult(
			`${header}${item.text.slice(offset, end)}${unavailable}${more}${limitHint}`,
			[...initial.images, ...extra.images],
			{
				kind: "history-read",
				headerLength: header.length,
				...(footerLength > 0 ? { footerLength } : {}),
				offset,
				end,
				total,
				imageOffset,
				imageEnd,
				imageTotal: item.images.length,
			},
		);
	});
}
