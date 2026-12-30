import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { BoundedCache, matchesStat, StatCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { errorCode, isRecord, optionalString, presentText } from "./contracts.ts";
import { gitWorktreeRoot } from "./files.ts";
import { mapBatch } from "./note-snapshots.ts";
import { pathComparisonKey, samePath, samePlatformText } from "./paths.ts";
import { withoutJournalBom } from "./session-lines.ts";
import type { ArchiveCache, CachedHeader } from "./sqlite-archive.ts";
import type {
	SessionScope,
	SessionFile,
	SessionHeaderInfo,
	SessionListing,
} from "./archive-types.ts";
export type { SessionScope, SessionHeaderInfo, SessionFile } from "./archive-types.ts";

const HEADER_CHUNK_BYTES = 4 * 1024;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;
// A full cyclic pass over a large sessions root can include tens of thousands of nested
// journals. A smaller LRU than the pass opens every unrelated header on every search.
const MAX_CACHED_HEADERS = 65_536;
const MAX_SIBLING_LAYOUTS = 256;

export type ProjectLayout = {
	readonly projectDir?: string | undefined;
	readonly localDir?: string | undefined;
	readonly projectCwd: string;
	readonly localCwd?: string | undefined;
	readonly sessionsRoot: string;
	readonly agentRunsDir?: string | undefined;
	readonly currentRunOwnerId?: string | undefined;
	readonly ancestorFiles: readonly string[];
};

export type HeaderReader = ((file: string) => Promise<SessionHeaderInfo | undefined>) & {
	readonly archive?: ArchiveCache | undefined;
	readonly fingerprint?: (file: string) => FileStatFingerprint | undefined;
};

export function isIgnorableDiscoveryError(error: unknown): boolean {
	if (isRecord(error) && error.name === "AbortError") {
		return false;
	}
	const code = errorCode(error);
	return (
		code === "ENOENT" ||
		code === "ENOTDIR" ||
		code === "EISDIR" ||
		code === "EACCES" ||
		code === "EPERM"
	);
}

const listings = new StatCache<SessionListing>(MAX_CACHED_HEADERS);

/** Cache only direct names. Descendant changes need not touch an ancestor's timestamps. */
export async function sessionListing(
	path: string,
	archive?: ArchiveCache,
): Promise<SessionListing> {
	const dir = resolve(path);
	const info = await stat(dir);
	const key = pathComparisonKey(dir);
	const cached = listings.get(key, info);
	if (cached !== undefined) {
		archive?.rememberListing(dir, info, cached.value);
		return cached.value;
	}
	const persisted = archive?.listing(dir, info);
	const listing = persisted ?? (await readListing(dir));
	listings.set(key, info, listing);
	if (persisted === undefined) {
		archive?.rememberListing(dir, info, listing);
	}
	return listing;
}
async function readListing(path: string): Promise<SessionListing> {
	const dirs: string[] = [];
	const files: string[] = [];
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			dirs.push(entry.name);
		} else if (
			entry.isFile() &&
			entry.name.endsWith(".jsonl") &&
			!entry.name.includes(".intent.")
		) {
			files.push(join(path, entry.name));
		}
	}
	return { dirs, files };
}

async function readDirEntries(path: string, archive?: ArchiveCache): Promise<SessionListing> {
	try {
		return await sessionListing(path, archive);
	} catch (error) {
		if (isIgnorableDiscoveryError(error)) {
			return { dirs: [], files: [] };
		}
		throw error;
	}
}

/** Scan each level concurrently for searches. A single-key lookup stops at its first match. */
export async function sessionFiles(
	dir: string,
	archive?: ArchiveCache,
	match?: (file: string) => boolean,
): Promise<string[]> {
	const files: string[][] = [];
	const queue = [dir];
	for (let index = 0; index < queue.length;) {
		const batch = queue.slice(index, match === undefined ? queue.length : index + 1);
		index += batch.length;
		const entries = await mapBatch(batch, async (path) => ({
			path,
			listing: await readDirEntries(path, archive),
		}));
		for (const { path, listing } of entries) {
			const found = match === undefined ? undefined : listing.files.find(match);
			if (found !== undefined) {
				return [found];
			}
			if (match === undefined) {
				files.push(listing.files);
			}
			// Detached job control/log directories and browser captures aren't session trees.
			for (const name of listing.dirs.filter(
				(child) =>
					child !== "background-commands" && child !== ".pi-agent-browser-artifacts",
			)) {
				queue.push(join(path, name));
			}
		}
	}
	return files.flat();
}

