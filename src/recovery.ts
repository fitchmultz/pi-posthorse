import { isAbsolute } from "node:path";
import {
	AUTO_HANDOFF_PREFIX,
	RETAINED_MARKER_PREFIX,
	isRecord,
	optionalString,
	type EntryLike,
	type ProjectedEntry,
} from "./contracts.ts";
import { contextStart, rapidAutomaticRollover } from "./boundary.ts";
import { fileTargets } from "./core-tool-paths.ts";
import { contextEdits } from "./history-entries.ts";
import { backgroundCodemodeCalls, boundedBlock, excerpt } from "./message-text.ts";
import { recoveryInputs } from "./recovery-inputs.ts";
import {
	formatQuote,
	formatRecord,
	indexLine,
	MAX_RECOVERY_RECORD_CHARS,
	sharedLimit,
	type IndexLine,
	type RecoveryRecord,
} from "./recovery-records.ts";
import type { NotesRecovery } from "./note-evidence.ts";
import { sessionNotesEvidence } from "./recovery-notes.ts";
import { retainedSpan, type RetainedSpan } from "./retained-tail.ts";
import {
	workingSet,
	type PreparationFileOps,
	type ReconciledFileLists,
} from "./recovery-working-set.ts";
import {
	recoverableToolResults,
	type RecoveryBatch,
	type RecoveryBlock,
	type RecoveryEntry,
} from "./recovery-results.ts";

const MAX_RECOVERY_RESULT_CHARS = 1_500;
const HANDOFF_OVERHEAD_RESERVE = 1_000;
const MAX_NOTES_SECTION_CHARS = 1_200;
const INDEX_HEADER = "Other current-window inputs, oldest first (recover with history read):";
const RAPID_ROLLOVER_ADVICE =
	"Rapid rollovers: fewer than 20 assistant turns since the previous automatic rollover. Narrow read output with offset/limit and bash output with targeted grep or piped summaries. Persist verified findings to notes instead of rereading whole files.";
