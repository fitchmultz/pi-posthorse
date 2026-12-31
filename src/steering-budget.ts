import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type SteeringBudgetEvent =
	| { readonly type: "ready" }
	| { readonly type: "turn_end"; readonly remainingTokens?: number };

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
