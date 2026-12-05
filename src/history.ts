import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { toolCards } from "../ui.ts";
import { requireValue, type PolicyContext, type WindowedEntry } from "./contracts.ts";
import { toWindowedEntry, windowProjection } from "./history-entries.ts";
import { historyReadPage, searchPage } from "./history-pages.ts";
import { historyMatches, historyParameters, type HistorySource } from "./history-search.ts";
import { queryExecutionCwd, sessionBranchMetadata, type EventHost } from "./host.ts";
import type { PageAccess } from "./paging.ts";
import {
	currentSessionFile,
	scopedSessionFiles,
	sessionWindowEntries,
	type ScopedSessionFile,
	type SessionScope,
} from "./session-files.ts";
import { destinationHistoryDir, historyProjectCwd } from "./session-project-scope.ts";

type LocatedEntry = {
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
		const windowId = project(entry);
		const item =
			entry.id === id ? toWindowedEntry(source.entry?.(id) ?? entry, windowId) : undefined;
		if (item !== undefined) {
			return item;
		}
	}
	return undefined;
}
async function readFileEntry(
	{ file, source, subagent }: ScopedSessionFile,
	id: string,
	signal: AbortSignal | undefined,
): Promise<LocatedEntry | undefined> {
	for await (const item of sessionWindowEntries(file, signal, (entry) => entry.id === id)) {
		return { item, source, subagent };
	}
	return undefined;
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
	let scope: SessionScope;
	try {
		scope = source.projectScope();
	} catch (error) {
		// A missing execution directory cannot invalidate a locator for our own journal.
		const file = await currentSessionFile(source.launchScope, fileKey, signal);
		const located = file === undefined ? undefined : await readFileEntry(file, entryId, signal);
		if (located !== undefined) {
			return located;
		}
		throw error;
	}
	for await (const file of scopedSessionFiles({
		...scope,
		signal,
		fileKey,
		needles:
			fileKey === undefined && /^[\w-]+$/.test(entryId) ? [`"id":"${entryId}"`] : undefined,
	})) {
		const located = await readFileEntry(file, entryId, signal);
		if (located !== undefined) {
			return located;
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
	const getEntry = (manager as { readonly getEntry?: (id: string) => unknown }).getEntry;
	const launchScope: SessionScope = {
		dir: manager.getSessionDir(),
		cwd: resolve(fallbackHistoryCwd(header?.cwd, ctx.cwd)),
		currentFile: manager.getSessionFile(),
		currentSessionId: header?.id,
		parentSession: header?.parentSession,
	};
	return {
		launchScope,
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
		branch: () => sessionBranchMetadata(manager),
		entry:
			typeof getEntry === "function"
				? (id) => manager.getEntry(id)
				: (id) => manager.getBranch().find((candidate) => candidate.id === id),
		projection: () => manager.buildSessionProjection().entries,
	};
}
export function registerHistory(
	pi: ExtensionAPI,
	policy: (ctx: ExtensionContext) => PolicyContext,
	pages: PageAccess,
): void {
	pi.registerTool({
		name: "history",
		label: "History",
		...toolCards("history"),
		description:
			"Search or read earlier session entries, including previous context windows. search skips entries still in your active context and lists original content before recovery echoes, newest first; all=true also searches this project's other sessions and subagent runs. search pages with cursor; limit is a search result count only. read takes an entry id exactly as search printed it. Omit limit and continue with the returned offset and imageOffset, if shown.",
		promptSnippet: "recover earlier conversation that left the active context window",
		promptGuidelines: [
			"Use history search first, then history read with the entry id exactly as printed",
		],
		parameters: historyParameters,
		async execute(...[, params, signal, , ctx]) {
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
				{ source: located.source, subagent: located.subagent },
			);
		},
	});
}
