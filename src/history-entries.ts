import {
	isReminderType,
	unknownArray,
	type EntryLike,
	type HistoryHit,
	type MessageLike,
	type WindowedEntry,
} from "./contracts.ts";
import { isWindow } from "./boundary.ts";
import {
	assistantFailure,
	contentText,
	excerptAround,
	imageSummary,
	journalImages,
	isRecoveryCall,
	isRecoveryTool,
	shortKey,
	sourceTag,
	textOf,
	toolIdentity,
} from "./message-text.ts";

/** Native journal order is oldest first; the last edit of a target wins, regardless of timestamp. */
export function contextEdits(entries: readonly EntryLike[]): Map<string, EntryLike> {
	return new Map(
		entries.flatMap((entry) =>
			entry.type === "context_edit" && entry.targetId !== undefined && entry.targetId !== ""
				? [[entry.targetId, entry]]
				: [],
		),
	);
}
function flattenMessage(message: MessageLike): string {
	if (message.role === "bashExecution") {
		if (message.excludeFromContext === true) {
			return "[bashExecution] (excluded from model context by Pi)";
		}
		return `[bashExecution] $ ${message.command ?? ""}\n${message.output ?? ""}`;
	}
	const identity =
		message.role === "toolResult"
			? `Tool: ${toolIdentity(message.toolName, message.namespace)}${message.toolCallId === undefined ? "" : `\nCall ID: ${message.toolCallId}`}`
			: "";
	const parts = [
		textOf(message),
		assistantFailure(message),
		imageSummary(journalImages(message.content)),
		identity,
	];
	return `[${message.role ?? "message"}] ${parts.filter((part) => part !== "").join("\n")}`;
}
export function flattenEntry(entry: EntryLike): string | undefined {
	switch (entry.type) {
		case "message":
			return flattenMessage(entry.message ?? {});
		case "compaction":
		case "branch_summary":
			return `[${entry.type}] ${entry.summary ?? ""}`;
		case "context_window":
			return `[context_window] ${entry.handoff === undefined || entry.handoff === "" ? "No handoff" : `Handoff: ${entry.handoff}`}`;
		case "custom_message":
			return `[custom:${entry.customType ?? "unknown"}] ${entryBodyText(entry.content)}`;
		case "context_edit":
			return entry.replacement === undefined || entry.replacement === null
				? undefined
				: `[context_edit] ${entryBodyText(entry.replacement.content)}`;
		case undefined:
			return undefined;
		default:
			return undefined;
	}
}
function entryBodyText(content: unknown): string {
	return [contentText(content), imageSummary(journalImages(content))]
		.filter((part) => part !== "")
		.join("\n");
}
function ownAssistantText(message: MessageLike, images: WindowedEntry["images"]): string[] {
	const originals: string[] = [];
	let current = "";
	for (const part of unknownArray(message.content) ?? []) {
		if (isRecoveryCall(part)) {
			originals.push(current);
			current = "";
		} else {
			const partText = contentText([part]);
			if (partText !== "") {
				current = current === "" ? partText : `${current}\n${partText}`;
			}
		}
	}
	const last = [current, assistantFailure(message), imageSummary(images)]
		.filter((part) => part !== "")
		.join("\n");
	originals.push(last);
	const first = originals[0] ?? "";
	if (first !== "") {
		originals[0] = `[assistant] ${first}`;
	}
	return originals;
}
function echoPriority(entry: EntryLike): 0 | 1 {
	if (
		entry.type === "context_window" ||
		entry.type === "compaction" ||
		entry.type === "branch_summary"
	) {
		return 1;
	}
	if (entry.type === "custom_message" && isReminderType(entry.customType)) {
		return 1;
	}
	return entry.type === "message" &&
		entry.message?.role === "toolResult" &&
		isRecoveryTool(entry.message.toolName)
		? 1
		: 0;
}
function originalMatch(
	item: WindowedEntry,
	query: string,
): { readonly text?: string; readonly mixed: boolean } {
	const message = item.entry.message;
	if (item.entry.type !== "message" || message?.role !== "assistant") {
		return { mixed: false };
	}
	if (!(unknownArray(message.content) ?? []).some(isRecoveryCall)) {
		return { mixed: false };
	}
	const originals = ownAssistantText(message, item.images);
	const original = originals.find((part) => part.toLowerCase().includes(query));
	if (original === undefined || original === "") {
		return { mixed: true };
	}
	return { mixed: true, text: original === originals[0] ? original : `[assistant] ${original}` };
}
function hitPriority(
	entry: EntryLike,
	original: { readonly text?: string; readonly mixed: boolean },
): 0 | 1 {
	if (original.mixed) {
		return original.text === undefined ? 1 : 0;
	}
	return echoPriority(entry);
}
export function historyHit(
	item: WindowedEntry,
	query: string,
	origin: { readonly source?: string | undefined; readonly subagent?: boolean | undefined } = {},
): HistoryHit | undefined {
	const { entry } = item;
	const id = entry.id;
	if (id === undefined || id === "" || !item.text.toLowerCase().includes(query)) {
		return undefined;
	}
	const source = origin.source ?? "";
	const original = originalMatch(item, query);
	const text = original.text ?? item.text;
	const priority = hitPriority(entry, original);
	const qualifiedId = source === "" ? id : `${id}@${shortKey(source)}`;
	const header = `${entry.timestamp ?? ""}${sourceTag(origin.subagent === true)} [window ${item.windowId}] [${qualifiedId}] `;
	return {
		id: qualifiedId,
		priority,
		text: `${header}${excerptAround(text, text.toLowerCase().indexOf(query), 100, 400)}`,
		headerLength: header.length,
	};
}
function entryContent(entry: EntryLike): unknown {
	switch (entry.type) {
		case "context_edit":
			return entry.replacement?.content;
		case "message":
			return entry.message?.content;
		case undefined:
			return entry.content;
		default:
			return entry.content;
	}
}
export function toWindowedEntry(
	entry: EntryLike,
	inheritedWindow: string,
): WindowedEntry | undefined {
	const id = entry.id;
	const text = flattenEntry(entry);
	if (id === undefined || id === "" || text === undefined || text === "") {
		return undefined;
	}
	return {
		entry,
		windowId: isWindow(entry) ? id : inheritedWindow,
		text,
		images: journalImages(entryContent(entry)),
	};
}
/**
 * Feed parents before children, including entries that do not match a search. Labels follow
 * ancestry, not timestamps. A fresh projection belongs to one forward journal traversal.
 */
export function windowProjection(): (entry: EntryLike) => string {
	const windows = new Map<string, string>();
	return (entry) => {
		const inherited = windows.get(entry.parentId ?? "") ?? "initial";
		const windowId = isWindow(entry) ? (entry.id ?? inherited) : inherited;
		if (entry.id !== undefined && entry.id !== "") {
			windows.set(entry.id, windowId);
		}
		return windowId;
	};
}
export function* reverseWindowEntries(entries: readonly EntryLike[]): Generator<WindowedEntry> {
	// Preserve parent-relative window labels without normalizing the whole branch.
	// ponytail: ancestry still scans metadata; a native window-aware iterator could remove that cost.
	const project = windowProjection();
	const windows = entries.map((entry) => ({ entry, windowId: project(entry) }));
	for (const { entry, windowId } of windows.reverse()) {
		const item = toWindowedEntry(entry, windowId);
		if (item !== undefined) {
			yield item;
		}
	}
}
export function seenText(message: MessageLike): string {
	return [
		textOf(message),
		assistantFailure(message),
		imageSummary(journalImages(message.content)),
		message.summary,
		message.command,
		message.output,
	]
		.filter((part) => part !== undefined && part !== "")
		.join("\n")
		.toLowerCase();
}
