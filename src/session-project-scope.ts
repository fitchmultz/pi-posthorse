import { type Dirent, existsSync, type Stats } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { errorCode, isRecord, optionalString, presentText } from "./contracts.ts";
import { gitWorktreeRoot } from "./files.ts";
import { mapBatch } from "./note-snapshots.ts";
import { pathComparisonKey, samePath, samePlatformText } from "./paths.ts";

const HEADER_CHUNK_BYTES = 4 * 1024;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;
const MAX_CACHED_HEADERS = 65_536;

export type SessionFile = {
	readonly file: string;
	readonly size: number;
	readonly mtime: number;
};

export type SessionHeaderInfo = {
	readonly id: string;
	readonly cwd?: string | undefined;
	readonly parentSession?: string | undefined;
};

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

export type HeaderReader = (file: string) => Promise<SessionHeaderInfo | undefined>;

export type SessionScope = {
	readonly dir: string;
	readonly cwd: string;
	readonly currentFile?: string | undefined;
	/** Scan this journal without using its location, parent or descendants to discover peers. */
	readonly detachedCurrentFile?: string | undefined;
	readonly currentSessionId?: string | undefined;
	readonly parentSession?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly fileKey?: string | undefined;
	/** Raw-text needles; files without any of them are skipped. */
	readonly needles?: readonly string[] | undefined;
};

function isIgnorableDiscoveryError(error: unknown): boolean {
	const code = errorCode(error);
	return (
		code === "ENOENT" ||
		code === "ENOTDIR" ||
		code === "EISDIR" ||
		code === "EACCES" ||
		code === "EPERM"
	);
}

async function readDirEntries(path: string): Promise<Dirent[]> {
	try {
		return await readdir(path, { withFileTypes: true });
	} catch (error) {
		if (isIgnorableDiscoveryError(error)) {
			return [];
		}
		throw error;
	}
}

