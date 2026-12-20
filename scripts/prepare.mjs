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

// Pi's Git installer omits dev dependencies. Keep the compiler and its native binary
// outside the checkout so npm never resolves Posthorse's development or host packages.
async function prepare() {
	const require = createRequire(import.meta.url);
	try {
		require.resolve("esbuild");
	} catch {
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
		return;
	}
	await build(await import("esbuild"));
}

await prepare();
