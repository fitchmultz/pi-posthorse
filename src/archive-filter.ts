import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { resolveAgentDir } from "./host.ts";
import { StatCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { isRecord } from "./contracts.ts";
import { ripgrepArgumentBudget, ripgrepBinaryName } from "./paths.ts";
import type { SessionFile } from "./session-project-scope.ts";

/** File-list characters per ripgrep run, within Windows' 32,767 and POSIX ARG_MAX limits. */
const ARGUMENT_CHARS = ripgrepArgumentBudget();
const execFileAsync = promisify(execFile);
/** File lists that each fit one ripgrep command line. */
export function commandGroups(paths: readonly string[], maxChars = ARGUMENT_CHARS): string[][] {
	const groups: string[][] = [];
	let group: string[] = [];
	let chars = 0;
	for (const path of paths) {
		if (group.length > 0 && chars + path.length > maxChars) {
			groups.push(group);
			group = [];
			chars = 0;
		}
		group.push(path);
		chars += path.length + 1;
	}
	return group.length > 0 ? [...groups, group] : groups;
}

/** The extra result from --max-count distinguishes a complete list from overflow. */
export const MAX_INDEX_ROWS = 65_536;
const misses = new StatCache<boolean>(4096);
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

function offsetReader(
	dir: string,
	needles: readonly string[],
	agentDir: string,
	signal?: AbortSignal,
) {
	const rg = ripgrepBinaryName();
	let binaries = [join(agentDir, "bin", rg), rg];
	const flags = [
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
	return async (paths: readonly string[]) => {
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
	const read = offsetReader(dir, needles, agentDir, signal);
	const key = hash("sha256", JSON.stringify(needles));
	return async (files: readonly SessionFile[]): Promise<Candidates> => {
		const found: Candidates = new Map();
		const pending = new Map<string, SessionFile>();
		for (const item of files) {
			const { file, info } = item;
			const cacheKey = file + "\0" + key;
			const starts = matches.get(cacheKey, info)?.value;
			if (starts !== undefined) {
				found.set(file, { starts, info });
			} else if (misses.get(cacheKey, info) === undefined) {
				pending.set(relative(dir, file), item);
			}
		}
		const groups = commandGroups([...pending.keys()]);
		await Promise.all(
			groups.map(async (paths) => {
				const offsets = await read(paths);
				for (const path of paths) {
					const item = pending.get(path);
					if (item === undefined) {
						continue;
					}
					const { file, info } = item;
					const starts = offsets?.get(path);
					if (starts === undefined || starts.length > MAX_INDEX_ROWS) {
						found.set(file, undefined);
					} else if (starts.length === 0) {
						misses.set(file + "\0" + key, info, true);
					} else {
						matches.set(file + "\0" + key, info, starts);
						found.set(file, { starts, info });
					}
				}
			}),
		);
		return found;
	};
}
