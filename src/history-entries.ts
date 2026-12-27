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
import { nestedAnswer } from "./owner-answers.ts";
import {
	assistantFailure,
	contentText,
	excerptAround,
	journalImages,
	journalMedia,
	mediaSummary,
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
	return entry.type === "custom_message" || entry.type === "custom"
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
		mediaSummary(journalMedia(message.content)),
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
		case "custom": {
			const answer = nestedAnswer(entry);
			return answer === undefined ? undefined : `${label} ${answer}`;
		}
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
	return [contentText(content), mediaSummary(journalMedia(content))]
		.filter((part) => part !== "")
		.join("\n");
}
function ownAssistantText(message: MessageLike): string[] {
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
	const last = [current, assistantFailure(message), mediaSummary(journalMedia(message.content))]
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
	const originals = ownAssistantText(message);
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
/** Annotate only returned matches/pages. Keep the searchable text and its offsets intact. */
export function entrySkills(item: WindowedEntry): readonly SkillInvocation[] {
	return item.userInput ? skillInvocations(contentText(entryContent(item.entry))) : [];
}
function skillTag(item: WindowedEntry, query: string): string {
	const skills = entrySkills(item);
	if (skills.length === 0) {
		return "";
	}
	const prefix = item.label.length + 1;
	// Search compares lowercase text, whose UTF-16 offsets can differ from read offsets.
	const at = (offset: number) => item.text.slice(0, prefix + offset).toLowerCase().length;
	const index = item.text.toLowerCase().indexOf(query);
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
type QueryMatcher = (text: string | undefined) => boolean;
function contentMayMatch(content: unknown, mayContain: QueryMatcher): boolean {
	if (typeof content === "string") {
		return mayContain(content);
	}
	const parts = unknownArray(content);
	if (parts === undefined) {
		return false;
	}
	for (const part of parts) {
		if (mayContain(contentText([part]))) {
			return true;
		}
	}
	return false;
}
function mediaMayMatch(content: unknown, mayContain: QueryMatcher): boolean {
	if (!Array.isArray(content)) {
		return false;
	}
	const media = journalMedia(content);
	return media.length > 0 && mayContain(mediaSummary(media));
}
function sectionsMayMatch(sections: unknown, mayContain: QueryMatcher): boolean {
	if (!isRecord(sections)) {
		return false;
	}
	for (const section of Object.values(sections)) {
		if (typeof section === "string" && mayContain(section)) {
			return true;
		}
	}
	return false;
}
function bodyMayMatch(content: unknown, mayContain: QueryMatcher): boolean {
	return contentMayMatch(content, mayContain) || mediaMayMatch(content, mayContain);
}
function bashExecutionMayMatch(message: MessageLike, mayContain: QueryMatcher): boolean {
	return message.excludeFromContext === true
		? mayContain("(excluded from model context by Pi)")
		: mayContain(message.command) || mayContain(message.output);
}
function toolResultMayMatch(message: MessageLike, mayContain: QueryMatcher): boolean {
	const callId = message.toolCallId === undefined ? "" : `\nCall ID: ${message.toolCallId}`;
	return mayContain(`Tool: ${toolIdentity(message.toolName, message.namespace)}${callId}`);
}
function messageMayMatch(message: MessageLike, mayContain: QueryMatcher): boolean {
	if (message.role === "bashExecution") {
		return bashExecutionMayMatch(message, mayContain);
	}
	if (bodyMayMatch(message.content, mayContain)) {
		return true;
	}
	if (mayContain(assistantFailure(message))) {
		return true;
	}
	if (message.role === "toolResult") {
		return toolResultMayMatch(message, mayContain);
	}
	return message.role === "system" && sectionsMayMatch(message.sections, mayContain);
}
function customEntryMayMatch(entry: EntryLike, mayContain: QueryMatcher): boolean {
	const answer = nestedAnswer(entry);
	return answer !== undefined && mayContain(answer);
}
function contextEditMayMatch(entry: EntryLike, mayContain: QueryMatcher): boolean {
	return (
		entry.replacement !== undefined &&
		entry.replacement !== null &&
		bodyMayMatch(entry.replacement.content, mayContain)
	);
}
function typedEntryMayMatch(entry: EntryLike, mayContain: QueryMatcher): boolean {
	switch (entry.type) {
		case "message":
			return messageMayMatch(entry.message ?? {}, mayContain);
		case "compaction":
		case "branch_summary":
			return mayContain(entry.summary);
		case "custom_message":
			return bodyMayMatch(entry.content, mayContain);
		case "custom":
			return customEntryMayMatch(entry, mayContain);
		case "context_edit":
			return contextEditMayMatch(entry, mayContain);
		case undefined:
			return false;
		default:
			return false;
	}
}
function entryMayMatchQuery(
	entry: EntryLike,
	state: HistoryState,
	mayContain: QueryMatcher,
): boolean {
	if (entry.id === undefined || entry.id === "") {
		return false;
	}
	return mayContain(entryLabel(entry, state.delegated)) || typedEntryMayMatch(entry, mayContain);
}
const MAX_PREFILTER_QUERY = 2048;
/** Conservative raw prefilter for simple single-token queries; undefined means scan every entry. */
export function entryQueryPrefilter(
	query: string,
): ((entry: EntryLike, state: HistoryState) => boolean) | undefined {
	if (
		query.length === 0 ||
		query.length > MAX_PREFILTER_QUERY ||
		!/^[a-z0-9._/-]+$/u.test(query)
	) {
		return undefined;
	}
	const pattern = new RegExp(`${RegExp.escape(query)}|[^\\x00-\\x7F]`, "iu");
	const mayContain: QueryMatcher = (text) =>
		text !== undefined && text !== "" && pattern.test(text);
	return (entry, state) => entryMayMatchQuery(entry, state, mayContain);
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
export function* reverseWindowEntries(
	entries: readonly EntryLike[],
	include?: (entry: EntryLike, state: HistoryState) => boolean,
): Generator<WindowedEntry> {
	// Preserve parent-relative window labels without normalizing the whole branch.
	// ponytail: ancestry still scans metadata; a native window-aware iterator could remove that cost.
	const project = windowProjection();
	const windows = entries.map((entry) => ({ entry, state: project(entry) }));
	for (let index = windows.length - 1; index >= 0; index--) {
		const item = windows[index];
		if (item === undefined || (include !== undefined && !include(item.entry, item.state))) {
			continue;
		}
		const windowed = toWindowedEntry(item.entry, item.state);
		if (windowed !== undefined) {
			yield windowed;
		}
	}
}
export function seenText(message: MessageLike): string {
	return [
		textOf(message),
		assistantFailure(message),
		mediaSummary(journalMedia(message.content)),
		message.summary,
		message.command,
		message.output,
	]
		.filter((part) => part !== undefined && part !== "")
		.join("\n")
		.toLowerCase();
}
