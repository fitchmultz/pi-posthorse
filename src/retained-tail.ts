import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord, type EntryLike, type MessageLike, type ProjectedEntry } from "./contracts.ts";
import { contextEdits } from "./history-entries.ts";
import { sessionBranchMetadata, sessionProjection } from "./host.ts";
import type { StaleReminderPredicate } from "./reminders.ts";

/**
 * What a rollover retains: where Pi keeps the tail, which entries it holds, and how it must start.
 * A provider summary block stands for the request that produced the tail's first message, so that
 * message must be a reply the provider completed.
 */
export type RetainedTail = {
	readonly firstKeptEntryId: string | undefined;
	readonly ids: ReadonlySet<string>;
	readonly requiresAssistantStart: boolean;
};
export type RetainedSpan = { readonly firstId: string; readonly lastId: string };

/** The tail Pi retained for the latest boundary, read back from the journal. */
export function journalRetainedIds(branch: readonly EntryLike[]): ReadonlySet<string> | undefined {
	const compactionIdx = branch.findLastIndex((entry) => entry.type === "compaction");
	const firstKeptId = compactionIdx > 0 ? branch[compactionIdx]?.firstKeptEntryId : undefined;
	if (typeof firstKeptId !== "string" || firstKeptId === "") {
		return undefined;
	}
	const firstKeptIdx = branch.findIndex((entry) => entry.id === firstKeptId);
	if (firstKeptIdx < 0 || firstKeptIdx >= compactionIdx) {
		return undefined;
	}
	return new Set(
		branch
			.slice(firstKeptIdx, compactionIdx)
			.flatMap((entry) =>
				typeof entry.id === "string" && entry.id !== "" ? [entry.id] : [],
			),
	);
}
/** The first and last journal entries a record describes, preferring entries that produce a message. */
export function retainedSpan(
	entries: readonly EntryLike[],
	retained: ReadonlySet<string>,
): RetainedSpan | undefined {
	if (retained.size === 0) {
		return undefined;
	}
	const kept = entries.filter(
		(e) =>
			e.id !== undefined &&
			e.id !== "" &&
			retained.has(e.id) &&
			(e.type === "message" || e.type === "custom_message" || e.type === "branch_summary"),
	);
	const list =
		kept.length > 0
			? kept
			: entries.filter((e) => e.id !== undefined && e.id !== "" && retained.has(e.id));
	const firstId = list[0]?.id?.slice(0, 120);
	const lastId = list.at(-1)?.id?.slice(0, 120);
	return firstId === undefined || lastId === undefined ? undefined : { firstId, lastId };
}

/**
 * Where the retained tail ends in a provider message list: the position after the last message
 * that matches the journal's next retained message, in order. Opaque system presentations of
 * custom messages must preserve their journal timestamp and order. Other interleaved messages
 * are skipped. Returns undefined when the whole tail cannot be matched.
 */
export function retainedTailEnd(
	messages: readonly MessageLike[],
	summaryIndex: number,
	retained: readonly MessageLike[],
	projected: () => readonly MessageLike[] = () => retained,
): number | undefined {
	if (retained.length === 0) {
		return summaryIndex + 1;
	}
	let expected = 0;
	let end: number | undefined;
	const matches = projectedMessageMatcher(projected);
	for (
		let index = summaryIndex + 1;
		index < messages.length && expected < retained.length;
		index++
	) {
		const message = messages.at(index);
		const journal = retained.at(expected);
		if (message === undefined || journal === undefined) {
			break;
		}
		if (matches(journal, message)) {
			expected += 1;
			end = index + 1;
		}
	}
	return expected === retained.length ? end : undefined;
}

