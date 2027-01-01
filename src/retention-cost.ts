import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord, unknownArray, type Immutable } from "./core-contracts.ts";
import type { PolicyContext } from "./contracts.ts";
import { tokenEstimates } from "./host.ts";
import { journalMedia } from "./message-text.ts";
import { stripResponsesThinkingSignatures } from "./responses-thinking.ts";

type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type Projection = readonly ProjectedSessionEntry[];

function legacySkippedAssistant(message: Immutable<Assistant>): boolean {
	return (
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		(message.stopReason === "length" &&
			(unknownArray(message.content) === undefined ||
				!message.content.some(
					(block) =>
						isRecord(block) &&
						(block.type === "toolCall" ||
							(block.type === "text" &&
								typeof block.text === "string" &&
								block.text.trim() !== "")),
				)))
	);
}

/** Aborted, errored, and empty length-truncated assistant attempts are omitted on replay. */
export function isSkippedAssistantMessage(message: Immutable<AgentMessage>): boolean {
	return (
		message.role === "assistant" &&
		(tokenEstimates.isSkippedAssistantTurn ?? legacySkippedAssistant)(message)
	);
}
function completedAssistant(message: AgentMessage): message is Assistant {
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
export function pendingTurnStart(entries: Projection): number {
	return (
		(tokenEstimates.isSkippedAssistantTurn === undefined
			? undefined
			: tokenEstimates.findPendingTurnStart?.(entries)) ?? pendingStart(entries)
	);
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
	return Reflect.get(assistant, "contextUsage") !== "stale-prefix" &&
		promptTokens(assistant) > 0 &&
		(target === undefined || comparable(assistant, target))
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
function entryMeasurement(
	{ sourceEntry, messages }: ProjectedSessionEntry,
	target: ReceiptIdentity | undefined,
	beforeCheckpoint: boolean,
): { measured: Assistant | undefined; visible: boolean; endsSpan: boolean } {
	// The checkpoint invalidates the current prefix, not the old span's own receipt.
	const original =
		beforeCheckpoint && sourceEntry.type === "message" ? sourceEntry.message : undefined;
	let visible = false;
	let measured: Assistant | undefined;
	for (const message of messages) {
		if (message.role !== "assistant") {
			visible ||= message.role !== "system";
			continue;
		}
		const receipt = original?.role === "assistant" ? original : message;
		if (!isSkippedAssistantMessage(message)) {
			return { measured: measuredAssistant(receipt, target), visible: true, endsSpan: true };
		}
		// An empty length stop can measure the prompt despite contributing no reply.
		if (message.stopReason === "length") {
			measured ??= measuredAssistant(receipt, target);
		}
	}
	return { measured, visible, endsSpan: measured !== undefined };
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
	let beforeCheckpoint = boundary !== undefined;
	for (const [index, entry] of entries.entries()) {
		const { sourceEntry } = entry;
		const startsWindow = boundary !== undefined && sourceEntry.parentId === boundary;
		beforeCheckpoint &&= !startsWindow;
		if (resetsUsage(sourceEntry.type, index > firstInput) || edited.has(sourceEntry.id)) {
			span = newSpan(index + 1);
			continue;
		}
		if (startsWindow) {
			span.previous = undefined;
			span.start = 0;
			span.last = prefixLast;
			if (span.media < 0) {
				span.media = prefixMedia;
			}
			span.mediaTokens = prefixMediaTokens;
		}
		const { measured, visible, endsSpan } = entryMeasurement(entry, target, beforeCheckpoint);
		if (endsSpan) {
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
		if (visible) {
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
	const nativeWeights = tokenEstimates.computeEntryTokenWeights;
	// Older native weights can charge omitted turns or let them break media spans.
	let content =
		nativeWeights !== undefined &&
		(tokenEstimates.isSkippedAssistantTurn !== undefined ||
			!entries.some(({ messages }) => messages.some(isSkippedAssistantMessage)))
			? nativeWeights(entries, model)
			: undefined;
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
