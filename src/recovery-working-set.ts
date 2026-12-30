import { homedir } from "node:os";
import {
	isRecord,
	optionalString,
	presentText,
	unknownArray,
	type EntryLike,
	type MessageLike,
} from "./contracts.ts";
import {
	backgroundCodemodeCalls,
	isMediaPart,
	nestedResultCalls,
	textOf,
	toolCalls,
} from "./message-text.ts";
import {
	isCoreFileTool,
	legacySpelling,
	normalizeCoreToolPath,
	type CoreFileTool as CoreOp,
} from "./core-tool-paths.ts";
import { verifiedNoteOperations } from "./note-tool-effects.ts";
import {
	hasWindowsDrivePrefix,
	isFullyQualifiedWindowsPath,
	pathComparisonKey,
	platformPath,
} from "./paths.ts";
import {
	hasWindowsJournalPathSyntax,
	nestedArgs,
	nestedCallFailed,
} from "./recovery-note-touches.ts";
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
			absolutePath(entry.details.cwd)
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
	readonly confirmed?: ReconciledFileLists;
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
	unrangedRead: boolean;
	ranges: LineRange[];
	order: number;
};
type TouchClock = { next: number };
function clock(): TouchClock {
	return { next: 0 };
}

function pathPlatform(path: string, cwd?: string, fallback = process.platform): NodeJS.Platform {
	if (
		hasWindowsJournalPathSyntax(path, fallback) ||
		/^file:\/\/\/[A-Za-z]:[/\\]/u.test(path) ||
		(cwd !== undefined &&
			hasWindowsJournalPathSyntax(cwd, fallback) &&
			isFullyQualifiedWindowsPath(cwd))
	) {
		return "win32";
	}
	if (cwd?.startsWith("/") === true || (fallback !== "win32" && path.startsWith("/"))) {
		return "linux";
	}
	return fallback;
}

function absolutePath(path: string, platform = pathPlatform(path)): boolean {
	return platform === "win32"
		? isFullyQualifiedWindowsPath(path)
		: platformPath(platform).isAbsolute(path);
}

function activityKey(path: string): string {
	return pathComparisonKey(path, pathPlatform(path));
}

function pathKey(
	path: string,
	cwd: string | undefined,
	platform = pathPlatform(path, cwd),
): string | undefined {
	if (path === "") {
		return undefined;
	}
	const api = platformPath(platform);
	if (absolutePath(path, platform)) {
		return api.normalize(path);
	}
	if (cwd === undefined || (platform === "win32" && !isFullyQualifiedWindowsPath(cwd))) {
		return undefined;
	}
	// win32.resolve otherwise consults this process's per-drive working directory.
	if (
		hasWindowsDrivePrefix(path) &&
		path.slice(0, 2).toLowerCase() !== cwd.slice(0, 2).toLowerCase()
	) {
		return undefined;
	}
	return api.resolve(cwd, path);
}

function normalizedActivityPath(
	path: string,
	cwd: string | undefined,
	platform: NodeJS.Platform,
): string | undefined {
	let home = homedir();
	if (
		platform === "win32" &&
		!isFullyQualifiedWindowsPath(home) &&
		/^(?:~$|~[/\\])/u.test(path)
	) {
		// An archived Windows session cannot use the replay host's POSIX home.
		const profile = /^[A-Za-z]:[/\\](?:Users|Documents and Settings)[/\\][^/\\]+/iu.exec(
			cwd ?? "",
		)?.[0];
		if (profile === undefined) {
			return undefined;
		}
		home = profile;
	}
	const normalized = normalizeCoreToolPath(path, platform, home);
	return path.startsWith("file://") && path === normalized ? undefined : normalized;
}

