import {
	isReminderType,
	MAX_RECOVERY_RECORD_CHARS,
	OWNER_QUESTION_REPLY_TYPE,
	PARENT_TASK_LABEL,
	presentText,
	type EntryLike,
	type MessageOrigin,
} from "./core-contracts.ts";
import { entryOrigin, originLabel } from "./message-origin.ts";
import { parseReplyBlock } from "./host.ts";
import {
	boundedBlock,
	codePointBoundary,
	contentText,
	excerpt,
	graphemes,
	journalMedia,
	mediaRecoveryLine,
	replyContent,
	skillInvocations,
} from "./message-text.ts";
import type { Supersession } from "./recovery-coordination.ts";

const INPUT_PREVIEW_CHARS = 120;
const MAX_HEADER_METADATA_CHARS = 80;
const MAX_HEADER_ID_CHARS = 120;
const MAX_HEADER_LABEL_CHARS = 400;

export function sanitizeHeaderField(
	value: string | undefined,
	fallback: string,
	maxChars: number,
): string {
	const singleLine = value
		?.toWellFormed()
		.replace(/[\p{Cc}\s]+/gu, " ")
		.trim();
	if (singleLine === undefined || singleLine === "") {
		return fallback;
	}
	if (singleLine.length <= maxChars) {
		return singleLine;
	}
	return singleLine.slice(0, codePointBoundary(singleLine, maxChars));
}

export function sanitizeFullId(value: string | undefined, fallback = "unknown"): string {
	const singleLine = value
		?.toWellFormed()
		.replace(/[\p{Cc}\s]+/gu, " ")
		.trim();
	return singleLine === undefined || singleLine === "" ? fallback : singleLine;
}

