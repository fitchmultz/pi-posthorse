import {
	isRecord,
	NESTED_QUESTION_TYPE,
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
	pending?: Set<string>,
	receipt?: { message: MessageLike; call: ToolCallLike },
): string | undefined {
	if (details.cancelled === true || details.timedOut === true || details.dismissed === true) {
		return undefined;
	}
	if (details.pending === true) {
		const id = presentText(details.id);
		if (id !== undefined) {
			pending?.add(id);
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
	return presentText(contentText(message.content).trim());
}
// Kit records the native nested result separately. The parent may never return, and
// Pi's bounded nestedCalls list contains no answers.
export function nestedAnswer(entry: EntryLike, pending?: Set<string>): string | undefined {
	const { data } = entry;
	if (
		entry.customType !== NESTED_QUESTION_TYPE ||
		!isRecord(data) ||
		presentText(data.parentToolCallId) === undefined ||
		presentText(data.toolCallId) === undefined ||
		!isRecord(data.details)
	) {
		return undefined;
	}
	return completedAnswer(data.details, pending);
}
function resultAnswer(
	entry: EntryLike,
	calls: Map<string, ToolCallLike>,
	pending: Set<string>,
): string | undefined {
	if (entry.type === "custom") {
		return nestedAnswer(entry, pending);
	}
	const { message } = entry;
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
	return completedAnswer(details, pending, { message, call });
}
function takeReply(entry: EntryLike, pending: Set<string>): Details | undefined {
	const { details } = entry;
	if (
		entry.type !== "custom_message" ||
		entry.customType !== "fitch-kit-question-reply" ||
		entry.display !== true ||
		!isRecord(details)
	) {
		return undefined;
	}
	const id = presentText(details.id);
	return id !== undefined && pending.delete(id) ? details : undefined;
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
		if (entry.type !== "custom" && index >= currentStart && messages === undefined) {
			continue;
		}
		const edit = edits.get(id);
		if (edit !== undefined) {
			const { replacement } = edit;
			if (
				message?.role === "assistant" &&
				replacement !== undefined &&
				replacement !== null
			) {
				recordCalls(
					calls,
					message,
					messages ?? [{ ...message, content: replacement.content }],
				);
			}
			continue;
		}
		recordCalls(calls, message, messages);
		const answer =
			reply === undefined ? resultAnswer(entry, calls, pending) : completedAnswer(reply);
		if (answer !== undefined) {
			answers.set(id, answer);
		}
	}
	return answers;
}
