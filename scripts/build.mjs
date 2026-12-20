import { rm } from "node:fs/promises";
import { join } from "node:path";

/** @param {Pick<typeof import("esbuild"), "build">} esbuild */
export async function build(esbuild) {
	const root = join(import.meta.dirname, "..");
	const outdir = join(root, "dist");
	await rm(outdir, { recursive: true, force: true });
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: ["./index.ts"],
		outdir,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node24",
		splitting: true,
		packages: "external",
	});
}

if (import.meta.main) {
	await build(await import("esbuild"));
}
