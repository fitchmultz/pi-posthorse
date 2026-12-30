import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "../../scripts/build.mjs";
import { isMainModule } from "../../scripts/main-module.mjs";
import {
	isValidNpmCli,
	prepare,
	resolveNpmInvocation,
	sanitizeNpmEnv,
} from "../../scripts/prepare.mjs";
import { objectValue, readObject } from "../../scripts/quality-settings.ts";
import { verifyNodeVersion } from "../../scripts/toolchain-policy.ts";
import { repository, runCli } from "../quality-support.ts";

for (const [signal, status] of [
	["INT", 130],
	["TERM", 143],
] as const) {
	await test(
		`release controls reap npm and keep only explicit evidence on ${signal}`,
		{
			skip: process.platform === "win32",
		},
		(t) => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-controls-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const evidence = signal === "TERM" ? join(root, "explicit") : "";
			writeFileSync(
				join(root, "npm"),
				`#!/usr/bin/env bash
if [[ "$1" == run ]]; then
  echo "$$" > "$RUNNER_TEMP/pid"
  kill -${signal} "$PPID"
  sleep 1
fi
`,
				{ mode: 0o755 },
			);
			const result = spawnSync("bash", ["scripts/release-quality-controls.sh"], {
				cwd: repository,
				encoding: "utf8",
				env: {
					...process.env,
					PATH: [root, process.env.PATH].join(delimiter),
					RUNNER_TEMP: root,
					PI_RELEASE_QUALITY_EVIDENCE: evidence,
				},
			});
			assert.equal(result.status, status, result.stderr);
			const pid = Number(readFileSync(join(root, "pid"), "utf8"));
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			assert.deepEqual(
				readdirSync(root).sort(),
				evidence === "" ? ["npm", "pid"] : ["explicit", "npm", "pid"],
			);
			if (evidence !== "") {
				assert.ok(existsSync(join(evidence, "baseline.raw.log")));
				assert.match(
					readFileSync(join(evidence, "source.txt"), "utf8"),
					/^dirty=(?:true|false)$/mu,
				);
			}
		},
	);
}

await test(
	"release controls escalate to SIGKILL for SIGTERM-ignoring grandchildren before exiting",
	{ skip: process.platform === "win32" },
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "posthorse-controls-kill-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		writeFileSync(
			join(root, "npm"),
			`#!/usr/bin/env bash
if [[ "$1" == run ]]; then
  bash -c 'trap "" TERM; echo "$$" > "$RUNNER_TEMP/grandchild.pid"; sleep 30' &
  while [[ ! -s "$RUNNER_TEMP/grandchild.pid" ]]; do sleep 0.02; done
  kill -TERM "$PPID"
  sleep 30
fi
`,
			{ mode: 0o755 },
		);
		const result = spawnSync("bash", ["scripts/release-quality-controls.sh"], {
			cwd: repository,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: [root, process.env.PATH].join(delimiter),
				RUNNER_TEMP: root,
				PI_RELEASE_QUALITY_EVIDENCE: "",
			},
		});
		assert.equal(result.status, 143, result.stderr);
		const grandchildPid = Number(readFileSync(join(root, "grandchild.pid"), "utf8"));
		assert.throws(() => process.kill(grandchildPid, 0), { code: "ESRCH" });
	},
);

await test("the actual verify command rejects a different invoking npm before any child gate", async () => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-toolchain-"));
	try {
		const pkg = readObject(join(repository, "package.json"));
		assert.ok(objectValue(pkg.scripts));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				...pkg,
				packageManager: "npm@0.0.0",
				scripts: {
					...pkg.scripts,
					"quality:policy": `node -e "require('node:fs').writeFileSync('child-ran', 'yes')"`,
				},
			}),
		);
		symlinkSync(join(repository, "scripts"), join(root, "scripts"), "junction");
		const result = await runCli("npm", ["run", "verify"], root);
		assert.equal(result.signal, null);
		assert.equal(existsSync(join(root, "child-ran")), false);
		assert.equal(result.status, 1);
		assert.match(
			result.stderr,
			/Toolchain policy: package\.json packageManager requires npm@0\.0\.0, but the invoking CLI is npm@\d+\.\d+\.\d+/u,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("the loader accepts the installed graph and rejects a foreign SDK before execution", () => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-sdk-identity-"));
	const installed = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const foreign = join(root, "foreign.js");
	writeFileSync(foreign, "export const foreign = true;\n");
	try {
		for (const path of [installed, foreign]) {
			const result = spawnSync(
				process.execPath,
				["--import", join(repository, "test/pi-loader.ts"), "--eval", ""],
				{ encoding: "utf8", env: { ...process.env, PI_HOST_INDEX: path } },
			);
			assert.equal(result.signal, null);
			assert.equal(result.status, path === installed ? 0 : 1);
			if (path === installed) {
				assert.equal(result.stderr, "");
				assert.ok(result.stdout.includes('"sdk":'), result.stdout);
			} else {
				assert.match(
					result.stderr,
					/PI_HOST_INDEX must select the installed SDK\/types graph/u,
				);
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verification cannot substitute a PATH guess when invoking npm provenance is missing", () => {
	const result = spawnSync(
		process.execPath,
		[join(repository, "scripts/toolchain-policy.ts"), repository],
		{ encoding: "utf8", env: { ...process.env, npm_execpath: "" } },
	);
	assert.equal(result.signal, null);
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/npm provenance is missing; invoke acceptance with npm run verify/u,
	);
});

await test("toolchain policy enforces Node >=26.13.1 floor and cleanly reports nonexistent npm_execpath", () => {
	assert.throws(() => verifyNodeVersion("26.13.0"), /requires Node >=26\.13\.1/u);
	assert.throws(() => verifyNodeVersion("26.13.1-rc.1"), /requires Node >=26\.13\.1/u);
	assert.throws(() => verifyNodeVersion("25.99.0"), /requires Node >=26\.13\.1/u);
	assert.throws(() => verifyNodeVersion("27.0.0"), /requires Node >=26\.13\.1/u);
	assert.doesNotThrow(() => verifyNodeVersion("26.13.1"));
	assert.doesNotThrow(() => verifyNodeVersion("26.15.1"));

	const missingPath = join(tmpdir(), "posthorse-nonexistent-npm", "bin", "npm-cli.js");
	const result = spawnSync(
		process.execPath,
		[join(repository, "scripts/toolchain-policy.ts"), repository],
		{ encoding: "utf8", env: { ...process.env, npm_execpath: missingPath } },
	);
	assert.equal(result.signal, null);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Toolchain policy: cannot resolve the invoking npm package from/u);
	assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/u);
});

