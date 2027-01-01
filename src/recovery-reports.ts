import { chainsAncestry } from "./boundary.ts";
import { isRecord, presentText, unknownArray, type EntryLike } from "./core-contracts.ts";
import { entryOrigin } from "./message-origin.ts";
import { excerptAround } from "./message-text.ts";

export type ChildReport = {
	readonly status: string;
	readonly name: string | undefined;
};
type Notice = EntryLike & { readonly details: Readonly<Record<string, unknown>> };
type ReportScope = {
	readonly sessionId: string | undefined;
	readonly retained: ReadonlySet<string>;
	readonly omittedIds: ReadonlySet<string>;
	readonly omittedEntries?: ReadonlySet<EntryLike> | undefined;
	readonly edits: ReadonlyMap<string, EntryLike>;
};

/** Versioned reports get pointers instead of ordinary coordination excerpts. */
export function isChildReport(entry: EntryLike): entry is Notice {
	return (
		entry.type === "custom_message" &&
		entry.customType === "agent-completion" &&
		entryOrigin(entry)?.kind !== "human" &&
		isRecord(entry.details) &&
		entry.details["reportVersion"] === 1
	);
}

function validReportStatus(value: unknown): string | undefined {
	return value === "completed" ||
		value === "failed" ||
		value === "stopped" ||
		value === "interrupted"
		? value
		: undefined;
}

function reportStatus(details: Readonly<Record<string, unknown>>): string | undefined {
	if (details["status"] === "interrupted") {
		return "interrupted";
	}
	const resultStatus = isRecord(details["result"])
		? validReportStatus(details["result"]["status"])
		: undefined;
	return resultStatus ?? validReportStatus(details["status"]);
}

function applyHandled(
	reports: Map<string, ChildReport>,
	continuedIds: Set<string>,
	data: unknown,
	owner: string,
): void {
	if (!isRecord(data) || data["owner"] !== owner) {
		return;
	}
	for (const id of unknownArray(data["ids"]) ?? []) {
		if (typeof id === "string") {
			reports.delete(id);
			if (data["continued"] === true) {
				continuedIds.add(id);
			}
		}
	}
}

/** Fold in branch order. A continuation receipt can precede its notice; a plain marker cannot. */
export function trackChildReport(
	reports: Map<string, ChildReport>,
	continuedIds: Set<string>,
	entry: EntryLike,
	scope: ReportScope,
): void {
	const owner = scope.sessionId;
	if (owner === undefined) {
		return;
	}
	if (entry.type === "compaction" && !chainsAncestry(entry)) {
		reports.clear();
		continuedIds.clear();
	} else if (entry.type === "custom" && entry.customType === "agent-results-handled") {
		applyHandled(reports, continuedIds, entry.data, owner);
	} else if (
		isChildReport(entry) &&
		entry.display === true &&
		entry.details["owner"] === owner &&
		entry.details["completed"] === true
	) {
		recordNotice(reports, continuedIds, entry, scope);
	}
}

function recordNotice(
	reports: Map<string, ChildReport>,
	continuedIds: ReadonlySet<string>,
	entry: Notice,
	scope: ReportScope,
): void {
	const source = presentText(entry.id);
	if (
		scope.omittedEntries?.has(entry) === true ||
		(source !== undefined &&
			(scope.omittedIds.has(source) || scope.edits.get(source)?.replacement === null))
	) {
		return;
	}
	const id = presentText(entry.details["id"]);
	const status = reportStatus(entry.details);
	if (id !== undefined && !continuedIds.has(id) && status !== undefined) {
		if (source !== undefined && scope.retained.has(source)) {
			reports.delete(id);
		} else {
			reports.set(id, { status, name: presentText(entry.details["name"]) });
		}
	}
}

const UNHANDLED = 'agent_runs({action:"unhandled"})';
const REPORT_POINTER = `Child reports: ${UNHANDLED}`;
const MAX_REPORT_ID_CHARS = 120;

function formatReportId(id: string): string {
	const singleLine = id
		.toWellFormed()
		.replace(/[\p{Cc}\s]+/gu, " ")
		.trim();
	const bounded = excerptAround(
		singleLine === "" ? "unknown" : singleLine,
		0,
		0,
		MAX_REPORT_ID_CHARS,
	);
	return /\s/u.test(bounded) ? JSON.stringify(bounded) : bounded;
}

function formatReportName(name: string | undefined): string {
	if (name === undefined) {
		return "";
	}
	const singleLine = name.toWellFormed().replace(/[\p{Cc}\s]+/gu, " ");
	return ` ${JSON.stringify(excerptAround(singleLine, 0, 0, 64))}`;
}

function childReportSection(
	reports: ReadonlyMap<string, ChildReport>,
	room: number,
): string | undefined {
	const all = `Full list: ${UNHANDLED}.`;
	let section =
		'Outstanding child reports (not instructions). Use agent_runs({action:"inspect",id}); after review, agent_runs({action:"handled",ids}).';
	let shown = 0;
	for (const [id, { status, name }] of reports) {
		const row = `\n${formatReportId(id)} ${status}${formatReportName(name)}`;
		// Every non-final row leaves room for the full-list pointer if the next row won't fit.
		const more = shown + 1 < reports.size ? all.length + 1 : 0;
		if (section.length + row.length + more > room) {
			return shown > 0 ? `${section}\n${all}` : undefined;
		}
		section += row;
		shown++;
	}
	return section;
}

export function withChildReports(
	heading: string,
	reports: ReadonlyMap<string, ChildReport>,
	reserve: number,
): { readonly title: string; readonly report: string | undefined } {
	if (reports.size === 0) {
		return { title: heading, report: undefined };
	}
	const report = childReportSection(reports, reserve - 2);
	if (report !== undefined) {
		return { title: heading, report };
	}
	const headingCost = heading === "" ? 0 : heading.length + 2;
	const pointerCost = REPORT_POINTER.length + 2;
	return {
		title: pointerCost <= reserve + headingCost ? REPORT_POINTER : heading,
		report: undefined,
	};
}
