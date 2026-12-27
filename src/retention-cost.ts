import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord, type PolicyContext } from "./contracts.ts";
import { tokenEstimates } from "./host.ts";
import { journalMedia } from "./message-text.ts";

type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type Projection = readonly ProjectedSessionEntry[];

export function completedAssistant(message: AgentMessage): message is Assistant {
	return (
		message.role === "assistant" &&
		message.stopReason !== "error" &&
		message.stopReason !== "aborted"
	);
}
function pendingStart(entries: Projection): number {
	let start = entries.length;
	const results = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		for (const message of entries[index]?.messages ?? []) {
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
	return tokenEstimates.findPendingTurnStart?.(entries) ?? pendingStart(entries);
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
	const counts: unknown = Reflect.get(usage, "inputTokensByModality");
	if (!isRecord(counts)) {
		return undefined;
	}
	return [counts.image, counts.audio, counts.video, counts.document].reduce<number>(
		(sum, value) => sum + finiteTokens(value),
		0,
	);
}
function comparable(previous: Assistant, next: Assistant): boolean {
	return (
		previous.provider === next.provider &&
		previous.model === next.model &&
		previous.api === next.api
	);
}

type Span = {
	previous?: Assistant | undefined;
	start: number;
	media: number;
	mediaTokens: number;
	last: number;
};
function modalityGrowth(previous: Assistant | undefined, next: Assistant): number {
	const currentMedia = modalityTokens(next);
	const priorMedia = previous === undefined ? 0 : modalityTokens(previous);
	return currentMedia !== undefined && priorMedia !== undefined ? currentMedia - priorMedia : 0;
}
/** The prompt for `next` contains the preceding reply and all intervening input. Charge only
 * the excess above their static cost, at the media itself, never at the reply that consumed it. */
function chargeSpan(weights: number[], span: Span, next: Assistant, end: number): void {
	const { previous, start, media, last } = span;
	if (
		last < start ||
		(previous === undefined ? start !== 0 || media < start : !comparable(previous, next))
	) {
		return;
	}
	const target = media >= start ? media : last;
	const measured = media >= start ? modalityGrowth(previous, next) : 0;
	const growth = promptTokens(next) - (previous === undefined ? 0 : promptTokens(previous));
	const cost = weights.slice(start, end).reduce((sum, value) => sum + value, 0);
	const uplift = measured > 0 ? measured - span.mediaTokens : growth - cost;
	weights.splice(target, 1, (weights[target] ?? 0) + Math.max(0, uplift));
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
export function entryHasOpaqueSignatures(entry: ProjectedSessionEntry): boolean {
	return (
		entry.sourceEntry.type !== "compaction" &&
		entry.messages.some(
			(message) =>
				message.role === "assistant" && message.content.some(blockHasOpaqueSignature),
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
): void {
	const firstInput = entries.findIndex(({ messages }) =>
		messages.some((message) => message.role !== "system"),
	);
	const boundary = checkpointId(entries);
	const edited = new Set(
		entries.flatMap(({ sourceEntry }) =>
			sourceEntry.type === "context_edit" ? [sourceEntry.targetId] : [],
		),
	);
	let span = newSpan(0);
	let prefixMediaTokens = 0;
	for (const [index, { sourceEntry, messages }] of entries.entries()) {
		if (resetsUsage(sourceEntry.type, index > firstInput) || edited.has(sourceEntry.id)) {
			span = newSpan(index + 1);
			continue;
		}
		if (boundary !== undefined && sourceEntry.parentId === boundary) {
			span.previous = undefined;
			span.start = 0;
			span.mediaTokens = prefixMediaTokens;
		}
		const assistant = messages.find(completedAssistant);
		if (assistant !== undefined) {
			span = nextSpan(weights, span, assistant, index);
		}
		const tokens = mediaTokens[index] ?? 0;
		if (tokens > 0) {
			span.media = index;
			span.mediaTokens += tokens;
			prefixMediaTokens += tokens;
		}
		if (messages.some((message) => message.role !== "system")) {
			span.last = index;
		}
	}
}
function resetsUsage(type: string, afterInput: boolean): boolean {
	return (
		type === "context_edit" || type === "compaction" || (type === "model_change" && afterInput)
	);
}
function nextSpan(weights: number[], span: Span, assistant: Assistant, index: number): Span {
	if (promptTokens(assistant) <= 0) {
		return newSpan(index);
	}
	chargeSpan(weights, span, assistant, index);
	return newSpan(index, assistant);
}
function staticTokens(
	entry: ProjectedSessionEntry,
	model: PolicyContext["estimationModel"],
	estimate: typeof tokenEstimates.content,
): number {
	return entry.sourceEntry.type === "compaction"
		? 0
		: entry.messages.reduce(
				(sum, message) =>
					message.role === "system" ? sum : sum + estimate(message, model),
				0,
			);
}
/** Subtract only attachment tokens when the provider reports a modality breakdown. */
function staticMediaTokens(
	entry: ProjectedSessionEntry,
	model: PolicyContext["estimationModel"],
): number {
	let total = 0;
	for (const message of entry.messages) {
		if (
			(message.role === "user" ||
				message.role === "custom" ||
				message.role === "toolResult") &&
			typeof message.content !== "string"
		) {
			const content = message.content.filter((part) => part.type === "text");
			total +=
				tokenEstimates.content(message, model) -
				tokenEstimates.content({ ...message, content }, model);
		}
	}
	return total;
}
export type Costs = readonly {
	readonly entry: ProjectedSessionEntry;
	readonly content: number;
	readonly replay: number;
	readonly media: boolean;
}[];
export function retentionCosts(
	entries: Projection,
	model: PolicyContext["estimationModel"],
): Costs {
	const media = entries.map((entry) => entry.messages.some(hasMedia));
	let content = tokenEstimates.computeEntryTokenWeights?.(entries, model);
	let staticContent: readonly number[] | undefined;
	if (content === undefined) {
		staticContent = entries.map((entry) => staticTokens(entry, model, tokenEstimates.content));
		content = [...staticContent];
		measureSpans(
			entries,
			content,
			entries.map((entry, index) =>
				media[index] === true ? staticMediaTokens(entry, model) : 0,
			),
		);
	}
	return entries.map((entry, index) => {
		const cost = entry.messages.some((message) => message.role !== "system")
			? (content[index] ?? 0)
			: 0;
		const replay =
			staticContent !== undefined && media[index] !== true && !entryHasOpaqueSignatures(entry)
				? (staticContent[index] ?? 0)
				: staticTokens(entry, model, tokenEstimates.replay);
		return {
			entry,
			media: media[index] === true,
			content: cost,
			replay: Math.max(cost, replay),
		};
	});
}