await test("build stages outputs atomically, preserves dist on failure, and requires exported entries", async (t) => {
	await t.test(
		"failed build preserves existing dist/index.js with zero leftover staging dir",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-atomic-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const ok = 1;\n");
			mkdirSync(join(root, "dist"));
			writeFileSync(join(root, "dist/index.js"), "export const previous = true;\n");

			await assert.rejects(
				() =>
					build(
						{
							build: async () => {
								throw new Error("simulated esbuild failure");
							},
						},
						root,
					),
				/simulated esbuild failure/u,
			);
			assert.equal(
				readFileSync(join(root, "dist/index.js"), "utf8"),
				"export const previous = true;\n",
			);
			assert.deepEqual(
				readdirSync(root).filter((name) => name.startsWith(".dist-")),
				[],
			);
		},
	);

	await t.test(
		"missing exported src/durable/index.ts fails build before touching dist",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-export-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: {
						".": { types: "./index.ts", import: "./dist/index.js" },
						"./durable": {
							types: "./src/durable/index.ts",
							import: "./dist/durable.js",
						},
					},
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const ok = 1;\n");
			mkdirSync(join(root, "dist"));
			writeFileSync(join(root, "dist/index.js"), "export const previous = true;\n");

			await assert.rejects(
				() =>
					build(
						{
							build: async () => {
								throw new Error("should not invoke esbuild");
							},
						},
						root,
					),
				/Export \.\/durable requires missing source entry \.\/src\/durable\/index\.ts/u,
			);
			assert.equal(
				readFileSync(join(root, "dist/index.js"), "utf8"),
				"export const previous = true;\n",
			);
		},
	);

	await t.test(
		"nested ./dist/durable/index.js export path is rejected instead of silently skipped",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-nested-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: {
						".": { types: "./index.ts", import: "./dist/index.js" },
						"./durable": {
							types: "./src/durable/index.ts",
							import: "./dist/durable/index.js",
						},
					},
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const ok = 1;\n");
			mkdirSync(join(root, "src/durable"), { recursive: true });
			writeFileSync(join(root, "src/durable/index.ts"), "export const durable = 1;\n");

			await assert.rejects(
				() =>
					build(
						{
							build: async () => {
								throw new Error("should not invoke esbuild");
							},
						},
						root,
					),
				/unsupported dist entry path/u,
			);
		},
	);

	await t.test(
		"swap rollback restores previous dist/index.js when the second rename fails",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-rollback-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const next = 2;\n");
			mkdirSync(join(root, "dist"));
			writeFileSync(join(root, "dist/index.js"), "export const previous = true;\n");

			const esbuild = await import("esbuild");
			let renameCount = 0;
			await assert.rejects(
				() =>
					build(esbuild, root, async (oldPath, newPath) => {
						renameCount++;
						if (renameCount === 2) {
							throw new Error("simulated swap failure");
						}
						await rename(oldPath, newPath);
					}),
				/simulated swap failure/u,
			);
			assert.equal(renameCount, 3);
			assert.equal(
				readFileSync(join(root, "dist/index.js"), "utf8"),
				"export const previous = true;\n",
			);
			assert.deepEqual(
				readdirSync(root).filter((name) => name.startsWith(".dist-")),
				[],
			);
		},
	);

	await t.test(
		"unsupported dist export condition such as default is rejected before staging",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-default-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: {
						".": { types: "./index.ts", import: "./dist/index.js" },
						"./contract": {
							types: "./src/peer-contract.ts",
							default: "./dist/contract.js",
						},
					},
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const ok = 1;\n");
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, "src/peer-contract.ts"), "export const contract = 1;\n");

			await assert.rejects(
				() =>
					build(
						{
							build: async () => {
								throw new Error("should not invoke esbuild");
							},
						},
						root,
					),
				/Export \.\/contract uses unsupported dist export condition default/u,
			);
		},
	);

	await t.test(
		"swapped dist inherits normal umask permissions instead of mkdtemp 0700 mode",
		{ skip: process.platform === "win32" },
		async () => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-mode-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const ok = 1;\n");
			const referenceDir = join(root, "umask-reference");
			mkdirSync(referenceDir);
			const expectedMode = statSync(referenceDir).mode & 0o777;

			await build(await import("esbuild"), root);
			const distMode = statSync(join(root, "dist")).mode & 0o777;
			assert.equal(distMode, expectedMode);
			if ((expectedMode & 0o077) !== 0) {
				assert.notEqual(distMode, 0o700);
			}
			assert.deepEqual(
				readdirSync(root).filter((name) => name.startsWith(".dist-")),
				[],
			);
		},
	);

	await t.test(
		"extra export conditions, duplicate entryName, backslashes, root escape, and directory targets are rejected",
		async () => {
			const makeRoot = (
				pkgExports: Record<string, unknown>,
				extraFiles?: Record<string, string>,
			) => {
				const dir = mkdtempSync(join(tmpdir(), "posthorse-build-validate-"));
				t.after(() => rmSync(dir, { recursive: true, force: true }));
				writeFileSync(join(dir, "package.json"), JSON.stringify({ exports: pkgExports }));
				writeFileSync(join(dir, "index.ts"), "export const ok = 1;\n");
				if (extraFiles !== undefined) {
					for (const [rel, content] of Object.entries(extraFiles)) {
						writeFileSync(join(dir, rel), content);
					}
				}
				return dir;
			};
			const noopEsbuild = {
				build: async () => {
					throw new Error("should not invoke esbuild");
				},
			};

			// Extra require condition
			await assert.rejects(
				() =>
					build(
						noopEsbuild,
						makeRoot({
							".": {
								types: "./index.ts",
								import: "./dist/index.js",
								require: "./index.cjs",
							},
						}),
					),
				/unsupported export condition require/u,
			);

			// Duplicate entryName collision
			await assert.rejects(
				() =>
					build(
						noopEsbuild,
						makeRoot(
							{
								".": { types: "./index.ts", import: "./dist/index.js" },
								"./alt": { types: "./other.ts", import: "./dist/index.js" },
							},
							{ "other.ts": "export const alt = 2;\n" },
						),
					),
				/collides with \. on dist\/index\.js/u,
			);

			// Backslash in entryName
			await assert.rejects(
				() =>
					build(
						noopEsbuild,
						makeRoot({
							".": { types: "./index.ts", import: "./dist/sub\\index.js" },
						}),
					),
				/unsupported dist entry path/u,
			);

			// Source escaping root
			const parentDir = mkdtempSync(join(tmpdir(), "posthorse-build-escape-"));
			t.after(() => rmSync(parentDir, { recursive: true, force: true }));
			writeFileSync(join(parentDir, "outside.ts"), "export const escaped = 1;\n");
			const childDir = join(parentDir, "pkg");
			mkdirSync(childDir);
			writeFileSync(
				join(childDir, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./../outside.ts", import: "./dist/index.js" } },
				}),
			);
			await assert.rejects(() => build(noopEsbuild, childDir), /escapes package root/u);

			// Directory target
			const dirTargetRoot = makeRoot({
				".": { types: "./src", import: "./dist/index.js" },
			});
			mkdirSync(join(dirTargetRoot, "src"));
			await assert.rejects(() => build(noopEsbuild, dirTargetRoot), /must be a file/u);
		},
	);

	await t.test(
		"failed rollback preserves original swap error as cause with backup path, and concurrent ENOTEMPTY cleans orphaned backup",
		async () => {
			// Rollback failure preserves cause and backup path
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-rb-fail-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const next = 2;\n");
			mkdirSync(join(root, "dist"));
			writeFileSync(join(root, "dist/index.js"), "export const previous = true;\n");

			const esbuild = await import("esbuild");
			const originalSwapError = new Error("original swap failure");
			let renameCount = 0;
			let caught: unknown;
			try {
				await build(esbuild, root, async (oldPath, newPath) => {
					renameCount++;
					if (renameCount === 2) {
						throw originalSwapError;
					}
					if (renameCount === 3) {
						throw new Error("rollback EACCES");
					}
					await rename(oldPath, newPath);
				});
			} catch (error) {
				caught = error;
			}
			assert.ok(caught instanceof Error);
			assert.equal(caught.cause, originalSwapError);
			assert.match(caught.message, /original swap failure/u);
			assert.match(caught.message, /\.dist-previous-/u);
			assert.match(caught.message, /rollback EACCES/u);
			const backups = readdirSync(root).filter((n) => n.startsWith(".dist-previous-"));
			assert.equal(backups.length, 1);

			// Concurrent winner ENOTEMPTY cleans up backup and preserves winner dist
			const raceRoot = mkdtempSync(join(tmpdir(), "posthorse-build-race-"));
			t.after(() => rmSync(raceRoot, { recursive: true, force: true }));
			writeFileSync(
				join(raceRoot, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(raceRoot, "index.ts"), "export const loser = 1;\n");
			mkdirSync(join(raceRoot, "dist"));
			writeFileSync(join(raceRoot, "dist/index.js"), "export const old = 0;\n");

			let raceStep = 0;
			await assert.rejects(
				() =>
					build(esbuild, raceRoot, async (oldPath, newPath) => {
						raceStep++;
						if (raceStep === 2) {
							mkdirSync(join(raceRoot, "dist"), { recursive: true });
							writeFileSync(
								join(raceRoot, "dist/index.js"),
								"export const winner = 99;\n",
							);
							throw Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });
						}
						await rename(oldPath, newPath);
					}),
				/ENOTEMPTY/u,
			);
			assert.equal(
				readFileSync(join(raceRoot, "dist/index.js"), "utf8"),
				"export const winner = 99;\n",
			);
			assert.deepEqual(
				readdirSync(raceRoot).filter((n) => n.startsWith(".dist-")),
				[],
			);

			// Stale dead-pid .dist-previous-* is recovered when dist is missing
			const reclaimRoot = mkdtempSync(join(tmpdir(), "posthorse-build-reclaim-"));
			t.after(() => rmSync(reclaimRoot, { recursive: true, force: true }));
			writeFileSync(
				join(reclaimRoot, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(reclaimRoot, "index.ts"), "export const x = 1;\n");
			mkdirSync(join(reclaimRoot, ".dist-previous-99999999-1"));
			writeFileSync(
				join(reclaimRoot, ".dist-previous-99999999-1/index.js"),
				"export const recovered = true;\n",
			);
			mkdirSync(join(reclaimRoot, ".dist-staging-99999999-abc"));
			await assert.rejects(
				() =>
					build(
						{
							build: async () => {
								throw new Error("failing new build");
							},
						},
						reclaimRoot,
					),
				/failing new build/u,
			);
			assert.equal(
				readFileSync(join(reclaimRoot, "dist/index.js"), "utf8"),
				"export const recovered = true;\n",
			);
			assert.deepEqual(
				readdirSync(reclaimRoot).filter((n) => n.startsWith(".dist-")),
				[],
			);
		},
	);

	await t.test(
		"SIGTERM during swap restores previous dist AND cleans up .dist-staging-* without bypassing finally",
		{ skip: process.platform === "win32" },
		() => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-sigterm-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const next = 2;\n");
			mkdirSync(join(root, "dist"));
			writeFileSync(join(root, "dist/index.js"), "export const previous = true;\n");
			const result = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import { rename } from "node:fs/promises";
import { build } from ${JSON.stringify(pathToFileURL(join(repository, "scripts/build.mjs")).href)};
import * as esbuild from "esbuild";
let step = 0;
let hold;
try {
	await build(esbuild, ${JSON.stringify(root)}, async (oldPath, newPath) => {
		step++;
		if (step === 2) {
			process.kill(process.pid, "SIGTERM");
			await new Promise((resolve) => {
				hold = setTimeout(resolve, 5000);
			});
		}
		await rename(oldPath, newPath);
	});
} catch (error) {
	if (error && typeof error === "object" && "signal" in error && error.signal === "SIGTERM") {
		process.exitCode = 143;
	} else {
		throw error;
	}
} finally {
	clearTimeout(hold);
	await esbuild.stop();
}`,
				],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 143, result.stderr);
			assert.equal(
				readFileSync(join(root, "dist/index.js"), "utf8"),
				"export const previous = true;\n",
			);
			assert.deepEqual(
				readdirSync(root).filter((n) => n.startsWith(".dist-")),
				[],
			);
		},
	);

	await t.test(
		"SIGTERM right after synchronous outdir->backup rename is caught without default termination or missing dist",
		{ skip: process.platform === "win32" },
		() => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-sync-sigterm-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const nextBuild = 42;\n");
			mkdirSync(join(root, "dist"), { recursive: true });
			writeFileSync(join(root, "dist/index.js"), "export const previous = true;\n");

			const result = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import { renameSync } from "node:fs";
import * as esbuild from "esbuild";
import { build } from ${JSON.stringify(pathToFileURL(join(repository, "scripts/build.mjs")).href)};
let step = 0;
try {
	await build(esbuild, ${JSON.stringify(root)}, (oldPath, newPath) => {
		renameSync(oldPath, newPath);
		step++;
		if (step === 1) {
			process.kill(process.pid, "SIGTERM");
		}
	});
} catch (error) {
	if (error && typeof error === "object" && "signal" in error && error.signal === "SIGTERM") {
		process.exitCode = 143;
	} else {
		throw error;
	}
} finally {
	await esbuild.stop();
}`,
				],
				{ encoding: "utf8" },
			);
			assert.equal(result.signal, null, result.stderr);
			assert.equal(result.status, 143, result.stderr);
			assert.match(readFileSync(join(root, "dist/index.js"), "utf8"), /nextBuild\s*=\s*42/u);
			assert.deepEqual(
				readdirSync(root).filter((n) => n.startsWith(".dist-")),
				[],
			);
		},
	);

	await t.test(
		"fresh checkout (no prior dist) with SIGTERM during synchronous renameSync still exits 143 via BuildSignalError and prepare CLI catches it cleanly",
		{ skip: process.platform === "win32" },
		() => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-build-fresh-sigterm-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({
					exports: { ".": { types: "./index.ts", import: "./dist/index.js" } },
				}),
			);
			writeFileSync(join(root, "index.ts"), "export const freshBuild = 7;\n");

			const result = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import { renameSync } from "node:fs";
