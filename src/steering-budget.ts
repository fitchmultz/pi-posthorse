import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";

export type PreparedSteeringBudget = {
	readonly type: "turn_end";
	readonly boundary: "explicit" | "threshold";
	readonly remainingTokens?: number;
	readonly matches: (summary: string, firstKeptEntryId: string | null) => boolean;
};

type TurnEndDecision =
	| { readonly type: "turn_end"; readonly boundary?: never; readonly remainingTokens?: never }
	| PreparedSteeringBudget;

type SteeringBudgetEmission =
	| [event: { readonly type: "ready" }]
	| [event: TurnEndDecision, turn: TurnEndEvent];

export function preparedSteeringBudget(
	boundary: PreparedSteeringBudget["boundary"],
	room: number,
	summary: string,
	firstKeptEntryId: string | null,
): PreparedSteeringBudget {
	return {
		type: "turn_end",
		boundary,
		...(Number.isFinite(room) ? { remainingTokens: Math.max(0, Math.floor(room)) } : {}),
		matches: (candidateSummary, candidateAnchor) =>
			candidateSummary === summary && candidateAnchor === firstKeptEntryId,
	};
}

function sessionOwner(
	manager: ExtensionContext["sessionManager"],
): (candidate: unknown) => boolean {
	const owner = new WeakRef(manager);
	return (candidate) => candidate !== undefined && owner.deref() === candidate;
}

function previewSlot() {
	let preview: TurnEndEvent | undefined;
	return {
		set(value: TurnEndEvent | undefined): void {
			preview = value;
		},
		withPreview: (price: (event: TurnEndEvent) => void): void => {
			if (preview !== undefined) {
				price(preview);
			}
		},
	};
}

export function emitSteeringBudget(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	...[event, turn]: SteeringBudgetEmission
): void {
	let preview: ReturnType<typeof previewSlot> | undefined;
	try {
		const { sessionManager } = ctx;
		const payload = { ...event, sessionId: sessionManager.getSessionId() };
		if ("matches" in payload) {
			Object.defineProperty(payload, "matches", { enumerable: false });
		}
		if (turn !== undefined) {
			Object.defineProperty(payload, "messageEntryId", { value: turn.messageEntryId });
			if (turn.entries.some((entry) => entry.type !== "custom")) {
				preview = previewSlot();
				preview.set(turn);
				Object.defineProperty(payload, "withPreview", { value: preview.withPreview });
			}
		} else {
			Object.defineProperty(payload, "owns", { value: sessionOwner(sessionManager) });
		}
		pi.events.emit("pi-posthorse:steering-budget", Object.freeze(payload));
	} catch {
		// Notification must not interrupt session startup or discard a boundary draft.
	} finally {
		preview?.set(undefined);
	}
}
