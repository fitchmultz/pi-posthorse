import { statSync } from "node:fs";
import { join, posix } from "node:path";
import { contextStart } from "./boundary.ts";
import {
	isRecord,
	noteReadHeader,
	type EntryLike,
	type MessageLike,
	type ProjectedEntry,
} from "./contracts.ts";
import { textOf, toolCalls } from "./message-text.ts";
import { sessionNoteTouches, scopeRecoveryTouches, type NotesRecovery } from "./note-evidence.ts";
import { bareToolName } from "./note-tool-effects.ts";
import { scopeDirectory, touchRecords } from "./note-scopes.ts";
import { isFullyQualifiedWindowsPath, samePlatformText, toPosixSlashes } from "./paths.ts";
import { noteTargetKey, type NoteTarget, type NoteTouch } from "./recovery-note-touches.ts";
import type { RetainedSpan } from "./retained-tail.ts";
import { displayOf } from "./ui/display.ts";

const MAX_WRITTEN_NOTES = 4;
const MAX_READ_NOTES = 3;

type ContentProof =
	| { readonly kind: "full"; readonly entryId: string; readonly updatedAt?: string }
	| { readonly kind: "full-read"; readonly entryId: string }
	| { readonly kind: "partial"; readonly entryId: string }
	| { readonly kind: "compacted" }
	| { readonly kind: "effect-only" };
type TrackedNote = NoteTarget & {
	readonly entryId: string;
	readonly order: number;
} & (
		| { readonly kind: "read"; readonly inRetained: boolean }
		| { readonly kind: "written"; readonly proof: ContentProof; readonly lastRead?: NoteTouch }
	);
type WrittenNote = Extract<TrackedNote, { readonly kind: "written" }>;
type ReadNote = Extract<TrackedNote, { readonly kind: "read" }>;

function completeReadHeader(
	message: MessageLike,
	shown: readonly MessageLike[],
): string | undefined {
	const page = displayOf(message.details);
	if (
		page?.kind !== "note-read" ||
		page.offset !== 0 ||
		page.end !== page.total ||
		page.headerLength === undefined
	) {
		return undefined;
	}
	const text = textOf(message);
	return text.length === page.headerLength + page.total &&
		shown.some((item) => item.role === "toolResult" && textOf(item) === text)
		? text.slice(0, page.headerLength)
		: undefined;
}

type ReadEvidence = {
	readonly branch: readonly EntryLike[];
	readonly projected: readonly ProjectedEntry[];
	readonly retained: ReadonlySet<string>;
	readonly recordedReads: () => RecordedEffects;
};
type RecordedEffects = {
	readonly entryPositions: ReadonlyMap<string, number>;
	readonly effects: readonly {
		readonly index: number;
		readonly record: ReturnType<typeof touchRecords>[number];
		readonly file: ReturnType<typeof touchRecords>[number]["files"][number];
		readonly target: string;
	}[];
};

function recordedEffects(entries: readonly EntryLike[]): RecordedEffects {
	const entryPositions = new Map<string, number>();
	const positionsByData = new Map<unknown, number>();
	for (const [position, entry] of entries.entries()) {
		if (entry.id !== undefined) {
			entryPositions.set(entry.id, position);
		}
		if (entry.data !== undefined) {
			positionsByData.set(entry.data, position);
		}
	}
	const effects = touchRecords(entries).flatMap((record) =>
		record.files.map((file) => ({
			index: positionsByData.get(record) ?? -1,
			record,
			file,
			target: join(scopeDirectory(file), file.path),
		})),
	);
	return { entryPositions, effects };
}

/** Only live freshness uses filesystem identity. stat follows symlinks and covers hard links;
 * missing files cannot establish that a later mutation touched a different note. */
function possibleAlias(left: string, right: string): boolean {
	try {
		const a = statSync(left, { bigint: true });
		const b = statSync(right, { bigint: true });
		return a.dev === b.dev && a.ino === b.ino;
	} catch {
		return true;
	}
}

/** Require proof of the selected read and no mutations (including omitted receipts or an
 * alias) since it was issued. Extra reads leave the retained text valid. */
