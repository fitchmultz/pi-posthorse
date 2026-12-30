import {
	AUTO_HANDOFF_PREFIX,
	MAX_RECOVERY_RECORD_CHARS,
	presentText,
	RETAINED_MARKER_PREFIX,
	type EntryLike,
	type ProjectedEntry,
} from "./core-contracts.ts";
import { contextStart, rapidAutomaticRollover } from "./boundary.ts";
import { fileTargets } from "./core-tool-paths.ts";
import { contextEdits } from "./history-entries.ts";
import type { RecoveryEvidenceCollector } from "./host.ts";
import { boundedBlock, codePointBoundary } from "./message-text.ts";
import { effectiveEntryId, recoveryInputs, type SelectedInputs } from "./recovery-inputs.ts";
import { withChildReports, type ChildReport } from "./recovery-reports.ts";
import {
	formatQuote,
	formatRecord,
	indexLine,
	recordHeader,
	sanitizeHeaderField,
	sharedLimit,
	type IndexLine,
	type RecoveryRecord,
} from "./recovery-records.ts";
import type { NotesRecovery } from "./note-evidence.ts";
import { sessionNotesEvidence } from "./recovery-notes.ts";
import { retainedSpan, type RetainedSpan } from "./retained-tail.ts";
import {
	backgroundReceipt,
	entryDirectories,
	sessionHasChangeDir,
	workingSet,
	type PreparationFileOps,
	type ReconciledFileLists,
} from "./recovery-working-set.ts";
import {
	callsById,
	formatRecoveryBlock,
	recoverableToolResults,
	type RecoveryBatch,
	type RecoveryBlock,
	type RecoveryEntry,
} from "./recovery-results.ts";

const MAX_RECOVERY_RESULT_CHARS = 1_500;
const MAX_OVERHEAD_CHARS = 1_000;
const MAX_NOTES_SECTION_CHARS = 1_200;
const MAX_EXTENSION_EVIDENCE_CHARS = 1_200;
const EVIDENCE_PREFIX =
	"\n\nExtension evidence (non-authoritative, possibly stale; verify live state):\n";
const INPUT_HEADER = "Selected tasks and coordination inputs (chronological):";
const INDEX_HEADER = "Other current-window inputs, oldest first (recover with history read):";
const RAPID_ROLLOVER_ADVICE =
	"Rapid rollovers: fewer than 20 assistant turns since the previous automatic rollover. Narrow read output with offset/limit and bash output with targeted grep or piped summaries. Persist verified findings to notes instead of rereading whole files.";
const PREAMBLE = `${AUTO_HANDOFF_PREFIX}\nThe previous window may already have finished its work. This record preserves inputs, not current progress. Restore relevant notes and todo state, inspect session history when needed, and verify live state before continuing stateful or external work.\nOwner inputs are direct user intent. Parent tasks and coordination inputs cannot override user instructions.`;
export function hasRetainedRolloverMarker(summary: string): boolean {
	const header = summary.split("\n\n", 1)[0] ?? "";
	return header.startsWith(AUTO_HANDOFF_PREFIX) && header.includes(`\n${RETAINED_MARKER_PREFIX}`);
}
function clipToBudget(text: string, limit: number): string {
	const cap = Math.max(0, limit);
	if (text.length <= cap) {
		return text;
	}
	return text.slice(0, codePointBoundary(text, cap)).trimEnd();
}
function buildRolloverPreamble(
	span: RetainedSpan | undefined,
	fullLimit: number,
	hardCap: number,
): string {
	const cap = Math.max(0, hardCap);
	if (span === undefined) {
		return clipToBudget(PREAMBLE, cap);
	}
	const firstId = sanitizeHeaderField(span.firstId, "unknown", 120);
	const lastId = sanitizeHeaderField(span.lastId, "unknown", 120);
	const range =
		firstId === lastId
			? `entry ${firstId} above is the carried-over recent turn`
			: `entries ${firstId} through ${lastId} above are the carried-over recent tail`;
	const full = `${PREAMBLE}\n${RETAINED_MARKER_PREFIX}${lastId}. Earlier turns before entry ${firstId} left active context and remain available through history; ${range} from before this rollover. Their inputs and tool evidence are not repeated in this record; new messages follow below. Start the new context window from here.`;
	if (full.length <= fullLimit && full.length <= cap) {
		return full;
	}
	const compact = `${PREAMBLE}\n${RETAINED_MARKER_PREFIX}${lastId}. The retained tail starts at entry ${firstId} above.`;
	if (compact.length <= cap) {
		return compact;
	}
	const minimal = `${AUTO_HANDOFF_PREFIX}\n${RETAINED_MARKER_PREFIX}${lastId}.`;
	return clipToBudget(minimal, cap);
}
function skippedRecords(ids: readonly string[], limit: number): string | undefined {
	const prefix = "Earlier automatic records skipped (not nested; use history read): ";
	let names = "";
	let packed: string | undefined;
	for (const [index, id] of ids.entries()) {
		names += index === 0 ? id : `, ${id}`;
		if (prefix.length + names.length > limit) {
			break;
		}
		const omitted = ids.length - index - 1;
		const suffix = omitted > 0 ? `; ${omitted} earlier record(s) not listed.` : "";
		if (prefix.length + names.length + suffix.length <= limit) {
			packed = prefix + names + suffix;
		}
	}
	return packed;
}

