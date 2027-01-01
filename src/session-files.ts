import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ripgrepFilter, type ArchiveOffsets } from "./archive-filter.ts";
import type { SessionFile, SessionScope } from "./archive-types.ts";
import { BoundedCache, type FileStatFingerprint } from "./bounded-cache.ts";
import {
	NESTED_QUESTION_TYPE,
	PARENT_TASK_LABEL,
	presentText,
	type EntryLike,
	type WindowedEntry,
} from "./core-contracts.ts";
import { toWindowedEntry, windowProjection } from "./history-entries.ts";
import { shortKey } from "./message-text.ts";
import { mapBatch } from "./note-snapshots.ts";
import { pathComparisonKey, samePath, uniquePaths } from "./paths.ts";
import {
	canCarryOrigin,
	entryHead,
	parseSessionLine,
	sessionLines,
	type LineMatcher,
	type SessionLine,
} from "./session-lines.ts";
import { membership } from "./session-membership.ts";
import { archivedRun, type ArchiveCache } from "./sqlite-archive.ts";
import {
	destinationHistoryDir,
	fileSource,
	headerReader,
	isSubagentFile,
	resolveProjectLayout,
	searchRootFor,
	type ProjectLayout,
} from "./session-project-scope.ts";
import {
	isEncodedSessionDir,
	isIgnorableDiscoveryError,
	isNonProjectSessionsDir,
	newestFirst,
	sessionFiles,
	sessionListing,
	type HeaderReader,
} from "./session-discovery.ts";
/** Newest archive bytes searched before the rest; common queries finish within them. */
const FIRST_SEARCH_BYTES = 4 * 1024 * 1024;
const MAX_SEARCH_BYTES = 256 * 1024 * 1024;
// Header probes hold a single descriptor, unlike a note copy's source and destination.
const HEADER_SCAN_BATCH = 64;
const MEDIA_TYPES = [
	["images", '"image"'],
	["audio", '"audio"'],
	["videos", '"video"'],
	["documents", '"document"'],
] as const;
const MEDIA_NEEDLES: readonly string[] = MEDIA_TYPES.map(([, needle]) => needle);
/** Label text normalization adds, and raw JSONL that every entry showing it contains. */
const LABEL_SOURCES: readonly (readonly [label: string, needles: readonly string[]])[] = [
	["call id", ['"toolCall"', '"toolCallId"']],
	["execution arguments", ['"executionArguments"']],
	["arguments error", ['"argumentsError"']],
	[PARENT_TASK_LABEL, ['"user"']],
	["owner answer", [NESTED_QUESTION_TYPE]],
	["context only", [NESTED_QUESTION_TYPE]],
	["excluded from model context by pi", ['"excludeFromContext"']],
	...[
		"provider summary",
		"provider summary: prefix",
		"provider summary: window (encrypted content)",
	].map((label) => [label, ['"providerSummary"']] as const),
	...MEDIA_TYPES.map(([label, needle]) => [label, [needle]] as const),
	["unknown type", MEDIA_NEEDLES],
	["unknown", ['"custom_message"']],
];
function withJsonEscapes(needles: readonly string[]): string[] {
	// Both rendered text and exact entry IDs may contain JSON-escaped characters.
	return [...new Set([...needles, "\\u", "\\/"])];
}
function mediaLabelNeedles(fragment: string): readonly string[] {
	if (fragment.includes(",")) {
		return MEDIA_NEEDLES;
	}
	const match = /^\d+ ?([a-z]+)$/u.exec(fragment);
	if (match !== null) {
		const [, word = ""] = match;
		return MEDIA_TYPES.flatMap(([label, needle]) => (label.startsWith(word) ? [needle] : []));
	}
	return /^\d+$/u.test(fragment) ? MEDIA_NEEDLES : [];
}
// Ripgrep's bundled Unicode tables can lag Node's on Unicode 16/17 case folds (including
// lowercase targets U+019B ƛ / U+0264 ɤ, U+1C89..U+1C8A, U+A7CB..U+A7DF, Garay U+10D50..U+10D8F,
// and Beria Erfe U+16EA0..U+16EDF).
const UNSAFE_RG_CASE_FOLD =
	/[\u019B\u0264\u1C89\u1C8A\uA7CB-\uA7DF\u{10D50}-\u{10D8F}\u{16EA0}-\u{16EDF}]/u;
