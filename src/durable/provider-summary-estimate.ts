import type { Api, Context, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { isRecord } from "../core-contracts.ts";
import type { PosthorseDurablePrimitives } from "./types.ts";

function isSummaryResolver(
	value: unknown,
): value is (model: Model<Api>, context: TranscriptContext) => TranscriptContext {
	return typeof value === "function";
}

/** Price the same summary representation that Fitch sends to the selected model. */
export function hostSummaryEstimate(
	host: object,
	normalizeContext: (context: Context) => TranscriptContext,
): Pick<PosthorseDurablePrimitives, "projectProviderSummary"> {
	const resolve: unknown = Reflect.get(host, "resolveProviderSummary");
	if (!isSummaryResolver(resolve)) {
		return {};
	}
	return {
		projectProviderSummary(model, messages) {
			const lead = messages[0];
			if (lead?.role !== "system" || !isRecord(Reflect.get(lead, "providerSummary"))) {
				return messages;
			}
			const firstKept = messages.findIndex((message) => message.role !== "system");
			const split = firstKept === -1 ? messages.length : firstKept;
			const context = normalizeContext({ messages: messages.slice(0, split) });
			const underlying: unknown = Reflect.get(model, "underlyingProvider");
			const writer =
				typeof underlying === "string" ? { ...model, provider: underlying } : model;
			const projected = resolve(writer, context);
			if (projected === context) {
				return messages;
			}
			return [
				...projected.messages,
				...messages
					.slice(split)
					.filter(
						(message) =>
							message.role !== "system" ||
							Reflect.get(message, "providerSummaryBoundary") !== true,
					),
			];
		},
	};
}
