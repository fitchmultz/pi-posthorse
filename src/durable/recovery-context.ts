import type { EntryRecord } from "@earendil-works/pi-durable";
import { formatCount, isRecord, optionalString, unknownArray } from "../core-contracts.ts";
import { bareToolName, verifiedNoteOperations } from "../note-tool-effects.ts";
import { codePointBoundary } from "../text-boundaries.ts";
import type { DurableMessage } from "./types.ts";

const WORKING_SET_HEADER = "Working set (compacted window; verify live state if modified):";
const OUTCOMES_HEADER = "Recent tool outcomes (compacted window; verify live state):";
const MAX_TARGET_CHARS = 64;
const MAX_EXCERPT_CHARS = 220;
const MAX_NOTABLE_OUTCOMES = 4;

const FILE_TOOLS = new Set(["read", "edit", "write", "apply_patch", "replace_text", "write_files"]);
const QUIET_OUTCOME_TOOLS = new Set([...FILE_TOOLS, "notes", "get_context_remaining", "history"]);
const INCOMPLETE_STOPS = new Set(["error", "aborted", "deferred"]);

type ToolCallMeta = {
	readonly name: string;
	readonly arguments: unknown;
};

type FileTouch = {
	displayPath: string;
	read: boolean;
	edited: boolean;
	order: number;
};

type OutcomeCandidate = {
	readonly priority: 0 | 1 | 2 | 3;
	readonly order: number;
	readonly line: string;
};

type DurableRichContext = {
	readonly scopeLine: string | undefined;
	readonly hasFiles: boolean;
	readonly hasOutcomes: boolean;
	readonly packWorkingSet: (maxChars: number) => string | undefined;
	readonly packErrorOutcomes: (maxChars: number) => string | undefined;
	readonly packToolOutcomes: (maxChars: number) => string | undefined;
	readonly touchedFiles: number;
	readonly editedFiles: number;
	readonly toolCalls: number;
	readonly toolErrors: number;
};

function clipInline(text: string, maxChars: number): string {
	const normalized = text.replaceAll(/\s+/gu, " ").trim();
	if (normalized.length <= maxChars) {
		return normalized;
	}
	if (maxChars <= 0) {
		return "";
	}
	const marker = " … ";
	if (maxChars <= marker.length) {
		return normalized.slice(0, codePointBoundary(normalized, maxChars));
	}
	const budget = maxChars - marker.length;
	const head = Math.ceil(budget / 2);
	const tail = budget - head;
	const headEnd = codePointBoundary(normalized, head);
	let tailStart = normalized.length - tail;
	if (tailStart < normalized.length && codePointBoundary(normalized, tailStart) < tailStart) {
		tailStart += 1;
	}
	return `${normalized.slice(0, headEnd)}${marker}${normalized.slice(tailStart)}`;
}

function clipOutcomeLine(line: string, maxChars: number): string {
	if (maxChars <= 0) {
		return "";
	}
	if (line.length <= maxChars) {
		return line;
	}
	const ellipsis = "…";
	if (maxChars <= ellipsis.length) {
		return line.slice(0, codePointBoundary(line, maxChars));
	}
	const cut = codePointBoundary(line, maxChars - ellipsis.length);
	return cut <= 0 ? "" : `${line.slice(0, cut)}${ellipsis}`;
}

function resultText(content: readonly unknown[]): string {
	return content
		.flatMap((part) =>
			isRecord(part) && part["type"] === "text" && typeof part["text"] === "string"
				? [part["text"]]
				: [],
		)
		.join("\n")
		.trim();
}

function extractAssistantToolCalls(
	message: Extract<DurableMessage, { role: "assistant" }>,
): Map<string, ToolCallMeta> {
	const calls = new Map<string, ToolCallMeta>();
	if (unknownArray(message.content) === undefined) {
		return calls;
	}
	for (const block of message.content) {
		if (block.type === "toolCall" && block.id !== "" && block.name !== "") {
			calls.set(block.id, { name: block.name, arguments: block.arguments });
		}
	}
	return calls;
}

function normalizeTouchPath(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "") {
		return "";
	}
	const driveMatch = /^[A-Za-z]:/u.exec(trimmed);
	const drive = driveMatch?.[0] ?? "";
	const isUnc = drive === "" && (/^\/\/[^/]/u.test(trimmed) || /^\\\\[^\\]/u.test(trimmed));
	const normalizedSeparators = drive !== "" || isUnc ? trimmed.replaceAll("\\", "/") : trimmed;
	let afterPrefix = normalizedSeparators;
	if (drive !== "") {
		afterPrefix = normalizedSeparators.slice(drive.length);
	} else if (isUnc) {
		afterPrefix = normalizedSeparators.slice(2);
	}
	const leadingSlash = !isUnc && afterPrefix.startsWith("/");
	const segments = afterPrefix.split("/").filter((part) => part !== "" && part !== ".");
	const joined = segments.join("/");
	if (isUnc) {
		return `//${joined}`;
	}
	if (leadingSlash) {
		return `${drive}/${joined}`;
	}
	if (joined !== "") {
		return `${drive}${joined}`;
	}
	return drive === "" ? "." : `${drive}.`;
}