function onlyRecordedRead(
	{ entryPositions, effects }: RecordedEffects,
	callerId: string,
	toolCallId: string | undefined,
	path: string,
): boolean {
	const start = entryPositions.get(callerId);
	if (start === undefined || toolCallId === undefined) {
		return false;
	}
	let matched = false;
	const aliases = new Map<string, boolean>();
	for (const { index, record, file, target } of effects) {
		if (index <= start) {
			continue;
		}
		if (file.kind === "read") {
			matched ||=
				record.rootToolCallId === toolCallId &&
				record.toolCallId === toolCallId &&
				sameArchivedNotePath(target, path);
		} else {
			const alias =
				aliases.get(target) ??
				(sameArchivedNotePath(target, path) || possibleAlias(target, path));
			if (alias) {
				return false;
			}
			aliases.set(target, alias);
		}
	}
	return matched;
}

function matchingReadCall(
	projected: readonly ProjectedEntry[],
	callerId: string,
	toolCallId: string | undefined,
): boolean {
	const caller = projected.find(({ sourceEntry }) => sourceEntry.id === callerId);
	return (
		caller?.messages.some(
			(message) =>
				message.role === "assistant" &&
				toolCalls(message.content).some((call) => {
					const args = call.executionArguments ?? call.arguments;
					return (
						call.id === toolCallId &&
						bareToolName(call.name) === "notes" &&
						call.namespace === undefined &&
						isRecord(args) &&
						args.op === "read"
					);
				}),
		) === true
	);
}

function matchingReadResult(
	evidence: ReadEvidence,
	receiptId: string,
	callId: string | undefined,
	path: string,
): boolean {
	const result = evidence.projected.find(({ sourceEntry }) => sourceEntry.id === receiptId);
	const message = result?.sourceEntry.message;
	return (
		result !== undefined &&
		evidence.retained.has(receiptId) &&
		message?.role === "toolResult" &&
		bareToolName(message.toolName) === "notes" &&
		message.toolCallId === callId &&
		message.namespace === undefined &&
		message.isError === false &&
		completeReadHeader(message, result.messages) === noteReadHeader(path)
	);
}

function withRetainedRead(note: WrittenNote, evidence: ReadEvidence): WrittenNote {
	const { lastRead, absPath } = note;
	if (
		note.proof.kind === "full" ||
		lastRead?.inRetained !== true ||
		lastRead.receiptId === undefined ||
		absPath === undefined ||
		note.entryId === lastRead.entryId
	) {
		return note;
	}
	// Note touches cite the edit for history, while projection and effect order use the
	// original assistant entry. An edit can be journaled after the read receipt.
	const edit = evidence.branch.find(
		(entry) =>
			entry.id === lastRead.entryId &&
			entry.type === "context_edit" &&
			entry.replacement !== undefined &&
			entry.replacement !== null,
	);
	const callerId = edit?.targetId ?? lastRead.entryId;
	return matchingReadCall(evidence.projected, callerId, lastRead.toolCallId) &&
		matchingReadResult(
			evidence,
			lastRead.receiptId,
			lastRead.toolCallId,
			lastRead.absPath ?? absPath,
		) &&
		onlyRecordedRead(evidence.recordedReads(), callerId, lastRead.toolCallId, absPath)
		? { ...note, proof: { kind: "full-read", entryId: lastRead.receiptId } }
		: note;
}

