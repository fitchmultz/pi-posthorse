import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";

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
	if (!isRecord(target) || unsupported !== undefined || typeof target["import"] !== "string") {
		const detail =
			unsupported === undefined
				? "must declare an object with types and import entries"
				: `uses unsupported dist export condition ${unsupported.path === "" ? "(string)" : unsupported.path} (${unsupported.target}); only top-level import is built`;
		throw new Error(`Export ${exportKey} ${detail}`);
	}
	const match = /^\.\/dist\/([^/]+)\.js$/u.exec(target["import"]);
	const entryName = match?.[1];
	if (entryName === undefined) {
		throw new Error(
			`Export ${exportKey} (${target["import"]}) uses unsupported dist entry path; expected ./dist/<name>.js`,
		);
	}
	const sourceEntry = target["types"];
	if (typeof sourceEntry !== "string" || !sourceEntry.startsWith("./")) {
		throw new Error(
			`Export ${exportKey} (${target["import"]}) must declare a local types source entry`,
		);
	}
	if (!existsSync(join(root, sourceEntry))) {
		throw new Error(`Export ${exportKey} requires missing source entry ${sourceEntry}`);
	}
	return { entryName, sourceEntry };
}

/**
 * @param {string} root
 * @returns {{ entryPoints: Record<string, string>; expectedOutputs: readonly string[] }}
 */
function readExportEntries(root) {
	/** @type {unknown} */
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	if (!isRecord(manifest) || !isRecord(manifest["exports"])) {
		throw new Error("package.json must declare exports for the build");
	}
	/** @type {Record<string, string>} */
	const entryPoints = {};
	/** @type {string[]} */
	const expectedOutputs = [];
	for (const [exportKey, target] of Object.entries(manifest["exports"])) {
		const parsed = parseExportEntry(root, exportKey, target);
		if (parsed === undefined) {
			continue;
		}
		entryPoints[parsed.entryName] = parsed.sourceEntry;
		expectedOutputs.push(`${parsed.entryName}.js`);
	}
	if (expectedOutputs.length === 0) {
		throw new Error("package.json exports must declare at least one ./dist/*.js entry");
	}
	return { entryPoints, expectedOutputs };
}

/**
 * @param {string} staging
 * @param {string} outdir
 * @param {string} root
 * @param {(oldPath: string, newPath: string) => Promise<void>} renameDir
 * @returns {Promise<void>}
 */
async function swapDirectory(staging, outdir, root, renameDir) {
	const backup = existsSync(outdir)
		? join(root, `.dist-previous-${process.pid}-${Date.now()}`)
		: undefined;
	if (backup !== undefined) {
		await renameDir(outdir, backup);
	}
	try {
		await renameDir(staging, outdir);
	} catch (error) {
		if (backup !== undefined && !existsSync(outdir) && existsSync(backup)) {
			await renameDir(backup, outdir);
		}
		throw error;
	}
	if (backup !== undefined) {
		await rm(backup, { recursive: true, force: true });
	}
}

/**
 * @param {Pick<typeof import("esbuild"), "build">} esbuild
 * @param {string} [root]
 * @param {(oldPath: string, newPath: string) => Promise<void>} [renameDir]
 * @returns {Promise<void>}
 */
export async function build(esbuild, root = join(import.meta.dirname, ".."), renameDir = rename) {
	const outdir = join(root, "dist");
	const { entryPoints, expectedOutputs } = readExportEntries(root);
	const stagingRoot = await mkdtemp(join(root, ".dist-staging-"));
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
		await rm(stagingRoot, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	await build(await import("esbuild"));
}