function retainedProjectedMessages(
	projected: readonly ProjectedEntry[],
	retainedIds: ReadonlySet<string>,
	stale: StaleReminderPredicate,
): MessageLike[] {
	const retained: MessageLike[] = [];
	for (const item of projected) {
		if (!retainedIds.has(item.sourceEntry.id ?? "")) {
			continue;
		}
		for (const msg of item.messages) {
			if (
				!stale({ role: msg.role ?? "", customType: msg.customType, details: msg.details })
			) {
				retained.push(msg);
			}
		}
	}
	return retained;
}

function entryProducesRetainedMessage(
	entry: EntryLike,
	edits: ReadonlyMap<string, EntryLike>,
	stale: StaleReminderPredicate,
): boolean {
	if (edits.get(entry.id ?? "")?.replacement === null) {
		return false;
	}
	if (entry.type === "message") {
		return entry.message?.role !== "system" && entry.message?.excludeFromContext !== true;
	}
	if (entry.type === "custom_message") {
		return !stale({ role: "custom", customType: entry.customType, details: entry.details });
	}
	return entry.type === "branch_summary";
}

/**
 * Match the projected journal tail in `messages`, falling back to entry counts only when the host
 * exposes no session projection. An unmatched projection never falls back to a positional count.
 */
export function findRetainedTailEnd(
	messages: readonly MessageLike[],
	summaryIndex: number,
	ctx: ExtensionContext,
	stale: StaleReminderPredicate,
): number | undefined {
	const branch = sessionBranchMetadata(ctx.sessionManager);
	const retainedIds = journalRetainedIds(branch);
	if (retainedIds === undefined || retainedIds.size === 0) {
		return undefined;
	}
	const projection = sessionProjection(ctx.sessionManager);
	if (projection !== undefined) {
		const retained = retainedProjectedMessages(projection, retainedIds, stale);
		return retained.length === 0
			? undefined
			: retainedTailEnd(messages, summaryIndex, retained, () =>
					projection.flatMap((item) => item.messages),
				);
	}
	const edits = contextEdits(branch);
	const count = branch.filter(
		(entry) =>
			retainedIds.has(entry.id ?? "") && entryProducesRetainedMessage(entry, edits, stale),
	).length;
	return count > 0 && summaryIndex + 1 + count <= messages.length
		? summaryIndex + 1 + count
		: undefined;
}

/**
 * Presenters such as pi-change-working-dir replace a custom message's content and details with
 * system sections but preserve its timestamp. Timestamp/order correlation is their integration
 * contract, not a globally unique message ID. A system message without that timestamp is not
 * evidence that the expected custom message survived.
 */
function isOpaquePresentation(journal: MessageLike, event: MessageLike): boolean {
	return (
		event.role === "system" &&
		event.content === "" &&
		event.sections !== undefined &&
		journal.role === "custom" &&
		journal.timestamp !== undefined &&
		event.timestamp === journal.timestamp
	);
}

export type ProjectedMessageMatcher = (journal: MessageLike, event: MessageLike) => boolean;
type EnvelopeCollision = (journal: MessageLike, envelope: string) => boolean;

/** Queued messages can share a timestamp. Do not infer a rewrite when the journal is ambiguous. */
export function projectedMessageMatcher(
	projected: () => readonly MessageLike[],
): ProjectedMessageMatcher {
	let byTimestamp: ReadonlyMap<number | undefined, readonly MessageLike[]> | undefined;
	const hasCollision: EnvelopeCollision = (journal, envelope) => {
		byTimestamp ??= Map.groupBy(projected(), (message) => message.timestamp);
		return (
			(byTimestamp.get(journal.timestamp) ?? []).filter(
				(other) => other.role === journal.role && envelopeIdentity(other) === envelope,
			).length > 1
		);
	};
	return (journal, event) =>
		sameRetainedMessage(journal, event, hasCollision) || isOpaquePresentation(journal, event);
}

/**
 * Identity of a retained message as the provider context carries it: same envelope and receipt
 * linkage, tolerating in-place media resizing or notice rewrites from earlier `context` handlers,
 * and a role an earlier handler may only present as `system`. Journal and provider messages are
 * clones of each other, so identity is structural, never object equality.
 */