function applyReadTouch(
	previous: TrackedNote | undefined,
	touch: NoteTouch,
	order: number,
): TrackedNote {
	const target: NoteTarget = {
		notePath: touch.notePath,
		absPath: touch.absPath ?? previous?.absPath,
		referenceScope: touch.referenceScope ?? previous?.referenceScope,
	};
	return previous?.kind === "written"
		? {
				...previous,
				...target,
				lastRead:
					previous.lastRead?.inRetained === true && !touch.inRetained
						? previous.lastRead
						: touch,
			}
		: { ...target, kind: "read", entryId: touch.entryId, inRetained: touch.inRetained, order };
}
function retainedEdit(previous: TrackedNote | undefined, entryId: string): ContentProof {
	return previous?.kind === "written" && previous.proof.kind === "full"
		? { ...previous.proof, updatedAt: entryId }
		: { kind: "partial", entryId };
}
function applyTouch(
	previous: TrackedNote | undefined,
	touch: NoteTouch,
	order: number,
): TrackedNote | undefined {
	let proof: ContentProof;
	switch (touch.kind) {
		case "clear":
			return;
		case "read":
			return applyReadTouch(previous, touch, order);
		case "full-write":
			proof = touch.inRetained
				? { kind: "full", entryId: touch.entryId }
				: { kind: "compacted" };
			break;
		case "partial-write":
			proof = touch.inRetained
				? retainedEdit(previous, touch.entryId)
				: { kind: "compacted" };
			break;
		case "observed-write":
			proof = { kind: "effect-only" };
			break;
	}
	return {
		notePath: touch.notePath,
		absPath: touch.absPath ?? previous?.absPath,
		referenceScope: touch.referenceScope,
		kind: "written",
		entryId: touch.entryId,
		proof,
		order,
	};
}
function sameArchivedNotePath(left: string, right: string): boolean {
	return samePlatformText(
		posix.normalize(toPosixSlashes(left)),
		posix.normalize(toPosixSlashes(right)),
		isFullyQualifiedWindowsPath(left) && isFullyQualifiedWindowsPath(right)
			? "win32"
			: process.platform,
	);
}
// Historical callers may have no directory evidence (undefined). An unavailable live
// destination (null) explicitly rules out relative instructions.
type NoteDestination = string | null | undefined;
/** `notes read` resolves a bare name in this session's own notes, so a note elsewhere is named by its path. */
function pathElsewhere(note: TrackedNote, notesDirectory: NoteDestination): string | undefined {
	if (note.referenceScope !== undefined) {
		return note.absPath ?? join(note.referenceScope, note.notePath);
	}
	if (notesDirectory === null) {
		return note.absPath;
	}
	return note.absPath !== undefined &&
		notesDirectory !== undefined &&
		!sameArchivedNotePath(note.absPath, `${toPosixSlashes(notesDirectory)}/${note.notePath}`)
		? note.absPath
		: undefined;
}
function formatNoteLabel(note: TrackedNote, elsewhere: string | undefined): string {
	if (elsewhere !== undefined) {
		return note.referenceScope === undefined ? elsewhere : `${elsewhere} (another notes scope)`;
	}
	return note.absPath !== undefined && note.absPath !== note.notePath
		? `${note.notePath} (${note.absPath})`
		: note.notePath;
}
type WrittenNoteOptions = {
	readonly span: RetainedSpan | undefined;
	readonly notesDirectory: NoteDestination;
	readonly isPrimary: boolean;
	readonly inCurrentWindow: boolean;
};
function formatPrimaryNoteProof(
	note: WrittenNote,
	span: RetainedSpan | undefined,
	how: string,
): string {
	const { proof } = note;
	if (proof.kind === "effect-only") {
		return `[verified effect at entry ${note.entryId}; full content is not retained — read this note${how} now]`;
	}
	if (span === undefined) {
		return `[compacted at entry ${note.entryId} — read this note${how} now]`;
	}
	switch (proof.kind) {
		case "full-read":
			return `[full note is in the retained tail above at entry ${proof.entryId}]`;
		case "full": {
			const updated =
				proof.updatedAt === undefined ? "" : `, updated at entry ${proof.updatedAt}`;
			return `[latest full write is in the retained tail above at entry ${proof.entryId}${updated}]`;
		}
		case "partial":
			return `[only partial edits are in the retained tail above at entry ${proof.entryId} — read full note${how} now]`;
		case "compacted":
			return `[compacted before entry ${span.firstId} — read this note${how} now]`;
	}
}
function formatSecondaryCompactedProof(
	note: WrittenNote,
	span: RetainedSpan | undefined,
	inCurrentWindow: boolean,
	how: string,
): string {
	if (!inCurrentWindow) {
		return `[compacted in an earlier window at entry ${note.entryId}; not in window — read${how} only if still relevant]`;
	}
	if (span !== undefined) {
		return `[compacted before entry ${span.firstId}; not in window — read${how} only if still relevant]`;
	}
	return `[compacted at entry ${note.entryId}; not in window — read${how} only if still relevant]`;
}
function formatSecondaryNoteProof(
	note: WrittenNote,
	options: {
		readonly span: RetainedSpan | undefined;
		readonly inCurrentWindow: boolean;
		readonly how: string;
	},
): string {
	const { span, inCurrentWindow, how } = options;
	const { proof } = note;
	if (proof.kind === "effect-only") {
		return `[verified effect at entry ${note.entryId}; full content is not in window — read${how} only if still relevant]`;
	}
	if (span === undefined || proof.kind === "compacted") {
		return formatSecondaryCompactedProof(note, span, inCurrentWindow, how);
	}
	if (proof.kind === "full-read" || proof.kind === "full") {
		return formatPrimaryNoteProof(note, span, how);
	}
	return `[only partial edits are in the retained tail above at entry ${proof.entryId} — read full note${how} only if still relevant]`;
}
function formatWrittenNoteLine(note: WrittenNote, options: WrittenNoteOptions): string {
	const elsewhere = pathElsewhere(note, options.notesDirectory);
	const label = formatNoteLabel(note, elsewhere);
	const how = elsewhere === undefined ? "" : " on its path";
	if (options.isPrimary) {
		return `- Active note (written): ${label} ${formatPrimaryNoteProof(note, options.span, how)}`;
	}
	const prefix = options.inCurrentWindow
		? "- Active note (written):"
		: "- Earlier note (written):";
	return `${prefix} ${label} ${formatSecondaryNoteProof(note, {
		span: options.span,
		inCurrentWindow: options.inCurrentWindow,
		how,
	})}`;
}
function formatReadNoteLine(
	note: ReadNote,
	span: RetainedSpan | undefined,
	notesDirectory: NoteDestination,
): string {
	const label = formatNoteLabel(note, pathElsewhere(note, notesDirectory));
	if (span !== undefined && note.inRetained) {
		return `- Referenced note (read): ${label} [read in the retained tail above at entry ${note.entryId}]`;
	}
	return span !== undefined
		? `- Referenced note (read): ${label} [compacted before entry ${span.firstId}]`
		: `- Referenced note (read): ${label} [compacted at entry ${note.entryId}]`;
}
function formatNotesAction(
	primaryWritten: WrittenNote | undefined,
	span: RetainedSpan | undefined,
	notesDirectory: NoteDestination,
): string {
	if (primaryWritten === undefined) {
		return "Read the referenced note again if its context is still needed, and keep one current-state note for this task.";
	}
	const elsewhere = pathElsewhere(primaryWritten, notesDirectory);
	const target = elsewhere ?? primaryWritten.notePath;
	if (span !== undefined && primaryWritten.proof.kind === "full-read") {
		return `Use the retained text of ${target} and keep it current if it matches the active request.`;
	}
	if (span !== undefined && primaryWritten.proof.kind === "full") {
		return `Your latest full write to ${target} is already visible above at entry ${primaryWritten.proof.entryId}; do not rewrite it unless new findings after entry ${span.lastId} require it.`;
	}
	const how = elsewhere === undefined ? "notes read or read on its path" : "read on its path";
	return `Read ${target} (${how}) before continuing that task. Keep it current if it matches the active request.`;
}
function notePathIdentity(notePath: string, fold = process.platform === "win32"): string {
	const normalized = posix.normalize(toPosixSlashes(notePath));
	return fold ? normalized.toLowerCase() : normalized;
}

