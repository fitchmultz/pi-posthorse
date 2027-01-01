import { randomUUID } from "node:crypto";
import {
	DEFAULT_COMPACTION_SETTINGS,
	type CompactionResult,
	type ExtensionAPI,
	type ExtensionContext,
	type ProjectedSessionEntry,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { classifyBoundary } from "./boundary.ts";
import {
	INVALID_RESERVE,
	budgetFor,
	fitsActiveWindow,
	freshCapacityRemedy,
	freshPayloadChars,
	unsupportedMessage,
} from "./budget.ts";
import {
	EMPTY_HANDOFF,
	POSTHORSE_COMPACTION,
	formatCount,
	isRecord,
	safeJsonStringify,
	type MessageLike,
} from "./core-contracts.ts";
import type { PolicyContext, SnapshotReader } from "./contracts.ts";
import type { ProjectionCache } from "./epoch-cache.ts";
import { activeGuidanceTools } from "./guidance.ts";
import { isToolOnlyHost, sessionBranchMetadata, tokenEstimates } from "./host.ts";
import { readOrigin, UNKNOWN_ORIGIN } from "./message-origin.ts";
import type { NotesRecovery } from "./note-evidence.ts";
import { sessionNotesEvidence } from "./recovery-notes.ts";
import { journalRetainedIds } from "./retained-tail.ts";
import { fitsRecentTail, recoveryBudget } from "./retention.ts";

const commands = {
	"new-context":
		"Start a fresh context window in this session; optional text continues afterward",
	rollover:
		"Roll over into a fresh context window while keeping recent messages; optional text continues afterward",
};
type Command = keyof typeof commands;
export type CommandResources = {
	readonly policy: SnapshotReader;
	readonly toolTokens: () => number;
	readonly notes: (ctx: ExtensionContext) => NotesRecovery | undefined;
	readonly projection?: ProjectionCache | undefined;
};
type WindowSnapshot = {
	readonly branch: readonly SessionEntry[];
	readonly projected: readonly ProjectedSessionEntry[];
	readonly host: PolicyContext;
	readonly toolTokens: number;
};
export type ManualPlan =
	| {
			readonly reason: "explicit";
			readonly handoff: string;
			readonly pendingMessages: readonly MessageLike[];
	  }
	| { readonly reason: "rollover"; readonly pendingMessages: readonly MessageLike[] };
type PendingCommand = {
	readonly plan: ManualPlan;
	readonly token: string;
	claimed: boolean;
	failure?: unknown;
	draft?: Pick<CompactionResult, "firstKeptEntryId" | "summary">;
};
type TakeCommand = (
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
) => PendingCommand | undefined;
type Unchanged = { readonly reason: string; readonly hint?: string | undefined };

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	} else if (level === "info") {
		console.info(message);
	} else {
		console.error(message);
	}
}

function keepRecentTokens(host: PolicyContext): number {
	return (
		host.getCompactionSettings().keepRecentTokens ??
		DEFAULT_COMPACTION_SETTINGS.keepRecentTokens
	);
}
function tokenCount(tokens: number): string {
	return `${formatCount(tokens)} ${tokens === 1 ? "token" : "tokens"}`;
}
function actionOf(reason: ManualPlan["reason"]): string {
	return reason === "explicit" ? "context reset" : "rollover";
}

function unchangedReason(command: Command, window: WindowSnapshot): Unchanged | undefined {
	const { branch, projected, host } = window;
	const conversation = projected.filter((entry) =>
		entry.messages.some((message) => message.role !== "system"),
	);
	const [checkpoint] = conversation;
	if (
		checkpoint === undefined ||
		(conversation.length === 1 && classifyBoundary(checkpoint.sourceEntry)?.kind === "explicit")
	) {
		return { reason: "Context is already fresh" };
	}
	if (command === "new-context") {
		return undefined;
	}
	// Projection puts the previous tail *after* its checkpoint. Only journal order tells
	// us whether any of these visible messages arrived since that boundary.
	const retained = journalRetainedIds(branch);
	if (
		conversation.every(
			({ sourceEntry }) =>
				sourceEntry.type === "compaction" || retained?.has(sourceEntry.id) === true,
		)
	) {
		return {
			reason: "No new messages follow the last checkpoint",
			hint: "Send a message first, then run /rollover again.",
		};
	}
	if (fitsRecentTail(projected, host)) {
		const keep = keepRecentTokens(host);
		return {
			reason: `The conversation fits within Pi's compaction.keepRecentTokens (${tokenCount(keep)}), so nothing earlier can be compacted`,
			hint: "Send more messages first or lower compaction.keepRecentTokens.",
		};
	}
	return undefined;
}

