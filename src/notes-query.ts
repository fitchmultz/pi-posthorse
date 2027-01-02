import { isAbsolute } from "node:path";
import {
	DEFAULT_SEARCH_LIMIT,
	MAX_PAGE_CHARS,
	MAX_SEARCH_LIMIT,
	NOTE_LIST_DEFAULT_LIMIT,
	requireValue,
} from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import { excerpt } from "./message-text.ts";
import {
	ARCHIVE_READ_ONLY,
	archiveListText,
	archiveReadTarget,
	archiveReadText,
	archiveSearchRows,
	listNotesArchive,
	readNotesArchive,
	searchNotesArchive,
} from "./note-archive-access.ts";
import type { NotesArchiveProvider } from "./note-archive.ts";
import { SEARCH_OFFSET_LIMIT, searchNoteInventory, type NoteDiscovery } from "./note-discovery.ts";
import { canonicalPath } from "./note-scopes.ts";
import type { SessionNotes } from "./note-store.ts";
import { requireNotePath, type NotesParams } from "./notes-parameters.ts";
import type { PageAccess } from "./paging.ts";
import { pathComparisonKey } from "./paths.ts";
import { textResult, type TextResult } from "./ui/display.ts";

type QueryAccess = {
	readonly host: () => PolicyContext;
	readonly pages: PageAccess;
	readonly signal: AbortSignal | undefined;
	readonly discovery: NoteDiscovery;
};
type QueryResult = TextResult & { isError?: boolean };

function searchPage(params: NotesParams, { host, pages }: QueryAccess) {
	const query = requireValue(params.query, "query", params.op);
	const offset = params.offset ?? 0;
	if (offset >= SEARCH_OFFSET_LIMIT) {
		pages.error(
			host(),
			`Notes search pages end before offset ${SEARCH_OFFSET_LIMIT}; search for something more specific.`,
		);
	}
	return {
		query,
		offset,
		maxRows: Math.min(params.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT),
		kind: "notes-search",
		offsetLimit: SEARCH_OFFSET_LIMIT,
		empty: `No notes match "${excerpt(query, 200)}".`,
	} as const;
}

/** A malformed or stale same-device path can never suppress an otherwise valid hit. */
function localKey(path: string): string | undefined {
	if (!isAbsolute(path)) {
		return undefined;
	}
	try {
		return pathComparisonKey(canonicalPath(path));
	} catch {
		return undefined;
	}
}

export async function searchNotes(
	session: SessionNotes,
	params: NotesParams,
	access: QueryAccess,
	provider: NotesArchiveProvider | null,
): Promise<TextResult> {
	const { host, pages, discovery, signal } = access;
	const page = searchPage(params, access);
	const scope = params.scope === "local" ? undefined : params.scope;
	const matched = provider === null ? undefined : new Set<string>();
	const local = async () => {
		const inventory = await discovery.list(session, { scope, signal });
		return searchNoteInventory(
			session,
			inventory,
			page.query,
			page,
			signal,
			matched === undefined ? undefined : (path) => matched.add(path),
		);
	};
	if (provider === null || matched === undefined) {
		return pages.notes(host(), { ...(await local()), ...page });
	}
	const [hits, archive] = await Promise.all([
		local(),
		searchNotesArchive(
			provider,
			{ query: page.query, limit: page.maxRows, localRoot: session.binding.root },
			signal,
		),
	]);
	const keys = new Set([...matched].map(localKey).filter((key) => key !== undefined));
	const { rows, notice } = archiveSearchRows(archive, page.maxRows, ({ localPath }) => {
		const key = localPath === undefined ? undefined : localKey(localPath);
		return key !== undefined && keys.has(key);
	});
	// Local search preserves its offsets; only append after the last local match.
	if (!hits.more) {
		hits.rows.push(...rows);
	}
	return pages.notes(host(), { ...hits, ...page, suffix: notice });
}

export async function scopedArchiveNotes(
	provider: NotesArchiveProvider,
	scope: string,
	params: NotesParams,
	access: QueryAccess,
): Promise<QueryResult | undefined> {
	const { host, pages, signal } = access;
	const error = (message: string) => ({
		...pages.deliver(host(), {}, () => textResult(message)),
		isError: true,
	});
	const offset = params.offset === undefined ? {} : { offset: params.offset };
	switch (params.op) {
		case "write":
		case "append":
			return error(ARCHIVE_READ_ONLY);
		case "search": {
			const page = searchPage(params, access);
			const archive = await searchNotesArchive(
				provider,
				{ query: page.query, limit: page.maxRows, scope },
				signal,
			);
			if (archive.error !== undefined) {
				return error(archive.error);
			}
			const { rows, notice } = archiveSearchRows(archive, page.maxRows);
			return pages.notes(host(), { ...page, rows, skipped: 0, notices: [], suffix: notice });
		}
		case "read": {
			const path = requireNotePath(params);
			const limit = Math.min(params.limit ?? MAX_PAGE_CHARS, MAX_PAGE_CHARS);
			const archive = await readNotesArchive(
				provider,
				{ scope, path, limit, ...offset },
				signal,
			);
			if (archive.value === undefined || archive.value === null) {
				return error(
					archive.error ?? `No remote note at ${archiveReadTarget(scope, path)}.`,
				);
			}
			const result = archive.value;
			return pages.deliver(host(), {}, (chars) =>
				textResult(archiveReadText(result, params.offset ?? 0, limit, chars)),
			);
		}
		case "list": {
			const request = listNotesArchive(
				provider,
				{
					scope,
					...offset,
					...(params.path === undefined ? {} : { path: params.path }),
					limit: Math.min(
						params.limit ?? NOTE_LIST_DEFAULT_LIMIT,
						NOTE_LIST_DEFAULT_LIMIT,
					),
				},
				signal,
			);
			if (request === undefined) {
				return undefined;
			}
			const archive = await request;
			if (archive.value === undefined || archive.value === null) {
				return error(
					archive.error ??
						`No remote notes at ${archiveReadTarget(scope, params.path ?? ".")}.`,
				);
			}
			const result = archive.value;
			return pages.deliver(host(), {}, (chars) =>
				textResult(archiveListText(result.text, chars)),
			);
		}
	}
}
