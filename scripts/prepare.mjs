import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { constants, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { BuildSignalError, build } from "./build.mjs";
import { canonicalPath, isMainModule } from "./main-module.mjs";

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
const SANITIZED_NPM_ENV_KEYS = new Set([
	"npm_config_location",
	"npm_config_workspaces",
	"npm_config_workspace",
	"npm_config_before",
	"npm_config_min_release_age",
]);

/**
 * @typedef {Pick<typeof import("esbuild"), "build"> & {
 *   version?: string | undefined;
 *   transform?: typeof import("esbuild").transform | undefined;
 *   stop?: (() => Promise<void>) | undefined;
 * }} EsbuildApi
 * @typedef {{
 *   checkLocal?: (() => boolean) | undefined;
 *   loadLocal?: (() => unknown) | undefined;
 *   runBuild?: ((esbuild: EsbuildApi) => Promise<void>) | undefined;
 *   env?: NodeJS.ProcessEnv | undefined;
 * }} PrepareOptions
 * @typedef {{
 *   command: string;
 *   args: string[];
 *   windowsVerbatimArguments?: boolean | undefined;
 * }} NpmInvocation
 */

class SignalInterruptError extends Error {
	/** @type {NodeJS.Signals} */
	signal;

	/**
	 * @param {NodeJS.Signals} signal
	 */
	constructor(signal) {
		super(`Interrupted by ${signal}`);
		this.name = "SignalInterruptError";
		this.signal = signal;
	}
}

/**
 * @param {unknown} compiler
 * @returns {compiler is EsbuildApi}
 */
function hasBuild(compiler) {
	return (
		typeof compiler === "object" &&
		compiler !== null &&
		"build" in compiler &&
		typeof compiler.build === "function" &&
		(!("stop" in compiler) ||
			compiler.stop === undefined ||
			typeof compiler.stop === "function")
	);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} path
 * @returns {Record<string, unknown> | undefined}
 */
function readJsonObject(path) {
	try {
		/** @type {unknown} */
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return;
	}
}

/**
 * @param {string} cli
 * @param {string} pkgPath
 * @param {Record<string, unknown>} pkg
 * @returns {boolean}
 */
function matchesNpmBinEntry(cli, pkgPath, pkg) {
	const bin = pkg.bin;
	if (typeof bin === "string") {
		return canonicalPath(cli) === canonicalPath(resolve(dirname(pkgPath), bin));
	}
	if (isRecord(bin) && typeof bin.npm === "string") {
		return canonicalPath(cli) === canonicalPath(resolve(dirname(pkgPath), bin.npm));
	}
	const file = basename(cli).toLowerCase();
	return file === "npm-cli.js" || file === "npm.js" || file === "npm.mjs" || file === "npm.cjs";
}

/**
 * @param {string} cli
 * @returns {boolean}
 */
function isValidNpmCliPath(cli) {
	if (cli === "" || !/\.[cm]?js$/iu.test(cli)) {
		return false;
	}
	try {
		if (!statSync(cli).isFile()) {
			return false;
		}
		const pkgPath = findPackageJSON(pathToFileURL(resolve(cli)));
		if (pkgPath === undefined) {
			return false;
		}
		const pkg = readJsonObject(pkgPath);
		return pkg !== undefined && pkg.name === "npm" && matchesNpmBinEntry(cli, pkgPath, pkg);
	} catch {
		return false;
	}
}

/**
 * @param {string | undefined} cli
 * @returns {cli is string}
 */
export function isValidNpmCli(cli) {
	return cli !== undefined && isValidNpmCliPath(cli);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function sanitizeNpmEnv(env = process.env) {
	/** @type {NodeJS.ProcessEnv} */
	const clean = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !SANITIZED_NPM_ENV_KEYS.has(key.toLowerCase())) {
			clean[key] = value;
		}
	}
	return clean;
}

/**
 * @param {string} arg
 * @returns {string}
 */
function quoteCmdArg(arg) {
	if (/[\r\n\0]/u.test(arg)) {
		throw new Error("Refusing to invoke Windows command with control characters.");
	}
	return `"${arg.replaceAll('"', '""').replaceAll("%", "%%")}"`;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | undefined}
 */
function findWindowsNpmCli(env) {
	const rawPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
	const dirs = [dirname(process.execPath), ...rawPath.split(delimiter).filter(Boolean)];
	for (const dir of dirs) {
		const candidate = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
		if (isValidNpmCliPath(candidate)) {
			return candidate;
		}
	}
	return;
}

