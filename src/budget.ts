import { estimateTokens, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	MAX_HANDOFF_CHARS,
	MAX_PAGE_CHARS,
	PAGE_MARGIN_TOKENS,
	formatCount,
	type CompactionPolicy,
	type ContextUsage,
	type GuidanceToolAvailability,
	type GuidanceTools,
	type MessageLike,
	type PolicyContext,
	type PolicyReader,
} from "./contracts.ts";
import { tokenEstimates } from "./host.ts";
import { journalMedia, textOf } from "./message-text.ts";

export type { GuidanceToolAvailability, GuidanceTools } from "./contracts.ts";

const MIN_USABLE_TOKENS = Math.ceil(MAX_HANDOFF_CHARS / 4) * 2;
const EMBEDDED_GUIDANCE_SECTION = /(?:\n\n)?<posthorse>\n[\s\S]*?\n<\/posthorse>/u;
export const ALL_GUIDANCE_TOOLS: GuidanceTools = {
	newContext: true,
	getContextRemaining: true,
};
export type PolicySnapshotResolvers = {
	readonly guidance?: ((ctx: ExtensionContext, host: PolicyContext) => string) | undefined;
	readonly guidanceTools?: (() => GuidanceTools) | undefined;
};
export type Budget = {
	readonly contextWindow: number;
	readonly reserveTokens: number;
	/** One classification of how Posthorse may use this capacity. */
	readonly state: BudgetState;
	readonly usable: number;
	readonly rolloverAt: number;
};
export type BudgetState = "disabled" | "unsupported" | "enabled";
function budgetState(enabled: boolean, usable: number): BudgetState {
	if (!enabled) {
		return "disabled";
	}
	return usable >= MIN_USABLE_TOKENS ? "enabled" : "unsupported";
}
/** A synchronous evaluation owns one snapshot; never carry it across an await. */
export function policySnapshot(
	ctx: ExtensionContext,
	getPolicy: PolicyReader,
	livePolicy?: CompactionPolicy,
	resolvers?: ((ctx: ExtensionContext, host: PolicyContext) => string) | PolicySnapshotResolvers,
): PolicyContext {
	const resolveGuidance = typeof resolvers === "function" ? resolvers : resolvers?.guidance;
	const resolveGuidanceTools =
		typeof resolvers === "function" ? undefined : resolvers?.guidanceTools;
	let usageRead = false;
	let usage: ContextUsage | undefined;
	let settings: CompactionPolicy | undefined;
	let guidance: string | undefined;
	let tools: GuidanceTools | undefined;
	const host: PolicyContext = {
		estimationModel: ctx.model,
		getCompactionSettings: () => {
			settings ??= { ...(livePolicy ?? getPolicy(ctx)) };
			return settings;
		},
		getContextUsage: () => {
			if (!usageRead) {
				usage = ctx.getContextUsage();
				usageRead = true;
			}
			return usage;
		},
		getSystemPrompt: () => ctx.getSystemPrompt(),
		getGuidance: () => {
			guidance ??=
				resolveGuidance !== undefined ? resolveGuidance(ctx, host) : buildGuidance(host);
			return guidance;
		},
		...(resolveGuidanceTools === undefined
			? {}
			: {
					getGuidanceTools: () => {
						tools ??= resolveGuidanceTools();
						return tools;
					},
				}),
	};
	return host;
}
export function budgetFor(
	ctx: PolicyContext,
	contextWindow = ctx.getContextUsage()?.contextWindow,
): Budget | undefined {
	if (contextWindow === undefined || contextWindow <= 0) {
		return undefined;
	}
	const { enabled, reserveTokens } = ctx.getCompactionSettings();
	const usable = contextWindow - reserveTokens;
	return {
		contextWindow,
		reserveTokens,
		state: budgetState(enabled, usable),
		usable,
		rolloverAt: usable + 1,
	};
}
export function budgetGuidanceKey(ctx: PolicyContext): string {
	const budget = budgetFor(ctx);
	if (budget === undefined) {
		return ctx.getCompactionSettings().enabled ? "1:unknown" : "0:unknown";
	}
	return budget.state === "disabled"
		? `0:${budget.contextWindow}`
		: `1:${budget.contextWindow}:${budget.reserveTokens}`;
}
function guidanceToolRef(name: string, availability: GuidanceToolAvailability): string | undefined {
	if (availability === false) {
		return undefined;
	}
	return availability === "deferred" ? `${name} (deferred)` : name;
}
export function unsupportedMessage(
	budget: Budget,
	newContextAvailable: GuidanceToolAvailability = true,
): string {
	const newContextRef = guidanceToolRef("new_context", newContextAvailable);
	const reset =
		newContextRef === undefined
			? ""
			: ` ${newContextRef} remains available with a model-aware handoff limit.`;
	return `Posthorse: unsupported configuration. The model's context window (${formatCount(budget.contextWindow)} tokens) minus Pi's compaction.reserveTokens (${formatCount(budget.reserveTokens)}) leaves ${formatCount(budget.usable)} usable tokens; Posthorse needs at least ${formatCount(MIN_USABLE_TOKENS)}. Automatic Posthorse rollover and checkpoint reminders are off for this model, so Pi's own compaction applies. Lower compaction.reserveTokens in Pi settings or use a larger-context model.${reset}`;
}
function automaticGuidance(
	budget: Budget | undefined,
	enabled: boolean,
	tools: GuidanceTools,
): string {
	const newContextRef = guidanceToolRef("new_context", tools.newContext);
	if (!enabled) {
		const reset = newContextRef === undefined ? "" : ` ${newContextRef} remains available.`;
		return `Pi compaction is disabled in the available settings, so Posthorse sends no checkpoint reminder.${reset}`;
	}
	if (budget?.state === "unsupported") {
		return unsupportedMessage(budget, tools.newContext);
	}
	const line =
		budget === undefined
			? ""
			: `The rollover line is ${formatCount(budget.rolloverAt)} tokens used. `;
	const reset =
		newContextRef === undefined ? "" : ` ${newContextRef} is an optional clean reset.`;
	return `Pi rolls context over automatically, so the context window is not a deadline. Do not reduce scope, skip steps or verification, or write a final summary because rollover is near, and do not wait for the user to say "continue". Finish when the requested work and its verification are complete, or report a genuine blocker.
${line}Rollover keeps a recent-message tail without summarizing. One task-note reminder may arrive at the end of a working turn near the line: update the note only if it is stale, or write one if the task has none, then continue with the next step in the same run.${reset}`;
}
export function buildGuidance(
	ctx: PolicyContext,
	tools: GuidanceTools = ALL_GUIDANCE_TOOLS,
): string {
	const budget = budgetFor(ctx);
	const enabled =
		budget === undefined ? ctx.getCompactionSettings().enabled : budget.state !== "disabled";
	const capacity =
		budget === undefined
			? "Configured context capacity is unknown."
			: `Configured context capacity: ${formatCount(budget.contextWindow)} tokens (not remaining space).`;
	const remainingRef = guidanceToolRef("get_context_remaining", tools.getContextRemaining);
	const checkRemaining =
		remainingRef === undefined
			? ""
			: ` Before reporting a remaining-token count or changing your work plan because of context limits, call ${remainingRef}.`;
	return `## Automatic context management (Posthorse)
${automaticGuidance(budget, enabled, tools)}
${capacity} Do not guess capacity or remaining space from response-token or reasoning limits.${checkRemaining} If usage is unknown, report it as unknown. No routine budget checks are needed.
After rollover, restore relevant notes and todos, then verify live state before stateful or external work. History keeps prior turns; automatic handoffs record inputs, not progress.
Keep one concise note per task: goal, progress, decisions, and next steps. Preserve decisions and safety constraints, link evidence, and edit only changed sections. In that note or a linked tracker, distinguish what you assessed from what you delivered for each requested outcome, with proof or next steps. Honor corrections and holds without losing other items. Check delivery against the active scope before calling it done.`;
}
export function guidanceFor(ctx: PolicyContext): string {
	return ctx.getGuidance !== undefined
		? ctx.getGuidance()
		: buildGuidance(ctx, ctx.getGuidanceTools?.() ?? ALL_GUIDANCE_TOOLS);
}
function guidanceTokenCount(guidance: string): number {
	return estimateTokens({
		role: "system",
		content: `<posthorse>\n${guidance}\n</posthorse>`,
		timestamp: 0,
	});
}
function promptWithoutGuidanceSection(systemPrompt: string): string {
	return systemPrompt.replace(EMBEDDED_GUIDANCE_SECTION, "");
}
function systemTokens(ctx: PolicyContext): number {
	return estimateTokens({
		role: "system",
		content: promptWithoutGuidanceSection(ctx.getSystemPrompt()),
		timestamp: 0,
	});
}
/** Pi reports null usage just after compaction. Count the projected tail and record even then. */
export function fitsActiveWindow(
	ctx: PolicyContext,
	toolTokens: number,
	conversationTokens: number,
	followUp: string,
): boolean {
	const budget = budgetFor(ctx);
	if (budget === undefined) {
		return true;
	}
	const line = budget.state === "enabled" ? budget.rolloverAt : budget.contextWindow;
	const active = Math.max(
		ctx.getContextUsage()?.tokens ?? 0,
		systemTokens(ctx) + toolTokens + conversationTokens,
	);
	const pending = estimateTokens({ role: "user", content: followUp, timestamp: 0 });
	return active + guidanceTokens(ctx) + pending + PAGE_MARGIN_TOKENS < line;
}
/** ponytail: native estimates omit request-local guidance; reserve it until post-transform usage is exposed. */
export function guidanceTokens(ctx: PolicyContext): number {
	return guidanceTokenCount(guidanceFor(ctx));
}
/**
 * Which guidance the reservation subtracts: the text rebuilt for the next request, or the host's
 * effective text that is already in the prompt.
 */
