/** Run from sqlite-archive.test.ts in a fresh process with an isolated Pi directory. */
import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";

const [, , dir, cwd, query] = process.argv;
assert.ok(dir !== undefined && cwd !== undefined && query !== undefined);
const scope = { dir, cwd };
const list = mock.method(fs, "readdir");
const open = fs.open.bind(fs);
const starts: Array<number | undefined> = [];
let opens = 0;
mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
	const handle = await open(...args);
	if (String(args[0]).endsWith(".jsonl")) {
		opens++;
		const stream = handle.createReadStream.bind(handle);
		mock.method(
			handle,
			"createReadStream",
			(...params: Parameters<typeof handle.createReadStream>) => {
				starts.push(params[0]?.start);
				return stream(...params);
			},
		);
	}
	return handle;
});
syncBuiltinESMExports();

const { historyMatches } = await import("../src/history-search.ts");
let spawns = 0;
subscribe("child_process", () => {
	spawns++;
});
const source = {
	launchScope: scope,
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
		opens,
		starts,
		result,
	}),
);
