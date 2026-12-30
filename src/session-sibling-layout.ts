import { existsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { SessionHeaderInfo } from "./archive-types.ts";
import { BoundedCache, matchesStat, type FileStatFingerprint } from "./bounded-cache.ts";
import { errorCode, presentText } from "./core-contracts.ts";
import { mapBatch } from "./note-snapshots.ts";
import { pathComparisonKey, samePath } from "./paths.ts";
import {
	agentRunContext,
	ancestorChain,
	encodedCwd,
	isIgnorableDiscoveryError,
	isNonProjectSessionsDir,
	newestFirst,
	projectCwdMatcher,
	sessionFiles,
	sessionListing,
	siblingProjectDirOf,
	type AgentRunContext,
	type HeaderReader,
} from "./session-discovery.ts";
import type { ArchiveCache } from "./sqlite-archive.ts";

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
	maxEntries: 256,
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

export async function discoverSiblingProjectLayout(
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
