import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import {
	isRecord,
	optionalString,
	presentText,
	unknownArray,
	type EntryLike,
	type MessageLike,
} from "./contracts.ts";
import { backgroundCodemodeCalls, isMediaPart, nestedToolCalls, textOf } from "./message-text.ts";
import {
	fileTargets,
	isCoreFileTool,
	legacyCorePath,
	replayTarget,
	type CoreFileTool as CoreOp,
} from "./core-tool-paths.ts";
import { verifiedNoteOperations } from "./note-tool-effects.ts";
import { pathComparisonKey } from "./paths.ts";
import { callsById, type LinkedCall, type RecoveryEntry } from "./recovery-results.ts";

const HEADER = "Working set (compacted window; verify live state if modified):";
const FILE_TOOLS = new Set(["read", "apply_patch", "replace_text", "write_files", "edit", "write"]);

/** Use the saved execution directory, not today's directory, for historical relative paths. */
export function entryDirectories(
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

export function backgroundReceipt(entry: EntryLike): RecoveryEntry["background"] {
	const calls = backgroundCodemodeCalls(entry);
	if (calls === undefined) {
		return;
	}
	const runId = isRecord(entry.details) ? optionalString(entry.details.runId) : undefined;
	return { runId, calls };
}

export type PreparationFileOps = {
	readonly read?: ReadonlySet<string> | readonly string[] | undefined;
	readonly written?: ReadonlySet<string> | readonly string[] | undefined;
	readonly edited?: ReadonlySet<string> | readonly string[] | undefined;
};
type LineRange = { readonly start: number; readonly end: number };
type FileActivity = {
	readonly path: string;
	readonly edit: boolean;
	readonly range?: LineRange | undefined;
};
type FileCoverage = {
	displayPath: string;
	edited: boolean;
	read: boolean;
	ranges: LineRange[];
};

function pathKey(path: string, cwd: string | undefined, allowRelative = false): string | undefined {
	if (path === "") {
		return undefined;
	}
	if (isAbsolute(path)) {
		return normalize(path);
	}
	if (allowRelative && (cwd === undefined || !isAbsolute(cwd))) {
		return join(cwd ?? "", path);
	}
	return cwd === undefined ? undefined : resolve(cwd, path);
}

function activityPath(
	tool: string,
	path: string,
	cwd: string | undefined,
	allowRelative = false,
): string | undefined {
	const resolved = isCoreFileTool(tool) ? legacyCorePath(path) : path;
	return resolved === undefined ? undefined : pathKey(resolved, cwd, allowRelative);
}

function lineNumber(value: unknown): number | undefined {
	// Pi validates a clone; the persisted assistant call may still contain numeric strings.
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof number === "number" && Number.isSafeInteger(number) ? number : undefined;
}

/** Both hosts report the actual output line count when a text read hits their own cap. */
function returnedLines(receipt: MessageLike): number | undefined {
	const details = isRecord(receipt.details) ? receipt.details : undefined;
	return isRecord(details?.truncation) ? lineNumber(details.truncation.outputLines) : undefined;
}

function measuredRange(
	text: string,
	start: number,
	limit: number,
	truncatedLines: number | undefined,
): LineRange | undefined {
	const fallback =
		/^\[Offset \d+ is past the end: the file has \d+ lines\.(?: Reading from line (\d+) instead\.)?\](?:\n\n)?/u.exec(
			text,
		);
	const first = fallback === null ? start : Number(fallback[1]);
	const body = text.slice(fallback?.[0].length ?? 0);
	// A continuation footer without truncation is only appended after the requested limit is met.
	const lines = truncatedLines ?? Math.min(truncateHead(body).totalLines, limit);
	const end = first + lines - 1;
	return lines > 0 && Number.isSafeInteger(end) ? { start: first, end } : undefined;
}

function readRange(input: unknown, receipt: MessageLike): LineRange | undefined {
	const args = isRecord(input) ? input : {};
	const text = textOf(receipt);
	if (
		(args.json !== undefined && args.json !== null) ||
		text === "" ||
		unknownArray(receipt.content)?.some(isMediaPart) === true ||
		// When conversion or resizing fails, Pi returns just the caption (with or without a path) and notice.
		/^Read image file (?:.* )?\[image\/[^\]\n]+\]\n\[Image omitted: [^\n]+\]$/su.test(text)
	) {
		return undefined;
	}
	return measuredRange(
		text,
		Math.max(1, lineNumber(args.offset) ?? 1),
		lineNumber(args.limit) ?? Number.MAX_SAFE_INTEGER,
		returnedLines(receipt),
	);
}

