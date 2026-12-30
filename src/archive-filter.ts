import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { resolveAgentDir } from "./host.ts";
import { StatCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { isRecord } from "./contracts.ts";
import { mapBatch } from "./note-snapshots.ts";
import { pathComparisonKey, ripgrepArgumentBudget, ripgrepBinaryName } from "./paths.ts";
import type { SessionFile } from "./session-project-scope.ts";

const ARGUMENT_BUDGET = ripgrepArgumentBudget();
// Linux MAX_ARG_STRLEN is 32 pages (128 KiB on 4 KiB-page hosts), including the NUL.
const LINUX_ARGUMENT_LIMIT = 128 * 1024;
/** Per-argument quoting (`"..."`) plus separator headroom in CreateProcess/execve. */
const ARGUMENT_OVERHEAD = 3;
const RIPGREP_CONCURRENCY = 4;
const execFileAsync = promisify(execFile);
function argumentCost(value: string): number {
	return (
		(process.platform === "win32" ? value.length : Buffer.byteLength(value)) + ARGUMENT_OVERHEAD
	);
}
/** File lists that each fit one ripgrep command line. */
export function commandGroups(paths: readonly string[], budget = ARGUMENT_BUDGET): string[][] {
	const groups: string[][] = [];
	let group: string[] = [];
	let used = 0;
	for (const path of paths) {
		const cost = argumentCost(path);
		if (group.length > 0 && used + cost > budget) {
			groups.push(group);
			group = [];
			used = 0;
		}
		group.push(path);
		used += cost;
	}
	return group.length > 0 ? [...groups, group] : groups;
}

/** The extra result from --max-count distinguishes a complete list from overflow. */
export const MAX_INDEX_ROWS = 65_536;
const misses = new StatCache<"empty" | "overflow">(4096);
const matches = new StatCache<readonly number[]>({
	maxEntries: 128,
	maxWeight: 32 * MAX_INDEX_ROWS,
	weight: (starts) => starts.length,
});
export type ArchiveOffsets = {
	readonly starts: readonly number[];
	readonly info: FileStatFingerprint;
};
type Candidates = Map<string, ArchiveOffsets | undefined>;

/**
 * --null separates paths (which can contain newlines) from byte offsets. --max-columns 1
 * suppresses the matching JSON, even for inline images. Never treat partial output as a miss.
 */
function lineOffsets(output: string, paths: readonly string[]): Map<string, number[]> | undefined {
	const offsets = new Map(paths.map((path) => [path, new Array<number>()]));
	let position = 0;
	while (position < output.length) {
		const separator = output.indexOf("\0", position);
		const colon = output.indexOf(":", separator + 1);
		const end = output.indexOf("\n", colon + 1);
		const starts = offsets.get(output.slice(position, separator));
		const start = Number(output.slice(separator + 1, colon));
		if (
			starts === undefined ||
			separator < position ||
			colon <= separator + 1 ||
			end < colon ||
			!Number.isSafeInteger(start) ||
			start <= (starts.at(-1) ?? -1)
		) {
			return undefined;
		}
		starts.push(start);
		position = end + 1;
	}
	return offsets;
}

function ripgrepFlags(needles: readonly string[]): readonly string[] {
	return [
		"--no-config",
		"--text",
		"--encoding",
		"none",
		"--with-filename",
		"--null",
		"--no-heading",
		"--no-line-number",
		"--byte-offset",
		"--max-columns",
		"1",
		"--max-count",
		String(MAX_INDEX_ROWS + 1),
		"--color",
		"never",
		"--fixed-strings",
		"--ignore-case",
		"--no-messages",
		...needles.flatMap((needle) => ["--regexp", needle]),
		"--",
	];
}

const SPLIT_BATCH = Symbol("split ripgrep batch");

function offsetReader(
	dir: string,
	flags: readonly string[],
	agentDir: string,
	signal?: AbortSignal,
) {
	const rg = ripgrepBinaryName();
	let binaries = [join(agentDir, "bin", rg), rg];
	return async (
		paths: readonly string[],
	): Promise<ReturnType<typeof lineOffsets> | typeof SPLIT_BATCH> => {
		for (const binary of binaries) {
			try {
				const { stdout } = await execFileAsync(binary, [...flags, ...paths], {
					cwd: dir,
					signal,
					maxBuffer: 64 * 1024 * 1024,
				});
				return stdout === "" ? undefined : lineOffsets(stdout, paths);
			} catch (error) {
				signal?.throwIfAborted();
				const code = isRecord(error) ? error.code : undefined;
				if (code === 1) {
					return lineOffsets("", paths);
				}
				if (code === 2 || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
					return SPLIT_BATCH;
				}
				if (code !== "ENOENT") {
					return;
				}
				binaries = binaries.filter((candidate) => candidate !== binary);
			}
		}
		return;
	};
}

/** Absent files are proven misses. An undefined selection stays eligible for streaming. */
export function ripgrepFilter(
	dir: string,
	needles: readonly string[],
	signal?: AbortSignal,
	agentDir = resolveAgentDir(),
) {
	const flags = ripgrepFlags(needles);
	const reserved =
		argumentCost(join(agentDir, "bin", ripgrepBinaryName())) +
		flags.reduce((sum, flag) => sum + argumentCost(flag), 0);
	const budget = ARGUMENT_BUDGET - reserved;
	const oversizedFlag =
		(process.platform === "linux" || process.platform === "android") &&
		flags.some((flag) => Buffer.byteLength(flag) >= LINUX_ARGUMENT_LIMIT);
	if (budget <= 0 || oversizedFlag) {
		return async (files: readonly SessionFile[]): Promise<Candidates> => {
			signal?.throwIfAborted();
			return new Map(files.map(({ file }) => [file, undefined]));
		};
	}
	const read = offsetReader(dir, flags, agentDir, signal);
	const key = hash("sha256", JSON.stringify(needles));
	const cacheKeyFor = (file: string) => `${pathComparisonKey(file)}\0${key}`;
	return async (files: readonly SessionFile[]): Promise<Candidates> => {
		const found: Candidates = new Map();
		const pending = new Map<string, SessionFile>();
		for (const item of files) {
			const { file, info } = item;
			const cacheKey = cacheKeyFor(file);
			const starts = matches.get(cacheKey, info)?.value;
			if (starts !== undefined) {
				found.set(file, { starts, info });
				continue;
			}
			const miss = misses.get(cacheKey, info)?.value;
			if (miss === "empty") {
				continue;
			}
			const path = relative(dir, file);
			if (miss === "overflow" || argumentCost(path) > budget) {
				found.set(file, undefined);
			} else {
				pending.set(path, item);
			}
		}
		const select = async (paths: readonly string[]): Promise<void> => {
			const offsets = await read(paths);
			if (offsets === SPLIT_BATCH && paths.length > 1) {
				const middle = Math.floor(paths.length / 2);
				// Retry sequentially inside a worker to retain the process and stdout bounds.
				await select(paths.slice(0, middle));
				await select(paths.slice(middle));
				return;
			}
			for (const path of paths) {
				const item = pending.get(path);
				if (item === undefined) {
					continue;
				}
				const { file, info } = item;
				const cacheKey = cacheKeyFor(file);
				const starts = offsets === SPLIT_BATCH ? undefined : offsets?.get(path);
				if (starts === undefined) {
					found.set(file, undefined);
				} else if (starts.length > MAX_INDEX_ROWS) {
					misses.set(cacheKey, info, "overflow");
					found.set(file, undefined);
				} else if (starts.length === 0) {
					misses.set(cacheKey, info, "empty");
				} else {
					matches.set(cacheKey, info, starts);
					found.set(file, { starts, info });
				}
			}
		};
		await mapBatch(commandGroups([...pending.keys()], budget), select, RIPGREP_CONCURRENCY);
		return found;
	};
}
