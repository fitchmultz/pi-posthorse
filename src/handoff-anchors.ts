import { normalize, relative, resolve } from "node:path";
import {
	isRecord,
	presentText,
	type EntryLike,
	type MessageLike,
	type ProjectedEntry,
	type ToolCallLike,
} from "./contracts.ts";
import { fileTargets, legacyCorePath, replayTarget } from "./core-tool-paths.ts";
import type {
	AnchorTag,
	HandoffAnchorSelection,
	ObservedArtifacts,
	PrunedAnchorRecord,
	RunTriggerDecision,
	SelectedAnchorRecord,
} from "./handoff-types.ts";
import { contextEdits, delegationPatch } from "./history-entries.ts";
import {
	backgroundCodemodeCalls,
	boundedBlock,
	excerpt,
	nestedToolCalls,
	toolCalls,
} from "./message-text.ts";
import { scopeRecoveryTouches, sessionNoteTouches, type NotesRecovery } from "./note-evidence.ts";
import { inside, scopeDirectory } from "./note-scopes.ts";
import { verifiedNoteOperations } from "./note-tool-effects.ts";
import { ownerAnswers } from "./owner-answers.ts";
import { recoveryRecord, type RecoveryRecord } from "./recovery-records.ts";
import { textOf } from "./ui/text.ts";

const REVISION =
	/\b(?:correction|actually|instead|scratch\s+that|never\s*mind|cancel|drop|stop|override|change|switch|re-?read)\b/iu;
