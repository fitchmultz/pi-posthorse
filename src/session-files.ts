import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	errorCode,
	isRecord,
	optionalString,
	presentText,
	type EntryLike,
	type MessageLike,
	type WindowedEntry,
} from "./contracts.ts";
import { toWindowedEntry, windowProjection } from "./history-entries.ts";
import { shortKey } from "./message-text.ts";
import { mapBatch } from "./note-snapshots.ts";
import {
	pathComparisonKey,
	ripgrepArgumentBudget,
	ripgrepBinaryName,
	samePath,
	uniquePaths,
} from "./paths.ts";
import { sessionLines, type LineMatcher, type SessionLine } from "./session-lines.ts";
import { membership } from "./session-membership.ts";
import {
	destinationHistoryDir,
	fileSource,
	headerReader,
	isEncodedSessionDir,
	isSubagentFile,
	isSubagentRunsDir,
	newestFirst,
	resolveProjectLayout,
	searchRootFor,
	sessionFiles,
	type HeaderReader,
	type ProjectLayout,
	type SessionFile,
	type SessionScope,
} from "./session-project-scope.ts";

export type { SessionScope } from "./session-project-scope.ts";

/** Newest archive bytes searched before the rest; common queries finish within them. */
const FIRST_SEARCH_BYTES = 256 * 1024 * 1024;
/** File-list characters per ripgrep run, within Windows' 32,767 and POSIX ARG_MAX limits. */
const ARGUMENT_CHARS = ripgrepArgumentBudget();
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
export function commandGroups(paths: readonly string[], maxChars = ARGUMENT_CHARS): string[][] {
	const groups: string[][] = [];
	let group: string[] = [];
	let chars = 0;
	for (const path of paths) {
		if (group.length > 0 && chars + path.length > maxChars) {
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
	const rg = ripgrepBinaryName();
	let binaries = [join(getAgentDir(), "bin", rg), rg];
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
		sections: value.sections,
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
	/** Stable relative source used for @fileKey hashes. */
	readonly source: string;
	/** True only for genuine agent-runs or nested subagent session files. */
	readonly subagent: boolean;
};

export function matchesFileKey(source: string, fileKey: string | undefined): boolean {
	if (fileKey === undefined || fileKey.startsWith(shortKey(source))) {
		return true;
	}
	const winSource = source.replaceAll("/", "\\");
	return winSource !== source && fileKey.startsWith(shortKey(winSource));
}

/** A non-persisting or not-yet-flushed manager has no archive to supply its branch. */
export async function hasReadableJournal(
	file: string | undefined,
	signal?: AbortSignal,
): Promise<boolean> {
	signal?.throwIfAborted();
	return file !== undefined && (await headerReader(signal)(file)) !== undefined;
}
/** Locate only the journal Pi already opened, using its launch or detached locator. */
export async function currentSessionFile(
	scope: SessionScope,
	fileKey: string | undefined,
	signal: AbortSignal | undefined,
): Promise<ScopedSessionFile | undefined> {
	const file = presentText(scope.currentFile);
	if (file === undefined) {
		return undefined;
	}
	const readHeader = headerReader(signal);
	if ((await readHeader(file)) === undefined) {
		return undefined;
	}
	const layout = await resolveProjectLayout(scope, readHeader);
	// A detached journal can be tagged relative to the sessions root or a shared custom directory.
	const sessionsRoot = dirname(destinationHistoryDir(scope, scope.cwd));
	const source = [
		fileSource(file, layout),
		relative(sessionsRoot, file).replaceAll(sep, "/"),
		fileSource(file, { ...layout, projectDir: scope.dir, sessionsRoot }),
	].find((candidate) => matchesFileKey(candidate, fileKey));
	return source === undefined
		? undefined
		: { file, source, subagent: isSubagentFile(file, layout) };
}

type AgentRunDiscovery = {
	readonly layout: ProjectLayout;
	readonly projectFiles: readonly string[];
	readonly currentSessionId?: string | undefined;
	readonly readHeader: HeaderReader;
	readonly belongs: (file: string) => Promise<boolean>;
	readonly ownerByFile: Map<string, string>;
	readonly directOwnerFiles: Set<string>;
};

async function agentRunOwnerDirs(agentRunsDir: string): Promise<Set<string>> {
	try {
		const entries = await readdir(agentRunsDir, { withFileTypes: true });
		return new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return new Set();
		}
		throw error;
	}
}

async function matchingProjectOwners(
	projectFiles: readonly string[],
	ownerDirs: ReadonlySet<string>,
	readHeader: HeaderReader,
): Promise<Map<string, string>> {
	const owners = new Map<string, string>();
	if (projectFiles.length === 0 || ownerDirs.size === 0) {
		return owners;
	}
	const headers = await mapBatch(projectFiles, async (file) => ({
		file,
		header: await readHeader(file),
	}));
	for (const { file, header } of headers) {
		const id = header?.id;
		if (id !== undefined && ownerDirs.has(id) && !owners.has(id)) {
			owners.set(id, resolve(file));
		}
	}
	return owners;
}

type AgentRunTarget = { readonly id: string; readonly ownerFile?: string | undefined };

async function eligibleOwnerTargets(
	input: AgentRunDiscovery,
	ownerDirs: ReadonlySet<string>,
): Promise<AgentRunTarget[]> {
	const projectOwners = await matchingProjectOwners(
		input.projectFiles,
		ownerDirs,
		input.readHeader,
	);
	const targets: AgentRunTarget[] = [];
	const seen = new Set<string>();
	for (const [id, ownerFile] of projectOwners) {
		if (await input.belongs(ownerFile)) {
			targets.push({ id, ownerFile });
			seen.add(id);
		}
	}
	for (const id of [input.layout.currentRunOwnerId, input.currentSessionId]) {
		const ownerId = presentText(id);
		if (
			ownerId !== undefined &&
			ownerDirs.has(ownerId) &&
			!projectOwners.has(ownerId) &&
			!seen.has(ownerId)
		) {
			targets.push({ id: ownerId });
			seen.add(ownerId);
		}
	}
	return targets;
}

async function discoverAgentRunFiles(input: AgentRunDiscovery): Promise<string[]> {
	const { agentRunsDir } = input.layout;
	if (agentRunsDir === undefined) {
		return [];
	}
	const ownerDirs = await agentRunOwnerDirs(agentRunsDir);
	if (ownerDirs.size === 0) {
		return [];
	}
	const targets = await eligibleOwnerTargets(input, ownerDirs);
	const groups = await Promise.all(
		targets.map(async (target) => ({
			target,
			files: await sessionFiles(join(agentRunsDir, target.id)),
		})),
	);
	const discovered: string[] = [];
	for (const { target, files } of groups) {
		for (const file of files) {
			const resolved = resolve(file);
			const key = pathComparisonKey(resolved);
			discovered.push(resolved);
			if (target.ownerFile !== undefined) {
				input.ownerByFile.set(key, target.ownerFile);
			} else {
				input.directOwnerFiles.add(key);
			}
		}
	}
	return discovered;
}

function hasSiblingSessionContainer(layout: ProjectLayout): boolean {
	return (
		basename(layout.sessionsRoot) === "sessions" ||
		layout.agentRunsDir !== undefined ||
		[layout.projectDir, layout.localDir].some(
			(dir) => dir !== undefined && isEncodedSessionDir(basename(dir)),
		)
	);
}

async function siblingSessionDirs(layout: ProjectLayout): Promise<string[]> {
	if (!hasSiblingSessionContainer(layout)) {
		return [];
	}
	const requireEncoded =
		basename(layout.sessionsRoot) !== "sessions" && layout.agentRunsDir === undefined;
	const excluded = new Set(
		[layout.projectDir, layout.localDir]
			.filter((dir): dir is string => dir !== undefined)
			.map((dir) => pathComparisonKey(dir)),
	);
	try {
		const entries = await readdir(layout.sessionsRoot, { withFileTypes: true });
		return entries
			.filter(
				(entry) =>
					entry.isDirectory() &&
					!isSubagentRunsDir(entry.name) &&
					(!requireEncoded || isEncodedSessionDir(entry.name)),
			)
			.map((entry) => resolve(join(layout.sessionsRoot, entry.name)))
			.filter((dir) => !excluded.has(pathComparisonKey(dir)));
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return [];
		}
		throw error;
	}
}