type MutationWindow = { readonly sinceIndex: number; readonly allowRelative: boolean };
type FileLocation = {
	readonly cwd: string | undefined;
	readonly target: string | undefined;
	readonly mutations?: MutationWindow | undefined;
};

function activities(
	name: string | undefined,
	input: unknown,
	receipt: MessageLike,
	{ cwd, target, mutations }: FileLocation,
): FileActivity[] {
	if (
		name === undefined ||
		!FILE_TOOLS.has(name) ||
		(mutations !== undefined && name === "read")
	) {
		return [];
	}
	return verifiedNoteOperations(name, input, {
		isError: receipt.isError === true,
		details: receipt.details,
	}).flatMap((op) => {
		const path =
			isCoreFileTool(name) && target !== undefined
				? target
				: activityPath(name, op.path, cwd, mutations?.allowRelative);
		if (path === undefined) {
			return [];
		}
		const edit = op.action !== "read";
		return [{ path, edit, range: edit ? undefined : readRange(input, receipt) }];
	});
}

function changedDirectory(
	args: unknown,
	cwd: string | undefined,
	allowRelative = false,
): string | undefined {
	const path = isRecord(args) ? presentText(args.path) : undefined;
	if (path === undefined) {
		return undefined;
	}
	const expanded =
		path === "~" ||
		path.startsWith("~/") ||
		(process.platform === "win32" && path.startsWith("~\\"))
			? join(homedir(), path.slice(1))
			: path;
	return pathKey(expanded, cwd, allowRelative);
}

function addActivities(target: Map<string, FileCoverage>, list: readonly FileActivity[]): void {
	for (const activity of list) {
		addActivity(target, activity);
	}
}

type NestedCall = FileLocation & {
	readonly name: string | undefined;
	readonly args: unknown;
	readonly ok: boolean;
};

function recordNestedCall(
	call: NestedCall,
	targets: {
		readonly activity: Map<string, FileCoverage>;
		readonly prepared: Map<string, FileCoverage> | undefined;
		readonly coreReceipts: Readonly<Record<CoreOp, Map<string, CoreReceipt[]>>>;
	},
): void {
	if (targets.prepared !== undefined) {
		recordNestedCoreReceipt(targets.coreReceipts, call);
	}
	if (!call.ok) {
		return;
	}
	// Current Fitch Pi persists status and arguments, but not nested output. Keep the
	// path without claiming that the requested lines were returned or shown to the model.
	const list = activities(call.name, call.args, {}, call);
	addActivities(targets.activity, list);
	if (targets.prepared !== undefined) {
		addActivities(targets.prepared, list);
	}
}

function collectNestedCalls(
	receipt: RecoveryEntry,
	outerCall: LinkedCall | undefined,
	calls: readonly unknown[] | undefined,
	targets: {
		readonly hidden: Map<string, FileCoverage>;
		readonly visible: Map<string, FileCoverage>;
		readonly prepared: Map<string, FileCoverage>;
		readonly fileTargets: ReadonlyMap<string, string>;
		readonly mutations: MutationWindow | undefined;
		readonly coreReceipts: Readonly<Record<CoreOp, Map<string, CoreReceipt[]>>>;
	},
): void {
	if (calls === undefined) {
		return;
	}
	const nestedTargets = {
		activity: receipt.retained ? targets.visible : targets.hidden,
		prepared: receipt.prepared === false ? undefined : targets.prepared,
		coreReceipts: targets.coreReceipts,
	};
	let nestedCwd = outerCall === undefined ? receipt.cwd : outerCall.entry.cwd;
	for (const call of calls.filter(isRecord)) {
		const name = presentText(call.name);
		const ok = call.status === "ok";
		if (name === "change_dir") {
			nestedCwd = ok
				? changedDirectory(call.arguments, nestedCwd, targets.mutations?.allowRelative)
				: nestedCwd;
			continue;
		}
		const target = replayTarget(targets.fileTargets, call.id, call.details ?? call.result);
		recordNestedCall(
			{
				name,
				args: call.arguments,
				ok,
				cwd: nestedCwd,
				target,
				mutations: targets.mutations,
			},
			nestedTargets,
		);
	}
}

function addActivity(files: Map<string, FileCoverage>, activity: FileActivity): void {
	const key = pathComparisonKey(activity.path);
	const file = files.get(key) ?? {
		displayPath: activity.path,
		edited: false,
		read: false,
		ranges: [],
	};
	files.delete(key);
	files.set(key, file);
	file.displayPath = activity.path;
	file.edited ||= activity.edit;
	file.read ||= !activity.edit;
	if (activity.range !== undefined) {
		file.ranges.push(activity.range);
	}
}

