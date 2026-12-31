import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { build } from "./build.mjs";

/**
 * @typedef {Pick<typeof import("esbuild"), "build"> & { stop?: (() => Promise<void>) | undefined }} EsbuildApi
 * @typedef {{
 *   checkLocal?: (() => boolean) | undefined;
 *   runBuild?: ((esbuild: EsbuildApi) => Promise<void>) | undefined;
 * }} PrepareOptions
 */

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

function hasLocalCompiler() {
	// A project-local Pi checkout can sit below another project's node_modules.
	try {
		/** @type {unknown} */
		const local = createRequire(import.meta.url)("../node_modules/esbuild/package.json");
		return (
			typeof local === "object" &&
			local !== null &&
			"version" in local &&
			local.version === manifest.devDependencies.esbuild
		);
	} catch {
		return false;
	}
}

// Pi's Git installer omits dev dependencies. Keep the compiler and its native binary
// outside the checkout so npm never resolves Posthorse's development or host packages.
/**
 * @param {PrepareOptions} [options]
 * @returns {Promise<void>}
 */
export async function prepare(options = {}) {
	const checkLocal = options.checkLocal ?? hasLocalCompiler;
	const runBuild = options.runBuild ?? build;
	if (checkLocal()) {
		await runBuild(await import("esbuild"));
		return;
	}
	const prefix = await mkdtemp(join(tmpdir(), "posthorse-build-"));
	/** @type {EsbuildApi | undefined} */
	let esbuild;
	try {
		// npm ci prunes the unused development graph while retaining the registry
		// integrity pins for both the compiler and its native platform package.
		await copyFile(
			new URL("../package-lock.json", import.meta.url),
			join(prefix, "package-lock.json"),
		);
		await writeFile(
			join(prefix, "package.json"),
			JSON.stringify({
				name: "posthorse-build",
				private: true,
				dependencies: { esbuild: manifest.devDependencies.esbuild },
			}),
		);
		const cli = process.env["npm_execpath"];
		const useCli = cli !== undefined && cli !== "";
		execFileSync(
			useCli ? process.execPath : "npm",
			[
				...(useCli ? [cli] : []),
				"ci",
				"--omit=dev",
				"--package-lock=true",
				"--ignore-scripts",
				"--include=optional",
				"--no-audit",
				"--no-fund",
				"--global=false",
				"--dry-run=false",
				"--package-lock-only=false",
			],
			{ cwd: prefix, stdio: "inherit", shell: !useCli && process.platform === "win32" },
		);
		/** @type {unknown} */
		const loaded = createRequire(join(prefix, "package.json"))("esbuild");
		if (!hasBuild(loaded)) {
			throw new Error("Installed esbuild is missing its build API.");
		}
		esbuild = loaded;
		await runBuild(esbuild);
	} finally {
		try {
			await esbuild?.stop?.();
		} finally {
			await rm(prefix, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
}

/**
 * @param {string} path
 * @returns {string}
 */
function canonicalPath(path) {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/**
 * Node 24.0/24.1 lacks import.meta.main; compare argv[1] against this module path.
 * @returns {boolean}
 */
function isMainModule() {
	const entry = process.argv[1];
	return (
		entry !== undefined &&
		entry !== "" &&
		canonicalPath(entry) === canonicalPath(fileURLToPath(import.meta.url))
	);
}

if (isMainModule()) {
	await prepare();
}
