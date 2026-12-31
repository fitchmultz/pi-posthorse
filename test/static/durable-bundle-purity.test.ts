import assert from "node:assert/strict";
import {
	copyFileSync,
	cpSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { parseSync } from "oxc-parser";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const BARE_NODE_BUILTINS = new Set(
	builtinModules.map((name) => (name.startsWith("node:") ? name.slice("node:".length) : name)),
);

const FORBIDDEN_PACKAGES = new Set([
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"typebox",
]);

function isForbiddenRuntimeSpecifier(
	specifier: string,
	extraForbidden: ReadonlySet<string>,
): boolean {
	if (specifier.startsWith("node:") || BARE_NODE_BUILTINS.has(specifier)) {
		return true;
	}
	if (FORBIDDEN_PACKAGES.has(specifier) || extraForbidden.has(specifier)) {
		return true;
	}
	for (const pkg of FORBIDDEN_PACKAGES) {
		if (specifier.startsWith(`${pkg}/`)) {
			return true;
		}
	}
	for (const pkg of extraForbidden) {
		if (specifier.startsWith(`${pkg}/`)) {
			return true;
		}
	}
	return false;
}

function runtimeImportSpecifiers(filePath: string, source: string): readonly string[] {
	const parsed = parseSync(filePath, source);
	assert.equal(
		parsed.errors.length,
		0,
		`Failed to parse ${filePath}: ${parsed.errors.map((error) => error.message).join("; ")}`,
	);
	const specifiers: string[] = [];
	for (const entry of parsed.module.staticImports) {
		const hasValueEntry = entry.entries.some((item) => !item.isType);
		if (entry.entries.length === 0 || hasValueEntry) {
			specifiers.push(entry.moduleRequest.value);
		}
	}
	for (const entry of parsed.module.staticExports) {
		for (const item of entry.entries) {
			if (item.moduleRequest !== null && !item.isType) {
				specifiers.push(item.moduleRequest.value);
			}
		}
	}
	for (const entry of parsed.module.dynamicImports) {
		const text = source.slice(entry.moduleRequest.start, entry.moduleRequest.end).trim();
		const match = /^["']([^"']+)["']$/u.exec(text);
		if (match?.[1] !== undefined) {
			specifiers.push(match[1]);
		}
	}
	return specifiers;
}

function collectVirtualBundleImports(
	entryFile: string,
	filesByPath: ReadonlyMap<string, string>,
): readonly { file: string; specifier: string }[] {
	const visited = new Set<string>();
	const queue = [entryFile];
	const imports: { file: string; specifier: string }[] = [];
	while (queue.length > 0) {
		const current = queue.shift();
		if (current === undefined || visited.has(current)) {
			continue;
		}
		visited.add(current);
		const source = filesByPath.get(current);
		assert.ok(source !== undefined, `Missing bundled output ${current}`);
		for (const specifier of runtimeImportSpecifiers(current, source)) {
			imports.push({ file: current, specifier });
			if (specifier.startsWith(".")) {
				const target = resolve(dirname(current), specifier);
				if (filesByPath.has(target)) {
					queue.push(target);
				}
			}
		}
	}
	return imports;
}

function listTypeScriptFiles(dir: string): readonly string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			return listTypeScriptFiles(full);
		}
		return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [full] : [];
	});
}

await test("fresh in-memory durable and contract bundles have zero coding-agent, tui, node, or typebox runtime imports", async () => {
	const outdir = join(REPO_ROOT, "dist");
	const result = await esbuild.build({
		absWorkingDir: REPO_ROOT,
		entryPoints: {
			durable: "./src/durable/index.ts",
			contract: "./src/peer-contract.ts",
		},
		outdir,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node26",
		splitting: true,
		packages: "external",
		write: false,
	});
	const filesByPath = new Map(result.outputFiles.map((file) => [file.path, file.text]));
	const durableEntry = join(outdir, "durable.js");
	const contractEntry = join(outdir, "contract.js");
	assert.equal(filesByPath.has(durableEntry), true, "durable.js must be emitted");
	assert.equal(filesByPath.has(contractEntry), true, "contract.js must be emitted");

	const durableViolations = collectVirtualBundleImports(durableEntry, filesByPath).filter(
		({ specifier }) =>
			specifier === "@earendil-works/pi-ai" ||
			isForbiddenRuntimeSpecifier(specifier, new Set()),
	);
	assert.deepEqual(durableViolations, []);

	const contractViolations = collectVirtualBundleImports(contractEntry, filesByPath).filter(
		({ specifier }) =>
			isForbiddenRuntimeSpecifier(
				specifier,
				new Set(["@earendil-works/pi-durable", "@earendil-works/pi-roam"]),
			),
	);
	assert.deepEqual(contractViolations, []);
});

