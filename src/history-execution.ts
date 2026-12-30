import { dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { searchIndexed } from "./archive-index.ts";
import { ripgrepFilter } from "./archive-filter.ts";
import { requireValue, type WindowedEntry } from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import { toWindowedEntry, windowProjection } from "./history-entries.ts";
import { historyReadPage, searchPage } from "./history-pages.ts";
import { historyMatches, openArchiveScan, type HistorySource } from "./history-search.ts";
import type { HistoryParams, HistorySnapshot } from "./history.ts";
import type { SessionScope } from "./archive-types.ts";
import { journalImageReader, queryExecutionCwd, resolveAgentDir, type EventHost } from "./host.ts";
import type { TextResult } from "./ui/display.ts";
import type { PageAccess } from "./paging.ts";
import { pathComparisonKey } from "./paths.ts";
import {
	currentSessionFile,
	needleLines,
	scopedSessionFiles,
	sessionScan,
	sessionWindowEntries,
	type ScopedSessionFile,
} from "./session-files.ts";
import { destinationHistoryDir } from "./session-project-scope.ts";
import { encodedCwd, historyProjectCwd } from "./session-discovery.ts";

type LocatedEntry = {
	readonly file?: string;
	readonly item: WindowedEntry;
	readonly source: string;
	readonly subagent: boolean;
};
function entryReference(id: string): {
	readonly entryId: string;
	readonly fileKey?: string | undefined;
} {
	const separator = id.lastIndexOf("@");
	const fileKey = id.slice(separator + 1);
	return separator > 0 && /^[A-Za-z0-9_-]{10}$/u.test(fileKey)
		? { entryId: id.slice(0, separator), fileKey }
		: { entryId: id };
}
function branchEntry(
	source: HistorySource,
	id: string,
	signal: AbortSignal | undefined,
): WindowedEntry | undefined {
	const project = windowProjection();
	for (const entry of source.branch()) {
		signal?.throwIfAborted();
		const state = project(entry);
		const item =
			entry.id === id ? toWindowedEntry(source.entry(id) ?? entry, state) : undefined;
		if (item !== undefined) {
			return item;
		}
	}
	return undefined;
}
async function prefilterCurrentFile(
	journal: ScopedSessionFile,
	needles: readonly string[] | undefined,
	agentDir: string,
	scan: ReturnType<typeof sessionScan>,
	signal: AbortSignal | undefined,
): Promise<ScopedSessionFile | undefined> {
	const file = resolve(journal.file);
	const info = scan.known.get(file);
	if (needles === undefined || info === undefined) {
		return journal;
	}
	const filter = ripgrepFilter(dirname(file), needles, signal, agentDir);
	const matches = await filter([{ file, info }]);
	return matches.has(file) ? { ...journal, candidates: matches.get(file) } : undefined;
}
async function* entryFiles(
	source: HistorySource,
	fileKey: string | undefined,
	needles: readonly string[] | undefined,
	signal: AbortSignal | undefined,
): AsyncGenerator<ScopedSessionFile> {
	let scope: SessionScope | Error;
	try {
		scope = source.projectScope();
	} catch (error) {
		scope = error instanceof Error ? error : new Error(String(error));
	}
	// The open journal can have both launch-relative and detached locators. Check them
	// before searching peers, even if change_dir selected a different or missing project.
	if (scope instanceof Error) {
		const scan = sessionScan(signal);
		const file = await currentSessionFile(source.launchScope, fileKey, scan.readHeader);
		if (file !== undefined) {
			const current = await prefilterCurrentFile(
				file,
				needles,
				source.agentDir(),
				scan,
				signal,
			);
			if (current !== undefined) {
				yield current;
			}
		}
		throw scope;
	}
	const agentDir = source.agentDir();
	const { archive, scan, layout } = await openArchiveScan(
		agentDir,
		scope,
		signal,
		fileKey !== undefined,
	);
	try {
		const visited = new Set<string>();
		if (fileKey !== undefined) {
			const file = await currentSessionFile(
				source.launchScope,
				fileKey,
				scan.readHeader,
				scope === source.launchScope ? layout : undefined,
			);
			if (file !== undefined) {
				visited.add(pathComparisonKey(file.file));
				const current = await prefilterCurrentFile(file, needles, agentDir, scan, signal);
				if (current !== undefined) {
					yield current;
				}
			}
		}
		for await (const file of scopedSessionFiles(
			{
				...scope,
				signal,
				fileKey,
				agentDir,
				needles,
			},
			scan,
			layout,
		)) {
			const key = pathComparisonKey(file.file);
			if (!visited.has(key)) {
				visited.add(key);
				yield file;
			}
		}
	} finally {
		archive.close();
	}
}
async function indexedEntry(
	journal: ScopedSessionFile,
	entryId: string,
	signal: AbortSignal | undefined,
): Promise<{ readonly covered: boolean; readonly item: WindowedEntry | undefined }> {
	if (journal.candidates === undefined) {
		return { covered: false, item: undefined };
	}
	let item: WindowedEntry | undefined;
	const covered = await searchIndexed(journal.file, journal.candidates, signal, {
		needed: (id) => {
			if (item !== undefined) {
				return "done";
			}
			return id === undefined || id === entryId ? "all" : "skip";
		},
		match: (candidate) => {
			if (candidate.entry.id === entryId && item === undefined) {
				item = candidate;
			}
		},
	});
	return { covered, item };
}
async function findEntry(
	source: HistorySource,
	id: string,
	signal?: AbortSignal,
): Promise<LocatedEntry> {
	signal?.throwIfAborted();
	const current = branchEntry(source, id, signal);
	if (current !== undefined) {
		return { item: current, source: "", subagent: false };
	}
	const { entryId, fileKey } = entryReference(id);
	// For this alphabet, only a Unicode escape can hide some or all of the raw ID.
	// Include escaped candidates up front so a newer escaped duplicate also beats a raw match.
	const needles = /^[\w-]+$/u.test(entryId) ? [entryId, "\\u"] : undefined;
	const wanted = needles === undefined ? undefined : needleLines(needles);
	for await (const journal of entryFiles(source, fileKey, needles, signal)) {
		const indexed = await indexedEntry(journal, entryId, signal);
		if (indexed.item !== undefined) {
			return { ...journal, item: indexed.item };
		}
		if (indexed.covered) {
			continue;
		}
		const entries = sessionWindowEntries(
			journal.file,
			signal,
			(entry) => entry.id === entryId,
			wanted,
		);
		let item: WindowedEntry | undefined;
		for await (const candidate of entries) {
			item = candidate;
		}
		if (item !== undefined) {
			return { ...journal, item };
		}
	}
	throw new Error(
		`No history entry "${id}" in this session or this project's other sessions. Pass an id exactly as history search prints it, such as 1a2f07de, or 1a2f07de@Ab3dE5fG7h from another session; search first when you only have text or a timestamp.`,
	);
}
function fallbackHistoryCwd(headerCwd: string | undefined, contextCwd: string): string {
	return headerCwd !== undefined && headerCwd !== "" ? headerCwd : contextCwd;
}
function historySource(
	events: EventHost | undefined,
	ctx: ExtensionContext,
	snapshot: HistorySnapshot,
): HistorySource {
	const manager = ctx.sessionManager;
	let agentDir: string | undefined;
	const archiveAgentDir = () => {
		agentDir ??= resolveAgentDir(ctx);
		return agentDir;
	};
	let launch: SessionScope | undefined;
	const launchScope = () => {
		if (launch === undefined) {
			const header = manager.getHeader();
			const cwd = resolve(fallbackHistoryCwd(header?.cwd, ctx.cwd));
			const dir = manager.getSessionDir();
			launch = {
				dir: dir === "" ? join(archiveAgentDir(), "sessions", encodedCwd(cwd)) : dir,
				cwd,
				currentFile: manager.getSessionFile(),
				currentSessionId: header?.id,
				parentSession: header?.parentSession,
			};
		}
		return launch;
	};
	return {
		get launchScope() {
			return launchScope();
		},
		agentDir: archiveAgentDir,
		projectScope: () => {
			const scope = launchScope();
			const queried = queryExecutionCwd(events, ctx);
			const cwd = queried.active
				? historyProjectCwd(scope.cwd, queried.resolve())
				: scope.cwd;
			return cwd === scope.cwd
				? scope
				: {
						dir: destinationHistoryDir(scope, cwd),
						cwd,
						currentSessionId: scope.currentSessionId,
						detachedCurrentFile: scope.currentFile,
					};
		},
		branch: () => snapshot.branch,
		entry: (id) => manager.getEntry(id),
		projection: snapshot.projection,
	};
}

export async function executeHistory(
	params: HistoryParams,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
	{
		events,
		snapshot,
		policy,
		pages,
		sdk,
	}: {
		readonly events: EventHost;
		readonly snapshot: HistorySnapshot;
		readonly policy: (ctx: ExtensionContext) => PolicyContext;
		readonly pages: PageAccess;
		readonly sdk: unknown;
	},
): Promise<TextResult> {
	signal?.throwIfAborted();
	const source = historySource(events, ctx, snapshot);
	if (params.op === "search") {
		const fail = (message: string): never => pages.error(policy(ctx), message);
		const matches = await historyMatches(source, params, signal, fail);
		return searchPage(matches, params, policy(ctx), pages);
	}
	const id = requireValue(params.id, "id", params.op);
	const located = await findEntry(source, id, signal);
	return historyReadPage(
		located.item,
		params,
		{ host: policy(ctx), pages },
		{
			source: located.source,
			subagent: located.subagent,
			readBlob:
				located.file === undefined ? undefined : journalImageReader(ctx, located.file, sdk),
		},
	);
}