const CONSTRAINT =
	/\b(?:don['’]t|do\s+not|must\s+not|never|only|keep|wait|hold|constraints?|policy|exceptions?)\b/iu;
const PRESERVE = /\bleave\b[^.!?\n]*\b(?:alone|unchanged)\b/iu;
const ACK =
	/^(?:ok(?:ay)?|yes|yep|yeah|sure|thanks|thank you|got it|sounds good|looks good|lgtm|continue|go ahead|proceed|cool|nice|great|awesome|ship it)\p{P}*$/iu;

export function isCorrectionText(text: string): boolean {
	return REVISION.test(text) || CONSTRAINT.test(text) || PRESERVE.test(text);
}

export function isShortAckText(text: string, minOwnerChars: number): boolean {
	const trimmed = text.trim();
	return ACK.test(trimmed) || (trimmed.length < minOwnerChars && !isCorrectionText(trimmed));
}

type SelectionOptions = {
	readonly ownerQuestionRegistered: boolean;
	readonly maxOwnerTurns: number;
	readonly maxAnchorChars: number;
};
type ArtifactOptions = {
	readonly cwd?: string | undefined;
	readonly notes?: NotesRecovery | undefined;
};
type TriggerOptions = ArtifactOptions & {
	readonly ownerQuestionRegistered: boolean;
	readonly previousLeafId?: string | undefined;
	readonly runsSinceDigest: number;
	readonly minIntervalRuns: number;
	readonly minOwnerChars: number;
	readonly updateOnFileChanges: boolean;
	readonly aborted: boolean;
	readonly force?: boolean | undefined;
};

type OwnerTurn = RecoveryRecord & {
	readonly isAnswer: boolean;
	readonly isCorrection: boolean;
};

function branchView(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	registered: boolean,
) {
	const edits = contextEdits(entries);
	const omitted = new Set(
		projected
			.filter(({ messages }) => messages.length === 0)
			.map(({ sourceEntry }) => sourceEntry.id),
	);
	// A compacted call can precede its answer by an entire projection window.
	const first = projected[0]?.sourceEntry.id;
	const start = first === undefined ? -1 : entries.findIndex(({ id }) => id === first);
	const answers = registered
		? ownerAnswers(entries, projected, {
				chainStart: 0,
				currentStart: start === -1 ? entries.length : start,
				edits,
			})
		: new Map<string, string>();
	return { edits, omitted, answers };
}

type BranchView = ReturnType<typeof branchView>;

function visibleEntry(entry: EntryLike, view: BranchView): EntryLike | undefined {
	const edit = view.edits.get(entry.id ?? "");
	// State-only custom receipts (including nested questions) never project messages.
	if ((entry.type !== "custom" && view.omitted.has(entry.id)) || edit?.replacement === null) {
		return;
	}
	if (edit?.replacement === undefined) {
		return entry;
	}
	return {
		...entry,
		id: edit.id,
		message: { ...entry.message, content: edit.replacement.content },
	};
}

function ownerTurns(entries: readonly EntryLike[], view: BranchView, start: number): OwnerTurn[] {
	const turns: OwnerTurn[] = [];
	let delegated = false;
	// Authorship and pending questions span run boundaries. Only emit this run's inputs.
	for (const [index, source] of entries.entries()) {
		delegated = delegationPatch(source) ?? delegated;
		if (index < start) {
			continue;
		}
		const answer = view.answers.get(source.id ?? "");
		if (answer === undefined && source.type !== "message") {
			continue;
		}
		const entry = visibleEntry(source, view);
		if (entry === undefined) {
			continue;
		}
		const record = recoveryRecord(entry, { delegated, answer });
		if (record?.kind === "owner") {
			turns.push({
				...record,
				isAnswer: answer !== undefined,
				isCorrection: isCorrectionText(record.text),
			});
		}
	}
	return turns;
}

function clip(text: string, limit: number): string {
	// boundedBlock reserves a newline for its header, which anchors store separately.
	return text.length <= limit ? text : boundedBlock("", text, limit + 1).slice(1);
}

function anchor(turn: OwnerTurn, tag: AnchorTag, limit = turn.text.length): SelectedAnchorRecord {
	const text = clip(turn.text, limit);
	return {
		id: turn.id,
		timestamp: turn.timestamp,
		label: turn.label,
		tag,
		text,
		chars: text.length,
		clipped: text.length < turn.text.length,
	};
}

function priority(turn: OwnerTurn): boolean {
	return turn.isAnswer || turn.isCorrection;
}

function middleTag(turn: OwnerTurn): AnchorTag {
	if (turn.isAnswer) {
		return "answer";
	}
	return turn.isCorrection ? "correction" : "recent";
}

function middleTurns(turns: readonly OwnerTurn[]): OwnerTurn[] {
	const newest = turns.slice(1, -1).reverse();
	const routine = newest.filter((turn) => !priority(turn));
	return [
		...newest.filter(priority),
		...routine.filter((turn) => !isShortAckText(turn.text, 0)),
		...routine.filter((turn) => isShortAckText(turn.text, 0)),
	];
}

function chooseAnchors(
	turns: readonly OwnerTurn[],
	options: SelectionOptions,
): Map<OwnerTurn, SelectedAnchorRecord> {
	const chosen = new Map<OwnerTurn, SelectedAnchorRecord>();
	const latest = turns.at(-1);
	if (latest === undefined) {
		return chosen;
	}
	const last = anchor(latest, "latest", options.maxAnchorChars);
	chosen.set(latest, last);
	let room = options.maxAnchorChars - last.chars;
	const first = turns[0];
	if (first === undefined || first === latest || options.maxOwnerTurns < 2 || room <= 0) {
		return chosen;
	}
	const middle = middleTurns(turns);
	const competing = middle
		.slice(0, options.maxOwnerTurns - 2)
		.reduce((sum, turn) => sum + turn.text.length, 0);
	const rootCap =
		first.text.length + competing <= room
			? room
			: Math.max(400, Math.floor(options.maxAnchorChars * 0.25));
	const root = anchor(first, "root", Math.min(room, rootCap));
	chosen.set(first, root);
	room -= root.chars;
	for (const turn of middle) {
		if (chosen.size >= options.maxOwnerTurns) {
			break;
		}
		if (turn.text.length <= room) {
			chosen.set(turn, anchor(turn, middleTag(turn)));
			room -= turn.text.length;
		}
	}
	return chosen;
}

export function selectVerbatimAnchors(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: SelectionOptions,
): HandoffAnchorSelection {
	const turns = ownerTurns(
		entries,
		branchView(entries, projected, options.ownerQuestionRegistered),
		0,
	);
	const chosen = chooseAnchors(turns, options);
	const anchors: SelectedAnchorRecord[] = [];
	const pruned: PrunedAnchorRecord[] = [];
	for (const turn of turns) {
		const selected = chosen.get(turn);
		if (selected !== undefined) {
			anchors.push(selected);
		} else {
			pruned.push({
				id: turn.id,
				timestamp: turn.timestamp,
				chars: turn.text.length,
				isCorrection: turn.isCorrection,
				preview: excerpt(turn.text, 120).replace(/\s+/gu, " ").trim(),
			});
		}
	}
	return {
		anchors,
		pruned,
		totalOwnerTurns: turns.length,
		keptOwnerTurns: anchors.length,
		prunedOwnerTurns: pruned.length,
		prunedCorrectionCount: pruned.filter((turn) => turn.isCorrection).length,
		anchorChars: anchors.reduce((sum, turn) => sum + turn.chars, 0),
		clippedTurns: anchors.filter((turn) => turn.clipped).length,
		latestOwnerTurn: anchors.at(-1),
	};
}

function recent(paths: readonly string[], limit: number): string[] {
	return [...new Set(paths.toReversed())].slice(0, limit);
}

function workspacePath(path: string, cwd: string | undefined): string {
	if (cwd === undefined) {
		return normalize(path);
	}
	const full = resolve(cwd, path);
	return inside(cwd, full) ? relative(cwd, full) : full;
}

function mutations(
	tool: string,
	input: unknown,
	receipt: MessageLike,
	targets: ReadonlyMap<string, string>,
): string[] {
	if (tool === "write" || tool === "edit") {
		const target = replayTarget(targets, receipt.toolCallId, receipt.details);
		if (target !== undefined && receipt.isError !== true) {
			return [target];
		}
	} else if (!["apply_patch", "replace_text", "write_files"].includes(tool)) {
		return [];
	}
	const operations = verifiedNoteOperations(tool, input, {
		isError: receipt.isError === true,
		details: receipt.details,
	});
	return operations.flatMap(({ path }) => {
		const resolved = tool === "write" || tool === "edit" ? legacyCorePath(path) : path;
		return resolved === undefined || resolved === "" ? [] : [resolved];
	});
}

function nestedMutations(entry: EntryLike, targets: ReadonlyMap<string, string>): string[] {
	const calls =
		backgroundCodemodeCalls(entry) ?? nestedToolCalls(entry.message?.nestedCalls) ?? [];
	return calls.flatMap((call) => {
		if (!isRecord(call) || call.status !== "ok" || typeof call.name !== "string") {
			return [];
		}
		return mutations(
			call.name,
			call.arguments,
			{ toolCallId: presentText(call.id), details: call.details ?? call.result },
			targets,
		);
	});
}

function directMutations(
	call: ToolCallLike | undefined,
	receipt: MessageLike,
	targets: ReadonlyMap<string, string>,
): string[] {
	if (call?.namespace !== undefined || receipt.namespace !== undefined) {
		return [];
	}
	return mutations(
		call?.name ?? receipt.toolName ?? "",
		call?.executionArguments ?? call?.arguments,
		receipt,
		targets,
	);
}

function changedPaths(entries: readonly EntryLike[]): string[] {
	const targets = fileTargets(entries);
	const pending = new Map<string | ToolCallLike, ToolCallLike>();
	const paths: string[] = [];
	for (const entry of entries) {
		const message = entry.message;
		if (message?.role === "assistant") {
			for (const call of toolCalls(message.content)) {
				pending.set(call.id ?? call, call);
			}
		} else if (message?.role === "toolResult") {
			const id = message.toolCallId ?? "";
			paths.push(...directMutations(pending.get(id), message, targets));
			pending.delete(id);
		}
		paths.push(...nestedMutations(entry, targets));
	}
	return paths;
}

export function collectObservedArtifacts(
	entries: readonly EntryLike[],
	{ cwd, notes }: ArtifactOptions,
): ObservedArtifacts {
	const { touches } = sessionNoteTouches({
		branch: entries,
		allEntries: notes?.entries ?? entries,
		projected: [],
		retained: new Set(),
		sessionDir: notes?.binding === undefined ? undefined : scopeDirectory(notes.binding),
	});
	return {
		touchedNotes: recent(
			scopeRecoveryTouches(touches, notes).map((touch) => touch.notePath),
			12,
		),
		changedFiles: recent(
			changedPaths(entries).map((path) => workspacePath(path, cwd)),
			20,
		),
	};
}

function latestAssistantText(entries: readonly EntryLike[], view: BranchView): string | undefined {
	for (const entry of entries.toReversed()) {
		const message = entry.message;
		if (
			message?.role !== "assistant" ||
			(message.stopReason !== undefined &&
				message.stopReason !== "stop" &&
				message.stopReason !== "length")
		) {
			continue;
		}
		const text = textOf(visibleEntry(entry, view)?.message?.content).trim();
		if (text !== "") {
			return clip(text, 1_500);
		}
	}
	return undefined;
}

type Outcome = Pick<RunTriggerDecision, "decision" | "reason">;
function workProgressed(artifacts: ObservedArtifacts, options: TriggerOptions): boolean {
	return (
		options.updateOnFileChanges &&
		(artifacts.changedFiles.length > 0 || artifacts.touchedNotes.length > 0)
	);
}

function runOutcome(
	turns: readonly OwnerTurn[],
	artifacts: ObservedArtifacts,
	options: TriggerOptions,
): Outcome {
	if (turns.some(priority)) {
		return { decision: "trigger", reason: "owner-correction" };
	}
	const latest = turns.at(-1);
	const interval = options.runsSinceDigest >= options.minIntervalRuns;
	const due = interval || options.previousLeafId === undefined;
	const progressed = workProgressed(artifacts, options);
	const throttled: Outcome = { decision: "skip", reason: "interval-throttled" };
	const progress: Outcome = { decision: "trigger", reason: "work-progressed" };
	if (latest === undefined) {
		if (!progressed) {
			return { decision: "skip", reason: "no-material-change" };
		}
		return due ? progress : throttled;
	}
	if (isShortAckText(latest.text, options.minOwnerChars)) {
		return progressed && interval ? progress : { decision: "skip", reason: "owner-ack" };
	}
	return due ? { decision: "trigger", reason: "owner-request" } : throttled;
}

function abortedRun(entries: readonly EntryLike[], options: TriggerOptions): boolean {
	const stop = entries.findLast((entry) => entry.message?.role === "assistant")?.message
		?.stopReason;
	return options.aborted || stop === "aborted" || stop === "error";
}

export function evaluateRunTrigger(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: TriggerOptions,
): RunTriggerDecision {
	const force = options.force === true;
	const start =
		force || options.previousLeafId === undefined
			? 0
			: entries.findIndex((entry) => entry.id === options.previousLeafId) + 1;
	const added = entries.slice(start);
	if (!force && abortedRun(added, options)) {
		return { decision: "skip", reason: "aborted-run", changedFiles: [], touchedNotes: [] };
	}
	const view = branchView(entries, projected, options.ownerQuestionRegistered);
	const turns = ownerTurns(entries, view, start);
	const artifacts = collectObservedArtifacts(added, options);
	const outcome: Outcome = force
		? { decision: "trigger", reason: "owner-request" }
		: runOutcome(turns, artifacts, options);
	return {
		...outcome,
		...artifacts,
		latestOwnerText: turns.at(-1)?.text,
		latestAssistantText: latestAssistantText(added, view),
	};
}
