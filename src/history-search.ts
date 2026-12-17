import { Type, type Static } from "typebox";
import { dirname } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { destinationHistoryDir } from "./session-project-scope.ts";
import { openArchive } from "./sqlite-archive.ts";
import type { ArchiveOffsets } from "./archive-filter.ts";
import { searchIndexed } from "./archive-index.ts";
import type { LineMatcher } from "./session-lines.ts";
import {
	isRecord,
	isReminderType,
	presentText,
	requireValue,
	type EntryLike,
	type HistoryHit,
	type Immutable,
	type ProjectedEntry,
	type WindowedEntry,
} from "./contracts.ts";
import { decodeCursor, type HistoryCursor } from "./history-cursor.ts";
import { contextEdits, historyHit, seenText, reverseWindowEntries } from "./history-entries.ts";
import { journalImages, shortKey } from "./message-text.ts";
import { samePath } from "./paths.ts";
import {
	sessionScan,
	needleLines,
	prefilterNeedles,
	scopedSessionFiles,
	sessionWindowEntries,
	type SessionScope,
} from "./session-files.ts";

const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;

export const historyParameters = Type.Object(
	{
		op: Type.Enum(["search", "read"], {
			type: "string",
			description: "Operation to perform",
		}),
		query: Type.Optional(
			Type.String({ description: "Case-insensitive text to find (search)" }),
		),
		id: Type.Optional(
			Type.String({ description: "Entry id exactly as search printed it (read)" }),
		),
		all: Type.Optional(
			Type.Boolean({
				description: "Also search this project's other sessions and child runs",
			}),
		),
		limit: Type.Optional(
			Type.Integer({
				description: `Search only: maximum results per page (1–${MAX_SEARCH_LIMIT}, default ${DEFAULT_SEARCH_LIMIT}). Omit for read; use its returned offset and imageOffset, if shown.`,
				minimum: 1,
			}),
		),
		cursor: Type.Optional(
			Type.String({
				description:
					"Continuation from the previous search page; keep query and all unchanged",
				maxLength: 512,
			}),
		),
		offset: Type.Optional(
			Type.Integer({
				description: "Read only: character offset from the previous page (default 0)",
				minimum: 0,
			}),
		),
		imageOffset: Type.Optional(
			Type.Integer({
				description: "First image to return (read); use the value from the continuation",
				minimum: 0,
			}),
		),
	},
	{ additionalProperties: false },
);
export type HistoryParams = Immutable<Static<typeof historyParameters>>;
export function prepareHistoryArguments(args: unknown): unknown {
	if (!isRecord(args) || !Object.hasOwn(args, "operation") || args.operation === undefined) {
		return args;
	}
	if (Object.hasOwn(args, "op") && args.op !== undefined && args.op !== args.operation) {
		return args;
	}
	const { operation, ...rest } = args;
	return { ...rest, op: operation };
}
export type HistorySource = {
	readonly launchScope: SessionScope;
	readonly agentDir?: () => string;
	readonly projectScope: () => SessionScope;
	/** Pi's parent-before-child branch order, not message timestamp order. */
	readonly branch: () => readonly EntryLike[];
	readonly entry: (id: string) => EntryLike | undefined;
	readonly projection: () => readonly ProjectedEntry[];
};
export type HistoryMatches = {
	readonly hits: readonly HistoryHit[];
	readonly skipped: number;
	readonly cursor?: HistoryCursor | undefined;
	readonly key: string;
	readonly limit: number;
};
function entryMessage(entry: EntryLike) {
	switch (entry.type) {
		case "message":
			return entry.message ?? {};
		case "context_edit":
			return { content: entry.replacement?.content };
		case undefined:
			return { content: entry.content, summary: entry.summary };
		default:
			return { content: entry.content, summary: entry.summary };
	}
}
function visibilityIndex(projection: readonly ProjectedEntry[]) {
	const edits = contextEdits(projection.map(({ sourceEntry }) => sourceEntry));
	const visible = new Map<
		string,
		{ readonly mediaId: string; text: ProjectedEntry["messages"] | string }
	>();
	for (const { sourceEntry, messages } of projection) {
		const id = presentText(sourceEntry.id);
		if (id !== undefined && messages.length > 0) {
			visible.set(id, { mediaId: edits.get(id)?.id ?? id, text: messages });
		}
	}
	return visible;
}
function contextVisibility(project: HistorySource["projection"]) {
	let index: ReturnType<typeof visibilityIndex> | undefined;
	const visible = () => {
		index ??= visibilityIndex(project());
		return index;
	};
	const inContext = (entry: EntryLike) => {
		if (entry.type === "custom_message" && isReminderType(entry.customType)) {
			return false;
		}
		const id = (entry.type === "context_edit" ? entry.targetId : entry.id) ?? "";
		const target = visible().get(id);
		if (target === undefined) {
			return false;
		}
		const candidate = entryMessage(entry);
		// Equal MIME summaries are not proof of equal bytes. Pi's last edit owns the visible media.
		if (entry.id !== target.mediaId && journalImages(candidate.content).length > 0) {
			return false;
		}
		if (typeof target.text !== "string") {
			target.text = target.text.map(seenText).join("\n");
		}
		return target.text.includes(seenText(candidate));
	};
	return { inContext, visible };
}
type Visibility = ReturnType<typeof contextVisibility>;
type SearchProgress = {
	readonly limit: number;
	readonly add: (hit: HistoryHit) => void;
	readonly seeking: (priority: 0 | 1) => boolean;
	readonly enough: () => boolean;
	readonly remaining: () => "all" | "echoes" | "done";
	readonly fileFeed: () => FileFeed;
};
type CursorProgress =
	| { readonly kind: "seeking"; readonly cursor: HistoryCursor }
	| { readonly kind: "collecting"; readonly cursor?: HistoryCursor };
