import { existsSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { constants } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { canonicalPath, isMainModule } from "./main-module.mjs";

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
const ALLOWED_EXPORT_CONDITIONS = new Set(["types", "import"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {{ path: string; target: string }[]} found
 * @returns {void}
 */
function collectDistTargets(value, path, found) {
	if (typeof value === "string") {
		if (value.startsWith("./dist/")) {
			found.push({ path, target: value });
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			collectDistTargets(item, `${path}[${index}]`, found);
		}
		return;
	}
	if (isRecord(value)) {
		for (const [key, nested] of Object.entries(value)) {
			collectDistTargets(nested, path === "" ? key : `${path}.${key}`, found);
		}
	}
}

/**
 * @param {string} root
 * @param {string} exportKey
 * @param {string} sourceEntry
 * @returns {void}
 */
function assertValidSourceEntry(root, exportKey, sourceEntry) {
	const resolvedRoot = resolve(root);
	const resolvedSource = resolve(resolvedRoot, sourceEntry);
	const rel = relative(resolvedRoot, resolvedSource);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Export ${exportKey} source entry ${sourceEntry} escapes package root`);
	}
	if (!existsSync(resolvedSource)) {
		throw new Error(`Export ${exportKey} requires missing source entry ${sourceEntry}`);
	}
	if (!statSync(resolvedSource).isFile()) {
		throw new Error(`Export ${exportKey} source entry ${sourceEntry} must be a file`);
	}
	const realRel = relative(canonicalPath(resolvedRoot), canonicalPath(resolvedSource));
	if (realRel === "" || realRel.startsWith("..") || isAbsolute(realRel)) {
		throw new Error(`Export ${exportKey} source entry ${sourceEntry} escapes package root`);
	}
}

/**
 * @param {string} root
 * @param {string} exportKey
 * @param {unknown} target
 * @returns {{ entryName: string; sourceEntry: string } | undefined}
 */
function parseExportEntry(root, exportKey, target) {
	/** @type {{ path: string; target: string }[]} */
	const distTargets = [];
	collectDistTargets(target, "", distTargets);
	if (distTargets.length === 0) {
		return;
	}
	const unsupported = distTargets.find((entry) => entry.path !== "import");
	if (!isRecord(target) || unsupported !== undefined || typeof target.import !== "string") {
		const detail =
			unsupported === undefined
				? "must declare an object with types and import entries"
				: `uses unsupported dist export condition ${unsupported.path === "" ? "(string)" : unsupported.path} (${unsupported.target}); only top-level import is built`;
		throw new Error(`Export ${exportKey} ${detail}`);
	}
	const extraCondition = Object.keys(target).find((key) => !ALLOWED_EXPORT_CONDITIONS.has(key));
	if (extraCondition !== undefined) {
		throw new Error(
			`Export ${exportKey} uses unsupported export condition ${extraCondition}; only types and import are supported`,
		);
	}
	const match = /^\.\/dist\/([^/\\]+)\.js$/u.exec(target.import);
	const entryName = match?.[1];
	if (entryName === undefined) {
		throw new Error(
			`Export ${exportKey} (${target.import}) uses unsupported dist entry path; expected ./dist/<name>.js`,
		);
	}
	const sourceEntry = target.types;
	if (
		typeof sourceEntry !== "string" ||
		!sourceEntry.startsWith("./") ||
		sourceEntry.includes("\\")
	) {
		throw new Error(
			`Export ${exportKey} (${target.import}) must declare a local types source entry`,
		);
	}
	assertValidSourceEntry(root, exportKey, sourceEntry);
	return { entryName, sourceEntry };
}

/**
 * @param {string} root
 * @returns {{ entryPoints: Record<string, string>; expectedOutputs: readonly string[] }}
 */
function readExportEntries(root) {
	/** @type {unknown} */
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	if (!isRecord(manifest) || !isRecord(manifest.exports)) {
		throw new Error("package.json must declare exports for the build");
	}
	/** @type {Record<string, string>} */
	const entryPoints = {};
	/** @type {string[]} */
	const expectedOutputs = [];
	/** @type {Map<string, string>} */
	const owners = new Map();
	for (const [exportKey, target] of Object.entries(manifest.exports)) {
		const parsed = parseExportEntry(root, exportKey, target);
		if (parsed === undefined) {
			continue;
		}
		const previousOwner = owners.get(parsed.entryName);
		if (previousOwner !== undefined) {
			throw new Error(
				`Export ${exportKey} collides with ${previousOwner} on dist/${parsed.entryName}.js`,
			);
		}
		owners.set(parsed.entryName, exportKey);
		entryPoints[parsed.entryName] = parsed.sourceEntry;
		expectedOutputs.push(`${parsed.entryName}.js`);
	}
	if (expectedOutputs.length === 0) {
		throw new Error("package.json exports must declare at least one ./dist/*.js entry");
	}
	return { entryPoints, expectedOutputs };
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessDead(pid) {
	if (!Number.isInteger(pid) || pid <= 0) {
		return true;
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (
			typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH"
		);
	}
}

/**
 * @param {string} root
 * @param {string} outdir
 * @returns {Promise<void>}
 */
async function reclaimStaleBuildDirs(root, outdir) {
	const entries = readdirSync(root, { withFileTypes: true }).filter((entry) =>
		entry.isDirectory(),
	);
	/** @type {string[]} */
	const deadBackups = [];
	/** @type {string[]} */
	const deadStagings = [];
	for (const entry of entries) {
		const previousMatch = /^\.dist-previous-(\d+)(?:-|$)/u.exec(entry.name);
		if (previousMatch !== null && isProcessDead(Number(previousMatch[1]))) {
			deadBackups.push(entry.name);
			continue;
		}
		const stagingMatch = /^\.dist-staging-(\d+)-/u.exec(entry.name);
		if (stagingMatch !== null && isProcessDead(Number(stagingMatch[1]))) {
			deadStagings.push(entry.name);
		}
	}
	deadBackups.sort().reverse();
	for (const name of deadBackups) {
		const fullPath = join(root, name);
		if (!existsSync(outdir)) {
			try {
				renameSync(fullPath, outdir);
				continue;
			} catch {
				// Fall through to remove stale backup if another writer won outdir.
			}
		}
		await rm(fullPath, RM_OPTIONS);
	}
	for (const name of deadStagings) {
		await rm(join(root, name), RM_OPTIONS);
	}
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
	if (error instanceof Error) {
		return error.message;
	}
	return typeof error === "string" ? error : JSON.stringify(error);
}

/**
 * @param {string} backup
 * @param {string} outdir
 * @param {(oldPath: string, newPath: string) => Promise<void>} renameDir
 * @param {unknown} swapError
 * @returns {Promise<void>}
 */
async function recoverAfterSwapFailure(backup, outdir, renameDir, swapError) {
	if (!existsSync(backup)) {
		return;
	}
	if (existsSync(outdir)) {
		await rm(backup, RM_OPTIONS);
		return;
	}
	/** @type {unknown} */
	let rollbackError;
	try {
		await renameDir(backup, outdir);
	} catch (error) {
		rollbackError = error;
	}
	if (rollbackError !== undefined) {
		const swapMsg = errorMessage(swapError);
		const rollbackMsg = errorMessage(rollbackError);
		throw new Error(
			`Failed to swap staged dist (${swapMsg}) and failed to restore backup at ${backup} (${rollbackMsg})`,
			{ cause: swapError },
		);
	}
}

export class BuildSignalError extends Error {
	/** @type {NodeJS.Signals} */
	signal;

	/**
	 * @param {NodeJS.Signals} signal
	 */
	constructor(signal) {
		super(`Build interrupted by ${signal}`);
		this.name = "BuildSignalError";
		this.signal = signal;
	}
}

/**
 * @param {unknown} value
 * @returns {value is PromiseLike<unknown>}
 */
function isPromiseLike(value) {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		"then" in value &&
		typeof value.then === "function"
	);
}

/**
 * @param {string} staging
 * @param {string} outdir
 * @param {string} root
 * @param {(oldPath: string, newPath: string) => void | Promise<void>} renameDir
 * @returns {Promise<void>}
 */
async function swapDirectory(staging, outdir, root, renameDir) {
	const backup = existsSync(outdir)
		? join(root, `.dist-previous-${process.pid}-${Date.now()}`)
		: undefined;
	let swapped = false;
	/** @type {NodeJS.Signals | undefined} */
	let interruptedSignal;
	/** @type {((error: Error) => void) | undefined} */
	let rejectOnSignal;
	const signalPromise = new Promise((_, reject) => {
		rejectOnSignal = reject;
	});
	signalPromise.catch(() => {
		// Handled if swap completes normally or via interruptedSignal.
	});
	/** @param {NodeJS.Signals} signal */
	const onSignal = (signal) => {
		if (interruptedSignal !== undefined) {
			return;
		}
		interruptedSignal = signal;
		if (!swapped && backup !== undefined && !existsSync(outdir) && existsSync(backup)) {
			try {
				renameSync(backup, outdir);
			} catch {
				// Best-effort synchronous restore before unwinding.
			}
		}
		rejectOnSignal?.(new BuildSignalError(signal));
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		if (backup !== undefined) {
			const backupResult = renameDir(outdir, backup);
			if (isPromiseLike(backupResult)) {
				await backupResult;
			}
			if (interruptedSignal !== undefined) {
				if (!existsSync(outdir) && existsSync(backup)) {
					renameSync(backup, outdir);
				}
				throw new BuildSignalError(interruptedSignal);
			}
		}
		try {
			const swapResult = renameDir(staging, outdir);
			if (isPromiseLike(swapResult)) {
				const swapPromise = Promise.resolve(swapResult);
				swapPromise.catch(() => {
					// Ignored if interrupted by signal; handled by Promise.race below.
				});
				await Promise.race([swapPromise, signalPromise]);
			}
			swapped = true;
		} catch (error) {
			if (backup !== undefined) {
				await recoverAfterSwapFailure(
					backup,
					outdir,
					async (oldPath, newPath) => {
						await renameDir(oldPath, newPath);
					},
					error,
				);
			}
			throw error;
		}
		if (backup !== undefined) {
			await rm(backup, RM_OPTIONS);
		}
		await new Promise((resolveTurn) => {
			setImmediate(() => {
				setImmediate(resolveTurn);
			});
		});
		if (interruptedSignal !== undefined) {
			throw new BuildSignalError(interruptedSignal);
		}
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

/**
 * @param {Pick<typeof import("esbuild"), "build">} esbuild
 * @param {string} [root]
 * @param {(oldPath: string, newPath: string) => void | Promise<void>} [renameDir]
 * @returns {Promise<void>}
 */
export async function build(
	esbuild,
	root = join(import.meta.dirname, ".."),
	renameDir = renameSync,
) {
	const outdir = join(root, "dist");
	await reclaimStaleBuildDirs(root, outdir);
	const { entryPoints, expectedOutputs } = readExportEntries(root);
	const stagingRoot = await mkdtemp(join(root, `.dist-staging-${process.pid}-`));
	// Create a child directory under the 0700 mkdtemp parent so swapped dist inherits normal umask permissions.
	const stagedDist = join(stagingRoot, "dist");
	try {
		await mkdir(stagedDist);
		await esbuild.build({
			absWorkingDir: root,
			entryPoints,
			outdir: stagedDist,
			bundle: true,
			format: "esm",
			platform: "node",
			target: "node26",
			splitting: true,
			packages: "external",
		});
		for (const file of expectedOutputs) {
			if (!existsSync(join(stagedDist, file))) {
				throw new Error(`Build did not emit exported entry dist/${file}`);
			}
		}
		await swapDirectory(stagedDist, outdir, root, renameDir);
	} finally {
		await rm(stagingRoot, RM_OPTIONS);
	}
}

if (isMainModule(import.meta.url)) {
	try {
		await build(await import("esbuild"));
	} catch (error) {
		if (error instanceof BuildSignalError) {
			process.exitCode = 128 + constants.signals[error.signal];
		} else {
			throw error;
		}
	}
}
