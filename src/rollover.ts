import type {
	BoundaryResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactEvent,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { activeBoundaryIndex } from "./boundary.ts";
import {
	budgetFor,
	freshCapacityRemedy,
	freshPayloadChars,
	freshPayloadLimit,
	freshWindowTokens,
} from "./budget.ts";
import {
	BOUNDARY_TYPE,
	POSTHORSE_SOFT_REMINDER_TEXT,
	REMINDER_TYPE,
	RESET_DEFERRED_TYPE,
	RETAINED_TAIL_TYPE,
	isRecord,
	posthorseDetails,
	presentText,
	safeJsonStringify,
	type MessageLike,
	type ProjectedEntry,
} from "./core-contracts.ts";
import type { PolicyContext, SnapshotReader } from "./contracts.ts";
import { registerContextTools } from "./context-tools.ts";
import type { ProjectionCache } from "./epoch-cache.ts";
import { registerGuidance, type WindowGuidance } from "./guidance.ts";
import {
	type BorrowedMessage,
	isToolOnlyHost,
	onReadOnlyContext,
	ownerQuestionRegistered as ownerQuestionTool,
	recoveryEvidenceCollector,
	sessionBranchMetadata,
	tokenEstimates,
} from "./host.ts";
import { posthorseOrigin } from "./message-origin.ts";
import {
	capacityError,
	registerContextCommands,
	type CommandResources,
	type ManualPlan,
} from "./new-context-command.ts";
import {
	hostProviderSummaryScope,
	messagesHeldByProviderSummary,
	type ProviderSummaryRequest,
	type ProviderSummaryScope,
} from "./provider-summary.ts";
import { hasRetainedRolloverMarker } from "./recovery.ts";
import type { PreparationFileOps, ReconciledFileLists } from "./recovery-working-set.ts";
import { automaticRecovery } from "./retention.ts";
import { isSkippedAssistantMessage } from "./retention-cost.ts";
import { ResetRequests, type ResetOutcome } from "./reset-requests.ts";
import type { NotesRecovery } from "./note-evidence.ts";
type RolloverResources = {
	readonly resetPages: () => void;
	readonly notes: (ctx: ExtensionContext) => NotesRecovery | undefined;
	readonly guidance: WindowGuidance;
	readonly projection?: ProjectionCache | undefined;
};
import {
	NO_REMINDERS,
	createReminderLookup,
	isTruncatedContext,
	persistSuppressedReminders,
	reminderDecision,
	reminderFilter,
	type ReminderLookup,
} from "./reminders.ts";
import { createRetainedTailLookup, type RetainedTailLookup } from "./retained-tail.ts";
import { stripResponsesThinkingSignatures } from "./responses-thinking.ts";
import {
	emitSteeringBudget,
	preparedSteeringBudget,
	type PreparedSteeringBudget,
} from "./steering-budget.ts";

function deferredReset(event: TurnEndEvent, host: PolicyContext): BoundaryResult {
	const content =
		event.context.pendingMessages.length > 0
			? "Posthorse reset deferred: queued messages leave too little room for the requested handoff. The current context is unchanged; process those messages, then retry with a shorter handoff."
			: `Posthorse reset deferred: too little fresh context capacity for the requested handoff. The current context is unchanged; save fuller state in notes and retry with a shorter handoff. ${freshCapacityRemedy(host)}`;
	return {
		entries: [
			...event.entries,
			{
				type: "custom_message",
				customType: RESET_DEFERRED_TYPE,
				display: true,
				content,
			},
		],
		continue: event.continue,
	};
}
/**
 * Without a valid provider summary block, pre-compaction OpenAI Responses reasoning signatures
 * (`rs_...`) are bound to a discarded prefix and rejected on every subsequent turn. Strip only
 * those Responses signatures on replay, leaving Anthropic and other providers' thinking intact.
 */
export function stripRetainedThinkingSignatures(
	messages: readonly BorrowedMessage[],
): readonly BorrowedMessage[] {
	let copied: BorrowedMessage[] | undefined;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role !== "assistant") {
			continue;
		}
		const stripped = stripResponsesThinkingSignatures(message);
		if (stripped !== message) {
			copied ??= messages.slice();
			copied[index] = stripped;
		}
	}
	return copied ?? messages;
}
function isOAuthModel(ctx: {
	readonly model?: unknown;
	readonly modelRegistry?: unknown;
}): boolean {
	if (ctx.model === undefined || !isRecord(ctx.modelRegistry)) {
		return false;
	}
	const probe: unknown = Reflect.get(ctx.modelRegistry, "isUsingOAuth");
	return (
		typeof probe === "function" && Reflect.apply(probe, ctx.modelRegistry, [ctx.model]) === true
	);
}
function completedAssistantApi(
	message: MessageLike,
	provider: string | undefined,
): string | undefined {
	if (
		message.role !== "assistant" ||
		message.stopReason === "error" ||
		message.stopReason === "aborted"
	) {
		return undefined;
	}
	if (provider !== undefined && message.provider !== provider) {
		return undefined;
	}
	return presentText(message.api);
}
function lastAssistantApi(
	projected: readonly ProjectedEntry[],
	provider: string | undefined,
): string | undefined {
	for (let index = projected.length - 1; index >= 0; index--) {
		const messages = projected[index]?.messages ?? [];
		for (let m = messages.length - 1; m >= 0; m--) {
			const message = messages[m];
			const api =
				message === undefined ? undefined : completedAssistantApi(message, provider);
			if (api !== undefined) {
				return api;
			}
		}
	}
	return undefined;
}
function preparationFileOps(preparation: {
	readonly fileOps?: PreparationFileOps | undefined;
}): PreparationFileOps | undefined {
	return preparation.fileOps;
}
function reorderRetainedTail(
	filtered: readonly BorrowedMessage[],
	summaryIndex: number,
	end: number,
	summary: Extract<BorrowedMessage, { role: "compactionSummary" }>,
): BorrowedMessage[] {
	const prefix = filtered.slice(0, summaryIndex);
	const rawRetained = filtered.slice(summaryIndex + 1, end);
	const held = messagesHeldByProviderSummary(filtered);
	const retained =
		held === 0
			? stripRetainedThinkingSignatures(rawRetained).filter(
					(message, index) =>
						message === rawRetained[index] ||
						message.role !== "assistant" ||
						message.content.length > 0,
				)
			: rawRetained;
	const after = filtered.slice(end);
	const startsWithAssistant =
		held === 0 &&
		retained.find((message) => message.role !== "system" && !isSkippedAssistantMessage(message))
			?.role === "assistant";
	if (startsWithAssistant) {
		const marker = {
			role: "custom" as const,
			origin: posthorseOrigin(),
			customType: RETAINED_TAIL_TYPE,
			content: "[Retained pre-rollover tail]",
			display: false,
			timestamp: summary.timestamp,
		};
		prefix.push(marker);
	}
	return [...prefix, ...retained, summary, ...after];
}
function registerReminderFilter(
	pi: ExtensionAPI,
	policy: SnapshotReader,
	reminders: ReminderLookup,
	retainedTail: RetainedTailLookup,
): void {
	onReadOnlyContext(pi, (event, ctx) => {
		if (isToolOnlyHost(ctx) || isTruncatedContext(event)) {
			return;
		}
		const filter = reminderFilter(event.messages, ctx, policy(ctx), reminders);
		const { stale, staleKey, removable, newlySuppressedIds } = filter;
		const filtered =
			filter !== NO_REMINDERS && event.messages.some(removable)
				? event.messages.filter((message, index) => !removable(message, index))
				: event.messages;
		if (newlySuppressedIds.length > 0) {
			try {
				persistSuppressedReminders(pi, newlySuppressedIds);
			} catch (error) {
				reportPersistenceFailure(ctx, error);
			}
		}
		const summaryIndex = filtered.findIndex((message) => message.role === "compactionSummary");
		const summary = filtered[summaryIndex];
		const filteredResult = filtered === event.messages ? undefined : { messages: filtered };
		if (summary?.role !== "compactionSummary" || !hasRetainedRolloverMarker(summary.summary)) {
			return filteredResult;
		}
		// Earlier handlers can insert a system message or use one to present a retained
		// message. Match the journal projection before reordering when the host supplies it.
		const end = retainedTail.find(filtered, summaryIndex, ctx, { stale, staleKey });
		if (end === undefined) {
			return filteredResult;
		}
		return { messages: reorderRetainedTail(filtered, summaryIndex, end, summary) };
	});
}
/** A host without the capability ignores the field; one that has it stores why no block was made. */
function providerSummaryField(request: ProviderSummaryRequest | undefined) {
	return request === undefined ? {} : { providerSummary: request };
}
function compactionDetails(reason: string, fileLists: ReconciledFileLists | undefined) {
	const readFiles = fileLists?.readFiles ?? [];
	const modifiedFiles = fileLists?.modifiedFiles ?? [];
	return {
		...posthorseDetails(reason),
		...(modifiedFiles.length > 0 ? { modifiedFiles } : {}),
		...(readFiles.length > 0 ? { readFiles } : {}),
	};
}
function rolloverDraft(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	recovery: {
		readonly handoff: string;
		readonly tokensBefore: number;
		readonly reason: string;
		readonly firstKeptEntryId?: string | undefined;
		readonly providerSummary?: ProviderSummaryRequest | undefined;
		readonly fileLists?: ReconciledFileLists | undefined;
	},
) {
	let firstKeptEntryId = recovery.firstKeptEntryId;
	if (firstKeptEntryId === undefined) {
		// Public compaction requires an entry id even when no prior conversation safely fits.
		// A compaction cancelled after this append leaves an inert marker: no reader matches
		// BOUNDARY_TYPE; the compaction entry itself is the boundary recovery classifies.
		pi.appendEntry(BOUNDARY_TYPE, {});
		firstKeptEntryId = ctx.sessionManager.getLeafId() ?? undefined;
	}
	if (firstKeptEntryId === undefined || firstKeptEntryId === "") {
		throw new Error("Pi did not persist the context boundary.");
	}
	return {
		compaction: {
			summary: recovery.handoff,
			firstKeptEntryId,
			tokensBefore: recovery.tokensBefore,
			details: compactionDetails(recovery.reason, recovery.fileLists),
			...providerSummaryField(recovery.providerSummary),
		},
	};
}
function reportFailure(
	ctx: ExtensionContext,
	error: unknown,
	prefix: string,
	level: "error" | "warning",
): void {
	try {
		const detail = error instanceof Error ? error.message : safeJsonStringify(error);
		const message = `${prefix}: ${detail}`;
		if (ctx.hasUI) {
			ctx.ui.notify(message, level);
		} else {
			console.error(message);
		}
	} catch {
		// Diagnostics must never change cancellation or the request projection.
	}
}
function reportAutomaticFailure(ctx: ExtensionContext, error: unknown): void {
	reportFailure(ctx, error, "Posthorse automatic rollover cancelled", "error");
}
function reportPersistenceFailure(ctx: ExtensionContext, error: unknown): void {
	reportFailure(ctx, error, "Posthorse could not persist suppressed reminders", "warning");
}
function freshWindowWithoutInput(projected: readonly ProjectedEntry[]): boolean {
	const boundary = activeBoundaryIndex(projected);
	if (boundary < 0) {
		return false;
	}
	const turnStarts = new Set([
		"user",
		"custom",
		"bashExecution",
		"branchSummary",
		"compactionSummary",
	]);
	return !projected
		.slice(boundary + 1)
		.some(
			(entry) =>
				entry.sourceEntry.type !== "compaction" &&
				entry.messages.some((message) => turnStarts.has(message.role ?? "")),
		);
}
function reachedThreshold(host: PolicyContext): boolean {
	const usage = host.getContextUsage();
	const budget = budgetFor(host);
	return (
		budget?.state === "enabled" &&
		usage !== undefined &&
		usage.tokens !== null &&
		usage.tokens >= budget.rolloverAt
	);
}
function completedTurn(event: TurnEndEvent, ctx: ExtensionContext): boolean {
	return event.outcome === "completed" && ctx.signal?.aborted !== true;
}
function fallbackTurnEligible(event: TurnEndEvent, ctx: ExtensionContext): boolean {
	return (
		completedTurn(event, ctx) &&
		!(event.message.role === "assistant" && event.message.stopReason === "length")
	);
}
type Preparation<Draft> =
	| { readonly kind: "delegate" }
	| { readonly kind: "draft"; readonly value: Draft };