export type GuidanceReservation = "rebuild" | "effective";
function reservedGuidanceTokens(
	ctx: PolicyContext,
	guidance: GuidanceReservation,
	guidanceTools: GuidanceTools | undefined,
): number {
	if (guidance !== "rebuild") {
		return guidanceTokens(ctx);
	}
	const tools = guidanceTools ?? ctx.getGuidanceTools?.() ?? ALL_GUIDANCE_TOOLS;
	return guidanceTokenCount(buildGuidance(ctx, tools));
}
export function pendingMessageTokens(
	message: MessageLike,
	model?: ExtensionContext["model"],
	estimates = tokenEstimates,
): number {
	return estimates.replay(
		{
			role: "user",
			content: [{ type: "text", text: textOf(message) }, ...journalMedia(message.content)],
			timestamp: 0,
		},
		model,
	);
}
type FreshOptions = {
	readonly pendingMessages?: readonly MessageLike[] | undefined;
	readonly cap?: number | undefined;
	readonly guidance?: GuidanceReservation | undefined;
	readonly guidanceTools?: GuidanceTools | undefined;
};
export function freshWindowTokens(
	ctx: PolicyContext,
	toolTokens: number,
	options: FreshOptions,
): { readonly operational: number; readonly hard: number } {
	const { pendingMessages = [], guidance = "rebuild", guidanceTools } = options;
	const budget = budgetFor(ctx);
	if (budget === undefined) {
		return { operational: Infinity, hard: Infinity };
	}
	const line = budget.state === "enabled" ? budget.rolloverAt : budget.contextWindow;
	const reservedGuidance = reservedGuidanceTokens(ctx, guidance, guidanceTools);
	const promptTokens = systemTokens(ctx) + reservedGuidance;
	const overhead = pendingMessages.reduce(
		(total, message) => total + pendingMessageTokens(message, ctx.estimationModel),
		promptTokens + toolTokens,
	);
	return {
		operational: line - PAGE_MARGIN_TOKENS - overhead,
		hard: budget.contextWindow - overhead,
	};
}
/** Half the fresh capacity after prompt/tool/input overhead remains for continued work. */
export function freshPayloadChars(
	ctx: PolicyContext,
	toolTokens: number,
	options: FreshOptions = {},
): number {
	const { operational } = freshWindowTokens(ctx, toolTokens, options);
	return Math.min(options.cap ?? MAX_HANDOFF_CHARS, Math.max(0, Math.floor(operational / 2)) * 4);
}
export function pageCapacity(ctx: PolicyContext, toolTokens: () => number): number {
	const usage = ctx.getContextUsage();
	if (usage === undefined || usage.tokens === null) {
		return (
			freshPayloadChars(ctx, toolTokens(), { cap: MAX_PAGE_CHARS, guidance: "effective" }) /
				4 +
			PAGE_MARGIN_TOKENS
		);
	}
	const budget = budgetFor(ctx, usage.contextWindow);
	const line = budget?.state === "enabled" ? budget.rolloverAt : usage.contextWindow;
	return line - usage.tokens - guidanceTokens(ctx);
}