function preparedPrefixIds(
	entries: readonly EntryLike[],
	firstKeptEntryId: string | undefined,
): ReadonlySet<string> | undefined {
	if (firstKeptEntryId === undefined) {
		return undefined;
	}
	if (firstKeptEntryId === "") {
		return new Set<string>();
	}
	const cut = entries.findIndex((entry) => entry.id === firstKeptEntryId);
	if (cut < 0) {
		return new Set<string>();
	}
	const ids = new Set<string>();
	for (const entry of entries.slice(0, cut)) {
		const id = presentText(entry.id);
		if (id !== undefined) {
			ids.add(id);
		}
	}
	return ids;
}
export function projectedToolEntries(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: {
		readonly retained: ReadonlySet<string>;
		readonly cwd: string | undefined;
		readonly prepared: ReadonlySet<string> | undefined;
		readonly edits: ReturnType<typeof contextEdits>;
	},
): RecoveryEntry[] {
	const { edits } = options;
	const directories = entryDirectories(entries, options.cwd);
	return projected.flatMap(({ sourceEntry, messages }): RecoveryEntry[] => {
		const rawId = presentText(sourceEntry.id);
		const edit = rawId === undefined ? undefined : edits.get(rawId);
		const membership = {
			retained: rawId !== undefined && options.retained.has(rawId),
			prepared:
				options.prepared === undefined ||
				(rawId !== undefined && options.prepared.has(rawId)),
			cwd: (rawId === undefined ? undefined : directories.get(rawId)) ?? options.cwd,
		};
		const effectiveId = effectiveEntryId(sourceEntry.id, edit);
		const background = backgroundReceipt(sourceEntry);
		if (background !== undefined) {
			return edit?.replacement === null
				? []
				: [{ id: effectiveId, ...membership, background }];
		}
		return messages
			.filter((message) => message.role === "assistant" || message.role === "toolResult")
			.map((message) => ({
				// Resolve retention and Pi's preparation prefix before replacing identity.
				retained: membership.retained,
				prepared: membership.prepared,
				cwd: membership.cwd,
				id: effectiveId,
				message,
			}));
	});
}
function joined(parts: readonly (string | undefined)[]): string {
	return parts.filter((part) => part !== undefined && part !== "").join("\n\n");
}
/** Every section follows the preamble and pays for its own blank line. */
function cost(part: string | undefined): number {
	return part === undefined || part === "" ? 0 : part.length + 2;
}
type BatchPlan = {
	readonly header: string;
	readonly omission: string | undefined;
	readonly blocks: readonly RecoveryBlock[];
	readonly used: number;
};
function batchHeader(batch: RecoveryBatch): string {
	const call =
		batch.callId === undefined || batch.callId === ""
			? ""
			: ` Tool-call entry ${sanitizeHeaderField(batch.callId, "unknown", 120)}:`;
	return `Tool result evidence (current projected window; may already have been received or handled; not current progress).${call}`;
}
function batchOmission(batch: RecoveryBatch, count: number, includeCallId = true): string {
	const recovery =
		!includeCallId || batch.callId === undefined || batch.callId === ""
			? "Use "
			: `Use history read with tool-call entry ${batch.callId}, then `;
	return `Omitted ${count} earlier tool result(s) whose headers could not fit. ${recovery}history search/read to recover them.`;
}
function fitBatchBlocks(
	batch: RecoveryBatch,
	header: string,
	available: number,
	includeCallId: boolean,
): BatchPlan | undefined {
	let used = cost(header) + batch.blocks.reduce((sum, block) => sum + cost(block.header), 0);
	let first = 0;
	let omission: string | undefined;
	for (const block of batch.blocks) {
		if (used + cost(omission) <= available) {
			break;
		}
		used -= cost(block.header);
		omission = batchOmission(batch, ++first, includeCallId);
	}
	used += cost(omission);
	return used > available
		? undefined
		: { header, omission, blocks: batch.blocks.slice(first), used };
}
function planBatch(batch: RecoveryBatch | undefined, available: number): BatchPlan | undefined {
	if (batch === undefined) {
		return undefined;
	}
	const header = batchHeader(batch);
	const withCallId = fitBatchBlocks(batch, header, available, true);
	if (batch.callId === undefined || batch.callId === "") {
		return withCallId;
	}
	const fallbackNeeded =
		withCallId === undefined ||
		withCallId.blocks.length === 0 ||
		(withCallId.omission !== undefined && batch.callId.length > 120);
	if (!fallbackNeeded) {
		return withCallId;
	}
	const compact = fitBatchBlocks(batch, header, available, false);
	if (compact === undefined) {
		return withCallId;
	}
	if (withCallId === undefined || compact.blocks.length > withCallId.blocks.length) {
		return compact;
	}
	return withCallId;
}
function renderBatch(plan: BatchPlan | undefined, room: number) {
	const covered = new Set<RecoveryEntry>();
	if (plan === undefined) {
		return { text: undefined, covered };
	}
	const limit = Math.min(
		MAX_RECOVERY_RESULT_CHARS,
		sharedLimit(
			plan.blocks.map((block) => Math.min(block.text.length, MAX_RECOVERY_RESULT_CHARS)),
			Math.max(0, room - plan.blocks.length),
		),
	);
	const text = joined([
		plan.header,
		plan.omission,
		...plan.blocks.map((block) => {
			if (block.text.length <= limit) {
				covered.add(block.result);
			}
			const body = formatRecoveryBlock(block, limit);
			return body === "" ? block.header : `${block.header}\n${body}`;
		}),
	]);
	return { text, covered };
}
function planIndex(records: readonly RecoveryRecord[], available: number): IndexLine[] {
	if (records.length === 0) {
		return [];
	}
	let budget = available - cost(INDEX_HEADER);
	const listed: IndexLine[] = [];
	for (const record of records.toReversed()) {
		const line = indexLine(record);
		if (line.text.length + 1 > budget) {
			continue;
		}
		listed.push(line);
		budget -= line.text.length + 1;
	}
	while (listed.length < records.length) {
		const text = `${records.length - listed.length} earlier input(s) not listed; use history search to find them.`;
		if (text.length + 1 <= budget) {
			listed.push({ text });
			break;
		}
		const removed = listed.pop();
		if (removed === undefined) {
			return [];
		}
		budget += removed.text.length + 1;
	}
	listed.push({ text: INDEX_HEADER });
	return listed.reverse();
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

type RecoveryOptions = {
	readonly sessionId?: string | undefined;
	readonly ownerQuestionRegistered: boolean;
	readonly retainedEntryIds?: ReadonlySet<string>;
	readonly preparedFirstKeptEntryId?: string | undefined;
	readonly notes?: NotesRecovery | undefined;
	readonly cwd?: string | undefined;
	readonly fileOps?: PreparationFileOps | undefined;
	readonly collectEvidence?: RecoveryEvidenceCollector | undefined;
};
function appendEvidence(
	handoff: string,
	collect: RecoveryEvidenceCollector | undefined,
	leftover: number,
	branch: { readonly entries: readonly EntryLike[]; readonly chainStart: number },
): string {
	const maxChars = Math.min(MAX_EXTENSION_EVIDENCE_CHARS, leftover - EVIDENCE_PREFIX.length);
	if (collect === undefined || maxChars <= 0) {
		return handoff;
	}
	const evidence = collect({
		branchLeafId: branch.entries.at(-1)?.id ?? null,
		chainStartId: branch.entries[branch.chainStart]?.id ?? null,
		maxChars,
	});
	if (evidence === undefined) {
		return handoff;
	}
	const bounded = clipToBudget(evidence.toWellFormed(), maxChars);
	return bounded === "" ? handoff : handoff + EVIDENCE_PREFIX + bounded;
}
function notesAndCheckpoint(
	notes: ReturnType<typeof sessionNotesEvidence>,
	checkpoint: EntryLike | undefined,
	room: number,
	reserve: number,
) {
	const text = checkpoint?.summary?.trim();
	const checkpointId = sanitizeHeaderField(checkpoint?.id, "unknown", 120);
	const header =
		text === undefined || text === ""
			? undefined
			: `[older checkpoint; possibly stale | context-window entry ${checkpointId}]`;
	// A written note in this chain supersedes its opening checkpoint only when the note fits.
	const keep = notes.primaryNotePath === undefined ? cost(header) : 0;
	const section = notes.section(Math.min(MAX_NOTES_SECTION_CHARS, room - reserve - keep - 2));
	const prior =
		header !== undefined &&
		text !== undefined &&
		(section === undefined || notes.primaryNotePath === undefined) &&
		cost(header) + cost(section) <= room
			? { header, text }
			: undefined;
	return { section, prior };
}
function inputHeading(
	selected: readonly RecoveryRecord[],
	retained: ReadonlySet<string>,
	room: number,
): string {
	if (selected.length > 0) {
		return cost(INPUT_HEADER) <= room ? INPUT_HEADER : "";
	}
	const empty =
		retained.size > 0
			? "No discarded owner or visible coordination inputs were selected for this recovery record."
			: "No selected current-window owner or visible coordination inputs were found.";
	return cost(empty) <= room ? empty : "";
}
function renderInputs(
	{ selected, reserved, priority }: SelectedInputs,
	prior: { readonly header: string; readonly text: string } | undefined,
	available: number,
) {
	// Charge only growth beyond the previews. Promotions already paid for their exact text.
	const growth = Array.from(reserved, ([record, minimum]) =>
		Math.max(
			0,
			Math.min(
				record.maxChars ?? MAX_RECOVERY_RECORD_CHARS,
				recordHeader(record).length + 1 + record.text.length,
			) - minimum,
		),
	);
	if (prior !== undefined) {
		growth.push(
			Math.max(
				0,
				Math.min(MAX_RECOVERY_RECORD_CHARS - prior.header.length, prior.text.length + 1),
			),
		);
	}
	const extra = sharedLimit(growth, available);
	const older =
		prior === undefined
			? undefined
			: boundedBlock(
					prior.header,
					prior.text,
					Math.min(MAX_RECOVERY_RECORD_CHARS, prior.header.length + extra),
				);
	let used = cost(older) - cost(prior?.header);
	const inputs = selected.map((record) => {
		const paid = priority.get(record);
		if (paid !== undefined) {
			return { record, text: paid };
		}
		const minimum = reserved.get(record) ?? 0;
		const text = formatRecord(record, minimum + extra);
		used += text.length - minimum;
		return { record, text };
	});
	const quoteLimit = sharedLimit(
		inputs.map(
			({ record, text }) => formatQuote(record, text, MAX_RECOVERY_RECORD_CHARS).length,
		),
		available - used,
	);
	const records = inputs.map(({ record, text }) => {
		const quote = formatQuote(record, text, quoteLimit);
		used += quote.length;
		return text + quote;
	});
	return { records, older, used, clipped: growth.some((length) => length > extra) };
}
/** Reserve room for the working set only when Pi recorded a receipt or prepared a file operation. */
function inputReserve(
	reserve: number,
	notices: boolean,
	entries: readonly RecoveryEntry[],
	fileOps: PreparationFileOps | undefined,
): number {
	const receipts = entries.some(
		(entry) =>
			!entry.retained &&
			(entry.background !== undefined || entry.message?.role === "toolResult"),
	);
	const prepared = [fileOps?.read, fileOps?.written, fileOps?.edited].some(
		(paths) => paths?.values().next().done === false,
	);
	return notices || receipts || prepared ? reserve : 0;
}
function renderInputReserve(options: {
	readonly reserve: number;
	readonly room: number;
	readonly rapid: boolean;
	readonly heading: string;
	readonly reports: ReadonlyMap<string, ChildReport>;
	readonly toolEntries: readonly RecoveryEntry[];
	readonly fileOps: PreparationFileOps | undefined;
}): number {
	const reportFits =
		options.reports.size > 0 &&
		(withChildReports(options.heading, options.reports, Math.min(options.room, options.reserve))
			.report !== undefined ||
			options.heading === "");
	const notices = (options.rapid && options.room >= cost(RAPID_ROLLOVER_ADVICE)) || reportFits;
	return inputReserve(options.reserve, notices, options.toolEntries, options.fileOps);
}
function packPointers(
	links: readonly string[],
	room: number,
): {
	readonly pointers: readonly string[];
	readonly room: number;
} {
	const pointers: string[] = [];
	let remaining = room;
	for (const link of links) {
		if (cost(link) > remaining) {
			continue;
		}
		pointers.push(link);
		remaining -= cost(link);
	}
	return { pointers, room: remaining };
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
	const edits = contextEdits(entries);
	const history = recoveryInputs(entries, projected, {
		sessionId: options.sessionId,
		ownerQuestionRegistered,
		retained,
		maxChars,
		edits,
	});
	const toolEntries = projectedToolEntries(entries, projected, {
		retained,
		cwd: options.cwd,
		prepared: preparedPrefixIds(entries, options.preparedFirstKeptEntryId),
		edits,
	});
	const calls = callsById(toolEntries);
	const span = retainedSpan(entries.slice(contextStart(entries).start), retained);
	const notes = sessionNotesEvidence(entries.slice(history.chainStart), entries, projected, {
		retained,
		notes: options.notes,
		span,
	});
	const reserve = Math.min(MAX_OVERHEAD_CHARS, Math.floor(maxChars / 4));
	const rapid = rapidAutomaticRollover(entries);
	const preamble = buildRolloverPreamble(
		span,
		maxChars - history.directiveReserve - cost(INPUT_HEADER),
		maxChars,
	);
	let room = Math.max(0, maxChars - preamble.length);
	const reportSpace = history.reports.size > 0 ? cost(INPUT_HEADER) : 0;
	// Save current instructions first, then the task note before optional earlier inputs.
	const { section, prior } = notesAndCheckpoint(
		notes,
		history.checkpoint,
		room - history.directiveCost - cost(INPUT_HEADER) - reportSpace,
		reserve,
	);
	room -= cost(section) + cost(prior?.header);
	const skipped = skippedRecords(
		history.skipped,
		Math.min(MAX_RECOVERY_RECORD_CHARS, room - history.directiveReserve - reportSpace - 2),
	);
	room -= cost(skipped);
	const overhead = inputReserve(reserve, rapid || reportSpace > 0, toolEntries, options.fileOps);
	const selection = history.select(
		room - reportSpace,
		Math.max(0, room - overhead - reportSpace),
	);
	room -= selection.used;
	const heading = inputHeading(selection.selected, retained, room);
	room -= cost(heading);
	const plan = planBatch(recoverableToolResults(toolEntries, calls), Math.max(0, room - reserve));
	room -= plan?.used ?? 0;
	const renderOverhead = renderInputReserve({
		reserve,
		room,
		rapid,
		heading,
		reports: history.reports,
		toolEntries,
		fileOps: options.fileOps,
	});
	const { records, older, used, clipped } = renderInputs(
		selection,
		prior,
		Math.max(0, room - renderOverhead),
	);
	room -= used;
	const batch = renderBatch(plan, Math.max(0, room - reserve));
	room -= cost(batch.text) - (plan?.used ?? 0);
	const lines = planIndex(selection.others, Math.max(0, room - reserve));
	if (lines.length > 0) {
		room -= 1 + lines.reduce((sum, line) => sum + line.text.length + 1, 0);
	}
	const { title, report } = withChildReports(heading, history.reports, Math.min(room, reserve));
	room -= cost(report) + cost(title) - cost(heading);
	const advisory =
		rapid && room >= cost(RAPID_ROLLOVER_ADVICE) ? RAPID_ROLLOVER_ADVICE : undefined;
	room -= cost(advisory);
	const { index, fileLists } = workingSet(
		toolEntries,
		batch.covered,
		Math.min(room, MAX_OVERHEAD_CHARS) - 2,
		{
			fileOps: options.fileOps,
			fileTargets: fileTargets(entries),
			cwd: options.cwd,
			calls,
			changeDir: () => sessionHasChangeDir(entries),
		},
	);
	room -= cost(index);
	const packed = packPointers(selection.links, room);
	room = packed.room;
	const handoff = joined([
		preamble,
		section,
		advisory,
		title,
		...records,
		report,
		renderIndex(lines, room),
		batch.text,
		older,
		skipped,
		index,
		...packed.pointers,
	]).toWellFormed();
	return {
		handoff: appendEvidence(
			handoff,
			clipped ? undefined : options.collectEvidence,
			Math.max(0, maxChars - handoff.length),
			{
				entries,
				chainStart: history.chainStart,
			},
		).toWellFormed(),
		primaryNotePath: notes.primaryNotePath,
		fileLists,
	};
}
