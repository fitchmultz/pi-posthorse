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
import { fileURLToPath } from "node:url";
import { build } from "../../scripts/build.mjs";
import { prepare } from "../../scripts/prepare.mjs";
import { readObject } from "../../scripts/quality-settings.ts";
import { isRecord } from "../../src/core-contracts.ts";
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
					PATH: [root, process.env["PATH"]].join(delimiter),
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

await test("the actual verify command rejects a different invoking npm before any child gate", async () => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-toolchain-"));
	try {
		const pkg = readObject(join(repository, "package.json"));
		assert.ok(isRecord(pkg["scripts"]));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				...pkg,
				packageManager: "npm@0.0.0",
				scripts: {
					...pkg["scripts"],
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
});

await test("prepare overrides hostile npm_config_* flags and stops esbuild before removing temp prefix", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-prepare-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const argsLog = join(root, "args.json");
	const stopLog = join(root, "stop.json");
	const fakeNpm = join(root, "fake-npm.mjs");
	writeFileSync(
		fakeNpm,
		`import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
const prefix = args[args.indexOf("--prefix") + 1];
const pkgDir = join(prefix, "node_modules", "esbuild");
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "esbuild", main: "index.cjs" }));
writeFileSync(
	join(pkgDir, "index.cjs"),
	"const fs = require('node:fs');\\n" +
	"const prefix = " + JSON.stringify(prefix) + ";\\n" +
	"exports.build = async () => ({ errors: [], warnings: [] });\\n" +
	"exports.stop = async () => { fs.writeFileSync(" + JSON.stringify(${JSON.stringify(stopLog)}) + ", JSON.stringify({ prefix, existedAtStop: fs.existsSync(prefix) })); };\\n"
);
`,
	);
	const savedEnv = {
		npm_execpath: process.env["npm_execpath"],
		npm_config_global: process.env["npm_config_global"],
		npm_config_dry_run: process.env["npm_config_dry_run"],
		npm_config_package_lock_only: process.env["npm_config_package_lock_only"],
	};
	process.env["npm_execpath"] = fakeNpm;
	process.env["npm_config_global"] = "true";
	process.env["npm_config_dry_run"] = "true";
	process.env["npm_config_package_lock_only"] = "true";
	try {
		await prepare({
			checkLocal: () => false,
			runBuild: async (esbuild) => {
				await esbuild.build({});
			},
		});
	} finally {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
	const capturedArgs: unknown = JSON.parse(readFileSync(argsLog, "utf8"));
	assert.ok(Array.isArray(capturedArgs));
	assert.ok(capturedArgs.includes("--global=false"));
	assert.ok(capturedArgs.includes("--dry-run=false"));
	assert.ok(capturedArgs.includes("--package-lock-only=false"));

	const stopState: unknown = JSON.parse(readFileSync(stopLog, "utf8"));
	assert.ok(isRecord(stopState));
	assert.equal(stopState["existedAtStop"], true);
	assert.ok(typeof stopState["prefix"] === "string");
	assert.equal(existsSync(stopState["prefix"]), false);
});

await test("verify stops early on SIGTERM and continues on normal non-zero gate exit", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-verify-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const logPath = join(root, "gates.log");
	const fakeNpm = join(root, "fake-npm.mjs");
	writeFileSync(
		fakeNpm,
		`import { appendFileSync } from "node:fs";
const gate = process.argv[3];
appendFileSync(${JSON.stringify(logPath)}, gate + "\\n");
if (gate === "sigterm") {
	process.kill(process.pid, "SIGTERM");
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
});

await test("test runner rejects unowned test files outside test/{static,quality,runtime,native}/", (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-orphan-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "test/static"), { recursive: true });
	writeFileSync(join(root, "test/static/ok.test.ts"), "export {};\n");
	writeFileSync(join(root, "test/orphan.test.ts"), "export {};\n");

	const result = spawnSync(process.execPath, [join(repository, "scripts/test.ts"), "static"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(result.signal, null);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Unowned test files.*test\/orphan\.test\.ts/u);
});

await test("release-quality-controls.sh passes --no-ext-diff on every git diff invocation", () => {
	const script = readFileSync(join(repository, "scripts/release-quality-controls.sh"), "utf8");
	const diffCalls = script.match(/\bgit diff\b[^\n]*/gu) ?? [];
	assert.ok(diffCalls.length >= 4);
	for (const call of diffCalls) {
		assert.match(call, /--no-ext-diff/u, call);
	}
});