await test("a Worker can bundle the public Durable factory from a source-only package", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-worker-package-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const pkg = join(dir, "node_modules/pi-posthorse");
	cpSync(join(REPO_ROOT, "src"), join(pkg, "src"), { recursive: true });
	copyFileSync(join(REPO_ROOT, "package.json"), join(pkg, "package.json"));

	const outfile = join(dir, "worker.mjs");
	const result = await esbuild.build({
		absWorkingDir: dir,
		stdin: {
			resolveDir: dir,
			contents: `
				import { createPosthorseDurableExtension } from "pi-posthorse/durable";
				export const extensionName = createPosthorseDurableExtension().name;
			`,
		},
		outfile,
		bundle: true,
		format: "esm",
		platform: "browser",
		conditions: ["workerd", "worker", "browser"],
		nodePaths: [join(REPO_ROOT, "node_modules")],
		metafile: true,
	});
	assert.ok(result.metafile.inputs["node_modules/pi-posthorse/src/durable/index.ts"]);
	const bundle: unknown = await import(pathToFileURL(outfile).href);
	assert.ok(typeof bundle === "object" && bundle !== null && "extensionName" in bundle);
	assert.equal(bundle.extensionName, "posthorse");
	assert.equal(
		import.meta.resolve("pi-posthorse/durable"),
		pathToFileURL(join(REPO_ROOT, "dist/durable.js")).href,
	);
});

await test("src/durable and roam sources contain zero forbidden runtime imports", () => {
	const files = [
		...listTypeScriptFiles(join(REPO_ROOT, "src/durable")),
		...listTypeScriptFiles(join(REPO_ROOT, "roam")),
	];
	assert.ok(files.length >= 6);
	assert.ok(
		files.some((file) => file.endsWith(".tsx")),
		"roam/*.tsx sources must be included in bundle-purity scan",
	);
	for (const file of files) {
		const isDurableAdapterEntry = file.replaceAll("\\", "/").endsWith("/src/durable/index.ts");
		const extra = isDurableAdapterEntry
			? new Set<string>()
			: new Set(["@earendil-works/pi-durable"]);
		const source = readFileSync(file, "utf8");
		const violations = runtimeImportSpecifiers(file, source).filter((specifier) =>
			isForbiddenRuntimeSpecifier(specifier, extra),
		);
		assert.deepEqual(violations, [], `Unexpected runtime import in ${file}`);
	}
});

await test("bundle-purity scan includes .tsx files and catches forbidden runtime imports", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-purity-tsx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const forbiddenFile = join(dir, "forbidden.tsx");
	const typeOnlyFile = join(dir, "type-only.tsx");
	writeFileSync(
		forbiddenFile,
		[
			'import type { Stats } from "node:fs";',
			'import { readFileSync } from "node:fs";',
			'import { Box } from "@earendil-works/pi-tui";',
			"export function View(stats: Stats) {",
			"	return <div>{String(stats.size)} {readFileSync.name} {String(Box)}</div>;",
			"}",
		].join("\n"),
	);
	writeFileSync(
		typeOnlyFile,
		[
			'import type { Stats } from "node:fs";',
			"export function PureView(stats: Stats) {",
			"	return <span>{String(stats.size)}</span>;",
			"}",
		].join("\n"),
	);

	const scanned = listTypeScriptFiles(dir).toSorted();
	assert.deepEqual(scanned, [forbiddenFile, typeOnlyFile].toSorted());

	const extra = new Set(["@earendil-works/pi-durable"]);
	const forbiddenViolations = runtimeImportSpecifiers(
		forbiddenFile,
		readFileSync(forbiddenFile, "utf8"),
	).filter((specifier) => isForbiddenRuntimeSpecifier(specifier, extra));
	assert.deepEqual(forbiddenViolations, ["node:fs", "@earendil-works/pi-tui"]);

	const typeOnlyViolations = runtimeImportSpecifiers(
		typeOnlyFile,
		readFileSync(typeOnlyFile, "utf8"),
	).filter((specifier) => isForbiddenRuntimeSpecifier(specifier, extra));
	assert.deepEqual(typeOnlyViolations, []);
});
