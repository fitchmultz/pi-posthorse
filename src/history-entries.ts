import {
	isRecord,
	isReminderType,
	PARENT_TASK_LABEL,
	unknownArray,
	type EntryLike,
	type HistoryHit,
	type MessageLike,
	type ProjectedEntry,
	type WindowedEntry,
} from "./core-contracts.ts";
import { isWindow } from "./boundary.ts";
import {
	entryOrigin,
	messageOrigin,
	originLabel,
	sameOrigin,
	type MessageOrigin,
} from "./message-origin.ts";
import { nestedAnswer } from "./owner-answers.ts";
import { lowerCaseIndexOf } from "./text-boundaries.ts";
import {
	assistantFailure,
	contentText,
	contentTextParts,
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
	const role = message.sections["delegation_role"];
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
function entryLabel(entry: EntryLike, { delegated, sender }: HistoryState): string {
	if (sender !== undefined && sender !== "human") {
		const label = `[${sender}]`;
		return entry.type === "context_edit" ? `[context_edit] ${label}` : label;
	}
	if (entry.type === "message") {
		const role = entry.message?.role ?? "message";
		return `[${sender === undefined && delegated && role === "user" ? PARENT_TASK_LABEL : role}]`;
	}
	return entry.type === "custom_message" || entry.type === "custom"
		? customEntryLabel(entry, sender)
		: `[${entry.type ?? "unknown"}]`;
}

function customEntryLabel(entry: EntryLike, sender: string | undefined): string {
	return sender === "human" ? "[human]" : `[custom:${entry.customType ?? "unknown"}]`;
}
function messageBodyParts(message: MessageLike): readonly string[] {
	if (message.role === "bashExecution") {
		return [
			message.excludeFromContext === true
				? "(excluded from model context by Pi)"
				: `$ ${message.command ?? ""}\n${message.output ?? ""}`,
		];
	}
	const identity =
		message.role === "toolResult"
			? `Tool: ${toolIdentity(message.toolName, message.namespace)}${message.toolCallId === undefined ? "" : `\nCall ID: ${message.toolCallId}`}`
			: "";
	return [
		textOf(message),
		assistantFailure(message),
		mediaSummary(journalMedia(message.content)),
		identity,
		message.role === "toolResult" && message.isError === true ? "[error]" : "",
	].filter((part) => part !== "");
}
function providerSummaryParts(value: unknown): readonly string[] {
	if (!isRecord(value) || !isRecord(value["block"]) || value["block"]["type"] !== "compaction") {
		return [];
	}
	const { content, encrypted_content: encrypted } = value["block"];
	if (typeof encrypted === "string" && encrypted !== "") {
		return ["Provider summary: window (encrypted content)"];
	}
	return typeof content === "string" && content.trim() !== ""
		? ["Provider summary: prefix", content.trim()]
		: [];
}
function contentBodyParts(content: unknown): readonly string[] {
	return [...contentTextParts(content), mediaSummary(journalMedia(content))].filter(
		(part) => part !== "",
	);
}
function entryBodyParts(entry: EntryLike): readonly string[] | undefined {
	switch (entry.type) {
		case "message":
			return messageBodyParts(entry.message ?? {});
		case "compaction":
		case "branch_summary": {
			return [entry.summary ?? "", ...providerSummaryParts(entry.providerSummary)].filter(
				(part) => part !== "",
			);
		}
		case "custom_message":
			return contentBodyParts(entry.content);
		case "custom": {
			const answer = nestedAnswer(entry);
			return answer === undefined ? undefined : [answer];
		}
		case "context_edit":
			return entry.replacement === undefined || entry.replacement === null
				? undefined
				: contentBodyParts(entry.replacement.content);
		case undefined:
		default:
			return undefined;
	}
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
		isRecoveryTool(entry.message.toolName, entry.message.namespace)
		? 1
		: 0;
}
function hasRecoveryCall(message: MessageLike): boolean {
	return (unknownArray(message.content) ?? []).some(isRecoveryCall);
}
export function mayProduceEcho(entry: EntryLike): boolean {
	return (
		echoPriority(entry) === 1 ||
		(entry.type === "message" &&
			entry.message?.role === "assistant" &&
			hasRecoveryCall(entry.message))
	);
}
function originalMatch(
	item: WindowedEntry,
	query: string,
): { readonly text?: string; readonly mixed: boolean } {
	const message = item.entry.message;
	if (item.entry.type !== "message" || message?.role !== "assistant") {
		return { mixed: false };
	}
	if (!hasRecoveryCall(message)) {
		return { mixed: false };
	}
	const originals = ownAssistantText(message);
	const index = originals.findIndex((part) => part !== "" && lowerCaseIndexOf(part, query) >= 0);
	const original = index === -1 ? undefined : originals[index];
	if (original !== undefined) {
		return {
			mixed: true,
			text: index === 0 ? original : `[assistant] ${original}`,
		};
	}
	const firstOwn = originals.find((part) => part !== "");
	if (firstOwn !== undefined && lowerCaseIndexOf("[assistant] ", query) >= 0) {
		return { mixed: true, text: `[assistant] ${firstOwn}` };
	}
	return { mixed: true };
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
function historyExcerpt(text: string, index: number, label: string): string {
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
function skillTag(item: WindowedEntry, index: number): string {
	const skills = entrySkills(item);
	if (skills.length === 0) {
		return "";
	}
	const offset = index - item.label.length - 1;
	const skill = skills.findLast(({ start }) => start <= offset);
	if (skill === undefined || offset >= skill.end) {
		return "";
	}
	return offset >= skill.argsStart ? " [match in skill arguments]" : " [match in skill source]";
}
export function historyHit(
	item: WindowedEntry,
	query: string,
	origin: { readonly source?: string | undefined; readonly subagent?: boolean | undefined } = {},
): HistoryHit | undefined {
	const { entry } = item;
	const id = entry.id;
	const index = lowerCaseIndexOf(item.text, query);
	if (id === undefined || id === "" || index < 0) {
		return undefined;
	}
	const source = origin.source ?? "";
	const original = originalMatch(item, query);
	const text = original.text ?? item.text;
	const match = original.text === undefined ? index : lowerCaseIndexOf(text, query);
	const priority = hitPriority(entry, original);
	const qualifiedId = source === "" ? id : `${id}@${shortKey(source)}`;
	const tag = sourceTag(origin.subagent === true) + skillTag(item, index);
	const header = `${entry.timestamp ?? ""}${tag} [window ${item.windowId}] [${qualifiedId}] `;
	return {
		id: qualifiedId,
		priority,
		text: `${header}${historyExcerpt(text, match, item.label)}`,
		continuationLabel: `${tag} ${item.label}`,
		headerLength: header.length,
	};
}
type EntrySearch = (
	entry: EntryLike,
	state: HistoryState,
	label: string,
	parts: readonly string[],
) => boolean;
const MAX_PREFILTER_QUERY = 2048;
/** Conservative prefilter for simple single-token queries over the shared searchable fragments. */
export function entryQueryPrefilter(query: string): EntrySearch | undefined {
	if (
		query.length === 0 ||
		query.length > MAX_PREFILTER_QUERY ||
		!/^[a-z0-9._/-]+$/u.test(query)
	) {
		return undefined;
	}
	const pattern = new RegExp(`${RegExp.escape(query)}|[^\\x00-\\x7F]`, "iu");
	return (entry, _state, label, parts) =>
		entry.id !== undefined &&
		entry.id !== "" &&
		(pattern.test(label) || parts.some((part) => pattern.test(part)));
}
function entryContent(entry: EntryLike): unknown {
	switch (entry.type) {
		case "context_edit":
			return entry.replacement?.content;
		case "message":
			return entry.message?.content;
		case undefined:
		default:
			return entry.content;
	}
}
export type HistoryState = {
	readonly windowId: string;
	readonly delegated: boolean;
	readonly userInput: boolean;
	readonly sender?: string | undefined;
};
function windowedEntry(
	entry: EntryLike,
	state: HistoryState,
	label: string,
	parts: readonly string[],
): WindowedEntry | undefined {
	const id = entry.id;
	const text = `${label} ${parts.join("\n")}`;
	if (id === undefined || id === "") {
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
export function toWindowedEntry(entry: EntryLike, state: HistoryState): WindowedEntry | undefined {
	const label = entryLabel(entry, state);
	const parts = entryBodyParts(entry);
	return parts === undefined ? undefined : windowedEntry(entry, state, label, parts);
}
function historyState(
	entry: EntryLike,
	inherited: HistoryState,
	sender: string | undefined,
	userInput: boolean,
): HistoryState {
	const windowId = isWindow(entry) ? (entry.id ?? inherited.windowId) : inherited.windowId;
	const delegated = delegationPatch(entry) ?? inherited.delegated;
	return windowId === inherited.windowId &&
		delegated === inherited.delegated &&
		userInput === inherited.userInput &&
		sender === inherited.sender
		? inherited
		: { windowId, delegated, userInput, sender };
}

function historySender(origin: MessageOrigin | undefined): string | undefined {
	return origin === undefined || origin.kind === "human" ? origin?.kind : originLabel(origin);
}

function isSkillInput(entry: EntryLike, origin: MessageOrigin | undefined): boolean {
	const kind = origin?.kind ?? "human";
	return (
		entry.type === "message" &&
		entry.message?.role === "user" &&
		(kind === "human" || kind === "parent")
	);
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
		// Edits carry replacement content, but authorship belongs to the original target.
		const edit = entry.type === "context_edit";
		const target = edit ? windows.get(entry.targetId ?? "") : undefined;
		const origin = entryOrigin(entry);
		const userInput = target?.userInput ?? isSkillInput(entry, origin);
		const sender = target?.sender ?? historySender(origin);
		const state = historyState(entry, inherited, sender, userInput);
		if (entry.id !== undefined && entry.id !== "") {
			windows.set(entry.id, state);
		}
		return state;
	};
}
export function* reverseWindowEntries(
	entries: readonly EntryLike[],
	include?: EntrySearch,
	signal?: AbortSignal,
): Generator<WindowedEntry> {
	// Preserve parent-relative window labels without normalizing the whole branch.
	// ponytail: ancestry still scans metadata; a native window-aware iterator could remove that cost.
	const project = windowProjection();
	const windows = entries.map((entry) => {
		signal?.throwIfAborted();
		return { entry, state: project(entry) };
	});
	for (let index = windows.length - 1; index >= 0; index--) {
		signal?.throwIfAborted();
		const item = windows[index];
		if (item === undefined) {
			continue;
		}
		const label = entryLabel(item.entry, item.state);
		const parts = entryBodyParts(item.entry);
		if (
			parts === undefined ||
			(include !== undefined && !include(item.entry, item.state, label, parts))
		) {
			continue;
		}
		const windowed = windowedEntry(item.entry, item.state, label, parts);
		if (windowed !== undefined) {
			yield windowed;
		}
	}
}
function normalizeVisibleMessage(message: MessageLike) {
	const text = textOf(message);
	const media = journalMedia(message.content);
	return {
		message,
		text,
		content: message.role === "system" ? contentText(message.content) : text,
		failure: assistantFailure(message),
		media: mediaSummary(media),
	};
}

export type VisibilityTarget = {
	readonly projected: ProjectedEntry;
	readonly mediaId: string;
	normalized?: ReturnType<typeof normalizeVisibleMessage>[];
};

function matchesVisibleMessage(
	candidate: MessageLike | undefined,
	normalized: ReturnType<typeof normalizeVisibleMessage>,
): boolean {
	const visible = normalized.message;
	if (candidate === undefined || candidate.role !== visible.role) {
		return false;
	}
	if (
		candidate.role === "toolResult" &&
		(toolIdentity(candidate.toolName) !== toolIdentity(visible.toolName) ||
			candidate.namespace !== visible.namespace ||
			candidate.toolCallId !== visible.toolCallId ||
			(candidate.isError === true) !== (visible.isError === true))
	) {
		return false;
	}
	if (candidate.role === "bashExecution") {
		return candidate.command === visible.command && candidate.output === visible.output;
	}
	return (
		textOf(candidate) === normalized.text && assistantFailure(candidate) === normalized.failure
	);
}

function matchesVisibleBody(
	entry: EntryLike,
	sourceEntry: EntryLike,
	visible: ReturnType<typeof normalizeVisibleMessage>,
	content: unknown,
): boolean {
	switch (entry.type) {
		case "context_edit":
			return contentText(content) === visible.content;
		case "message":
			return matchesVisibleMessage(entry.message, visible);
		case "custom_message":
			return (
				visible.message.role === "custom" &&
				entry.customType === sourceEntry.customType &&
				(visible.message.customType ?? entry.customType) === entry.customType &&
				contentText(content) === visible.content
			);
		case "compaction":
		case "branch_summary":
			return (
				visible.message.role ===
					(entry.type === "compaction" ? "compactionSummary" : "branchSummary") &&
				(entry.summary ?? "") === (visible.message.summary ?? "") &&
				providerSummaryParts(entry.providerSummary).length === 0
			);
		case undefined:
		default:
			return false;
	}
}

export function matchesVisibleContent(entry: EntryLike, target: VisibilityTarget): boolean {
	const { sourceEntry, messages } = target.projected;
	if (entry.type !== "context_edit" && entry.type !== sourceEntry.type) {
		return false;
	}
	const origin = entryOrigin(sourceEntry);
	if (entry.type !== "context_edit" && !sameOrigin(entryOrigin(entry), origin)) {
		return false;
	}
	const content = entryContent(entry);
	const media = mediaSummary(journalMedia(content));
	target.normalized ??= messages.map(normalizeVisibleMessage);
	return target.normalized.some((visible) => {
		const projectedOrigin = messageOrigin(visible.message);
		if (projectedOrigin !== undefined && !sameOrigin(origin, projectedOrigin)) {
			return false;
		}
		// MIME summaries don't identify bytes. Only the projected version owns the visible media.
		if (media !== visible.media || (entry.id !== target.mediaId && media !== "")) {
			return false;
		}
		return matchesVisibleBody(entry, sourceEntry, visible, content);
	});
}
