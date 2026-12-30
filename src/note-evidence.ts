import { dirname, join } from "node:path";
import { isRecord, optionalString, type EntryLike, type ProjectedEntry } from "./contracts.ts";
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
	bindingsOf,
	isCaseInsensitiveNotesRoot,
	matchNoteDirectory,
	noteOwnershipKey,
	safeCanonicalPath,
	sameOwner,
	scopeDirectory,
	touchRecords,
	type NoteBinding,
	type NoteJournal,
	type NoteOwner,
} from "./note-scopes.ts";
import { hasWindowsDrivePrefix, toPosixSlashes } from "./paths.ts";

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
	readonly projected: readonly ProjectedEntry[];
	readonly retained: ReadonlySet<string>;
	readonly directories?: ReadonlySet<string>;
	readonly sessionDir?: string | undefined;
};
/** Compaction removes context, not provenance. Only active-branch edits suppress old receipts. */
function nonEmptyId(value: string | undefined): string | undefined {
	return value !== undefined && value !== "" ? value : undefined;
}
function isForeignWindowsPath(path: string | undefined): boolean {
	return (
		process.platform !== "win32" &&
		path !== undefined &&
		(hasWindowsDrivePrefix(path) || path.startsWith("\\\\"))
	);
}
function canonicalEvidencePath(
	path: string | undefined,
	paths: Map<string, string>,
): string | undefined {
	if (path === undefined || path === "" || isForeignWindowsPath(path)) {
		return path;
	}
	return safeCanonicalPath(path, paths);
}
function omittedProjectionState(evidence: NoteEvidence) {
	const branchSet = new Set(evidence.branch);
	const omittedIds = new Set<string>();
	const omittedEntries = new Set<EntryLike>();
	const shownEntries = new Set<EntryLike>();
	let hasUnmatchedIdlessOmission = false;
	for (const { sourceEntry, messages } of evidence.projected) {
		if (messages.length > 0) {
			shownEntries.add(sourceEntry);
			continue;
		}
		omittedEntries.add(sourceEntry);
		const id = nonEmptyId(sourceEntry.id);
		if (id !== undefined) {
			omittedIds.add(id);
		} else if (!branchSet.has(sourceEntry)) {
			hasUnmatchedIdlessOmission = true;
		}
	}
	return (entry: EntryLike, id: string | undefined): boolean =>
		omittedEntries.has(entry) ||
		(id !== undefined && omittedIds.has(id)) ||
		(id === undefined && hasUnmatchedIdlessOmission && !shownEntries.has(entry));
}
function projectedNotes(evidence: NoteEvidence): ScannedNoteEntry[] {
	const edits = contextEdits(evidence.branch);
	const isOmitted = omittedProjectionState(evidence);
	return evidence.branch.flatMap((entry) => {
		const id = nonEmptyId(entry.id);
		const edit = id === undefined ? undefined : edits.get(id);
		if (isOmitted(entry, id) || edit?.replacement === null) {
			return [];
		}
		const effective =
			edit?.replacement !== undefined && entry.type === "message"
				? { ...entry, message: { ...entry.message, content: edit.replacement.content } }
				: entry;
		return [
			{
				entry: effective,
				entryId: edit?.id ?? id ?? "",
				inRetained: id !== undefined && evidence.retained.has(id),
			},
		];
	});
}
function receiptKey(entry: EntryLike): string | undefined {
	if (entry.type === "message" && entry.message?.role === "toolResult") {
		return nonEmptyId(entry.message.toolCallId);
	}
	return entry.type === "custom_message" &&
		entry.customType === "codemode-background" &&
		isRecord(entry.details)
		? nonEmptyId(optionalString(entry.details.runId))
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
function recordedTouches(
	evidence: NoteEvidence,
	visible: readonly ScannedNoteEntry[],
	sessionDir: string | undefined,
	paths: Map<string, string>,
): NoteTouch[] {
	const receipts = effectReceipts(evidence.branch);
	const shown = new Map(
		visible.flatMap((item) => {
			const id = nonEmptyId(item.entry.id);
			return id === undefined ? [] : [[id, item] as const];
		}),
	);
	const touches = touchRecords(evidence.allEntries).flatMap((record) => {
		const receipt = receipts.get(record.rootToolCallId);
		const receiptId = nonEmptyId(receipt?.id);
		const item = receiptId === undefined ? undefined : shown.get(receiptId);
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
		const key = JSON.stringify([
			touch.owner?.id,
			touch.owner?.timestamp,
			touchKey(touch, sessionDir, paths),
		]);
		// Adoption and completion can record the same file in one call. Keep its final effect
		// at its final position without discarding other files adopted by that call.
		latest.delete(key);
		latest.set(key, touch);
	}
	return [...latest.values()];
}
function touchKey(
	touch: NoteTouch,
	sessionDir: string | undefined,
	paths: Map<string, string>,
): string {
	const canonicalAbs = canonicalEvidencePath(touch.absPath, paths);
	const canonicalRef = canonicalEvidencePath(touch.referenceScope, paths);
	const canonicalDir = canonicalEvidencePath(sessionDir, paths);
	const location = canonicalRef ?? canonicalAbs ?? canonicalDir;
	const caseInsensitive =
		process.platform === "win32" ||
		isForeignWindowsPath(location) ||
		(location !== undefined && location !== "" && isCaseInsensitiveNotesRoot(location));
	const target =
		canonicalAbs === touch.absPath && canonicalRef === touch.referenceScope
			? touch
			: { ...touch, absPath: canonicalAbs, referenceScope: canonicalRef };
	return JSON.stringify([
		touch.receiptId ?? touch.entryId,
		touch.toolCallId,
		noteTargetKey(target, caseInsensitive ? "win32" : process.platform, canonicalDir),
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
	const paths = new Map<string, string>();
	const canonicalDir = evidence.sessionDir ?? legacy.defaultDir;
	const recorded = recordedTouches(evidence, visible, canonicalDir, paths);
	const inferredByCall = new Map(
		legacy.touches.map((touch) => [touchKey(touch, canonicalDir, paths), touch]),
	);
	const covered = new Set(recorded.map((touch) => touchKey(touch, canonicalDir, paths)));
	const touches = [
		...legacy.touches.filter((touch) => !covered.has(touchKey(touch, canonicalDir, paths))),
		...recorded.map((touch) =>
			reconcileTouch(touch, inferredByCall.get(touchKey(touch, canonicalDir, paths))),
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
		visibleIds: new Set(
			visible.flatMap((item) => {
				const id = nonEmptyId(item.entry.id);
				return id === undefined ? [] : [id];
			}),
		),
	};
}

function stripReferenceScope(
	absPath: string,
	notePath: string,
	paths: Map<string, string>,
): string | undefined {
	const direct = stripNotesFileSuffix(absPath, notePath);
	if (direct !== undefined) {
		return direct;
	}
	const canonical = canonicalEvidencePath(absPath, paths);
	if (
		isForeignWindowsPath(absPath) ||
		canonical === undefined ||
		!isCaseInsensitiveNotesRoot(canonical)
	) {
		return undefined;
	}
	const slashParts = toPosixSlashes(absPath).split("/");
	const suffixParts = toPosixSlashes(notePath).split("/");
	if (
		slashParts.length > suffixParts.length &&
		suffixParts.every(
			(part, index) =>
				noteOwnershipKey(
					slashParts[slashParts.length - suffixParts.length + index] ?? "",
					true,
				) === noteOwnershipKey(part, true),
		)
	) {
		const prefix = slashParts.slice(0, slashParts.length - suffixParts.length).join("/");
		return prefix === "" ? undefined : prefix;
	}
	return undefined;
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
	const paths = new Map<string, string>();
	const forkDirectories = fork.directories.map((raw) => {
		const canonical = canonicalEvidencePath(raw, paths) ?? raw;
		const caseInsensitive =
			process.platform === "win32" ||
			isForeignWindowsPath(raw) ||
			isCaseInsensitiveNotesRoot(canonical);
		return { raw, canonical, caseInsensitive };
	});
	const matchesForkDirectory = (absPath: string): boolean => {
		const canonicalAbs = canonicalEvidencePath(absPath, paths) ?? absPath;
		return forkDirectories.some(
			({ raw, canonical, caseInsensitive }) =>
				matchNoteDirectory(absPath, [raw], process.platform, caseInsensitive) !==
					undefined ||
				matchNoteDirectory(canonicalAbs, [canonical], process.platform, caseInsensitive) !==
					undefined,
		);
	};
	return touches.flatMap((touch): NoteTouch[] => {
		// An explicit owner wins even for an intentional file-tool edit in a shared scope.
		const own =
			touch.owner === undefined
				? touch.absPath !== undefined && matchesForkDirectory(touch.absPath)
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
					stripReferenceScope(touch.absPath, touch.notePath, paths) ??
					dirname(touch.absPath),
				inRetained: false,
			},
		];
	});
}
