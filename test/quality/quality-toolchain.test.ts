import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "../../scripts/build.mjs";
import { prepare } from "../../scripts/prepare.mjs";
import { readObject } from "../../scripts/quality-settings.ts";
import { verifyNodeVersion } from "../../scripts/toolchain-policy.ts";
import { isRecord } from "../../src/core-contracts.ts";
import { repository, runCli } from "../quality-support.ts";

function buildFixture(
	exports: Readonly<Record<string, unknown>>,
	files: Readonly<Record<string, string>> = {},
) {
	const dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-build-"));
	try {
		writeFileSync(join(dir.path, "package.json"), JSON.stringify({ exports }));
		writeFileSync(join(dir.path, "index.ts"), "export const ok = 1;\n");
		for (const [file, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir.path, file)), { recursive: true });
			writeFileSync(join(dir.path, file), text);
		}
		return dir;
	} catch (error) {
		dir.remove();
		throw error;
	}
}

for (const [signal, status] of [
	["INT", 130],
	["TERM", 143],
] as const) {
	await test(
		`release controls reap npm and keep only explicit evidence on ${signal}`,
		{ skip: process.platform === "win32" },
		() => {
			using root = mkdtempDisposableSync(join(tmpdir(), "posthorse-controls-"));
			const evidence = signal === "TERM" ? join(root.path, "explicit") : "";
			writeFileSync(
				join(root.path, "npm"),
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
					PATH: [root.path, process.env["PATH"]].join(delimiter),
					RUNNER_TEMP: root.path,
					PI_RELEASE_QUALITY_EVIDENCE: evidence,
				},
			});
			assert.equal(result.status, status, result.stderr);
			const pid = Number(readFileSync(join(root.path, "pid"), "utf8"));
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			assert.deepEqual(
				readdirSync(root.path).toSorted(),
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
	using root = mkdtempDisposableSync(join(tmpdir(), "posthorse-toolchain-"));
	const pkg = readObject(join(repository, "package.json"));
	assert.ok(isRecord(pkg["scripts"]));
	writeFileSync(
		join(root.path, "package.json"),
		JSON.stringify({
			...pkg,
			packageManager: "npm@0.0.0",
			scripts: {
				...pkg["scripts"],
				"quality:policy": `node -e "require('node:fs').writeFileSync('child-ran', 'yes')"`,
			},
		}),
	);
	symlinkSync(join(repository, "scripts"), join(root.path, "scripts"), "junction");
	const result = await runCli("npm", ["run", "verify"], root.path);
	assert.equal(result.signal, null);
	assert.equal(existsSync(join(root.path, "child-ran")), false);
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/Toolchain policy: package\.json packageManager requires npm@0\.0\.0, but the invoking CLI is npm@\d+\.\d+\.\d+/u,
	);
});

await test("the loader accepts the installed graph and rejects a foreign SDK before execution", () => {
	using root = mkdtempDisposableSync(join(tmpdir(), "posthorse-sdk-identity-"));
	const installed = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const foreign = join(root.path, "foreign.js");
	writeFileSync(foreign, "export const foreign = true;\n");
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
});

await test("toolchain policy enforces Node >=26.13.1 (<27) and rejects missing or broken npm_execpath", () => {
	for (const version of ["26.13.0", "26.13.1-rc.1", "25.99.0", "27.0.0"]) {
		assert.throws(() => verifyNodeVersion(version), /requires Node >=26\.13\.1/u, version);
	}
	for (const version of ["26.13.1", "26.15.1"]) {
		assert.doesNotThrow(() => verifyNodeVersion(version), version);
	}

	const missingNpm = join(tmpdir(), "posthorse-nonexistent-npm", "bin", "npm-cli.js");
	for (const [execpath, expected] of [
		["", /npm provenance is missing; invoke acceptance with npm run verify/u],
		[missingNpm, /Toolchain policy: cannot resolve the invoking npm package from/u],
	] as const) {
		const result = spawnSync(
			process.execPath,
			[join(repository, "scripts/toolchain-policy.ts"), repository],
			{ encoding: "utf8", env: { ...process.env, npm_execpath: execpath } },
		);
		assert.equal(result.signal, null);
		assert.equal(result.status, 1);
		assert.match(result.stderr, expected);
		assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/u);
	}
});

