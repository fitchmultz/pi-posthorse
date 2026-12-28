import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

/** @param {Pick<typeof import("esbuild"), "build">} esbuild */
export async function build(esbuild) {
	const root = join(import.meta.dirname, "..");
	const outdir = join(root, "dist");
	await rm(outdir, { recursive: true, force: true });
	/** @type {Record<string, string>} */
	const entryPoints = { index: "./index.ts" };
	if (existsSync(join(root, "src/durable/index.ts"))) {
		entryPoints.durable = "./src/durable/index.ts";
	}
	if (existsSync(join(root, "src/peer-contract.ts"))) {
		entryPoints.contract = "./src/peer-contract.ts";
	}
	await esbuild.build({
		absWorkingDir: root,
		entryPoints,
		outdir,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node26",
		splitting: true,
		packages: "external",
	});
}

if (import.meta.main) {
	await build(await import("esbuild"));
}