/**
 * Raw JSONL needles, one of which every line rendering the lowercase query contains; undefined
 * means every line must be scanned.
 */
export function prefilterNeedles(query: string): string[] | undefined {
	// A match contains every fragment between characters that JSON escapes or labels may add.
	const [fragment = ""] = query
		.split(/["\\/[\](){}:$\p{Cc}\p{Cs}]/u)
		.map((part) => part.trim())
		.sort((a, b) => b.length - a.length);
	if (fragment === "" || UNSAFE_RG_CASE_FOLD.test(fragment)) {
		return undefined;
	}
	return withJsonEscapes([
		fragment,
		...LABEL_SOURCES.filter(([label]) => label.includes(fragment)).flatMap(
			([, needles]) => needles,
		),
		...mediaLabelNeedles(fragment),
		// İ lowercases to i + U+0307, which case-insensitive raw matching cannot see.
		...(/i|\u0307/u.test(fragment) ? ["\u0130"] : []),
	]);
}
/** UTF-8 of the only non-ASCII characters that case-fold to ASCII letters, read as Latin-1. */
const ASCII_FOLDS: Readonly<Partial<Record<string, string>>> = {
	k: "\u00e2\u0084\u00aa",
	s: "\u00c5\u00bf",
};
const DOTTED_I = Buffer.from("\u0130").toString("latin1");
/** Raw-line matcher for prefilterNeedles, ignoring case like the rendered text would. */
export function needleLines(rawNeedles: readonly string[]): LineMatcher {
	const needles = withJsonEscapes(rawNeedles);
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
/** Whether a caller may need a line; other lines only advance window ancestry. */
type LineFilter = (entry: EntryLike) => boolean;
async function readEntry(
	line: SessionLine,
	wanted: LineFilter,
): Promise<{ readonly entry: EntryLike; readonly selected: boolean } | undefined> {
	const head = entryHead(line.head);
	const selected = head !== undefined && line.matches && wanted(head);
	if (head !== undefined && !selected && !(line.mayHaveOrigin && canCarryOrigin(head))) {
		return { entry: head, selected: false };
	}
	const entry = parseSessionLine(await line.text());
	if (entry === undefined) {
		return head === undefined ? undefined : { entry: head, selected: false };
	}
	return {
		entry,
		selected: selected || (head === undefined && line.matches && wanted(entry)),
	};
}
export async function* sessionWindowEntries(
	file: string,
	signal?: AbortSignal,
	wanted: LineFilter = () => true,
	matcher?: LineMatcher,
): AsyncGenerator<WindowedEntry> {
	const project = windowProjection();
	try {
		for await (const line of sessionLines(file, signal, matcher)) {
			const candidate = await readEntry(line, wanted);
			if (candidate === undefined) {
				continue;
			}
			const state = project(candidate.entry);
			const item = candidate.selected ? toWindowedEntry(candidate.entry, state) : undefined;
			if (item !== undefined) {
				yield item;
			}
		}
	} catch (error) {
		signal?.throwIfAborted();
		if (!isIgnorableDiscoveryError(error)) {
			throw error;
		}
	}
}
/** Bound each prefilter batch while preserving the order chosen by newestFirst. */
async function* searchPhases(
	files: readonly SessionFile[],
	root: string,
	scope: SessionScope,
	archive?: ArchiveCache,
) {
	const prefilter =
		scope.needles === undefined
			? () => undefined
			: ripgrepFilter(root, withJsonEscapes(scope.needles), scope.signal, scope.agentDir);
	let phase: SessionFile[] = [];
	let bytes = 0;
	let budget = FIRST_SEARCH_BYTES;
	for (const file of files) {
		phase.push(file);
		bytes += file.info.size;
		if (bytes < budget && file !== files.at(-1)) {
			continue;
		}
		const [matches] = await Promise.all([prefilter(phase), archive?.persist()]);
		for (const item of phase) {
			if (matches === undefined || matches.has(item.file)) {
				yield { file: item.file, candidates: matches?.get(item.file) };
			}
		}
		phase = [];
		bytes = 0;
		budget = Math.min(MAX_SEARCH_BYTES, budget * 4);
	}
}

export type ScopedSessionFile = {
	readonly candidates?: ArchiveOffsets | undefined;
	readonly file: string;
	/** Stable relative source used for @fileKey hashes. */
	readonly source: string;
	/** True only for genuine agent-runs or nested subagent session files. */
	readonly subagent: boolean;
};

export function matchesFileKey(source: string, fileKey: string | undefined): boolean {
	return fileKey === undefined || fileKey === shortKey(source);
}

/** One search shares the active-journal probe, membership checks and modification-time sort. */
export function sessionScan(
	signal?: AbortSignal,
	archive?: ArchiveCache,
): {
	readonly known: Map<string, FileStatFingerprint>;
	readonly readHeader: HeaderReader;
} {
	signal?.throwIfAborted();
	const known = new Map<string, FileStatFingerprint>();
	return { known, readHeader: headerReader(signal, known, archive) };
}
/** Locate only the journal Pi already opened, using its launch or detached locator. */
export async function currentSessionFile(
	scope: SessionScope,
	fileKey: string | undefined,
	readHeader: HeaderReader,
	resolvedLayout?: ProjectLayout,
): Promise<ScopedSessionFile | undefined> {
	const file = presentText(scope.currentFile);
	if (file === undefined) {
		return undefined;
	}
	if ((await readHeader(file)) === undefined) {
		return undefined;
	}
	const layout = resolvedLayout ?? (await resolveProjectLayout(scope, readHeader));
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
	readonly fileKeyMatch?: ((file: string) => boolean) | undefined;
};

async function agentRunOwnerDirs(
	agentRunsDir: string,
	archive?: ArchiveCache,
): Promise<Set<string>> {
	try {
		return new Set((await sessionListing(agentRunsDir, archive)).dirs);
	} catch (error) {
		if (isIgnorableDiscoveryError(error)) {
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
	const ownerDirs = await agentRunOwnerDirs(agentRunsDir, input.readHeader.archive);
	const targets = await eligibleOwnerTargets(input, ownerDirs);
	const filesFor = (target: AgentRunTarget) =>
		sessionFiles(join(agentRunsDir, target.id), input.readHeader.archive, input.fileKeyMatch);
	const groups = input.fileKeyMatch === undefined ? await mapBatch(targets, filesFor) : undefined;
	const discovered: string[] = [];
	for (const [index, target] of targets.entries()) {
		const files = groups?.[index] ?? (await filesFor(target));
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
		if (input.fileKeyMatch !== undefined && discovered.length > 0) {
			break;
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

async function siblingSessionDirs(
	layout: ProjectLayout,
	archive?: ArchiveCache,
): Promise<string[]> {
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
		const { dirs } = await sessionListing(layout.sessionsRoot, archive);
		return dirs
			.filter(
				(name) =>
					!isNonProjectSessionsDir(name) &&
					(!requireEncoded || isEncodedSessionDir(name)),
			)
			.map((name) => join(layout.sessionsRoot, name))
			.filter((dir) => !excluded.has(pathComparisonKey(dir)));
	} catch (error) {
		if (isIgnorableDiscoveryError(error)) {
			return [];
		}
		throw error;
	}
}

type ProjectFileDiscovery = {
	readonly layout: ProjectLayout;
	readonly currentFile?: string | undefined;
	readonly currentSessionId?: string | undefined;
	readonly fileKey?: string | undefined;
	readonly agentDir?: string | undefined;
	readonly fileKeyMatch?: ((file: string) => boolean) | undefined;
	readonly readHeader: HeaderReader;
	readonly belongs: (file: string) => Promise<boolean>;
	readonly ownerByFile: Map<string, string>;
	readonly directOwnerFiles: Set<string>;
};

// The ten-character key hashes the entire relative path. Keep the reverse mapping for
// results we actually yielded, and consult the persisted index after a process restart.
const runLocators = new BoundedCache<string, string>({ maxEntries: 4096, touchOnGet: true });
function runLocatorKey(sessionsRoot: string, fileKey: string): string {
	return `${pathComparisonKey(sessionsRoot)}\0${fileKey}`;
}
function indexedRun(input: ProjectFileDiscovery): { file: string; owner: string } | undefined {
	const { fileKey, agentDir, layout } = input;
	if (fileKey === undefined || layout.agentRunsDir === undefined) {
		return;
	}
	const file =
		runLocators.get(runLocatorKey(layout.sessionsRoot, fileKey)) ??
		(agentDir === undefined ? undefined : archivedRun(agentDir, layout.sessionsRoot, fileKey));
	if (file === undefined) {
		return;
	}
	const source = fileSource(file, layout);
	const [dir, owner] = source.split("/");
	if (dir !== "agent-runs" || owner === undefined || !matchesFileKey(source, fileKey)) {
		return;
	}
	return { file, owner };
}

async function collectBaseProjectFiles(
	layout: ProjectLayout,
	currentFile: string | undefined,
	archive?: ArchiveCache,
): Promise<string[]> {
	const [primary, local] = await Promise.all([
		layout.projectDir === undefined
			? Promise.resolve([])
			: sessionFiles(layout.projectDir, archive),
		layout.localDir === undefined
			? Promise.resolve([])
			: sessionFiles(layout.localDir, archive),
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
	const headers = await mapBatch(siblingFiles, readHeader, HEADER_SCAN_BATCH);
	const childrenByParent = new Map<string, string[]>();
	for (const [index, file] of siblingFiles.entries()) {
		const parent = presentText(headers[index]?.parentSession);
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

function agentRunOwnerId(file: string, layout: ProjectLayout): string | undefined {
	const { agentRunsDir } = layout;
	if (agentRunsDir === undefined) {
		return;
	}
	const rel = relative(agentRunsDir, resolve(file));
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		return;
	}
	const [ownerId, ...rest] = rel.split(sep);
	return ownerId === undefined || ownerId === "" || rest.length === 0 ? undefined : ownerId;
}

async function directRun(
	input: ProjectFileDiscovery,
	run: ReturnType<typeof indexedRun>,
	candidateFiles: readonly string[],
): Promise<string[]> {
	if (run === undefined) {
		// For a pre-index ID try the active owners before walking sibling projects.
		return discoverAgentRunFiles({ ...input, projectFiles: [] });
	}
	const hinted: string[] = [];
	const remaining: string[] = [];
	for (const file of candidateFiles) {
		(basename(file).includes(run.owner) ? hinted : remaining).push(file);
	}
	for (const candidates of [hinted, remaining]) {
		if (candidates.length === 0) {
			continue;
		}
		const headers = await mapBatch(candidates, input.readHeader, HEADER_SCAN_BATCH);
		for (const [index, file] of candidates.entries()) {
			if (headers[index]?.id === run.owner && (await input.belongs(file))) {
				input.ownerByFile.set(pathComparisonKey(run.file), resolve(file));
				return [run.file];
			}
		}
	}
	return [];
}
async function discoverProjectSessionFiles(
	input: ProjectFileDiscovery,
	loadBaseFiles: () => Promise<readonly string[]>,
	loadSiblingFiles: () => Promise<readonly string[]>,
): Promise<string[]> {
	const run = indexedRun(input);
	if (
		run !== undefined &&
		[input.currentSessionId, input.layout.currentRunOwnerId].includes(run.owner)
	) {
		input.directOwnerFiles.add(pathComparisonKey(run.file));
		return [run.file];
	}
	const baseFiles = await loadBaseFiles();
	if (input.fileKeyMatch !== undefined) {
		const directBase = baseFiles.filter(input.fileKeyMatch);
		if (await hasEligibleCandidate(directBase, input.belongs)) {
			return uniquePaths(directBase);
		}
		const directRuns = await directRun(input, run, baseFiles);
		if (directRuns.length > 0) {
			return directRuns;
		}
	}
	const siblingFiles = await loadSiblingFiles();
	if (input.fileKeyMatch !== undefined) {
		const direct = [...baseFiles, ...siblingFiles].filter(input.fileKeyMatch);
		if (await hasEligibleCandidate(direct, input.belongs)) {
			return uniquePaths(direct);
		}
		if (run !== undefined) {
			const siblingRun = await directRun(input, run, siblingFiles);
			if (siblingRun.length > 0) {
				return siblingRun;
			}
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
		fileKeyMatch: input.fileKeyMatch,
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
export async function* scopedSessionFiles(
	scope: SessionScope,
	{ known, readHeader } = sessionScan(scope.signal),
	resolvedLayout?: ProjectLayout,
): AsyncGenerator<ScopedSessionFile> {
	scope.signal?.throwIfAborted();
	const layout = resolvedLayout ?? (await resolveProjectLayout(scope, readHeader));
	const activeSessionId =
		scope.currentFile === undefined && scope.detachedCurrentFile !== undefined
			? undefined
			: scope.currentSessionId;
	const ownerByFile = new Map<string, string>();
	const directOwnerFiles = new Set<string>();
	let baseFilesPromise: Promise<string[]> | undefined;
	const loadBaseFiles = () => {
		baseFilesPromise ??= collectBaseProjectFiles(layout, scope.currentFile, readHeader.archive);
		return baseFilesPromise;
	};
	let siblingFilesPromise: Promise<string[]> | undefined;
	const loadSiblingFiles = () => {
		siblingFilesPromise ??= (async () => {
			const siblingDirs = await siblingSessionDirs(layout, readHeader.archive);
			return (
				await mapBatch(siblingDirs, (dir) => sessionFiles(dir, readHeader.archive))
			).flat();
		})();
		return siblingFilesPromise;
	};
	const indexedOwnerFiles = new Map<string, string>();
	const ownerScans = [
		{ files: undefined as readonly string[] | undefined, index: 0, load: loadBaseFiles },
		{ files: undefined as readonly string[] | undefined, index: 0, load: loadSiblingFiles },
	];
	const scanOwnerFiles = async (ownerId: string): Promise<string | undefined> => {
		for (const scan of ownerScans) {
			let files = scan.files;
			if (files === undefined) {
				files = await scan.load();
				scan.files = files;
			}
			while (scan.index < files.length) {
				const batch = files.slice(scan.index, scan.index + HEADER_SCAN_BATCH);
				const headers = await mapBatch(batch, readHeader, HEADER_SCAN_BATCH);
				scan.index += batch.length;
				for (const [index, file] of batch.entries()) {
					const id = headers[index]?.id;
					if (id !== undefined && !indexedOwnerFiles.has(id)) {
						indexedOwnerFiles.set(id, resolve(file));
					}
				}
				const ownerFile = indexedOwnerFiles.get(ownerId);
				if (ownerFile !== undefined) {
					return ownerFile;
				}
			}
		}
		return;
	};
	const findOwnerFile = async (ownerId: string): Promise<string | undefined> =>
		indexedOwnerFiles.get(ownerId) ?? scanOwnerFiles(ownerId);
	const belongs = membership({
		cwd: layout.projectCwd,
		localCwd: layout.localCwd,
		currentFile: scope.currentFile,
		ancestorFiles: layout.ancestorFiles,
		readHeader,
		ownerOf: async (file) => {
			const key = pathComparisonKey(file);
			const ownerFile = ownerByFile.get(key);
			if (ownerFile !== undefined) {
				return { kind: "file", file: ownerFile };
			}
			if (directOwnerFiles.has(key)) {
				return { kind: "current" };
			}
			const ownerId = agentRunOwnerId(file, layout);
			if (ownerId === undefined) {
				return;
			}
			if (ownerId === activeSessionId || ownerId === layout.currentRunOwnerId) {
				return { kind: "current" };
			}
			const resolvedOwner = await findOwnerFile(ownerId);
			return resolvedOwner === undefined ? undefined : { kind: "file", file: resolvedOwner };
		},
	});
	const fileKeyMatch =
		scope.fileKey === undefined
			? undefined
			: (file: string) => matchesFileKey(fileSource(file, layout), scope.fileKey);
	const files = await discoverProjectSessionFiles(
		{
			layout,
			currentFile: scope.currentFile,
			currentSessionId: activeSessionId,
			fileKey: scope.fileKey,
			agentDir: scope.agentDir,
			fileKeyMatch,
			readHeader,
			belongs,
			ownerByFile,
			directOwnerFiles,
		},
		loadBaseFiles,
		loadSiblingFiles,
	);
	const detached = presentText(scope.detachedCurrentFile);
	const detachedFile = detached === undefined ? undefined : resolve(detached);
	const canScan = async (file: string) =>
		detachedFile !== undefined && samePath(file, detachedFile)
			? (await readHeader(file)) !== undefined
			: belongs(file);
	const selected = await newestFirst(
		sessionFileCandidates(files, detachedFile, fileKeyMatch),
		known,
	);
	const selectedPaths = selected.map(({ file }) => file);
	const searchRoot = searchRootFor(layout, selectedPaths);
	for await (const { file, candidates } of searchPhases(
		selected,
		searchRoot,
		scope,
		readHeader.archive,
	)) {
		// Close each header stream before opening another.
		if (await canScan(file)) {
			const source = fileSource(file, layout);
			if (source.startsWith("agent-runs/")) {
				runLocators.set(runLocatorKey(layout.sessionsRoot, shortKey(source)), file);
			}
			yield {
				file,
				candidates,
				source,
				subagent: isSubagentFile(file, layout),
			};
		}
	}
}