export function automaticProviderSummary(
	ctx: ExtensionContext,
	readProjected: () => readonly ProjectedEntry[],
): ProviderSummaryScope | undefined {
	return hostProviderSummaryScope(ctx.model, {
		hostSupportsProviderSummary: !isToolOnlyHost(ctx),
		isUsingOAuth: isOAuthModel(ctx),
		lastAssistantApi:
			ctx.model?.provider === "chatgpt-rotate"
				? lastAssistantApi(readProjected(), ctx.model.provider)
				: undefined,
	});
}

function thresholdRecovery(
	pi: ExtensionAPI,
	event: TurnEndEvent,
	ctx: ExtensionContext,
	capacity: Pick<CommandResources, "toolTokens" | "notes"> & {
		readonly host: PolicyContext;
	},
): ReturnType<typeof automaticRecovery> {
	if (!fallbackTurnEligible(event, ctx)) {
		return undefined;
	}
	const { host, toolTokens } = capacity;
	if (!reachedThreshold(host)) {
		return undefined;
	}
	const projected = event.context.contextEntries;
	if (!freshWindowWithoutInput(projected)) {
		return undefined;
	}
	try {
		const recovery = automaticRecovery(
			sessionBranchMetadata(ctx.sessionManager),
			projected,
			{
				host,
				sessionId: ctx.sessionManager.getSessionId(),
				toolTokens: toolTokens(),
				pendingMessages: event.context.pendingMessages,
				notes: capacity.notes(ctx),
				collectEvidence: recoveryEvidenceCollector(pi.events, ctx),
				cwd: ctx.cwd,
				providerSummary: automaticProviderSummary(ctx, () => projected),
			},
			ownerQuestionTool(pi),
		);
		return ctx.signal?.aborted === true ? undefined : recovery;
	} catch (error) {
		if (ctx.signal?.aborted !== true) {
			reportAutomaticFailure(ctx, error);
		}
		return undefined;
	}
}