type ProjectFileDiscovery = {
	readonly layout: ProjectLayout;
	readonly currentFile?: string | undefined;
	readonly currentSessionId?: string | undefined;
	readonly fileKeyMatch?: ((file: string) => boolean) | undefined;
	readonly readHeader: HeaderReader;
	readonly belongs: (file: string) => Promise<boolean>;
	readonly ownerByFile: Map<string, string>;
	readonly directOwnerFiles: Set<string>;
};

async function collectBaseProjectFiles(
	layout: ProjectLayout,
	currentFile: string | undefined,
): Promise<string[]> {
	const [primary, local] = await Promise.all([
		layout.projectDir === undefined ? Promise.resolve([]) : sessionFiles(layout.projectDir),
		layout.localDir === undefined ? Promise.resolve([]) : sessionFiles(layout.localDir),
	]);
	const resolvedCurrent = presentText(currentFile);
	const currentDisk =
		resolvedCurrent !== undefined && existsSync(resolvedCurrent)
			? [resolve(resolvedCurrent)]
			: [];
	return uniquePaths([...primary, ...local, ...layout.ancestorFiles, ...currentDisk]);
}

async function indexSiblingParents(
	siblingFiles: readonly string[],
	readHeader: HeaderReader,
): Promise<Map<string, string[]>> {
	const headers = await mapBatch(siblingFiles, async (file) => ({
		file,
		header: await readHeader(file),
	}));
	const childrenByParent = new Map<string, string[]>();
	for (const { file, header } of headers) {
		const parent = presentText(header?.parentSession);
		if (parent === undefined) {
			continue;
		}
		const parentKey = pathComparisonKey(parent);
		const resolvedFile = resolve(file);
		const list = childrenByParent.get(parentKey) ?? [];
		list.push(resolvedFile);
		childrenByParent.set(parentKey, list);
	}
	return childrenByParent;
}