import * as esbuild from "esbuild";
import { build } from ${JSON.stringify(pathToFileURL(join(repository, "scripts/build.mjs")).href)};
import { runPrepareCli } from ${JSON.stringify(pathToFileURL(join(repository, "scripts/prepare.mjs")).href)};
try {
	await runPrepareCli(() =>
		build(esbuild, ${JSON.stringify(root)}, (oldPath, newPath) => {
			renameSync(oldPath, newPath);
			process.kill(process.pid, "SIGTERM");
		}),
	);
} finally {
	await esbuild.stop();
}`,
				],
				{ encoding: "utf8" },
			);
			assert.equal(result.signal, null, result.stderr);
			assert.equal(result.status, 143, result.stderr);
			assert.equal(result.stderr, "");
			assert.match(readFileSync(join(root, "dist/index.js"), "utf8"), /freshBuild\s*=\s*7/u);
			assert.deepEqual(
				readdirSync(root).filter((n) => n.startsWith(".dist-")),
				[],
			);
		},
	);
});

await test("prepare isolates npm_config_* env, validates npm_execpath and esbuild version, falls back on broken local compiler, and cleans up on SIGTERM", async (t) => {
	const pkg = readObject(join(repository, "package.json"));
	assert.ok(objectValue(pkg.devDependencies));
	const pinnedEsbuild = pkg.devDependencies.esbuild;
	assert.equal(typeof pinnedEsbuild, "string");

	await t.test(
		"overrides hostile flags, strips workspace/location/age env vars, verifies pinned version, and stops esbuild",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-prepare-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const argsLog = join(root, "args.json");
			const envLog = join(root, "env.json");
			const stopLog = join(root, "stop.json");
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({ name: "npm", version: "12.2.3", bin: { npm: "fake-npm.mjs" } }),
			);
			const fakeNpm = join(root, "fake-npm.mjs");
			writeFileSync(
				fakeNpm,
				`import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
	location: process.env.npm_config_location,
	workspaces: process.env.npm_config_workspaces,
	workspace: process.env.npm_config_workspace,
	before: process.env.npm_config_before,
	minReleaseAge: process.env.npm_config_min_release_age,
}));
const prefix = args[args.indexOf("--prefix") + 1];
const pkgDir = join(prefix, "node_modules", "esbuild");
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "esbuild", version: ${JSON.stringify(pinnedEsbuild)}, main: "index.cjs" }));
writeFileSync(
	join(pkgDir, "index.cjs"),
	"const fs = require('node:fs');\\n" +
	"const prefix = " + JSON.stringify(prefix) + ";\\n" +
	"exports.version = " + JSON.stringify(${JSON.stringify(pinnedEsbuild)}) + ";\\n" +
	"exports.build = async () => ({ errors: [], warnings: [] });\\n" +
	"exports.stop = async () => { fs.writeFileSync(" + JSON.stringify(${JSON.stringify(stopLog)}) + ", JSON.stringify({ prefix, existedAtStop: fs.existsSync(prefix) })); };\\n"
);
`,
			);
			await prepare({
				checkLocal: () => false,
				env: {
					...process.env,
					npm_execpath: fakeNpm,
					npm_config_global: "true",
					npm_config_location: "global",
					npm_config_workspaces: "true",
					npm_config_workspace: "foo",
					npm_config_before: "2020-01-01",
					npm_config_min_release_age: "9999",
					npm_config_dry_run: "true",
					npm_config_package_lock_only: "true",
				},
				runBuild: async (esbuild) => {
					await esbuild.build({});
				},
			});
			const capturedArgs: unknown = JSON.parse(readFileSync(argsLog, "utf8"));
			assert.ok(Array.isArray(capturedArgs));
			assert.ok(capturedArgs.includes("--global=false"));
			assert.ok(capturedArgs.includes("--location=project"));
			assert.ok(capturedArgs.includes("--workspaces=false"));
			assert.ok(capturedArgs.includes("--dry-run=false"));
			assert.ok(capturedArgs.includes("--package-lock-only=false"));

			const capturedEnv: unknown = JSON.parse(readFileSync(envLog, "utf8"));
			assert.deepEqual(capturedEnv, {});

			const stopState: unknown = JSON.parse(readFileSync(stopLog, "utf8"));
			assert.ok(objectValue(stopState));
			assert.equal(stopState.existedAtStop, true);
			assert.ok(typeof stopState.prefix === "string");
			assert.equal(existsSync(stopState.prefix), false);
		},
	);

	await t.test("rejects mismatched esbuild version from temp install", async () => {
		const root = mkdtempSync(join(tmpdir(), "posthorse-prepare-ver-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "npm", version: "12.2.3", bin: { npm: "fake-npm.mjs" } }),
		);
		const fakeNpm = join(root, "fake-npm.mjs");
		writeFileSync(
			fakeNpm,
			`import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const prefix = args[args.indexOf("--prefix") + 1];