function activityPath(
	tool: string,
	path: string,
	cwd: string | undefined,
	fallback?: NodeJS.Platform,
): string | undefined {
	const spelling = isCoreFileTool(tool) || tool === "change_dir" ? legacySpelling(path) : path;
	const platform = pathPlatform(spelling, cwd, fallback);
	const resolved = normalizedActivityPath(spelling, cwd, platform);
	return resolved === undefined ? undefined : pathKey(resolved, cwd, platform);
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

function countLines(body: string): number {
	let lines = Number(body.length > 0 && !body.endsWith("\n"));
	for (
		let newline = body.indexOf("\n");
		newline >= 0;
		newline = body.indexOf("\n", newline + 1)
	) {
		lines++;
	}
	return lines;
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
	const lines = truncatedLines ?? Math.min(countLines(body), limit);
	const end = first + lines - 1;
	return lines > 0 && Number.isSafeInteger(end) ? { start: first, end } : undefined;
}

function readRange(input: unknown, receipt: MessageLike): LineRange | undefined {
	const args = isRecord(input) ? input : {};
	const text = textOf(receipt);
	if (
		args.json === true ||
		isRecord(args.json) ||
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

type FileLocation = {
	readonly cwd: string | undefined;
	readonly target: string | undefined;
};

function activities(
	name: string | undefined,
	input: unknown,
	receipt: MessageLike,
	{ cwd, target }: FileLocation,
): FileActivity[] {
	if (name === undefined || !FILE_TOOLS.has(name)) {
		return [];
	}
	return verifiedNoteOperations(name, input, {
		isError: receipt.isError === true,
		details: receipt.details,
	}).flatMap((op) => {
		const path =
			isCoreFileTool(name) && target !== undefined
				? target
				: activityPath(name, op.path, cwd);
		if (path === undefined) {
			return [];
		}
		const edit = op.action !== "read";
		return [{ path, edit, range: edit ? undefined : readRange(input, receipt) }];
	});
}

function addActivities(
	target: Map<string, FileCoverage>,
	list: readonly FileActivity[],
	order: TouchClock,
): void {
	for (const activity of list) {
		addActivity(target, activity, order.next++);
	}
}

type NestedCall = FileLocation & {
	readonly name: string | undefined;
	readonly args: unknown;
	readonly ok: boolean;
	readonly details?: unknown;
};

function recordNestedCall(
	call: NestedCall,
	targets: {
		readonly activity: Map<string, FileCoverage>;
		readonly prepared: Map<string, FileCoverage> | undefined;
		readonly coreReceipts: Readonly<Record<CoreOp, Map<string, CoreReceipt[]>>>;
		readonly order: TouchClock;
	},
): void {
	if (targets.prepared !== undefined) {
		recordNestedCoreReceipt(targets.coreReceipts, call);
	}
	if (!call.ok) {
		return;
	}
	// Nested receipt details can confirm mutations without proving which read lines were shown.
	const list = activities(call.name, call.args, { details: call.details }, call);
	addActivities(targets.activity, list, targets.order);
	if (targets.prepared !== undefined) {
		addActivities(targets.prepared, list, clock());
	}
}

function hasChangeDir(calls: readonly unknown[]): boolean {
	return calls.some(
		(call) =>
			isRecord(call) &&
			call.namespace === undefined &&
			!nestedCallFailed(call) &&
			call.name === "change_dir",
	);
}

function changedDirectory(
	args: Readonly<Record<string, unknown>>,
	cwd: string | undefined,
	platform: NodeJS.Platform,
): string | undefined {
	const path = presentText(args.path);
	return path === undefined ? undefined : activityPath("change_dir", path, cwd, platform);
}

function collectNestedCalls(
	receipt: RecoveryEntry,
	outerCall: LinkedCall | undefined,
	calls: readonly unknown[] | undefined,
	targets: {
		readonly hidden: Map<string, FileCoverage>;
		readonly visible: Map<string, FileCoverage>;
		readonly prepared: Map<string, FileCoverage>;
		readonly covered: ReadonlySet<RecoveryEntry>;
		readonly fileTargets: ReadonlyMap<string, string>;
		readonly coreReceipts: Readonly<Record<CoreOp, Map<string, CoreReceipt[]>>>;
		readonly order: TouchClock;
	},
): void {
	if (calls === undefined) {
		return;
	}
	const nestedTargets = {
		activity:
			receipt.retained || targets.covered.has(receipt) ? targets.visible : targets.hidden,
		prepared: preparedReceipt(receipt, outerCall) ? targets.prepared : undefined,
		coreReceipts: targets.coreReceipts,
		order: targets.order,
	};
	// A completion-time receipt already reflects nested change_dir. Without the launch
	// caller, relative paths before an absolute change_dir have no reliable base.
	let nestedCwd = outerCall?.entry.cwd ?? (hasChangeDir(calls) ? undefined : receipt.cwd);
	const directoryPlatform = pathPlatform(receipt.cwd ?? "");
	for (const call of calls) {
		if (!isRecord(call) || call.namespace !== undefined) {
			continue;
		}
		const name = presentText(call.name);
		const args = nestedArgs(call);
		const ok = !nestedCallFailed(call);
		if (name === "change_dir") {
			if (ok) {
				nestedCwd = changedDirectory(args, nestedCwd, directoryPlatform);
			}
			continue;
		}
		const details = call.details ?? call.result;
		const target = activityTarget(targets.fileTargets, call.id, details);
		recordNestedCall(
			{
				name,
				args,
				ok,
				details,
				cwd: nestedCwd,
				target,
			},
			nestedTargets,
		);
	}
}

function addActivity(
	files: Map<string, FileCoverage>,
	activity: FileActivity,
	order: number,
): void {
	const key = activityKey(activity.path);
	const file = files.get(key) ?? {
		displayPath: activity.path,
		edited: false,
		read: false,
		unrangedRead: false,
		ranges: [],
		order,
	};
	files.delete(key);
	files.set(key, file);
	file.displayPath = activity.path;
	file.edited ||= activity.edit;
	file.read ||= !activity.edit;
	file.unrangedRead ||= !activity.edit && activity.range === undefined;
	file.order = order;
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

function readTags(file: FileCoverage, visible: FileCoverage | undefined): string[] {
	const tags = file.unrangedRead && visible?.unrangedRead !== true ? ["read"] : [];
	const ranges = uncoveredRanges(file.ranges, mergedRanges(visible?.ranges ?? []));
	if (ranges.length > 0) {
		tags.push(
			`read ${ranges.map(({ start, end }) => (start === end ? `L${start}` : `L${start}-${end}`)).join(", ")}`,
		);
	}
	return tags;
}

function fileLine(
	path: string,
	file: FileCoverage,
	visible: FileCoverage | undefined,
): string | undefined {
	const tags = readTags(file, visible);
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
		{ cwd: call.entry.cwd, target },
	);
}

export type ReconciledFileLists = {
	readonly readFiles: readonly string[];
	readonly modifiedFiles: readonly string[];
};
export function compactionFileLists(entry: EntryLike | undefined): ReconciledFileLists | undefined {
	if (!isRecord(entry?.details)) {
		return undefined;
	}
	const readFiles = (unknownArray(entry.details.readFiles) ?? []).filter(
		(file) => typeof file === "string",
	);
	const modifiedFiles = (unknownArray(entry.details.modifiedFiles) ?? []).filter(
		(file) => typeof file === "string",
	);
	return readFiles.length + modifiedFiles.length === 0 ? undefined : { readFiles, modifiedFiles };
}

function activityTarget(
	targets: ReadonlyMap<string, string>,
	id: unknown,
	details: unknown,
): string | undefined {
	if (isRecord(details)) {
		for (const target of [details.workingTarget, details.workingPath]) {
			const resolved = typeof target === "string" ? pathKey(target, undefined) : undefined;
			if (resolved !== undefined) {
				return resolved;
			}
		}
	}
	return typeof id === "string" ? targets.get(id) : undefined;
}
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
function recordNamespacedCalls(content: unknown, namespaced: Set<string>): void {
	for (const call of toolCalls(content)) {
		if (call.id !== undefined && call.namespace !== undefined) {
			namespaced.add(call.id);
		}
	}
}
function hasLocalNestedChangeDir(entry: EntryLike, namespacedCalls: ReadonlySet<string>): boolean {
	const { message } = entry;
	if (message?.role === "toolResult") {
		return (
			message.namespace === undefined &&
			!namespacedCalls.has(message.toolCallId ?? "") &&
			hasChangeDir(nestedResultCalls(message) ?? [])
		);
	}
	const background = backgroundReceipt(entry);
	return (
		background !== undefined &&
		!namespacedCalls.has(background.runId ?? "") &&
		hasChangeDir(background.calls)
	);
}
export function sessionHasChangeDir(entries: readonly EntryLike[]): boolean {
	const namespacedCalls = new Set<string>();
	return entries.some((entry) => {
		if (
			entry.customType === "change-working-dir:context" &&
			isRecord(entry.details) &&
			typeof entry.details.cwd === "string" &&
			absolutePath(entry.details.cwd)
		) {
			return true;
		}
		const { message } = entry;
		if (message?.role === "assistant") {
			recordNamespacedCalls(message.content, namespacedCalls);
		}
		return hasLocalNestedChangeDir(entry, namespacedCalls);
	});
}

function collectFiles(
	entries: readonly RecoveryEntry[],
	covered: ReadonlySet<RecoveryEntry>,
	targetPaths: ReadonlyMap<string, string>,
	calls: ReadonlyMap<string, LinkedCall> = callsById(entries),
) {
	const hidden = new Map<string, FileCoverage>();
	const visible = new Map<string, FileCoverage>();
	const prepared = new Map<string, FileCoverage>();
	const coreReceipts = {
		read: new Map<string, CoreReceipt[]>(),
		write: new Map<string, CoreReceipt[]>(),
		edit: new Map<string, CoreReceipt[]>(),
	};
	const order = clock();
	const targets = {
		hidden,
		visible,
		prepared,
		coreReceipts,
		fileTargets: targetPaths,
		covered,
		order,
	};
	for (const entry of entries) {
		if (entry.background !== undefined) {
			const caller = backgroundCaller(entry, calls);
			if (caller?.block.namespace === undefined) {
				collectNestedCalls(entry, caller, entry.background.calls, targets);
			}
			continue;
		}
		const message = entry.message;
		if (message?.role !== "toolResult") {
			continue;
		}
		const call = calls.get(message.toolCallId ?? "");
		const direct = entry.retained || covered.has(entry) ? visible : hidden;
		const inPrepared = preparedReceipt(entry, call);
		const target = activityTarget(targetPaths, message.toolCallId, message.details);
		const directList = directActivities(call, message, target);
		addActivities(direct, directList, order);
		if (inPrepared) {
			addActivities(prepared, directList, clock());
			recordCoreReceipt(coreReceipts, call, message, target);
		}
		if (call?.block.namespace === undefined && message.namespace === undefined) {
			collectNestedCalls(entry, call, nestedResultCalls(message), targets);
		}
	}
	return {
		hidden,
		visible,
		prepared,
		coreReceipts: coreReceipts satisfies CoreReceipts,
	};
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
		readonly changeDir: () => boolean;
		readonly prepared: ReadonlyMap<string, FileCoverage>;
	},
): string[] {
	if (matched !== undefined) {
		return matched.flatMap((receipt) =>
			receipt.resolved !== undefined &&
			(receipt.ok ||
				confirmedAt(activityKey(receipt.resolved), options.prepared, options.edit))
				? [receipt.resolved]
				: [],
		);
	}
	// Preserve literal paths reported by editing extensions (e.g., U+00A0 in filenames).
	const platform = pathPlatform(rawPath, options.cwd);
	const path = normalizedActivityPath(rawPath, options.cwd, platform);
	if (path === undefined) {
		return [];
	}
	const absolute = absolutePath(path, platform);
	const cwd =
		options.cwd !== undefined && !absolute && options.changeDir() ? undefined : options.cwd;
	const resolved = pathKey(path, cwd, platform);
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
			readonly changeDir: () => boolean;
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
			changeDir: options.collected.changeDir,
			prepared: options.collected.prepared,
		});
		for (const resolved of targets) {
			const key = activityKey(resolved);
			accepted.set(key, resolved);
			if (edit || !confirmedAt(key, options.collected.prepared, false)) {
				addActivity(target, { path: resolved, edit }, 0);
			}
		}
	}
	return accepted;
}