function projectedConversationTokens(window: WindowSnapshot): number {
	let tokens = 0;
	let first = true;
	for (const entry of window.projected) {
		for (const message of entry.messages) {
			if (message.role !== "system") {
				tokens += tokenEstimates.replay(message, window.host.estimationModel);
			} else if (first) {
				// Pi's prompt and tool costs exclude any opaque provider block on the head.
				const summary = "providerSummary" in message ? message.providerSummary : undefined;
				if (isRecord(summary) && isRecord(summary["block"])) {
					const measured = summary["outputTokens"];
					tokens +=
						typeof measured === "number" && Number.isFinite(measured) && measured > 0
							? measured
							: Math.ceil(safeJsonStringify(summary["block"]).length / 4);
				}
			} else {
				// Active tool declarations and Posthorse's anchored guidance are counted separately.
				const { posthorse: _posthorse, ...sections } = message.sections ?? {};
				tokens += tokenEstimates.replay(
					{
						role: "system",
						content: message.content,
						sections,
						timestamp: message.timestamp,
					},
					window.host.estimationModel,
				);
			}
			first = false;
		}
	}
	return tokens;
}

function sendCommandInput(pi: ExtensionAPI, ctx: ExtensionContext, text: string): void {
	const origin = readOrigin(Reflect.get(ctx, "inputOrigin")) ?? UNKNOWN_ORIGIN;
	const options = { deliverAs: "followUp" as const, origin };
	pi.sendUserMessage(text, options);
}

function handleUnchanged(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	window: WindowSnapshot,
	{ reason, hint }: Unchanged,
	followUp: string,
): void {
	if (followUp === "") {
		notify(ctx, `${reason}.${hint === undefined ? "" : ` ${hint}`}`, "info");
		return;
	}
	const tokens = projectedConversationTokens(window);
	if (!fitsActiveWindow(window.host, window.toolTokens, tokens, followUp)) {
		notify(
			ctx,
			"Too little context capacity for this follow-up message. Shorten the message and retry.",
			"error",
		);
		return;
	}
	notify(ctx, `${reason}; sending your message.`, "info");
	sendCommandInput(pi, ctx, followUp);
}

function cleanSummary(
	window: WindowSnapshot,
	notes: NotesRecovery | undefined,
	pendingMessages: readonly MessageLike[],
): string | undefined {
	const { branch, projected, host, toolTokens } = window;
	const maxChars = freshPayloadChars(host, toolTokens, { pendingMessages });
	if (maxChars < EMPTY_HANDOFF.length) {
		return undefined;
	}
	const notesBudget = Math.max(0, maxChars - EMPTY_HANDOFF.length - 2);
	const notesSection =
		notesBudget > 0
			? sessionNotesEvidence(branch, branch, projected, {
					notes,
					retained: new Set(),
					span: undefined,
				}).section(notesBudget)
			: undefined;
	return notesSection === undefined || notesSection === ""
		? EMPTY_HANDOFF
		: `${EMPTY_HANDOFF}\n\n${notesSection}`;
}

function supportsRollover(pi: ExtensionAPI, ctx: ExtensionContext, host: PolicyContext): boolean {
	const budget = budgetFor(host);
	if (budget !== undefined && budget.state !== "unsupported") {
		return true;
	}
	const window = host.getContextUsage()?.contextWindow;
	let message = "Cannot determine context capacity for /rollover.";
	if (budget !== undefined) {
		message = unsupportedMessage(budget, activeGuidanceTools(pi).newContext);
	} else if (window !== undefined && Number.isFinite(window) && window > 0) {
		message = `Cannot run /rollover with invalid compaction settings. ${INVALID_RESERVE}`;
	}
	notify(ctx, message, "error");
	return false;
}

export function capacityError(command: Command, hasFollowUp: boolean, host: PolicyContext): string {
	return hasFollowUp
		? `Too little fresh context capacity for /${command} and this follow-up. Shorten the message or run /${command} without a message.`
		: `Too little fresh context capacity for /${command}. ${freshCapacityRemedy(host)}`;
}