function mergedRanges(ranges: readonly LineRange[]): LineRange[] {
	const merged: LineRange[] = [];
	for (const range of ranges.toSorted((a, b) => a.start - b.start)) {
		const last = merged.at(-1);
		if (last !== undefined && range.start <= last.end + 1) {
			merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
		} else {
			merged.push(range);
		}
	}
	return merged;
}

function uncoveredRanges(ranges: readonly LineRange[], visible: readonly LineRange[]): LineRange[] {
	let index = 0;
	return mergedRanges(ranges).flatMap((range) => {
		let { start } = range;
		const { end } = range;
		const result: LineRange[] = [];
		while (start <= end) {
			const covered = visible[index];
			if (covered === undefined || covered.start > end) {
				result.push({ start, end });
				break;
			}
			if (covered.end < start) {
				index++;
				continue;
			}
			if (covered.start > start) {
				result.push({ start, end: covered.start - 1 });
			}
			start = covered.end + 1;
		}
		return result;
	});
}

function readTag(file: FileCoverage, visible: FileCoverage | undefined): string | undefined {
	const ranges = uncoveredRanges(file.ranges, mergedRanges(visible?.ranges ?? []));
	if (ranges.length > 0) {
		return `read ${ranges.map(({ start, end }) => (start === end ? `L${start}` : `L${start}-${end}`)).join(", ")}`;
	}
	return file.read && file.ranges.length === 0 && visible?.read !== true ? "read" : undefined;
}

function fileLine(
	path: string,
	file: FileCoverage,
	visible: FileCoverage | undefined,
): string | undefined {
	const read = readTag(file, visible);
	const tags = read === undefined ? [] : [read];
	if (file.edited && visible?.edited !== true) {
		tags.push("edited");
	}
	if (tags.length === 0) {
		return undefined;
	}
	const label = /[\r\n\t]/u.test(path) ? JSON.stringify(path) : path;
	return `${label} (${tags.join("; ")})`;
}

function directActivities(
	call: LinkedCall | undefined,
	message: MessageLike,
	target: string | undefined,
	mutations: MutationWindow | undefined,
): FileActivity[] {
	if (
		call === undefined ||
		call.block.namespace !== undefined ||
		message.namespace !== undefined
	) {
		return [];
	}
	return activities(
		call.block.name,
		call.block.executionArguments ?? call.block.arguments,
		message,
		{ cwd: call.entry.cwd, target, mutations },
	);
}

export type ReconciledFileLists = {
	readonly readFiles: readonly string[];
	readonly modifiedFiles: readonly string[];
};
type CoreReceipt = { readonly resolved: string | undefined; readonly ok: boolean };
type CoreReceipts = Readonly<Record<CoreOp, ReadonlyMap<string, readonly CoreReceipt[]>>>;

function unnamespacedCoreOp(
	call: LinkedCall | undefined,
	message: MessageLike,
): CoreOp | undefined {
	if (
		call === undefined ||
		call.block.namespace !== undefined ||
		message.namespace !== undefined
	) {
		return undefined;
	}
	return isCoreFileTool(call.block.name) ? call.block.name : undefined;
}

function coreCallReceipt(
	call: LinkedCall | undefined,
	message: MessageLike,
	target: string | undefined,
): { readonly op: CoreOp; readonly rawPath: string; readonly receipt: CoreReceipt } | undefined {
	const op = unnamespacedCoreOp(call, message);
	if (op === undefined || call === undefined) {
		return undefined;
	}
	const input = call.block.executionArguments ?? call.block.arguments;
	const path = isRecord(input) ? presentText(input.path) : undefined;
	if (path === undefined) {
		return undefined;
	}
	// Pi prepares fileOps from the original arguments, even after an execution rewrite.
	const rawPath = isRecord(call.block.arguments)
		? (presentText(call.block.arguments.path) ?? path)
		: path;
	const resolved = target ?? activityPath(op, path, call.entry.cwd);
	return { op, rawPath, receipt: { resolved, ok: message.isError !== true } };
}

function pushCoreReceipt(
	receipts: Readonly<Record<CoreOp, Map<string, CoreReceipt[]>>>,
	op: CoreOp,
	rawPath: string,
	receipt: CoreReceipt,
): void {
	const bucket = receipts[op];
	const list = bucket.get(rawPath);
	if (list === undefined) {
		bucket.set(rawPath, [receipt]);
	} else {
		list.push(receipt);
	}
}

