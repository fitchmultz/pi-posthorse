import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../src/core-contracts.ts";
import { readObject } from "./quality-settings.ts";

const [fork, tarball] = process.argv.slice(2);
const npm = process.env["npm_execpath"];
assert.ok(
	fork !== undefined && tarball !== undefined && process.argv.length === 4 && npm !== undefined,
	"npm run check:consumer -- <verified fork directory> <Posthorse.tgz>",
);

// The qualifier verified this fork's tarballs, lock, and file: overrides. Install
// the same peers in a clean consumer, outside the source tree and its tsconfig.
using consumer = mkdtempDisposableSync(join(tmpdir(), "posthorse-consumer-"));
const cwd = consumer.path;
cpSync(fork, cwd, { recursive: true });
const file = join(cwd, "package.json");
const host = readObject(file);
const overrides = host["overrides"];
const manifest = readObject("package.json");
const peers = manifest["peerDependencies"];
const dev = manifest["devDependencies"];
assert.ok(isRecord(overrides) && isRecord(peers) && isRecord(dev));
const dependencies: Record<string, string> = { "pi-posthorse": "file:./posthorse.tgz" };
for (const name of [...Object.keys(peers), "@types/node", "typescript"]) {
	// Roam is only in full SDK packs; public CLI packs don't include the app.
	const registry = !name.startsWith("@earendil-works/pi-") || name === "@earendil-works/pi-roam";
	const version: unknown = overrides[name] ?? (registry ? dev[name] : undefined);
	assert.ok(typeof version === "string", `Missing consumer dependency: ${name}`);
	dependencies[name] = version;
}
copyFileSync(tarball, join(cwd, "posthorse.tgz"));
copyFileSync("test/packed-consumer.mts", join(cwd, "consumer.mts"));
writeFileSync(file, JSON.stringify({ private: true, dependencies, overrides }));
execFileSync(process.execPath, [npm, "install", "--ignore-scripts", "--no-audit", "--no-fund"], {
	cwd,
	stdio: "inherit",
});
execFileSync(
	process.execPath,
	[
		"node_modules/typescript/bin/tsc",
		"--ignoreConfig",
		"--noEmit",
		"--module",
		"NodeNext",
		"--target",
		"ES2025",
		"--lib",
		"ES2025,ESNext.Disposable,DOM,DOM.Iterable",
		"--types",
		"node",
		"--strict",
		"--exactOptionalPropertyTypes",
		"--skipLibCheck",
		"false",
		"--verbatimModuleSyntax",
		"--allowImportingTsExtensions",
		"consumer.mts",
	],
	{ cwd, stdio: "inherit" },
);
console.log("Strict consumer passed: pi-posthorse, pi-posthorse/contract, pi-posthorse/durable.");