/** One archive file's newest-first hits: a bounded window per rank, closing at the seek anchor. */
export type FileFeed = {
	readonly add: (hit: HistoryHit) => void;
	readonly finish: () => readonly (readonly HistoryHit[])[];
};
/** Owns ranking, lookahead and one cursor's progress; never holds the whole archive. */
class SearchAccumulator {
	readonly groups: [HistoryHit[], HistoryHit[]] = [[], []];
	readonly limit: number;
	private progress: CursorProgress;
	private readonly fail: (message: string) => never;
	constructor(
		limit: number,
		cursor: HistoryCursor | undefined,
		fail: (message: string) => never,
	) {
		this.limit = limit;
		this.progress = cursor === undefined ? { kind: "collecting" } : { kind: "seeking", cursor };
		this.fail = fail;
	}
	get cursor(): HistoryCursor | undefined {
		return this.progress.cursor;
	}
	add(hit: HistoryHit): void {
		const progress = this.progress;
		const cursor = progress.cursor;
		if (cursor !== undefined && hit.priority < cursor[1]) {
			return;
		}
		if (progress.kind === "seeking" && hit.priority === progress.cursor[1]) {
			if (hit.id !== progress.cursor[0]) {
				return;
			}
			if (progress.cursor[2] > hit.text.length) {
				this.fail("History cursor is past the entry; restart the search without it.");
			}
			this.progress = { kind: "collecting", cursor: progress.cursor };
			if (progress.cursor[2] === hit.text.length) {
				return;
			}
		}
		if (this.groups[hit.priority].length <= this.limit) {
			this.groups[hit.priority].push(hit);
		}
	}
	seeking(priority: 0 | 1): boolean {
		return this.progress.kind === "seeking" && priority === this.progress.cursor[1];
	}
	enough(): boolean {
		return this.groups[0].length > this.limit;
	}
	remaining(): "all" | "echoes" | "done" {
		// Even off-page echoes can change the cursor space reserved for a partial hit.
		if (!this.enough() && this.cursor?.[1] !== 1) {
			return "all";
		}
		return this.groups[1].length > this.limit ? "done" : "echoes";
	}
	results(): HistoryHit[] {
		if (this.progress.kind === "seeking") {
			this.fail("History cursor entry no longer matches; restart the search without it.");
		}
		return this.groups.flat();
	}
	/**
	 * A file may hold the anchor. Its window keeps two extra hits, and a file that never reaches
	 * the anchor contributes nothing to the rank being sought.
	 */
	fileFeed(): FileFeed {
		const recent: [HistoryHit[], HistoryHit[]] = [[], []];
		let anchorHere = false;
		return {
			add: (hit) => {
				const seeking = this.seeking(hit.priority);
				if (seeking && anchorHere) {
					return;
				}
				if (seeking && hit.id === this.cursor?.[0]) {
					anchorHere = true;
				}
				const group = recent[hit.priority];
				group.push(hit);
				if (group.length > this.limit + 2) {
					group.shift();
				}
			},
			finish: () => {
				const cursor = this.cursor;
				if (cursor !== undefined && this.seeking(cursor[1]) && !anchorHere) {
					recent[cursor[1]] = [];
				}
				return recent;
			},
		};
	}
}
async function scanArchive(
	file: string,
	options: {
		readonly source: string;
		readonly subagent: boolean;
		readonly query: string;
		readonly signal?: AbortSignal | undefined;
		readonly wanted?: LineMatcher | undefined;
		readonly candidates?: ArchiveOffsets | undefined;
		readonly active?: Visibility | undefined;
	},
	accumulator: SearchProgress,
): Promise<number> {
	let skipped = 0;
	const match = (item: WindowedEntry) => {
		const hit = historyHit(item, options.query, options);
		if (hit !== undefined && options.active?.inContext(item.entry) === true) {
			skipped++;
			return;
		}
		return hit;
	};
	if (
		options.candidates !== undefined &&
		(await searchIndexed(file, options.candidates, options.signal, {
			needed(id) {
				const remaining = accumulator.remaining();
				const visible = options.active?.visible();
				if (visible === undefined || visible.size === 0) {
					return remaining;
				}
				// The active journal still owes an exact skipped count, including earlier edits.
				if (id === undefined || visible.has(id)) {
					return "all";
				}
				return remaining === "done" ? "skip" : remaining;
			},
			match(item) {
				const hit = match(item);
				if (hit !== undefined) {
					accumulator.add(hit);
				}
			},
		}))
	) {
		return skipped;
	}
	const collector = accumulator.fileFeed();
	for await (const item of sessionWindowEntries(
		file,
		options.signal,
		undefined,
		options.wanted,
	)) {
		const hit = match(item);
		if (hit !== undefined) {
			collector.add(hit);
		}
	}
	for (const group of collector.finish()) {
		for (const hit of group.toReversed()) {
			accumulator.add(hit);
		}
	}
	return skipped;
}
function archiveCurrent(scope: SessionScope) {
	return scope.detachedCurrentFile ?? scope.currentFile;
}
function searchCache(source: HistorySource, scope: SessionScope, signal?: AbortSignal) {
	signal?.throwIfAborted();
	return openArchive(
		source.agentDir?.() ?? getAgentDir(),
		dirname(destinationHistoryDir(scope, scope.cwd)),
	);
}
async function archivedMatches(
	source: HistorySource,
	search: {
		readonly query: string;
		readonly signal?: AbortSignal | undefined;
		readonly active: Visibility;
	},
	accumulator: SearchProgress,
): Promise<number> {
	const needles = prefilterNeedles(search.query);
	const wanted = needles === undefined ? undefined : needleLines(needles);
	const scope = source.projectScope();
	const currentFile = archiveCurrent(scope);
	const current = presentText(currentFile);
	let skipped = 0;
	const archive = searchCache(source, scope, search.signal);
	try {
		const scan = sessionScan(search.signal, archive);
		// A non-persisting or not-yet-flushed manager has no archive to supply its branch.
		if (current === undefined || (await scan.readHeader(current)) === undefined) {
			skipped = branchMatches(source, search.query, search.active.inContext, accumulator);
			if (accumulator.enough()) {
				return skipped;
			}
		}
		for await (const { file, source: entrySource, subagent, candidates } of scopedSessionFiles(
			{
				...scope,
				signal: search.signal,
				needles,
			},
			scan,
		)) {
			const inCurrent = current !== undefined && samePath(file, current);
			skipped += await scanArchive(
				file,
				{
					source: entrySource,
					subagent,
					query: search.query,
					signal: search.signal,
					wanted,
					candidates,
					active: inCurrent ? search.active : undefined,
				},
				accumulator,
			);
			if (accumulator.enough()) {
				break;
			}
		}
		return skipped;
	} finally {
		archive?.close();
	}
}
function branchMatches(
	source: HistorySource,
	query: string,
	inContext: (entry: EntryLike) => boolean,
	accumulator: SearchProgress,
): number {
	let skipped = 0;
	for (const item of reverseWindowEntries(source.branch())) {
		const hit = historyHit(item, query);
		if (hit === undefined) {
			continue;
		}
		if (inContext(item.entry)) {
			skipped++;
			continue;
		}
		accumulator.add(hit);
		if (accumulator.enough()) {
			break;
		}
	}
	return skipped;
}
export async function historyMatches(
	source: HistorySource,
	params: HistoryParams,
	signal: AbortSignal | undefined,
	fail: (message: string) => never,
): Promise<HistoryMatches> {
	const limit = params.limit ?? DEFAULT_SEARCH_LIMIT;
	if (limit > MAX_SEARCH_LIMIT) {
		fail(`History search limit must be between 1 and ${MAX_SEARCH_LIMIT} results per page.`);
	}
	const query = requireValue(params.query, "query", params.op).toLowerCase();
	const key = shortKey(JSON.stringify([query, params.all === true]));
	let cursor: HistoryCursor | undefined;
	try {
		cursor = decodeCursor(params.cursor, key);
	} catch {
		fail("Invalid history cursor or changed query/scope; restart the search without it.");
	}
	const accumulator = new SearchAccumulator(limit, cursor, fail);
	// Archive scans await I/O; keep their visibility snapshot at invocation time.
	const projected = params.all === true ? source.projection() : undefined;
	const active = contextVisibility(() => projected ?? source.projection());
	const skipped =
		params.all === true
			? await archivedMatches(source, { query, signal, active }, accumulator)
			: branchMatches(source, query, active.inContext, accumulator);
	return { hits: accumulator.results(), skipped, cursor, key, limit };
}