/** The eager result and its steering estimate can only be prepared together. */
class PreparedTurnCompaction {
	readonly steeringBudget: PreparedSteeringBudget;
	readonly #result: BoundaryResult;

	private constructor(
		event: TurnEndEvent,
		kind: PreparedSteeringBudget["boundary"],
		compaction: Extract<TurnEndEvent["entries"][number], { type: "compaction" }>,
		roomBeforeHandoff: number,
	) {
		this.#result = {
			entries: [...event.entries, compaction],
			continue: kind === "explicit" || event.continue,
		};
		const handoffTokens = tokenEstimates.replay({
			role: "compactionSummary",
			summary: compaction.summary,
		});
		this.steeringBudget = preparedSteeringBudget(
			kind,
			roomBeforeHandoff - handoffTokens,
			compaction.summary,
			compaction.firstKeptEntryId,
		);
	}

	static explicit(
		event: TurnEndEvent,
		summary: string,
		host: PolicyContext,
		toolTokens: number,
	): PreparedTurnCompaction | undefined {
		const { operational } = freshWindowTokens(host, toolTokens, {
			pendingMessages: event.context.pendingMessages,
		});
		if (summary.length > freshPayloadLimit(operational)) {
			return undefined;
		}
		return new PreparedTurnCompaction(
			event,
			"explicit",
			{
				type: "compaction",
				summary,
				firstKeptEntryId: null,
				details: posthorseDetails("explicit"),
			},
			operational,
		);
	}

	static threshold(
		event: TurnEndEvent,
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		capacity: Parameters<typeof thresholdRecovery>[3],
	): PreparedTurnCompaction | undefined {
		const recovery = thresholdRecovery(pi, event, ctx, capacity);
		if (recovery === undefined) {
			return undefined;
		}
		// Later projection editors must replace or remove an eager draft if they change its evidence.
		return new PreparedTurnCompaction(
			event,
			"threshold",
			{
				type: "compaction",
				summary: recovery.handoff,
				firstKeptEntryId: recovery.firstKeptEntryId ?? null,
				details: compactionDetails("threshold", recovery.fileLists),
				...providerSummaryField(recovery.providerSummary),
			},
			recovery.roomBeforeHandoff,
		);
	}

	get result(): BoundaryResult {
		return this.#result;
	}

	get kind(): PreparedSteeringBudget["boundary"] {
		return this.steeringBudget.boundary;
	}
}
type RolloverPreparation =
	| Preparation<Parameters<typeof rolloverDraft>[2]>
	| { readonly kind: "cancel" };