/**
 * @param {readonly string[]} installArgs
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {NpmInvocation}
 */
export function resolveNpmInvocation(installArgs, env = process.env, platform = process.platform) {
	const cli = env.npm_execpath;
	if (isValidNpmCli(cli)) {
		return { command: process.execPath, args: [cli, ...installArgs] };
	}
	if (platform === "win32") {
		const winCli = findWindowsNpmCli(env);
		if (winCli !== undefined) {
			return { command: process.execPath, args: [winCli, ...installArgs] };
		}
		const comspec = env.ComSpec ?? env.COMSPEC ?? "cmd.exe";
		const commandLine = ["npm.cmd", ...installArgs].map(quoteCmdArg).join(" ");
		return {
			command: comspec,
			args: ["/d", "/s", "/c", `"${commandLine}"`],
			windowsVerbatimArguments: true,
		};
	}
	return { command: "npm", args: [...installArgs] };
}

function hasLocalCompilerPackage() {
	// A project-local Pi checkout can sit below another project's node_modules.
	try {
		/** @type {unknown} */
		const local = createRequire(import.meta.url)("../node_modules/esbuild/package.json");
		return (
			typeof local === "object" &&
			local !== null &&
			"name" in local &&
			local.name === "esbuild" &&
			"version" in local &&
			local.version === manifest.devDependencies.esbuild
		);
	} catch {
		return false;
	}
}

/**
 * @param {EsbuildApi} compiler
 * @returns {Promise<void>}
 */
async function probeCompiler(compiler) {
	if (typeof compiler.transform === "function") {
		await compiler.transform("", { loader: "js" });
		return;
	}
	await compiler.build({ stdin: { contents: "" }, write: false });
}

/**
 * @param {string} expectedVersion
 * @param {PrepareOptions} options
 * @returns {Promise<EsbuildApi | undefined>}
 */
async function tryLoadLocalCompiler(expectedVersion, options) {
	const checkLocal = options.checkLocal ?? hasLocalCompilerPackage;
	if (!checkLocal()) {
		return;
	}
	/** @type {EsbuildApi | undefined} */
	let loadedApi;
	try {
		/** @type {unknown} */
		const loaded =
			options.loadLocal !== undefined
				? await options.loadLocal()
				: createRequire(import.meta.url)("../node_modules/esbuild");
		if (!hasBuild(loaded)) {
			return;
		}
		loadedApi = loaded;
		if (loaded.version !== expectedVersion) {
			await loaded.stop?.();
			return;
		}
		await probeCompiler(loaded);
		return loaded;
	} catch {
		try {
			await loadedApi?.stop?.();
		} catch {
			// Ignore stop errors on a broken local compiler before falling back.
		}
		return;
	}
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 * @returns {void}
 */
function terminateChild(child, signal) {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	const pid = child.pid;
	if (pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
		} catch {
			// Process group may already be gone.
		}
		const timer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		}, 150);
		timer.unref();
		return;
	}
	child.kill(signal);
}

/**
 * @param {NpmInvocation} invocation
 * @param {string} prefix
 * @param {NodeJS.ProcessEnv} env
 * @param {(child: import("node:child_process").ChildProcess | undefined) => void} setActiveChild
 * @param {() => NodeJS.Signals | undefined} getInterruptedSignal
 * @returns {Promise<void>}
 */
function runNpmInstall(invocation, prefix, env, setActiveChild, getInterruptedSignal) {
	return new Promise((resolveInstall, rejectInstall) => {
		const child = spawn(invocation.command, invocation.args, {
			cwd: prefix,
			stdio: "inherit",
			env,
			detached: process.platform !== "win32",
			...(invocation.windowsVerbatimArguments === true
				? { windowsVerbatimArguments: true }
				: {}),
		});
		setActiveChild(child);
		const alreadyInterrupted = getInterruptedSignal();
		if (alreadyInterrupted !== undefined) {
			terminateChild(child, alreadyInterrupted);
		}
		child.on("error", (error) => {
			setActiveChild(undefined);
			const sig = getInterruptedSignal();
			rejectInstall(sig === undefined ? error : new SignalInterruptError(sig));
		});
		child.on("close", (status, signal) => {
			setActiveChild(undefined);
			const interrupted = getInterruptedSignal();
			if (interrupted !== undefined) {
				rejectInstall(new SignalInterruptError(interrupted));
				return;
			}
			if (signal !== null) {
				rejectInstall(new SignalInterruptError(signal));
				return;
			}
			if (status !== 0) {
				rejectInstall(
					new Error(`Temporary esbuild install failed with exit code ${String(status)}`),
				);
				return;
			}
			resolveInstall();
		});
	});
}

