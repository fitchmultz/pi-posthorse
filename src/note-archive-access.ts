import { MAX_PAGE_CHARS } from "./core-contracts.ts";
import type {
	NotesArchiveHit,
	NotesArchiveProvider,
	NotesArchiveReadResult,
	NotesArchiveSearchResult,
} from "./note-archive.ts";
import { codePointBoundary, pageEnd } from "./text-boundaries.ts";

export const NOTES_ARCHIVE_DESCRIPTION =
	' With an archive connected, search also finds remote notes. Use scope "local" for local notes only, or pass a returned scope and path to read a remote note.';
export const ARCHIVE_READ_ONLY = "Remote archive notes are read-only.";
const ARCHIVE_LIST_UNSUPPORTED = "Remote notes archive does not support listing.";
const SEARCH_TIMEOUT_MS = 2_500;
const READ_TIMEOUT_MS = 5_000;

export function archiveHandlesScope(provider: NotesArchiveProvider, scope: string): boolean {
	if (typeof provider.handlesScope === "function") {
		return provider.handlesScope(scope);
	}
	const { scheme } = provider;
	return typeof scheme === "string" && scheme.length > 0 && scope.startsWith(scheme);
}

function head(text: string, limit: number): string {
	return text.slice(0, codePointBoundary(text, Math.min(limit, text.length)));
}

function oneLine(text: string, limit: number): string {
	return head(text, limit).replace(/[\r\n\u2028\u2029]/gu, " ");
}

type ArchiveCall<T> = { value: T; error?: never } | { error: string; value?: never };
type ArchiveSearchParams = Omit<Parameters<NotesArchiveProvider["search"]>[0], "signal">;

/** The deadline also bounds providers that do not observe their signal. */
async function callArchive<T>(
	operation: "search" | "read" | "list",
	run: (signal: AbortSignal) => Promise<T>,
	signal?: AbortSignal,
): Promise<ArchiveCall<T>> {
	signal?.throwIfAborted();
	const deadline = new AbortController();
	const timeout = setTimeout(
		() => deadline.abort(new DOMException("Timed out", "TimeoutError")),
		operation === "search" ? SEARCH_TIMEOUT_MS : READ_TIMEOUT_MS,
	);
	const combined =
		signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, signal]);
	const { promise, reject } = Promise.withResolvers<never>();
	const abort = () => reject(combined.reason);
	combined.addEventListener("abort", abort, { once: true });
	try {
		return {
			value: await Promise.race([promise, Promise.resolve().then(() => run(combined))]),
		};
	} catch (error) {
		signal?.throwIfAborted();
		const message = error instanceof Error ? oneLine(error.message.trim(), 160) : "";
		const reason = message === "" ? "provider failed" : message;
		return {
			error: `[Remote archive ${operation} unavailable: ${deadline.signal.aborted ? "timed out" : reason}]`,
		};
	} finally {
		clearTimeout(timeout);
		combined.removeEventListener("abort", abort);
	}
}

export function searchNotesArchive(
	provider: NotesArchiveProvider,
	params: ArchiveSearchParams,
	signal?: AbortSignal,
): Promise<ArchiveCall<NotesArchiveSearchResult>> {
	return callArchive(
		"search",
		(bounded) => provider.search({ ...params, signal: bounded }),
		signal,
	);
}

export async function searchLocalWithArchive<T>(
	provider: NotesArchiveProvider,
	params: ArchiveSearchParams,
	local: { search: () => Promise<T>; hasMore: (page: T) => boolean },
	signal?: AbortSignal,
): Promise<{ page: T; archive?: ArchiveCall<NotesArchiveSearchResult> }> {
	const controller = new AbortController();
	const archiveSignal =
		signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
	const pending = searchNotesArchive(provider, params, archiveSignal);
	// Cancellation can reject the archive before local search settles.
	void pending.catch(() => undefined);
	try {
		const page = await local.search();
		if (local.hasMore(page)) {
			controller.abort();
			return { page };
		}
		return { page, archive: await pending };
	} catch (error) {
		controller.abort(error);
		throw error;
	}
}

