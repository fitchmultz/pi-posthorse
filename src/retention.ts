import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	findCutPoint,
	type ProjectedSessionEntry,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { activeBoundaryIndex } from "./boundary.ts";
import { freshPayloadChars } from "./budget.ts";
import {
	MIN_PAGE_CHARS,
	automaticHandoffCap,
	type EntryLike,
	type MessageLike,
	type PolicyContext,
} from "./contracts.ts";
import type { RecoveryEvidenceCollector } from "./host.ts";
import type { NotesRecovery } from "./note-evidence.ts";
import {
	PROVIDER_SUMMARY_TOKENS,
	providerSummaryInstructions,
	type ProviderSummaryRequest,
	type ProviderSummaryScope,
} from "./provider-summary.ts";
import { buildAutoRecovery } from "./recovery.ts";
import type { PreparationFileOps, ReconciledFileLists } from "./recovery-working-set.ts";
import type { RetainedTail } from "./retained-tail.ts";

type RecoveryCapacity = {
	readonly sessionId?: string | undefined;
	readonly host: PolicyContext;
	readonly toolTokens: number;
	readonly pendingMessages?: readonly MessageLike[];
	readonly firstKeptEntryId?: string | undefined;
	readonly notes?: NotesRecovery | undefined;
	readonly cwd?: string | undefined;
	readonly fileOps?: PreparationFileOps | undefined;
	readonly collectEvidence?: RecoveryEvidenceCollector | undefined;
	/** Older callers use true for a prefix summary. */
	readonly providerSummary?: boolean | ProviderSummaryScope | undefined;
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
function safeStart(entry: ProjectionEntry): boolean {
	return (
		entry.sourceEntry.type !== "compaction" &&
		visibleMessages(entry).some((message) => CUT_ROLES.has(message.role))
	);
}
/**
 * A prefix summary block stands for the request that produced the tail's first message, so
 * that message must be a reply the provider completed.
 */
function assistantStart(entry: ProjectionEntry): boolean {
	const [first] = visibleMessages(entry);
	return (
		entry.sourceEntry.type !== "compaction" &&
		first?.role === "assistant" &&
		first.stopReason !== "error" &&
		first.stopReason !== "aborted"
	);
}
type AssistantBlock = Extract<AgentMessage, { role: "assistant" }>["content"][number];

function blockHasOpaqueSignature(block: AssistantBlock): boolean {
	switch (block.type) {
		case "thinking":
			return block.thinkingSignature !== undefined && block.thinkingSignature !== "";
		case "text":
			return block.textSignature !== undefined && block.textSignature !== "";
		case "toolCall":
			return block.thoughtSignature !== undefined && block.thoughtSignature !== "";
	}
}
function hasOpaqueSignatures(entries: readonly ProjectionEntry[]): boolean {
	return entries.some(
		(entry) =>
			entry.sourceEntry.type !== "compaction" &&
			visibleMessages(entry).some(
				(message) =>
					message.role === "assistant" && message.content.some(blockHasOpaqueSignature),
			),
	);
}
/**
 * Strip opaque signature bytes (base64 encrypted reasoning, thought signatures, text signatures)
 * before estimating retention size so keepRecentTokens budgets real conversation, not opaque blobs.
 */
function sizingAssistantBlock(block: AssistantBlock): AssistantBlock {
	switch (block.type) {
		case "thinking":
			return { type: "thinking", thinking: block.thinking };
		case "text":
			return { type: "text", text: block.text };
		case "toolCall":
			return {
				type: "toolCall",
				id: block.id,
				name: block.name,
				arguments: block.arguments,
			};
	}
}
function sizingMessage(message: AgentMessage): AgentMessage {
	if (message.role === "assistant") {
		return { ...message, content: message.content.map(sizingAssistantBlock) };
	}
	if (message.role === "system") {
		// Compaction checkpoints replace earlier system declarations.
		return { role: "user", content: "", timestamp: message.timestamp };
	}
	return message;
}
/** The exported native cut finder reads raw entries; materialize only projected contributions. */
function projectedCut(entries: readonly ProjectionEntry[], keep: number): number {
	const materialized = entries.flatMap<SessionEntry>(({ sourceEntry, messages }) =>
		messages.length === 0 || sourceEntry.type === "compaction"
			? [{ ...sourceEntry, type: "custom", customType: "posthorse-projection", data: {} }]
			: messages.map((message) => ({
					id: sourceEntry.id,
					parentId: sourceEntry.parentId,
					timestamp: sourceEntry.timestamp,
					type: "message",
					message: sizingMessage(message),
				})),
	);
	const cut = findCutPoint(materialized, 0, materialized.length, keep);
	const id = materialized[cut.firstKeptEntryIndex]?.id;
	return entries.findIndex((entry) => entry.sourceEntry.id === id);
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
	const entries = projected.slice(activeBoundaryIndex(projected) + 1);
	const cut = projectedCut(entries, keep);
	if (cut <= 0) {
		return true;
	}
	return !entries.slice(0, cut).some((entry) => visibleMessages(entry).length > 0);
}
function pairedTail(entries: readonly ProjectionEntry[]): boolean {
	const calls = new Set<string>();
	for (const message of entries.flatMap(visibleMessages)) {
		if (message.role === "assistant") {
			for (const part of message.content.filter((block) => block.type === "toolCall")) {
				calls.add(part.id);
			}
		} else if (message.role === "toolResult") {
			if (!calls.delete(message.toolCallId)) {
				return false;
			}
		}
	}
	return calls.size === 0;
}
function boundedTail(
	entries: readonly ProjectionEntry[],
	start: number,
	maxTokens: number,
	requiresAssistantStart: boolean,
): RetainedTail {
	const startsTail = requiresAssistantStart ? assistantStart : safeStart;
	const costs = entries.slice(start).map((entry) => ({
		entry,
		cost:
			entry.sourceEntry.type === "compaction"
				? 0
				: visibleMessages(entry).reduce(
						(sum, message) => sum + estimateTokens(sizingMessage(message)),
						0,
					),
	}));
	let tokens = costs.reduce((sum, { cost }) => sum + cost, 0);
	for (const [offset, { entry, cost }] of costs.entries()) {
		const index = start + offset;
		if (tokens > 0 && tokens <= maxTokens && startsTail(entry)) {
			const tail = entries.slice(index);
			if (pairedTail(tail)) {
				return {
					firstKeptEntryId: entry.sourceEntry.id,
					ids: new Set(tail.map((retained) => retained.sourceEntry.id)),
					requiresAssistantStart,
				};
			}
		}
		tokens -= cost;
	}
	return { firstKeptEntryId: undefined, ids: new Set(), requiresAssistantStart };
}
function retainedTail(
	projected: readonly ProjectionEntry[],
	capacity: RecoveryCapacity,
	maxTokens: number,
	requiresAssistantStart: boolean,
): RetainedTail {
	const empty: RetainedTail = {
		firstKeptEntryId: undefined,
		ids: new Set(),
		requiresAssistantStart,
	};
	const keep = recentTokens(capacity.host);
	if (!Number.isFinite(keep) || keep <= 0 || maxTokens <= 0) {
		return empty;
	}
	const boundary = activeBoundaryIndex(projected);
	const entries = projected.slice(boundary + 1);
	if (entries.length === 0) {
		return empty;
	}
	const prepared = entries.findIndex(
		(entry) => entry.sourceEntry.id === capacity.firstKeptEntryId,
	);
	// Recompute the cut without opaque signature bytes whenever signatures are present so an
	// upstream cut inflated by thinkingSignature blobs cannot starve keepRecentTokens.
	const start =
		prepared >= 0 && !hasOpaqueSignatures(entries) ? prepared : projectedCut(entries, keep);
	return start < 0 ? empty : boundedTail(entries, start, maxTokens, requiresAssistantStart);
}
/** Recent messages and recovery share half the fresh operational budget, leaving work headroom. */
export function recoveryBudget({
	host,
	toolTokens,
	pendingMessages,
}: Pick<RecoveryCapacity, "host" | "toolTokens" | "pendingMessages">):
	| { readonly payload: number; readonly limit: number }
	| undefined {
	const payload = freshPayloadChars(host, toolTokens, {
		pendingMessages,
		cap: Number.MAX_SAFE_INTEGER,
		guidance: "effective",
	});
	const limit = Math.min(automaticHandoffCap(host.getContextUsage()?.contextWindow), payload);
	return limit < MIN_PAGE_CHARS ? undefined : { payload, limit };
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
	  }
	| undefined {
	const budget = recoveryBudget(capacity);
	if (budget === undefined) {
		return undefined;
	}
	const { payload, limit } = budget;
	// A summary block is counted against the tail budget before any tail is chosen.
	const scope = capacity.providerSummary === true ? "prefix" : capacity.providerSummary;
	const asksProvider = scope === "prefix" || scope === "window";
	const retained = retainedTail(
		projected,
		capacity,
		Math.floor((payload - limit) / 4) - (asksProvider ? PROVIDER_SUMMARY_TOKENS : 0),
		scope === "prefix",
	);
	const { handoff, primaryNotePath, fileLists } = buildAutoRecovery(entries, projected, limit, {
		sessionId: capacity.sessionId,
		ownerQuestionRegistered,
		retainedEntryIds: retained.ids,
		preparedFirstKeptEntryId: capacity.firstKeptEntryId,
		notes: capacity.notes,
		cwd: capacity.cwd,
		fileOps: capacity.fileOps,
		collectEvidence: capacity.collectEvidence,
	});
	if (handoff.length > limit) {
		return undefined;
	}
	return {
		handoff,
		firstKeptEntryId: retained.firstKeptEntryId,
		fileLists,
		// A full-window block is useful even when no literal messages fit.
		providerSummary:
			scope === "window" || (scope === "prefix" && retained.firstKeptEntryId !== undefined)
				? { instructions: providerSummaryInstructions(primaryNotePath) }
				: undefined,
	};
}