type JournalStats = Map<string, FileStatFingerprint>;

/** Reuse a stat only inside one search. An in-place header rewrite leaves the directory alone. */
async function journalStat(
	file: string,
	known?: JournalStats,
): Promise<FileStatFingerprint | undefined> {
	const key = pathComparisonKey(file);
	const cached = known?.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const info = await stat(file);
	if (!info.isFile()) {
		return;
	}
	known?.set(key, info);
	return info;
}

function compareCodeUnits(left: string, right: string): number {
	if (left < right) {
		return -1;
	}
	return left > right ? 1 : 0;
}

export async function newestFirst(
	files: readonly string[],
	known?: JournalStats,
): Promise<SessionFile[]> {
	const stats = await mapBatch(files, async (file): Promise<SessionFile | undefined> => {
		try {
			const info = await journalStat(file, known);
			return info === undefined ? undefined : { file, info };
		} catch (error) {
			if (isIgnorableDiscoveryError(error)) {
				return undefined;
			}
			throw error;
		}
	});
	return stats
		.filter((item): item is SessionFile => item !== undefined)
		.sort((a, b) =>
			a.info.mtimeMs === b.info.mtimeMs
				? compareCodeUnits(a.file, b.file)
				: b.info.mtimeMs - a.info.mtimeMs,
		);
}

