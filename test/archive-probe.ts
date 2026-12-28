/** Run from sqlite-archive.test.ts in a fresh process with an isolated Pi directory. */
import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";

const [, , dir, cwd, query, currentFile] = process.argv;
assert.ok(dir !== undefined && cwd !== undefined && query !== undefined);
const scope = { dir, cwd, currentFile };
const list = mock.method(fs, "readdir");
const open = fs.open.bind(fs);
let spawns = 0;
let discoveryOpens = 0;
mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
	// After the first ripgrep attempt a host without rg opens eligible files for streaming.
	if (spawns === 0 && String(args[0]).endsWith(".jsonl")) {
		discoveryOpens++;
	}
	return open(...args);
});
syncBuiltinESMExports();

const { historyMatches } = await import("../src/history-search.ts");
subscribe("child_process", () => {
	spawns++;
});
const source = {
	launchScope: scope,
	agentDir: () => cwd,
	projectScope: () => scope,
	projection: () => [],
	branch: () => [],
	entry: () => undefined,
};
const result = await historyMatches(
	source,
	{ op: "search", all: true, query },
	undefined,
	(message) => {
		throw new Error(message);
	},
);
console.log(
	JSON.stringify({
		spawns,
		listings: list.mock.callCount(),
		discoveryOpens,
		result,
	}),
);
