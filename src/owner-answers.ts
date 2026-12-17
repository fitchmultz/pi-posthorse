import {
	isRecord,
	OWNER_QUESTION_TOOL,
	presentText,
	unknownArray,
	type EntryLike,
	type MessageLike,
	type ProjectedEntry,
	type ToolCallLike,
} from "./contracts.ts";
import { contentText, toolCalls } from "./message-text.ts";

type Details = Readonly<Record<string, unknown>>;
function answerPair(item: unknown): string | undefined {
	if (!isRecord(item)) {
		return undefined;
	}
	const selections = unknownArray(item.selectedOptions)?.filter(
		(value): value is string => typeof value === "string" && value.trim() !== "",
	);
	const text =
		selections !== undefined && selections.length > 0
			? JSON.stringify(selections)
			: presentText(item.answer)?.trim();
	if (text === undefined || text === "") {
		return undefined;
	}
	const prompt = presentText(item.question);
	return `Owner answer: ${text}${prompt === undefined ? "" : `\nQuestion (context only): ${prompt}`}`;
}
function completedAnswer(
	details: Details,
	receipt?: { message: MessageLike; call: ToolCallLike; pending: Set<string> },
): string | undefined {
	if (details.cancelled === true || details.timedOut === true || details.dismissed === true) {
		return undefined;
	}
	if (details.pending === true) {
		const id = presentText(details.id);
		if (receipt !== undefined && id !== undefined) {
			receipt.pending.add(id);
		}
		return undefined;
	}
	if (receipt !== undefined && details.answers === undefined) {
		return blockingAnswer(receipt.message, receipt.call);
	}
	const pairs = (unknownArray(details.answers) ?? [])
		.map(answerPair)
		.filter((pair) => pair !== undefined);
	return presentText(pairs.join("\n"));
}

// A successful blocking tool can return just text. Never use this fallback on a delayed reply.
function blockingAnswer(message: MessageLike, call: ToolCallLike): string | undefined {
	const args = call.executionArguments ?? call.arguments;
	if (isRecord(args) && args.delivery === "steer") {
		return undefined;
	}
	const text = contentText(message.content).trim();
	return /^(?:(?:user |question )?cancelled|question pending|timed out|a timeout does not answer)\b/iu.test(
		text,
	)
		? undefined
		: presentText(text);
}
function resultAnswer(
	message: MessageLike | undefined,
	calls: Map<string, ToolCallLike>,
	pending: Set<string>,
): string | undefined {
	if (
		message?.role !== "toolResult" ||
		message.toolName !== OWNER_QUESTION_TOOL ||
		message.namespace !== undefined ||
		message.isError === true ||
		message.toolCallId === undefined
	) {
		return undefined;
	}
	const call = calls.get(message.toolCallId);
	if (call === undefined) {
		return undefined;
	}
	calls.delete(message.toolCallId);
	const details = isRecord(message.details) ? message.details : {};
	return completedAnswer(details, { message, call, pending });
}
function takeReply(entry: EntryLike, pending: Set<string>): Details | undefined {
	const { details } = entry;
	if (
		entry.type !== "custom_message" ||
		entry.customType !== "fitch-kit-question-reply" ||
		!isRecord(details)
	) {
		return undefined;
	}
	const id = presentText(details.id);
	return id !== undefined && pending.delete(id) && entry.display === true ? details : undefined;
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
			if (
				call.id !== undefined &&
				call.name === OWNER_QUESTION_TOOL &&
				call.namespace === undefined
			) {
				calls.set(call.id, call);
			}
		}
	}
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
	const visible = new Map(
		projected
			.filter(({ messages }) => messages.length > 0)
			.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]),
	);
	for (let index = chainStart; index < entries.length; index++) {
		const entry = entries[index];
		if (entry?.id === undefined) {
			continue;
		}
		// A terminal event closes the request even when the answer has been edited out.
		const reply = takeReply(entry, pending);
		const { id, message } = entry;
		const messages = visible.get(id);
		if (edits.has(id) || (index >= currentStart && messages === undefined)) {
			continue;
		}
		recordCalls(calls, message, messages);
		const answer =
			reply === undefined ? resultAnswer(message, calls, pending) : completedAnswer(reply);
		if (answer !== undefined) {
			answers.set(id, answer);
		}
	}
	return answers;
}
