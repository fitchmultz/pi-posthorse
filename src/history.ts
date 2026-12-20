import {
	buildSessionProjection,
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { toolCards } from "../ui.ts";
import { isRecord, type Immutable, type PolicyContext, type ProjectedEntry } from "./contracts.ts";
import { sessionBranchMetadata } from "./host.ts";
import type { PageAccess } from "./paging.ts";

export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;

const historyParameters = Type.Object(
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
function prepareHistoryArguments(args: unknown): unknown {
	if (!isRecord(args) || !Object.hasOwn(args, "operation") || args.operation === undefined) {
		return args;
	}
	if (Object.hasOwn(args, "op") && args.op !== undefined && args.op !== args.operation) {
		return args;
	}
	const { operation, ...rest } = args;
	return { ...rest, op: operation };
}
const historyToolParameters: TSchema = historyParameters;

export type HistorySnapshot = {
	readonly branch: readonly SessionEntry[];
	readonly projection: () => readonly ProjectedEntry[];
};

function captureHistory(
	params: HistoryParams,
	manager: ExtensionContext["sessionManager"],
): HistorySnapshot {
	if (params.op === "read" && params.id?.includes("@") === true) {
		return { branch: [], projection: () => [] };
	}
	const branch = manager.getLeafId() === null ? [] : sessionBranchMetadata<SessionEntry>(manager);
	if (params.op === "read") {
		return { branch, projection: () => [] };
	}
	// Only native sessions can project the captured metadata lazily. Custom hosts read live state.
	if (manager instanceof SessionManager) {
		return { branch, projection: () => buildSessionProjection([...branch]).entries };
	}
	const projected = manager.buildSessionProjection().entries;
	return { branch, projection: () => projected };
}

// Pi's TypeScript loader can expose partially initialized exports to a second
// concurrent import. Parallel first-use tool calls must await the same evaluation.
const loadHistory = () => import("./history-execution.ts");
let execution: ReturnType<typeof loadHistory> | undefined;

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
			// An edit can change the visible context even while a cached import yields.
			const snapshot = captureHistory(rawParams, ctx.sessionManager);
			execution ??= loadHistory().catch((error: unknown) => {
				execution = undefined;
				throw error;
			});
			const { executeHistory } = await execution;
			return executeHistory(rawParams, signal, ctx, {
				events: pi.events,
				snapshot,
				policy,
				pages,
				sdk,
			});
		},
	});
}