function insideDir(dir: string, file: string): boolean {
	const rel = relative(dir, file);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function realCwd(cwd: string): string {
	const resolved = resolve(cwd);
	try {
		return realpathSync.native(resolved);
	} catch {
		return resolved;
	}
}

/** Resolve aliases only when the lexical cwd differs, and reuse them within this discovery. */
export function projectCwdMatcher(...cwds: readonly string[]): (candidate: string) => boolean {
	const lexical = new Set(cwds.map((cwd) => pathComparisonKey(cwd)));
	const aliases = new Map<string, string>();
	let canonical: Set<string> | undefined;
	const realKey = (cwd: string) => pathComparisonKey(realCwd(cwd));
	return (candidate) => {
		const key = pathComparisonKey(candidate);
		if (lexical.has(key)) {
			return true;
		}
		canonical ??= new Set(cwds.map(realKey));
		let alias = aliases.get(key);
		if (alias === undefined) {
			alias = realKey(candidate);
			aliases.set(key, alias);
		}
		return canonical.has(alias);
	};
}

export function historyProjectCwd(launchCwd: string, activeCwd: string): string {
	const active = resolve(activeCwd);
	if (samePath(active, launchCwd)) {
		return launchCwd;
	}
	const realActive = realCwd(active);
	const realLaunch = realCwd(launchCwd);
	if (samePath(realActive, realLaunch)) {
		return launchCwd;
	}
	const activeRoot = gitWorktreeRoot(active);
	if (activeRoot !== undefined) {
		const launchRoot = gitWorktreeRoot(launchCwd);
		return launchRoot !== undefined && samePath(realCwd(activeRoot), realCwd(launchRoot))
			? launchCwd
			: activeRoot;
	}
	// A deleted descendant has no realpath, but still belongs to its lexical launch directory.
	return insideDir(resolve(launchCwd), active) || insideDir(realLaunch, realActive)
		? launchCwd
		: active;
}

export function isEncodedSessionDir(name: string): boolean {
	return name.length > 4 && name.startsWith("--") && name.endsWith("--");
}

export function isSubagentRunsDir(name: string): boolean {
	return name === "agent-runs" || name === "subagent-runs";
}

export function isNonProjectSessionsDir(name: string): boolean {
	return isSubagentRunsDir(name) || samePlatformText(name, "blobs");
}

function parseHeaderLine(line: Buffer, firstLine: boolean): SessionHeaderInfo | undefined | null {
	try {
		const text = line.toString("utf8");
		const value: unknown = JSON.parse(firstLine ? withoutJournalBom(text, 0) : text);
		if (value === null) {
			return null;
		}
		return isRecord(value) &&
			value.type === "session" &&
			typeof value.id === "string" &&
			value.id !== ""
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

const cachedHeaders = new StatCache<CachedHeader>(MAX_CACHED_HEADERS);

type HeaderChunkStep =
	| { readonly done: true; readonly header: SessionHeaderInfo | undefined }
	| { readonly done: false; readonly carry: readonly Buffer[]; readonly firstLine: boolean };

function scanHeaderChunk(
	chunk: Buffer,
	carry: readonly Buffer[],
	atFirstLine: boolean,
): HeaderChunkStep {
	let pending = carry;
	let firstLine = atFirstLine;
	let start = 0;
	for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
		const slice = chunk.subarray(start, end);
		const line = pending.length === 0 ? slice : Buffer.concat([...pending, slice]);
		pending = [];
		const header = parseHeaderLine(line, firstLine);
		if (header !== null) {
			return { done: true, header };
		}
		firstLine = false;
		start = end + 1;
	}
	if (start < chunk.length) {
		return { done: false, carry: [...pending, Buffer.from(chunk.subarray(start))], firstLine };
	}
	return { done: false, carry: pending, firstLine };
}

function parseFinalHeaderCarry(
	carry: readonly Buffer[],
	firstLine: boolean,
): SessionHeaderInfo | undefined {
	return carry.length === 0
		? undefined
		: (parseHeaderLine(Buffer.concat(carry), firstLine) ?? undefined);
}

async function scanHeaderHandle(
	handle: FileHandle,
	signal?: AbortSignal,
): Promise<SessionHeaderInfo | undefined> {
	const buffer = Buffer.allocUnsafe(HEADER_CHUNK_BYTES);
	let carry: readonly Buffer[] = [];
	let firstLine = true;
	let scanned = 0;
	while (scanned < MAX_HEADER_SCAN_BYTES) {
		signal?.throwIfAborted();
		const length = Math.min(buffer.length, MAX_HEADER_SCAN_BYTES - scanned);
		const { bytesRead } = await handle.read(buffer, 0, length, scanned);
		if (bytesRead === 0) {
			return parseFinalHeaderCarry(carry, firstLine);
		}
		scanned += bytesRead;
		const step = scanHeaderChunk(buffer.subarray(0, bytesRead), carry, firstLine);
		if (step.done) {
			return step.header;
		}
		carry = step.carry;
		firstLine = step.firstLine;
	}
	if (carry.length === 0) {
		return undefined;
	}
	const probe = Buffer.allocUnsafe(1);
	const { bytesRead: extra } = await handle.read(probe, 0, 1, scanned);
	return extra === 0 ? parseFinalHeaderCarry(carry, firstLine) : undefined;
}

async function scanSessionHeader(
	file: string,
	signal?: AbortSignal,
): Promise<SessionHeaderInfo | undefined> {
	const handle = await open(file, "r");
	try {
		return await scanHeaderHandle(handle, signal);
	} finally {
		await handle.close();
	}
}

type HeaderContext = {
	signal: AbortSignal | undefined;
	known: JournalStats | undefined;
	archive: ArchiveCache | undefined;
};
async function readSessionHeader(
	file: string,
	key: string,
	{ signal, known, archive }: HeaderContext,
): Promise<SessionHeaderInfo | undefined> {
	signal?.throwIfAborted();
	try {
		const info = await journalStat(file, known);
		if (info === undefined) {
			return undefined;
		}
		const cached = cachedHeaders.get(key, info);
		let entry: CachedHeader;
		if (cached !== undefined) {
			entry = cached.value;
		} else {
			const row = archive?.header(file, info);
			const header = row === undefined ? await scanSessionHeader(file, signal) : row.value;
			entry = { header };
			cachedHeaders.set(key, info, entry);
		}
		archive?.rememberHeader(file, info, entry);
		return entry.header;
	} catch (error) {
		signal?.throwIfAborted();
		if (isIgnorableDiscoveryError(error)) {
			cachedHeaders.delete(key);
			return undefined;
		}
		throw error;
	}
}

export function headerReader(
	signal?: AbortSignal,
	known?: JournalStats,
	archive?: ArchiveCache,
): HeaderReader {
	const cache = new Map<string, Promise<SessionHeaderInfo | undefined>>();
	const stats = known ?? new Map<string, FileStatFingerprint>();
	const context = { signal, known: stats, archive };
	return Object.assign(
		(file: string) => {
			const resolved = resolve(file);
			const key = pathComparisonKey(resolved);
			let pending = cache.get(key);
			if (pending === undefined) {
				pending = readSessionHeader(resolved, key, context);
				cache.set(key, pending);
			}
			return pending;
		},
		{ archive, fingerprint: (file: string) => stats.get(pathComparisonKey(file)) },
	);
}

type AgentRunContext = {
	readonly sessionsRoot: string;
	readonly agentRunsDir: string;
	readonly ownerId: string;
};

/** Locate `<ownerId>` even when the journal lives directly inside it. */
function enclosingRunDir(dir: string): AgentRunContext | undefined {
	let current = resolve(dir);
	while (true) {
		const name = basename(current);
		if (isEncodedSessionDir(name) || name === "sessions") {
			return undefined;
		}
		const parent = dirname(current);
		if (parent === current) {
			return undefined;
		}
		if (isSubagentRunsDir(basename(parent))) {
			return {
				sessionsRoot: dirname(parent),
				agentRunsDir: parent,
				ownerId: name,
			};
		}
		current = parent;
	}
}

function hasEncodedProject(sessionsRoot: string): boolean {
	try {
		return readdirSync(sessionsRoot, { withFileTypes: true }).some(
			(entry) => entry.isDirectory() && isEncodedSessionDir(entry.name),
		);
	} catch (error) {
		if (isIgnorableDiscoveryError(error)) {
			return false;
		}
		throw error;
	}
}

function agentRunContext(dir: string, parentSession?: string): AgentRunContext | undefined {
	const run = enclosingRunDir(dir);
	if (run === undefined || basename(run.agentRunsDir) !== "agent-runs") {
		return undefined;
	}
	// A custom sessions root can also be established by a fork from a sibling project.
	const parent = presentText(parentSession);
	return basename(run.sessionsRoot) === "sessions" ||
		(parent !== undefined &&
			insideDir(run.sessionsRoot, parent) &&
			!insideDir(run.agentRunsDir, parent)) ||
		hasEncodedProject(run.sessionsRoot)
		? run
		: undefined;
}

// Pi encodes the absolute cwd in default session directory names.
export function encodedCwd(cwd: string): string {
	return `--${resolve(cwd)
		.replace(/^[/\\]/u, "")
		.replace(/[/\\:]/gu, "-")}--`;
}

export function destinationHistoryDir(
	launch: Pick<SessionScope, "cwd" | "dir" | "parentSession">,
	destinationCwd: string,
): string {
	const run = agentRunContext(launch.dir, launch.parentSession);
	if (run !== undefined) {
		return join(run.sessionsRoot, encodedCwd(destinationCwd));
	}
	return samePlatformText(basename(launch.dir), encodedCwd(launch.cwd))
		? join(dirname(launch.dir), encodedCwd(destinationCwd))
		: launch.dir;
}

function isInsideSubagentTree(file: string, sessionsRoot: string): boolean {
	const run = enclosingRunDir(dirname(resolve(file)));
	return (
		run !== undefined &&
		(samePath(run.sessionsRoot, sessionsRoot) || insideDir(sessionsRoot, run.sessionsRoot))
	);
}

type SessionAncestor = { readonly file: string; readonly header: SessionHeaderInfo };

async function ancestorChain(
	start: string | undefined,
	readHeader: HeaderReader,
	originFile?: string,
	watch?: (file: string) => void,
): Promise<SessionAncestor[]> {
	const seen = new Set<string>();
	if (originFile !== undefined) {
		seen.add(pathComparisonKey(originFile));
	}
	const chain: SessionAncestor[] = [];
	const first = presentText(start);
	let current = first === undefined ? undefined : resolve(first);
	while (current !== undefined) {
		const key = pathComparisonKey(current);
		if (seen.has(key)) {
			break;
		}
		seen.add(key);
		const header = await readHeader(current);
		watch?.(current);
		if (header === undefined) {
			break;
		}
		chain.push({ file: current, header });
		const next = presentText(header.parentSession);
		current = next === undefined ? undefined : resolve(next);
	}
	return chain;
}

type DiscoveredLayout = {
	readonly projectDir?: string | undefined;
	readonly localDir?: string | undefined;
	readonly projectCwd: string;
	readonly localCwd?: string | undefined;
	readonly ancestorFiles: readonly string[];
};
type FingerprintedPath = readonly [file: string, info: FileStatFingerprint | undefined];
type SiblingLayoutMatch = {
	readonly layout: DiscoveredLayout;
	/** Only owner matches can be revalidated without scanning sibling project directories. */
	readonly watchedFiles?: readonly FingerprintedPath[];
};
type CachedSiblingLayout = {
	readonly watchedFiles: readonly FingerprintedPath[];
	readonly projectInfo?: FileStatFingerprint | undefined;
	readonly localInfo?: FileStatFingerprint | undefined;
	readonly sessionsRootInfo?: FileStatFingerprint | undefined;
	readonly layout: DiscoveredLayout;
};
const resolvedSiblingLayouts = new BoundedCache<string, CachedSiblingLayout>({
	maxEntries: MAX_SIBLING_LAYOUTS,
	touchOnGet: true,
});

function pathFingerprint(path: string | undefined): FileStatFingerprint | undefined {
	if (path === undefined) {
		return undefined;
	}
	try {
		return statSync(path, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}
function unchangedPath(
	path: string | undefined,
	expected: FileStatFingerprint | undefined,
): boolean {
	if (path === undefined) {
		return true;
	}
	const current = pathFingerprint(path);
	return expected !== undefined && current !== undefined && matchesStat(expected, current);
}
function stillMissing(file: string): boolean {
	try {
		return statSync(file, { throwIfNoEntry: false }) === undefined;
	} catch (error) {
		return errorCode(error) === "ENOTDIR";
	}
}
function isValidCachedLayout(cached: CachedSiblingLayout, sessionsRoot: string): boolean {
	return (
		cached.watchedFiles.every(([file, expected]) =>
			expected === undefined ? stillMissing(file) : unchangedPath(file, expected),
		) &&
		unchangedPath(cached.layout.projectDir, cached.projectInfo) &&
		unchangedPath(cached.layout.localDir, cached.localInfo) &&
		unchangedPath(sessionsRoot, cached.sessionsRootInfo)
	);
}

function siblingProjectDirOf(file: string, sessionsRoot: string): string | undefined {
	const rel = relative(sessionsRoot, resolve(file));
	if (isAbsolute(rel)) {
		return undefined;
	}
	const [first] = rel.split(sep);
	return first === undefined || first === "" || first === ".." || isNonProjectSessionsDir(first)
		? undefined
		: join(sessionsRoot, first);
}

export function isSubagentFile(file: string, layout: ProjectLayout): boolean {
	const resolved = resolve(file);
	if (isInsideSubagentTree(resolved, layout.sessionsRoot)) {
		return true;
	}
	const dirs = [layout.projectDir, layout.localDir];
	if (dirs.some((dir) => dir !== undefined && samePath(dirname(resolved), dir))) {
		return false;
	}
	if (dirs.some((dir) => dir !== undefined && insideDir(dir, resolved))) {
		return true;
	}
	const siblingDir = siblingProjectDirOf(resolved, layout.sessionsRoot);
	return siblingDir !== undefined && !samePath(dirname(resolved), siblingDir);
}

async function listSiblingSessionFiles(
	sessionsRoot: string,
	archive: ArchiveCache | undefined,
	excludedDir?: string,
): Promise<string[]> {
	const excludedKey = excludedDir === undefined ? undefined : pathComparisonKey(excludedDir);
	try {
		const { dirs } = await sessionListing(sessionsRoot, archive);
		const siblingDirs = dirs
			.filter((name) => !isNonProjectSessionsDir(name))
			.map((name) => join(sessionsRoot, name))
			.filter((dir) => excludedKey === undefined || pathComparisonKey(dir) !== excludedKey);
		return (await mapBatch(siblingDirs, (dir) => sessionFiles(dir, archive))).flat();
	} catch (error) {
		if (isIgnorableDiscoveryError(error)) {
			return [];
		}
		throw error;
	}
}

type SiblingLookup = {
	readonly cwd: string;
	readonly runCtx: AgentRunContext;
	readonly siblingFiles: readonly string[];
	readonly readHeader: HeaderReader;
};

async function toCachedOwnerLayout(
	file: string,
	header: SessionHeaderInfo,
	lookup: SiblingLookup,
): Promise<SiblingLayoutMatch> {
	const resolvedFile = resolve(file);
	const localDir = siblingProjectDirOf(resolvedFile, lookup.runCtx.sessionsRoot);
	const ownerCwd = presentText(header.cwd);
	const resolvedOwnerCwd = ownerCwd === undefined ? lookup.cwd : resolve(ownerCwd);
	const watched = [resolvedFile];
	const chain = await ancestorChain(
		header.parentSession,
		lookup.readHeader,
		resolvedFile,
		(path) => {
			watched.push(path);
		},
	);
	const fingerprint = lookup.readHeader.fingerprint;
	const watchedFiles =
		fingerprint === undefined
			? {}
			: { watchedFiles: watched.map((path) => [path, fingerprint(path)] as const) };
	const root = chain.at(-1);
	if (
		root !== undefined &&
		agentRunContext(dirname(root.file), root.header.parentSession) === undefined
	) {
		const rootDir = dirname(root.file);
		const rootCwd = presentText(root.header.cwd);
		return {
			...watchedFiles,
			layout: {
				projectDir: rootDir,
				localDir:
					localDir !== undefined && samePath(localDir, rootDir) ? undefined : localDir,
				projectCwd: rootCwd === undefined ? resolvedOwnerCwd : resolve(rootCwd),
				localCwd: resolvedOwnerCwd,
				ancestorFiles: [resolvedFile, ...chain.map((item) => item.file)],
			},
		};
	}
	return {
		...watchedFiles,
		layout: {
			projectDir: localDir,
			projectCwd: resolvedOwnerCwd,
			ancestorFiles: [resolvedFile],
		},
	};
}

async function findOwnerInFiles(
	files: readonly string[],
	lookup: SiblingLookup,
): Promise<SiblingLayoutMatch | undefined> {
	for (const file of files) {
		const header = await lookup.readHeader(file);
		if (header?.id === lookup.runCtx.ownerId) {
			return await toCachedOwnerLayout(file, header, lookup);
		}
	}
	return undefined;
}

async function matchOwnerSiblingLayout(
	lookup: SiblingLookup,
): Promise<SiblingLayoutMatch | undefined> {
	const { ownerId } = lookup.runCtx;
	const hinted = lookup.siblingFiles.filter((file) => basename(file).includes(ownerId));
	const hintedMatch = await findOwnerInFiles(hinted, lookup);
	if (hintedMatch !== undefined) {
		return hintedMatch;
	}
	const remaining = lookup.siblingFiles.filter((file) => !basename(file).includes(ownerId));
	if (remaining.length === 0) {
		return undefined;
	}
	const matches = (
		await mapBatch(remaining, async (file) => ({
			file,
			header: await lookup.readHeader(file),
		}))
	).filter(({ header }) => header?.id === ownerId);
	if (matches.length === 0) {
		return undefined;
	}
	const candidates = await newestFirst(matches.map(({ file }) => file));
	return findOwnerInFiles(
		candidates.map(({ file }) => file),
		lookup,
	);
}

async function matchFallbackCwdLayout(
	lookup: SiblingLookup,
): Promise<SiblingLayoutMatch | undefined> {
	const matchCwd = projectCwdMatcher(lookup.cwd);
	const headers = await mapBatch(lookup.siblingFiles, async (file) => ({
		file,
		header: await lookup.readHeader(file),
	}));
	const matchingFiles = headers
		.filter(({ header }) => {
			const headerCwd = presentText(header?.cwd);
			return headerCwd !== undefined && matchCwd(headerCwd);
		})
		.map(({ file }) => file);
	if (matchingFiles.length === 0) {
		return undefined;
	}
	const best = (await newestFirst(matchingFiles))[0];
	if (best === undefined) {
		return undefined;
	}
	return {
		layout: {
			projectDir: siblingProjectDirOf(best.file, lookup.runCtx.sessionsRoot),
			projectCwd: lookup.cwd,
			ancestorFiles: [],
		},
	};
}

async function findSiblingProjectLayout(
	cwd: string,
	runCtx: AgentRunContext,
	readHeader: HeaderReader,
): Promise<SiblingLayoutMatch | undefined> {
	const expectedDir = join(runCtx.sessionsRoot, encodedCwd(cwd));
	const expectedFiles = existsSync(expectedDir)
		? await sessionFiles(expectedDir, readHeader.archive)
		: [];
	if (expectedFiles.length > 0) {
		const ownerInExpected = await matchOwnerSiblingLayout({
			cwd,
			runCtx,
			siblingFiles: expectedFiles,
			readHeader,
		});
		if (ownerInExpected !== undefined) {
			return ownerInExpected;
		}
	}
	const remainingFiles = await listSiblingSessionFiles(
		runCtx.sessionsRoot,
		readHeader.archive,
		expectedFiles.length > 0 ? expectedDir : undefined,
	);
	const allFiles = [...expectedFiles, ...remainingFiles];
	if (allFiles.length === 0) {
		return undefined;
	}
	const ownerInRemaining =
		remainingFiles.length > 0
			? await matchOwnerSiblingLayout({
					cwd,
					runCtx,
					siblingFiles: remainingFiles,
					readHeader,
				})
			: undefined;
	return (
		ownerInRemaining ??
		matchFallbackCwdLayout({ cwd, runCtx, siblingFiles: allFiles, readHeader })
	);
}

async function discoverSiblingProjectLayout(
	cwd: string,
	runCtx: AgentRunContext,
	readHeader: HeaderReader,
): Promise<DiscoveredLayout> {
	const cacheKey = `${pathComparisonKey(runCtx.sessionsRoot)}\0${runCtx.ownerId}\0${pathComparisonKey(cwd)}`;
	const cached = resolvedSiblingLayouts.get(cacheKey);
	if (cached !== undefined) {
		if (isValidCachedLayout(cached, runCtx.sessionsRoot)) {
			return cached.layout;
		}
		resolvedSiblingLayouts.delete(cacheKey);
	}
	const sessionsRootInfo = pathFingerprint(runCtx.sessionsRoot);
	const match = await findSiblingProjectLayout(cwd, runCtx, readHeader);
	if (match !== undefined) {
		const { layout, watchedFiles } = match;
		if (watchedFiles !== undefined) {
			resolvedSiblingLayouts.set(cacheKey, {
				layout,
				watchedFiles,
				projectInfo: pathFingerprint(layout.projectDir),
				localInfo: pathFingerprint(layout.localDir),
				sessionsRootInfo,
			});
		}
		return match.layout;
	}
	return { projectDir: undefined, projectCwd: cwd, ancestorFiles: [] };
}

function ancestorAgentRunLayout(
	chain: readonly SessionAncestor[],
	ancestor: SessionAncestor,
	cwd: string,
	runCtx: AgentRunContext,
): ProjectLayout {
	const rootDir = dirname(ancestor.file);
	const nearestMain = chain.find(
		(item) => agentRunContext(dirname(item.file), item.header.parentSession) === undefined,
	);
	const localDir = nearestMain === undefined ? undefined : dirname(nearestMain.file);
	const ancestorCwd = presentText(ancestor.header.cwd);
	const localMainCwd = presentText(nearestMain?.header.cwd);
	return {
		projectDir: rootDir,
		localDir: localDir !== undefined && samePath(localDir, rootDir) ? undefined : localDir,
		projectCwd: ancestorCwd === undefined ? cwd : resolve(ancestorCwd),
		localCwd: localMainCwd === undefined ? cwd : resolve(localMainCwd),
		sessionsRoot: runCtx.sessionsRoot,
		agentRunsDir: runCtx.agentRunsDir,
		currentRunOwnerId: runCtx.ownerId,
		ancestorFiles: chain.map((item) => item.file),
	};
}

async function resolveAgentRunLayout(
	scope: SessionScope,
	cwd: string,
	runCtx: AgentRunContext,
	readHeader: HeaderReader,
): Promise<ProjectLayout> {
	const currentFile = presentText(scope.currentFile);
	const parent =
		presentText(scope.parentSession) ??
		(currentFile === undefined ? undefined : (await readHeader(currentFile))?.parentSession);
	const chain = await ancestorChain(parent, readHeader, currentFile);
	const ancestor = chain.at(-1);
	if (
		ancestor !== undefined &&
		agentRunContext(dirname(ancestor.file), ancestor.header.parentSession) === undefined
	) {
		return ancestorAgentRunLayout(chain, ancestor, cwd, runCtx);
	}
	const discovered = await discoverSiblingProjectLayout(cwd, runCtx, readHeader);
	return {
		projectDir: discovered.projectDir,
		localDir: discovered.localDir,
		projectCwd: discovered.projectCwd,
		localCwd: discovered.localCwd,
		sessionsRoot: runCtx.sessionsRoot,
		agentRunsDir: runCtx.agentRunsDir,
		currentRunOwnerId: runCtx.ownerId,
		ancestorFiles: [...chain.map((item) => item.file), ...discovered.ancestorFiles],
	};
}

function existingAgentRunsDir(sessionsRoot: string, projectDir: string): string | undefined {
	const candidate = join(sessionsRoot, "agent-runs");
	return !samePath(candidate, projectDir) && existsSync(candidate) ? candidate : undefined;
}

function chooseSessionsRoot(localDir: string, rootDir: string): string {
	const rootParent = dirname(rootDir);
	return basename(rootParent) === "sessions" || isEncodedSessionDir(basename(rootDir))
		? rootParent
		: dirname(localDir);
}

async function resolveRootAgentRunMainLayout(
	rootRunCtx: AgentRunContext,
	local: {
		readonly dir: string;
		readonly cwd: string;
		readonly ancestorFiles: readonly string[];
	},
	readHeader: HeaderReader,
): Promise<ProjectLayout> {
	const discovered = await discoverSiblingProjectLayout(local.cwd, rootRunCtx, readHeader);
	const localDir =
		discovered.projectDir === undefined || samePath(discovered.projectDir, local.dir)
			? undefined
			: local.dir;
	return {
		projectDir: discovered.projectDir ?? local.dir,
		localDir,
		projectCwd: discovered.projectCwd,
		localCwd: local.cwd,
		sessionsRoot: rootRunCtx.sessionsRoot,
		agentRunsDir: rootRunCtx.agentRunsDir,
		currentRunOwnerId: rootRunCtx.ownerId,
		ancestorFiles: [...local.ancestorFiles, ...discovered.ancestorFiles],
	};
}

async function resolveMainSessionLayout(
	scope: SessionScope,
	dir: string,
	cwd: string,
	readHeader: HeaderReader,
): Promise<ProjectLayout> {
	const currentFile = presentText(scope.currentFile);
	const parent =
		presentText(scope.parentSession) ??
		(currentFile === undefined ? undefined : (await readHeader(currentFile))?.parentSession);
	const chain = await ancestorChain(parent, readHeader, currentFile);
	const ancestorFiles = chain.map((item) => item.file);
	const root = chain.at(-1);
	if (root === undefined) {
		const sessionsRoot = dirname(dir);
		return {
			projectDir: dir,
			projectCwd: cwd,
			sessionsRoot,
			agentRunsDir: existingAgentRunsDir(sessionsRoot, dir),
			ancestorFiles,
		};
	}
	const rootRunCtx = agentRunContext(dirname(root.file), root.header.parentSession);
	if (rootRunCtx !== undefined) {
		return resolveRootAgentRunMainLayout(rootRunCtx, { dir, cwd, ancestorFiles }, readHeader);
	}
	const rootDir = dirname(root.file);
	const rootCwd = presentText(root.header.cwd);
	const sessionsRoot = chooseSessionsRoot(dir, rootDir);
	return {
		projectDir: rootDir,
		localDir: samePath(rootDir, dir) ? undefined : dir,
		projectCwd: rootCwd === undefined ? cwd : resolve(rootCwd),
		localCwd: cwd,
		sessionsRoot,
		agentRunsDir: existingAgentRunsDir(sessionsRoot, rootDir),
		ancestorFiles,
	};
}

export function projectRunContext(scope: SessionScope): AgentRunContext | undefined {
	const currentFile = presentText(scope.currentFile);
	return agentRunContext(
		currentFile === undefined ? scope.dir : dirname(currentFile),
		scope.parentSession,
	);
}

export async function resolveProjectLayout(
	scope: SessionScope,
	readHeader: HeaderReader,
): Promise<ProjectLayout> {
	const cwd = resolve(scope.cwd);
	const runCtx = projectRunContext(scope);
	return runCtx === undefined
		? resolveMainSessionLayout(scope, resolve(scope.dir), cwd, readHeader)
		: resolveAgentRunLayout(scope, cwd, runCtx, readHeader);
}

export function fileSource(file: string, layout: ProjectLayout): string {
	const resolved = resolve(file);
	const rel =
		layout.projectDir !== undefined && insideDir(layout.projectDir, resolved)
			? relative(layout.projectDir, resolved)
			: relative(layout.sessionsRoot, resolved);
	return rel.replaceAll(sep, "/");
}

export function searchRootFor(layout: ProjectLayout, files: readonly string[]): string {
	const { projectDir, sessionsRoot } = layout;
	const first = files[0];
	if (first === undefined) {
		return projectDir ?? sessionsRoot;
	}
	if (projectDir !== undefined && files.every((file) => insideDir(projectDir, file))) {
		return projectDir;
	}
	return files.every((file) => insideDir(sessionsRoot, file))
		? sessionsRoot
		: (presentText(parse(resolve(first)).root) ?? resolve("/"));
}