type TouchedFile = {
	order: number;
	hidden?: FileCoverage | undefined;
};

function touchedFiles(collected: {
	readonly hidden: Map<string, FileCoverage>;
	readonly visible: Map<string, FileCoverage>;
}): readonly (readonly [string, TouchedFile])[] {
	const touched = new Map<string, TouchedFile>();
	for (const [key, file] of collected.hidden) {
		touched.set(key, { order: file.order, hidden: file });
	}
	for (const [key, file] of collected.visible) {
		const existing = touched.get(key);
		if (existing === undefined) {
			touched.set(key, { order: file.order });
		} else {
			existing.order = Math.max(existing.order, file.order);
		}
	}
	return [...touched].toSorted((left, right) => left[1].order - right[1].order);
}

type AcceptedOps = {
	readonly reads: ReadonlyMap<string, string>;
	readonly writes: ReadonlyMap<string, string>;
	readonly edits: ReadonlyMap<string, string>;
};

function mergeTouchedCoverage(
	merged: ReadonlyMap<string, FileCoverage>,
	touched: readonly (readonly [string, TouchedFile])[],
): Map<string, FileCoverage> {
	const touchedKeys = new Set(touched.map(([key]) => key));
	const ordered = new Map<string, FileCoverage>();
	for (const [key, file] of merged) {
		if (!touchedKeys.has(key)) {
			ordered.set(key, file);
		}
	}
	for (const [key, { order, hidden }] of touched) {
		const prior = merged.get(key);
		if (hidden === undefined) {
			if (prior !== undefined) {
				ordered.set(key, { ...prior, order });
			}
			continue;
		}
		ordered.set(key, {
			displayPath: hidden.displayPath,
			edited: hidden.edited || prior?.edited === true,
			read: hidden.read || prior?.read === true,
			unrangedRead: hidden.unrangedRead || prior?.unrangedRead === true,
			ranges: [...hidden.ranges],
			order,
		});
	}
	return ordered;
}