function compactionCancelled(event: SessionBeforeCompactEvent, ctx: ExtensionContext): boolean {
	return event.signal.aborted || ctx.signal?.aborted === true;
}
function projectedEntries(ctx: ExtensionContext, projection: ProjectionCache | undefined) {
	return projection === undefined
		? ctx.sessionManager.buildSessionProjection().entries
		: projection.read(ctx).entries;
}
function compactionBranch(ctx: ExtensionContext, event: SessionBeforeCompactEvent) {
	// SDK hosts without a branch accessor can still supply a prepared snapshot.
	return typeof ctx.sessionManager.getBranch === "function"
		? sessionBranchMetadata(ctx.sessionManager)
		: event.branchEntries;
}
function prepareRollover(
	pi: ExtensionAPI,
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	capacity: CommandResources & { readonly pendingMessages: readonly MessageLike[] },
): RolloverPreparation {
	const host = capacity.policy(ctx, event.preparation.settings);
	const budget = budgetFor(host);
	if (event.reason !== "manual" && budget?.state !== "enabled") {
		return { kind: "delegate" };
	}
	if (budget === undefined || budget.state === "unsupported") {
		throw new Error(capacityError("rollover", capacity.pendingMessages.length > 0, host));
	}
	const ownerQuestionRegistered = ownerQuestionTool(pi);
	const projected = projectedEntries(ctx, capacity.projection);
	const fileOps = preparationFileOps(event.preparation);
	const recovery = automaticRecovery(
		compactionBranch(ctx, event),
		projected,
		{
			host,
			sessionId: ctx.sessionManager.getSessionId(),
			toolTokens: capacity.toolTokens(),
			pendingMessages: capacity.pendingMessages,
			reservePending: event.reason !== "manual",
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			notes: capacity.notes(ctx),
			collectEvidence:
				event.reason === "manual" ? undefined : recoveryEvidenceCollector(pi.events, ctx),
			cwd: ctx.cwd,
			fileOps,
			// Only automatic threshold rollover may ask the provider for a block.
			providerSummary:
				event.reason === "threshold"
					? automaticProviderSummary(ctx, () => projected)
					: undefined,
		},
		ownerQuestionRegistered,
	);
	if (recovery === undefined) {
		throw new Error(
			event.reason === "manual"
				? capacityError("rollover", capacity.pendingMessages.length > 0, host)
				: `Too little fresh context capacity for a rollover recovery record. ${freshCapacityRemedy(host)}`,
		);
	}
	if (compactionCancelled(event, ctx)) {
		return { kind: "cancel" };
	}
	return {
		kind: "draft",
		value: {
			handoff: recovery.handoff,
			firstKeptEntryId: recovery.firstKeptEntryId,
			providerSummary: recovery.providerSummary,
			fileLists: recovery.fileLists,
			tokensBefore: event.preparation.tokensBefore,
			reason: event.reason === "manual" ? "rollover" : event.reason,
		},
	};
}
function prepareCompaction(
	pi: ExtensionAPI,
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	capacity: CommandResources & { readonly plan: ManualPlan | undefined },
): RolloverPreparation {
	if (compactionCancelled(event, ctx)) {
		return { kind: "cancel" };
	}
	const { plan } = capacity;
	if (plan?.reason === "explicit") {
		const host = capacity.policy(ctx, event.preparation.settings);
		const limit = freshPayloadChars(host, capacity.toolTokens(), {
			pendingMessages: plan.pendingMessages,
		});
		if (plan.handoff.length > limit) {
			throw new Error(capacityError("new-context", plan.pendingMessages.length > 0, host));
		}
		return {
			kind: "draft",
			value: {
				reason: plan.reason,
				handoff: plan.handoff,
				tokensBefore: event.preparation.tokensBefore,
			},
		};
	}
	return prepareRollover(pi, event, ctx, {
		...capacity,
		pendingMessages: plan?.pendingMessages ?? [],
	});
}
function registerCompaction(pi: ExtensionAPI, capacity: CommandResources): void {
	const takeCommand = registerContextCommands(pi, capacity);
	pi.on("session_before_compact", (event, ctx) => {
		if (isToolOnlyHost(ctx)) {
			return;
		}
		let request: ReturnType<typeof takeCommand>;
		try {
			request = takeCommand(event, ctx);
			if (event.reason === "manual" && request === undefined) {
				return;
			}
			const preparation = prepareCompaction(pi, event, ctx, {
				...capacity,
				plan: request?.plan,
			});
			if (preparation.kind !== "draft") {
				// Only unclaimed automatic events can fall back to Pi's summarizer.
				return preparation.kind === "delegate" ? undefined : { cancel: true };
			}
			const draft = rolloverDraft(pi, ctx, preparation.value);
			if (request !== undefined) {
				const { firstKeptEntryId, summary } = draft.compaction;
				request.draft = { firstKeptEntryId, summary };
			}
			return draft;
		} catch (error) {
			// Hook errors are swallowed by Pi, which would run its summarizer; cancel instead.
			if (request !== undefined) {
				// Pi reports only "Compaction cancelled" to the command's onError callback.
				request.failure = error;
			} else if (!compactionCancelled(event, ctx)) {
				reportAutomaticFailure(ctx, error);
			}
			return { cancel: true };
		}
	});
}
/** A turn that ended in error, abort, or with an aborted request keeps its context and sends nothing. */
function keepsContext(event: TurnEndEvent, reset: ResetOutcome): boolean {
	return (
		event.outcome === "error" ||
		(event.message.role === "assistant" &&
			(event.message.stopReason === "error" || event.message.stopReason === "aborted")) ||
		(reset.kind === "no-reset" && reset.reason === "aborted")
	);
}
/** Owns per-turn reset requests and leaf-certified reminder state. Pi owns persistence and scheduling. */
export function registerRollover(
	pi: ExtensionAPI,
	policy: SnapshotReader,
	activeToolTokens: () => number,
	resources: RolloverResources,
): void {
	const resetRequests = new ResetRequests(pi);
	const reminders = createReminderLookup(resources.projection);
	const retainedTail = createRetainedTailLookup(resources.projection);
	const resetTurn = () => {
		resetRequests.clear();
		resources.resetPages();
	};
	const resetSession = () => {
		resetTurn();
		reminders.reset();
		retainedTail.reset();
		resources.guidance.reset();
		resources.projection?.reset();
	};
	pi.on("turn_start", resetTurn);
	pi.on("session_start", resetSession);
	pi.on("session_tree", resetSession);
	registerReminderFilter(pi, policy, reminders, retainedTail);
	registerGuidance(pi, policy, resources.guidance, resources.projection);
	const capacity = {
		policy,
		toolTokens: activeToolTokens,
		notes: resources.notes,
	};
	registerCompaction(pi, { ...capacity, projection: resources.projection });
	function prepareTurnEnd(
		event: TurnEndEvent,
		ctx: ExtensionContext,
	):
		| PreparedTurnCompaction
		| { readonly kind: "deferred"; readonly host: PolicyContext }
		| undefined {
		const aborted = event.outcome === "aborted" || ctx.signal?.aborted === true;
		const { reset, terminates } = resetRequests.settle(event.toolResults, { aborted });
		if (keepsContext(event, reset)) {
			return;
		}
		const host = policy(ctx);
		if (reset.kind === "reset") {
			return (
				PreparedTurnCompaction.explicit(event, reset.handoff, host, activeToolTokens()) ?? {
					kind: "deferred",
					host,
				}
			);
		}
		// Pi's usage belongs to the committed projection, not an earlier handler's replacement.
		if (
			aborted ||
			event.entries.some(
				(entry) => entry.type === "compaction" || entry.type === "context_edit",
			)
		) {
			return;
		}
		const fallback = PreparedTurnCompaction.threshold(event, pi, ctx, { ...capacity, host });
		if (fallback !== undefined) {
			return fallback;
		}
		if (ctx.signal?.aborted === true) {
			return;
		}
		const reminder = reminderDecision(event, ctx, host, { reminders, terminates });
		if (reminder.kind === "send") {
			pi.sendMessage(
				{
					customType: REMINDER_TYPE,
					content: POSTHORSE_SOFT_REMINDER_TEXT,
					display: true,
					details: reminder.fingerprint,
				},
				{ deliverAs: "steer" },
			);
		}
		return;
	}
	pi.on("turn_end", (event, ctx) => {
		if (isToolOnlyHost(ctx)) {
			return;
		}
		let prepared: PreparedTurnCompaction | undefined;
		try {
			const decision = prepareTurnEnd(event, ctx);
			if (decision?.kind === "deferred") {
				return deferredReset(event, decision.host);
			}
			prepared = decision;
			return prepared?.result;
		} finally {
			if (completedTurn(event, ctx)) {
				emitSteeringBudget(
					pi,
					ctx,
					prepared?.steeringBudget ?? { type: "turn_end" },
					event,
				);
			}
		}
	});
	registerContextTools(pi, policy, activeToolTokens, (id, handoff) => {
		resetRequests.request(id, handoff);
	});
}