function recordTouch(
	files: Map<string, FileTouch>,
	rawPath: string,
	edited: boolean,
	order: number,
): void {
	const key = normalizeTouchPath(rawPath);
	if (key === "") {
		return;
	}
	const existing = files.get(key);
	if (existing === undefined) {
		files.set(key, { displayPath: key, read: !edited, edited, order });
		return;
	}
	existing.read ||= !edited;
	existing.edited ||= edited;
	existing.order = order;
}

function parseNestedCallArgs(entry: Readonly<Record<string, unknown>>): unknown {
	if (entry["arguments"] !== undefined) {
		return entry["arguments"];
	}
	if (typeof entry["args"] === "string") {
		if (entry["args"].trim() === "") {
			return undefined;
		}
		try {
			return JSON.parse(entry["args"]);
		} catch {
			return undefined;
		}
	}
	return isRecord(entry["args"]) ? entry["args"] : undefined;
}

function recordNestedFileTouches(
	details: unknown,
	files: Map<string, FileTouch>,
	clock: { next: number },
): void {
	const nestedCalls = isRecord(details) ? unknownArray(details["calls"]) : undefined;
	if (nestedCalls === undefined) {
		return;
	}
	for (const entry of nestedCalls) {
		if (!isRecord(entry)) {
			continue;
		}
		if (
			entry["status"] === "error" ||
			entry["status"] === "cancelled" ||
			entry["status"] === "running" ||
			typeof entry["error"] === "string"
		) {
			continue;
		}
		const tool = bareToolName(optionalString(entry["name"]));
		if (!FILE_TOOLS.has(tool)) {
			continue;
		}
		const subjectPath = isRecord(entry["subject"])
			? optionalString(entry["subject"]["path"])
			: undefined;
		if (subjectPath !== undefined && subjectPath !== "") {
			recordTouch(files, subjectPath, tool !== "read", clock.next++);
			continue;
		}
		for (const op of verifiedNoteOperations(tool, parseNestedCallArgs(entry), {
			isError: false,
			details: entry["details"],
		})) {
			recordTouch(files, op.path, op.action !== "read", clock.next++);
		}
	}
}

function formatFileLine(file: FileTouch): string {
	const tags: string[] = [];
	if (file.read) {
		tags.push("read");
	}
	if (file.edited) {
		tags.push("edited");
	}
	const label = /[\r\n\t]/u.test(file.displayPath)
		? JSON.stringify(file.displayPath)
		: file.displayPath;
	return `- ${label} (${tags.join("; ")})`;
}

function packWorkingSet(
	files: ReadonlyMap<string, FileTouch>,
	maxChars: number,
): string | undefined {
	if (files.size === 0 || maxChars <= WORKING_SET_HEADER.length) {
		return undefined;
	}
	const recentFirst = [...files.values()].toSorted((left, right) => right.order - left.order);
	const candidates = recentFirst.map((file) => ({
		edited: file.edited,
		line: formatFileLine(file),
	}));
	const total = candidates.reduce(
		(sum, item) => sum + item.line.length + 1,
		WORKING_SET_HEADER.length,
	);
	const ordered =
		total <= maxChars
			? candidates
			: candidates.toSorted((left, right) => Number(right.edited) - Number(left.edited));
	const lines = [WORKING_SET_HEADER];
	let used = WORKING_SET_HEADER.length;
	for (const item of ordered) {
		if (used + item.line.length + 1 <= maxChars) {
			lines.push(item.line);
			used += item.line.length + 1;
		}
	}
	return lines.length > 1 ? lines.join("\n") : undefined;
}

function callTargetHint(args: unknown, subject?: unknown): string | undefined {
	for (const source of [subject, args]) {
		if (!isRecord(source)) {
			continue;
		}
		for (const key of ["command", "path", "pattern", "query", "url", "action", "op"]) {
			const value = optionalString(source[key]);
			if (value !== undefined && value.trim() !== "") {
				return clipInline(value, MAX_TARGET_CHARS);
			}
		}
	}
	return undefined;
}

function lastCompletedAssistantIndex(messages: readonly DurableMessage[]): number {
	let hasTrailingResult = false;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "toolResult") {
			hasTrailingResult = true;
		} else if (message?.role === "assistant") {
			const incomplete = INCOMPLETE_STOPS.has(message.stopReason);
			if (!incomplete || hasTrailingResult) {
				return index;
			}
		}
	}
	return -1;
}

