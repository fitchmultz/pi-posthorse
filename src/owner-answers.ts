import {
	isRecord,
	NESTED_QUESTION_TYPE,
	OWNER_QUESTION_REPLY_TYPE,
	OWNER_QUESTION_TOOL,
	presentText,
	unknownArray,
	type EntryLike,
	type MessageLike,
	type ProjectedEntry,
	type ToolCallLike,
} from "./core-contracts.ts";
import { entryOrigin } from "./message-origin.ts";
import { contentText, toolCalls } from "./message-text.ts";

type Details = Readonly<Record<string, unknown>>;
function answerPair(item: unknown): string | undefined {
	if (!isRecord(item)) {
		return undefined;
	}
	const selections = unknownArray(item["selectedOptions"])?.filter(
		(value): value is string => typeof value === "string" && value.trim() !== "",
	);
	const text =
		selections !== undefined && selections.length > 0
			? JSON.stringify(selections)
			: presentText(item["answer"])?.trim();
	if (text === undefined || text === "") {
		return undefined;
	}
	const prompt =
		typeof item["question"] === "string" ? presentText(item["question"].trim()) : undefined;
	return `Owner answer: ${text}${prompt === undefined ? "" : `\nQuestion (context only): ${prompt}`}`;
}
function completedAnswer(
	details: Details,
	pending?: Set<string>,
	receipt?: { message: MessageLike; call: ToolCallLike },
): string | undefined {
	if (details["dismissed"] === true) {
		const id = presentText(details["id"]);
		if (id !== undefined) {
			pending?.delete(id);
		}
		return undefined;
	}
	if (details["cancelled"] === true || details["timedOut"] === true) {
		return undefined;
	}
	if (details["pending"] === true) {
		const id = presentText(details["id"]);
		if (id !== undefined) {
			pending?.add(id);
		}
		return undefined;
	}
	if (receipt !== undefined && details["answers"] === undefined) {
		return blockingAnswer(receipt.message, receipt.call);
	}
	const pairs = (unknownArray(details["answers"]) ?? [])
		.map(answerPair)
		.filter((pair) => pair !== undefined);
	return presentText(pairs.join("\n"));
}

// A successful blocking tool can return just text. Never use this fallback on a delayed reply.
function blockingAnswer(message: MessageLike, call: ToolCallLike): string | undefined {
	const args = call.executionArguments ?? call.arguments;
	if (isRecord(args) && args["delivery"] === "steer") {
		return undefined;
	}
	return presentText(contentText(message.content).trim());
}
type DirectReceipt = {
	readonly kind: "direct";
	readonly toolCallId: string;
	readonly details: Details;
	readonly message: MessageLike;
	readonly call: ToolCallLike;
};
type ValidatedReceipt = { readonly kind: "nested"; readonly details: Details } | DirectReceipt;

function nestedDetails(entry: EntryLike): Details | undefined {
	const { data } = entry;
	if (
		entry.type !== "custom" ||
		entry.customType !== NESTED_QUESTION_TYPE ||
		!isRecord(data) ||
		presentText(data["parentToolCallId"]) === undefined ||
		presentText(data["toolCallId"]) === undefined ||
		!isRecord(data["details"])
	) {
		return undefined;
	}
	return data["details"];
}
function matchedDirectReceipt(
	entry: EntryLike,
	calls: ReadonlyMap<string, ToolCallLike>,
): DirectReceipt | undefined {
	const { message } = entry;
	const toolCallId = message?.role === "toolResult" ? presentText(message.toolCallId) : undefined;
	if (
		message === undefined ||
		toolCallId === undefined ||
		message.toolName !== OWNER_QUESTION_TOOL ||
		message.namespace !== undefined ||
		message.isError === true
	) {
		return undefined;
	}
	const call = calls.get(toolCallId);
	if (call === undefined) {
		return undefined;
	}
	return {
		kind: "direct",
		toolCallId,
		details: isRecord(message.details) ? message.details : {},
		message,
		call,
	};
}
function validatedReceipt(
	entry: EntryLike,
	calls: ReadonlyMap<string, ToolCallLike>,
): ValidatedReceipt | undefined {
	if (entry.type === "custom") {
		const details = nestedDetails(entry);
		return details === undefined ? undefined : { kind: "nested", details };
	}
	return matchedDirectReceipt(entry, calls);
}

