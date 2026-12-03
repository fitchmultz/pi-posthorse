import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { errorCode, isRecord, optionalString } from "./contracts.ts";
import { lfLines } from "./files.ts";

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
	readonly projectCwd: string;
	readonly sessionsRoot: string;
	readonly agentRunsDir?: string | undefined;
	readonly currentRunOwnerId?: string | undefined;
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
	const stats = await Promise.all(
		files.map(async (file) => {
			const info = await stat(file);
			return { file, size: info.size, mtime: info.mtimeMs };
		}),
	);
	return stats.sort((a, b) => b.mtime - a.mtime);
}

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
type CachedSiblingLayout = {
	readonly anchorFile?: string | undefined;
	readonly layout: DiscoveredLayout;
};
const resolvedSiblingLayouts = new Map<string, CachedSiblingLayout>();

function isValidCachedLayout(cached: CachedSiblingLayout): boolean {
	if (cached.anchorFile !== undefined && !existsSync(cached.anchorFile)) {
		return false;
	}
	return cached.layout.projectDir === undefined || existsSync(cached.layout.projectDir);
}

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
	readonly prefilter: PrefilterRunner;
	readonly signal?: AbortSignal | undefined;
};

function toCachedOwnerLayout(
	file: string,
	header: SessionHeaderInfo,
	lookup: SiblingLookup,
): CachedSiblingLayout {
	const ownerCwd = nonEmpty(header.cwd);
	return {
		anchorFile: resolve(file),
		layout: {
			projectDir: siblingProjectDirOf(file, lookup.runCtx.sessionsRoot),
			projectCwd: ownerCwd === undefined ? lookup.cwd : resolve(ownerCwd),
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
			return toCachedOwnerLayout(file, header, lookup);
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
		layout: { projectDir: best.dir, projectCwd: lookup.cwd },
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
		return { projectDir: undefined, projectCwd: cwd };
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
	return { projectDir: undefined, projectCwd: cwd };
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
	const ancestor = await rootAncestor(parent, deps.readHeader);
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
	const discovered = await discoverSiblingProjectLayout(cwd, runCtx, deps, scope.signal);
	return {
		projectDir: discovered.projectDir,
		projectCwd: discovered.projectCwd,
		sessionsRoot: runCtx.sessionsRoot,
		agentRunsDir: runCtx.agentRunsDir,
		currentRunOwnerId: runCtx.ownerId,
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
	return resolveAgentRunLayout(scope, cwd, runCtx, { readHeader, prefilter });
}

export function fileSource(file: string, layout: ProjectLayout): string {
	const resolved = resolve(file);
	if (layout.projectDir !== undefined && insideDir(layout.projectDir, resolved)) {
		return relative(layout.projectDir, resolved);
	}
	return relative(layout.sessionsRoot, resolved);
}

export function searchRootFor(layout: ProjectLayout, hasAgentRuns: boolean): string {
	if (!hasAgentRuns) {
		return layout.projectDir ?? layout.sessionsRoot;
	}
	if (layout.projectDir === undefined || dirname(layout.projectDir) === layout.sessionsRoot) {
		return layout.sessionsRoot;
	}
	return resolve("/");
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

export type AgentRunDiscovery = {
	readonly layout: ProjectLayout;
	readonly projectFiles: readonly string[];
	readonly currentSessionId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly readHeader: HeaderReader;
	readonly prefilter: PrefilterRunner;
	readonly belongs: (file: string) => Promise<boolean>;
	readonly ownerByFile: Map<string, string>;
	readonly directOwnerFiles: Set<string>;
};

async function collectOwnersFromFiles(
	files: readonly string[],
	ownerDirs: ReadonlySet<string>,
	readHeader: HeaderReader,
	owners: Map<string, string>,
): Promise<void> {
	for (const file of files) {
		const id = (await readHeader(file))?.id;
		if (id !== undefined && ownerDirs.has(id) && !owners.has(id)) {
			owners.set(id, resolve(file));
		}
	}
}

function partitionHintedOwnerFiles(
	projectFiles: readonly string[],
	ownerDirs: ReadonlySet<string>,
): { readonly hinted: string[]; readonly remaining: string[] } {
	const ids = [...ownerDirs];
	const hinted: string[] = [];
	const remaining: string[] = [];
	for (const file of projectFiles) {
		const name = basename(file);
		if (ids.some((id) => name.includes(id))) {
			hinted.push(file);
		} else {
			remaining.push(file);
		}
	}
	return { hinted, remaining };
}

async function matchingProjectOwners(
	input: AgentRunDiscovery,
	ownerDirs: ReadonlySet<string>,
): Promise<Map<string, string>> {
	const owners = new Map<string, string>();
	const { projectDir } = input.layout;
	if (projectDir === undefined || input.projectFiles.length === 0 || ownerDirs.size === 0) {
		return owners;
	}
	const { hinted, remaining } = partitionHintedOwnerFiles(input.projectFiles, ownerDirs);
	await collectOwnersFromFiles(hinted, ownerDirs, input.readHeader, owners);
	const unmatchedIds = [...ownerDirs].filter((id) => !owners.has(id));
	if (unmatchedIds.length === 0 || remaining.length === 0) {
		return owners;
	}
	const needles = unmatchedIds.map((id) => `"id":${JSON.stringify(id)}`);
	const candidates = await input.prefilter(projectDir, needles, input.signal)(remaining);
	await collectOwnersFromFiles(candidates, ownerDirs, input.readHeader, owners);
	return owners;
}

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

export async function discoverAgentRunFiles(input: AgentRunDiscovery): Promise<string[]> {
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

type RunOwner =
	| { readonly kind: "file"; readonly file: string }
	| { readonly kind: "current" }
	| undefined;

export type MembershipConfig = {
	readonly cwd: string;
	readonly currentFile?: string | undefined;
	readonly readHeader: HeaderReader;
	readonly ownerOf: (file: string) => RunOwner;
};

/** Scope memoization is owned by one enumeration; forked and subagent runs inherit their parent's project. */
export function membership(config: MembershipConfig): (file: string) => Promise<boolean> {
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
