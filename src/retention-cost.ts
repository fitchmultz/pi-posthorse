import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord, unknownArray } from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import { tokenEstimates } from "./host.ts";
import { journalMedia } from "./message-text.ts";
import { stripResponsesThinkingSignatures } from "./responses-thinking.ts";

type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type Projection = readonly ProjectedSessionEntry[];
type AssistantMessageLike = {
	readonly role: string;
	readonly stopReason?: string | undefined;
	readonly content?: unknown;
};

/** Length stops with no tool calls or visible text are kept in the journal but never replayed. */
export function isEmptyTruncatedAssistant(message: AssistantMessageLike): boolean {
	if (message.role !== "assistant" || message.stopReason !== "length") {
		return false;
	}
	const content = unknownArray(message.content);
	if (content === undefined) {
		return true;
	}
	return !content.some(
		(block) =>
			isRecord(block) &&
			(block["type"] === "toolCall" ||
				(block["type"] === "text" &&
					typeof block["text"] === "string" &&
					block["text"].trim() !== "")),
	);
}
/** Aborted, errored, and empty length-truncated assistant attempts are omitted on replay. */
export function isSkippedAssistantMessage(message: AssistantMessageLike): boolean {
	return (
		message.role === "assistant" &&
		(message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			isEmptyTruncatedAssistant(message))
	);
}
export function completedAssistant(message: AgentMessage): message is Assistant {
	return message.role === "assistant" && !isSkippedAssistantMessage(message);
}
function pendingStart(entries: Projection): number {
	let start = entries.length;
	const results = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const messages = entries[index]?.messages ?? [];
		for (let m = messages.length - 1; m >= 0; m--) {
			const message = messages[m];
			if (message === undefined) {
				continue;
			}
			if (completedAssistant(message)) {
				return ownsResults(message, results) ? index : start;
			}
			if (message.role === "toolResult") {
				results.add(message.toolCallId);
			} else if (results.size === 0 && ["user", "custom"].includes(message.role)) {
				start = index;
			}
		}
	}
	return start;
}
function ownsResults(assistant: Assistant, results: ReadonlySet<string>): boolean {
	const calls = assistant.content.filter((block) => block.type === "toolCall");
	return (
		results.size > 0 &&
		calls.length === results.size &&
		calls.every((call) => results.has(call.id))
	);
}
function entriesWithoutSkippedAssistants(entries: Projection): Projection {
	if (!entries.some(({ messages }) => messages.some(isSkippedAssistantMessage))) {
		return entries;
	}
	return entries.map((entry) =>
		entry.messages.some(isSkippedAssistantMessage)
			? {
					...entry,
					messages: entry.messages.filter(
						(message) => !isSkippedAssistantMessage(message),
					),
				}
			: entry,
	);
}
export function pendingTurnStart(entries: Projection): number {
	const sanitized = entriesWithoutSkippedAssistants(entries);
	return tokenEstimates.findPendingTurnStart?.(sanitized) ?? pendingStart(sanitized);
}

