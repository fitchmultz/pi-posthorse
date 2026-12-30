import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	budgetFor,
	freshPayloadChars,
	unsupportedMessage,
	type GuidanceToolAvailability,
} from "./budget.ts";
import { activeGuidanceTools } from "./guidance.ts";
import { isToolOnlyHost } from "./host.ts";
import { EMPTY_HANDOFF, MAX_HANDOFF_CHARS, formatCount } from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import { toolCards } from "./ui/cards.ts";
import { textResult, type PosthorseDisplay, type TextResult } from "./ui/display.ts";

function contextReport(
	host: PolicyContext,
	newContextAvailable: GuidanceToolAvailability,
): TextResult {
	const usage = host.getContextUsage();
	if (usage === undefined || usage.tokens === null || !Number.isFinite(usage.tokens)) {
		return textResult("Context usage is not known until the next model response.", [], {
			kind: "context",
		});
	}
	const budget = budgetFor(host, usage.contextWindow);
	if (budget === undefined) {
		return textResult("Context usage is not known until the next model response.", [], {
			kind: "context",
		});
	}
	const percent = usage.percent !== null && Number.isFinite(usage.percent) ? usage.percent : null;
	const sanitizedUsage = percent === usage.percent ? usage : { ...usage, percent };
	const display: PosthorseDisplay = {
		kind: "context",
		usage: sanitizedUsage,
		rollover: budget.state,
		...(budget.state === "enabled" ? { rolloverAt: budget.rolloverAt } : {}),
	};
	const percentText = percent === null ? "" : `, ${Math.round(percent)}%`;
	const configured = `≈${formatCount(Math.max(0, usage.contextWindow - usage.tokens))} tokens until the configured context limit (${formatCount(usage.tokens)}/${formatCount(usage.contextWindow)} used${percentText}). Best available native estimate.`;
	if (budget.state === "disabled") {
		return textResult(
			`Automatic rollover is disabled in the available settings (Pi compaction.enabled=false). ${configured}`,
			[],
			display,
		);
	}
	if (budget.state === "unsupported") {
		return textResult(
			`${unsupportedMessage(budget, newContextAvailable)} ${configured}`,
			[],
			display,
		);
	}
	return textResult(
		`≈${formatCount(Math.max(0, budget.rolloverAt - usage.tokens))} tokens until automatic rollover (line at ${formatCount(budget.rolloverAt)}); ${configured}`,
		[],
		display,
	);
}
export function registerContextTools(
	pi: ExtensionAPI,
	policy: (ctx: ExtensionContext) => PolicyContext,
	activeToolTokens: () => number,
	requestReset: (id: string, handoff: string) => void,
): void {
	pi.registerTool({
		name: "new_context",
		label: "New Context",
		...toolCards("new_context"),
		description:
			"Optionally request a deliberate clean context reset once the current foreground tools succeed; retains no prior messages, unlike a rollover that keeps recent messages. Background work continues. Earlier conversation stays recoverable through history. Put continuation state in handoff, or save fuller state in notes first. Do not reset only because a reminder arrived.",
		promptSnippet: "optionally request a clean context reset with an optional handoff",
		parameters: Type.Object(
			{
				handoff: Type.Optional(
					Type.String({
						description: "What the fresh window needs to continue, as readable prose",
						maxLength: MAX_HANDOFF_CHARS,
					}),
				),
			},
			{ additionalProperties: false },
		),
		async execute(id, { handoff }, _signal, _onUpdate, ctx) {
			if (isToolOnlyHost(ctx)) {
				throw new Error(
					"new_context is unavailable in a tool-only host without an active model loop.",
				);
			}
			const trimmed = handoff?.trim();
			const limit = freshPayloadChars(policy(ctx), activeToolTokens());
			if (trimmed !== undefined && trimmed !== "" && trimmed.length > limit) {
				throw new Error(
					`Handoff is too large for the active model (${formatCount(trimmed.length)} characters; limit ${formatCount(limit)}). Save fuller state in notes, then retry with a shorter handoff or no handoff.`,
				);
			}
			const result = textResult(
				"Requested a fresh Pi context after the current foreground tools succeed. Background work continues across the reset. Earlier conversation stays in session history.",
				[],
				{ kind: "new-context" },
			);
			requestReset(id, trimmed === undefined || trimmed === "" ? EMPTY_HANDOFF : trimmed);
			return result;
		},
	});
	pi.registerTool({
		name: "get_context_remaining",
		label: "Context Remaining",
		...toolCards("get_context_remaining"),
		description:
			"Estimate tokens left before the configured context limit and, when automatic rollover is enabled, Pi's automatic rollover line. Check before reporting remaining space or changing your work plan because of context limits. A notes reminder may arrive on a working turn when reminders are enabled; continue afterward, and let automatic rollover happen when it applies. No routine checks are needed.",
		promptSnippet:
			"verify remaining context before reporting a token count or changing plans because of context limits",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			if (isToolOnlyHost(ctx)) {
				return textResult(
					"Context usage is unavailable in a tool-only host without an active model loop.",
					[],
					{ kind: "context" },
				);
			}
			return contextReport(policy(ctx), activeGuidanceTools(pi).newContext);
		},
	});
}