type KnownNotePaths = {
	readonly exact: ReadonlyMap<string, string | null>;
	readonly folded: ReadonlyMap<string, string | null>;
};
function uniqueAbsPathsByNotePath(touches: readonly NoteTouch[]): KnownNotePaths {
	const exact = new Map<string, string | null>();
	const folded = new Map<string, string | null>();
	for (const touch of touches) {
		if (touch.referenceScope !== undefined || touch.absPath === undefined) {
			continue;
		}
		const windows = isFullyQualifiedWindowsPath(touch.absPath) || process.platform === "win32";
		const seen = windows ? folded : exact;
		const key = notePathIdentity(touch.notePath, windows);
		const existing = seen.get(key);
		if (existing === undefined) {
			seen.set(key, touch.absPath);
		} else if (existing !== null && !sameArchivedNotePath(existing, touch.absPath)) {
			seen.set(key, null);
		}
	}
	return { exact, folded };
}
function resolvedTouchAbsPath(
	touch: NoteTouch,
	defaultDir: string | undefined,
	uniqueAbs: KnownNotePaths | undefined,
): string | undefined {
	if (touch.absPath !== undefined || touch.referenceScope !== undefined) {
		return touch.absPath;
	}
	if (defaultDir !== undefined) {
		return isFullyQualifiedWindowsPath(defaultDir)
			? `${defaultDir}/${touch.notePath}`.replaceAll("/", "\\")
			: join(defaultDir, touch.notePath);
	}
	const exact = uniqueAbs?.exact.get(notePathIdentity(touch.notePath, false));
	const folded = uniqueAbs?.folded.get(notePathIdentity(touch.notePath, true));
	// A bare legacy path can borrow a known location only when there is one candidate.
	if (exact !== undefined && folded !== undefined) {
		return undefined;
	}
	return exact ?? folded ?? undefined;
}
function trackedNotes(
	touches: readonly NoteTouch[],
	defaultDir: string | undefined,
): TrackedNote[] {
	const uniqueAbs = defaultDir === undefined ? uniqueAbsPathsByNotePath(touches) : undefined;
	const tracked = new Map<string, TrackedNote>();
	for (const [order, rawTouch] of touches.entries()) {
		const absPath = resolvedTouchAbsPath(rawTouch, defaultDir, uniqueAbs);
		const touch = absPath === rawTouch.absPath ? rawTouch : { ...rawTouch, absPath };
		const key = noteTargetKey(touch, process.platform, defaultDir);
		const next = applyTouch(tracked.get(key), touch, order);
		if (next === undefined) {
			tracked.delete(key);
		} else {
			tracked.set(key, next);
		}
	}
	return [...tracked.values()].sort((a, b) => b.order - a.order);
}
type NoteSources = {
	readonly retained: ReadonlySet<string>;
	readonly notes?: NotesRecovery | undefined;
};
/** A fork cannot use the project's shared root while waiting for its own binding. */
function noteDestination(
	notes: NotesRecovery,
	bindingDirectory: string | undefined,
): string | null {
	if (bindingDirectory !== undefined) {
		return bindingDirectory;
	}
	return notes.fork === undefined ? (notes.destination ?? null) : null;
}
function sessionNotes(
	chainEntries: readonly EntryLike[],
	allEntries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	sources: NoteSources,
): { readonly all: readonly TrackedNote[]; readonly notesDirectory: NoteDestination } {
	const notes = sources.notes;
	const bindingDirectory =
		notes?.binding === undefined ? undefined : scopeDirectory(notes.binding);
	const collected = sessionNoteTouches({
		branch: chainEntries,
		allEntries: notes?.entries ?? allEntries,
		bindings: notes?.bindings,
		projected,
		retained: sources.retained,
		sessionDir: bindingDirectory,
	});
	const touches = scopeRecoveryTouches(collected.touches, notes);
	return {
		all: trackedNotes(touches, bindingDirectory ?? collected.defaultDir),
		notesDirectory:
			notes === undefined ? collected.defaultDir : noteDestination(notes, bindingDirectory),
	};
}
/**
 * The task notes a chain wrote or read. `primaryNotePath` names the most recently written note
 * the chain has not since cleared. `section` renders the note lines that fit a character budget;
 * every rendered section ends with an instruction that names that note.
 */
