import type { Result } from "@earendil-works/pi-roam/v1/web";
import type { NewContextOutcomeValue, RolloverOutcomeValue } from "./own.ts";

type FollowUpMessage = "resetFollowUpNotSent" | "freshFollowUpNotSent" | "rolloverFollowUpNotSent";

export type ContextCommandTranslate = (
	...args:
		| [key: "contextAlreadyFresh" | "rolloverAborted" | "rolloverAbortedFollowUpNotSent"]
		| [key: FollowUpMessage, reason: string]
) => string;

type FollowUpOptions = {
	readonly followUp: string;
	readonly sendFollowUp: ((text: string) => Promise<Result<unknown>>) | undefined;
	readonly t: ContextCommandTranslate;
};

async function sendAfterContextChange(
	options: FollowUpOptions,
	message: FollowUpMessage,
): Promise<Result<unknown>> {
	const sent = await options.sendFollowUp?.(options.followUp);
	if (sent?.kind === "done") {
		return sent;
	}
	return {
		kind: "failed",
		error: options.t(message, sent?.kind === "failed" ? sent.error : ""),
	};
}

export async function handleNewContextResult(
	result: Result<NewContextOutcomeValue>,
	options: FollowUpOptions,
): Promise<Result<unknown>> {
	if (result.kind !== "done") {
		return result;
	}
	if (options.followUp === "") {
		return result.value === "already-fresh"
			? { kind: "failed", error: options.t("contextAlreadyFresh") }
			: result;
	}
	return sendAfterContextChange(
		options,
		result.value === "already-fresh" ? "freshFollowUpNotSent" : "resetFollowUpNotSent",
	);
}

export async function handleRolloverResult(
	result: Result<RolloverOutcomeValue>,
	options: FollowUpOptions,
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
	return options.followUp === ""
		? result
		: sendAfterContextChange(options, "rolloverFollowUpNotSent");
}
