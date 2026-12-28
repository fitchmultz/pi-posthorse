import type { JsonValue } from "@earendil-works/chord/json";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import type { EntryRecord, JsonObject } from "@earendil-works/pi-durable";
import { isRecord, unknownArray } from "../core-contracts.ts";
import type { DeferredPayload, DurableMessage, PosthorseDurablePrimitives } from "./types.ts";

function isStoredMedia(part: unknown): part is DeferredPayload {
	return (
		isRecord(part) &&
		part.data === undefined &&
		part.source === undefined &&
		typeof part.blobRef === "string"
	);
}

/** Estimators need media metadata, never the bytes behind a stored reference. */
export function forEstimate(message: DurableMessage): Message {
	if (message.role === "assistant" || message.role === "system") {
		return message;
	}
	if (typeof message.content === "string") {
		return { ...message, role: "user", content: message.content };
	}
	const content = message.content.map((part) =>
		isStoredMedia(part) ? { ...part, data: "" } : part,
	);
	return { ...message, content };
}

type ResolvedPolicy = {
	readonly enabled: boolean;
	readonly reserveTokens: number;
	readonly providerSummary: "off" | "auto" | "prefix" | "window";
	readonly softReminder?: unknown;
};

function isPolicy(value: unknown): value is ResolvedPolicy {
	return (
		isRecord(value) &&
		typeof value.enabled === "boolean" &&
		typeof value.reserveTokens === "number" &&
		Number.isFinite(value.reserveTokens) &&
		(value.providerSummary === "off" ||
			value.providerSummary === "auto" ||
			value.providerSummary === "prefix" ||
			value.providerSummary === "window")
	);
}

export function supportsAutoProviderSummary(host: object): boolean {
	return Reflect.get(host, "SUPPORTS_AUTO_PROVIDER_SUMMARY") === true;
}

export function hostCompactionPolicy(
	holder: unknown,
	supportsAuto = false,
): ResolvedPolicy | undefined {
	if (!isRecord(holder)) {
		return undefined;
	}
	const policy: unknown = Reflect.get(holder, "policy");
	if (!isPolicy(policy)) {
		return;
	}
	return policy.providerSummary === "auto" && !supportsAuto
		? { ...policy, providerSummary: "off" }
		: policy;
}

function isMessageEstimator(
	value: unknown,
): value is PosthorseDurablePrimitives["estimateMessageTokens"] {
	return typeof value === "function";
}

function isReplayEstimator(
	value: unknown,
): value is NonNullable<PosthorseDurablePrimitives["calculateReplayContextTokens"]> {
	return typeof value === "function";
}

/** Durable and Roam name the replay estimator like pi-ai's unrelated Usage calculator. */
export function hostTokenEstimators(
	host: object,
	fallback: PosthorseDurablePrimitives["estimateMessageTokens"],
): Pick<
	PosthorseDurablePrimitives,
	"estimateMessageTokens" | "estimateContentTokens" | "calculateReplayContextTokens"
> {
	const message: unknown = Reflect.get(host, "estimateMessageTokens");
	const content: unknown = Reflect.get(host, "estimateContentTokens");
	const replay: unknown = Reflect.get(host, "calculateContextTokens");
	return {
		estimateMessageTokens: isMessageEstimator(message) ? message : fallback,
		...(isMessageEstimator(content) ? { estimateContentTokens: content } : {}),
		...(isReplayEstimator(replay) ? { calculateReplayContextTokens: replay } : {}),
	};
}

function isDeclaration(value: unknown): value is SystemMessage {
	return (
		isRecord(value) &&
		value.role === "system" &&
		typeof value.timestamp === "number" &&
		(typeof value.content === "string" ||
			unknownArray(value.content)?.every(
				(part) => isRecord(part) && part.type === "text" && typeof part.text === "string",
			) === true)
	);
}

export type ProviderSummaryRequest =
	| { readonly provider: "anthropic"; readonly mode: "prefix" }
	| { readonly provider: "openai-responses"; readonly mode: "window" };

export function isProviderSummaryRequest(value: unknown): value is ProviderSummaryRequest {
	return (
		isRecord(value) &&
		((value.provider === "anthropic" && value.mode === "prefix") ||
			(value.provider === "openai-responses" && value.mode === "window"))
	);
}

type SummaryPayload = JsonObject & {
	provider: string;
	api: string;
	model: string;
	block: JsonObject;
	scope: ProviderSummaryRequest["mode"];
	cacheIdentity?: string;
	outputTokens?: number;
	timestamp?: number;
};

// EntryRecord.data is already strict JSON. Keep that guarantee while narrowing
// its nested objects, including the opaque block that must be replayed unchanged.
function isJsonObject(value: JsonValue | undefined): value is JsonObject {
	return isRecord(value);
}

function optionalNumber(value: JsonValue | undefined): boolean {
	return value === undefined || Number.isFinite(value);
}

function isSummaryPayload(
	value: JsonValue | undefined,
	mode: SummaryPayload["scope"],
): value is SummaryPayload {
	if (!isJsonObject(value) || !isJsonObject(value.block)) {
		return false;
	}
	const content = mode === "prefix" ? value.block.content : value.block.encrypted_content;
	return (
		value.scope === mode &&
		typeof value.provider === "string" &&
		typeof value.api === "string" &&
		typeof value.model === "string" &&
		value.block.type === "compaction" &&
		typeof content === "string" &&
		content.length > 0 &&
		(value.cacheIdentity === undefined || typeof value.cacheIdentity === "string") &&
		optionalNumber(value.outputTokens) &&
		optionalNumber(value.timestamp)
	);
}

function summaryBlock(entry: EntryRecord) {
	if (entry.kind !== "pi.compaction" || !isJsonObject(entry.data)) {
		return;
	}
	const blocks = entry.data.providerSummary;
	const block = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] : undefined;
	if (
		!isJsonObject(block) ||
		block.type !== "providerSummary" ||
		typeof block.boundaryEntry !== "number" ||
		!Number.isSafeInteger(block.boundaryEntry)
	) {
		return;
	}
	const { payload, leadingDeclarations, boundaryEntry } = block;
	if (!isProviderSummaryRequest(block) || !isSummaryPayload(payload, block.mode)) {
		return;
	}
	const declarations = unknownArray(leadingDeclarations);
	if (declarations === undefined || !declarations.every(isDeclaration)) {
		return;
	}
	return { payload, declarations, boundaryEntry };
}

/** Native checkpoints store a block instead of model messages. Restore the same
 * leading declarations and window boundary as Durable's context projection. */
export function storedProviderSummary(entry: EntryRecord):
	| {
			readonly mode: "prefix" | "window";
			readonly messages: readonly Message[];
			readonly boundary: Message;
			readonly boundaryEntry: number | undefined;
	  }
	| undefined {
	const block = summaryBlock(entry);
	if (block === undefined) {
		return;
	}
	const { payload, declarations } = block;
	const { scope: mode, timestamp = 0 } = payload;
	const [first, ...rest] = declarations;
	const lead: SystemMessage = first ?? { role: "system", content: "", timestamp };
	const firstMessage = { ...lead, providerSummary: payload };
	const boundary = {
		role: "system",
		content: "",
		providerSummaryBoundary: true,
		timestamp,
	} as const;
	const boundaryEntry = mode === "window" ? block.boundaryEntry : undefined;
	return { mode, messages: [firstMessage, ...rest], boundary, boundaryEntry };
}
