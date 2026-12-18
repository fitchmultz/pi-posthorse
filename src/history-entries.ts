import {
	isRecord,
	isReminderType,
	PARENT_TASK_LABEL,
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
	skillInvocations,
	type SkillInvocation,
	sourceTag,
	textOf,
	toolIdentity,
} from "./message-text.ts";

// pi-subagents sets this system section before its first assignment. Pi journals
// only changes, so a continuation inherits it and null ends delegation.
export function delegationPatch(entry: EntryLike): boolean | undefined {
	const message = entry.message;
	if (entry.type !== "message" || message?.role !== "system" || !isRecord(message.sections)) {
		return undefined;
	}
	const role = message.sections.delegation_role;
	if (role === null) {
		return false;
	}
	return typeof role === "string" ? true : undefined;
}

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
function entryLabel(entry: EntryLike, delegated: boolean): string {
	if (entry.type === "message") {
		const role = entry.message?.role ?? "message";
		return `[${delegated && role === "user" ? PARENT_TASK_LABEL : role}]`;
	}
	return entry.type === "custom_message"
		? `[custom:${entry.customType ?? "unknown"}]`
		: `[${entry.type ?? "unknown"}]`;
}
function flattenMessage(message: MessageLike): string {
	if (message.role === "bashExecution") {
		if (message.excludeFromContext === true) {
			return "(excluded from model context by Pi)";
		}
		return `$ ${message.command ?? ""}\n${message.output ?? ""}`;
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
	return parts.filter((part) => part !== "").join("\n");
}
export function flattenEntry(
	entry: EntryLike,
	label = entryLabel(entry, false),
): string | undefined {
	switch (entry.type) {
		case "message":
			return `${label} ${flattenMessage(entry.message ?? {})}`;
		case "compaction":
		case "branch_summary":
			return `${label} ${entry.summary ?? ""}`;
		case "custom_message":
			return `${label} ${entryBodyText(entry.content)}`;
		case "context_edit":
			return entry.replacement === undefined || entry.replacement === null
				? undefined
				: `${label} ${entryBodyText(entry.replacement.content)}`;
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
	if (entry.type === "compaction" || entry.type === "branch_summary") {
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
function historyExcerpt(text: string, query: string, label: string): string {
	const index = text.toLowerCase().indexOf(query);
	// Don't start midway through the label. A later match keeps its full lookback.
	if (index <= 100 + label.length) {
		return excerptAround(text, index, index, 400);
	}
	return `${label} ${excerptAround(text, index, 100, 400)}`;
}
function readSkillTag(skills: readonly SkillInvocation[], offset: number, prefix: number): string {
	const skill = skills.find(({ end }) => offset < end);
	if (skill === undefined) {
		return "";
	}
	const { start, argsStart, end } = skill;
	const next = skill === skills.at(-1) ? "" : `; next skill source from char ${prefix + end}`;
	if (offset >= argsStart) {
		return ` [skill arguments${next}]`;
	}
	const from = offset < start ? ` from char ${prefix + start}` : "";
	const args = argsStart === end ? "" : `; arguments from char ${prefix + argsStart}`;
	return ` [skill source${from}${args}${next}]`;
}
/** Annotate only returned matches/pages. Keep the searchable text and its offsets intact. */
export function skillTag(item: WindowedEntry, position: number | string): string {
	if (!item.userInput) {
		return "";
	}
	const skills = skillInvocations(contentText(entryContent(item.entry)));
	if (skills.length === 0) {
		return "";
	}
	const prefix = item.label.length + 1;
	if (typeof position === "number") {
		return readSkillTag(skills, Math.max(0, position - prefix), prefix);
	}
	// Search compares lowercase text, whose UTF-16 offsets can differ from read offsets.
	const at = (offset: number) => item.text.slice(0, prefix + offset).toLowerCase().length;
	const index = item.text.toLowerCase().indexOf(position);
	const skill = skills.findLast(({ start }) => at(start) <= index);
	if (skill === undefined || index >= at(skill.end)) {
		return "";
	}
	return index >= at(skill.argsStart)
		? " [match in skill arguments]"
		: " [match in skill source]";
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
	const tag = sourceTag(origin.subagent === true) + skillTag(item, query);
	const header = `${entry.timestamp ?? ""}${tag} [window ${item.windowId}] [${qualifiedId}] `;
	return {
		id: qualifiedId,
		priority,
		text: `${header}${historyExcerpt(text, query, item.label)}`,
		continuationLabel: `${tag} ${item.label}`,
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
export type HistoryState = {
	readonly windowId: string;
	readonly delegated: boolean;
	readonly userInput: boolean;
};
export function toWindowedEntry(entry: EntryLike, state: HistoryState): WindowedEntry | undefined {
	const id = entry.id;
	const label = entryLabel(entry, state.delegated);
	const text = flattenEntry(entry, label);
	if (id === undefined || id === "" || text === undefined || text === "") {
		return undefined;
	}
	return {
		entry,
		windowId: state.windowId,
		userInput: state.userInput,
		label,
		text,
		images: journalImages(entryContent(entry)),
	};
}
function historyState(entry: EntryLike, inherited: HistoryState, userInput: boolean): HistoryState {
	const windowId = isWindow(entry) ? (entry.id ?? inherited.windowId) : inherited.windowId;
	const delegated = delegationPatch(entry) ?? inherited.delegated;
	return windowId === inherited.windowId &&
		delegated === inherited.delegated &&
		userInput === inherited.userInput
		? inherited
		: { windowId, delegated, userInput };
}
/**
 * Feed parents before children, including entries that do not match a search. Labels follow
 * ancestry, not timestamps. A fresh projection belongs to one forward journal traversal.
 */
export function windowProjection(): (entry: EntryLike) => HistoryState {
	const initial = { windowId: "initial", delegated: false, userInput: false };
	const windows = new Map<string, HistoryState>();
	return (entry) => {
		const inherited = windows.get(entry.parentId ?? "") ?? initial;
		// Edits carry replacement content, but the role belongs to the original target.
		const userInput =
			entry.type === "context_edit"
				? windows.get(entry.targetId ?? "")?.userInput === true
				: entry.type === "message" && entry.message?.role === "user";
		const state = historyState(entry, inherited, userInput);
		if (entry.id !== undefined && entry.id !== "") {
			windows.set(entry.id, state);
		}
		return state;
	};
}
export function* reverseWindowEntries(entries: readonly EntryLike[]): Generator<WindowedEntry> {
	// Preserve parent-relative window labels without normalizing the whole branch.
	// ponytail: ancestry still scans metadata; a native window-aware iterator could remove that cost.
	const project = windowProjection();
	const windows = entries.map((entry) => ({ entry, state: project(entry) }));
	for (const { entry, state } of windows.reverse()) {
		const item = toWindowedEntry(entry, state);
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