const pkgDir = join(prefix, "node_modules", "esbuild");
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "esbuild", version: ${JSON.stringify(pinnedEsbuild)}, main: "index.cjs" }));
writeFileSync(join(pkgDir, "index.cjs"), "exports.version = '0.0.0'; exports.build = async () => ({ errors: [], warnings: [] });\\n");
`,
		);
		await assert.rejects(
			() =>
				prepare({
					checkLocal: () => false,
					env: { ...process.env, npm_execpath: fakeNpm },
					runBuild: async () => {},
				}),
			/Installed esbuild version mismatch: expected/u,
		);
	});

	await t.test(
		"validates local compiler, calls stop(), and falls back when local compiler is broken",
		async () => {
			let stopped = false;
			let built = false;
			await prepare({
				checkLocal: () => true,
				loadLocal: () => ({
					version: pinnedEsbuild,
					transform: async () => ({ code: "", map: "", warnings: [] }),
					build: async () => ({ errors: [], warnings: [] }),
					stop: async () => {
						stopped = true;
					},
				}),
				runBuild: async () => {
					built = true;
				},
			});
			assert.equal(built, true);
			assert.equal(stopped, true);

			// Broken local compiler falls back to temp install
			const root = mkdtempSync(join(tmpdir(), "posthorse-prepare-fallback-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({ name: "npm", version: "12.2.3", bin: { npm: "fake-npm.mjs" } }),
			);
			const fakeNpm = join(root, "fake-npm.mjs");
			writeFileSync(
				fakeNpm,
				`import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const prefix = args[args.indexOf("--prefix") + 1];