// Kit records the native nested result separately. The parent may never return, and
// Pi's bounded nestedCalls list contains no answers.
export function nestedAnswer(entry: EntryLike, pending?: Set<string>): string | undefined {
	const details = nestedDetails(entry);
	return details === undefined ? undefined : completedAnswer(details, pending);
}
function dismissalId(data: unknown): string | undefined {
	if (typeof data === "string") {
		return presentText(data);
	}
	return isRecord(data) ? presentText(data["id"]) : undefined;
}
function takeCustomDismissal(entry: EntryLike, pending: Set<string>): boolean {
	if (entry.type !== "custom" || entry.customType !== "fitch-kit-question-dismissal") {
		return false;
	}
	const id = dismissalId(entry.data);
	if (id !== undefined) {
		pending.delete(id);
	}
	return true;
}
function consumeDismissedReceipt(
	receipt: ValidatedReceipt | undefined,
	calls: Map<string, ToolCallLike>,
	pending: Set<string>,
): boolean {
	if (receipt === undefined || receipt.details["dismissed"] !== true) {
		return false;
	}
	if (receipt.kind === "direct") {
		calls.delete(receipt.toolCallId);
	}
	const id = presentText(receipt.details["id"]);
	if (id !== undefined) {
		pending.delete(id);
	}
	return true;
}
function consumeReceiptAnswer(
	receipt: ValidatedReceipt | undefined,
	calls: Map<string, ToolCallLike>,
	pending: Set<string>,
): string | undefined {
	if (receipt === undefined) {
		return undefined;
	}
	if (receipt.kind === "nested") {
		return completedAnswer(receipt.details, pending);
	}
	calls.delete(receipt.toolCallId);
	return completedAnswer(receipt.details, pending, {
		message: receipt.message,
		call: receipt.call,
	});
}
function takeReply(entry: EntryLike, pending: Set<string>): Details | undefined {
	const { details } = entry;
	if (
		entry.type !== "custom_message" ||
		entry.customType !== OWNER_QUESTION_REPLY_TYPE ||
		entry.display !== true ||
		!isRecord(details) ||
		details["pending"] === true
	) {
		return undefined;
	}
	const id = presentText(details["id"]);
	if (id === undefined) {
		return undefined;
	}
	// Kit emits cancellations itself. They close the request without supplying an answer.
	if (
		details["cancelled"] === true ||
		details["timedOut"] === true ||
		details["dismissed"] === true
	) {
		pending.delete(id);
		return undefined;
	}
	const sender = entryOrigin(entry);
	return (sender === undefined || sender.kind === "human") && pending.delete(id)
		? details
		: undefined;
}
function recordCalls(
	calls: Map<string, ToolCallLike>,
	original: MessageLike | undefined,
	projected: readonly MessageLike[] | undefined,
): void {
	if (original?.role !== "assistant") {
		return;
	}
	for (const message of projected ?? [original]) {
		if (message.role !== "assistant") {
			continue;
		}
		for (const call of toolCalls(message.content)) {
			const callId = presentText(call.id);
			if (
				callId !== undefined &&
				call.name === OWNER_QUESTION_TOOL &&
				call.namespace === undefined
			) {
				calls.set(callId, call);
			}
		}
	}
}
function applyContextEdit(
	edit: EntryLike | undefined,
	message: MessageLike | undefined,
	messages: readonly MessageLike[] | undefined,
	calls: Map<string, ToolCallLike>,
): boolean {
	if (edit === undefined || edit.replacement === undefined) {
		return false;
	}
	if (message?.role === "assistant" && edit.replacement !== null) {
		recordCalls(
			calls,
			message,
			messages ?? [{ ...message, content: edit.replacement.content }],
		);
	}
	return true;
}
function visibleProjectedMessages(
	projected: readonly ProjectedEntry[],
): Map<string, readonly MessageLike[]> {
	const visible = new Map<string, readonly MessageLike[]>();
	for (const { sourceEntry, messages } of projected) {
		const id = presentText(sourceEntry.id);
		if (id !== undefined && messages.length > 0) {
			visible.set(id, messages);
		}
	}
	return visible;
}

/** The pending receipt and reply may belong to different automatic windows on the same branch. */
export function ownerAnswers(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	{
		chainStart,
		currentStart,
		edits,
	}: {
		readonly chainStart: number;
		readonly currentStart: number;
		readonly edits: ReadonlyMap<string, EntryLike>;
	},
): ReadonlyMap<string, string> {
	const answers = new Map<string, string>();
	const pending = new Set<string>();
	const calls = new Map<string, ToolCallLike>();
	const visible = visibleProjectedMessages(projected);
	for (let index = chainStart; index < entries.length; index++) {
		const entry = entries[index];
		if (entry === undefined) {
			continue;
		}
		// A terminal event closes the request even when the entry lacks an id or is edited out.
		if (takeCustomDismissal(entry, pending)) {
			continue;
		}
		const receipt = validatedReceipt(entry, calls);
		if (consumeDismissedReceipt(receipt, calls, pending)) {
			continue;
		}
		const reply = takeReply(entry, pending);
		const id = presentText(entry.id);
		if (id === undefined) {
			continue;
		}
		const { message } = entry;
		const messages = visible.get(id);
		if (entry.type !== "custom" && index >= currentStart && messages === undefined) {
			continue;
		}
		if (applyContextEdit(edits.get(id), message, messages, calls)) {
			continue;
		}
		recordCalls(calls, message, messages);
		const answer =
			reply === undefined
				? consumeReceiptAnswer(receipt, calls, pending)
				: completedAnswer(reply);
		if (answer !== undefined) {
			answers.set(id, answer);
		}
	}
	return answers;
}
