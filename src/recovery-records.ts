import { isReminderType, OWNER_QUESTION_TOOL, type EntryLike } from "./contracts.ts";
import { boundedBlock, contentText, graphemes, imageSummary, imagesOf } from "./message-text.ts";
import type { Supersession } from "./recovery-coordination.ts";

export const MAX_RECOVERY_RECORD_CHARS = 4_000;
export type RecoveryRecord = {
	readonly id: string;
	readonly timestamp: string;
	readonly kind: "owner" | "delegated" | "coordination";
	readonly label: string;
	readonly text: string;
	readonly supersededBy?: Supersession | undefined;
	readonly maxChars?: number | undefined;
};
type RecordSource = {
	readonly kind: RecoveryRecord["kind"];
	readonly label: string;
	readonly content: unknown;
};
function ownerAnswer(entry: EntryLike, ownerQuestion: boolean): boolean {
	const message = entry.message;
	return (
		ownerQuestion &&
		entry.type === "message" &&
		message?.role === "toolResult" &&
		message.toolName === OWNER_QUESTION_TOOL &&
		message.namespace === undefined &&
		message.isError !== true
	);
}
type InputOrigin = {
	readonly delegated: boolean;
	readonly ownerQuestion: boolean;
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
	if (ownerAnswer(entry, origin.ownerQuestion)) {
		return {
			kind: "owner",
			label: "owner answer via ask_question",
			content: entry.message?.content,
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
function recordBody(source: RecordSource, id: string): string {
	const text = contentText(source.content).trim();
	const summary =
		source.label === "owner answer via ask_question"
			? ""
			: imageSummary(imagesOf(source.content));
	const body = [text, summary === "" ? "" : `${summary} — recover with history read id ${id}`]
		.filter((part) => part !== "")
		.join("\n");
	return body === "" ? "(non-text content; recover the entry from history)" : body;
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
		text: recordBody(source, id),
		...(coordinationSupersession === undefined
			? {}
			: { supersededBy: coordinationSupersession }),
	};
}
export function formatRecord(record: RecoveryRecord, limit: number): string {
	const effectiveLimit = record.maxChars === undefined ? limit : Math.min(limit, record.maxChars);
	return boundedBlock(
		`[${record.label} | ${record.timestamp} | entry ${record.id}]`,
		record.text,
		effectiveLimit,
	);
}
export function indexLine(record: RecoveryRecord): string {
	const header = formatRecord(record, 0);
	if (record.kind === "coordination") {
		return header;
	}
	const preview = record.text.replace(/\s+/g, " ").trim();
	const limit = 120;
	if (preview.length <= limit) {
		return `${header} ${preview}`;
	}
	const end = graphemes.segment(preview).containing(limit - 1)?.index ?? 0;
	return `${header} ${preview.slice(0, end)}…`;
}