async function eligibleBaseAndSeeds(
	baseFiles: readonly string[],
	currentFile: string | undefined,
	belongs: (file: string) => Promise<boolean>,
): Promise<{ readonly eligibleBase: string[]; readonly seeds: string[] }> {
	const eligibleBase: string[] = [];
	const seeds: string[] = [];
	const current = presentText(currentFile);
	if (current !== undefined) {
		seeds.push(resolve(current));
	}
	for (const file of baseFiles) {
		if (await belongs(file)) {
			const resolved = resolve(file);
			eligibleBase.push(resolved);
			seeds.push(resolved);
		}
	}
	return { eligibleBase, seeds };
}

function collectDescendants(
	seeds: readonly string[],
	childrenByParent: ReadonlyMap<string, readonly string[]>,
	visited: Set<string>,
): string[] {
	const queue: string[] = [];
	for (const seed of seeds) {
		const resolved = resolve(seed);
		const key = pathComparisonKey(resolved);
		if (!visited.has(key)) {
			visited.add(key);
			queue.push(resolved);
		}
	}
	const discovered: string[] = [];
	for (let index = 0; index < queue.length; index++) {
		const current = queue[index];
		if (current === undefined) {
			continue;
		}
		for (const child of childrenByParent.get(pathComparisonKey(current)) ?? []) {
			const childKey = pathComparisonKey(child);
			if (!visited.has(childKey)) {
				visited.add(childKey);
				discovered.push(child);
				queue.push(child);
			}
		}
	}
	return discovered;
}

async function hasEligibleCandidate(
	candidates: readonly string[],
	belongs: (file: string) => Promise<boolean>,
): Promise<boolean> {
	for (const candidate of candidates) {
		if (await belongs(candidate)) {
			return true;
		}
	}
	return false;
}