export function sameRetainedMessage(
	journal: MessageLike,
	event: MessageLike,
	hasCollision?: EnvelopeCollision,
): boolean {
	if (event.role !== "system" && journal.role !== event.role) {
		return false;
	}
	if (hasToolResultIdentity(journal)) {
		return toolResultIdentity(journal) === toolResultIdentity(event);
	}
	const envelope = envelopeIdentity(journal);
	return (
		envelope === envelopeIdentity(event) &&
		sameMessageContent(journal, event, () => hasCollision?.(journal, envelope) === true)
	);
}

function hasToolResultIdentity(message: MessageLike): boolean {
	return (
		message.role === "toolResult" &&
		typeof message.toolCallId === "string" &&
		message.toolCallId !== ""
	);
}

function toolResultIdentity(message: MessageLike): string {
	return JSON.stringify([
		message.timestamp,
		message.toolCallId,
		message.toolName,
		message.namespace,
		message.isError,
		message.nestedCalls,
		message.excludeFromContext,
	]);
}

function envelopeIdentity(message: MessageLike): string {
	// Array serialization normalizes absent optional fields to null on both clones.
	return JSON.stringify([
		message.timestamp,
		message.customType,
		message.details,
		message.toolCallId,
		message.toolName,
		message.namespace,
		message.isError,
		message.summary,
		message.command,
		message.output,
		message.stopReason,
		message.errorMessage,
		message.nestedCalls,
		message.excludeFromContext,
	]);
}

function isMediaPart(part: unknown): part is { readonly type: string } {
	if (!isRecord(part) || typeof part.type !== "string") {
		return false;
	}
	return part.type !== "text" && part.type !== "thinking" && part.type !== "toolCall";
}

// Pi's image processing and request budget, and pi-fitch-kit's Anthropic image guard.
const IMAGE_OMISSIONS = new Set([
	"[Image omitted: could not be converted to a supported inline image format.]",
	"[Image omitted: could not be resized below the inline image size limit.]",
	"[Image omitted: exceeds model per-message image limit.]",
	"[Image omitted: exceeds model per-request image limit.]",
	"[Image omitted: exceeds model per-image limit.]",
	"[Image omitted: could not convert WebP image for this model.]",
	"[Image omitted: exceeds model request size limit.]",
	"[Image omitted: Anthropic request size limit.]",
	"[Image omitted: Anthropic does not support this image type.]",
	"[Image omitted: encoded source exceeds the Anthropic resize safety limit.]",
	"[Image omitted: could not be resized below Anthropic's inline image limits.]",
]);
const IMAGE_DIMENSIONS =
	/^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+\.\d{2} to map to original image\.\]$/u;

function mediaContentIdentity(content: readonly unknown[]): string {
	const hasImage = content.some((part) => isMediaPart(part) && part.type === "image");
	return JSON.stringify(
		content.flatMap((part) => {
			if (isMediaPart(part)) {
				return [{ type: part.type }];
			}
			if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
				if (IMAGE_OMISSIONS.has(part.text)) {
					return [{ type: "image" }];
				}
				if (hasImage && IMAGE_DIMENSIONS.test(part.text)) {
					return [];
				}
			}
			return [part];
		}),
	);
}

function sameMessageContent(
	journal: MessageLike,
	event: MessageLike,
	hasCollision: () => boolean,
): boolean {
	if (
		journal.timestamp !== undefined &&
		Array.isArray(journal.content) &&
		Array.isArray(event.content) &&
		(journal.content.some(isMediaPart) || event.content.some(isMediaPart)) &&
		!hasCollision() &&
		mediaContentIdentity(journal.content) === mediaContentIdentity(event.content)
	) {
		return true;
	}
	return (
		journal.content === event.content ||
		JSON.stringify(journal.content) === JSON.stringify(event.content)
	);
}
