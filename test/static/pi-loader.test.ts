import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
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

await test("versionAtLeast handles semver core versions, prereleases, build metadata, v prefix, and invalid strings", () => {
	assert.equal(versionAtLeast("1.12.0", 1, 12, 0), true);
	assert.equal(versionAtLeast("1.12.1", 1, 12, 0), true);
	assert.equal(versionAtLeast("1.13.0", 1, 12, 0), true);
	assert.equal(versionAtLeast("2.0.0", 1, 12, 0), true);
	assert.equal(versionAtLeast("1.11.9", 1, 12, 0), false);
	assert.equal(versionAtLeast("1.12.0", 1, 12, 1), false);
	assert.equal(versionAtLeast("0.99.99", 1, 0, 0), false);

	// Prereleases on an equal core version are lower than the matching stable release,
	// while prereleases on a higher core version satisfy the lower floor.
	assert.equal(versionAtLeast("1.12.0-rc.1", 1, 12, 0), false);
	assert.equal(versionAtLeast("1.12.0-alpha.1+build.9", 1, 12, 0), false);
	assert.equal(versionAtLeast("1.12.1-beta.1", 1, 12, 0), true);
	assert.equal(versionAtLeast("1.12.1-beta.1+build.4", 1, 12, 0), true);
	assert.equal(versionAtLeast("1.13.0-rc.1", 1, 12, 0), true);
	assert.equal(versionAtLeast("2.0.0-alpha.1", 1, 12, 0), true);

	// Build metadata equals its core version and an optional v prefix is accepted.
	assert.equal(versionAtLeast("1.12.0+build.42", 1, 12, 0), true);
	assert.equal(versionAtLeast("v1.12.0", 1, 12, 0), true);
	assert.equal(versionAtLeast("v1.12.0+exp.sha.5114f85", 1, 12, 0), true);
	assert.equal(versionAtLeast("v1.12.0-rc.1", 1, 12, 0), false);
	assert.equal(versionAtLeast("v1.12.1-rc.1", 1, 12, 0), true);

	// Invalid version strings return false rather than silently coercing to NaN or 0.
	for (const invalid of [
		"",
		"1.12",
		"1.12.0.1",
		"01.12.0",
		"1.02.0",
		"1.12.00",
		"1.12.0-",
		"1.12.0+",
		"1.13.0-rc..1",
		"1.13.0-.1",
		"1.13.0-rc.",
		"1.13.0-01",
		"1.12.0+foo..bar",
		"1.12.0+.foo",
		"1.12.0+foo.",
		"not-a-version",
		"vv1.12.0",
		" 1.12.0",
		"1.12.0 ",
	]) {
		assert.equal(
			versionAtLeast(invalid, 0, 0, 0),
			false,
			`Expected ${JSON.stringify(invalid)} to fail`,
		);
	}
});

await test("pi-loader accepts matching package dir and version and rejects mismatches", (t) => {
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

	const wrongDir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-loader-wrong-dir-")));
	t.after(() => rmSync(wrongDir, { recursive: true, force: true }));
	const mismatchedDir = runLoaderSubprocess({
		PI_COMPAT_EXPECTED_PACKAGE_DIR: wrongDir,
	});
	assert.notEqual(mismatchedDir.status, 0);
	assert.match(mismatchedDir.stderr, /AssertionError/u);
});
