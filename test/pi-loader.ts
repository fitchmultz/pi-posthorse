import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Runtime imports and the compiler must resolve the same installed SDK/types graph.
export const sdkEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const packageDir = fileURLToPath(new URL("..", sdkEntry));
const manifest: unknown = JSON.parse(readFileSync(new URL("../package.json", sdkEntry), "utf8"));
assert.ok(typeof manifest === "object" && manifest !== null && "version" in manifest);
const { version } = manifest;
assert.ok(typeof version === "string");
export function versionAtLeast(
	value: string,
	major: number,
	minor: number,
	patch: number,
): boolean {
	const [actualMajor = 0, actualMinor = 0, actualPatch = 0] = value.split(".").map(Number);
	if (actualMajor !== major) {
		return actualMajor > major;
	}
	return actualMinor !== minor ? actualMinor > minor : actualPatch >= patch;
}
export const peerSkipReason = versionAtLeast(version, 1, 12, 0)
	? undefined
	: `Durable and Roam tests require Pi >= 1.12.0 (running ${version}).`;
const { PI_HOST_INDEX, PI_COMPAT_EXPECTED_PACKAGE_DIR, PI_COMPAT_EXPECTED_VERSION } = process.env;
if (PI_HOST_INDEX !== undefined && PI_HOST_INDEX !== "") {
	assert.equal(
		realpathSync(PI_HOST_INDEX),
		realpathSync(fileURLToPath(sdkEntry)),
		"PI_HOST_INDEX must select the installed SDK/types graph",
	);
}
if (PI_COMPAT_EXPECTED_PACKAGE_DIR !== undefined && PI_COMPAT_EXPECTED_PACKAGE_DIR !== "") {
	assert.equal(realpathSync(packageDir), realpathSync(PI_COMPAT_EXPECTED_PACKAGE_DIR));
}
if (PI_COMPAT_EXPECTED_VERSION !== undefined && PI_COMPAT_EXPECTED_VERSION !== "") {
	assert.equal(version, PI_COMPAT_EXPECTED_VERSION);
}
console.log(
	JSON.stringify({
		host: process.env.PI_COMPAT_HOST ?? "local",
		version,
		sdk: sdkEntry,
		packageDir,
	}),
);