function reconcileFileLists(
	collected: { readonly prepared: ReadonlyMap<string, FileCoverage> },
	accepted: AcceptedOps,
): ReconciledFileLists {
	const modifiedByKey = new Map<string, string>([...accepted.edits, ...accepted.writes]);
	const readByKey = new Map<string, string>();
	for (const [key, path] of accepted.reads) {
		if (!modifiedByKey.has(key)) {
			readByKey.set(key, path);
		}
	}
	for (const [key, file] of collected.prepared) {
		if (file.edited) {
			if (!modifiedByKey.has(key)) {
				modifiedByKey.set(key, file.displayPath);
			}
			readByKey.delete(key);
		} else if (file.read && !modifiedByKey.has(key) && !readByKey.has(key)) {
			readByKey.set(key, file.displayPath);
		}
	}
	return { readFiles: [...readByKey.values()], modifiedFiles: [...modifiedByKey.values()] };
}

function mergePreparedFileOps(
	collected: {
		readonly hidden: Map<string, FileCoverage>;
		readonly visible: Map<string, FileCoverage>;
		readonly prepared: ReadonlyMap<string, FileCoverage>;
		readonly coreReceipts: CoreReceipts;
		readonly changeDir: () => boolean;
	},
	options: {
		readonly fileOps: PreparationFileOps | undefined;
		readonly cwd: string | undefined;
	},
): {
	readonly files: Map<string, FileCoverage>;
	readonly fileLists: ReconciledFileLists;
} {
	const merged = new Map<string, FileCoverage>();
	const confirmed = options.fileOps?.confirmed;
	const priorReads = new Map<string, string>();
	const priorEdits = new Map<string, string>();
	for (const [paths, accepted, edit] of [
		[confirmed?.readFiles, priorReads, false],
		[confirmed?.modifiedFiles, priorEdits, true],
	] as const) {
		for (const path of paths ?? []) {
			const resolved = pathKey(path, options.cwd);
			if (resolved !== undefined) {
				accepted.set(activityKey(resolved), resolved);
				addActivity(merged, { path: resolved, edit }, 0);
			}
		}
	}
	const acceptedReads = addPreparedOps(merged, options.fileOps?.read, {
		op: "read",
		cwd: options.cwd,
		collected,
	});
	const acceptedWrites = addPreparedOps(merged, options.fileOps?.written, {
		op: "write",
		cwd: options.cwd,
		collected,
	});
	const acceptedEdits = addPreparedOps(merged, options.fileOps?.edited, {
		op: "edit",
		cwd: options.cwd,
		collected,
	});
	return {
		files: mergeTouchedCoverage(merged, touchedFiles(collected)),
		fileLists: reconcileFileLists(collected, {
			reads: new Map([...priorReads, ...acceptedReads]),
			writes: acceptedWrites,
			edits: new Map([...priorEdits, ...acceptedEdits]),
		}),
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
		readonly calls?: ReadonlyMap<string, LinkedCall> | undefined;
		readonly changeDir?: () => boolean;
	},
): { readonly index: string | undefined; readonly fileLists: ReconciledFileLists } {
	let changeDir: boolean | undefined;
	const collected = {
		...collectFiles(entries, covered, options?.fileTargets ?? new Map(), options?.calls),
		changeDir: () => {
			if (changeDir === undefined) {
				changeDir = options?.changeDir?.() ?? sessionHasChangeDir(entries);
			}
			return changeDir;
		},
	};
	const { files, fileLists } = mergePreparedFileOps(collected, {
		fileOps: options?.fileOps,
		cwd: options?.cwd,
	});
	if (limit <= HEADER.length) {
		return { index: undefined, fileLists };
	}
	const candidates = [...files].toReversed().flatMap(([key, file]) => {
		const line = fileLine(file.displayPath, file, collected.visible.get(key));
		return line === undefined
			? []
			: [{ line, edited: file.edited && collected.visible.get(key)?.edited !== true }];
	});
	const total = candidates.reduce((sum, { line }) => sum + line.length + 1, HEADER.length);
	const selection =
		total <= limit
			? candidates
			: [...candidates].sort((left, right) => Number(right.edited) - Number(left.edited));
	const lines = [HEADER];
	let used = HEADER.length;
	for (const { line } of selection) {
		if (used + line.length + 1 <= limit) {
			lines.push(line);
			used += line.length + 1;
		}
	}
	return { index: lines.length > 1 ? lines.join("\n") : undefined, fileLists };
}