async function discoverProjectSessionFiles(input: ProjectFileDiscovery): Promise<string[]> {
	const baseFiles = await collectBaseProjectFiles(input.layout, input.currentFile);
	if (input.fileKeyMatch !== undefined) {
		const directBase = baseFiles.filter(input.fileKeyMatch);
		if (await hasEligibleCandidate(directBase, input.belongs)) {
			return uniquePaths(directBase);
		}
	}
	const siblingDirs = await siblingSessionDirs(input.layout);
	const siblingFiles = (await mapBatch(siblingDirs, sessionFiles)).flat();
	if (input.fileKeyMatch !== undefined) {
		const direct = [...baseFiles, ...siblingFiles].filter(input.fileKeyMatch);
		if (await hasEligibleCandidate(direct, input.belongs)) {
			return uniquePaths(direct);
		}
	}
	const childrenByParent =
		siblingFiles.length === 0
			? new Map<string, string[]>()
			: await indexSiblingParents(siblingFiles, input.readHeader);
	const { eligibleBase, seeds } = await eligibleBaseAndSeeds(
		baseFiles,
		input.currentFile,
		input.belongs,
	);
	const visited = new Set<string>();
	const forkFiles = collectDescendants(seeds, childrenByParent, visited);
	const agentRunFiles = await discoverAgentRunFiles({
		layout: input.layout,
		projectFiles: [...eligibleBase, ...forkFiles],
		currentSessionId: input.currentSessionId,
		readHeader: input.readHeader,
		belongs: input.belongs,
		ownerByFile: input.ownerByFile,
		directOwnerFiles: input.directOwnerFiles,
	});
	const agentForks = collectDescendants(agentRunFiles, childrenByParent, visited);
	return uniquePaths([...eligibleBase, ...forkFiles, ...agentRunFiles, ...agentForks]);
}

function sessionFileCandidates(
	files: readonly string[],
	detachedFile: string | undefined,
	fileKeyMatch: ((file: string) => boolean) | undefined,
): readonly string[] {
	const candidates =
		detachedFile === undefined || files.some((file) => samePath(file, detachedFile))
			? files
			: [...files, detachedFile];
	return fileKeyMatch === undefined ? candidates : candidates.filter(fileKeyMatch);
}

/** Newest modified project session files, optionally limited by file key or needles. */
export async function* scopedSessionFiles(scope: SessionScope): AsyncGenerator<ScopedSessionFile> {
	scope.signal?.throwIfAborted();
	const readHeader = headerReader(scope.signal);
	const layout = await resolveProjectLayout(scope, readHeader);
	const ownerByFile = new Map<string, string>();
	const directOwnerFiles = new Set<string>();
	const belongs = membership({
		cwd: layout.projectCwd,
		localCwd: layout.localCwd,
		currentFile: scope.currentFile,
		ancestorFiles: layout.ancestorFiles,
		readHeader,
		ownerOf: (file) => {
			const key = pathComparisonKey(file);
			const ownerFile = ownerByFile.get(key);
			if (ownerFile !== undefined) {
				return { kind: "file", file: ownerFile };
			}
			return directOwnerFiles.has(key) ? { kind: "current" } : undefined;
		},
	});
	const fileKeyMatch =
		scope.fileKey === undefined
			? undefined
			: (file: string) => matchesFileKey(fileSource(file, layout), scope.fileKey);
	const files = await discoverProjectSessionFiles({
		layout,
		currentFile: scope.currentFile,
		currentSessionId: scope.currentSessionId,
		fileKeyMatch,
		readHeader,
		belongs,
		ownerByFile,
		directOwnerFiles,
	});
	const detached = presentText(scope.detachedCurrentFile);
	const detachedFile = detached === undefined ? undefined : resolve(detached);
	const canScan = async (file: string) =>
		detachedFile !== undefined && samePath(file, detachedFile)
			? (await readHeader(file)) !== undefined
			: belongs(file);
	const selected = await newestFirst(sessionFileCandidates(files, detachedFile, fileKeyMatch));
	const selectedPaths = selected.map(({ file }) => file);
	const searchRoot = searchRootFor(layout, selectedPaths);
	const prefilter =
		scope.needles === undefined
			? undefined
			: ripgrepFilter(searchRoot, scope.needles, scope.signal);
	for (const phase of searchPhases(selected)) {
		// Older files are searched only when the newest ones did not satisfy the caller.
		for (const file of prefilter === undefined ? phase : await prefilter(phase)) {
			// Preserve newest-first traversal while closing each header stream before opening another.
			if (await canScan(file)) {
				yield {
					file,
					source: fileSource(file, layout),
					subagent: isSubagentFile(file, layout),
				};
			}
		}
	}
}