function recordNestedCoreReceipt(
	receipts: Readonly<Record<CoreOp, Map<string, CoreReceipt[]>>>,
	call: NestedCall,
): void {
	if (!isCoreFileTool(call.name)) {
		return;
	}
	const rawPath = isRecord(call.args) ? presentText(call.args.path) : undefined;
	if (rawPath !== undefined) {
		const resolved = call.target ?? activityPath(call.name, rawPath, call.cwd);
		pushCoreReceipt(receipts, call.name, rawPath, { resolved, ok: call.ok });
	}
}

function recordCoreReceipt(
	receipts: Readonly<Record<CoreOp, Map<string, CoreReceipt[]>>>,
	call: LinkedCall | undefined,
	message: MessageLike,
	target: string | undefined,
): void {
	const entry = coreCallReceipt(call, message, target);
	if (entry !== undefined) {
		pushCoreReceipt(receipts, entry.op, entry.rawPath, entry.receipt);
	}
}

function preparedReceipt(entry: RecoveryEntry, call: LinkedCall | undefined): boolean {
	return entry.prepared !== false || call?.entry.prepared === true;
}
function backgroundCaller(
	entry: RecoveryEntry,
	calls: ReadonlyMap<string, LinkedCall>,
): LinkedCall | undefined {
	const runId = entry.background?.runId;
	return runId === undefined ? undefined : calls.get(runId);
}
function collectFiles(
	entries: readonly RecoveryEntry[],
	covered: ReadonlySet<RecoveryEntry>,
	targetPaths: ReadonlyMap<string, string>,
	mutations?: MutationWindow,
) {
	const calls = callsById(entries);
	const hidden = new Map<string, FileCoverage>();
	const visible = new Map<string, FileCoverage>();
	const prepared = new Map<string, FileCoverage>();
	const coreReceipts = {
		read: new Map<string, CoreReceipt[]>(),
		write: new Map<string, CoreReceipt[]>(),
		edit: new Map<string, CoreReceipt[]>(),
	};
	const targets = {
		hidden,
		visible,
		prepared,
		coreReceipts,
		fileTargets: targetPaths,
		mutations,
	};
	// Link calls across the full branch, but count work when the receipt arrives.
	for (const entry of mutations === undefined ? entries : entries.slice(mutations.sinceIndex)) {
		if (entry.background !== undefined) {
			collectNestedCalls(
				entry,
				backgroundCaller(entry, calls),
				entry.background.calls,
				targets,
			);
			continue;
		}
		const message = entry.message;
		if (message?.role !== "toolResult") {
			continue;
		}
		const call = calls.get(message.toolCallId ?? "");
		const direct = entry.retained || covered.has(entry) ? visible : hidden;
		const inPrepared = preparedReceipt(entry, call);
		const target = replayTarget(targetPaths, message.toolCallId, message.details);
		const directList = directActivities(call, message, target, mutations);
		addActivities(direct, directList);
		if (inPrepared) {
			addActivities(prepared, directList);
			recordCoreReceipt(coreReceipts, call, message, target);
		}
		collectNestedCalls(entry, call, nestedToolCalls(message.nestedCalls), targets);
	}
	return { hidden, visible, prepared, coreReceipts: coreReceipts satisfies CoreReceipts };
}

export function collectModifiedFiles(
	entries: readonly EntryLike[],
	{
		cwd,
		sinceIndex = 0,
	}: { readonly cwd?: string | undefined; readonly sinceIndex?: number | undefined } = {},
): string[] {
	const directories = entryDirectories(entries, cwd);
	const branch = entries.map((entry): RecoveryEntry => {
		const background = backgroundReceipt(entry);
		return {
			retained: false,
			prepared: false,
			cwd: directories.get(entry.id ?? "") ?? cwd,
			...(background === undefined ? { message: entry.message } : { background }),
		};
	});
	const { hidden } = collectFiles(branch, new Set(), fileTargets(entries), {
		sinceIndex,
		allowRelative: cwd === undefined,
	});
	return [...hidden.values()].filter((file) => file.edited).map((file) => file.displayPath);
}

function confirmedAt(
	key: string,
	prepared: ReadonlyMap<string, FileCoverage>,
	edit: boolean,
): boolean {
	return prepared.get(key)?.[edit ? "edited" : "read"] === true;
}

