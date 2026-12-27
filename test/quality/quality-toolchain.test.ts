import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { objectValue, readObject } from "../../scripts/quality-settings.ts";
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
			}
		},
	);
}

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