const pkgDir = join(prefix, "node_modules", "esbuild");
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "esbuild", version: ${JSON.stringify(pinnedEsbuild)}, main: "index.cjs" }));
writeFileSync(join(pkgDir, "index.cjs"), "exports.version = " + JSON.stringify(${JSON.stringify(pinnedEsbuild)}) + "; exports.build = async () => ({ errors: [], warnings: [] });\\n");
`,
			);
			let fallbackBuilt = false;
			await prepare({
				checkLocal: () => true,
				loadLocal: () => ({
					version: pinnedEsbuild,
					transform: async () => {
						throw new Error("missing @esbuild platform binary");
					},
					build: async () => ({ errors: [], warnings: [] }),
				}),
				env: { ...process.env, npm_execpath: fakeNpm },
				runBuild: async () => {
					fallbackBuilt = true;
				},
			});
			assert.equal(fallbackBuilt, true);
		},
	);

	await t.test(
		"validates npm_execpath and avoids shell:true on Windows paths with spaces",
		() => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-npm-resolve-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const cmdFile = join(root, "npm.cmd");
			writeFileSync(cmdFile, "@echo off\r\n");
			assert.equal(isValidNpmCli(cmdFile), false);

			const pnpmDir = join(root, "pnpm");
			mkdirSync(pnpmDir);
			writeFileSync(
				join(pnpmDir, "package.json"),
				JSON.stringify({ name: "pnpm", version: "9.0.0" }),
			);
			const pnpmCli = join(pnpmDir, "pnpm.cjs");
			writeFileSync(pnpmCli, "");
			assert.equal(isValidNpmCli(pnpmCli), false);

			// npm's own npx-cli.js must be rejected while bin.npm (npm-cli.js) is accepted.
			const npmDir = join(root, "npm-pkg");
			mkdirSync(join(npmDir, "bin"), { recursive: true });
			writeFileSync(
				join(npmDir, "package.json"),
				JSON.stringify({
					name: "npm",
					version: "12.2.3",
					bin: { npm: "bin/npm-cli.js", npx: "bin/npx-cli.js" },
				}),
			);
			const npmCli = join(npmDir, "bin", "npm-cli.js");
			const npxCli = join(npmDir, "bin", "npx-cli.js");
			writeFileSync(npmCli, "");
			writeFileSync(npxCli, "");
			assert.equal(isValidNpmCli(npmCli), true);
			assert.equal(isValidNpmCli(npxCli), false);

			const spacePrefix = "C:\\Users\\John Doe\\Temp\\posthorse-build-1";
			const winFallback = resolveNpmInvocation(
				["install", "--prefix", spacePrefix],
				{ npm_execpath: cmdFile, PATH: "", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
				"win32",
			);
			assert.equal(winFallback.command, "C:\\Windows\\System32\\cmd.exe");
			assert.equal(winFallback.windowsVerbatimArguments, true);
			assert.equal(winFallback.args[3]?.includes(`"${spacePrefix}"`), true);

			const sanitized = sanitizeNpmEnv({
				PATH: "/usr/bin",
				npm_config_location: "global",
				NPM_CONFIG_BEFORE: "2020-01-01",
				npm_config_workspaces: "true",
				npm_config_workspace: "a",
				npm_config_min_release_age: "30",
			});
			assert.deepEqual(sanitized, { PATH: "/usr/bin" });
		},
	);

	await t.test(
		"cleans up temp prefix and reaps child on SIGTERM",
		{ skip: process.platform === "win32" },
		() => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-prepare-sigterm-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const pidFile = join(root, "child.pid");
			const prefixFile = join(root, "prefix.txt");
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({ name: "npm", version: "12.2.3", bin: { npm: "fake-npm.mjs" } }),
			);
			const fakeNpm = join(root, "fake-npm.mjs");
			writeFileSync(
				fakeNpm,
				`import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