export function readNotesArchive(
	provider: NotesArchiveProvider,
	params: Omit<Parameters<NotesArchiveProvider["read"]>[0], "signal">,
	signal?: AbortSignal,
): Promise<ArchiveCall<NotesArchiveReadResult | null>> {
	return callArchive("read", (bounded) => provider.read({ ...params, signal: bounded }), signal);
}

export function listNotesArchive(
	provider: NotesArchiveProvider,
	params: Omit<Parameters<NonNullable<NotesArchiveProvider["list"]>>[0], "signal">,
	signal?: AbortSignal,
): Promise<ArchiveCall<{ text: string } | null>> {
	const list = provider.list?.bind(provider);
	return list === undefined
		? Promise.resolve({ error: ARCHIVE_LIST_UNSUPPORTED })
		: callArchive("list", (bounded) => list({ ...params, signal: bounded }), signal);
}

export function archiveReadTarget(scope: string, path: string): string {
	return JSON.stringify({ scope, path });
}

export function archiveSearchRows(
	result: ArchiveCall<NotesArchiveSearchResult>,
	limit: number,
	duplicate?: (hit: NotesArchiveHit) => boolean,
): { rows: string[]; notice: string; incomplete: boolean } {
	if (result.error !== undefined) {
		return { rows: [], notice: result.error, incomplete: false };
	}
	const rows: string[] = [];
	const { hits, truncated, total, notice } = result.value;
	let incomplete = truncated === true || (total !== undefined && total > hits.length);
	for (const hit of hits.slice(0, limit)) {
		if (duplicate?.(hit) === true) {
			continue;
		}
		const labels = [
			hit.device === undefined ? "" : `device=${oneLine(hit.device, 128)}`,
			hit.project === undefined ? "" : `project=${oneLine(hit.project, 128)}`,
		].filter(Boolean);
		const source = labels.length === 0 ? "" : `; ${labels.join(" ")}`;
		const selector = archiveReadTarget(hit.scope, hit.path);
		const row = `${oneLine(hit.path, 512)} [remote/archive${source}; read ${selector}]  ${oneLine(hit.snippet, 200)}`;
		if (row.length > MAX_PAGE_CHARS) {
			incomplete = true;
			continue;
		}
		rows.push(row);
	}
	if (hits.length > limit) {
		incomplete = true;
	}
	return {
		rows,
		notice:
			notice === undefined || notice === ""
				? ""
				: `[Remote archive: ${oneLine(notice, 240)}]`,
		incomplete,
	};
}

export function archiveSearchNotice(
	{ notice, incomplete }: ReturnType<typeof archiveSearchRows>,
	hasMore = false,
): string {
	return [
		notice,
		incomplete && !hasMore ? "[More archive matches may exist; refine the query.]" : "",
	]
		.filter((line) => line !== "")
		.join("\n");
}

export function archiveReadText(
	{ content, header, scope, path, nextOffset, totalChars }: NotesArchiveReadResult,
	offset: number,
	limit: number,
	chars: number,
): string {
	const prefix = `${oneLine(header ?? `Read-only remote archive: notes read ${archiveReadTarget(scope, path)}`, 512)}\n`;
	const footer = (next: number | undefined): string =>
		next === undefined
			? ""
			: `\n[chars ${offset}-${next}${totalChars === undefined ? "" : ` of ${totalChars}`}; continue with offset ${next}]`;
	const cut = Math.min(limit, chars - prefix.length);
	let body = content.slice(0, pageEnd(content, 0, cut));
	if (body.length < content.length || nextOffset !== undefined) {
		const reserve = Math.max(footer(nextOffset).length, footer(offset + body.length).length);
		body = content.slice(
			0,
			pageEnd(content, 0, Math.min(limit, chars - prefix.length - reserve)),
		);
	}
	return prefix + body + footer(body.length < content.length ? offset + body.length : nextOffset);
}

export function archiveListText(text: string, chars: number): string {
	if (text.length <= chars) {
		return text;
	}
	const notice = "\n[Archive listing truncated; request fewer entries.]";
	return head(text, chars - notice.length) + notice;
}
