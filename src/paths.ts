import { posix, win32 } from "node:path";

/** Select `node:path` rules for `platform` (defaults to the running OS). */
export function platformPath(platform: NodeJS.Platform = process.platform): typeof posix {
	return platform === "win32" ? win32 : posix;
}

/** Normalize path separators to `/` for portable relative storage and `@fileKey` hashes. */
export function toPosixSlashes(path: string): string {
	return path.replaceAll("\\", "/");
}

/** True when `path` starts with a Windows drive designator (`C:` or `C:\...`), including drive-relative `C:foo`. */
export function hasWindowsDrivePrefix(path: string): boolean {
	return /^[A-Za-z]:/u.test(path);
}

/** True when `path` is already rooted with a Windows drive (`C:\...`) or UNC prefix (`\\server\share...`). */
export function isFullyQualifiedWindowsPath(path: string): boolean {
	return /^[A-Za-z]:[/\\]/u.test(path) || path.startsWith("\\\\") || path.startsWith("//");
}

/**
 * Key for comparing resolved filesystem paths on `platform`.
 * Windows paths are case-insensitive (`c:\repo` and `C:\repo` refer to the same path).
 * Use only for equality and map/set keys, never for display or filesystem access.
 */
export function pathComparisonKey(
	path: string,
	platform: NodeJS.Platform = process.platform,
): string {
	const api = platformPath(platform);
	const resolved = api.resolve(path);
	return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `left` and `right` resolve to the same filesystem location on `platform`. */
export function samePath(
	left: string,
	right: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return pathComparisonKey(left, platform) === pathComparisonKey(right, platform);
}

/** Deduplicate resolved paths by platform comparison key while retaining the first resolved spelling. */
export function uniquePaths(
	paths: readonly string[],
	platform: NodeJS.Platform = process.platform,
): string[] {
	const api = platformPath(platform);
	const byKey = new Map<string, string>();
	for (const path of paths) {
		const resolved = api.resolve(path);
		const key = platform === "win32" ? resolved.toLowerCase() : resolved;
		if (!byKey.has(key)) {
			byKey.set(key, resolved);
		}
	}
	return [...byKey.values()];
}

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths (`/c/...`, `/mnt/c/...`) to native Windows paths. */
export function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//")) {
		return filePath;
	}
	const match = /^\/(?:mnt\/|cygdrive\/)?([a-zA-Z])(?:[/\\](.*))?$/u.exec(filePath);
	if (match?.[1] === undefined) {
		return filePath;
	}
	const suffix = match[2]?.replaceAll("/", "\\") ?? "";
	return `${match[1].toUpperCase()}:\\${suffix}`;
}

/** True when `path` starts with a Windows UNC prefix (`\\server\share` or `//server/share`). */
export function hasWindowsUncPrefix(path: string): boolean {
	return /^(?:\\\\|\/\/)[^/\\]+[/\\]+[^/\\]+/u.test(path);
}

function hasWindowsPathContext(path: string): boolean {
	return hasWindowsDrivePrefix(path) || hasWindowsUncPrefix(path);
}

/** Compare strings case-insensitively on Windows (or when either side carries a Windows drive or UNC prefix). */
export function samePlatformText(
	left: string,
	right: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return platform === "win32" || hasWindowsPathContext(left) || hasWindowsPathContext(right)
		? left.toLowerCase() === right.toLowerCase()
		: left === right;
}

/** True when a forward-slash relative path enters `.forks` (case-insensitive on Windows). */
export function isManagedForksPath(
	slashPath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const first = slashPath.split("/")[0] ?? "";
	return platform === "win32" ? first.toLowerCase() === ".forks" : first === ".forks";
}

/** True when `slashPath` enters `.forks` under `platform` or a Windows drive/UNC context path. */
export function isArchivedManagedForksPath(
	slashPath: string,
	contextPath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return isManagedForksPath(
		slashPath,
		platform === "win32" || hasWindowsPathContext(contextPath) ? "win32" : platform,
	);
}

/** Case-fold relative note paths on Windows for fork-ownership lookups while keeping POSIX exact. */
export function noteLookupKey(
	relativePath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	return platform === "win32" ? relativePath.toLowerCase() : relativePath;
}

/** Native ripgrep executable name on `platform`, matching Pi's managed `bin` directory. */
export function ripgrepBinaryName(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? "rg.exe" : "rg";
}

/** File-list characters per ripgrep invocation, within Windows' 32,767 `CreateProcess` and POSIX `ARG_MAX` limits. */
export function ripgrepArgumentBudget(
	platform: NodeJS.Platform = process.platform,
	reservedChars = 0,
): number {
	const base = platform === "win32" ? 24_000 : 256 * 1024;
	return Math.max(1, base - Math.max(0, reservedChars));
}
