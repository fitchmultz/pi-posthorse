import type { Api, Context, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { matchesModel, messageProviderSummary } from "./host.ts";
import type { PosthorseDurablePrimitives } from "./types.ts";

export const STAND_IN_PREFIX = "Summary of the earlier conversation:\n\n";
export const STAND_IN_UNAVAILABLE =
	"The earlier conversation was summarized. Its summary is not available to this model.";

function isSummaryResolver(
	value: unknown,
): value is (model: Model<Api>, context: TranscriptContext) => TranscriptContext {
	return typeof value === "function";
}

function storedStandIn(
	context: TranscriptContext,
	summary: NonNullable<ReturnType<typeof messageProviderSummary>>,
): readonly Message[] {
	const [lead, ...rest] = context.messages;
	if (lead === undefined) {
		return context.messages;
	}
	const plainLead = { ...lead };
	Reflect.deleteProperty(plainLead, "providerSummary");
	const text = summary.block["content"];
	return [
		plainLead,
		...rest,
		{
			role: "user",
			content:
				typeof text === "string" && text.length > 0
					? `${STAND_IN_PREFIX}${text}`
					: STAND_IN_UNAVAILABLE,
			timestamp: summary.timestamp ?? lead.timestamp,
		},
	];
}

/** Price the same summary representation that Fitch sends to the selected model. */
export function hostSummaryEstimate(
	host: object,
	normalizeContext: (context: Context) => TranscriptContext,
	supportsStoredSummary = false,
): Pick<PosthorseDurablePrimitives, "projectProviderSummary"> {
	const capability: unknown = Reflect.get(host, "resolveProviderSummary");
	const resolve = isSummaryResolver(capability) ? capability : undefined;
	if (resolve === undefined && !supportsStoredSummary) {
		return {};
	}
	return {
		projectProviderSummary(model, messages) {
			const summary = messageProviderSummary(messages[0]);
			if (summary === undefined || matchesModel(summary, model)) {
				return messages;
			}
			const firstKept = messages.findIndex((message) => message.role !== "system");
			const split = firstKept === -1 ? messages.length : firstKept;
			const context = normalizeContext({ messages: messages.slice(0, split) });
			const underlying: unknown = Reflect.get(model, "underlyingProvider");
			const writer =
				typeof underlying === "string" ? { ...model, provider: underlying } : model;
			const projected =
				resolve !== undefined
					? resolve(writer, context).messages
					: storedStandIn(context, summary);
			return [
				...projected,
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
