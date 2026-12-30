import { estimateTokens, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	MAX_HANDOFF_CHARS,
	MAX_PAGE_CHARS,
	MIN_USABLE_TOKENS,
	PAGE_MARGIN_TOKENS,
	budgetState,
	freshRolloverLine,
	formatCount,
	type BudgetState,
	type CompactionPolicy,
	type ContextUsage,
	type GuidanceToolAvailability,
	type GuidanceTools,
	type GuidanceUpdates,
	type MessageLike,
	type PolicyContext,
	type PolicyReader,
} from "./contracts.ts";
import { tokenEstimates } from "./host.ts";
import { guidanceUpdateMessage, wrapGuidanceSection } from "./guidance-placement.ts";
import { journalMedia, textOf } from "./message-text.ts";

export type { GuidanceToolAvailability, GuidanceTools } from "./contracts.ts";
export type { BudgetState } from "./contracts.ts";

const TOP_LEVEL_SECTION_OPEN = /^<([a-z][a-z0-9_-]*)>$/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;
const GUIDANCE_HEADING = "## Automatic context management (Posthorse)";
export const ALL_GUIDANCE_TOOLS: GuidanceTools = {
	newContext: true,
	getContextRemaining: true,
};
export type GuidanceEstimate = {
	readonly current: string;
	readonly locked?: GuidanceUpdates;
};
type PolicySnapshotResolvers = {
	readonly guidance: (ctx: ExtensionContext, host: PolicyContext) => GuidanceEstimate;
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
/** A synchronous evaluation owns one snapshot; never carry it across an await. */
export function policySnapshot(
	ctx: ExtensionContext,
	getPolicy: PolicyReader,
	livePolicy?: CompactionPolicy,
	resolvers?: PolicySnapshotResolvers,
): PolicyContext {
	const resolveGuidanceTools = resolvers?.guidanceTools;
	let usageRead = false;
	let usage: ContextUsage | undefined;
	let settings: CompactionPolicy | undefined;
	let guidance: GuidanceEstimate | undefined;
	const estimate = () => {
		guidance ??= resolvers?.guidance(ctx, host) ?? { current: buildGuidance(host) };
		return guidance;
	};
	let tools: GuidanceTools | undefined;
	const host: PolicyContext = {
		estimationModel: ctx.model,
		getCompactionSettings: () => {
			settings ??= { ...(livePolicy ?? getPolicy(ctx)) };
			return settings;
		},
		getContextUsage: () => {
			if (!usageRead) {
				const raw = ctx.getContextUsage();
				usage =
					raw !== undefined && raw.tokens !== null && !Number.isFinite(raw.tokens)
						? { ...raw, tokens: null, percent: null }
						: raw;
				usageRead = true;
			}
			return usage;
		},
		getSystemPrompt: () =>
			typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : "",
		getGuidance: () => estimate().current,
		getGuidanceUpdates: () => estimate().locked,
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
	if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return undefined;
	}
	const { enabled, reserveTokens } = ctx.getCompactionSettings();
	if (!Number.isFinite(reserveTokens) || reserveTokens < 0) {
		return undefined;
	}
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
	const usable = Math.max(0, budget.usable);
	const remedy =
		budget.contextWindow < MIN_USABLE_TOKENS
			? `The model's context window is under ${formatCount(MIN_USABLE_TOKENS)} tokens, so lowering compaction.reserveTokens cannot make it usable. Use a larger-context model.`
			: `Lower compaction.reserveTokens in Pi settings or use a larger-context model.`;
	return `Posthorse: unsupported configuration. The model's context window (${formatCount(budget.contextWindow)} tokens) minus Pi's compaction.reserveTokens (${formatCount(budget.reserveTokens)}) leaves ${formatCount(usable)} usable tokens; Posthorse needs at least ${formatCount(MIN_USABLE_TOKENS)}. Automatic Posthorse rollover and checkpoint reminders are off for this model, so Pi's own compaction applies. ${remedy}${reset}`;
}
type GuidanceMode = "disabled" | "unsupported" | "unknown" | "enabled";
function guidanceMode(ctx: PolicyContext, budget: Budget | undefined): GuidanceMode {
	if (budget?.state === "disabled") {
		return "disabled";
	}
	if (budget?.state === "unsupported") {
		return "unsupported";
	}
	if (!ctx.getCompactionSettings().enabled) {
		return "disabled";
	}
	return budget === undefined ? "unknown" : "enabled";
}
function automaticGuidance(
	budget: Budget | undefined,
	mode: GuidanceMode,
	tools: GuidanceTools,
): string {
	const newContextRef = guidanceToolRef("new_context", tools.newContext);
	if (mode === "disabled") {
		const reset = newContextRef === undefined ? "" : ` ${newContextRef} remains available.`;
		return `Pi compaction is disabled in the available settings, so automatic rollover and checkpoint reminders are off.${reset}`;
	}
	if (mode === "unsupported" && budget !== undefined) {
		return unsupportedMessage(budget, tools.newContext);
	}
	const reset =
		newContextRef === undefined ? "" : ` ${newContextRef} is an optional clean reset.`;
	if (mode === "unknown") {
		return `Automatic rollover and checkpoint reminders are unavailable until the active model's context capacity is known.${reset}`;
	}
	const line =
		budget === undefined
			? ""
			: `The rollover line is ${formatCount(budget.rolloverAt)} tokens used. `;
	return `Pi rolls context over automatically, so the context window is not a deadline. Do not reduce scope, skip steps or verification, or write a final summary because rollover is near, and do not wait for the user to say "continue". Finish when the requested work and its verification are complete, or report a genuine blocker.
${line}Rollover keeps a recent-message tail and does not generate a progress summary; a supported host may add a one-line provider pointer. One task-note reminder may arrive at the end of a working turn near the line: update the note only if it is stale, or write one if the task has none, then continue with the next step in the same run.${reset}`;
}
function guidanceTail(mode: GuidanceMode): string {
	let after: string;
	switch (mode) {
		case "enabled":
			after = "After rollover, ";
			break;
		case "disabled":
			after = "After a manual reset or compaction, ";
			break;
		case "unsupported":
			after = "After Pi's own compaction or a manual reset, ";
			break;
		case "unknown":
			after = "After a rollover, Pi's own compaction, or a manual reset, ";
			break;
	}
	return `${after}restore relevant notes and todos, then verify live state before stateful or external work. History keeps prior turns; handoffs record inputs, not progress.
Keep one concise note per task: goal, progress, decisions, and next steps. Preserve decisions and safety constraints, link evidence, and edit only changed sections. In that note or a linked tracker, distinguish what you assessed from what you delivered for each requested outcome, with proof or next steps. Honor corrections and holds without losing other items. Check delivery against the active scope before calling it done.`;
}
export function buildGuidance(
	ctx: PolicyContext,
	tools: GuidanceTools = ALL_GUIDANCE_TOOLS,
): string {
	const budget = budgetFor(ctx);
	const mode = guidanceMode(ctx, budget);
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
${automaticGuidance(budget, mode, tools)}
${capacity} Do not guess capacity or remaining space from response-token or reasoning limits.${checkRemaining} If usage is unknown, report it as unknown. No routine budget checks are needed.
${guidanceTail(mode)}`;
}
function effectiveGuidance(ctx: PolicyContext): string {
	return ctx.getGuidance !== undefined
		? ctx.getGuidance()
		: buildGuidance(ctx, ctx.getGuidanceTools?.() ?? ALL_GUIDANCE_TOOLS);
}
function guidanceTokenCount(guidance: string): number {
	return estimateTokens({
		role: "system",
		content: wrapGuidanceSection(guidance),
		timestamp: 0,
	});
}
type EmbeddedGuidanceMatch = {
	readonly removeStart: number;
	readonly removeEnd: number;
	readonly section: string;
};
function isTopLevelEnd(text: string, index: number): boolean {
	return index === text.length || text.startsWith("\n\n", index);
}
function findSectionClose(text: string, tag: string, from: number, last: boolean): number {
	const needle = `\n</${tag}>`;
	let pos = last ? text.lastIndexOf(needle) : text.indexOf(needle, from);
	while (pos >= from) {
		const end = pos + needle.length;
		if (isTopLevelEnd(text, end)) {
			return end;
		}
		pos = last ? text.lastIndexOf(needle, pos - 1) : text.indexOf(needle, pos + 1);
	}
	return -1;
}
function isClosingFence(line: string, ch: string, minLen: number): boolean {
	let start = 0;
	while (start < 3 && line[start] === " ") {
		start++;
	}
	if (line.length - start < minLen) {
		return false;
	}
	for (let index = start; index < line.length; index++) {
		if (line[index] !== ch) {
			return false;
		}
	}
	return true;
}
function findFenceClose(text: string, marker: string, from: number): number {
	let cursor = from;
	const ch = marker[0] ?? "`";
	const minLen = marker.length;
	while (cursor < text.length) {
		const nl = text.indexOf("\n", cursor);
		const lineEnd = nl === -1 ? text.length : nl;
		if (isClosingFence(text.slice(cursor, lineEnd).trimEnd(), ch, minLen)) {
			return nl === -1 ? text.length : nl + 1;
		}
		if (nl === -1) {
			break;
		}
		cursor = nl + 1;
	}
	return -1;
}
function nextBlockAfter(text: string, closeEnd: number): number {
	return text.startsWith("\n\n", closeEnd) ? closeEnd + 2 : closeEnd;
}
function matchPosthorseSection(
	text: string,
	cursor: number,
	bodyStart: number,
): EmbeddedGuidanceMatch | number {
	const closeEnd = findSectionClose(text, "posthorse", bodyStart, false);
	if (closeEnd === -1) {
		return -1;
	}
	const nextNl = text.indexOf("\n", bodyStart);
	const firstLine = text.slice(bodyStart, nextNl === -1 ? text.length : nextNl);
	if (firstLine !== GUIDANCE_HEADING) {
		return nextBlockAfter(text, closeEnd);
	}
	const removeStart = cursor >= 2 ? cursor - 2 : 0;
	const removeEnd =
		removeStart === 0 && text.startsWith("\n\n", closeEnd) ? closeEnd + 2 : closeEnd;
	return { removeStart, removeEnd, section: text.slice(cursor, closeEnd) };
}
function stepTopLevelSection(
	text: string,
	cursor: number,
	line: string,
	bodyStart: number,
): EmbeddedGuidanceMatch | number {
	const tag = TOP_LEVEL_SECTION_OPEN.exec(line)?.[1];
	if (tag === undefined) {
		return -1;
	}
	if (tag === "posthorse") {
		return matchPosthorseSection(text, cursor, bodyStart);
	}
	const closeEnd = findSectionClose(text, tag, bodyStart, true);
	return closeEnd === -1 ? -1 : nextBlockAfter(text, closeEnd);
}
/**
 * Locate only a top-level `<posthorse>` section rendered by Pi, never quoted examples nested
 * inside `<project_context>`, `<addendum>`, other prompt sections, or Markdown code fences.
 */
function findEmbeddedGuidanceSection(systemPrompt: string): EmbeddedGuidanceMatch | undefined {
	let cursor = 0;
	while (cursor < systemPrompt.length) {
		const nl = systemPrompt.indexOf("\n", cursor);
		const line = systemPrompt.slice(cursor, nl === -1 ? systemPrompt.length : nl);
		if (nl === -1) {
			break;
		}
		const fence = FENCE_OPEN.exec(line)?.[1];
		const fenceClose = fence === undefined ? -1 : findFenceClose(systemPrompt, fence, nl + 1);
		if (fenceClose !== -1) {
			cursor = fenceClose;
			continue;
		}
		const atBlockStart = cursor === 0 || systemPrompt.slice(cursor - 2, cursor) === "\n\n";
		if (atBlockStart) {
			const stepped = stepTopLevelSection(systemPrompt, cursor, line, nl + 1);
			if (typeof stepped !== "number") {
				return stepped;
			}
			if (stepped !== -1) {
				cursor = stepped;
				continue;
			}
		}
		cursor = nl + 1;
	}
	return undefined;
}
function promptWithoutGuidanceSection(systemPrompt: string): string {
	const match = findEmbeddedGuidanceSection(systemPrompt);
	return match === undefined
		? systemPrompt
		: systemPrompt.slice(0, match.removeStart) + systemPrompt.slice(match.removeEnd);
}
function systemTokens(ctx: PolicyContext): number {
	return estimateTokens({
		role: "system",
		content: promptWithoutGuidanceSection(ctx.getSystemPrompt()),
		timestamp: 0,
	});
}
/** Pi's latest successful response includes the leading prompt and all earlier anchored updates. */
function activeGuidanceTokens(ctx: PolicyContext): { total: number; pending: number } {
	const locked = ctx.getGuidanceUpdates?.();
	if (locked !== undefined) {
		let total = guidanceTokenCount(locked.leading);
		let pending = 0;
		for (const [index, update] of locked.updates.entries()) {
			const tokens = estimateTokens(guidanceUpdateMessage(update.text));
			total += tokens;
			if (index >= locked.measured) {
				pending += tokens;
			}
		}
		return { total, pending };
	}
	const total = guidanceTokens(ctx);
	const match = findEmbeddedGuidanceSection(ctx.getSystemPrompt());
	if (match === undefined) {
		return { total, pending: total };
	}
	const persisted = estimateTokens({ role: "system", content: match.section, timestamp: 0 });
	return { total, pending: Math.max(0, total - persisted) };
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
	const line = freshRolloverLine(
		budget.contextWindow,
		budget.state === "enabled" ? budget.rolloverAt : undefined,
	);
	const guidance = activeGuidanceTokens(ctx);
	const reportedTokens = ctx.getContextUsage()?.tokens;
	const reportedActive =
		(reportedTokens !== undefined && reportedTokens !== null && Number.isFinite(reportedTokens)
			? reportedTokens
			: 0) + guidance.pending;
	const staticActive = systemTokens(ctx) + toolTokens + conversationTokens + guidance.total;
	const active = Math.max(reportedActive, staticActive);
	const pending = estimateTokens({ role: "user", content: followUp, timestamp: 0 });
	return active + pending + PAGE_MARGIN_TOKENS < line;
}
function guidanceTokens(ctx: PolicyContext): number {
	return guidanceTokenCount(effectiveGuidance(ctx));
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
	const line = freshRolloverLine(
		budget.contextWindow,
		budget.state === "enabled" ? budget.rolloverAt : undefined,
	);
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
	if (usage === undefined || usage.tokens === null || !Number.isFinite(usage.tokens)) {
		return (
			freshPayloadChars(ctx, toolTokens(), { cap: MAX_PAGE_CHARS, guidance: "effective" }) /
				4 +
			PAGE_MARGIN_TOKENS
		);
	}
	if (!Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) {
		return Infinity;
	}
	const budget = budgetFor(ctx, usage.contextWindow);
	const line = budget?.state === "enabled" ? budget.rolloverAt : usage.contextWindow;
	return line - usage.tokens - activeGuidanceTokens(ctx).pending;
}
