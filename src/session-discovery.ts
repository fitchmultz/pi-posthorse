import { readdirSync, realpathSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionFile, SessionHeaderInfo, SessionListing } from "./archive-types.ts";
import { StatCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { errorCode, isRecord, presentText } from "./core-contracts.ts";
import { gitWorktreeRoot } from "./files.ts";
import { mapBatch } from "./note-snapshots.ts";
import { pathComparisonKey, samePath, samePlatformText } from "./paths.ts";
import type { ArchiveCache } from "./sqlite-archive.ts";

// A full cyclic pass over a large sessions root can include tens of thousands of nested
// journals. A smaller LRU than the pass opens every unrelated header on every search.
export const MAX_CACHED_HEADERS = 65_536;

export type HeaderReader = ((file: string) => Promise<SessionHeaderInfo | undefined>) & {
	readonly archive?: ArchiveCache | undefined;
	readonly fingerprint?: (file: string) => FileStatFingerprint | undefined;
};

export function isIgnorableDiscoveryError(error: unknown): boolean {
	if (isRecord(error) && error["name"] === "AbortError") {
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

export type JournalStats = Map<string, FileStatFingerprint>;

/** Reuse a stat only inside one search. An in-place header rewrite leaves the directory alone. */
export async function journalStat(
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

export function insideDir(dir: string, file: string): boolean {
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

export type AgentRunContext = {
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

export function agentRunContext(dir: string, parentSession?: string): AgentRunContext | undefined {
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

export function isInsideSubagentTree(file: string, sessionsRoot: string): boolean {
	const run = enclosingRunDir(dirname(resolve(file)));
	return (
		run !== undefined &&
		(samePath(run.sessionsRoot, sessionsRoot) || insideDir(sessionsRoot, run.sessionsRoot))
	);
}

export type SessionAncestor = { readonly file: string; readonly header: SessionHeaderInfo };

export async function ancestorChain(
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

export function siblingProjectDirOf(file: string, sessionsRoot: string): string | undefined {
	const rel = relative(sessionsRoot, resolve(file));
	if (isAbsolute(rel)) {
		return undefined;
	}
	const [first] = rel.split(sep);
	return first === undefined || first === "" || first === ".." || isNonProjectSessionsDir(first)
		? undefined
		: join(sessionsRoot, first);
}