function formatOutcomeLine(
	tag: string,
	toolName: string,
	target: string | undefined,
	excerpt: string,
): string {
	const suffix = target === undefined ? "" : ` (${target})`;
	return `- [${tag}] ${toolName}${suffix}: ${excerpt}`;
}

function collectNestedErrors(
	details: unknown,
	candidates: OutcomeCandidate[],
	clock: { next: number },
): number {
	const nestedCalls = isRecord(details) ? unknownArray(details["calls"]) : undefined;
	if (nestedCalls === undefined) {
		return 0;
	}
	let errors = 0;
	for (const entry of nestedCalls) {
		if (!isRecord(entry)) {
			continue;
		}
		const errorText = optionalString(entry["error"]);
		if (entry["status"] !== "error" && errorText === undefined) {
			continue;
		}
		errors += 1;
		const name = optionalString(entry["name"]) ?? "tool";
		const target = callTargetHint(parseNestedCallArgs(entry), entry["subject"]);
		const summary =
			errorText !== undefined && errorText.trim() !== ""
				? clipInline(errorText, MAX_EXCERPT_CHARS)
				: "failed";
		candidates.push({
			priority: 1,
			order: clock.next++,
			line: formatOutcomeLine("error", name, target, summary),
		});
	}
	return errors;
}

function packErrorTier(
	tier: readonly OutcomeCandidate[],
	kept: OutcomeCandidate[],
	used: number,
	maxChars: number,
): number {
	if (tier.length === 0) {
		return used;
	}
	let nextUsed = used;
	const beforeCount = kept.length;
	for (const item of tier) {
		if (nextUsed + item.line.length + 1 <= maxChars) {
			kept.push(item);
			nextUsed += item.line.length + 1;
		}
	}
	if (kept.length === beforeCount && beforeCount === 0) {
		const first = tier[0];
		const availableLineChars = maxChars - nextUsed - 1;
		if (first !== undefined && availableLineChars > 0) {
			const clipped = clipOutcomeLine(first.line, availableLineChars);
			if (clipped !== "") {
				kept.push({ ...first, line: clipped });
				nextUsed += clipped.length + 1;
			}
		}
	}
	return nextUsed;
}

function packOutcomes(
	candidates: readonly OutcomeCandidate[],
	maxChars: number,
): string | undefined {
	if (candidates.length === 0 || maxChars <= OUTCOMES_HEADER.length) {
		return undefined;
	}
	const pendingErrors = candidates.filter((item) => item.priority === 0);
	const completedErrors = candidates
		.filter((item) => item.priority === 1)
		.toSorted((left, right) => right.order - left.order);
	const pendingNonErrors = candidates.filter((item) => item.priority === 2);
	const notable = candidates
		.filter((item) => item.priority === 3)
		.toSorted((left, right) => right.order - left.order);
	const kept: OutcomeCandidate[] = [];
	let used = OUTCOMES_HEADER.length;
	used = packErrorTier(pendingErrors, kept, used, maxChars);
	used = packErrorTier(completedErrors, kept, used, maxChars);
	let keptNotable = 0;
	for (const item of [...pendingNonErrors, ...notable]) {
		if (item.priority === 3 && keptNotable >= MAX_NOTABLE_OUTCOMES) {
			continue;
		}
		if (used + item.line.length + 1 <= maxChars) {
			kept.push(item);
			used += item.line.length + 1;
			if (item.priority === 3) {
				keptNotable += 1;
			}
		}
	}
	if (kept.length === 0) {
		return undefined;
	}
	kept.sort((left, right) => left.order - right.order);
	return [OUTCOMES_HEADER, ...kept.map((item) => item.line)].join("\n");
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
	return `${formatCount(count)} ${count === 1 ? singular : pluralWord}`;
}

function entrySpanLabel(entries: readonly EntryRecord[]): string | undefined {
	const first = entries[0]?.id;
	const last = entries.at(-1)?.id;
	if (first === undefined || last === undefined) {
		return undefined;
	}
	return first === last ? `entry #${first}` : `entries #${first}–#${last}`;
}

function formatCompactedScope(
	entries: readonly EntryRecord[],
	stats: {
		readonly ownerInputs: number;
		readonly toolCalls: number;
		readonly toolErrors: number;
		readonly touchedFiles: number;
		readonly editedFiles: number;
	},
): string | undefined {
	const parts: string[] = [];
	if (entries.length > 0) {
		const span = entrySpanLabel(entries);
		const countText = plural(entries.length, "entry", "entries");
		parts.push(span === undefined ? countText : `${span} (${countText})`);
	}
	if (stats.ownerInputs > 0) {
		parts.push(plural(stats.ownerInputs, "owner input"));
	}
	if (stats.toolCalls > 0) {
		const err = stats.toolErrors > 0 ? `, ${plural(stats.toolErrors, "error")}` : "";
		parts.push(`${plural(stats.toolCalls, "tool call")}${err}`);
	}
	if (stats.touchedFiles > 0) {
		const edited = stats.editedFiles > 0 ? `, ${formatCount(stats.editedFiles)} edited` : "";
		parts.push(`${plural(stats.touchedFiles, "file")} touched${edited}`);
	}
	return parts.length === 0 ? undefined : `Compacted window scope: ${parts.join("; ")}.`;
}

