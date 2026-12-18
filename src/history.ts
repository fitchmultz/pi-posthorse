import { join, resolve } from "node:path";
import {
	buildSessionProjection,
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { toolCards } from "../ui.ts";
import { requireValue, type PolicyContext, type WindowedEntry } from "./contracts.ts";
import { toWindowedEntry, windowProjection } from "./history-entries.ts";
import { historyReadPage, searchPage } from "./history-pages.ts";
import {
	historyMatches,
	historyParameters,
	prepareHistoryArguments,
	type HistorySource,
} from "./history-search.ts";
import {
	journalImageReader,
	queryExecutionCwd,
	sessionAgentDir,
	sessionBranchMetadata,
	type EventHost,
} from "./host.ts";
import type { PageAccess } from "./paging.ts";
import {
	currentSessionFile,
	scopedSessionFiles,
	sessionWindowEntries,
	type ScopedSessionFile,
	type SessionScope,
} from "./session-files.ts";
import { destinationHistoryDir, encodedCwd, historyProjectCwd } from "./session-project-scope.ts";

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
	const separator = id.indexOf("@");
	return {
		entryId: separator < 0 ? id : id.slice(0, separator),
		fileKey: separator < 0 ? undefined : id.slice(separator + 1),
	};
}
function branchEntry(source: HistorySource, id: string): WindowedEntry | undefined {
	const project = windowProjection();
	for (const entry of source.branch()) {
		const state = project(entry);
		const item =
			entry.id === id ? toWindowedEntry(source.entry(id) ?? entry, state) : undefined;
		if (item !== undefined) {
			return item;
		}
	}
	return undefined;
}
async function* entryFiles(
	source: HistorySource,
	entryId: string,
	fileKey: string | undefined,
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
	if (fileKey !== undefined || scope instanceof Error) {
		const file = await currentSessionFile(source.launchScope, fileKey, signal);
		if (file !== undefined) {
			yield file;
		}
	}
	if (scope instanceof Error) {
		throw scope;
	}
	yield* scopedSessionFiles({
		...scope,
		signal,
		fileKey,
		needles:
			fileKey === undefined && /^[\w-]+$/.test(entryId) ? [`"id":"${entryId}"`] : undefined,
	});
}
async function findEntry(
	source: HistorySource,
	id: string,
	signal?: AbortSignal,
): Promise<LocatedEntry> {
	const { entryId, fileKey } = entryReference(id);
	const current = fileKey === undefined ? branchEntry(source, entryId) : undefined;
	if (current !== undefined) {
		return { item: current, source: "", subagent: false };
	}
	for await (const journal of entryFiles(source, entryId, fileKey, signal)) {
		const entries = sessionWindowEntries(journal.file, signal, (entry) => entry.id === entryId);
		for await (const item of entries) {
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
function historySource(events: EventHost | undefined, ctx: ExtensionContext): HistorySource {
	const manager = ctx.sessionManager;
	const header = manager.getHeader();
	const launchCwd = resolve(fallbackHistoryCwd(header?.cwd, ctx.cwd));
	const dir = manager.getSessionDir();
	let snapshot: readonly SessionEntry[] | undefined;
	const branch = () => {
		snapshot ??=
			manager.getLeafId() === null ? [] : sessionBranchMetadata<SessionEntry>(manager);
		return snapshot;
	};
	const launchScope: SessionScope = {
		dir: dir === "" ? join(sessionAgentDir(manager), "sessions", encodedCwd(launchCwd)) : dir,
		cwd: launchCwd,
		currentFile: manager.getSessionFile(),
		currentSessionId: header?.id,
		parentSession: header?.parentSession,
	};
	return {
		launchScope,
		agentDir: () => sessionAgentDir(manager),
		projectScope: () => {
			const queried = queryExecutionCwd(events, ctx);
			const cwd = queried.active
				? historyProjectCwd(launchScope.cwd, queried.resolve())
				: launchScope.cwd;
			return cwd === launchScope.cwd
				? launchScope
				: {
						dir: destinationHistoryDir(launchScope, cwd),
						cwd,
						detachedCurrentFile: launchScope.currentFile,
					};
		},
		branch,
		entry: (id) => manager.getEntry(id),
		// The native manager materializes the active images before projecting (even edited-away
		// ones). Run Pi's same projector on deferred metadata. Respect custom host projections.
		projection: () =>
			manager instanceof SessionManager
				? buildSessionProjection([...branch()]).entries
				: manager.buildSessionProjection().entries,
	};
}
const historyToolParameters: TSchema = historyParameters;

export function registerHistory(
	pi: ExtensionAPI,
	policy: (ctx: ExtensionContext) => PolicyContext,
	pages: PageAccess,
	sdk?: unknown,
): void {
	pi.registerTool({
		name: "history",
		label: "History",
		...toolCards("history", prepareHistoryArguments),
		description:
			"Search or read earlier session entries, including previous context windows. search skips entries still in active context and lists original content before recovery echoes, newest first (all=true includes this project's other sessions and child runs); page search with cursor (limit caps result count). For read, omit limit and continue with the returned offset and imageOffset.",
		promptSnippet: "recover earlier conversation that left the active context window",
		promptGuidelines: [
			"Use history search first, then history read with the entry id exactly as printed",
		],
		parameters: historyToolParameters,
		prepareArguments: prepareHistoryArguments,
		async execute(...[, rawParams, signal, , ctx]) {
			if (!Check(historyParameters, rawParams)) {
				throw new Error("Invalid history arguments.");
			}
			const params = rawParams;
			const source = historySource(pi.events, ctx);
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
						located.file === undefined
							? undefined
							: journalImageReader(ctx.sessionManager, located.file, sdk),
				},
			);
		},
	});
}