/**
 * @param {string} prefix
 * @param {string} expectedVersion
 * @returns {EsbuildApi}
 */
function loadTempCompiler(prefix, expectedVersion) {
	const pkgPath = join(prefix, "node_modules", "esbuild", "package.json");
	const pkg = existsSync(pkgPath) ? readJsonObject(pkgPath) : undefined;
	if (pkg?.name !== "esbuild" || pkg.version !== expectedVersion) {
		const gotName = typeof pkg?.name === "string" ? pkg.name : "missing";
		const gotVersion = typeof pkg?.version === "string" ? pkg.version : "missing";
		throw new Error(
			`Installed esbuild package mismatch: expected esbuild@${expectedVersion}, got ${gotName}@${gotVersion}.`,
		);
	}
	/** @type {unknown} */
	const loaded = createRequire(join(prefix, "package.json"))("esbuild");
	if (!hasBuild(loaded)) {
		throw new Error("Installed esbuild is missing its build API.");
	}
	if (loaded.version !== expectedVersion) {
		throw new Error(
			`Installed esbuild version mismatch: expected ${expectedVersion}, got ${String(loaded.version)}.`,
		);
	}
	return loaded;
}

// Pi's Git installer omits dev dependencies. Keep the compiler and its native binary
// outside the checkout so npm never resolves Posthorse's development or host packages.
/**
 * @param {PrepareOptions} [options]
 * @returns {Promise<void>}
 */
export async function prepare(options = {}) {
	const expectedVersion = manifest.devDependencies.esbuild;
	const runBuild = options.runBuild ?? build;
	const local = await tryLoadLocalCompiler(expectedVersion, options);
	if (local !== undefined) {
		try {
			await runBuild(local);
		} finally {
			await local.stop?.();
		}
		return;
	}
	const prefix = await mkdtemp(join(tmpdir(), "posthorse-build-"));
	/** @type {EsbuildApi | undefined} */
	let esbuild;
	/** @type {import("node:child_process").ChildProcess | undefined} */
	let activeChild;
	/** @type {NodeJS.Signals | undefined} */
	let interruptedSignal;
	/** @type {((error: Error) => void) | undefined} */
	let rejectOnSignal;
	const signalPromise = new Promise((_, reject) => {
		rejectOnSignal = reject;
	});
	// Prevent unhandled rejection when signal arrives during npm install (before runBuild races it).
	signalPromise.catch(() => {
		// Handled via interruptedSignal.
	});
	/** @param {NodeJS.Signals} signal */
	const onSignal = (signal) => {
		if (interruptedSignal !== undefined) {
			return;
		}
		interruptedSignal = signal;
		if (activeChild !== undefined) {
			terminateChild(activeChild, signal);
		}
		rejectOnSignal?.(new SignalInterruptError(signal));
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		const installArgs = [
			"install",
			"--prefix",
			prefix,
			"--no-save",
			"--no-package-lock",
			"--ignore-scripts",
			"--include=optional",
			"--no-audit",
			"--no-fund",
			"--global=false",
			"--location=project",
			"--workspaces=false",
			"--dry-run=false",
			"--package-lock-only=false",
			`esbuild@${expectedVersion}`,
		];
		const sourceEnv = options.env ?? process.env;
		const invocation = resolveNpmInvocation(installArgs, sourceEnv);
		await runNpmInstall(
			invocation,
			prefix,
			sanitizeNpmEnv(sourceEnv),
			(child) => {
				activeChild = child;
			},
			() => interruptedSignal,
		);
		if (interruptedSignal !== undefined) {
			throw new SignalInterruptError(interruptedSignal);
		}
		esbuild = loadTempCompiler(prefix, expectedVersion);
		await Promise.race([runBuild(esbuild), signalPromise]);
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		try {
			await esbuild?.stop?.();
		} finally {
			await rm(prefix, RM_OPTIONS);
		}
	}
}

/**
 * @param {() => Promise<void>} [run]
 * @returns {Promise<void>}
 */
export async function runPrepareCli(run = prepare) {
	try {
		await run();
	} catch (error) {
		if (error instanceof SignalInterruptError || error instanceof BuildSignalError) {
			process.exitCode = 128 + constants.signals[error.signal];
		} else {
			throw error;
		}
	}
}

if (isMainModule(import.meta.url)) {
	await runPrepareCli();
}
