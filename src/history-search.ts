import { dirname, resolve } from "node:path";
import type { SessionScope } from "./archive-types.ts";
import { historySearchInput, type HistoryParams } from "./history.ts";
import {
	headerReader,
	projectRunContext,
	resolveProjectLayout,
	type ProjectLayout,
} from "./session-project-scope.ts";
import { openArchive, type ArchiveCache } from "./sqlite-archive.ts";
import type { ArchiveOffsets } from "./archive-filter.ts";
import { searchIndexed } from "./archive-index.ts";
import type { LineMatcher } from "./session-lines.ts";
import {
	isReminderType,
	presentText,
	type EntryLike,
	type HistoryHit,
	type ProjectedEntry,
	type WindowedEntry,
} from "./core-contracts.ts";
import { decodeCursor, historySearchKey, type HistoryCursor } from "./history-cursor.ts";
import {
	contextEdits,
	entryQueryPrefilter,
	historyHit,
	matchesVisibleContent,
	mayProduceEcho,
	reverseWindowEntries,
	type VisibilityTarget,
} from "./history-entries.ts";
import { shortKey } from "./message-text.ts";
import { samePath } from "./paths.ts";
import {
	sessionScan,
	needleLines,
	prefilterNeedles,
	scopedSessionFiles,
	sessionWindowEntries,
} from "./session-files.ts";

