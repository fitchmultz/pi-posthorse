import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	isRecord,
	optionalString,
	type EntryLike,
	type MessageLike,
	type WindowedEntry,
} from "./contracts.ts";
import { toWindowedEntry, windowProjection } from "./history-entries.ts";
import { shortKey } from "./message-text.ts";
import { sessionLines, type LineMatcher, type SessionLine } from "./session-lines.ts";
import {
	discoverAgentRunFiles,
	fileSource,
	headerReader,
	membership,
	newestFirst,
	resolveProjectLayout,
	searchRootFor,
	sessionFiles,
	type SessionFile,
	type SessionScope,
} from "./session-project-scope.ts";

export type { SessionScope } from "./session-project-scope.ts";

/** Newest archive bytes searched before the rest; common queries finish within them. */
const FIRST_SEARCH_BYTES = 256 * 1024 * 1024;
/** File-list characters per ripgrep run, well within POSIX ARG_MAX limits. */
const ARGUMENT_CHARS = 256 * 1024;
/** Pi writes these keys first, so most lines yield window metadata without JSON.parse. */
const ENTRY_HEAD = /^\{"type":"([^"\\]*)","id":"([^"\\]*)","parentId":(null|"[^"\\]*")[,}]/u;
const execFileAsync = promisify(execFile);

async function execFileText(
	file: string,
	args: readonly string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<string> {
	return (await execFileAsync(file, args, { cwd, signal, maxBuffer: 64 * 1024 * 1024 })).stdout;
}
/** Label text normalization adds, and raw JSONL that every entry showing it contains. */
const LABEL_SOURCES: readonly (readonly [label: string, needles: readonly string[]])[] = [
	["call id", ['"type":"toolCall"', '"toolCallId"']],
	["execution arguments", ['"executionArguments"']],
	["no handoff", ['"type":"context_window"']],
	["excluded from model context by pi", ['"excludeFromContext":true']],
	["images", ['"type":"image"']],
	["unknown type", ['"type":"image"']],
	["unknown", ['"type":"custom_message"']],
];
/**
 * Raw JSONL needles, one of which every line rendering the lowercase query contains; undefined
 * means every line must be scanned.
 */
export function prefilterNeedles(query: string): string[] | undefined {
	// A match contains every fragment between characters that JSON escapes or labels may add.
	const [fragment = ""] = query
		.split(/["\\[\](){}:$\p{Cc}\p{Cs}]/u)
		.map((part) => part.trim())
		.sort((a, b) => b.length - a.length);
	if (fragment === "") {
		return undefined;
	}
	const image = fragment.includes(",") || /^\d+ ?i?m?a?g?e?s?$/.test(fragment);
	return [
		fragment,
		...LABEL_SOURCES.filter(([label]) => label.includes(fragment)).flatMap(
			([, needles]) => needles,
		),
		...(image ? ['"type":"image"'] : []),
		// İ lowercases to i + U+0307, which case-insensitive raw matching cannot see.
		...(/i|\u0307/u.test(fragment) ? ["\u0130"] : []),
	];
}
/** UTF-8 of the only non-ASCII characters that case-fold to ASCII letters, read as Latin-1. */
const ASCII_FOLDS: Readonly<Partial<Record<string, string>>> = {
	k: "\u00e2\u0084\u00aa",
	s: "\u00c5\u00bf",
};
const DOTTED_I = Buffer.from("\u0130").toString("latin1");
/** Raw-line matcher for prefilterNeedles, ignoring case like the rendered text would. */
export function needleLines(needles: readonly string[]): LineMatcher {
	const overlap =
		4 * needles.reduce((longest, needle) => Math.max(longest, needle.length), 0) + 4;
	const others = needles.filter((needle) => needle !== "\u0130");
	const dotted = others.length < needles.length;
	if (others.every((needle) => /^[\0-\x7f]*$/u.test(needle))) {
		// ASCII text matches its Latin-1 byte view, so most lines are never decoded as UTF-8.
		const latin1 = others.map((needle) =>
			needle
				.split("")
				.map((char) => {
					const fold = ASCII_FOLDS[char.toLowerCase()];
					return fold === undefined ? RegExp.escape(char) : `(?:${char}|${fold})`;
				})
				.join(""),
		);
		const pattern = new RegExp(latin1.join("|"), "i");
		return {
			test: (text) => (dotted && text.includes(DOTTED_I)) || pattern.test(text),
			encoding: "latin1",
			overlap,
		};
	}
	const pattern = new RegExp(needles.map((needle) => RegExp.escape(needle)).join("|"), "iu");
	return { test: (text) => pattern.test(text), encoding: "utf8", overlap };
}
/** File lists that each fit one ripgrep command line. */
function commandGroups(paths: readonly string[]): string[][] {
	const groups: string[][] = [];
	let group: string[] = [];
	let chars = 0;
	for (const path of paths) {
		if (group.length > 0 && chars + path.length > ARGUMENT_CHARS) {
			groups.push(group);
			group = [];
			chars = 0;
		}
		group.push(path);
		chars += path.length + 1;
	}
	return group.length > 0 ? [...groups, group] : groups;
}
/** Files containing a needle, per ripgrep; files of a failed run stay candidates. */
function ripgrepFilter(
	dir: string,
	needles: readonly string[],
	signal?: AbortSignal,
): (files: readonly string[]) => Promise<string[]> {
	let binaries = [join(getAgentDir(), "bin", "rg"), "rg"];
	const flags = [
		"--files-with-matches",
		"--null",
		"--fixed-strings",
		"--ignore-case",
		"--no-messages",
		...needles.flatMap((needle) => ["--regexp", needle]),
		"--",
	];
	const matching = async (paths: readonly string[]): Promise<readonly string[]> => {
		for (const binary of binaries) {
			try {
				// Try the host-managed binary first; PATH is a fallback only when it is unavailable.
				return (await execFileText(binary, [...flags, ...paths], dir, signal)).split("\0");
			} catch (error) {
				const code = isRecord(error) ? error.code : undefined;
				if (code === 1) {
					return [];
				}
				if (code !== "ENOENT") {
					signal?.throwIfAborted();
					return paths;
				}
				binaries = binaries.filter((candidate) => candidate !== binary);
			}
		}
		return paths;
	};
	return async (files) => {
		const paths = files.map((file) => relative(dir, file));
		const found = new Set((await Promise.all(commandGroups(paths).map(matching))).flat());
		return files.filter((file) => found.has(relative(dir, file)));
	};
}
function messageFrom(value: unknown): MessageLike | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	return {
		role: optionalString(value.role),
		stopReason: optionalString(value.stopReason),
		errorMessage: optionalString(value.errorMessage),
		content: value.content,
		summary: optionalString(value.summary),
		toolName: optionalString(value.toolName),
		namespace: optionalString(value.namespace),
		toolCallId: optionalString(value.toolCallId),
		details: value.details,
		nestedCalls: value.nestedCalls,
		isError: value.isError === true,
		command: optionalString(value.command),
		output: optionalString(value.output),
		excludeFromContext: value.excludeFromContext === true,
	};
}
export function parseSessionLine(line: string): EntryLike | undefined {
	try {
		const value: unknown = JSON.parse(line);
		if (!isRecord(value)) {
			return undefined;
		}
		const replacement = isRecord(value.replacement)
			? { content: value.replacement.content }
			: undefined;
		return {
			type: optionalString(value.type),
			id: optionalString(value.id),
			parentId: value.parentId === null ? null : optionalString(value.parentId),
			timestamp: optionalString(value.timestamp),
			message: messageFrom(value.message),
			summary: optionalString(value.summary),
			customType: optionalString(value.customType),
			content: value.content,
			details: value.details,
			data: value.data,
			cwd: optionalString(value.cwd),
			parentSession: optionalString(value.parentSession),
			display: value.display === true,
			handoff: optionalString(value.handoff),
			firstKeptEntryId: optionalString(value.firstKeptEntryId),
			targetId: optionalString(value.targetId),
			replacement: value.replacement === null ? null : replacement,
		};
	} catch {
		return undefined;
	} // Pi skips malformed journal lines too.
}
/** Window metadata of a Pi-ordered line that cannot open a window, without parsing it. */
function entryHead(prefix: string): EntryLike | undefined {
	const head = ENTRY_HEAD.exec(prefix);
	if (head === null || head[1] === "compaction" || head[1] === "context_window") {
		return undefined;
	}
	return {
		type: head[1],
		id: head[2],
		parentId: head[3] === "null" ? null : head[3]?.slice(1, -1),
	};
}
/** Whether a caller may need a line; other lines only advance window ancestry. */
type LineFilter = (entry: EntryLike) => boolean;
async function readEntry(
	line: SessionLine,
	wanted: LineFilter,
): Promise<{ readonly entry: EntryLike; readonly selected: boolean } | undefined> {
	const head = entryHead(line.head);
	if (head !== undefined && (!line.matches || !wanted(head))) {
		return { entry: head, selected: false };
	}
	const entry = parseSessionLine(await line.text());
	return entry === undefined
		? undefined
		: {
				entry,
				selected: head !== undefined || (line.matches && wanted(entry)),
			};
}
export async function* sessionWindowEntries(
	file: string,
	signal?: AbortSignal,
	wanted: LineFilter = () => true,
	matcher?: LineMatcher,
): AsyncGenerator<WindowedEntry> {
	if (!existsSync(file)) {
		return;
	}
	const project = windowProjection();
	for await (const line of sessionLines(file, signal, matcher)) {
		const candidate = await readEntry(line, wanted);
		if (candidate === undefined) {
			continue;
		}
		const windowId = project(candidate.entry);
		const item = candidate.selected ? toWindowedEntry(candidate.entry, windowId) : undefined;
		if (item !== undefined) {
			yield item;
		}
	}
}
/** The newest files up to FIRST_SEARCH_BYTES, then the rest. */
function searchPhases(files: readonly SessionFile[]): readonly (readonly string[])[] {
	let count = 0;
	let bytes = 0;
	for (const file of files) {
		if (bytes >= FIRST_SEARCH_BYTES) {
			break;
		}
		bytes += file.size;
		count++;
	}
	const paths = files.map(({ file }) => file);
	return [paths.slice(0, count), paths.slice(count)];
}

export type ScopedSessionFile = {
	readonly file: string;
	/** Stable relative source used for @fileKey hashes and [subagent] tagging. */
	readonly source: string;
};

/** Newest modified project session files, optionally limited by file key or needles. */
export async function* scopedSessionFiles(scope: SessionScope): AsyncGenerator<ScopedSessionFile> {
	scope.signal?.throwIfAborted();
	const readHeader = headerReader(scope.signal);
	const layout = await resolveProjectLayout(scope, readHeader, ripgrepFilter);
	const ownerByFile = new Map<string, string>();
	const directOwnerFiles = new Set<string>();
	const belongs = membership({
		cwd: layout.projectCwd,
		currentFile: scope.currentFile,
		readHeader,
		ownerOf: (file) => {
			const ownerFile = ownerByFile.get(file);
			if (ownerFile !== undefined) {
				return { kind: "file", file: ownerFile };
			}
			return directOwnerFiles.has(file) ? { kind: "current" } : undefined;
		},
	});
	const projectFiles =
		layout.projectDir === undefined ? [] : await sessionFiles(layout.projectDir);
	const agentRunFiles = await discoverAgentRunFiles({
		layout,
		projectFiles,
		currentSessionId: scope.currentSessionId,
		signal: scope.signal,
		readHeader,
		prefilter: ripgrepFilter,
		belongs,
		ownerByFile,
		directOwnerFiles,
	});
	const files = [...new Set([...projectFiles, ...agentRunFiles].map((file) => resolve(file)))];
	const selected = await newestFirst(
		files.filter(
			(file) =>
				scope.fileKey === undefined ||
				scope.fileKey.startsWith(shortKey(fileSource(file, layout))),
		),
	);
	const searchRoot = searchRootFor(layout, agentRunFiles.length > 0);
	const prefilter =
		scope.needles === undefined
			? undefined
			: ripgrepFilter(searchRoot, scope.needles, scope.signal);
	for (const phase of searchPhases(selected)) {
		// Older files are searched only when the newest ones did not satisfy the caller.
		for (const file of prefilter === undefined ? phase : await prefilter(phase)) {
			// Preserve newest-first traversal while closing each header stream before opening another.
			if (await belongs(file)) {
				yield { file, source: fileSource(file, layout) };
			}
		}
	}
}