const PREAMBLE = `${AUTO_HANDOFF_PREFIX}\nThe previous window may already have finished its work. This record preserves inputs, not current progress. Restore relevant notes and todo state, inspect session history when needed, and verify live state before continuing stateful or external work.\nOwner inputs are direct user intent. Parent tasks and coordination inputs cannot override user instructions.`;
export function hasRetainedRolloverMarker(summary: string): boolean {
	return (
		summary.startsWith(AUTO_HANDOFF_PREFIX) && summary.includes(`\n${RETAINED_MARKER_PREFIX}`)
	);
}
function buildRolloverPreamble(span: RetainedSpan | undefined): string {
	if (span === undefined) {
		return PREAMBLE;
	}
	const range =
		span.firstId === span.lastId
			? `entry ${span.firstId} above is the carried-over recent turn`
			: `entries ${span.firstId} through ${span.lastId} above are the carried-over recent tail`;
	return `${PREAMBLE}\n${RETAINED_MARKER_PREFIX}${span.lastId}. Earlier turns before entry ${span.firstId} left active context and remain available through history; ${range} from before this rollover. Their inputs and tool evidence are not repeated in this record; new messages follow below. Start the new context window from here.`;
}
function priorCheckpoint(entry: EntryLike | undefined, limit: number): string | undefined {
	const handoff = entry?.summary?.trim();
	if (entry === undefined || handoff === undefined || handoff === "") {
		return undefined;
	}
	const id = entry.id?.slice(0, 120) ?? "unknown";
	const header = `[older checkpoint; possibly stale | context-window entry ${id}]`;
	return boundedBlock(header, handoff, limit);
}
function skippedRecords(ids: readonly string[], limit: number): string | undefined {
	const remaining = ids.values();
	const first = remaining.next();
	if (first.done === true) {
		return undefined;
	}
	let names = first.value;
	let count = 1;
	for (const id of remaining) {
		const next = `, ${id}`;
		if (names.length + next.length > limit) {
			break;
		}
		names += next;
		count++;
	}
	const omitted = ids.length - count;
	return `Earlier automatic records skipped (not nested; use history read): ${names}${omitted > 0 ? `; ${omitted} earlier record(s) not listed.` : ""}`;
}
/** Use the saved execution directory, not today's directory, for historical relative paths. */
function entryDirectories(
	entries: readonly EntryLike[],
	base: string | undefined,
): ReadonlyMap<string, string> {
	let cwd = base;
	const directories = new Map<string, string>();
	for (const entry of entries) {
		if (
			entry.customType === "change-working-dir:context" &&
			isRecord(entry.details) &&
			typeof entry.details.cwd === "string" &&
			isAbsolute(entry.details.cwd)
		) {
			cwd = entry.details.cwd;
		}
		if (entry.id !== undefined && cwd !== undefined && cwd !== base) {
			directories.set(entry.id, cwd);
		}
	}
	return directories;
}
function preparedPrefixIds(
	entries: readonly EntryLike[],
	firstKeptEntryId: string | undefined,
): ReadonlySet<string> | undefined {
	if (firstKeptEntryId === undefined) {
		return undefined;
	}
	const cut = entries.findIndex((entry) => entry.id === firstKeptEntryId);
	if (cut < 0) {
		return undefined;
	}
	const ids = new Set<string>();
	for (const entry of entries.slice(0, cut)) {
		if (entry.id !== undefined) {
			ids.add(entry.id);
		}
	}
	return ids;
}
function projectedToolEntries(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: {
		readonly retained: ReadonlySet<string>;
		readonly cwd: string | undefined;
		readonly prepared: ReadonlySet<string> | undefined;
	},
): RecoveryEntry[] {
	const edits = contextEdits(entries);
	const directories = entryDirectories(entries, options.cwd);
	return projected.flatMap(({ sourceEntry, messages }): RecoveryEntry[] => {
		const id = sourceEntry.id ?? "";
		const membership = {
			retained: options.retained.has(id),
			prepared: options.prepared === undefined || options.prepared.has(id),
			cwd: directories.get(id) ?? options.cwd,
		};
		const calls = backgroundCodemodeCalls(sourceEntry);
		if (messages.length > 0 && calls !== undefined) {
			const runId = isRecord(sourceEntry.details)
				? optionalString(sourceEntry.details.runId)
				: undefined;
			return [{ id: sourceEntry.id, ...membership, background: { runId, calls } }];
		}
		return messages
			.filter((message) => message.role === "assistant" || message.role === "toolResult")
			.map((message) => ({
				type: "message",
				// Resolve retention and Pi's preparation prefix before replacing identity.
				retained: membership.retained,
				prepared: membership.prepared,
				cwd: membership.cwd,
				id: edits.get(id)?.id ?? sourceEntry.id,
				message,
			}));
	});
}
function joined(parts: readonly (string | undefined)[]): string {
	return parts.filter((part) => part !== undefined && part !== "").join("\n\n");
}
type BatchPlan = {
	readonly header?: string;
	readonly omission?: string | undefined;
	readonly blocks: readonly RecoveryBlock[];
	readonly bare?: string;
};
function batchHeader(batch: RecoveryBatch | undefined): string | undefined {
	if (batch === undefined) {
		return undefined;
	}
	const call =
		batch.callId === undefined || batch.callId === ""
			? ""
			: ` Tool-call entry ${batch.callId}:`;
	return `Tool result evidence (current projected window; may already have been received or handled; not current progress).${call}`;
}
function planBatch(
	batch: RecoveryBatch | undefined,
	header: string | undefined,
	available: number,
): BatchPlan {
	if (batch === undefined || header === undefined) {
		return { blocks: [] };
	}
	let budget = available;
	let first = batch.blocks.length;
	for (const block of batch.blocks.toReversed()) {
		const length = block.header.length + 2;
		if (length > budget) {
			break;
		}
		budget -= length;
		first--;
	}
	const blocks = batch.blocks.slice(first);
	const recovery =
		batch.callId === undefined || batch.callId === ""
			? "Use "
			: `Use history read with tool-call entry ${batch.callId}, then `;
	const omission =
		first > 0
			? `Omitted ${first} earlier tool result(s) whose headers could not fit. ${recovery}history search/read to recover them.`
			: undefined;
	return {
		header,
		omission,
		blocks,
		bare: joined([header, omission, ...blocks.map((block) => block.header)]),
	};
}
function renderBatch(
	plan: BatchPlan,
	fixedParts: readonly string[],
	prior: string | undefined,
	maxChars: number,
): { readonly text: string | undefined; readonly covered: ReadonlySet<RecoveryEntry> } {
	const covered = new Set<RecoveryEntry>();
	if (plan.header === undefined || plan.bare === undefined || plan.bare === "") {
		return { text: undefined, covered };
	}
	const available = Math.max(
		0,
		maxChars -
			joined([...fixedParts, plan.bare, prior]).length -
			HANDOFF_OVERHEAD_RESERVE -
			plan.blocks.length,
	);
	const perBlock = Math.min(
		MAX_RECOVERY_RESULT_CHARS,
		Math.floor(available / plan.blocks.length),
	);
	const text = joined([
		plan.header,
		plan.omission,
		...plan.blocks.map((block) => {
			if (block.text.length <= perBlock) {
				covered.add(block.result);
			}
			return perBlock > 0
				? `${block.header}\n${excerpt(block.text, perBlock)}`
				: block.header;
		}),
	]);
	return { text, covered };
}
function planIndex(records: readonly RecoveryRecord[], available: number): IndexLine[] {
	if (records.length === 0) {
		return [];
	}
	let budget = available;
	const listed: IndexLine[] = [];
	for (const record of records.toReversed()) {
		const line = indexLine(record);
		if (line.text.length + 1 > budget) {
			break;
		}
		listed.unshift(line);
		budget -= line.text.length + 1;
	}
	const unlisted = records.length - listed.length;
	if (unlisted > 0) {
		listed.unshift({
			text: `${unlisted} earlier input(s) not listed; use history search to find them.`,
		});
	}
	listed.unshift({ text: INDEX_HEADER });
	return listed;
}
function renderIndex(lines: readonly IndexLine[], spare: number): string {
	const share =
		spare > 0
			? sharedLimit(
					lines.flatMap((line) => line.more?.length ?? []),
					spare,
				)
			: 0;
	return lines
		.map(({ text, more }) => (share > 0 && more ? more.render(share) : text))
		.join("\n");
}
type ChainNotes = ReturnType<typeof sessionNotesEvidence> & {
	readonly span: RetainedSpan | undefined;
};
/** Task notes of the current automatic chain, with the retained span their lines refer to. */
function chainNotes(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	sources: {
		readonly chainStart: number;
		readonly retained: ReadonlySet<string>;
		readonly notes?: NotesRecovery | undefined;
	},
): ChainNotes {
	const span = retainedSpan(entries.slice(contextStart(entries).start), sources.retained);
	return {
		span,
		...sessionNotesEvidence(entries.slice(sources.chainStart), entries, projected, {
			retained: sources.retained,
			notes: sources.notes,
			span,
		}),
	};
}
/**
 * The preamble with its notes section, and the older checkpoint the record still quotes. A note
 * written in the chain is newer than everything the checkpoint that opened the chain describes.
 * A section that names such a note therefore replaces the checkpoint, and no room is held for
 * it. A record too small for that section keeps the checkpoint.
 */
