import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type PreparedSteeringBudget = {
	readonly type: "turn_end";
	readonly boundary: "explicit" | "threshold";
	readonly remainingTokens?: number;
};

type SteeringBudgetEvent =
	| { readonly type: "ready" }
	| { readonly type: "turn_end"; readonly boundary?: never; readonly remainingTokens?: never }
	| PreparedSteeringBudget;

export function emitSteeringBudget(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	event: SteeringBudgetEvent,
): void {
	try {
		pi.events.emit(
			"pi-posthorse:steering-budget",
			Object.freeze({ ...event, sessionId: ctx.sessionManager.getSessionId() }),
		);
	} catch {
		// Notification must not interrupt session startup or discard a boundary draft.
	}
}
