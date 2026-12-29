import type { Result } from "@earendil-works/pi-roam/v1/web";
import type { NewContextOutcomeValue, RolloverOutcomeValue } from "./own.ts";

export type ContextCommandTranslate = (
	key: "contextAlreadyFresh" | "rolloverAborted" | "rolloverAbortedFollowUpNotSent",
) => string;

export async function handleNewContextResult(
	result: Result<NewContextOutcomeValue>,
	options: {
		readonly followUp: string;
		readonly sendFollowUp: ((text: string) => Promise<Result<unknown>>) | undefined;
		readonly t: ContextCommandTranslate;
	},
): Promise<Result<unknown>> {
	if (result.kind !== "done") {
		return result;
	}
	if (options.followUp === "") {
		return result.value === "already-fresh"
			? { kind: "failed", error: options.t("contextAlreadyFresh") }
			: result;
	}
	if (options.sendFollowUp === undefined) {
		return result;
	}
	return options.sendFollowUp(options.followUp);
}

export async function handleRolloverResult(
	result: Result<RolloverOutcomeValue>,
	options: {
		readonly followUp: string;
		readonly sendFollowUp: ((text: string) => Promise<Result<unknown>>) | undefined;
		readonly t: ContextCommandTranslate;
	},
): Promise<Result<unknown>> {
	if (result.kind !== "done") {
		return result;
	}
	if (result.value !== "rolled-over") {
		return {
			kind: "failed",
			error: options.t(
				options.followUp === "" ? "rolloverAborted" : "rolloverAbortedFollowUpNotSent",
			),
		};
	}
	if (options.followUp === "" || options.sendFollowUp === undefined) {
		return result;
	}
	return options.sendFollowUp(options.followUp);
}
