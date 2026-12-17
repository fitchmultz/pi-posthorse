import { isReminderType, type EntryLike } from "./contracts.ts";
import { parseReplyBlock } from "./host.ts";
import {
	boundedBlock,
	contentText,
	excerpt,
	graphemes,
	imageSummary,
	imagesOf,
} from "./message-text.ts";
import type { Supersession } from "./recovery-coordination.ts";

export const MAX_RECOVERY_RECORD_CHARS = 4_000;
export type RecoveryRecord = {
	readonly id: string;
	readonly timestamp: string;
	readonly kind: "owner" | "delegated" | "coordination";
	readonly label: string;
	readonly text: string;
	readonly quote?: string | undefined;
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
function recordSource(entry: EntryLike, origin: InputOrigin): RecordSource | undefined {
	if (entry.type === "message" && entry.message?.role === "user") {
		// Carry selection counts header characters. Equal-length labels keep the cutoff unchanged.
		return origin.delegated
			? { kind: "delegated", label: "parent task", content: entry.message.content }
			: { kind: "owner", label: "owner input", content: entry.message.content };
	}
	if (origin.answer !== undefined) {
		return {
			kind: "owner",
			label: "owner answer via ask_question",
			content: origin.answer,
		};
	}
	if (visibleCoordination(entry)) {
		return {
			kind: "coordination",
			label: `visible ${(entry.customType ?? "custom").slice(0, 80)} coordination input (not direct owner input)`,
			content: entry.content,
		};
	}
	return;
}
function supersessionSuffix(supersededBy: Supersession): string {
	return supersededBy.inRetainedTail
		? `; superseded by entry ${supersededBy.byEntryId} in retained tail`
		: `; superseded by later entry ${supersededBy.byEntryId}`;
}
function recordLabel(source: RecordSource, supersededBy: Supersession | undefined): string {
	return supersededBy === undefined
		? source.label
		: `${source.label}${supersessionSuffix(supersededBy)}`;
}
function recordBody(source: RecordSource, id: string): Pick<RecoveryRecord, "text" | "quote"> {
	const raw = contentText(source.content);
	const block = source.label === "owner input" ? parseReplyBlock(raw) : null;
	const text = (block?.reply ?? raw).trim();
	const summary =
		source.label === "owner answer via ask_question"
			? ""
			: imageSummary(imagesOf(source.content));
	const body = [text, summary === "" ? "" : `${summary} — recover with history read id ${id}`]
		.filter((part) => part !== "")
		.join("\n");
	if (block !== null) {
		return { text: body === "" ? "(no reply text)" : body, quote: block.quote };
	}
	return { text: body === "" ? "(non-text content; recover the entry from history)" : body };
}
export function recoveryRecord(entry: EntryLike, origin: InputOrigin): RecoveryRecord | undefined {
	const source = recordSource(entry, origin);
	if (source === undefined) {
		return undefined;
	}
	const id = entry.id?.slice(0, 120) ?? "unknown";
	const coordinationSupersession =
		source.kind === "coordination" ? origin.supersededBy : undefined;
	return {
		id,
		timestamp: entry.timestamp?.slice(0, 80) ?? "unknown time",
		kind: source.kind,
		label: recordLabel(source, coordinationSupersession),
		...recordBody(source, id),
		...(coordinationSupersession === undefined
			? {}
			: { supersededBy: coordinationSupersession }),
	};
}
function recordHeader(record: RecoveryRecord): string {
	return `[${record.label} | ${record.timestamp} | entry ${record.id}]`;
}
/** Quoted context must not displace earlier directives from the carry budget. */
export function inputLength(record: RecoveryRecord): number {
	return recordHeader(record).length + 1 + record.text.length;
}
const QUOTE_LABEL = "Quoted context only:";
export function formatRecord(record: RecoveryRecord, limit: number): string {
	const effectiveLimit = Math.min(limit, record.maxChars ?? limit);
	const input = boundedBlock(recordHeader(record), record.text, effectiveLimit);
	const room = effectiveLimit - input.length - QUOTE_LABEL.length - 2;
	return record.quote === undefined || room <= 0
		? input
		: `${input}\n${QUOTE_LABEL}\n${excerpt(record.quote, room)}`;
}
export function indexLine(record: RecoveryRecord): string {
	const header = recordHeader(record);
	if (record.kind === "coordination") {
		return header;
	}
	const input = record.text.replace(/\s+/g, " ").trim();
	const limit = 120;
	const preview =
		record.quote !== undefined && input.length + QUOTE_LABEL.length + 2 < limit
			? `${input} ${QUOTE_LABEL} ${record.quote.replace(/\s+/g, " ").trim()}`
			: input;
	if (preview.length <= limit) {
		return `${header} ${preview}`;
	}
	const end = graphemes.segment(preview).containing(limit - 1)?.index ?? 0;
	return `${header} ${preview.slice(0, end)}…`;
}
