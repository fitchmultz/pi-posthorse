import {
	DEFAULT_COMPACTION_SETTINGS,
	type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import { activeBoundaryIndex, contextStart } from "./boundary.ts";
import { freshWindowTokens } from "./budget.ts";
import {
	completedAssistant,
	isSkippedAssistantMessage,
	pendingTurnStart,
	retentionCosts,
	type Costs,
} from "./retention-cost.ts";
import {
	MIN_PAGE_CHARS,
	automaticHandoffCap,
	type EntryLike,
	type MessageLike,
} from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import type { RecoveryEvidenceCollector } from "./host.ts";
import type { NotesRecovery } from "./note-evidence.ts";
import {
	PROVIDER_SUMMARY_TOKENS,
	providerSummaryInstructions,
	type ProviderSummaryRequest,
	type ProviderSummaryScope,
} from "./provider-summary.ts";
import { buildAutoRecovery } from "./recovery.ts";
import {
	compactionFileLists,
	type PreparationFileOps,
	type ReconciledFileLists,
} from "./recovery-working-set.ts";
import type { RetainedTail } from "./retained-tail.ts";

type RecoveryCapacity = {
	readonly sessionId?: string | undefined;
	readonly host: PolicyContext;
	readonly toolTokens: number;
	readonly pendingMessages?: readonly MessageLike[];
	readonly firstKeptEntryId?: string | undefined;
	readonly reservePending?: boolean;
	readonly notes?: NotesRecovery | undefined;
	readonly cwd?: string | undefined;
	readonly fileOps?: PreparationFileOps | undefined;
	readonly collectEvidence?: RecoveryEvidenceCollector | undefined;
	readonly providerSummary?: ProviderSummaryScope | undefined;
};
type ProjectionEntry = Readonly<ProjectedSessionEntry>;
const CUT_ROLES = new Set([
	"user",
	"assistant",
	"bashExecution",
	"custom",
	"branchSummary",
	"compactionSummary",
]);
function visibleMessages(entry: ProjectionEntry) {
	return entry.messages.filter((message) => message.role !== "system");
}
function replayedMessages(entry: ProjectionEntry) {
	return entry.messages.filter(
		(message) => message.role !== "system" && !isSkippedAssistantMessage(message),
	);
}
function safeStart(entry: ProjectionEntry): boolean {
	return (
		entry.sourceEntry.type !== "compaction" &&
		replayedMessages(entry).some((message) => CUT_ROLES.has(message.role))
	);
}
/**
 * A prefix summary block stands for the request that produced the tail's first message, so
 * that message must be a reply the provider completed.
 */
function assistantStart(entry: ProjectionEntry): boolean {
	const [first] = replayedMessages(entry);
	return (
		entry.sourceEntry.type !== "compaction" && first !== undefined && completedAssistant(first)
	);
}
/** An ordinary message may straddle the target. A consumed attachment must fit in full. */
function projectedCut(costs: Costs, keep: number): number {
	let content = 0;
	let start = costs.length;
	for (let index = costs.length - 1; index >= 0; index--) {
		const cost = costs[index];
		if (cost === undefined) {
			continue;
		}
		content += cost.content;
		if (cost.media && content > keep) {
			break;
		}
		if (safeStart(cost.entry)) {
			start = index;
		}
		if (content >= keep && start < costs.length) {
			break;
		}
	}
	return start;
}
function recentTokens(host: PolicyContext): number {
	return (
		host.getCompactionSettings().keepRecentTokens ??
		DEFAULT_COMPACTION_SETTINGS.keepRecentTokens
	);
}
/** Pi cannot prepare a manual compaction if nothing visible precedes the cut. */
export function fitsRecentTail(
	projected: readonly ProjectionEntry[],
	host: PolicyContext,
): boolean {
	const keep = recentTokens(host);
	if (!Number.isFinite(keep) || keep <= 0) {
		return false;
	}
	const offset = activeBoundaryIndex(projected) + 1;
	const entries = projected.slice(offset);
	const cut = projectedCut(retentionCosts(projected, host.estimationModel).slice(offset), keep);
	if (cut <= 0) {
		return true;
	}
	return !entries.slice(0, cut).some((entry) => visibleMessages(entry).length > 0);
}
function pairSuffixMessage(
	message: ProjectionEntry["messages"][number] | undefined,
	needResult: Set<string>,
	matched: Set<string>,
): boolean {
	if (message?.role === "toolResult") {
		const id = message.toolCallId;
		// One call cannot satisfy two consecutive results for this ID.
		if (needResult.has(id)) {
			return false;
		}
		needResult.add(id);
		matched.clear();
	} else if (message?.role === "assistant") {
		if (isSkippedAssistantMessage(message)) {
			// Pi omits aborted, errored, and empty-truncated assistant attempts from provider
			// requests, so they neither create dangling calls nor satisfy later tool results.
			return true;
		}
		for (const part of message.content) {
			if (part.type !== "toolCall") {
				continue;
			}
			if (needResult.delete(part.id)) {
				matched.add(part.id);
			} else if (!matched.has(part.id)) {
				// Prepending messages cannot supply a later result for this call.
				return false;
			}
		}
	} else if (message !== undefined && CUT_ROLES.has(message.role)) {
		if (needResult.size > 0) {
			return false;
		}
		matched.clear();
	}
	return true;
}

/** Resolve missing calls from right to left; once a suffix cannot be repaired, earlier cuts fail too. */
function pairedSuffixes(entries: readonly ProjectionEntry[]): readonly boolean[] {
	const paired = Array<boolean>(entries.length + 1).fill(false);
	paired[entries.length] = true;
	const needResult = new Set<string>();
	const matched = new Set<string>();
	let valid = true;
	for (let index = entries.length - 1; index >= 0 && valid; index--) {
		const messages = entries[index]?.messages ?? [];
		for (let m = messages.length - 1; m >= 0 && valid; m--) {
			valid = pairSuffixMessage(messages[m], needResult, matched);
		}
		paired[index] = valid && needResult.size === 0;
	}
	return paired;
}
function boundedTail(
	costs: Costs,
	start: number,
	pending: number,
	options: {
		maxTokens: number;
		requiresAssistantStart: boolean;
		preserveThinking: boolean;
		paired: readonly boolean[];
	},
): RetainedTail | undefined {
	const weights = costs.slice(start, pending).map((cost) => {
		if (!cost.opaque) {
			return cost.content;
		}
		return options.preserveThinking ? cost.replay : cost.strippedReplay;
	});
	let tokens = weights.reduce((sum, weight) => sum + weight, 0);
	for (let index = start; index <= pending; index++) {
		const cost = costs[index];
		if (cost === undefined) {
			break;
		}
		const { entry } = cost;
		const requiresAssistantStart =
			options.requiresAssistantStart && (index < pending || assistantStart(entry));
		const valid = requiresAssistantStart ? assistantStart(entry) : safeStart(entry);
		if (valid && tokens <= options.maxTokens && options.paired[index] === true) {
			return {
				firstKeptEntryId: entry.sourceEntry.id,
				ids: new Set(
					costs.slice(index).map(({ entry: retained }) => retained.sourceEntry.id),
				),
				requiresAssistantStart,
				tokens,
			};
		}
		tokens -= weights[index - start] ?? 0;
	}
	return pending < costs.length
		? undefined
		: { firstKeptEntryId: undefined, ids: new Set(), requiresAssistantStart: false, tokens: 0 };
}
function retainedTail(
	costs: Costs,
	capacity: RecoveryCapacity,
	pending: number,
	maxTokens: number,
	paired: readonly boolean[],
): RetainedTail | undefined {
	const keep = recentTokens(capacity.host);
	const prepared =
		capacity.firstKeptEntryId === undefined
			? -1
			: costs.findIndex(({ entry }) => entry.sourceEntry.id === capacity.firstKeptEntryId);
	const history = costs.slice(0, pending);
	const start =
		!Number.isFinite(keep) || keep <= 0 ? pending : historyCut(costs, history, keep, prepared);
	return boundedTail(costs, Math.min(start, pending), pending, {
		maxTokens: Math.max(0, maxTokens),
		requiresAssistantStart: capacity.providerSummary === "prefix",
		preserveThinking: capacity.providerSummary !== undefined,
		paired,
	});
}
function hasSkippedAssistant(entry: ProjectionEntry): boolean {
	return entry.messages.some(isSkippedAssistantMessage);
}
function historyCut(costs: Costs, history: Costs, keep: number, prepared: number): number {
	if (prepared < 0) {
		return projectedCut(history, keep);
	}
	const cut = projectedCut(history, keep);
	// A skipped assistant at or after the cut (including when the host rewound past
	// zero-message metadata before it or priced phantom partial args) invalidates the
	// host's prepared cut on older/official SDKs.
	if (costs.slice(Math.min(cut, prepared)).some(({ entry }) => hasSkippedAssistant(entry))) {
		return cut;
	}
	// A provider-aware media cut can be more precise than even a measured fallback.
	if (history.some((cost) => cost.media)) {
		// An opaque reply that falls before the media cut cannot inflate the cost
		// of its suffix: the host's backward scan never needs to price that reply.
		return history.slice(cut).some((cost) => cost.opaque) ? cut : Math.max(prepared, cut);
	}
	return history.some((cost) => cost.opaque) ? cut : prepared;
}
function pendingMediaStart(
	costs: Costs,
	entries: readonly ProjectionEntry[],
	paired: readonly boolean[],
): number {
	const start = pendingTurnStart(entries);
	return paired[start] === true && costs.slice(start).some((cost) => cost.media)
		? start
		: costs.length;
}
/** Recent messages and recovery share half the fresh operational budget, leaving work headroom. */
export function recoveryBudget(
	{
		host,
		toolTokens,
		pendingMessages,
	}: Pick<RecoveryCapacity, "host" | "toolTokens" | "pendingMessages">,
	mandatory = 0,
): { readonly payload: number; readonly limit: number; readonly room: number } | undefined {
	const { operational, hard } = freshWindowTokens(host, toolTokens, {
		pendingMessages,
		guidance: "effective",
	});
	const room = operational - mandatory;
	const half = Math.floor(room / 2) * 4;
	const cap = automaticHandoffCap(host.getContextUsage()?.contextWindow);
	// Unseen input can use the reserve. Keep room for the record, not discretionary history.
	const payload = mandatory > 0 ? Math.min((hard - mandatory) * 4, Math.max(cap, half)) : half;
	const limit = Math.min(cap, payload);
	if (limit < MIN_PAGE_CHARS && mandatory > 0) {
		throw new Error(
			"Pending media cannot fit in a fresh context. Use a shorter clip, lower the frame rate or resolution, or send a smaller attachment.",
		);
	}
	return limit < MIN_PAGE_CHARS ? undefined : { payload, limit, room };
}

export function automaticRecovery(
	entries: readonly EntryLike[],
	projected: readonly ProjectionEntry[],
	capacity: RecoveryCapacity,
	ownerQuestionRegistered: boolean,
):
	| {
			readonly handoff: string;
			readonly firstKeptEntryId?: string | undefined;
			readonly providerSummary?: ProviderSummaryRequest | undefined;
			readonly fileLists: ReconciledFileLists;
			readonly roomBeforeHandoff: number;
	  }
	| undefined {
	const offset = activeBoundaryIndex(projected) + 1;
	const costs = retentionCosts(projected, capacity.host.estimationModel).slice(offset);
	const tailEntries = costs.map(({ entry }) => entry);
	const paired = pairedSuffixes(tailEntries);
	const pending =
		capacity.reservePending === false
			? costs.length
			: pendingMediaStart(costs, tailEntries, paired);
	const mandatory = costs.slice(pending);
	const mandatoryTokens = mandatory.reduce((sum, cost) => sum + cost.replay, 0);
	const budget = recoveryBudget(capacity, mandatoryTokens);
	if (budget === undefined) {
		return undefined;
	}
	const { payload, limit } = budget;
	// A summary block is counted against the tail budget before any tail is chosen.
	const scope =
		payload - limit >= PROVIDER_SUMMARY_TOKENS * 4 ? capacity.providerSummary : undefined;
	const retained = retainedTail(
		costs,
		{ ...capacity, providerSummary: scope },
		pending,
		Math.floor((payload - limit) / 4) - (scope === undefined ? 0 : PROVIDER_SUMMARY_TOKENS),
		paired,
	);
	if (retained === undefined) {
		return undefined;
	}
	const confirmed = compactionFileLists(contextStart(entries).boundary);
	const { handoff, primaryNotePath, fileLists } = buildAutoRecovery(entries, projected, limit, {
		sessionId: capacity.sessionId,
		ownerQuestionRegistered,
		retainedEntryIds: retained.ids,
		preparedFirstKeptEntryId: capacity.firstKeptEntryId,
		notes: capacity.notes,
		cwd: capacity.cwd,
		fileOps: confirmed === undefined ? capacity.fileOps : { ...capacity.fileOps, confirmed },
		collectEvidence: capacity.collectEvidence,
	});
	if (handoff.length > limit) {
		return undefined;
	}
	// A full-window block is useful even when no literal messages fit.
	const providerSummary =
		scope === "window" || (scope === "prefix" && retained.requiresAssistantStart)
			? { instructions: providerSummaryInstructions(primaryNotePath) }
			: undefined;
	return {
		handoff,
		firstKeptEntryId: retained.firstKeptEntryId,
		fileLists,
		providerSummary,
		get roomBeforeHandoff() {
			// Preserve the mandatory reserve for choosing the draft. Charge steering only for
			// the replay: without a provider block, old Responses signatures are stripped.
			const strippedTokens =
				providerSummary === undefined
					? mandatory.reduce(
							(sum, cost) =>
								sum + (cost.opaque ? cost.replay - cost.strippedReplay : 0),
							0,
						)
					: 0;
			return (
				budget.room +
				strippedTokens -
				retained.tokens -
				(providerSummary === undefined ? 0 : PROVIDER_SUMMARY_TOKENS)
			);
		},
	};
}