type ResultScanState = {
	calls: ReadonlyMap<string, ToolCallMeta>;
	readonly files: Map<string, FileTouch>;
	readonly outcomes: OutcomeCandidate[];
	readonly trailingStart: number;
	readonly touchClock: { next: number };
	readonly outcomeClock: { next: number };
	toolErrors: number;
};

function recordResultOutcome(
	name: string,
	bare: string,
	target: string | undefined,
	text: string,
	pending: boolean,
	isError: boolean,
	state: ResultScanState,
): void {
	if (isError) {
		state.outcomes.push({
			priority: pending ? 0 : 1,
			order: state.outcomeClock.next++,
			line: formatOutcomeLine(
				pending ? "pending error" : "error",
				name,
				target,
				text === "" ? "(empty error)" : clipInline(text, MAX_EXCERPT_CHARS),
			),
		});
		return;
	}
	if (pending) {
		state.outcomes.push({
			priority: 2,
			order: state.outcomeClock.next++,
			line: formatOutcomeLine(
				"pending result",
				name,
				target,
				text === "" ? "(empty result)" : clipInline(text, MAX_EXCERPT_CHARS),
			),
		});
		return;
	}
	if (!QUIET_OUTCOME_TOOLS.has(bare) && text !== "") {
		state.outcomes.push({
			priority: 3,
			order: state.outcomeClock.next++,
			line: formatOutcomeLine("outcome", name, target, clipInline(text, MAX_EXCERPT_CHARS)),
		});
	}
}

function processToolResult(
	message: Extract<DurableMessage, { role: "toolResult" }>,
	index: number,
	state: ResultScanState,
): void {
	const call = state.calls.get(message.toolCallId);
	const name = call?.name ?? message.toolName;
	const bare = bareToolName(name);
	if (FILE_TOOLS.has(bare)) {
		for (const op of verifiedNoteOperations(bare, call?.arguments, {
			isError: message.isError,
			details: message.details,
		})) {
			recordTouch(state.files, op.path, op.action !== "read", state.touchClock.next++);
		}
	}
	recordNestedFileTouches(message.details, state.files, state.touchClock);
	const nestedErrorCount = collectNestedErrors(
		message.details,
		state.outcomes,
		state.outcomeClock,
	);
	state.toolErrors += nestedErrorCount;
	if (message.isError && nestedErrorCount === 0) {
		state.toolErrors += 1;
	}
	recordResultOutcome(
		name,
		bare,
		callTargetHint(call?.arguments),
		resultText(message.content),
		index > state.trailingStart,
		message.isError,
		state,
	);
}

export function analyzeDurableRichContext(
	messages: readonly DurableMessage[],
	entries: readonly EntryRecord[],
	ownerInputs: number,
): DurableRichContext {
	const state: ResultScanState = {
		calls: new Map<string, ToolCallMeta>(),
		files: new Map<string, FileTouch>(),
		outcomes: [],
		trailingStart: lastCompletedAssistantIndex(messages),
		touchClock: { next: 0 },
		outcomeClock: { next: 0 },
		toolErrors: 0,
	};
	let totalCalls = 0;
	let toolResults = 0;

	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role === "assistant") {
			const turnCalls = extractAssistantToolCalls(message);
			state.calls = turnCalls;
			totalCalls += turnCalls.size;
			continue;
		}
		if (message?.role !== "toolResult") {
			continue;
		}
		toolResults += 1;
		processToolResult(message, index, state);
	}

	const touchedFiles = state.files.size;
	const editedFiles = [...state.files.values()].filter((file) => file.edited).length;
	const toolCalls = Math.max(totalCalls, toolResults);
	return {
		scopeLine: formatCompactedScope(entries, {
			ownerInputs,
			toolCalls,
			toolErrors: state.toolErrors,
			touchedFiles,
			editedFiles,
		}),
		hasFiles: state.files.size > 0,
		hasOutcomes: state.outcomes.length > 0,
		packWorkingSet: (maxChars) => packWorkingSet(state.files, maxChars),
		packErrorOutcomes: (maxChars) =>
			packOutcomes(
				state.outcomes.filter((item) => item.priority <= 1),
				maxChars,
			),
		packToolOutcomes: (maxChars) => packOutcomes(state.outcomes, maxChars),
		touchedFiles,
		editedFiles,
		toolCalls,
		toolErrors: state.toolErrors,
	};
}
