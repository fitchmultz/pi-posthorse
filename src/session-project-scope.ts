import { existsSync, type Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { errorCode, isRecord, optionalString } from "./contracts.ts";
import { lfLines } from "./files.ts";
import { mapBatch } from "./note-snapshots.ts";

const HEADER_CHUNK_BYTES = 4 * 1024;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;
const MAX_CACHED_HEADERS = 16_384;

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

export type PrefilterRunner = (
	dir: string,
	needles: readonly string[],
	signal?: AbortSignal,
) => (files: readonly string[]) => Promise<string[]>;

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

/** Breadth-first, like readdirSync's recursive order, reading each level concurrently. */
export async function sessionFiles(dir: string): Promise<string[]> {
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

function nonEmpty(value: string | undefined): string | undefined {
	return value === undefined || value === "" ? undefined : value;
}

function insideDir(dir: string, file: string): boolean {
	const rel = relative(dir, file);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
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
	readonly header: SessionHeaderInfo;
};
const cachedHeaders = new Map<string, CachedHeader>();

function matchingCachedHeader(file: string, info: Stats): SessionHeaderInfo | undefined {
	const cached = cachedHeaders.get(file);
	if (
		cached !== undefined &&
		cached.dev === info.dev &&
		cached.ino === info.ino &&
		cached.size === info.size &&
		cached.mtimeMs === info.mtimeMs &&
		cached.ctimeMs === info.ctimeMs
	) {
		return cached.header;
	}
	return undefined;
}

function rememberHeader(file: string, info: Stats, header: SessionHeaderInfo): void {
	if (cachedHeaders.size >= MAX_CACHED_HEADERS && !cachedHeaders.has(file)) {
		const oldest = cachedHeaders.keys().next().value;
		if (oldest !== undefined) {
			cachedHeaders.delete(oldest);
		}
	}
	cachedHeaders.set(file, {
		dev: info.dev,
		ino: info.ino,
		size: info.size,
		mtimeMs: info.mtimeMs,
		ctimeMs: info.ctimeMs,
		header,
	});
}

async function scanSessionHeader(
	file: string,
	signal?: AbortSignal,
): Promise<SessionHeaderInfo | undefined> {
	let scanned = 0;
	for await (const line of lfLines(file, signal, HEADER_CHUNK_BYTES)) {
		scanned += line.length + 1;
		if (scanned > MAX_HEADER_SCAN_BYTES) {
			return undefined;
		}
		const header = parseHeaderLine(line);
		if (header !== null) {
			return header;
		}
	}
	return undefined;
}

async function readSessionHeader(
	file: string,
	signal?: AbortSignal,
): Promise<SessionHeaderInfo | undefined> {
	signal?.throwIfAborted();
	try {
		const info = await stat(file);
		if (!info.isFile()) {
			return undefined;
		}
		const cached = matchingCachedHeader(file, info);
		if (cached !== undefined) {
			return cached;
		}
		const header = await scanSessionHeader(file, signal);
		if (header !== undefined) {
			rememberHeader(file, info, header);
		}
		return header;
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

export function headerReader(signal?: AbortSignal): HeaderReader {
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
		seen.add(resolve(originFile));
	}
	const chain: SessionAncestor[] = [];
	const first = nonEmpty(start);
	let current = first === undefined ? undefined : resolve(first);
	while (current !== undefined) {
		if (seen.has(current)) {
			break;
		}
		seen.add(current);
		const header = await readHeader(current);
		if (header === undefined) {
			break;
		}
		chain.push({ file: current, header });
		const next = nonEmpty(header.parentSession);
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
			return dirname(resolved) !== dir;
		}
	}
	const siblingDir = siblingProjectDirOf(resolved, layout.sessionsRoot);
	return siblingDir !== undefined && dirname(resolved) !== siblingDir;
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
	readonly prefilter: PrefilterRunner;
	readonly signal?: AbortSignal | undefined;
};

async function toCachedOwnerLayout(
	file: string,
	header: SessionHeaderInfo,
	lookup: SiblingLookup,
): Promise<CachedSiblingLayout> {
	const resolvedFile = resolve(file);
	const localDir = siblingProjectDirOf(resolvedFile, lookup.runCtx.sessionsRoot);
	const ownerCwd = nonEmpty(header.cwd);
	const resolvedOwnerCwd = ownerCwd === undefined ? lookup.cwd : resolve(ownerCwd);
	const chain = await ancestorChain(header.parentSession, lookup.readHeader, resolvedFile);
	const root = chain.at(-1);
	if (root !== undefined && agentRunContext(dirname(root.file)) === undefined) {
		const rootDir = dirname(root.file);
		const rootCwd = nonEmpty(root.header.cwd);
		return {
			anchorFile: resolvedFile,
			layout: {
				projectDir: rootDir,
				localDir: localDir === rootDir ? undefined : localDir,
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
	const { ownerId, sessionsRoot } = lookup.runCtx;
	const hinted = lookup.siblingFiles.filter((file) => basename(file).includes(ownerId));
	const hintedMatch = await findOwnerInFiles(hinted, lookup);
	if (hintedMatch !== undefined) {
		return hintedMatch;
	}
	const remaining = lookup.siblingFiles.filter((file) => !basename(file).includes(ownerId));
	if (remaining.length === 0) {
		return undefined;
	}
	const ownerNeedle = `"id":${JSON.stringify(ownerId)}`;
	const candidates = await newestFirst(
		await lookup.prefilter(sessionsRoot, [ownerNeedle], lookup.signal)(remaining),
	);
	return findOwnerInFiles(
		candidates.map(({ file }) => file),
		lookup,
	);
}

function groupFilesBySiblingDir(
	files: readonly string[],
	sessionsRoot: string,
): Map<string, string[]> {
	const byDir = new Map<string, string[]>();
	for (const file of files) {
		const dir = siblingProjectDirOf(file, sessionsRoot);
		if (dir !== undefined) {
			const list = byDir.get(dir) ?? [];
			list.push(file);
			byDir.set(dir, list);
		}
	}
	return byDir;
}

type SampledDirResult = {
	readonly match?:
		| { readonly dir: string; readonly file: string; readonly mtime: number }
		| undefined;
	readonly uncheckedCeilingMtime: number;
};

async function sampleSingleSiblingDir(
	dir: string,
	files: readonly string[],
	lookup: SiblingLookup,
): Promise<SampledDirResult> {
	const sorted = await newestFirst(files);
	const samples = sorted.slice(0, 3);
	const lastSample = samples.at(-1);
	const uncheckedCeilingMtime =
		sorted.length > samples.length && lastSample !== undefined
			? lastSample.mtime
			: Number.NEGATIVE_INFINITY;
	for (const sample of samples) {
		const sampleCwd = nonEmpty((await lookup.readHeader(sample.file))?.cwd);
		if (sampleCwd !== undefined && resolve(sampleCwd) === lookup.cwd) {
			return {
				match: { dir, file: sample.file, mtime: sample.mtime },
				uncheckedCeilingMtime,
			};
		}
	}
	return { uncheckedCeilingMtime };
}

function isBetterSampleMatch(
	candidate: NonNullable<SampledDirResult["match"]>,
	best: NonNullable<SampledDirResult["match"]> | undefined,
): boolean {
	if (best === undefined || candidate.mtime !== best.mtime) {
		return best === undefined || candidate.mtime > best.mtime;
	}
	return candidate.file.localeCompare(best.file) < 0;
}

async function sampleSiblingDirsForCwd(
	lookup: SiblingLookup,
): Promise<CachedSiblingLayout | undefined> {
	let best: NonNullable<SampledDirResult["match"]> | undefined;
	let maxUncheckedCeiling = Number.NEGATIVE_INFINITY;
	for (const [dir, files] of groupFilesBySiblingDir(
		lookup.siblingFiles,
		lookup.runCtx.sessionsRoot,
	)) {
		const result = await sampleSingleSiblingDir(dir, files, lookup);
		maxUncheckedCeiling = Math.max(maxUncheckedCeiling, result.uncheckedCeilingMtime);
		if (result.match !== undefined && isBetterSampleMatch(result.match, best)) {
			best = result.match;
		}
	}
	if (best === undefined || maxUncheckedCeiling > best.mtime) {
		return undefined;
	}
	return {
		anchorFile: resolve(best.file),
		layout: { projectDir: best.dir, projectCwd: lookup.cwd, ancestorFiles: [] },
	};
}

async function matchFallbackCwdLayout(
	lookup: SiblingLookup,
): Promise<CachedSiblingLayout | undefined> {
	const sampled = await sampleSiblingDirsForCwd(lookup);
	if (sampled !== undefined) {
		return sampled;
	}
	const candidates = await newestFirst(
		await lookup.prefilter(
			lookup.runCtx.sessionsRoot,
			[`"cwd":${JSON.stringify(lookup.cwd)}`],
			lookup.signal,
		)(lookup.siblingFiles),
	);
	for (const { file } of candidates) {
		const headerCwd = nonEmpty((await lookup.readHeader(file))?.cwd);
		if (headerCwd !== undefined && resolve(headerCwd) === lookup.cwd) {
			return {
				anchorFile: resolve(file),
				layout: {
					projectDir: siblingProjectDirOf(file, lookup.runCtx.sessionsRoot),
					projectCwd: lookup.cwd,
					ancestorFiles: [],
				},
			};
		}
	}
	return undefined;
}

type LayoutDeps = {
	readonly readHeader: HeaderReader;
	readonly prefilter: PrefilterRunner;
};

async function discoverSiblingProjectLayout(
	cwd: string,
	runCtx: AgentRunContext,
	deps: LayoutDeps,
	signal?: AbortSignal,
): Promise<DiscoveredLayout> {
	const cacheKey = `${runCtx.sessionsRoot}\0${runCtx.ownerId}\0${cwd}`;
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
		readHeader: deps.readHeader,
		prefilter: deps.prefilter,
		signal,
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
	const ancestorCwd = nonEmpty(ancestor.header.cwd);
	const localMainCwd = nonEmpty(nearestMain?.header.cwd);
	return {
		projectDir: rootDir,
		localDir: localDir === rootDir ? undefined : localDir,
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
	deps: LayoutDeps,
): Promise<ProjectLayout> {
	const currentFile = nonEmpty(scope.currentFile);
	const parent =
		nonEmpty(scope.parentSession) ??
		(currentFile === undefined
			? undefined
			: (await deps.readHeader(currentFile))?.parentSession);
	const chain = await ancestorChain(parent, deps.readHeader, currentFile);
	const ancestor = chain.at(-1);
	if (ancestor !== undefined && agentRunContext(dirname(ancestor.file)) === undefined) {
		return ancestorAgentRunLayout(chain, ancestor, cwd, runCtx);
	}
	const discovered = await discoverSiblingProjectLayout(cwd, runCtx, deps, scope.signal);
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
	return resolve(candidate) !== projectDir && existsSync(candidate) ? candidate : undefined;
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
	deps: LayoutDeps,
	signal?: AbortSignal,
): Promise<ProjectLayout> {
	const discovered = await discoverSiblingProjectLayout(local.cwd, rootRunCtx, deps, signal);
	const localDir =
		discovered.projectDir === undefined || discovered.projectDir === local.dir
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
	deps: LayoutDeps,
): Promise<ProjectLayout> {
	const currentFile = nonEmpty(scope.currentFile);
	const parent =
		nonEmpty(scope.parentSession) ??
		(currentFile === undefined
			? undefined
			: (await deps.readHeader(currentFile))?.parentSession);
	const chain = await ancestorChain(parent, deps.readHeader, currentFile);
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
		return resolveRootAgentRunMainLayout(
			rootRunCtx,
			{ dir, cwd, ancestorFiles },
			deps,
			scope.signal,
		);
	}
	const rootDir = dirname(root.file);
	const rootCwd = nonEmpty(root.header.cwd);
	const sessionsRoot = chooseSessionsRoot(dir, rootDir);
	return {
		projectDir: rootDir,
		localDir: rootDir === dir ? undefined : dir,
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
	prefilter: PrefilterRunner,
): Promise<ProjectLayout> {
	const dir = resolve(scope.dir);
	const cwd = resolve(scope.cwd);
	const currentFile = nonEmpty(scope.currentFile);
	const runCtx = agentRunContext(currentFile === undefined ? dir : dirname(currentFile));
	if (runCtx === undefined) {
		return resolveMainSessionLayout(scope, dir, cwd, { readHeader, prefilter });
	}
	return resolveAgentRunLayout(scope, cwd, runCtx, { readHeader, prefilter });
}

export function fileSource(file: string, layout: ProjectLayout): string {
	const resolved = resolve(file);
	if (layout.projectDir !== undefined && insideDir(layout.projectDir, resolved)) {
		return relative(layout.projectDir, resolved);
	}
	return relative(layout.sessionsRoot, resolved);
}

export function searchRootFor(layout: ProjectLayout, files: readonly string[]): string {
	const { projectDir, sessionsRoot } = layout;
	if (files.length === 0) {
		return projectDir ?? sessionsRoot;
	}
	if (projectDir !== undefined && files.every((file) => insideDir(projectDir, file))) {
		return projectDir;
	}
	return files.every((file) => insideDir(sessionsRoot, file)) ? sessionsRoot : resolve("/");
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
	const cwd = nonEmpty(headerCwd);
	if (cwd === undefined) {
		return false;
	}
	const resolvedCwd = resolve(cwd);
	return (
		resolvedCwd === config.cwd ||
		(config.localCwd !== undefined && resolvedCwd === config.localCwd)
	);
}

/** Scope memoization is owned by one enumeration; forked and subagent runs inherit their parent's project. */
export function membership(config: MembershipConfig): (file: string) => Promise<boolean> {
	const visible = new Map<string, boolean>();
	const rawCurrent = nonEmpty(config.currentFile);
	const currentFile = rawCurrent === undefined ? undefined : resolve(rawCurrent);
	const ancestors = new Set((config.ancestorFiles ?? []).map((file) => resolve(file)));
	const fileBelongs = async (key: string, header: SessionHeaderInfo): Promise<boolean> => {
		if (key === currentFile || ancestors.has(key)) {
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
		return matchesProjectCwd(header.cwd, config);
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