await test("build validates exports before esbuild, preserves dist atomically, and keeps umask mode", async (t) => {
	const singleExport = { ".": { types: "./index.ts", import: "./dist/index.js" } };

	for (const [label, exports, files, pattern] of [
		[
			"missing exported source entry",
			{
				...singleExport,
				"./durable": { types: "./src/durable/index.ts", import: "./dist/durable.js" },
			},
			{ "dist/index.js": "export const previous = true;\n" },
			/Export \.\/durable requires missing source entry \.\/src\/durable\/index\.ts/u,
		],
		[
			"nested dist entry path",
			{
				...singleExport,
				"./durable": {
					types: "./src/durable/index.ts",
					import: "./dist/durable/index.js",
				},
			},
			{ "src/durable/index.ts": "export const durable = 1;\n" },
			/unsupported dist entry path/u,
		],
		[
			"unsupported dist export condition",
			{
				...singleExport,
				"./contract": { types: "./src/peer-contract.ts", default: "./dist/contract.js" },
			},
			{ "src/peer-contract.ts": "export const contract = 1;\n" },
			/Export \.\/contract uses unsupported dist export condition default/u,
		],
	] as const) {
		await t.test(label, async () => {
			using root = buildFixture(exports, files);
			await assert.rejects(
				() =>
					build(
						{
							build: async () => {
								throw new Error("should not invoke esbuild");
							},
						},
						root.path,
					),
				pattern,
			);
			if ("dist/index.js" in files) {
				assert.equal(
					readFileSync(join(root.path, "dist/index.js"), "utf8"),
					files["dist/index.js"],
				);
			}
		});
	}

	await t.test(
		"failed esbuild preserves dist/index.js with zero leftover staging dir",
		async () => {
			using root = buildFixture(singleExport, {
				"dist/index.js": "export const previous = true;\n",
			});
			await assert.rejects(
				() =>
					build(
						{
							build: async () => {
								throw new Error("simulated esbuild failure");
							},
						},
						root.path,
					),
				/simulated esbuild failure/u,
			);
			assert.equal(
				readFileSync(join(root.path, "dist/index.js"), "utf8"),
				"export const previous = true;\n",
			);
			assert.deepEqual(
				readdirSync(root.path).filter((name) => name.startsWith(".dist-")),
				[],
			);
		},
	);

	await t.test("swap rollback restores dist/index.js when the second rename fails", async () => {
		using root = buildFixture(singleExport, {
			"index.ts": "export const next = 2;\n",
			"dist/index.js": "export const previous = true;\n",
		});
		const esbuild = await import("esbuild");
		let renameCount = 0;
		await assert.rejects(
			() =>
				build(esbuild, root.path, async (oldPath, newPath) => {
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
			readFileSync(join(root.path, "dist/index.js"), "utf8"),
			"export const previous = true;\n",
		);
		assert.deepEqual(
			readdirSync(root.path).filter((name) => name.startsWith(".dist-")),
			[],
		);
	});

	await t.test(
		"swapped dist inherits normal umask permissions instead of mkdtemp 0700 mode",
		{ skip: process.platform === "win32" },
		async () => {
			using root = buildFixture(singleExport);
			const referenceDir = join(root.path, "umask-reference");
			mkdirSync(referenceDir);
			const expectedMode = statSync(referenceDir).mode & 0o777;

			await build(await import("esbuild"), root.path);
			const distMode = statSync(join(root.path, "dist")).mode & 0o777;
			assert.equal(distMode, expectedMode);
			if ((expectedMode & 0o077) !== 0) {
				assert.notEqual(distMode, 0o700);
			}
			assert.deepEqual(
				readdirSync(root.path).filter((name) => name.startsWith(".dist-")),
				[],
			);
		},
	);
});

await test("prepare overrides hostile npm_config_* flags and stops esbuild before removing temp prefix", async () => {
	using root = mkdtempDisposableSync(join(tmpdir(), "posthorse-prepare-"));
	const argsLog = join(root.path, "args.json");
	const stopLog = join(root.path, "stop.json");
	const fakeNpm = join(root.path, "fake-npm.mjs");
	writeFileSync(
		fakeNpm,
		`import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
const prefix = process.cwd();
assert.deepEqual(readFileSync("package-lock.json"), readFileSync(${JSON.stringify(join(repository, "package-lock.json"))}));
const { devDependencies } = JSON.parse(readFileSync(${JSON.stringify(join(repository, "package.json"))}, "utf8"));
assert.deepEqual(JSON.parse(readFileSync("package.json", "utf8")).dependencies, { esbuild: devDependencies.esbuild });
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
	assert.equal(capturedArgs[0], "ci");
	for (const flag of [
		"--package-lock=true",
		"--ignore-scripts",
		"--global=false",
		"--dry-run=false",
		"--package-lock-only=false",
	]) {
		assert.ok(capturedArgs.includes(flag), flag);
	}

	const stopState: unknown = JSON.parse(readFileSync(stopLog, "utf8"));
	assert.ok(isRecord(stopState));
	assert.equal(stopState["existedAtStop"], true);
	assert.ok(typeof stopState["prefix"] === "string");
	assert.equal(existsSync(stopState["prefix"]), false);
});

await test("verify stops early on SIGTERM and continues on normal non-zero gate exit", async (t) => {
	const runVerify = (gates: readonly string[]) => {
		using root = mkdtempDisposableSync(join(tmpdir(), "posthorse-verify-"));
		const logPath = join(root.path, "gates.log");
		const fakeNpm = join(root.path, "fake-npm.mjs");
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
		const result = spawnSync(
			process.execPath,
			[join(repository, "scripts/verify.ts"), ...gates],
			{ encoding: "utf8", env: { ...process.env, npm_execpath: fakeNpm } },
		);
		return { status: result.status, ran: readFileSync(logPath, "utf8").trim().split("\n") };
	};

	await t.test("continues remaining gates after normal exit 1", () => {
		assert.deepEqual(runVerify(["fail", "after"]), { status: 1, ran: ["fail", "after"] });
	});

	await t.test(
		"stops immediately with exit 143 on SIGTERM",
		{ skip: process.platform === "win32" },
		() => {
			assert.deepEqual(runVerify(["sigterm", "after"]), { status: 143, ran: ["sigterm"] });
		},
	);
});

await test("test runner rejects unowned test files outside test/{static,quality,runtime,native}/", () => {
	using root = mkdtempDisposableSync(join(tmpdir(), "posthorse-orphan-test-"));
	mkdirSync(join(root.path, "test/static"), { recursive: true });
	writeFileSync(join(root.path, "test/static/ok.test.ts"), "export {};\n");
	writeFileSync(join(root.path, "test/orphan.test.ts"), "export {};\n");

	const result = spawnSync(process.execPath, [join(repository, "scripts/test.ts"), "static"], {
		cwd: root.path,
		encoding: "utf8",
	});
	assert.equal(result.signal, null);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Unowned test files.*test\/orphan\.test\.ts/u);
});

await test("release-quality-controls.sh passes --no-ext-diff on every git diff invocation", () => {
	const script = readFileSync(join(repository, "scripts/release-quality-controls.sh"), "utf8");
	const diffCalls = script.match(/\bgit diff\b[^\n]*/gu) ?? [];
	assert.ok(diffCalls.length > 0);
	for (const call of diffCalls) {
		assert.match(call, /--no-ext-diff/u, call);
	}
});
