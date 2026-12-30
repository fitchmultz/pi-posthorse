import { homedir } from "node:os";
import { isCoreFileTool, legacySpelling, normalizeCoreToolPath } from "./core-tool-paths.ts";
import {
	hasWindowsDrivePrefix,
	isFullyQualifiedWindowsPath,
	pathComparisonKey,
	platformPath,
} from "./paths.ts";
import { hasWindowsJournalPathSyntax } from "./recovery-note-touches.ts";

export function pathPlatform(
	path: string,
	cwd?: string,
	fallback = process.platform,
): NodeJS.Platform {
	if (
		hasWindowsJournalPathSyntax(path, fallback) ||
		/^file:\/\/\/[A-Za-z]:[/\\]/u.test(path) ||
		(cwd !== undefined &&
			hasWindowsJournalPathSyntax(cwd, fallback) &&
			isFullyQualifiedWindowsPath(cwd))
	) {
		return "win32";
	}
	if (cwd?.startsWith("/") === true || (fallback !== "win32" && path.startsWith("/"))) {
		return "linux";
	}
	return fallback;
}

export function absolutePath(path: string, platform = pathPlatform(path)): boolean {
	return platform === "win32"
		? isFullyQualifiedWindowsPath(path)
		: platformPath(platform).isAbsolute(path);
}

export function activityKey(path: string): string {
	return pathComparisonKey(path, pathPlatform(path));
}

export function pathKey(
	path: string,
	cwd: string | undefined,
	platform = pathPlatform(path, cwd),
): string | undefined {
	if (path === "") {
		return undefined;
	}
	const api = platformPath(platform);
	if (absolutePath(path, platform)) {
		return api.normalize(path);
	}
	if (cwd === undefined || (platform === "win32" && !isFullyQualifiedWindowsPath(cwd))) {
		return undefined;
	}
	// win32.resolve otherwise consults this process's per-drive working directory.
	if (
		hasWindowsDrivePrefix(path) &&
		path.slice(0, 2).toLowerCase() !== cwd.slice(0, 2).toLowerCase()
	) {
		return undefined;
	}
	return api.resolve(cwd, path);
}

export function normalizedActivityPath(
	path: string,
	cwd: string | undefined,
	platform: NodeJS.Platform,
): string | undefined {
	let home = homedir();
	if (
		platform === "win32" &&
		!isFullyQualifiedWindowsPath(home) &&
		/^(?:~$|~[/\\])/u.test(path)
	) {
		// An archived Windows session cannot use the replay host's POSIX home.
		const profile = /^[A-Za-z]:[/\\](?:Users|Documents and Settings)[/\\][^/\\]+/iu.exec(
			cwd ?? "",
		)?.[0];
		if (profile === undefined) {
			return undefined;
		}
		home = profile;
	}
	const normalized = normalizeCoreToolPath(path, platform, home);
	return path.startsWith("file://") && path === normalized ? undefined : normalized;
}

export function activityPath(
	tool: string,
	path: string,
	cwd: string | undefined,
	fallback?: NodeJS.Platform,
): string | undefined {
	const spelling = isCoreFileTool(tool) || tool === "change_dir" ? legacySpelling(path) : path;
	const platform = pathPlatform(spelling, cwd, fallback);
	const resolved = normalizedActivityPath(spelling, cwd, platform);
	return resolved === undefined ? undefined : pathKey(resolved, cwd, platform);
}
