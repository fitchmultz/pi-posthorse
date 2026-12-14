import { access, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { errorCode, isRecord, type EntryLike } from "./contracts.ts";
import { normalizeWindowsShellPath, platformPath } from "./paths.ts";

export type CoreFileTool = "read" | "write" | "edit";
export function isCoreFileTool(tool: string | undefined): tool is CoreFileTool {
	return tool === "read" || tool === "write" || tool === "edit";
}

export type CorePathMode = "legacy" | "literal";
function hasPreflight(value: unknown): value is {
	readonly getLocalEditTargets: (args: { path: string; content: string }) => unknown;
} {
	return isRecord(value) && typeof value.getLocalEditTargets === "function";
}
/** Probe the loaded SDK's write preflight, which resolves without touching the filesystem. */
function hostPathMode(): CorePathMode {
	const cwd = process.cwd();
	const write = createWriteToolDefinition(cwd);
	const path = "@a\u00a0b";
	if (hasPreflight(write)) {
		const result = write.getLocalEditTargets({ path, content: "" });
		if (
			isRecord(result) &&
			Array.isArray(result.paths) &&
			result.paths[0] === resolve(cwd, path)
		) {
			return "literal";
		}
	}
	return "legacy";
}
export const HOST_PATH_MODE = hostPathMode();
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;

/** Official 1.10.0 applied these substitutions before expanding URLs, shell drives or ~. */
export function legacySpelling(path: string): string {
	return path.replace(UNICODE_SPACES, " ").replace(/^@/u, "");
}
export function normalizeCoreToolPath(
	path: string,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): string {
	const normalized = platform === "win32" ? normalizeWindowsShellPath(path) : path;
	if (normalized === "~") {
		return home;
	}
	if (normalized.startsWith("~/") || (platform === "win32" && normalized.startsWith("~\\"))) {
		return platformPath(platform).join(home, normalized.slice(2));
	}
	return normalized.startsWith("file://")
		? fileURLToPath(normalized, { windows: platform === "win32" })
		: normalized;
}

function variants(path: string): string[] {
	const decomposed = path.normalize("NFD");
	return [
		path,
		path.replace(/ (AM|PM)\./giu, "\u202F$1."),
		decomposed,
		path.replaceAll("'", "\u2019"),
		decomposed.replaceAll("'", "\u2019"),
	];
}
function spellings(first: string, alternates: readonly string[]): readonly [string, ...string[]] {
	const unique = new Set(alternates);
	unique.delete(first);
	return [first, ...unique];
}
/** Live lookup also needs to see inherited notes that do not yet exist in the private scope. */
export function corePathCandidates(
	tool: CoreFileTool,
	path: string,
	place: (spelling: string) => string,
	mode: CorePathMode,
): readonly [string, ...string[]] {
	if (mode === "legacy") {
		const target = place(legacySpelling(path));
		return tool === "read" ? spellings(target, variants(target)) : [target];
	}
	const target = place(path);
	if (tool === "write") {
		return [target];
	}
	// Vary the argument, never cwd or the expanded home directory. Decode file URLs first.
	const spelling = path.startsWith("file://") ? fileURLToPath(path) : path;
	const forms = new Set([
		...variants(spelling),
		...variants(spelling.replace(UNICODE_SPACES, " ")),
	]);
	forms.delete(spelling);
	return spellings(target, [...forms].map(place));
}

export async function firstExisting(
	candidates: readonly string[],
	mode: CorePathMode,
): Promise<string | undefined> {
	if (candidates.length < 2) {
		return undefined;
	}
	for (const candidate of candidates) {
		try {
			await (mode === "legacy" ? access(candidate) : lstat(candidate));
			return candidate;
		} catch (error) {
			if (mode === "literal" && errorCode(error) !== "ENOENT") {
				// Pi stops on a denied path or a non-directory, not just on success.
				return candidate;
			}
		}
	}
	return undefined;
}

export function recordedTarget(details: unknown): string | undefined {
	if (!isRecord(details)) {
		return undefined;
	}
	for (const target of [details.workingTarget, details.workingPath]) {
		if (typeof target === "string" && isAbsolute(target)) {
			return normalize(target);
		}
	}
	return undefined;
}

export function replayTarget(
	targets: ReadonlyMap<string, string>,
	id: unknown,
	details: unknown,
): string | undefined {
	return recordedTarget(details) ?? (typeof id === "string" ? targets.get(id) : undefined);
}

/** Unmarked native receipts predate literal paths. Never probe the current filesystem on replay. */
export function legacyCorePath(path: string): string | undefined {
	try {
		return normalizeCoreToolPath(legacySpelling(path));
	} catch {
		return undefined;
	}
}

export const FILE_TARGET = "posthorse-file-target";
export function fileTargets(entries: readonly EntryLike[]): ReadonlyMap<string, string> {
	const targets = new Map<string, string>();
	for (const { type, customType, data } of entries) {
		if (
			type === "custom" &&
			customType === FILE_TARGET &&
			isRecord(data) &&
			data.version === 1 &&
			typeof data.toolCallId === "string" &&
			typeof data.path === "string" &&
			isAbsolute(data.path)
		) {
			targets.set(data.toolCallId, data.path);
		}
	}
	return targets;
}
