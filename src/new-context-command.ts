import { randomUUID } from "node:crypto";
import {
	estimateTokens,
	type CompactionResult,
	type ExtensionAPI,
	type ExtensionContext,
	type ProjectedSessionEntry,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { classifyBoundary } from "./boundary.ts";
import { budgetFor, fitsActiveWindow, freshPayloadChars, unsupportedMessage } from "./budget.ts";
import {
	EMPTY_HANDOFF,
	POSTHORSE_COMPACTION,
	isRecord,
	type EntryLike,
	type MessageLike,
	type PolicyContext,
	type SnapshotReader,
} from "./contracts.ts";
import { sessionBranchMetadata } from "./host.ts";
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
	readonly workingDigest?:
		| ((
				ctx: ExtensionContext,
				entries: readonly EntryLike[],
				maxChars: number,
		  ) => string | undefined)
		| undefined;
};
type WindowSnapshot = {
	readonly branch: readonly SessionEntry[];
	readonly projected: readonly ProjectedSessionEntry[];
	readonly host: PolicyContext;
	readonly toolTokens: number;
};
export type ManualPlan =
	| { readonly reason: "explicit"; readonly handoff: string }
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

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	} else if (level === "info") {
		console.info(message);
	} else {
		console.error(message);
	}
}

function unchangedReason(command: Command, window: WindowSnapshot): string | undefined {
	const { branch, projected, host } = window;
	const conversation = projected.filter((entry) =>
		entry.messages.some((message) => message.role !== "system"),
	);
	const [checkpoint] = conversation;
	if (
		checkpoint === undefined ||
		(conversation.length === 1 && classifyBoundary(checkpoint.sourceEntry)?.kind === "explicit")
	) {
		return "Context is already fresh";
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
		return "No new messages since the last compaction";
	}
	return fitsRecentTail(projected, host)
		? "Context already fits within the retained recent tail"
		: undefined;
}

function handleUnchanged(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	window: WindowSnapshot,
	{ reason, followUp }: { readonly reason: string; readonly followUp: string },
): void {
	if (followUp === "") {
		notify(ctx, `${reason}.`, "info");
		return;
	}
	const tokens = window.projected.reduce(
		(sum, entry) =>
			sum +
			entry.messages.reduce(
				(total, message) =>
					message.role === "system" ? total : total + estimateTokens(message),
				0,
			),
		0,
	);
	if (!fitsActiveWindow(window.host, window.toolTokens, tokens, followUp)) {
		notify(
			ctx,
			"Too little context capacity for this follow-up message. Shorten the message and retry.",
			"error",
		);
		return;
	}
	notify(ctx, `${reason}; sending your message.`, "info");
	pi.sendUserMessage(followUp, { deliverAs: "followUp" });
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

function supportsRollover(ctx: ExtensionContext, host: PolicyContext): boolean {
	const budget = budgetFor(host);
	if (budget !== undefined && budget.state !== "unsupported") {
		return true;
	}
	notify(
		ctx,
		budget === undefined
			? "Cannot determine context capacity for /rollover."
			: unsupportedMessage(budget),
		"error",
	);
	return false;
}

export function capacityError(command: Command, hasFollowUp: boolean): string {
	return hasFollowUp
		? `Too little fresh context capacity for /${command} and this follow-up. Shorten the message or run /${command} without a message.`
		: `Too little fresh context capacity for /${command}. Lower compaction.reserveTokens or select a larger-context model.`;
}

function preflight(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	resources: CommandResources,
	{ command, followUp }: { readonly command: Command; readonly followUp: string },
): ManualPlan | undefined {
	const host = resources.policy(ctx);
	if (command === "rollover" && !supportsRollover(ctx, host)) {
		return;
	}
	const window: WindowSnapshot = {
		branch: sessionBranchMetadata<SessionEntry>(ctx.sessionManager),
		projected: ctx.sessionManager.buildSessionProjection().entries,
		host,
		toolTokens: resources.toolTokens(),
	};
	const reason = unchangedReason(command, window);
	if (reason !== undefined) {
		handleUnchanged(pi, ctx, window, { reason, followUp });
		return;
	}
	const pendingMessages = followUp === "" ? [] : [{ role: "user", content: followUp }];
	if (command === "new-context") {
		const handoff = cleanSummary(window, resources.notes(ctx), pendingMessages);
		if (handoff !== undefined) {
			return { reason: "explicit", handoff };
		}
	} else if (
		recoveryBudget({ host, toolTokens: window.toolTokens, pendingMessages }) !== undefined
	) {
		return { reason: "rollover", pendingMessages };
	}
	notify(ctx, capacityError(command, followUp !== ""), "error");
	return;
}

function matchesDraft(request: PendingCommand, result: CompactionResult): boolean {
	const { draft } = request;
	return (
		draft !== undefined &&
		result.firstKeptEntryId === draft.firstKeptEntryId &&
		result.summary === draft.summary &&
		isRecord(result.details) &&
		result.details.posthorse === POSTHORSE_COMPACTION &&
		result.details.reason === request.plan.reason
	);
}

async function commitCommand(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	request: PendingCommand,
	followUp: string,
): Promise<void> {
	const { token } = request;
	try {
		const result = await new Promise<CompactionResult>((onComplete, onError) => {
			ctx.compact({ customInstructions: token, onComplete, onError });
		});
		if (!matchesDraft(request, result)) {
			notify(ctx, "Pi did not commit the requested context reset.", "error");
		} else if (followUp !== "") {
			pi.sendUserMessage(followUp, { deliverAs: "followUp" });
		}
	} catch (error) {
		const cause = request.failure ?? error;
		const message = cause instanceof Error ? cause.message : String(cause);
		if (/Nothing to compact|Already compacted/.test(message)) {
			const shortWindow =
				"This Pi host can't reset this short window. Your context is unchanged";
			notify(
				ctx,
				`${shortWindow}${followUp === "" ? "." : "; no message was sent."}`,
				"warning",
			);
		} else {
			notify(ctx, message, "error");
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
				const manager = ctx.sessionManager;
				if (!ctx.isIdle()) {
					notify(
						ctx,
						`Wait for the current turn to finish, then run /${command}.`,
						"warning",
					);
					return;
				}
				if (pending.has(manager)) {
					notify(ctx, "A context reset is already in progress.", "warning");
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