export type RecoveryRecord = {
	readonly id: string;
	readonly missingId?: boolean | undefined;
	readonly branchIndex?: number | undefined;
	readonly timestamp: string;
	readonly kind: "owner" | "delegated" | "coordination";
	readonly label: string;
	readonly text: string;
	readonly ownerText?: string | undefined;
	readonly quote?: string | readonly string[] | undefined;
	readonly supersededBy?: Supersession | undefined;
	readonly maxChars?: number | undefined;
};
type RecordSource = {
	readonly kind: RecoveryRecord["kind"];
	readonly label: string;
	readonly content: unknown;
};
type InputOrigin = {
	readonly delegated: boolean;
	readonly answer: string | undefined;
	readonly supersededBy?: Supersession | undefined;
};
function visibleCoordination(entry: EntryLike): boolean {
	return (
		entry.type === "custom_message" &&
		entry.display === true &&
		!isReminderType(entry.customType)
	);
}
function userRecordSource(
	content: unknown,
	sender: MessageOrigin | undefined,
	delegated: boolean,
): RecordSource {
	if (sender?.kind === "parent" || (sender === undefined && delegated)) {
		return {
			kind: "delegated",
			label:
				sender?.name === undefined
					? PARENT_TASK_LABEL
					: `${PARENT_TASK_LABEL} (${originLabel(sender)})`,
			content,
		};
	}
	return sender === undefined || sender.kind === "human"
		? { kind: "owner", label: "owner input", content }
		: { kind: "coordination", label: `${originLabel(sender)} coordination input`, content };
}
function recordSource(entry: EntryLike, origin: InputOrigin): RecordSource | undefined {
	if (origin.answer !== undefined) {
		return {
			kind: "owner",
			label: "owner answer via ask_question",
			content: origin.answer,
		};
	}
	const sender = entryOrigin(entry);
	if (entry.type === "message" && entry.message?.role === "user") {
		return userRecordSource(entry.message.content, sender, origin.delegated);
	}
	if (visibleCoordination(entry)) {
		if (sender?.kind === "human" && entry.customType !== OWNER_QUESTION_REPLY_TYPE) {
			return { kind: "owner", label: "owner input", content: entry.content };
		}
		if (sender !== undefined && sender.kind !== "human") {
			return {
				kind: "coordination",
				label: `${originLabel(sender)} coordination input`,
				content: entry.content,
			};
		}
		const customType = sanitizeHeaderField(
			entry.customType,
			"custom",
			MAX_HEADER_METADATA_CHARS,
		);
		return {
			kind: "coordination",
			label: `visible ${customType} coordination input (not direct owner input)`,
			content: entry.content,
		};
	}
	return;
}
function supersessionSuffix(supersededBy: Supersession): string {
	const byId = sanitizeHeaderField(supersededBy.byEntryId, "unknown", MAX_HEADER_ID_CHARS);
	return supersededBy.inRetainedTail
		? `; superseded by entry ${byId} in retained tail`
		: `; superseded by later entry ${byId}`;
}
function recordLabel(source: RecordSource, supersededBy: Supersession | undefined): string {
	return supersededBy === undefined
		? source.label
		: `${source.label}${supersessionSuffix(supersededBy)}`;
}
function joinedSkillText(
	raw: string,
	intro: string,
	skills: readonly ReturnType<typeof skillInvocations>[number][],
	separator: string,
	includeSkillPrefix: boolean,
): string {
	if (skills.length === 0) {
		return intro;
	}
	const parts = [intro];
	for (const { name, argsStart, end } of skills) {
		if (includeSkillPrefix) {
			parts.push(`/skill:${name}`);
		}
		parts.push(argsStart === end ? "\n\n" : separator, raw.slice(argsStart, end));
	}
	return parts.join("");
}
function callerText(
	raw: string,
	owner: boolean,
): Pick<RecoveryRecord, "text" | "ownerText" | "quote"> {
	const skills = skillInvocations(raw);
	const first = skills[0];
	// Keep a leading command outside the reply parser, as for a standalone invocation.
	const leading = first?.start === 0 && first.argsStart < first.end ? skills.shift() : undefined;
	const intro = raw.slice(leading?.argsStart ?? 0, skills[0]?.start);
	const displayReq = (separator: string) => joinedSkillText(raw, intro, skills, separator, true);
	// Preserve paragraph boundaries for selected replies. Never parse examples in the guide.
	const parsed = owner ? parseReplyBlock(displayReq("\n\n")) : null;
	const block = parsed === null ? { text: displayReq(" ") } : replyContent(parsed);
	const text = block.text.trim();
	let ownerText: string | undefined;
	if (owner) {
		if (skills.length === 0) {
			ownerText = text;
		} else {
			const authoredReq = (separator: string) =>
				joinedSkillText(raw, intro, skills, separator, false);
			const authoredParsed = parseReplyBlock(authoredReq("\n\n"));
			ownerText = (
				authoredParsed === null ? authoredReq(" ") : replyContent(authoredParsed).text
			).trim();
		}
	}
	return {
		...block,
		text: leading === undefined ? text : `/skill:${leading.name} ${text}`.trimEnd(),
		ownerText,
	};
}
function requestText(source: RecordSource): Pick<RecoveryRecord, "text" | "ownerText" | "quote"> {
	const raw = contentText(source.content);
	if (source.label !== "owner input" && source.kind !== "delegated") {
		const text = raw.trim();
		return { text, ownerText: source.kind === "owner" ? text : undefined };
	}
	return callerText(raw, source.label === "owner input");
}
function recordBody(
	source: RecordSource,
	id: string,
): Pick<RecoveryRecord, "text" | "ownerText" | "quote"> {
	const { text, ownerText, quote } = requestText(source);
	const summary =
		source.label === "owner answer via ask_question"
			? ""
			: mediaRecoveryLine(journalMedia(source.content), sanitizeFullId(id));
	const body = [text, summary].filter((part) => part !== "").join("\n");
	const empty =
		quote === undefined
			? "(non-text content; recover the entry from history)"
			: "(no reply text)";
	return {
		text: body === "" ? empty : body,
		ownerText: source.kind === "owner" ? (ownerText ?? text) : undefined,
		quote,
	};
}
export function recoveryRecord(
	entry: EntryLike,
	origin: InputOrigin & { readonly branchIndex?: number | undefined },
): RecoveryRecord | undefined {
	const source = recordSource(entry, origin);
	if (source === undefined) {
		return undefined;
	}
	const realId = presentText(entry.id);
	const id = realId ?? "unknown";
	const coordinationSupersession =
		source.kind === "coordination" ? origin.supersededBy : undefined;
	return {
		id,
		...(realId === undefined ? { missingId: true } : {}),
		...(origin.branchIndex === undefined ? {} : { branchIndex: origin.branchIndex }),
		timestamp: sanitizeHeaderField(entry.timestamp, "unknown time", MAX_HEADER_METADATA_CHARS),
		kind: source.kind,
		label: recordLabel(source, coordinationSupersession),
		...recordBody(source, id),
		...(coordinationSupersession === undefined
			? {}
			: { supersededBy: coordinationSupersession }),
	};
}
export function recordHeader(record: RecoveryRecord): string {
	const label = sanitizeHeaderField(record.label, "input", MAX_HEADER_LABEL_CHARS);
	const timestamp = sanitizeHeaderField(
		record.timestamp,
		"unknown time",
		MAX_HEADER_METADATA_CHARS,
	);
	const id = sanitizeHeaderField(record.id, "unknown", MAX_HEADER_ID_CHARS);
	return `[${label} | ${timestamp} | entry ${id}]`;
}
/** Charge the separator, complete header, newline, and a usable excerpt before admitting a record. */
export function previewCost(record: RecoveryRecord): number {
	return 2 + recordHeader(record).length + 1 + Math.min(INPUT_PREVIEW_CHARS, record.text.length);
}
const QUOTE_LABEL = "Quoted context only:";
/** The per-block limit at which the blocks fit the budget together; short blocks leave room to long ones. */
export function sharedLimit(lengths: readonly number[], budget: number): number {
	let remaining = budget;
	const ascending = lengths
		.map((length) => Math.min(length, MAX_RECOVERY_RECORD_CHARS))
		.toSorted((a, b) => a - b);
	for (const [index, length] of ascending.entries()) {
		const share = Math.floor(remaining / (ascending.length - index));
		if (length > share) {
			return share;
		}
		remaining -= length;
	}
	return MAX_RECOVERY_RECORD_CHARS;
}
/** Clip each passage independently so truncation never drops the number linking it to its reply. */
function quoteText(quotes: RecoveryRecord["quote"], room: number, clip: typeof excerpt): string {
	if (quotes === undefined || room <= 0) {
		return "";
	}
	if (typeof quotes === "string") {
		return clip(quotes, room);
	}
	const parts = quotes.map((quote, index) => ({ quote, label: `[${index + 1}] ` }));
	const available = room - parts.reduce((cost, { label }) => cost + label.length + 1, -1);
	if (available < quotes.length) {
		return "";
	}
	const limit = sharedLimit(
		quotes.map((quote) => quote.length),
		available,
	);
	return parts.map(({ quote, label }) => label + clip(quote, limit)).join("\n");
}
export function formatRecord(record: RecoveryRecord, limit: number): string {
	return boundedBlock(
		recordHeader(record),
		record.text,
		Math.min(limit, record.maxChars ?? MAX_RECOVERY_RECORD_CHARS),
	);
}
export function formatQuote(record: RecoveryRecord, input: string, limit: number): string {
	const cap = record.maxChars ?? MAX_RECOVERY_RECORD_CHARS;
	const prefix = `\n${QUOTE_LABEL}\n`;
	const room = Math.min(limit, cap - input.length) - prefix.length;
	const text = quoteText(record.quote, room, excerpt);
	return text === "" ? "" : prefix + text;
}
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
function preview(line: string, limit: number, tail = 0): string {
	if (line.length <= limit) {
		return line;
	}
	const parts = graphemes.segment(line);
	const end = parts.containing(limit - tail - 1)?.index ?? 0;
	const last = tail > 0 ? parts.containing(line.length - tail - 1) : undefined;
	const suffix = last === undefined ? "" : line.slice(last.index + last.segment.length);
	return `${line.slice(0, end)}…${suffix}`;
}
export type IndexLine = {
	readonly text: string;
	readonly more?: { readonly length: number; readonly render: (extra: number) => string };
};
export function indexLine(record: RecoveryRecord): IndexLine {
	const header = recordHeader(record);
	if (record.kind === "coordination") {
		return { text: header };
	}
	const line = oneLine(record.text);
	const input = preview(line, INPUT_PREVIEW_CHARS);
	const room = INPUT_PREVIEW_CHARS - input.length - QUOTE_LABEL.length - 2;
	const context = quoteText(record.quote, room, (text, cap) =>
		preview(oneLine(text), cap),
	).replaceAll("\n", " ");
	const quote = context === "" ? "" : ` ${QUOTE_LABEL} ${context}`;
	const text = `${header} ${input}${quote}`;
	const length = Math.min(line.length - input.length, MAX_RECOVERY_RECORD_CHARS - text.length);
	if (length <= 0) {
		return { text };
	}
	return {
		text,
		more: {
			length,
			render(extra) {
				const size = input.length + Math.min(length, extra);
				// Preserve the original prefix, then split longer excerpts evenly around the gap.
				const tail = Math.min(size - input.length, Math.floor(size / 2));
				return `${header} ${preview(line, size, tail)}${quote}`;
			},
		},
	};
}
