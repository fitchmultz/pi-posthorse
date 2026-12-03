import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	errorCode,
	isRecord,
	optionalString,
	type EntryLike,
	type MessageLike,
	type WindowedEntry,
} from "./contracts.ts";
import { lfLines } from "./files.ts";
import { sessionLines, type LineMatcher, type SessionLine } from "./session-lines.ts";
import { toWindowedEntry, windowProjection } from "./history-entries.ts";
import { shortKey } from "./message-text.ts";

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
/** Breadth-first, like readdirSync's recursive order, reading each level concurrently. */
async function sessionFiles(dir: string): Promise<string[]> {
	const files: string[] = [];
	let level = existsSync(dir) ? [dir] : [];
	while (level.length > 0) {
		const listings = await Promise.all(
			level.map((path) => readdir(path, { withFileTypes: true })),
		);
		level = [];
		for (const entry of listings.flat()) {
			const path = join(entry.parentPath, entry.name);
			if (entry.isDirectory()) {
				level.push(path);
			} else if (
				entry.isFile() &&
				entry.name.endsWith(".jsonl") &&
				!entry.name.includes(".intent.")
			) {
				files.push(path);
			}
		}
	}
	return files;
}
type SessionFile = { readonly file: string; readonly size: number; readonly mtime: number };
async function newestFirst(files: readonly string[]): Promise<SessionFile[]> {
	const stats = await Promise.all(
		files.map(async (file) => {
			const info = await stat(file);
			return { file, size: info.size, mtime: info.mtimeMs };
		}),
	);
	return stats.sort((a, b) => b.mtime - a.mtime);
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
type SessionHeaderInfo = {
	readonly id: string;
	readonly cwd?: string | undefined;
	readonly parentSession?: string | undefined;
};
type ProjectLayout = {
	readonly projectDir?: string | undefined;
	readonly projectCwd: string;
	readonly sessionsRoot: string;
	readonly agentRunsDir?: string | undefined;
	readonly currentRunOwnerId?: string | undefined;
};
type HeaderReader = (file: string) => Promise<SessionHeaderInfo | undefined>;

function nonEmpty(value: string | undefined): string | undefined {
	return value === undefined || value === "" ? undefined : value;
}
function insideDir(dir: string, file: string): boolean {
	const rel = relative(dir, file);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function parseHeaderLine(line: Buffer): SessionHeaderInfo | undefined | null {
	try {
		const value: unknown = JSON.parse(line.toString("utf8"));
		if (value === null) {
			return null;
		}
		return isRecord(value) && value.type === "session" && typeof value.id === "string"
			? {
					id: value.id,
					cwd: optionalString(value.cwd),
					parentSession: optionalString(value.parentSession),
				}
			: undefined;
	} catch {
		/* Pi skips malformed lines before the first parsed entry. */
		return null;
	}
}
async function readSessionHeader(
	file: string,
	signal?: AbortSignal,
): Promise<SessionHeaderInfo | undefined> {
	try {
		for await (const line of lfLines(file, signal)) {
			const header = parseHeaderLine(line);
			if (header !== null) {
				return header;
			}
		}
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	return undefined;
}
function headerReader(signal?: AbortSignal): HeaderReader {
	const cache = new Map<string, Promise<SessionHeaderInfo | undefined>>();
	return (file) => {
		const key = resolve(file);
		let pending = cache.get(key);
		if (pending === undefined) {
			pending = readSessionHeader(key, signal);
			cache.set(key, pending);
		}
		return pending;
	};
}
/** Recognizes `<sessionsRoot>/agent-runs/<ownerId>/<runId>` (or deeper under `<ownerId>`). */
type AgentRunContext = {
	readonly sessionsRoot: string;
	readonly agentRunsDir: string;
	readonly ownerId: string;
};
function agentRunContext(dir: string): AgentRunContext | undefined {
	let current = resolve(dir);
	while (true) {
		const parent = dirname(current);
		if (parent === current) {
			return undefined;
		}
		if (basename(parent) === "agent-runs") {
			return {
				sessionsRoot: dirname(parent),
				agentRunsDir: parent,
				ownerId: basename(current),
			};
		}
		current = parent;
	}
}
async function rootAncestor(
	start: string | undefined,
	readHeader: HeaderReader,
): Promise<{ readonly file: string; readonly header: SessionHeaderInfo } | undefined> {
	const seen = new Set<string>();
	const first = nonEmpty(start);
	let current = first === undefined ? undefined : resolve(first);
	let last: { readonly file: string; readonly header: SessionHeaderInfo } | undefined;
	while (current !== undefined && !seen.has(current)) {
		seen.add(current);
		const header = await readHeader(current);
		if (header === undefined) {
			break;
		}
		last = { file: current, header };
		const next = nonEmpty(header.parentSession);
		current = next === undefined ? undefined : resolve(next);
	}
	return last;
}
type DiscoveredLayout = { readonly projectDir?: string | undefined; readonly projectCwd: string };
type CachedOwnerLayout = { readonly ownerFile: string; readonly layout: DiscoveredLayout };
const resolvedOwnerLayouts = new Map<string, CachedOwnerLayout>();

function siblingProjectDirOf(file: string, sessionsRoot: string): string | undefined {
	const rel = relative(sessionsRoot, resolve(file));
	const [first] = rel.split(sep);
	return first === undefined || first === "" || first === ".." || first === "agent-runs"
		? undefined
		: join(sessionsRoot, first);
}

async function listSiblingSessionFiles(sessionsRoot: string): Promise<string[]> {
	try {
		const entries = await readdir(sessionsRoot, { withFileTypes: true });
		const siblingDirs = entries
			.filter((entry) => entry.isDirectory() && entry.name !== "agent-runs")
			.map((entry) => join(sessionsRoot, entry.name));
		return (await Promise.all(siblingDirs.map((dir) => sessionFiles(dir)))).flat();
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
		return [];
	}
}

type SiblingLookup = {
	readonly cwd: string;
	readonly runCtx: AgentRunContext;
	readonly siblingFiles: readonly string[];
	readonly readHeader: HeaderReader;
	readonly signal?: AbortSignal | undefined;
};

async function matchOwnerSiblingLayout(
	lookup: SiblingLookup,
): Promise<CachedOwnerLayout | undefined> {
	const ownerNeedle = `"id":${JSON.stringify(lookup.runCtx.ownerId)}`;
	const candidates = await newestFirst(
		await ripgrepFilter(
			lookup.runCtx.sessionsRoot,
			[ownerNeedle],
			lookup.signal,
		)(lookup.siblingFiles),
	);
	for (const { file } of candidates) {
		const header = await lookup.readHeader(file);
		if (header?.id === lookup.runCtx.ownerId) {
			const ownerCwd = nonEmpty(header.cwd);
			return {
				ownerFile: resolve(file),
				layout: {
					projectDir: siblingProjectDirOf(file, lookup.runCtx.sessionsRoot),
					projectCwd: ownerCwd === undefined ? lookup.cwd : resolve(ownerCwd),
				},
			};
		}
	}
	return undefined;
}

async function matchFallbackCwdLayout(lookup: SiblingLookup): Promise<DiscoveredLayout> {
	const candidates = await newestFirst(
		await ripgrepFilter(
			lookup.runCtx.sessionsRoot,
			[`"cwd":${JSON.stringify(lookup.cwd)}`],
			lookup.signal,
		)(lookup.siblingFiles),
	);
	for (const { file } of candidates) {
		const headerCwd = nonEmpty((await lookup.readHeader(file))?.cwd);
		if (headerCwd !== undefined && resolve(headerCwd) === lookup.cwd) {
			return {
				projectDir: siblingProjectDirOf(file, lookup.runCtx.sessionsRoot),
				projectCwd: lookup.cwd,
			};
		}
	}
	return { projectDir: undefined, projectCwd: lookup.cwd };
}

async function discoverSiblingProjectLayout(
	cwd: string,
	runCtx: AgentRunContext,
	readHeader: HeaderReader,
	signal?: AbortSignal,
): Promise<DiscoveredLayout> {
	const cacheKey = `${runCtx.sessionsRoot}\0${runCtx.ownerId}\0${cwd}`;
	const cached = resolvedOwnerLayouts.get(cacheKey);
	if (cached !== undefined && existsSync(cached.ownerFile)) {
		return cached.layout;
	}
	const siblingFiles = await listSiblingSessionFiles(runCtx.sessionsRoot);
	if (siblingFiles.length === 0) {
		return { projectDir: undefined, projectCwd: cwd };
	}
	const lookup: SiblingLookup = { cwd, runCtx, siblingFiles, readHeader, signal };
	const ownerMatch = await matchOwnerSiblingLayout(lookup);
	if (ownerMatch !== undefined) {
		resolvedOwnerLayouts.set(cacheKey, ownerMatch);
		return ownerMatch.layout;
	}
	return matchFallbackCwdLayout(lookup);
}
async function resolveAgentRunLayout(
	scope: SessionScope,
	cwd: string,
	runCtx: AgentRunContext,
	readHeader: HeaderReader,
): Promise<ProjectLayout> {
	const currentFile = nonEmpty(scope.currentFile);
	const parent =
		nonEmpty(scope.parentSession) ??
		(currentFile === undefined ? undefined : (await readHeader(currentFile))?.parentSession);
	const ancestor = await rootAncestor(parent, readHeader);
	if (ancestor !== undefined && agentRunContext(dirname(ancestor.file)) === undefined) {
		const ancestorCwd = nonEmpty(ancestor.header.cwd);
		return {
			projectDir: dirname(ancestor.file),
			projectCwd: ancestorCwd === undefined ? cwd : resolve(ancestorCwd),
			sessionsRoot: runCtx.sessionsRoot,
			agentRunsDir: runCtx.agentRunsDir,
			currentRunOwnerId: runCtx.ownerId,
		};
	}
	const discovered = await discoverSiblingProjectLayout(cwd, runCtx, readHeader, scope.signal);
	return {
		projectDir: discovered.projectDir,
		projectCwd: discovered.projectCwd,
		sessionsRoot: runCtx.sessionsRoot,
		agentRunsDir: runCtx.agentRunsDir,
		currentRunOwnerId: runCtx.ownerId,
	};
}
async function resolveProjectLayout(
	scope: SessionScope,
	readHeader: HeaderReader,
): Promise<ProjectLayout> {
	const dir = resolve(scope.dir);
	const cwd = resolve(scope.cwd);
	const runCtx = agentRunContext(dir);
	if (runCtx === undefined) {
		const sessionsRoot = dirname(dir);
		const candidate = join(sessionsRoot, "agent-runs");
		return {
			projectDir: dir,
			projectCwd: cwd,
			sessionsRoot,
			agentRunsDir:
				resolve(candidate) !== dir && existsSync(candidate) ? candidate : undefined,
		};
	}
	return resolveAgentRunLayout(scope, cwd, runCtx, readHeader);
}
function fileSource(file: string, layout: ProjectLayout): string {
	const resolved = resolve(file);
	if (layout.projectDir !== undefined && insideDir(layout.projectDir, resolved)) {
		return relative(layout.projectDir, resolved);
	}
	return relative(layout.sessionsRoot, resolved);
}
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
	input: AgentRunDiscovery,
	ownerDirs: ReadonlySet<string>,
): Promise<Map<string, string>> {
	const owners = new Map<string, string>();
	const { projectDir } = input.layout;
	const { projectFiles, readHeader, signal } = input;
	if (projectDir === undefined || projectFiles.length === 0 || ownerDirs.size === 0) {
		return owners;
	}
	const needles = [...ownerDirs].map((id) => `"id":${JSON.stringify(id)}`);
	const candidates = await ripgrepFilter(projectDir, needles, signal)(projectFiles);
	for (const file of candidates) {
		const id = (await readHeader(file))?.id;
		if (id !== undefined && ownerDirs.has(id) && !owners.has(id)) {
			owners.set(id, resolve(file));
		}
	}
	return owners;
}
type AgentRunDiscovery = {
	readonly layout: ProjectLayout;
	readonly projectFiles: readonly string[];
	readonly currentSessionId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly readHeader: HeaderReader;
	readonly belongs: (file: string) => Promise<boolean>;
	readonly ownerByFile: Map<string, string>;
	readonly directOwnerFiles: Set<string>;
};
type AgentRunTarget = { readonly id: string; readonly ownerFile?: string | undefined };
async function eligibleOwnerTargets(
	input: AgentRunDiscovery,
	ownerDirs: ReadonlySet<string>,
): Promise<AgentRunTarget[]> {
	const projectOwners = await matchingProjectOwners(input, ownerDirs);
	const targets: AgentRunTarget[] = [];
	const seen = new Set<string>();
	for (const [id, ownerFile] of projectOwners) {
		if (await input.belongs(ownerFile)) {
			targets.push({ id, ownerFile });
			seen.add(id);
		}
	}
	for (const id of [input.layout.currentRunOwnerId, input.currentSessionId]) {
		const ownerId = nonEmpty(id);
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
			discovered.push(resolved);
			if (target.ownerFile !== undefined) {
				input.ownerByFile.set(resolved, target.ownerFile);
			} else {
				input.directOwnerFiles.add(resolved);
			}
		}
	}
	return discovered;
}
function searchRootFor(layout: ProjectLayout, hasAgentRuns: boolean): string {
	if (!hasAgentRuns) {
		return layout.projectDir ?? layout.sessionsRoot;
	}
	if (layout.projectDir === undefined || dirname(layout.projectDir) === layout.sessionsRoot) {
		return layout.sessionsRoot;
	}
	return resolve("/");
}
export type SessionScope = {
	readonly dir: string;
	readonly cwd: string;
	readonly currentFile?: string | undefined;
	readonly currentSessionId?: string | undefined;
	readonly parentSession?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly fileKey?: string | undefined;
	/** Raw-text needles; files without any of them are skipped. */
	readonly needles?: readonly string[] | undefined;
};
export type ScopedSessionFile = {
	readonly file: string;
	/** Stable relative source used for @fileKey hashes and [subagent] tagging. */
	readonly source: string;
};
type RunOwner =
	| { readonly kind: "file"; readonly file: string }
	| { readonly kind: "current" }
	| undefined;
type MembershipConfig = {
	readonly cwd: string;
	readonly currentFile?: string | undefined;
	readonly readHeader: HeaderReader;
	readonly ownerOf: (file: string) => RunOwner;
};
/** Scope memoization is owned by one enumeration; forked and subagent runs inherit their parent's project. */
function membership(config: MembershipConfig): (file: string) => Promise<boolean> {
	const visible = new Map<string, boolean>();
	const rawCurrent = nonEmpty(config.currentFile);
	const currentFile = rawCurrent === undefined ? undefined : resolve(rawCurrent);
	const fileBelongs = async (key: string, header: SessionHeaderInfo): Promise<boolean> => {
		if (key === currentFile) {
			return true;
		}
		const parent = nonEmpty(header.parentSession);
		if (parent !== undefined) {
			const resolvedParent = resolve(parent);
			if ((await config.readHeader(resolvedParent)) !== undefined) {
				return belongs(resolvedParent);
			}
		}
		const owner = config.ownerOf(key);
		if (owner?.kind === "current") {
			return true;
		}
		if (owner !== undefined) {
			return belongs(owner.file);
		}
		const headerCwd = nonEmpty(header.cwd);
		return headerCwd !== undefined && resolve(headerCwd) === config.cwd;
	};
	const belongs = async (file: string): Promise<boolean> => {
		const key = resolve(file);
		const known = visible.get(key);
		if (known !== undefined) {
			return known;
		}
		visible.set(key, false);
		const header = await config.readHeader(key);
		if (header === undefined) {
			return false;
		}
		const allowed = await fileBelongs(key, header);
		visible.set(key, allowed);
		return allowed;
	};
	return belongs;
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
