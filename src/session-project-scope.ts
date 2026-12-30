import { existsSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import type { SessionScope, SessionHeaderInfo } from "./archive-types.ts";
import { StatCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { isRecord, optionalString, presentText } from "./core-contracts.ts";
import { pathComparisonKey, samePath, samePlatformText } from "./paths.ts";
import {
	agentRunContext,
	ancestorChain,
	encodedCwd,
	insideDir,
	isEncodedSessionDir,
	isIgnorableDiscoveryError,
	isInsideSubagentTree,
	journalStat,
	MAX_CACHED_HEADERS,
	siblingProjectDirOf,
	type AgentRunContext,
	type HeaderReader,
	type JournalStats,
	type SessionAncestor,
} from "./session-discovery.ts";
import { withoutJournalBom } from "./session-lines.ts";
import { discoverSiblingProjectLayout } from "./session-sibling-layout.ts";
import type { ArchiveCache, CachedHeader } from "./sqlite-archive.ts";

export type { SessionScope, SessionHeaderInfo, SessionFile } from "./archive-types.ts";
export {
	encodedCwd,
	historyProjectCwd,
	isEncodedSessionDir,
	isIgnorableDiscoveryError,
	isNonProjectSessionsDir,
	isSubagentRunsDir,
	newestFirst,
	projectCwdMatcher,
	sessionFiles,
	sessionListing,
	type HeaderReader,
} from "./session-discovery.ts";

const HEADER_CHUNK_BYTES = 4 * 1024;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;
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

function parseHeaderLine(line: Buffer, firstLine: boolean): SessionHeaderInfo | undefined | null {
	try {
		const text = line.toString("utf8");
		const value: unknown = JSON.parse(firstLine ? withoutJournalBom(text, 0) : text);
		if (value === null) {
			return null;
		}
		return isRecord(value) &&
			value["type"] === "session" &&
			typeof value["id"] === "string" &&
			value["id"] !== ""
			? {
					id: value["id"],
					cwd: optionalString(value["cwd"]),
					parentSession: optionalString(value["parentSession"]),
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