function preflight(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	resources: CommandResources,
	{ command, followUp }: { readonly command: Command; readonly followUp: string },
): ManualPlan | undefined {
	const host = resources.policy(ctx);
	if (command === "rollover" && !supportsRollover(pi, ctx, host)) {
		return;
	}
	const window: WindowSnapshot = {
		branch: sessionBranchMetadata<SessionEntry>(ctx.sessionManager),
		projected:
			resources.projection === undefined
				? ctx.sessionManager.buildSessionProjection().entries
				: resources.projection.read(ctx).entries,
		host,
		toolTokens: resources.toolTokens(),
	};
	const unchanged = unchangedReason(command, window);
	if (unchanged !== undefined) {
		handleUnchanged(pi, ctx, window, unchanged, followUp);
		return;
	}
	const pendingMessages = followUp === "" ? [] : [{ role: "user", content: followUp }];
	if (command === "new-context") {
		const handoff = cleanSummary(window, resources.notes(ctx), pendingMessages);
		if (handoff !== undefined) {
			return { reason: "explicit", handoff, pendingMessages };
		}
	} else if (
		recoveryBudget({ host, toolTokens: window.toolTokens, pendingMessages }) !== undefined
	) {
		return { reason: "rollover", pendingMessages };
	}
	notify(ctx, capacityError(command, followUp !== "", host), "error");
	return;
}

function matchesDraft(request: PendingCommand, result: CompactionResult): boolean {
	const { draft } = request;
	return (
		draft !== undefined &&
		result.firstKeptEntryId === draft.firstKeptEntryId &&
		result.summary === draft.summary &&
		isRecord(result.details) &&
		result.details["posthorse"] === POSTHORSE_COMPACTION &&
		result.details["reason"] === request.plan.reason
	);
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	return typeof error === "string" ? error : safeJsonStringify(error);
}

async function commitCommand(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	request: PendingCommand,
	followUp: string,
): Promise<void> {
	let result: CompactionResult;
	try {
		result = await new Promise<CompactionResult>((onComplete, onError) => {
			ctx.compact({ customInstructions: request.token, onComplete, onError });
		});
	} catch (error) {
		const cause = request.failure ?? error;
		const message = errorMessage(cause);
		const suffix = followUp === "" ? "." : "; no message was sent.";
		if (request.failure === undefined && /Already compacted/.test(message)) {
			notify(
				ctx,
				`No new messages follow the last checkpoint. Your context is unchanged${suffix}`,
				"warning",
			);
		} else if (request.failure === undefined && /Nothing to compact/.test(message)) {
			notify(
				ctx,
				`Pi found no earlier safe cut to compact. Your context is unchanged${suffix}`,
				"warning",
			);
		} else {
			notify(ctx, message, "error");
		}
		return;
	}
	const action = actionOf(request.plan.reason);
	if (request.failure !== undefined) {
		notify(ctx, errorMessage(request.failure), "error");
		return;
	}
	if (!matchesDraft(request, result)) {
		notify(ctx, `Pi did not commit the requested ${action}.`, "error");
		return;
	}
	if (followUp !== "") {
		try {
			sendCommandInput(pi, ctx, followUp);
		} catch (error) {
			const message = errorMessage(error);
			notify(
				ctx,
				`The ${action} succeeded, but Pi could not send your follow-up: ${message}`,
				"error",
			);
		}
	}
}

export function registerContextCommands(
	pi: ExtensionAPI,
	resources: CommandResources,
): TakeCommand {
	const pending = new WeakMap<ExtensionContext["sessionManager"], PendingCommand>();
	for (const command of ["new-context", "rollover"] as const) {
		pi.registerCommand(command, {
			description: commands[command],
			async handler(args, ctx) {
				if (isToolOnlyHost(ctx)) {
					notify(ctx, `/${command} is unavailable on tool-only hosts.`, "error");
					return;
				}
				const manager = ctx.sessionManager;
				if (pending.has(manager)) {
					notify(
						ctx,
						"A /new-context or /rollover request is already in progress. Wait for it to finish, then try again.",
						"warning",
					);
					return;
				}
				if (!ctx.isIdle()) {
					notify(
						ctx,
						`Wait for the current turn or compaction to finish, then run /${command}.`,
						"warning",
					);
					return;
				}
				if (ctx.model === undefined) {
					notify(ctx, `Select a model before running /${command}.`, "error");
					return;
				}
				const followUp = args.trim();
				const plan = preflight(pi, ctx, resources, { command, followUp });
				if (plan === undefined) {
					return;
				}
				const request: PendingCommand = {
					plan,
					token: `posthorse:${command}:${randomUUID()}`,
					claimed: false,
				};
				pending.set(manager, request);
				try {
					await commitCommand(pi, ctx, request, followUp);
				} finally {
					pending.delete(manager);
				}
			},
		});
	}
	return (event, ctx) => {
		const request = pending.get(ctx.sessionManager);
		if (
			event.reason !== "manual" ||
			request === undefined ||
			request.claimed ||
			event.customInstructions !== request.token
		) {
			return;
		}
		request.claimed = true;
		return request;
	};
}