function finiteTokens(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function promptTokens({ usage }: Assistant): number {
	if (!isRecord(usage)) {
		return 0;
	}
	return (
		finiteTokens(usage.input) + finiteTokens(usage.cacheRead) + finiteTokens(usage.cacheWrite)
	);
}
function modalityTokens({ usage }: Assistant): number | undefined {
	const counts = isRecord(usage) ? Reflect.get(usage, "inputTokensByModality") : undefined;
	if (!isRecord(counts)) {
		return undefined;
	}
	return [counts["image"], counts["audio"], counts["video"], counts["document"]].reduce<number>(
		(sum, value) => sum + Math.max(0, finiteTokens(value)),
		0,
	);
}
type ReceiptIdentity = Pick<Assistant, "provider" | "api" | "model">;
function comparable(previous: ReceiptIdentity, next: ReceiptIdentity): boolean {
	return (
		previous.provider === next.provider &&
		previous.model === next.model &&
		previous.api === next.api
	);
}

/** A receipt measures its own model's replay, not a different target model's. */
function measuredAssistant(
	assistant: Assistant,
	target: ReceiptIdentity | undefined,
): Assistant | undefined {
	return promptTokens(assistant) > 0 && (target === undefined || comparable(assistant, target))
		? assistant
		: undefined;
}

function physicalReceiptIdentity(model: Model<Api> | undefined): ReceiptIdentity | undefined {
	// Older hosts expose only the selection; the virtual catalog ID is not a receipt identity.
	return model === undefined || model.api === "pi-virtual"
		? undefined
		: { provider: model.provider, api: model.api, model: model.id };
}

type Span = {
	previous?: Assistant | undefined;
	start: number;
	media: number;
	mediaTokens: number;
	last: number;
};
/** The prompt for `next` contains the preceding reply and all intervening input. Charge only
 * the excess above their static cost and update the accounted prefix media total. */
function chargeSpan(
	weights: number[],
	span: Span,
	next: Assistant,
	end: number,
	prefixMediaTokens: number,
): number {
	const { previous, start, media, last } = span;
	if (last < start || (previous !== undefined && !comparable(previous, next))) {
		return prefixMediaTokens;
	}
	const inSpan = media >= start;
	const target = inSpan ? media : last;
	const currentMedia = modalityTokens(next);
	let uplift = 0;
	if (inSpan && currentMedia !== undefined) {
		// An omitted breakdown is common before the first attachment. Otherwise use
		// the already priced prefix, including across a reset with no comparable reply.
		const priorMedia =
			(previous === undefined ? undefined : modalityTokens(previous)) ??
			Math.max(0, prefixMediaTokens - span.mediaTokens);
		uplift = currentMedia - priorMedia - span.mediaTokens;
	} else if (previous !== undefined) {
		uplift =
			promptTokens(next) -
			promptTokens(previous) -
			weights.slice(start, end).reduce((sum, value) => sum + value, 0);
	}
	const charged = Math.max(0, uplift);
	if (charged > 0) {
		weights[target] = (weights[target] ?? 0) + charged;
	}
	// Keep the latest measured total for a post-checkpoint reply, even if it shrank.
	return currentMedia ?? prefixMediaTokens + (inSpan ? charged : 0);
}
function hasMedia(message: AgentMessage): boolean {
	return "content" in message && journalMedia(message.content).length > 0;
}
function blockHasOpaqueSignature(block: Assistant["content"][number]): boolean {
	switch (block.type) {
		case "thinking":
			return block.thinkingSignature !== undefined && block.thinkingSignature !== "";
		case "text":
			return block.textSignature !== undefined && block.textSignature !== "";
		case "toolCall":
			return block.thoughtSignature !== undefined && block.thoughtSignature !== "";
	}
}
function matchesNativeReceiptModel(
	message: Assistant,
	model: PolicyContext["estimationModel"],
): boolean {
	if (model === undefined || model.api === "pi-virtual") {
		return true;
	}
	const contextModel: unknown = Reflect.get(message, "contextModel");
	const receipt: ReceiptIdentity =
		isRecord(contextModel) &&
		typeof contextModel["provider"] === "string" &&
		typeof contextModel["api"] === "string" &&
		typeof contextModel["model"] === "string"
			? {
					provider: contextModel["provider"],
					api: contextModel["api"],
					model: contextModel["model"],
				}
			: message;
	const underlying: unknown = Reflect.get(model, "underlyingProvider");
	const provider = typeof underlying === "string" ? underlying : model.provider;
	if (receipt.provider !== provider || receipt.model !== model.id) {
		return false;
	}
	if (receipt.api === model.api) {
		return true;
	}
	const contextUsageApis: unknown = Reflect.get(model, "contextUsageApis");
	return (
		contextModel === undefined &&
		Array.isArray(contextUsageApis) &&
		contextUsageApis.includes(model.api) &&
		contextUsageApis.includes(receipt.api)
	);
}
function isUsableEmptyLengthReceipt(
	entry: ProjectedSessionEntry,
	message: Assistant,
	model: PolicyContext["estimationModel"],
	beforeCheckpoint: boolean,
	edited: ReadonlySet<string>,
): boolean {
	if (!isEmptyTruncatedAssistant(message) || !matchesNativeReceiptModel(message, model)) {
		return false;
	}
	const receipt =
		beforeCheckpoint &&
		entry.sourceEntry.type === "message" &&
		!edited.has(entry.sourceEntry.id)
			? entry.sourceEntry.message
			: message;
	return (
		receipt.role === "assistant" &&
		promptTokens(receipt) > 0 &&
		Reflect.get(receipt, "contextUsage") !== "stale-prefix"
	);
}
/**
 * Strip non-replayed assistant turns before invoking native weights so both installed and
 * updated forks price them at zero while preserving valid empty-length prompt receipts.
 */
function entriesForNativeWeights(
	entries: Projection,
	model: PolicyContext["estimationModel"],
): Projection {
	if (!entries.some(({ messages }) => messages.some(isSkippedAssistantMessage))) {
		return entries;
	}
	const edited = new Set(
		entries.flatMap(({ sourceEntry }) =>
			sourceEntry.type === "context_edit" && typeof sourceEntry.targetId === "string"
				? [sourceEntry.targetId]
				: [],
		),
	);
	const boundary = checkpointId(entries);
	let beforeCheckpoint = boundary !== undefined;
	return entries.map((entry) => {
		if (boundary !== undefined && entry.sourceEntry.parentId === boundary) {
			beforeCheckpoint = false;
		}
		if (!entry.messages.some(isSkippedAssistantMessage)) {
			return entry;
		}
		const messages: AgentMessage[] = [];
		for (const message of entry.messages) {
			if (!isSkippedAssistantMessage(message)) {
				messages.push(message);
			} else if (
				message.role === "assistant" &&
				isUsableEmptyLengthReceipt(entry, message, model, beforeCheckpoint, edited)
			) {
				messages.push({ ...message, content: [] });
			}
		}
		return { ...entry, messages };
	});
}
/** Opaque provider replay fields that content sizing excludes. */
function entryHasOpaqueSignatures(entry: ProjectedSessionEntry): boolean {
	return (
		entry.sourceEntry.type !== "compaction" &&
		entry.messages.some(
			(message) =>
				message.role === "assistant" &&
				!isSkippedAssistantMessage(message) &&
				unknownArray(message.content) !== undefined &&
				message.content.some((part) => isRecord(part) && blockHasOpaqueSignature(part)),
		)
	);
}
function checkpointId(entries: Projection): string | undefined {
	const checkpoint = entries[0]?.sourceEntry;
	return checkpoint?.type === "compaction" ? checkpoint.id : undefined;
}
function newSpan(start: number, previous?: Assistant): Span {
	return { start, last: -1, media: -1, mediaTokens: 0, previous };
}
/** Pi places the active checkpoint first, before the retained messages. Its first journal
 * child starts a new measurement epoch, even if the retained messages include an old reply. */
function measureSpans(
	entries: Projection,
	weights: number[],
	mediaTokens: readonly number[],
	model: Model<Api> | undefined,
): void {
	const target = physicalReceiptIdentity(model);
	const firstInput = entries.findIndex(({ messages }) =>
		messages.some((message) => message.role !== "system"),
	);
	const boundary = checkpointId(entries);
	const edited = new Set(
		entries.flatMap(({ sourceEntry }) =>
			sourceEntry.type === "context_edit" && typeof sourceEntry.targetId === "string"
				? [sourceEntry.targetId]
				: [],
		),
	);
	let span = newSpan(0);
	let prefixLast = -1;
	let prefixMedia = -1;
	let prefixMediaTokens = 0;
	for (const [index, { sourceEntry, messages }] of entries.entries()) {
		if (resetsUsage(sourceEntry.type, index > firstInput) || edited.has(sourceEntry.id)) {
			span = newSpan(index + 1);
			continue;
		}
		if (boundary !== undefined && sourceEntry.parentId === boundary) {
			span.previous = undefined;
			span.start = 0;
			span.last = prefixLast;
			if (span.media < 0) {
				span.media = prefixMedia;
			}
			span.mediaTokens = prefixMediaTokens;
		}
		const completed = messages.find(completedAssistant);
		const receiptAssistant =
			completed ??
			messages.find(
				(message): message is Assistant =>
					message.role === "assistant" &&
					isEmptyTruncatedAssistant(message) &&
					measuredAssistant(message, target) !== undefined,
			);
		if (receiptAssistant !== undefined) {
			const measured = measuredAssistant(receiptAssistant, target);
			if (measured !== undefined) {
				prefixMediaTokens = chargeSpan(weights, span, measured, index, prefixMediaTokens);
			}
			span = newSpan(index, measured);
		}
		const tokens = mediaTokens[index] ?? 0;
		if (tokens > 0) {
			span.media = index;
			span.mediaTokens += tokens;
			prefixMedia = index;
			prefixMediaTokens += tokens;
		}
		if (
			messages.some(
				(message) => message.role !== "system" && !isSkippedAssistantMessage(message),
			)
		) {
			span.last = index;
			prefixLast = index;
		}
	}
}
function resetsUsage(type: string, afterInput: boolean): boolean {
	return (
		type === "context_edit" || type === "compaction" || (type === "model_change" && afterInput)
	);
}
function validContent(message: AgentMessage): AgentMessage {
	const invalid = (part: unknown) => !isRecord(part) || typeof part["type"] !== "string";
	if (message.role === "assistant") {
		if (unknownArray(message.content) === undefined) {
			return { ...message, content: [] };
		}
		return message.content.some(invalid)
			? { ...message, content: message.content.filter((part) => !invalid(part)) }
			: message;
	}
	if (!("content" in message)) {
		return message;
	}
	if (message.role === "system") {
		if (!Array.isArray(message.content)) {
			return typeof message.content === "string" ? message : { ...message, content: [] };
		}
		return message.content.some(invalid)
			? { ...message, content: message.content.filter((part) => !invalid(part)) }
			: message;
	}
	if (Array.isArray(message.content)) {
		return message.content.some(invalid)
			? { ...message, content: message.content.filter((part) => !invalid(part)) }
			: message;
	}
	return typeof message.content === "string" ? message : { ...message, content: [] };
}
function staticCosts(
	entry: ProjectedSessionEntry,
	model: PolicyContext["estimationModel"],
): { content: number; media: number } {
	let content = 0;
	let media = 0;
	for (const original of entry.messages) {
		if (isSkippedAssistantMessage(original)) {
			continue;
		}
		const message = validContent(original);
		const tokens = tokenEstimates.content(message, model);
		content += tokens;
		if (
			(message.role === "user" ||
				message.role === "custom" ||
				message.role === "toolResult") &&
			Array.isArray(message.content) &&
			hasMedia(message)
		) {
			const text = message.content.filter((part) => part.type === "text");
			media += tokens - tokenEstimates.content({ ...message, content: text }, model);
		}
	}
	return { content, media };
}

export type Costs = readonly {
	readonly entry: ProjectedSessionEntry;
	readonly content: number;
	readonly replay: number;
	readonly media: boolean;
	readonly opaque: boolean;
	readonly strippedReplay: number;
}[];
export function retentionCosts(
	entries: Projection,
	model: PolicyContext["estimationModel"],
): Costs {
	let content = tokenEstimates.computeEntryTokenWeights?.(
		entriesForNativeWeights(entries, model),
		model,
	);
	let fallback: ReturnType<typeof staticCosts>[] | undefined;
	if (content === undefined) {
		fallback = entries.map((entry) => staticCosts(entry, model));
		content = fallback.map((cost) => cost.content);
		measureSpans(
			entries,
			content,
			fallback.map((cost) => cost.media),
			model,
		);
	}
	return entries.map((entry, index) => {
		const cost = content[index] ?? 0;
		const media = entry.messages.some(hasMedia);
		const estimated = fallback?.[index]?.content;
		let opaque: boolean | undefined;
		const hasOpaque = () => {
			opaque ??= entryHasOpaqueSignatures(entry);
			return opaque;
		};
		const estimateReplay = (stripThinking: boolean) =>
			Math.max(
				cost,
				entry.messages.reduce((sum, original) => {
					if (isSkippedAssistantMessage(original)) {
						return sum;
					}
					const message = validContent(original);
					return (
						sum +
						tokenEstimates.replay(
							stripThinking && message.role === "assistant"
								? stripResponsesThinkingSignatures(message)
								: message,
							model,
						)
					);
				}, 0),
			);
		let replay: number | undefined;
		let strippedReplay: number | undefined;
		return {
			entry,
			media,
			content: cost,
			get opaque() {
				return hasOpaque();
			},
			get replay() {
				replay ??=
					estimated !== undefined && !media && !hasOpaque()
						? Math.max(cost, estimated)
						: estimateReplay(false);
				return replay;
			},
			get strippedReplay() {
				strippedReplay ??= estimateReplay(true);
				return strippedReplay;
			},
		};
	});
}
