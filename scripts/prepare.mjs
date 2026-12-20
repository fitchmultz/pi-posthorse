import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { build } from "./build.mjs";

/**
 * @param {unknown} compiler
 * @returns {compiler is Pick<typeof import("esbuild"), "build">}
 */
function hasBuild(compiler) {
	return (
		typeof compiler === "object" &&
		compiler !== null &&
		"build" in compiler &&
		typeof compiler.build === "function"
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
async function prepare() {
	if (hasLocalCompiler()) {
		await build(await import("esbuild"));
		return;
	}
	const prefix = await mkdtemp(join(tmpdir(), "posthorse-build-"));
	try {
		const cli = process.env.npm_execpath;
		const useCli = cli !== undefined && cli !== "";
		execFileSync(
			useCli ? process.execPath : "npm",
			[
				...(useCli ? [cli] : []),
				"install",
				"--prefix",
				prefix,
				"--no-save",
				"--no-package-lock",
				"--ignore-scripts",
				"--include=optional",
				"--no-audit",
				"--no-fund",
				`esbuild@${manifest.devDependencies.esbuild}`,
			],
			{ cwd: prefix, stdio: "inherit", shell: !useCli && process.platform === "win32" },
		);
		/** @type {unknown} */
		const esbuild = createRequire(join(prefix, "package.json"))("esbuild");
		if (!hasBuild(esbuild)) {
			throw new Error("Installed esbuild is missing its build API.");
		}
		await build(esbuild);
	} finally {
		await rm(prefix, { recursive: true, force: true });
	}
}

await prepare();