function resolvedPreparedTargets(
	rawPath: string,
	matched: readonly CoreReceipt[] | undefined,
	options: {
		readonly edit: boolean;
		readonly cwd: string | undefined;
		readonly prepared: ReadonlyMap<string, FileCoverage>;
	},
): string[] {
	if (matched !== undefined) {
		return matched.flatMap((receipt) =>
			receipt.resolved !== undefined &&
			(receipt.ok ||
				confirmedAt(pathComparisonKey(receipt.resolved), options.prepared, options.edit))
				? [receipt.resolved]
				: [],
		);
	}
	// Preserve literal paths reported by editing extensions (e.g., U+00A0 in filenames).
	const resolved = pathKey(rawPath, options.cwd);
	return resolved === undefined ? [] : [resolved];
}

function addPreparedOps(
	target: Map<string, FileCoverage>,
	paths: ReadonlySet<string> | readonly string[] | undefined,
	options: {
		readonly op: CoreOp;
		readonly cwd: string | undefined;
		readonly collected: {
			readonly prepared: ReadonlyMap<string, FileCoverage>;
			readonly coreReceipts: CoreReceipts;
		};
	},
): Map<string, string> {
	const accepted = new Map<string, string>();
	if (paths === undefined) {
		return accepted;
	}
	const edit = options.op !== "read";
	const byRaw = options.collected.coreReceipts[options.op];
	for (const rawPath of paths) {
		const targets = resolvedPreparedTargets(rawPath, byRaw.get(rawPath), {
			edit,
			cwd: options.cwd,
			prepared: options.collected.prepared,
		});
		for (const resolved of targets) {
			accepted.set(pathComparisonKey(resolved), resolved);
			addActivity(target, { path: resolved, edit });
		}
	}
	return accepted;
}

function mergePreparedFileOps(
	collected: {
		readonly hidden: Map<string, FileCoverage>;
		readonly prepared: ReadonlyMap<string, FileCoverage>;
		readonly coreReceipts: CoreReceipts;
	},
	options: {
		readonly fileOps: PreparationFileOps | undefined;
		readonly cwd: string | undefined;
	},
): {
	readonly files: Map<string, FileCoverage>;
	readonly fileLists: ReconciledFileLists;
} {
	const { hidden } = collected;
	if (options.fileOps === undefined) {
		return { files: hidden, fileLists: { readFiles: [], modifiedFiles: [] } };
	}
	const merged = new Map<string, FileCoverage>();
	const acceptedReads = addPreparedOps(merged, options.fileOps.read, {
		op: "read",
		cwd: options.cwd,
		collected,
	});
	const acceptedWrites = addPreparedOps(merged, options.fileOps.written, {
		op: "write",
		cwd: options.cwd,
		collected,
	});
	const acceptedEdits = addPreparedOps(merged, options.fileOps.edited, {
		op: "edit",
		cwd: options.cwd,
		collected,
	});
	const modifiedByKey = new Map<string, string>([...acceptedEdits, ...acceptedWrites]);
	const readFiles: string[] = [];
	for (const [key, path] of acceptedReads) {
		if (!modifiedByKey.has(key)) {
			readFiles.push(path);
		}
	}
	for (const [key, file] of hidden) {
		const prior = merged.get(key);
		merged.delete(key);
		merged.set(key, {
			displayPath: file.displayPath,
			edited: file.edited || prior?.edited === true,
			read: file.read || prior?.read === true,
			ranges: [...file.ranges],
		});
	}
	return {
		files: merged,
		fileLists: { readFiles, modifiedFiles: [...modifiedByKey.values()] },
	};
}

/**
 * Reconcile prepared file operations once against projected tool receipts, returning both the
 * bounded working-set text and the confirmed read/modified file lists for compaction details.
 */
export function workingSet(
	entries: readonly RecoveryEntry[],
	covered: ReadonlySet<RecoveryEntry>,
	limit: number,
	options?: {
		readonly fileOps?: PreparationFileOps | undefined;
		readonly fileTargets?: ReadonlyMap<string, string>;
		readonly cwd?: string | undefined;
	},
): { readonly index: string | undefined; readonly fileLists: ReconciledFileLists } {
	const collected = collectFiles(entries, covered, options?.fileTargets ?? new Map());
	const { files, fileLists } = mergePreparedFileOps(collected, {
		fileOps: options?.fileOps,
		cwd: options?.cwd,
	});
	if (limit <= HEADER.length) {
		return { index: undefined, fileLists };
	}
	const lines = [HEADER];
	let used = HEADER.length;
	for (const [key, file] of [...files].toReversed()) {
		const line = fileLine(file.displayPath, file, collected.visible.get(key));
		if (line !== undefined && used + line.length + 1 <= limit) {
			lines.push(line);
			used += line.length + 1;
		}
	}
	return { index: lines.length > 1 ? lines.join("\n") : undefined, fileLists };
}
