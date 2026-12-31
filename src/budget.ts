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
	type MessageLike,
} from "./core-contracts.ts";
import type { GuidanceUpdates, PolicyContext, PolicyReader } from "./contracts.ts";
import { isToolOnlyHost, tokenEstimates } from "./host.ts";
import { guidanceUpdateMessage, wrapGuidanceSection } from "./guidance-placement.ts";
import { journalMedia, textOf } from "./message-text.ts";

export type { GuidanceToolAvailability, GuidanceTools } from "./core-contracts.ts";
export type { BudgetState } from "./core-contracts.ts";

const TOP_LEVEL_SECTION_OPEN = /^<([a-z][a-z0-9_-]*)>$/u;
const FENCE_OPEN = /^ {0,3}(`{3,})(?=[^`]*$)|^ {0,3}(~{3,})/u;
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
	ctx: ExtensionContext & { readonly getContextModel?: () => PolicyContext["estimationModel"] },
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
		...(isToolOnlyHost(ctx) ? { toolHostOnly: true } : {}),
		estimationModel: ctx.getContextModel === undefined ? ctx.model : ctx.getContextModel(),
		getCompactionSettings: () => {
			settings ??= { ...(livePolicy ?? getPolicy(ctx)) };
			return settings;
		},
		getContextUsage: () => {
			if (!usageRead) {
				const raw = ctx.getContextUsage();
				usage =
					raw !== undefined &&
					raw.tokens !== null &&
					(!Number.isFinite(raw.tokens) || raw.tokens < 0)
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
function knownContextWindow(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value) && value > 0;
}

export function budgetFor(
	ctx: PolicyContext,
	contextWindow = ctx.getContextUsage()?.contextWindow,
): Budget | undefined {
	if (!knownContextWindow(contextWindow)) {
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
	const window = ctx.getContextUsage()?.contextWindow;
	const budget = budgetFor(ctx, window);
	if (budget === undefined) {
		const enabled = ctx.getCompactionSettings().enabled ? 1 : 0;
		return knownContextWindow(window) ? `${enabled}:invalid:${window}` : `${enabled}:unknown`;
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
type GuidanceMode = "disabled" | "unsupported" | "unknown" | "invalid" | "enabled";
function guidanceMode(
	ctx: PolicyContext,
	budget: Budget | undefined,
	window: number | undefined,
): GuidanceMode {
	if (budget?.state === "disabled") {
		return "disabled";
	}
	if (budget?.state === "unsupported") {
		return "unsupported";
	}
	if (!ctx.getCompactionSettings().enabled) {
		return "disabled";
	}
	if (budget !== undefined) {
		return "enabled";
	}
	return knownContextWindow(window) ? "invalid" : "unknown";
}
export const INVALID_RESERVE =
	"Pi's compaction.reserveTokens must be a finite, non-negative number.";

export function freshCapacityRemedy(ctx: PolicyContext): string {
	const budget = budgetFor(ctx);
	if (budget === undefined && knownContextWindow(ctx.getContextUsage()?.contextWindow)) {
		if (ctx.getCompactionSettings().enabled) {
			return `${INVALID_RESERVE} Correct it in Pi settings, or reduce active tools or shorten the system prompt.`;
		}
	}
	return budget !== undefined &&
		budget.state !== "disabled" &&
		budget.contextWindow >= MIN_USABLE_TOKENS &&
		budget.reserveTokens > 0
		? "Lower compaction.reserveTokens, reduce active tool declarations, shorten the system prompt, or select a larger-context model."
		: "Reduce active tool declarations, shorten the system prompt, or select a larger-context model.";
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
	if (mode === "invalid") {
		return `Automatic rollover and checkpoint reminders are off because Pi's compaction settings are invalid. ${INVALID_RESERVE}${reset}`;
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
		case "invalid":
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
	const window = ctx.getContextUsage()?.contextWindow;
	const budget = budgetFor(ctx, window);
	const mode = guidanceMode(ctx, budget, window);
	const capacity = knownContextWindow(window)
		? `Configured context capacity: ${formatCount(window)} tokens (not remaining space).`
		: "Configured context capacity is unknown.";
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
	return (
		index === text.length ||
		(index === text.length - 1 && text[index] === "\n") ||
		text.startsWith("\n\n", index)
	);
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
function fenceMarker(line: string): string | undefined {
	const match = FENCE_OPEN.exec(line);
	return match?.[1] ?? match?.[2];
}
function findSectionClose(text: string, tag: string, from: number): number {
	const opening = `<${tag}>`;
	const closing = `</${tag}>`;
	let depth = 1;
	let cursor = from;
	while (cursor < text.length) {
		const nl = text.indexOf("\n", cursor);
		const end = nl === -1 ? text.length : nl;
		const line = text.slice(cursor, end);
		const fence = fenceMarker(line);
		if (fence !== undefined) {
			cursor = findFenceClose(text, fence, end + 1);
			if (cursor === -1) {
				return -1;
			}
			continue;
		}
		if (line === opening) {
			depth++;
		} else if (line === closing && (depth > 1 || isTopLevelEnd(text, end))) {
			depth--;
			if (depth === 0) {
				return end;
			}
		}
		cursor = end + 1;
	}
	return -1;
}
function nextBlockAfter(text: string, closeEnd: number): number {
	if (text.startsWith("\n\n", closeEnd)) {
		return closeEnd + 2;
	}
	return closeEnd === text.length - 1 && text[closeEnd] === "\n" ? text.length : closeEnd;
}
function matchPosthorseSection(
	text: string,
	cursor: number,
	bodyStart: number,
): EmbeddedGuidanceMatch | number {
	const closeEnd = findSectionClose(text, "posthorse", bodyStart);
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
		closeEnd === text.length - 1 || removeStart === 0
			? nextBlockAfter(text, closeEnd)
			: closeEnd;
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
	const closeEnd = findSectionClose(text, tag, bodyStart);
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
		const fence = fenceMarker(line);
		if (fence !== undefined) {
			cursor = findFenceClose(systemPrompt, fence, nl + 1);
			if (cursor === -1) {
				return undefined;
			}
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
function systemTokens(prompt: string, match = findEmbeddedGuidanceSection(prompt) ?? null): number {
	return estimateTokens({
		role: "system",
		content:
			match === null
				? prompt
				: prompt.slice(0, match.removeStart) + prompt.slice(match.removeEnd),
		timestamp: 0,
	});
}
/** Pi's latest successful response includes the leading prompt and all earlier anchored updates. */
function activeGuidanceTokens(
	ctx: PolicyContext,
	embedded?: EmbeddedGuidanceMatch | null,
): { total: number; pending: number } {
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
	const match =
		embedded === undefined ? findEmbeddedGuidanceSection(ctx.getSystemPrompt()) : embedded;
	if (!match) {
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
	const prompt = ctx.getSystemPrompt();
	const embedded = findEmbeddedGuidanceSection(prompt) ?? null;
	const guidance = activeGuidanceTokens(ctx, embedded);
	const reportedTokens = ctx.getContextUsage()?.tokens;
	const reportedActive =
		(reportedTokens !== undefined && reportedTokens !== null && Number.isFinite(reportedTokens)
			? reportedTokens
			: 0) + guidance.pending;
	const staticActive =
		systemTokens(prompt, embedded) + toolTokens + conversationTokens + guidance.total;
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
	const promptTokens = systemTokens(ctx.getSystemPrompt()) + reservedGuidance;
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
export function freshPayloadLimit(operational: number, cap = MAX_HANDOFF_CHARS): number {
	return Math.min(cap, Math.max(0, Math.floor(operational / 2)) * 4);
}

export function freshPayloadChars(
	ctx: PolicyContext,
	toolTokens: number,
	options: FreshOptions = {},
): number {
	const { operational } = freshWindowTokens(ctx, toolTokens, options);
	return freshPayloadLimit(operational, options.cap);
}
export function pageCapacity(ctx: PolicyContext, toolTokens: () => number): number {
	const usage = ctx.getContextUsage();
	if (
		usage === undefined ||
		usage.tokens === null ||
		!Number.isFinite(usage.tokens) ||
		usage.tokens < 0
	) {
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
