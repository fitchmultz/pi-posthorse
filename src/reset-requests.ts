import type {
	ExtensionAPI,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "./core-contracts.ts";

type RequestState =
	| { readonly kind: "pending"; readonly handoff?: string }
	| { readonly kind: "settled"; readonly handoff?: string }
	| { readonly kind: "failed" };
type ForegroundCall = {
	readonly id: string;
	terminate: boolean;
	ambiguous?: true;
	state: RequestState;
};
/** One turn's batch outcome: the settled request to honor, or why the turn keeps its context. */
export type ResetOutcome =
	| { readonly kind: "no-reset"; readonly reason: "absent" | "failed" | "aborted" }
	| { readonly kind: "reset"; readonly handoff: string };

/** Native call ancestry joins nested requests to the foreground receipt that settles them. */
export class ResetRequests {
	readonly #active = new Map<string, ForegroundCall>();
	readonly #roots = new Map<string, ForegroundCall>();
	#nestedFailed = false;
	constructor(pi: ExtensionAPI) {
		pi.on("tool_execution_start", (event) => {
			this.#start(event);
		});
		pi.on("tool_execution_end", (event) => {
			this.#finish(event);
		});
	}
	clear(): void {
		this.#active.clear();
		this.#roots.clear();
		this.#nestedFailed = false;
	}
	#start(event: ToolExecutionStartEvent): void {
		const parent = event.parentToolCallId;
		const existingRoot = this.#roots.get(event.toolCallId);
		if (existingRoot !== undefined) {
			// An end receipt cannot distinguish the duplicate from the original root.
			existingRoot.ambiguous = true;
			existingRoot.terminate = false;
			existingRoot.state = { kind: "failed" };
			return;
		}
		const root: ForegroundCall | undefined =
			parent === undefined
				? { id: event.toolCallId, terminate: false, state: { kind: "pending" } }
				: this.#active.get(parent);
		if (root === undefined || (parent !== undefined && this.#active.get(root.id) !== root)) {
			return;
		}
		this.#active.set(event.toolCallId, root);
		if (parent === undefined) {
			this.#roots.set(root.id, root);
		}
	}
	#finish(event: ToolExecutionEndEvent): void {
		const root = this.#active.get(event.toolCallId);
		this.#active.delete(event.toolCallId);
		if (root === undefined) {
			return;
		}
		if (root.ambiguous === true) {
			return;
		}
		if (event.toolCallId === root.id) {
			const result: unknown = event.result;
			root.terminate = isRecord(result) && result["terminate"] === true;
		}
		if (root.state.kind !== "pending") {
			return;
		}
		if (event.isError && event.toolCallId !== root.id) {
			// A caught nested error vetoes the reset without failing its foreground call.
			this.#nestedFailed = true;
		} else if (event.isError) {
			root.state = { kind: "failed" };
		} else if (event.toolCallId === root.id) {
			root.state = { ...root.state, kind: "settled" };
		}
	}
	/** The first request within one foreground root owns its handoff. */
	request(id: string, handoff: string): void {
		const root = this.#active.get(id);
		if (root === undefined || this.#active.get(root.id) !== root) {
			throw new Error("Request new_context from the current foreground tool batch.");
		}
		if (this.#roots.values().some((call) => call.state.kind === "failed")) {
			throw new Error(
				"A tool failure or duplicate call in the current foreground batch cancelled the new_context request. Try again in the next turn.",
			);
		}
		if (root.state.kind === "pending" && root.state.handoff === undefined) {
			root.state = { kind: "pending", handoff };
		}
	}
	/**
	 * Settles the whole foreground batch. Any failed receipt cancels the reset, an aborted turn
	 * keeps its context, and the first settled receipt that carries a handoff is honored.
	 * Results use host batch order, not completion order; settling consumes all requests.
	 */
	settle(
		results: TurnEndEvent["toolResults"],
		options: { readonly aborted: boolean },
	): { readonly reset: ResetOutcome; readonly terminates: boolean } {
		// Pi drops terminate from transcript receipts and ends only an all-terminating batch.
		const terminates =
			results.length > 0 &&
			results.every((result) => this.#roots.get(result.toolCallId)?.terminate === true);
		const states = results.map((result) =>
			result.isError
				? { kind: "failed" as const }
				: this.#roots.get(result.toolCallId)?.state,
		);
		const reset = resetOutcome(states, options.aborted, this.#nestedFailed);
		this.clear();
		return { reset, terminates };
	}
}
function resetOutcome(
	states: readonly (RequestState | undefined)[],
	aborted: boolean,
	nestedFailed: boolean,
): ResetOutcome {
	if (nestedFailed || states.some((state) => state?.kind === "failed")) {
		return { kind: "no-reset", reason: "failed" };
	}
	const settled = states.find(
		(state): state is { readonly kind: "settled"; readonly handoff: string } =>
			state?.kind === "settled" && state.handoff !== undefined,
	);
	if (settled === undefined) {
		return { kind: "no-reset", reason: "absent" };
	}
	return aborted
		? { kind: "no-reset", reason: "aborted" }
		: { kind: "reset", handoff: settled.handoff };
}