writeFileSync(${JSON.stringify(prefixFile)}, args[args.indexOf("--prefix") + 1]);
process.kill(process.ppid, "SIGTERM");
setTimeout(() => {}, 30_000);
`,
			);
			const result = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import { prepare } from ${JSON.stringify(pathToFileURL(join(repository, "scripts/prepare.mjs")).href)};
try {
	await prepare({ checkLocal: () => false });
} catch (error) {
	if (error && typeof error === "object" && "signal" in error && error.signal === "SIGTERM") {
		process.exitCode = 143;
	} else {
		throw error;
	}
}`,
				],
				{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
			);
			assert.equal(result.status, 143, result.stderr);
			const childPid = Number(readFileSync(pidFile, "utf8"));
			const prefix = readFileSync(prefixFile, "utf8");
			assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
			assert.equal(existsSync(prefix), false);
		},
	);

	await t.test(
		"reaps SIGTERM-ignoring install descendant even when npm leader exits immediately",
		{ skip: process.platform === "win32" },
		() => {
			const root = mkdtempSync(join(tmpdir(), "posthorse-prepare-group-reap-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const pidFile = join(root, "child.pid");
			const grandFile = join(root, "grand.pid");
			const prefixFile = join(root, "prefix.txt");
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({ name: "npm", version: "12.2.3", bin: { npm: "fake-npm.mjs" } }),
			);
			const fakeNpm = join(root, "fake-npm.mjs");
			writeFileSync(
				fakeNpm,
				`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
writeFileSync(${JSON.stringify(prefixFile)}, args[args.indexOf("--prefix") + 1]);
const grand = spawn(
	process.execPath,
	["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 30_000)"],
	{ stdio: ["ignore", "pipe", "ignore"] },
);
writeFileSync(${JSON.stringify(grandFile)}, String(grand.pid));
grand.stdout.once("data", () => {
	process.on("SIGTERM", () => {
		process.exit(143);
	});
	process.kill(process.ppid, "SIGTERM");
});
setTimeout(() => {}, 30_000);
`,
			);
			const result = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import { prepare, runPrepareCli } from ${JSON.stringify(pathToFileURL(join(repository, "scripts/prepare.mjs")).href)};
await runPrepareCli(() => prepare({ checkLocal: () => false }));`,
				],
				{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
			);
			assert.equal(result.signal, null, result.stderr);
			assert.equal(result.status, 143, result.stderr);
			assert.equal(result.stderr, "");
			const childPid = Number(readFileSync(pidFile, "utf8"));
			const grandPid = Number(readFileSync(grandFile, "utf8"));
			const prefix = readFileSync(prefixFile, "utf8");
			assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
			assert.throws(() => process.kill(grandPid, 0), { code: "ESRCH" });
			assert.equal(existsSync(prefix), false);
		},
	);
});

await test("verify stops early on SIGTERM/SIGKILL, forwards direct signals, and continues on normal non-zero gate exit", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-verify-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const logPath = join(root, "gates.log");
	const pidPath = join(root, "child.pid");
	const grandchildPath = join(root, "grandchild.pid");
	const fakeNpm = join(root, "fake-npm.mjs");
	writeFileSync(
		fakeNpm,
		`import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
const gate = process.argv[3];
appendFileSync(${JSON.stringify(logPath)}, gate + "\\n");
if (gate === "sigterm") {
	process.kill(process.pid, "SIGTERM");
} else if (gate === "sigkill") {
	process.kill(process.pid, "SIGKILL");
} else if (gate === "exit137") {
	process.exit(137);
} else if (gate === "kill-parent") {
	writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
	const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"]);
	writeFileSync(${JSON.stringify(grandchildPath)}, String(grand.pid));
	process.kill(process.ppid, "SIGTERM");
	setTimeout(() => {}, 30_000);
} else if (gate === "kill-parent-trap") {
	writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
	const grand = spawn(
		process.execPath,
		["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 30_000)"],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	writeFileSync(${JSON.stringify(grandchildPath)}, String(grand.pid));
	grand.stdout.once("data", () => {
		process.on("SIGTERM", () => {
			process.exit(143);
		});
		process.kill(process.ppid, "SIGTERM");
	});
	setTimeout(() => {}, 30_000);
} else if (gate === "fail") {
	process.exit(1);
}
`,
	);

	await t.test("continues remaining gates after normal exit 1", () => {
		writeFileSync(logPath, "");
		const result = spawnSync(
			process.execPath,
			[join(repository, "scripts/verify.ts"), "fail", "after"],
			{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
		);
		assert.equal(result.status, 1);
		assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), ["fail", "after"]);
	});

	await t.test(
		"stops immediately with exit 143 on SIGTERM",
		{ skip: process.platform === "win32" },
		() => {
			writeFileSync(logPath, "");
			const result = spawnSync(
				process.execPath,
				[join(repository, "scripts/verify.ts"), "sigterm", "after"],
				{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
			);
			assert.equal(result.status, 143);
			assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), ["sigterm"]);
		},
	);

	await t.test(
		"stops immediately with exit 137 on SIGKILL",
		{ skip: process.platform === "win32" },
		() => {
			writeFileSync(logPath, "");
			const result = spawnSync(
				process.execPath,
				[join(repository, "scripts/verify.ts"), "sigkill", "after"],
				{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
			);
			assert.equal(result.status, 137);
			assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), ["sigkill"]);
		},
	);

	await t.test(
		"aborts immediately when child forwards signal exit code 137",
		{ skip: process.platform === "win32" },
		() => {
			writeFileSync(logPath, "");
			const result = spawnSync(
				process.execPath,
				[join(repository, "scripts/verify.ts"), "exit137", "after"],
				{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
			);
			assert.equal(result.status, 137);
			assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), ["exit137"]);
		},
	);

	await t.test(
		"forwards direct SIGTERM to entire child process group without orphaning grandchildren",
		{ skip: process.platform === "win32" },
		() => {
			writeFileSync(logPath, "");
			const result = spawnSync(
				process.execPath,
				[join(repository, "scripts/verify.ts"), "kill-parent", "after"],
				{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
			);
			assert.equal(result.status, 143);
			const childPid = Number(readFileSync(pidPath, "utf8"));
			const grandPid = Number(readFileSync(grandchildPath, "utf8"));
			assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
			assert.throws(() => process.kill(grandPid, 0), { code: "ESRCH" });
			assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), ["kill-parent"]);
		},
	);

	await t.test(
		"escalates to SIGKILL for SIGTERM-trapping grandchildren even after the gate leader exits",
		{ skip: process.platform === "win32" },
		() => {
			writeFileSync(logPath, "");
			const result = spawnSync(
				process.execPath,
				[join(repository, "scripts/verify.ts"), "kill-parent-trap", "after"],
				{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
			);
			assert.equal(result.status, 143);
			const childPid = Number(readFileSync(pidPath, "utf8"));
			const grandPid = Number(readFileSync(grandchildPath, "utf8"));
			assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
			assert.throws(() => process.kill(grandPid, 0), { code: "ESRCH" });
			assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), [
				"kill-parent-trap",
			]);
		},
	);
});

await test("test runner rejects unowned, noncanonical test files, and extra CLI args", (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-orphan-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "test/static"), { recursive: true });
	writeFileSync(join(root, "test/static/ok.test.ts"), "export {};\n");
	writeFileSync(join(root, "test/orphan.test.ts"), "export {};\n");

	const unowned = spawnSync(process.execPath, [join(repository, "scripts/test.ts"), "static"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(unowned.signal, null);
	assert.equal(unowned.status, 1);
	assert.match(unowned.stderr, /Unowned test files.*test\/orphan\.test\.ts/u);

	rmSync(join(root, "test/orphan.test.ts"));
	writeFileSync(join(root, "test/static/hidden.spec.ts"), "export {};\n");
	const spec = spawnSync(process.execPath, [join(repository, "scripts/test.ts"), "static"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(spec.status, 1);
	assert.match(spec.stderr, /Noncanonical test files.*test\/static\/hidden\.spec\.ts/u);

	rmSync(join(root, "test/static/hidden.spec.ts"));
	writeFileSync(join(root, "test/orphan.test.mjs"), "export {};\n");
	const mjs = spawnSync(process.execPath, [join(repository, "scripts/test.ts"), "static"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(mjs.status, 1);
	assert.match(mjs.stderr, /Noncanonical test files.*test\/orphan\.test\.mjs/u);

	rmSync(join(root, "test/orphan.test.mjs"));
	const extra = spawnSync(
		process.execPath,
		[join(repository, "scripts/test.ts"), "static", "extra"],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(extra.status, 1);
	assert.match(extra.stderr, /Unexpected extra arguments: extra/u);

	// { todo: true } failing tests must exit 0 matching native node --test.
	symlinkSync(join(repository, "test/pi-loader.ts"), join(root, "test/pi-loader.ts"));
	writeFileSync(
		join(root, "test/static/ok.test.ts"),
		'import { test } from "node:test";\ntest("planned failure", { todo: true }, () => { throw new Error("todo"); });\n',
	);
	const todoRun = spawnSync(process.execPath, [join(repository, "scripts/test.ts"), "static"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(todoRun.status, 0, todoRun.stderr);
});

await test("isMainModule handles missing argv and symlinks, and no CLI script relies on bare import.meta.main", (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-main-mod-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const target = join(root, "entry.mjs");
	const link = join(root, "link.mjs");
	writeFileSync(target, "export {};\n");
	const url = pathToFileURL(target).href;

	assert.equal(isMainModule(url, undefined), false);
	assert.equal(isMainModule(url, ""), false);
	assert.equal(isMainModule(url, target), true);
	if (process.platform !== "win32") {
		symlinkSync(target, link);
		assert.equal(isMainModule(url, link), true);
	}

	for (const file of readdirSync(join(repository, "scripts"))) {
		if (!/\.(?:mjs|ts)$/u.test(file)) {
			continue;
		}
		const content = readFileSync(join(repository, "scripts", file), "utf8");
		assert.doesNotMatch(
			content,
			/\bif\s*\(\s*import\.meta\.main\b/u,
			`scripts/${file} must use isMainModule() instead of import.meta.main`,
		);
	}
});

await test("release-quality-controls.sh passes --no-ext-diff on every git diff invocation", () => {
	const script = readFileSync(join(repository, "scripts/release-quality-controls.sh"), "utf8");
	const diffCalls = script.match(/\bgit diff\b[^\n]*/gu) ?? [];
	assert.ok(diffCalls.length >= 4);
	for (const call of diffCalls) {
		assert.match(call, /--no-ext-diff/u, call);
	}
});
