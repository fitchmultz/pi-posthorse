import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { isRecord, presentText, type MessageLike } from "./contracts.ts";
import { imagesOf, nestedToolCalls, textOf } from "./message-text.ts";
import {
	isCoreFileTool,
	normalizeCoreToolPath,
	verifiedNoteOperations,
} from "./note-tool-effects.ts";
import { pathComparisonKey } from "./paths.ts";
import { callsById, type LinkedCall, type RecoveryEntry } from "./recovery-results.ts";

const HEADER = "Working set (compacted window; verify live state if modified):";
const FILE_TOOLS = new Set(["read", "apply_patch", "replace_text", "write_files", "edit", "write"]);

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

function pathKey(path: string, cwd: string | undefined): string | undefined {
	if (path === "") {
		return undefined;
	}
	if (isAbsolute(path)) {
		return normalize(path);
	}
	return cwd === undefined ? undefined : resolve(cwd, path);
}

function activityPath(tool: string, path: string, cwd: string | undefined): string | undefined {
	if (!isCoreFileTool(tool)) {
		return pathKey(path, cwd);
	}
	// Fitch Pi's working-directory wrapper gives an existing literal path priority over @ expansion.
	if (path.startsWith("@") && cwd !== undefined) {
		const literal = resolve(cwd, path);
		if (existsSync(literal)) {
			return literal;
		}
	}
	return pathKey(normalizeCoreToolPath(path), cwd);
}

function lineNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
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
	const lines = truncatedLines ?? Math.min(body.split("\n").length, limit);
	const end = first + lines - 1;
	return lines > 0 && Number.isSafeInteger(end) ? { start: first, end } : undefined;
}

function readRange(input: unknown, receipt: MessageLike): LineRange | undefined {
	const args = isRecord(input) ? input : {};
	const text = textOf(receipt);
	if (
		args.json !== undefined ||
		text === "" ||
		text.startsWith("Read image file [") ||
		imagesOf(receipt.content).length > 0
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

function recordedTarget(tool: string, receipt: MessageLike): string | undefined {
	if (!isCoreFileTool(tool) || !isRecord(receipt.details)) {
		return undefined;
	}
	const target = receipt.details.workingTarget;
	return typeof target === "string" && isAbsolute(target) ? normalize(target) : undefined;
}

function activities(
	name: string | undefined,
	input: unknown,
	receipt: MessageLike,
	cwd: string | undefined,
): FileActivity[] {
	if (name === undefined || !FILE_TOOLS.has(name)) {
		return [];
	}
	const target = recordedTarget(name, receipt);
	return verifiedNoteOperations(name, input, {
		isError: receipt.isError === true,
		details: receipt.details,
	}).flatMap((op) => {
		const path = target ?? activityPath(name, op.path, cwd);
		if (path === undefined) {
			return [];
		}
		const edit = op.action !== "read";
		return [{ path, edit, range: edit ? undefined : readRange(input, receipt) }];
	});
}

function changedDirectory(args: unknown, cwd: string | undefined): string | undefined {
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
	return pathKey(expanded, cwd);
}

function* nestedActivities(
	receipt: RecoveryEntry,
	outerCall: LinkedCall | undefined,
): Generator<FileActivity> {
	if (receipt.retained) {
		return;
	}
	let nestedCwd = outerCall === undefined ? receipt.cwd : outerCall.entry.cwd;
	for (const call of nestedToolCalls(receipt.message?.nestedCalls) ?? []) {
		if (!isRecord(call) || call.status !== "ok") {
			continue;
		}
		if (call.name === "change_dir") {
			nestedCwd = changedDirectory(call.arguments, nestedCwd);
			continue;
		}
		// Current Fitch Pi persists status and arguments, but not nested output. Keep the
		// path without claiming that the requested lines were returned or shown to the model.
		yield* activities(presentText(call.name), call.arguments, {}, nestedCwd);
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

function directActivities(call: LinkedCall | undefined, message: MessageLike): FileActivity[] {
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
		call.entry.cwd,
	);
}

function collectFiles(entries: readonly RecoveryEntry[], covered: ReadonlySet<RecoveryEntry>) {
	const calls = callsById(entries);
	const hidden = new Map<string, FileCoverage>();
	const visible = new Map<string, FileCoverage>();
	for (const entry of entries) {
		const message = entry.message;
		if (message?.role !== "toolResult") {
			continue;
		}
		const call = calls.get(message.toolCallId ?? "");
		const direct = entry.retained || covered.has(entry) ? visible : hidden;
		for (const activity of directActivities(call, message)) {
			addActivity(direct, activity);
		}
		for (const activity of nestedActivities(entry, call)) {
			addActivity(hidden, activity);
		}
	}
	return { hidden, visible };
}

/** The index only spends room left over after the existing recovery sections. */
export function workingSet(
	entries: readonly RecoveryEntry[],
	covered: ReadonlySet<RecoveryEntry>,
	limit: number,
): string | undefined {
	if (limit <= HEADER.length) {
		return undefined;
	}
	const { hidden, visible } = collectFiles(entries, covered);
	const lines = [HEADER];
	let used = HEADER.length;
	for (const [key, file] of [...hidden].toReversed()) {
		const line = fileLine(file.displayPath, file, visible.get(key));
		if (line !== undefined && used + line.length + 1 <= limit) {
			lines.push(line);
			used += line.length + 1;
		}
	}
	return lines.length > 1 ? lines.join("\n") : undefined;
}