export function sessionNotesEvidence(
	chainEntries: readonly EntryLike[],
	allEntries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: NoteSources & { readonly span: RetainedSpan | undefined },
): {
	readonly primaryNotePath: string | undefined;
	readonly section: (maxChars: number) => string | undefined;
} {
	const { span } = options;
	const { all, notesDirectory } = sessionNotes(chainEntries, allEntries, projected, options);
	let recorded: RecordedEffects | undefined;
	const evidence: ReadEvidence = {
		branch: chainEntries,
		projected,
		retained: options.retained,
		recordedReads: () => {
			recorded ??= recordedEffects(options.notes?.entries ?? allEntries);
			return recorded;
		},
	};
	const written = all
		.filter((note) => note.kind === "written")
		.slice(0, MAX_WRITTEN_NOTES)
		.map((note) => (span === undefined ? note : withRetainedRead(note, evidence)));
	const primary = written[0];
	const readOnly = all.filter((note) => note.kind === "read").slice(0, MAX_READ_NOTES);
	const currentWindowIds = new Set(
		chainEntries
			.slice(contextStart(chainEntries).start)
			.flatMap((entry) => (entry.id !== undefined && entry.id !== "" ? [entry.id] : [])),
	);
	const lines = [
		...written.map((note, index) =>
			formatWrittenNoteLine(note, {
				span,
				notesDirectory,
				isPrimary: index === 0,
				inCurrentWindow: currentWindowIds.has(note.entryId),
			}),
		),
		...readOnly.map((note) => formatReadNoteLine(note, span, notesDirectory)),
	];
	const header = "Task notes in this session:";
	const action = formatNotesAction(primary, span, notesDirectory);
	return {
		primaryNotePath:
			primary === undefined
				? undefined
				: (pathElsewhere(primary, notesDirectory) ?? primary.absPath ?? primary.notePath),
		section: (maxChars) => {
			const selected: string[] = [];
			let used = header.length + action.length + 1;
			let omittedPrimary = false;
			for (const [index, line] of lines.entries()) {
				if (omittedPrimary && index < written.length) {
					continue;
				}
				if (used + line.length + 1 <= maxChars) {
					selected.push(line);
					used += line.length + 1;
				} else if (index === 0 && primary !== undefined) {
					// The action still names the primary note. Do not give another
					// written note its place; independent read references may still fit.
					omittedPrimary = true;
				}
			}
			return selected.length === 0 ? undefined : [header, ...selected, action].join("\n");
		},
	};
}
