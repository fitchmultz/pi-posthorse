import { dirname, join } from "node:path";
import { isRecord, optionalString, type EntryLike, type ProjectedEntry } from "./core-contracts.ts";
import { fileTargets } from "./core-tool-paths.ts";
import { contextEdits } from "./history-entries.ts";
import {
	collectTouches,
	noteTargetKey,
	stripNotesFileSuffix,
	type NoteTouch,
	type ScannedNoteEntry,
} from "./recovery-note-touches.ts";
import {
	NOTES_TOUCH,
	bindingsOf,
	matchNoteDirectory,
	parseTouchRecord,
	sameOwner,
	scopeDirectory,
	type NoteBinding,
	type NoteJournal,
	type NoteOwner,
	type NoteTouchRecord,
} from "./note-scopes.ts";

export type NotesRecovery = NoteJournal & {
	/** The selected root and its matching binding, if already initialized or persisted. */
	readonly destination: string | undefined;
	readonly binding: NoteBinding | undefined;
	/** Ownership is independent of whether the selected root has a writable scope yet. */
	readonly fork:
		| { readonly owner: NoteOwner; readonly directories: readonly string[] }
		| undefined;
};

type NoteEvidence = {
	/** Active branch in native journal order; later edits and receipts supersede earlier ones. */
	readonly branch: readonly EntryLike[];
	/** Keep each source journal's effect order when combining durable provenance. */
	readonly allEntries: readonly EntryLike[];
	readonly bindings?: readonly NoteBinding[] | undefined;
	readonly records?: readonly NoteTouchRecord[] | undefined;
	readonly projected: readonly ProjectedEntry[];
	readonly retained: ReadonlySet<string>;
	readonly directories?: ReadonlySet<string>;
	readonly sessionDir?: string | undefined;
};
/** Compaction removes context, not provenance. Only active-branch edits suppress old receipts. */
function projectedNotes(evidence: NoteEvidence): ScannedNoteEntry[] {
	const edits = contextEdits(evidence.branch);
	const omitted = new Set(
		evidence.projected
			.filter(({ messages }) => messages.length === 0)
			.map(({ sourceEntry }) => sourceEntry.id),
	);
	return evidence.branch.flatMap((entry) => {
		const id = entry.id ?? "";
		const edit = edits.get(id);
		if (omitted.has(id) || edit?.replacement === null) {
			return [];
		}
		const effective =
			edit?.replacement !== undefined && entry.type === "message"
				? { ...entry, message: { ...entry.message, content: edit.replacement.content } }
				: entry;
		return [
			{ entry: effective, entryId: edit?.id ?? id, inRetained: evidence.retained.has(id) },
		];
	});
}
function receiptKey(entry: EntryLike): string | undefined {
	if (entry.type === "message" && entry.message?.role === "toolResult") {
		return entry.message.toolCallId;
	}
	return entry.type === "custom_message" && isRecord(entry.details)
		? optionalString(entry.details["runId"])
		: undefined;
}
function effectReceipts(branch: readonly EntryLike[]): ReadonlyMap<string, EntryLike> {
	const receipts = new Map<string, EntryLike>();
	for (const entry of branch) {
		const key = receiptKey(entry);
		if (key !== undefined) {
			// A delivered completion wins over the launch, including when an edit omits it.
			receipts.set(key, entry);
		}
	}
	return receipts;
}
function visibleTouchRecords(
	evidence: NoteEvidence,
	receipts: ReadonlyMap<string, EntryLike>,
	shown: ReadonlyMap<string | undefined, ScannedNoteEntry>,
): readonly NoteTouchRecord[] {
	if (evidence.records !== undefined) {
		return evidence.records;
	}
	const records: NoteTouchRecord[] = [];
	for (const entry of evidence.allEntries) {
		if (
			entry.type !== "custom" ||
			entry.customType !== NOTES_TOUCH ||
			!isRecord(entry.data) ||
			typeof entry.data["rootToolCallId"] !== "string"
		) {
			continue;
		}
		const receipt = receipts.get(entry.data["rootToolCallId"]);
		if (receipt === undefined || !shown.has(receipt.id)) {
			continue;
		}
		const parsed = parseTouchRecord(entry);
		if (parsed !== undefined) {
			records.push(parsed);
		}
	}
	return records;
}
function recordedTouches(
	evidence: NoteEvidence,
	visible: readonly ScannedNoteEntry[],
): NoteTouch[] {
	const receipts = effectReceipts(evidence.branch);
	const shown = new Map(visible.map((item) => [item.entry.id, item]));
	if (receipts.size === 0 || shown.size === 0) {
		return [];
	}
	const touches = visibleTouchRecords(evidence, receipts, shown).flatMap((record) => {
		const receipt = receipts.get(record.rootToolCallId);
		const item = shown.get(receipt?.id);
		if (item === undefined) {
			return [];
		}
		return record.files.map((file): NoteTouch => {
			let kind: NoteTouch["kind"] = "observed-write";
			if (file.kind === "read") {
				kind = "read";
			} else if (file.kind === "delete" || file.kind === "clear") {
				kind = "clear";
			}
			return {
				notePath: file.path,
				absPath: join(scopeDirectory(file), file.path),
				kind,
				entryId: item.entryId,
				receiptId: item.entry.id ?? item.entryId,
				toolCallId: record.toolCallId,
				inRetained: false,
				owner: record.owner,
			};
		});
	});
	const latest = new Map<string, NoteTouch>();
	for (const touch of touches) {
		const key = JSON.stringify([touch.owner?.id, touch.owner?.timestamp, touchKey(touch)]);
		// Adoption and completion can record the same file in one call. Keep its final effect
		// at its final position without discarding other files adopted by that call.
		latest.delete(key);
		latest.set(key, touch);
	}
	return [...latest.values()];
}
function touchKey(touch: NoteTouch, sessionDir?: string): string {
	return JSON.stringify([
		touch.receiptId ?? touch.entryId,
		touch.toolCallId,
		noteTargetKey(touch, process.platform, sessionDir),
	]);
}
function reconcileTouch(recorded: NoteTouch, inferred: NoteTouch | undefined): NoteTouch {
	if (
		inferred !== undefined &&
		((recorded.kind === "read" && inferred.kind === "read") ||
			(recorded.kind === "observed-write" &&
				(inferred.kind === "full-write" || inferred.kind === "partial-write")))
	) {
		return {
			...inferred,
			absPath: inferred.absPath ?? recorded.absPath,
			owner: recorded.owner,
		};
	}
	return recorded;
}
export function sessionNoteTouches(evidence: NoteEvidence): {
	readonly touches: readonly NoteTouch[];
	readonly defaultDir: string | undefined;
	readonly visibleIds: ReadonlySet<string>;
} {
	const visible = projectedNotes(evidence);
	const directories = new Set([
		...(evidence.bindings ?? bindingsOf(evidence.allEntries)).map(scopeDirectory),
		...(evidence.directories ?? []),
	]);
	// Target markers describe visible receipts but need not project any messages themselves.
	const legacy = collectTouches(visible, directories, fileTargets(evidence.branch));
	const recorded = recordedTouches(evidence, visible);
	const canonicalDir = evidence.sessionDir ?? legacy.defaultDir;
	const inferredByCall = new Map(
		legacy.touches.map((touch) => [touchKey(touch, canonicalDir), touch]),
	);
	const covered = new Set(recorded.map((touch) => touchKey(touch, canonicalDir)));
	const touches = [
		...legacy.touches.filter((touch) => !covered.has(touchKey(touch, canonicalDir))),
		...recorded.map((touch) =>
			reconcileTouch(touch, inferredByCall.get(touchKey(touch, canonicalDir))),
		),
	];
	const order = new Map(visible.map((entry, index) => [entry.entry.id ?? entry.entryId, index]));
	touches.sort(
		(a, b) =>
			(order.get(a.receiptId ?? a.entryId) ?? 0) - (order.get(b.receiptId ?? b.entryId) ?? 0),
	);
	return {
		touches,
		defaultDir: legacy.defaultDir,
		visibleIds: new Set(visible.map((item) => item.entry.id ?? "")),
	};
}

/** A private snapshot copies bytes, not authorship of the parent's journal effects. */
export function scopeRecoveryTouches(
	touches: readonly NoteTouch[],
	recovery: NotesRecovery | undefined,
): readonly NoteTouch[] {
	const fork = recovery?.fork;
	if (fork === undefined) {
		return touches;
	}
	return touches.flatMap((touch): NoteTouch[] => {
		// An explicit owner wins even for an intentional file-tool edit in a shared scope.
		const own =
			touch.owner === undefined
				? touch.absPath !== undefined &&
					matchNoteDirectory(touch.absPath, fork.directories) !== undefined
				: sameOwner(touch.owner, fork.owner);
		if (own) {
			return [touch];
		}
		// A bare legacy name cannot identify a parent scope. Do not rebase it onto the fork.
		if (touch.absPath === undefined) {
			return [];
		}
		return [
			{
				...touch,
				kind: touch.kind === "clear" ? "clear" : "read",
				referenceScope:
					stripNotesFileSuffix(touch.absPath, touch.notePath) ?? dirname(touch.absPath),
				inRetained: false,
			},
		];
	});
}
