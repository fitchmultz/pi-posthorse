import assert from "node:assert/strict";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempDisposableSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { parseSync } from "oxc-parser";

const root = resolve(import.meta.dirname, "../..");
const forbidden = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"];

function isForbidden(specifier: string, extra: readonly string[] = []): boolean {
	return (
		specifier.startsWith("node:") ||
		isBuiltin(specifier) ||
		[...forbidden, ...extra].some(
			(name) => specifier === name || specifier.startsWith(name + "/"),
		)
	);
}

for (const [entry, extra] of [
	["src/durable/index.ts", []],
	["src/peer-contract.ts", ["@earendil-works/pi-durable", "@earendil-works/pi-roam"]],
] as const) {
	await test(`${entry} bundles without host-only runtime dependencies`, async () => {
		const { metafile } = await build({
			absWorkingDir: root,
			entryPoints: [entry],
			outdir: join(root, "dist"),
			bundle: true,
			format: "esm",
			platform: "node",
			target: "node26",
			splitting: true,
			packages: "external",
			write: false,
			metafile: true,
		});
		const imports = Object.entries(metafile.outputs).flatMap(([file, output]) =>
			output.imports.flatMap(({ external, path }) => {
				// The Durable adapter uses worker-safe pi-ai subpaths, not the root barrel.
				const aiBarrel =
					entry === "src/durable/index.ts" && path === "@earendil-works/pi-ai";
				return external === true && (aiBarrel || isForbidden(path, extra))
					? [{ file, path }]
					: [];
			}),
		);
		assert.deepEqual(imports, []);
	});
}

await test("a Worker can bundle and call the public Durable factory from a source-only package", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-worker-package-"));
	const pkg = join(dir.path, "node_modules/pi-posthorse");
	cpSync(join(root, "src"), join(pkg, "src"), { recursive: true });
	copyFileSync(join(root, "package.json"), join(pkg, "package.json"));

	const outfile = join(dir.path, "worker.mjs");
	await build({
		absWorkingDir: dir.path,
		stdin: {
			resolveDir: dir.path,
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
		nodePaths: [join(root, "node_modules")],
	});
	const bundle: unknown = await import(pathToFileURL(outfile).href);
	assert.ok(typeof bundle === "object" && bundle !== null && "extensionName" in bundle);
	assert.equal(bundle.extensionName, "posthorse");
	assert.equal(
		import.meta.resolve("pi-posthorse/durable"),
		pathToFileURL(join(root, "dist/durable.js")).href,
	);
});

function sourceRuntimeImports(file: string): string[] {
	const source = readFileSync(file, "utf8");
	const { errors, module } = parseSync(file, source);
	assert.deepEqual(errors, [], file);
	return [
		...module.staticImports.flatMap(({ entries, moduleRequest }) =>
			entries.length === 0 || entries.some(({ isType }) => !isType)
				? [moduleRequest.value]
				: [],
		),
		...module.staticExports.flatMap(({ entries }) =>
			entries.flatMap(({ isType, moduleRequest }) =>
				!isType && moduleRequest !== null ? [moduleRequest.value] : [],
			),
		),
		...module.dynamicImports.flatMap(({ moduleRequest }) => {
			const raw = source.slice(moduleRequest.start, moduleRequest.end).trim();
			const literal = /^["']([^"']+)["']$/u.exec(raw)?.[1];
			return literal === undefined ? [] : [literal];
		}),
	];
}

function sourceViolations(dir: string, durableEntry?: string) {
	return readdirSync(dir, { withFileTypes: true, recursive: true }).flatMap((entry) => {
		if (!entry.isFile() || !/\.tsx?$/u.test(entry.name)) {
			return [];
		}
		const file = join(entry.parentPath, entry.name);
		const extra = file === durableEntry ? [] : ["@earendil-works/pi-durable"];
		return sourceRuntimeImports(file).flatMap((path) =>
			isForbidden(path, extra) ? [{ file, path }] : [],
		);
	});
}

await test("Durable and Roam sources contain no forbidden runtime imports, including TSX", () => {
	const durable = join(root, "src", "durable");
	assert.deepEqual(sourceViolations(durable, join(durable, "index.ts")), []);
	assert.deepEqual(sourceViolations(join(root, "roam")), []);
});

await test("the source guard sees nested TSX value imports without flagging type imports", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-purity-tsx-"));
	const nested = join(dir.path, "nested");
	mkdirSync(nested);
	const file = join(nested, "view.tsx");
	writeFileSync(
		file,
		`
		import type { FileHandle } from "node:fs/promises";
		import { readFileSync } from "node:fs";
		import { Box } from "@earendil-works/pi-tui";
		export const View = (handle: FileHandle) => <Box>{handle.fd} {readFileSync.name}</Box>;
	`,
	);
	assert.deepEqual(sourceViolations(dir.path), [
		{ file, path: "node:fs" },
		{ file, path: "@earendil-works/pi-tui" },
	]);
});
