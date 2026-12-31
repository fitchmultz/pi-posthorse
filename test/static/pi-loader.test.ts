import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sdkEntry, versionAtLeast } from "../pi-loader.ts";

const LOADER_PATH = fileURLToPath(new URL("../pi-loader.ts", import.meta.url));
const INSTALLED_PACKAGE_DIR = realpathSync(fileURLToPath(new URL("..", sdkEntry)));
const INSTALLED_MANIFEST: unknown = JSON.parse(
	readFileSync(new URL("../package.json", sdkEntry), "utf8"),
);
assert.ok(
	typeof INSTALLED_MANIFEST === "object" &&
		INSTALLED_MANIFEST !== null &&
		"version" in INSTALLED_MANIFEST &&
		typeof INSTALLED_MANIFEST.version === "string",
);
const INSTALLED_VERSION = INSTALLED_MANIFEST.version;

function runLoaderSubprocess(overrides: Readonly<Record<string, string | undefined>>) {
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env["PI_HOST_INDEX"];
	delete env["PI_COMPAT_EXPECTED_PACKAGE_DIR"];
	delete env["PI_COMPAT_EXPECTED_VERSION"];
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) {
			delete env[key];
		} else {
			env[key] = value;
		}
	}
	return spawnSync(process.execPath, ["--import", LOADER_PATH, "-e", ""], {
		env,
		encoding: "utf8",
	});
}

await test("the Pi compatibility floor compares stable versions and rejects malformed manifests", () => {
	for (const [version, accepted] of [
		["1.12.0", true],
		["1.12.1-rc.1", true],
		["1.13.0", true],
		["2.0.0", true],
		["1.11.9", false],
		["1.12.0-rc.1", false],
		["1.12.0-alpha.1+build.9", false],
		["v1.12.0+build.42", true],
	] as const) {
		assert.equal(versionAtLeast(version, 1, 12, 0), accepted, version);
	}
	assert.equal(versionAtLeast("1.12.0", 1, 12, 1), false);
	assert.equal(versionAtLeast("0.99.99", 1, 0, 0), false);

	for (const invalid of [
		"1.12",
		"1.12.0.1",
		"01.12.0",
		"1.02.0",
		"1.12.00",
		"1.12.0-",
		"1.12.0+",
		"1.13.0-rc..1",
		"1.13.0-01",
		"1.12.0+foo..bar",
		"vv1.12.0",
		" 1.12.0",
		"1.12.0 ",
	]) {
		assert.equal(versionAtLeast(invalid, 0, 0, 0), false, JSON.stringify(invalid));
	}
});

await test("pi-loader accepts matching package dir and version and rejects mismatches", () => {
	const matching = runLoaderSubprocess({
		PI_COMPAT_EXPECTED_PACKAGE_DIR: INSTALLED_PACKAGE_DIR,
		PI_COMPAT_EXPECTED_VERSION: INSTALLED_VERSION,
	});
	assert.equal(matching.status, 0, matching.stderr);
	const output: unknown = JSON.parse(matching.stdout.trim());
	assert.ok(
		typeof output === "object" &&
			output !== null &&
			"version" in output &&
			"packageDir" in output &&
			typeof output.packageDir === "string",
	);
	assert.equal(output.version, INSTALLED_VERSION);
	assert.equal(realpathSync(output.packageDir), INSTALLED_PACKAGE_DIR);

	const wrongVersion = runLoaderSubprocess({
		PI_COMPAT_EXPECTED_VERSION: "0.0.0-mismatch",
	});
	assert.notEqual(wrongVersion.status, 0);
	assert.match(wrongVersion.stderr, /AssertionError/u);

	using wrongDir = mkdtempDisposableSync(join(tmpdir(), "posthorse-loader-wrong-dir-"));
	const mismatchedDir = runLoaderSubprocess({
		PI_COMPAT_EXPECTED_PACKAGE_DIR: wrongDir.path,
	});
	assert.notEqual(mismatchedDir.status, 0);
	assert.match(mismatchedDir.stderr, /AssertionError/u);
});
