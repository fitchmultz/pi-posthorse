import {
	isRecord,
	OWNER_QUESTION_TOOL,
	presentText,
	unknownArray,
	type EntryLike,
	type MessageLike,
	type ProjectedEntry,
} from "./contracts.ts";
import { toolCalls } from "./message-text.ts";

/** Only structured, completed answers supply owner text. The displayed summary is not evidence of consent. */
function completedAnswer(details: Readonly<Record<string, unknown>>): string | undefined {
	if (details.pending === true || details.cancelled !== false || details.timedOut !== false) {
		return undefined;
	}
	const answers = unknownArray(details.answers);
	const questions = unknownArray(details.questions);
	if (answers === undefined || answers.length === 0 || questions?.length !== answers.length) {
		return undefined;
	}
	const pairs: string[] = [];
	for (const [index, answer] of answers.entries()) {
		const pair = answerPair(questions[index], answer);
		if (pair === undefined) {
			return undefined;
		}
		pairs.push(pair);
	}
	return pairs.join("\n");
}
function answerPair(question: unknown, answer: unknown): string | undefined {
	if (!isRecord(question) || !isRecord(answer) || question.id !== answer.id) {
		return undefined;
	}
	const prompt = presentText(question.question);
	const text = presentText(answer.answer);
	if (prompt === undefined || prompt !== answer.question || text === undefined) {
		return undefined;
	}
	const selected = unknownArray(answer.selectedOptions);
	return `Owner answer: ${selected === undefined ? text : JSON.stringify(selected)}\nQuestion (context only): ${prompt}`;
}

function recordCalls(
	calls: Set<string>,
	original: MessageLike,
	projected: readonly MessageLike[] | undefined,
): void {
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
				calls.add(call.id);
			}
		}
	}
}
function questionResult(message: MessageLike, calls: Set<string>): boolean {
	return (
		message.role === "toolResult" &&
		message.toolName === OWNER_QUESTION_TOOL &&
		message.namespace === undefined &&
		message.isError !== true &&
		message.toolCallId !== undefined &&
		calls.delete(message.toolCallId)
	);
}
function resultAnswer(
	message: MessageLike,
	pending: Set<string>,
	calls: Set<string>,
): string | undefined {
	const { details } = message;
	if (!isRecord(details) || !questionResult(message, calls)) {
		return undefined;
	}
	if (details.pending === true) {
		const id = presentText(details.id);
		if (id !== undefined && details.cancelled === false && details.timedOut === false) {
			pending.add(id);
		}
		return undefined;
	}
	return completedAnswer(details);
}
function replyAnswer(entry: EntryLike, pending: Set<string>): string | undefined {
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
	return id !== undefined && pending.delete(id) ? completedAnswer(details) : undefined;
}

/** Match the two receipts in branch order, even if the pending question predates the active projection. */
export function ownerAnswers(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	currentStart: number,
	edits: ReadonlyMap<string, EntryLike>,
): ReadonlyMap<string, string> {
	const answers = new Map<string, string>();
	const pending = new Set<string>();
	const calls = new Set<string>();
	const visible = new Map(
		projected
			.filter(({ messages }) => messages.length > 0)
			.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]),
	);
	for (const [index, entry] of entries.entries()) {
		const id = entry.id;
		if (id === undefined || edits.has(id)) {
			continue;
		}
		const messages = visible.get(id);
		if (index >= currentStart && messages === undefined) {
			continue;
		}
		const { message } = entry;
		if (message?.role === "assistant") {
			recordCalls(calls, message, messages);
			continue;
		}
		const answer =
			message === undefined
				? replyAnswer(entry, pending)
				: resultAnswer(message, pending, calls);
		if (answer !== undefined) {
			answers.set(id, answer);
		}
	}
	return answers;
}
