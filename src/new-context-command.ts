import { randomUUID } from "node:crypto";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import type {
	CompactOptions,
	CompactionEntryDraft,
	CompactionResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { classifyBoundary } from "./boundary.ts";
import { freshPayloadChars } from "./budget.ts";
import {
	EMPTY_HANDOFF,
	MAX_HANDOFF_CHARS,
	posthorseDetails,
	type EntryLike,
	type ProjectedEntry,
	type SnapshotReader,
} from "./contracts.ts";
import { sessionBranchMetadata, sessionProjection } from "./host.ts";
import type { NotesRecovery } from "./note-evidence.ts";
import { sessionNotesEvidence } from "./recovery-notes.ts";

const supportsCompactBoundary = Reflect.get(codingAgent, "supportsCompactBoundary") === true;
const shortWindow = "This Pi host can't reset this short window. Your context is unchanged";

type CommandResources = {
	readonly policy: SnapshotReader;
	readonly toolTokens: () => number;
	readonly notes: (ctx: ExtensionContext) => NotesRecovery | undefined;
};
type PendingManualReset = {
	readonly summary: string;
	token: string | undefined;
	markerId: string | undefined;
};
type TakeCommandReset = (
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
) => PendingManualReset | undefined;
type DirectBoundaryOptions = CompactOptions & {
	readonly boundary: Pick<CompactionEntryDraft, "summary" | "firstKeptEntryId" | "details">;
};

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	} else if (level === "info") {
		console.info(message);
	} else {
		console.error(message);
	}
}

type FreshState =
	| { readonly fresh: false }
	| { readonly fresh: true; readonly checkpointLength: number };

function freshState(projected: readonly ProjectedEntry[]): FreshState {
	const conversation = projected.filter((entry) =>
		entry.messages.some((message) => message.role !== "system"),
	);
	const [checkpoint] = conversation;
	if (checkpoint === undefined) {
		return { fresh: true, checkpointLength: 0 };
	}
	if (
		conversation.length === 1 &&
		classifyBoundary(checkpoint.sourceEntry)?.kind === "explicit"
	) {
		return { fresh: true, checkpointLength: checkpoint.sourceEntry.summary?.length ?? 0 };
	}
	return { fresh: false };
}

function cleanSummary(
	ctx: ExtensionContext,
	resources: CommandResources,
	snapshot: {
		readonly branch: readonly EntryLike[];
		readonly projected: readonly ProjectedEntry[];
		readonly followUp: string;
	},
): string | undefined {
	const { branch, projected, followUp } = snapshot;
	const maxChars =
		ctx.model === undefined
			? MAX_HANDOFF_CHARS
			: Math.min(
					MAX_HANDOFF_CHARS,
					freshPayloadChars(resources.policy(ctx), resources.toolTokens(), {
						pendingMessages:
							followUp === "" ? undefined : [{ role: "user", content: followUp }],
					}),
				);
	if (maxChars < EMPTY_HANDOFF.length) {
		return undefined;
	}
	const notesBudget = Math.max(0, maxChars - EMPTY_HANDOFF.length - 2);
	const notesSection =
		notesBudget > 0
			? sessionNotesEvidence(branch, branch, projected, {
					notes: resources.notes(ctx),
					retained: new Set(),
					span: undefined,
				}).section(notesBudget)
			: undefined;
	return notesSection === undefined || notesSection === ""
		? EMPTY_HANDOFF
		: `${EMPTY_HANDOFF}\n\n${notesSection}`;
}

function compact(
	ctx: ExtensionContext,
	request: PendingManualReset,
	token: string | undefined,
): Promise<CompactionResult> {
	return new Promise((onComplete, onError) => {
		if (token !== undefined) {
			ctx.compact({ customInstructions: token, onComplete, onError });
		} else {
			const options: DirectBoundaryOptions = {
				boundary: {
					summary: request.summary,
					firstKeptEntryId: null,
					details: posthorseDetails("explicit"),
				},
				onComplete,
				onError,
			};
			ctx.compact(options);
		}
	});
}