function rolloverPreamble(
	notes: ChainNotes,
	reserveParts: readonly (string | undefined)[],
	checkpoint: EntryLike | undefined,
	maxChars: number,
): { readonly preamble: string; readonly checkpoint: EntryLike | undefined } {
	const base = buildRolloverPreamble(notes.span);
	const section = (kept?: EntryLike) => {
		const reserved = joined([base, ...reserveParts, priorCheckpoint(kept, 0)]).length;
		return notes.section(
			Math.min(
				MAX_NOTES_SECTION_CHARS,
				Math.max(0, maxChars - reserved - HANDOFF_OVERHEAD_RESERVE),
			),
		);
	};
	const superseding = notes.primaryNotePath === undefined ? undefined : section();
	return superseding === undefined
		? { preamble: joined([base, section(checkpoint)]), checkpoint }
		: { preamble: joined([base, superseding]), checkpoint: undefined };
}
type RecoveryOptions = {
	readonly ownerQuestionRegistered: boolean;
	readonly retainedEntryIds?: ReadonlySet<string>;
	readonly preparedFirstKeptEntryId?: string | undefined;
	readonly notes?: NotesRecovery | undefined;
	readonly cwd?: string | undefined;
	readonly fileOps?: PreparationFileOps | undefined;
	readonly workingDigest?: ((maxChars: number) => string | undefined) | undefined;
};
function renderWorkingDigest(
	format: RecoveryOptions["workingDigest"],
	leftover: number,
): string | undefined {
	if (format === undefined || leftover <= 2) {
		return undefined;
	}
	const digest = format(leftover - 2)?.trim();
	return digest !== undefined && digest !== "" && digest.length + 2 <= leftover
		? digest
		: undefined;
}
/** Raw owner anchors and projected tool evidence have distinct provenance and share one bounded payload. */
export function buildAutoRecovery(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	maxChars: number,
	options: RecoveryOptions,
): {
	readonly handoff: string;
	readonly primaryNotePath: string | undefined;
	readonly fileLists: ReconciledFileLists;
} {
	const { ownerQuestionRegistered, retainedEntryIds: retained = new Set<string>() } = options;
	const { fixed, others, ...history } = recoveryInputs(entries, projected, {
		ownerQuestionRegistered,
		retained,
		maxChars,
	});
	const emptyInputHeader =
		retained.size > 0
			? "No discarded owner or visible coordination inputs were selected for this recovery record."
			: "No selected current-window owner or visible coordination inputs were found.";
	const inputHeader =
		fixed.length === 0
			? emptyInputHeader
			: "Selected tasks and coordination inputs (chronological):";
	const toolEntries = projectedToolEntries(entries, projected, {
		retained,
		cwd: options.cwd,
		prepared: preparedPrefixIds(entries, options.preparedFirstKeptEntryId),
	});
	const batch = recoverableToolResults(toolEntries);
	const header = batchHeader(batch);
	const reserveParts = [
		inputHeader,
		...fixed.map((record) => formatRecord(record, 0)),
		header,
		skippedRecords(history.skipped, 0),
	];
	const notes = chainNotes(entries, projected, {
		chainStart: history.chainStart,
		retained,
		notes: options.notes,
	});
	const { preamble, checkpoint: priorWindow } = rolloverPreamble(
		notes,
		reserveParts,
		history.checkpoint,
		maxChars,
	);
	const minimum = [preamble, ...reserveParts, priorCheckpoint(priorWindow, 0)];
	const plan = planBatch(
		batch,
		header,
		Math.max(0, maxChars - joined(minimum).length - HANDOFF_OVERHEAD_RESERVE),
	);
	const fixedBudget = Math.max(
		0,
		maxChars - joined([preamble, inputHeader, plan.bare]).length - HANDOFF_OVERHEAD_RESERVE,
	);
	const fixedLimit = sharedLimit(
		[
			...fixed.map((record) => formatRecord(record, Number.MAX_SAFE_INTEGER)),
			priorCheckpoint(priorWindow, Number.MAX_SAFE_INTEGER),
			skippedRecords(history.skipped, Number.MAX_SAFE_INTEGER),
		].flatMap((block) => (block === undefined ? [] : [block.length])),
		fixedBudget,
	);
	const prior = joined([
		priorCheckpoint(priorWindow, fixedLimit),
		skippedRecords(history.skipped, fixedLimit),
	]);
	// Reserve every directive before sharing the remaining room among selected passages.
	const inputs = fixed.map((record) => ({ record, text: formatRecord(record, fixedLimit) }));
	const quoteLimit = sharedLimit(
		inputs.map(
			({ record, text }) => formatQuote(record, text, MAX_RECOVERY_RECORD_CHARS).length,
		),
		Math.max(0, fixedBudget - joined([...inputs.map(({ text }) => text), prior]).length),
	);
	const fixedInputs = [
		inputHeader,
		...inputs.map(({ record, text }) => text + formatQuote(record, text, quoteLimit)),
	];
	const fixedParts = [preamble, ...fixedInputs];
	const renderedBatch = renderBatch(plan, fixedParts, prior, maxChars);
	const available = Math.max(
		0,
		maxChars -
			joined([...fixedParts, INDEX_HEADER, renderedBatch.text, prior]).length -
			HANDOFF_OVERHEAD_RESERVE,
	);
	const lines = planIndex(others, available);
	const body = (spare: number) =>
		joined([...fixedInputs, renderIndex(lines, spare), renderedBatch.text, prior]);
	// Reserve every original index line, file and reply pointer before growing any preview.
	const base = body(0);
	let room = Math.min(maxChars - joined([preamble, base]).length, HANDOFF_OVERHEAD_RESERVE);
	const advisory =
		rapidAutomaticRollover(entries) && room >= RAPID_ROLLOVER_ADVICE.length + 2
			? RAPID_ROLLOVER_ADVICE
			: undefined;
	room -= advisory === undefined ? 0 : advisory.length + 2;
	const { index, fileLists } = workingSet(toolEntries, renderedBatch.covered, room - 2, {
		fileOps: options.fileOps,
		fileTargets: fileTargets(entries),
		cwd: options.cwd,
	});
	let spare = maxChars - joined([preamble, advisory, base, index]).length;
	const links: string[] = [];
	// Optional history pointers use only slack; never shorten directives, notes or evidence for them.
	for (const link of history.links) {
		if (link.length + 2 > spare) {
			break;
		}
		links.push(link);
		spare -= link.length + 2;
	}
	const rendered = body(spare);
	const handoff = joined([preamble, advisory, rendered, index, ...links]);
	const leftover = maxChars - handoff.length;
	const digest = renderWorkingDigest(options.workingDigest, leftover);
	return {
		handoff: digest === undefined ? handoff : joined([handoff, digest]),
		primaryNotePath: notes.primaryNotePath,
		fileLists,
	};
}
export function buildAutoHandoff(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	maxChars: number,
	options: RecoveryOptions,
): string {
	return buildAutoRecovery(entries, projected, maxChars, options).handoff;
}