export type HistorySource = {
	readonly launchScope: SessionScope;
	readonly agentDir: () => string;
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
function visibilityIndex(projection: readonly ProjectedEntry[]) {
	const edits = contextEdits(projection.map(({ sourceEntry }) => sourceEntry));
	const visible = new Map<string, VisibilityTarget>();
	for (const projected of projection) {
		const { sourceEntry, messages } = projected;
		const id = presentText(sourceEntry.id);
		// Pi projects an edit's text under its target, but forks copy every edit's own ID.
		if (id !== undefined && (messages.length > 0 || sourceEntry.type === "context_edit")) {
			visible.set(id, {
				projected,
				mediaId: edits.get(id)?.id ?? id,
			});
		}
	}
	return visible;
}
function matchesPeerSource(entry: EntryLike, source: EntryLike | undefined): boolean {
	return (
		source !== undefined &&
		source.type === entry.type &&
		presentText(source.timestamp) !== undefined &&
		source.timestamp === entry.timestamp &&
		(entry.type !== "context_edit" || source.targetId === entry.targetId)
	);
}
function contextVisibility(project: HistorySource["projection"]) {
	let index: ReturnType<typeof visibilityIndex> | undefined;
	const skipped = new Set<string>();
	const visible = () => {
		index ??= visibilityIndex(project());
		return index;
	};
	const skip = (entry: EntryLike, peer = false) => {
		if (entry.id === undefined || !contextEligible(entry)) {
			return false;
		}
		const current = visible();
		if (peer && !matchesPeerSource(entry, current.get(entry.id)?.projected.sourceEntry)) {
			return false;
		}
		const id = (entry.type === "context_edit" ? entry.targetId : entry.id) ?? "";
		const target = current.get(id);
		if (target === undefined || !matchesVisibleContent(entry, target)) {
			return false;
		}
		skipped.add(entry.id);
		return true;
	};
	return { skip, visible, skipped };
}
function contextEligible(entry: EntryLike): boolean {
	if (
		entry.type === "message" &&
		entry.message?.role === "bashExecution" &&
		entry.message.excludeFromContext === true
	) {
		return false;
	}
	return !(entry.type === "custom_message" && isReminderType(entry.customType));
}
type Visibility = ReturnType<typeof contextVisibility>;
type SearchProgress = {
	readonly cursor: HistoryCursor | undefined;
	readonly add: (hit: HistoryHit) => void;
	readonly anchor: () => HistoryCursor | undefined;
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
	anchor(): HistoryCursor | undefined {
		return this.progress.kind === "seeking" ? this.progress.cursor : undefined;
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
		return this.cursor?.[1] === 1
			? this.groups[1].length > this.limit
			: this.groups[0].length > this.limit;
	}
	remaining(): "all" | "echoes" | "done" {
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
function skipAheadOfAnchor(
	anchor: HistoryCursor | undefined,
	id: string | undefined,
	suffix: string,
	echo: boolean,
): boolean {
	if (anchor === undefined || id === undefined) {
		return false;
	}
	const isAnchor = `${id}${suffix}` === anchor[0];
	return anchor[1] === 1 ? !echo || !isAnchor : !echo && !isAnchor;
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
		readonly active: Visibility;
		readonly peer: boolean;
	},
	accumulator: SearchProgress,
): Promise<void> {
	const match = (item: WindowedEntry) => {
		const hit = historyHit(item, options.query, options);
		return hit !== undefined && !options.active.skip(item.entry, options.peer)
			? hit
			: undefined;
	};
	const suffix = options.source === "" ? "" : `@${shortKey(options.source)}`;
	const countSkipped = accumulator.cursor === undefined;
	if (
		options.candidates !== undefined &&
		(await searchIndexed(file, options.candidates, options.signal, {
			needed(id, visibleId, echo) {
				const remaining = accumulator.remaining();
				const visible = countSkipped ? options.active.visible() : undefined;
				const hasVisible = visible !== undefined && visible.size > 0;
				if (hasVisible && visibleId !== undefined && visible.has(visibleId)) {
					// Count visible matches outside the page without re-reading known duplicates.
					return remaining === "done" &&
						id !== undefined &&
						options.active.skipped.has(id)
						? "skip"
						: "all";
				}
				if (remaining === "done") {
					return hasVisible ? "skip" : "done";
				}
				return skipAheadOfAnchor(accumulator.anchor(), id, suffix, echo)
					? "skip"
					: remaining;
			},
			match(item) {
				const hit = match(item);
				if (hit !== undefined) {
					accumulator.add(hit);
				}
			},
		}))
	) {
		return;
	}
	const collector = accumulator.fileFeed();
	for await (const item of sessionWindowEntries(
		file,
		options.signal,
		undefined,
		options.wanted,
	)) {
		if (accumulator.cursor?.[1] === 1 && !mayProduceEcho(item.entry)) {
			continue;
		}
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
}
function archiveCurrent(scope: SessionScope) {
	return scope.detachedCurrentFile ?? scope.currentFile;
}
export async function openArchiveScan(
	agentDir: string,
	scope: SessionScope,
	signal?: AbortSignal,
	eagerLayout = false,
): Promise<{
	readonly archive: ArchiveCache;
	readonly scan: ReturnType<typeof sessionScan>;
	readonly layout: ProjectLayout | undefined;
}> {
	signal?.throwIfAborted();
	// The launch root is known before reading any journal. Cache the ancestry there
	// so the next process can resolve the layout without reopening those headers.
	const run = projectRunContext(scope);
	const root = run?.sessionsRoot ?? dirname(resolve(scope.dir));
	let local = openArchive(agentDir, root);
	try {
		const probe = sessionScan(signal, local);
		// Runs already know their root. Defer sibling discovery until the branch needs it.
		const layout =
			run === undefined || eagerLayout
				? await resolveProjectLayout(scope, probe.readHeader)
				: undefined;
		if (layout === undefined || samePath(layout.sessionsRoot, root)) {
			return { archive: local, scan: probe, layout };
		}
		// A custom-directory fork indexes runs under its ancestor's sessions root.
		const archive = openArchive(agentDir, layout.sessionsRoot);
		local.close();
		local = archive;
		const scan = { known: probe.known, readHeader: headerReader(signal, probe.known, archive) };
		return { archive, scan, layout };
	} catch (error) {
		local.close();
		throw error;
	}
}
async function archivedMatches(
	source: HistorySource,
	scope: SessionScope,
	search: {
		readonly query: string;
		readonly signal?: AbortSignal | undefined;
		readonly active: Visibility;
	},
	accumulator: SearchProgress,
): Promise<void> {
	const needles = prefilterNeedles(search.query);
	const wanted = needles === undefined ? undefined : needleLines(needles);
	const currentFile = archiveCurrent(scope);
	const current = presentText(currentFile);
	const agentDir = source.agentDir();
	const { archive, scan, layout } = await openArchiveScan(agentDir, scope, search.signal);
	try {
		// A non-persisting or not-yet-flushed manager has no archive to supply its branch.
		if (current === undefined || (await scan.readHeader(current)) === undefined) {
			branchMatches(source, search.query, search.active, accumulator, search.signal);
			if (accumulator.enough()) {
				return;
			}
		}
		for await (const { file, source: entrySource, subagent, candidates } of scopedSessionFiles(
			{
				...scope,
				agentDir,
				signal: search.signal,
				needles,
			},
			scan,
			layout,
		)) {
			await scanArchive(
				file,
				{
					source: entrySource,
					subagent,
					query: search.query,
					signal: search.signal,
					wanted,
					candidates,
					active: search.active,
					peer: current === undefined || !samePath(file, current),
				},
				accumulator,
			);
			if (accumulator.enough()) {
				break;
			}
		}
	} finally {
		archive.close();
	}
}
function branchMatches(
	source: HistorySource,
	query: string,
	active: Visibility,
	accumulator: SearchProgress,
	signal: AbortSignal | undefined,
): void {
	const include = entryQueryPrefilter(query);
	for (const item of reverseWindowEntries(source.branch(), include, signal)) {
		signal?.throwIfAborted();
		const hit = historyHit(item, query);
		if (hit === undefined || active.skip(item.entry)) {
			continue;
		}
		accumulator.add(hit);
		if (accumulator.enough()) {
			break;
		}
	}
}
export async function historyMatches(
	source: HistorySource,
	params: HistoryParams,
	signal: AbortSignal | undefined,
	fail: (message: string) => never,
): Promise<HistoryMatches> {
	signal?.throwIfAborted();
	const input = historySearchInput(params, fail);
	const { limit } = input;
	const query = input.query.toLowerCase();
	const scope = params.all === true ? source.projectScope() : undefined;
	const key = historySearchKey(query, scope?.dir);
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
	if (scope !== undefined) {
		await archivedMatches(source, scope, { query, signal, active }, accumulator);
	} else {
		branchMatches(source, query, active, accumulator, signal);
	}
	signal?.throwIfAborted();
	return {
		hits: accumulator.results(),
		skipped: active.skipped.size,
		cursor,
		key,
		limit,
	};
}
