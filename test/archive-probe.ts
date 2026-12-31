/** Measures SQLite archive discovery in a fresh process with an isolated Pi directory. */
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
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

const onSpawn = () => {
	spawns++;
};
subscribe("child_process", onSpawn);
const source = {
	launchScope: scope,
	agentDir: () => cwd,
	projectScope: () => scope,
	projection: () => [],
	branch: () => [],
	entry: () => undefined,
};
try {
	const { historyMatches } = await import("../src/history-search.ts");
	const result = await historyMatches(
		source,
		{ op: "search", all: true, query },
		undefined,
		(message) => {
			throw new Error(message);
		},
	);
	console.log(
		JSON.stringify({ spawns, listings: list.mock.callCount(), discoveryOpens, result }),
	);
} finally {
	unsubscribe("child_process", onSpawn);
	mock.restoreAll();
	syncBuiltinESMExports();
}
