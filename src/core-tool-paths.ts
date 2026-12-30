import { access, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLsTool } from "@earendil-works/pi-coding-agent";
import { errorCode, isRecord, type EntryLike } from "./core-contracts.ts";
import {
	hasWindowsUncPrefix,
	isFullyQualifiedWindowsPath,
	normalizeWindowsShellPath,
	platformPath,
} from "./paths.ts";

export type CoreFileTool = "read" | "write" | "edit";
export function isCoreFileTool(tool: string | undefined): tool is CoreFileTool {
	return tool === "read" || tool === "write" || tool === "edit";
}

export type CorePathMode = "legacy" | "literal";
/** Accept the first spelling Pi tries, without accessing the filesystem or a mutation queue. */
export async function hostPathMode(cwd: string): Promise<CorePathMode> {
	const path = "@a\u00a0b";
	let target: string | undefined;
	const ls = createLsTool(cwd, {
		operations: {
			exists: () => true,
			stat: () => ({ isDirectory: () => true }),
			readdir: (directory) => {
				target = directory;
				return [];
			},
		},
	});
	await ls.execute("posthorse-path-probe", { path });
	return target === resolve(cwd, path) ? "literal" : "legacy";
}
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const FILE_URL_PREFIX = /^file:\/\//iu;

/** Official 1.10.0 applied these substitutions before expanding URLs, shell drives or ~. */
export function legacySpelling(path: string): string {
	return path.replace(UNICODE_SPACES, " ").replace(/^@/u, "");
}
function localFileURLPath(path: string, platform: NodeJS.Platform): string | undefined {
	try {
		const url = new URL(path);
		return url.hostname === ""
			? fileURLToPath(url, { windows: platform === "win32" })
			: undefined;
	} catch {
		return undefined;
	}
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
	return FILE_URL_PREFIX.test(normalized)
		? (localFileURLPath(normalized, platform) ?? path)
		: normalized;
}

function variants(path: string): string[] {
	const decomposed = path.normalize("NFD");
	const composed = path.normalize("NFC");
	return [
		path,
		path.replace(/ (AM|PM)\./giu, "\u202F$1."),
		decomposed,
		composed,
		path.replaceAll("'", "\u2019"),
		decomposed.replaceAll("'", "\u2019"),
		composed.replaceAll("'", "\u2019"),
		decomposed.replace(/ (AM|PM)\./giu, "\u202F$1."),
		composed.replace(/ (AM|PM)\./giu, "\u202F$1."),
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
	platform: NodeJS.Platform = process.platform,
): readonly [string, ...string[]] {
	const raw = mode === "legacy" ? legacySpelling(path) : path;
	const target = place(raw);
	const url = FILE_URL_PREFIX.test(raw);
	const spelling = url ? localFileURLPath(raw, platform) : raw;
	if (spelling === undefined) {
		return [target];
	}
	if (mode === "legacy") {
		return tool === "read" ? spellings(target, variants(target)) : [target];
	}
	if (tool === "write") {
		return [target];
	}
	// Vary the argument, never cwd or the expanded home directory. Decode file URLs first.
	const forms = new Set([
		...variants(spelling),
		...variants(spelling.replace(UNICODE_SPACES, " ")),
	]);
	forms.delete(spelling);
	return spellings(
		target,
		[...forms].map((form) =>
			place(url ? pathToFileURL(form, { windows: platform === "win32" }).href : form),
		),
	);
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

function validAbsoluteTarget(target: unknown): string | undefined {
	if (typeof target !== "string" || target.length === 0 || target.includes("\0")) {
		return undefined;
	}
	if (hasWindowsUncPrefix(target)) {
		return platformPath("win32").normalize(target);
	}
	if (isAbsolute(target)) {
		return normalize(target);
	}
	return isFullyQualifiedWindowsPath(target)
		? platformPath("win32").normalize(target)
		: undefined;
}

export function recordedTarget(details: unknown): string | undefined {
	if (!isRecord(details)) {
		return undefined;
	}
	for (const target of [details["workingTarget"], details["workingPath"]]) {
		const normalized = validAbsoluteTarget(target);
		if (normalized !== undefined) {
			return normalized;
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
	const spelling = legacySpelling(path);
	return FILE_URL_PREFIX.test(spelling)
		? localFileURLPath(spelling, process.platform)
		: normalizeCoreToolPath(spelling);
}

export const FILE_TARGET = "posthorse-file-target";
export function fileTargets(entries: readonly EntryLike[]): ReadonlyMap<string, string> {
	const targets = new Map<string, string>();
	for (const { type, customType, data } of entries) {
		if (
			type === "custom" &&
			customType === FILE_TARGET &&
			isRecord(data) &&
			data["version"] === 1 &&
			typeof data["toolCallId"] === "string" &&
			data["toolCallId"].length > 0
		) {
			const normalized = validAbsoluteTarget(data["path"]);
			if (normalized !== undefined) {
				targets.set(data["toolCallId"], normalized);
			}
		}
	}
	return targets;
}