function reportError(ctx: ExtensionContext, error: unknown, followUp: string): void {
	const message = error instanceof Error ? error.message : String(error);
	if (!supportsCompactBoundary && /Nothing to compact|Already compacted/.test(message)) {
		notify(ctx, `${shortWindow}${followUp === "" ? "." : "; no message was sent."}`, "warning");
	} else {
		notify(ctx, message, "error");
	}
}

async function commitReset(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	request: PendingManualReset,
	followUp: string,
): Promise<void> {
	const { token } = request;
	try {
		const result = await compact(ctx, request, token);
		if (
			token !== undefined &&
			(request.markerId === undefined || result.firstKeptEntryId !== request.markerId)
		) {
			notify(ctx, "Pi did not commit the requested context reset.", "error");
		} else if (followUp !== "") {
			pi.sendUserMessage(followUp, { deliverAs: "followUp" });
		}
	} catch (error) {
		reportError(ctx, error, followUp);
	}
}

function handleAlreadyFresh(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	resources: CommandResources,
	state: { readonly followUp: string; readonly checkpointLength: number },
): void {
	const { followUp, checkpointLength } = state;
	if (followUp === "") {
		notify(ctx, "Context is already fresh.", "info");
		return;
	}
	const maxChars = freshPayloadChars(resources.policy(ctx), resources.toolTokens(), {
		pendingMessages: [{ role: "user", content: followUp }],
	});
	if (maxChars < Math.max(1, checkpointLength)) {
		notify(
			ctx,
			"Too little fresh context capacity for this follow-up message. Shorten the message and retry.",
			"error",
		);
		return;
	}
	notify(ctx, "Context is already fresh; sending your message.", "info");
	pi.sendUserMessage(followUp, { deliverAs: "followUp" });
}

function refuseCommand(
	ctx: ExtensionContext,
	pending: WeakMap<ExtensionContext["sessionManager"], PendingManualReset>,
	followUp: string,
): boolean {
	if (!ctx.isIdle()) {
		notify(ctx, "Wait for the current turn to finish, then run /new-context.", "warning");
		return true;
	}
	if (pending.has(ctx.sessionManager)) {
		notify(ctx, "A context reset is already in progress.", "warning");
		return true;
	}
	if (followUp !== "" && ctx.model === undefined) {
		notify(ctx, "Select a model before continuing with a message.", "error");
		return true;
	}
	return false;
}

export function registerNewContextCommand(
	pi: ExtensionAPI,
	resources: CommandResources,
): TakeCommandReset {
	const pending = new WeakMap<ExtensionContext["sessionManager"], PendingManualReset>();
	pi.registerCommand("new-context", {
		description:
			"Start a fresh context window in this session; optional text continues afterward",
		async handler(args, ctx) {
			const followUp = args.trim();
			if (refuseCommand(ctx, pending, followUp)) {
				return;
			}
			const manager = ctx.sessionManager;
			const branch = sessionBranchMetadata<SessionEntry>(manager);
			const projected =
				sessionProjection(manager) ??
				codingAgent.buildSessionProjection([...branch]).entries;
			const fresh = freshState(projected);
			if (fresh.fresh) {
				handleAlreadyFresh(pi, ctx, resources, {
					followUp,
					checkpointLength: fresh.checkpointLength,
				});
				return;
			}
			const summary = cleanSummary(ctx, resources, { branch, projected, followUp });
			if (summary === undefined) {
				notify(
					ctx,
					followUp === ""
						? "Too little fresh context capacity for a context reset on the active model."
						: "Too little fresh context capacity for this reset and follow-up message. Shorten the message or run /new-context without a message.",
					"error",
				);
				return;
			}
			const request: PendingManualReset = {
				token: supportsCompactBoundary
					? undefined
					: `posthorse:new-context:${randomUUID()}`,
				summary,
				markerId: undefined,
			};
			pending.set(manager, request);
			try {
				await commitReset(pi, ctx, request, followUp);
			} finally {
				if (pending.get(manager) === request) {
					pending.delete(manager);
				}
			}
		},
	});

	return (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
		const request = pending.get(ctx.sessionManager);
		if (request?.token === undefined || event.customInstructions !== request.token) {
			return;
		}
		request.token = undefined;
		return request;
	};
}