/** Breadth-first, like readdirSync's recursive order, reading each level concurrently. */
export async function sessionFiles(dir: string): Promise<string[]> {
	const files: string[] = [];
	let level = [dir];
	while (level.length > 0) {
		const listings = await Promise.all(level.map(readDirEntries));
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

export async function newestFirst(files: readonly string[]): Promise<SessionFile[]> {
	const stats = await mapBatch(files, async (file): Promise<SessionFile | undefined> => {
		try {
			const info = await stat(file);
			return { file, size: info.size, mtime: info.mtimeMs };
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return undefined;
			}
			throw error;
		}
	});
	return stats
		.filter((item): item is SessionFile => item !== undefined)
		.sort((a, b) => b.mtime - a.mtime);
}

function insideDir(dir: string, file: string): boolean {
	const rel = relative(dir, file);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function historyProjectCwd(launchCwd: string, activeCwd: string): string {
	const active = resolve(activeCwd);
	if (samePath(active, launchCwd)) {
		return launchCwd;
	}
	const activeRoot = gitWorktreeRoot(active);
	if (activeRoot !== undefined) {
		const launchRoot = gitWorktreeRoot(launchCwd);
		return launchRoot !== undefined && samePath(activeRoot, launchRoot)
			? launchCwd
			: activeRoot;
	}
	return insideDir(launchCwd, active) ? launchCwd : active;
}

export function isEncodedSessionDir(name: string): boolean {
	return name.length > 4 && name.startsWith("--") && name.endsWith("--");
}

export function isSubagentRunsDir(name: string): boolean {
	return name === "agent-runs" || name === "subagent-runs";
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

type CachedHeader = {
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	readonly ctimeMs: number;
	readonly header: SessionHeaderInfo | undefined;
};
const cachedHeaders = new Map<string, CachedHeader>();

function matchingCachedHeader(key: string, info: Stats): CachedHeader | undefined {
	const cached = cachedHeaders.get(key);
	if (cached === undefined) {
		return undefined;
	}
	if (
		cached.dev === info.dev &&
		cached.ino === info.ino &&
		cached.size === info.size &&
		cached.mtimeMs === info.mtimeMs &&
		cached.ctimeMs === info.ctimeMs
	) {
		cachedHeaders.delete(key);
		cachedHeaders.set(key, cached);
		return cached;
	}
	cachedHeaders.delete(key);
	return undefined;
}

function rememberHeader(key: string, info: Stats, header: SessionHeaderInfo | undefined): void {
	cachedHeaders.delete(key);
	if (cachedHeaders.size >= MAX_CACHED_HEADERS) {
		const oldest = cachedHeaders.keys().next().value;
		if (oldest !== undefined) {
			cachedHeaders.delete(oldest);
		}
	}
	cachedHeaders.set(key, {
		dev: info.dev,
		ino: info.ino,
		size: info.size,
		mtimeMs: info.mtimeMs,
		ctimeMs: info.ctimeMs,
		header,
	});
}

type HeaderChunkStep =
	| { readonly done: true; readonly header: SessionHeaderInfo | undefined }
	| { readonly done: false; readonly carry: readonly Buffer[] };

function scanHeaderChunk(chunk: Buffer, carry: readonly Buffer[]): HeaderChunkStep {
	let pending = carry;
	let start = 0;
	for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
		const slice = chunk.subarray(start, end);
		const line = pending.length === 0 ? slice : Buffer.concat([...pending, slice]);
		pending = [];
		const header = parseHeaderLine(line);
		if (header !== null) {
			return { done: true, header };
		}
		start = end + 1;
	}
	if (start < chunk.length) {
		return { done: false, carry: [...pending, Buffer.from(chunk.subarray(start))] };
	}
	return { done: false, carry: pending };
}

function parseFinalHeaderCarry(carry: readonly Buffer[]): SessionHeaderInfo | undefined {
	return carry.length === 0 ? undefined : (parseHeaderLine(Buffer.concat(carry)) ?? undefined);
}

async function scanHeaderHandle(
	handle: FileHandle,
	signal?: AbortSignal,
): Promise<SessionHeaderInfo | undefined> {
	const buffer = Buffer.allocUnsafe(HEADER_CHUNK_BYTES);
	let carry: readonly Buffer[] = [];
	let scanned = 0;
	while (scanned < MAX_HEADER_SCAN_BYTES) {
		signal?.throwIfAborted();
		const length = Math.min(buffer.length, MAX_HEADER_SCAN_BYTES - scanned);
		const { bytesRead } = await handle.read(buffer, 0, length, scanned);
		if (bytesRead === 0) {
			return parseFinalHeaderCarry(carry);
		}
		scanned += bytesRead;
		const step = scanHeaderChunk(buffer.subarray(0, bytesRead), carry);
		if (step.done) {
			return step.header;
		}
		carry = step.carry;
	}
	if (carry.length === 0) {
		return undefined;
	}
	const probe = Buffer.allocUnsafe(1);
	const { bytesRead: extra } = await handle.read(probe, 0, 1, scanned);
	return extra === 0 ? parseFinalHeaderCarry(carry) : undefined;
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

async function readSessionHeader(
	file: string,
	key: string,
	signal?: AbortSignal,
): Promise<SessionHeaderInfo | undefined> {
	signal?.throwIfAborted();
	try {
		const info = await stat(file);
		if (!info.isFile()) {
			return undefined;
		}
		const cached = matchingCachedHeader(key, info);
		if (cached !== undefined) {
			return cached.header;
		}
		const header = await scanSessionHeader(file, signal);
		rememberHeader(key, info, header);
		return header;
	} catch (error) {
		signal?.throwIfAborted();
		if (isIgnorableDiscoveryError(error)) {
			cachedHeaders.delete(key);
			return undefined;
		}
		throw error;
	}
}

export function headerReader(signal?: AbortSignal): HeaderReader {
	const cache = new Map<string, Promise<SessionHeaderInfo | undefined>>();
	return (file) => {
		const resolved = resolve(file);
		const key = pathComparisonKey(resolved);
		let pending = cache.get(key);
		if (pending === undefined) {
			pending = readSessionHeader(resolved, key, signal);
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

// Pi encodes the absolute cwd in default session directory names.
function encodedCwd(cwd: string): string {
	return `--${resolve(cwd)
		.replace(/^[/\\]/u, "")
		.replace(/[/\\:]/gu, "-")}--`;
}

export function destinationHistoryDir(
	launch: Pick<SessionScope, "cwd" | "dir">,
	destinationCwd: string,
): string {
	const run = agentRunContext(launch.dir);
	if (run !== undefined) {
		return join(run.sessionsRoot, encodedCwd(destinationCwd));
	}
	return samePlatformText(basename(launch.dir), encodedCwd(launch.cwd))
		? join(dirname(launch.dir), encodedCwd(destinationCwd))
		: launch.dir;
}

function isInsideSubagentTree(file: string): boolean {
	let current = dirname(resolve(file));
	while (true) {
		const parent = dirname(current);
		if (parent === current) {
			return false;
		}
		if (isSubagentRunsDir(basename(parent))) {
			return true;
		}
		current = parent;
	}
}

type SessionAncestor = { readonly file: string; readonly header: SessionHeaderInfo };

async function ancestorChain(
	start: string | undefined,
	readHeader: HeaderReader,
	originFile?: string,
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
type CachedSiblingLayout = {
	readonly anchorFile?: string | undefined;
	readonly layout: DiscoveredLayout;
};
const resolvedSiblingLayouts = new Map<string, CachedSiblingLayout>();

function isValidCachedLayout(cached: CachedSiblingLayout): boolean {
	if (cached.anchorFile !== undefined && !existsSync(cached.anchorFile)) {
		return false;
	}
	return (
		(cached.layout.projectDir === undefined || existsSync(cached.layout.projectDir)) &&
		(cached.layout.localDir === undefined || existsSync(cached.layout.localDir))
	);
}

function siblingProjectDirOf(file: string, sessionsRoot: string): string | undefined {
	const rel = relative(sessionsRoot, resolve(file));
	if (isAbsolute(rel)) {
		return undefined;
	}
	const [first] = rel.split(sep);
	return first === undefined || first === "" || first === ".." || isSubagentRunsDir(first)
		? undefined
		: join(sessionsRoot, first);
}

export function isSubagentFile(file: string, layout: ProjectLayout): boolean {
	const resolved = resolve(file);
	if (isInsideSubagentTree(resolved)) {
		return true;
	}
	for (const dir of [layout.projectDir, layout.localDir]) {
		if (dir !== undefined && insideDir(dir, resolved)) {
			return !samePath(dirname(resolved), dir);
		}
	}
	const siblingDir = siblingProjectDirOf(resolved, layout.sessionsRoot);
	return siblingDir !== undefined && !samePath(dirname(resolved), siblingDir);
}

async function listSiblingSessionFiles(sessionsRoot: string): Promise<string[]> {
	try {
		const entries = await readdir(sessionsRoot, { withFileTypes: true });
		const siblingDirs = entries
			.filter((entry) => entry.isDirectory() && !isSubagentRunsDir(entry.name))
			.map((entry) => join(sessionsRoot, entry.name));
		return (await mapBatch(siblingDirs, sessionFiles)).flat();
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
};

async function toCachedOwnerLayout(
	file: string,
	header: SessionHeaderInfo,
	lookup: SiblingLookup,
): Promise<CachedSiblingLayout> {
	const resolvedFile = resolve(file);
	const localDir = siblingProjectDirOf(resolvedFile, lookup.runCtx.sessionsRoot);
	const ownerCwd = presentText(header.cwd);
	const resolvedOwnerCwd = ownerCwd === undefined ? lookup.cwd : resolve(ownerCwd);
	const chain = await ancestorChain(header.parentSession, lookup.readHeader, resolvedFile);
	const root = chain.at(-1);
	if (root !== undefined && agentRunContext(dirname(root.file)) === undefined) {
		const rootDir = dirname(root.file);
		const rootCwd = presentText(root.header.cwd);
		return {
			anchorFile: resolvedFile,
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
		anchorFile: resolvedFile,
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
): Promise<CachedSiblingLayout | undefined> {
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
): Promise<CachedSiblingLayout | undefined> {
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
): Promise<CachedSiblingLayout | undefined> {
	const headers = await mapBatch(lookup.siblingFiles, async (file) => ({
		file,
		header: await lookup.readHeader(file),
	}));
	const matchingFiles = headers
		.filter(({ header }) => {
			const headerCwd = presentText(header?.cwd);
			return headerCwd !== undefined && samePath(headerCwd, lookup.cwd);
		})
		.map(({ file }) => file);
	if (matchingFiles.length === 0) {
		return undefined;
	}
	const sorted = (await newestFirst(matchingFiles)).sort((a, b) =>
		b.mtime !== a.mtime ? b.mtime - a.mtime : a.file.localeCompare(b.file),
	);
	const best = sorted[0];
	if (best === undefined) {
		return undefined;
	}
	return {
		anchorFile: resolve(best.file),
		layout: {
			projectDir: siblingProjectDirOf(best.file, lookup.runCtx.sessionsRoot),
			projectCwd: lookup.cwd,
			ancestorFiles: [],
		},
	};
}

async function discoverSiblingProjectLayout(
	cwd: string,
	runCtx: AgentRunContext,
	readHeader: HeaderReader,
): Promise<DiscoveredLayout> {
	const cacheKey = `${pathComparisonKey(runCtx.sessionsRoot)}\0${runCtx.ownerId}\0${pathComparisonKey(cwd)}`;
	const cached = resolvedSiblingLayouts.get(cacheKey);
	if (cached !== undefined && isValidCachedLayout(cached)) {
		return cached.layout;
	}
	const siblingFiles = await listSiblingSessionFiles(runCtx.sessionsRoot);
	if (siblingFiles.length === 0) {
		return { projectDir: undefined, projectCwd: cwd, ancestorFiles: [] };
	}
	const lookup: SiblingLookup = {
		cwd,
		runCtx,
		siblingFiles,
		readHeader,
	};
	const match = (await matchOwnerSiblingLayout(lookup)) ?? (await matchFallbackCwdLayout(lookup));
	if (match !== undefined) {
		resolvedSiblingLayouts.set(cacheKey, match);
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
	const nearestMain = chain.find((item) => agentRunContext(dirname(item.file)) === undefined);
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
	if (ancestor !== undefined && agentRunContext(dirname(ancestor.file)) === undefined) {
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
	if (basename(rootParent) === "sessions" || isEncodedSessionDir(basename(rootDir))) {
		return rootParent;
	}
	return dirname(localDir);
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
	const rootRunCtx = agentRunContext(dirname(root.file));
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

export async function resolveProjectLayout(
	scope: SessionScope,
	readHeader: HeaderReader,
): Promise<ProjectLayout> {
	const dir = resolve(scope.dir);
	const cwd = resolve(scope.cwd);
	const currentFile = presentText(scope.currentFile);
	const runCtx = agentRunContext(currentFile === undefined ? dir : dirname(currentFile));
	if (runCtx === undefined) {
		return resolveMainSessionLayout(scope, dir, cwd, readHeader);
	}
	return resolveAgentRunLayout(scope, cwd, runCtx, readHeader);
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

type RunOwner =
	| { readonly kind: "file"; readonly file: string }
	| { readonly kind: "current" }
	| undefined;

export type MembershipConfig = {
	readonly cwd: string;
	readonly localCwd?: string | undefined;
	readonly currentFile?: string | undefined;
	readonly ancestorFiles?: readonly string[] | undefined;
	readonly readHeader: HeaderReader;
	readonly ownerOf: (file: string) => RunOwner;
};

function matchesProjectCwd(headerCwd: string | undefined, config: MembershipConfig): boolean {
	const cwd = presentText(headerCwd);
	if (cwd === undefined) {
		return false;
	}
	return (
		samePath(cwd, config.cwd) ||
		(config.localCwd !== undefined && samePath(cwd, config.localCwd))
	);
}

/** Scope memoization is owned by one enumeration; forked and subagent runs inherit their parent's project. */
export function membership(config: MembershipConfig): (file: string) => Promise<boolean> {
	const visible = new Map<string, boolean>();
	const rawCurrent = presentText(config.currentFile);
	const currentKey = rawCurrent === undefined ? undefined : pathComparisonKey(rawCurrent);
	const ancestors = new Set((config.ancestorFiles ?? []).map((file) => pathComparisonKey(file)));
	const fileBelongs = async (
		resolvedFile: string,
		key: string,
		header: SessionHeaderInfo,
	): Promise<boolean> => {
		if (key === currentKey || ancestors.has(key)) {
			return true;
		}
		const parent = presentText(header.parentSession);
		if (parent !== undefined) {
			const resolvedParent = resolve(parent);
			if ((await config.readHeader(resolvedParent)) !== undefined) {
				return belongs(resolvedParent);
			}
		}
		const owner = config.ownerOf(resolvedFile);
		if (owner?.kind === "current") {
			return true;
		}
		if (owner !== undefined) {
			return belongs(owner.file);
		}
		return matchesProjectCwd(header.cwd, config);
	};
	const belongs = async (file: string): Promise<boolean> => {
		const resolved = resolve(file);
		const key = pathComparisonKey(resolved);
		const known = visible.get(key);
		if (known !== undefined) {
			return known;
		}
		visible.set(key, false);
		const header = await config.readHeader(resolved);
		if (header === undefined) {
			return false;
		}
		const allowed = await fileBelongs(resolved, key, header);
		visible.set(key, allowed);
		return allowed;
	};
	return belongs;
}
