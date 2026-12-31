import {
	MAX_HANDOFF_CHARS,
	type EntryLike,
	type MessageLike,
	type ProjectedEntry,
} from "../../src/core-contracts.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";

export const cwd = process.cwd();

type MessageEntry = EntryLike & { readonly id: string };

export function message(id: string, value: MessageLike): MessageEntry {
	return { type: "message", id, message: value };
}

export function project(entries: readonly EntryLike[]): ProjectedEntry[] {
	return entries.map((sourceEntry) => ({
		sourceEntry,
		messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
	}));
}

export function reply(id: string, content: unknown = []): MessageEntry {
	return message(id, { role: "assistant", content });
}

export function operation(
	id: string,
	name: string,
	args: unknown,
	result: Pick<MessageLike, "content" | "details" | "isError" | "nestedCalls"> = {},
): [MessageEntry, MessageEntry] {
	return [
		reply(`${id}-call`, [{ type: "toolCall", id, name, arguments: args }]),
		message(`${id}-result`, { role: "toolResult", toolCallId: id, toolName: name, ...result }),
	];
}

export function recover(
	entries: readonly EntryLike[],
	retainedEntryIds = new Set<string>(),
	limit = MAX_HANDOFF_CHARS,
	workingDirectory = cwd,
): ReturnType<typeof buildAutoRecovery> {
	return buildAutoRecovery(entries, project(entries), limit, {
		ownerQuestionRegistered: false,
		retainedEntryIds,
		cwd: workingDirectory,
	});
}

export function handoff(
	entries: readonly EntryLike[],
	retainedEntryIds = new Set<string>(),
	limit = MAX_HANDOFF_CHARS,
): string {
	return recover(entries, retainedEntryIds, limit).handoff;
}

export function indexLines(record: string): readonly string[] {
	const section = record.split("\n\n").find((part) => part.startsWith("Working set ("));
	return section?.split("\n").slice(1) ?? [];
}
