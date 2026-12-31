import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { closeSync, mkdtempDisposableSync, openSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { retainFile } from "../fixture-files.ts";
import { requireValue } from "../harness.ts";
import { header, historyAt, message, text } from "./archive-fixture.ts";

await test("archive search and later reads pass a nonmatching image beyond V8's string limit", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-giant-archive-"));
	const dir = temp.path;
	const file = openSync(join(dir, "synthetic.jsonl"), "wx");
	try {
		let position = writeSync(file, header(dir));
		position += writeSync(
			file,
			JSON.stringify({
				type: "compaction",
				details: { posthorse: 1, reason: "explicit" },
				id: "window",
				parentId: null,
				summary: "new window",
			}) + "\n",
		);
		// Split even the image's metadata across blocks. Missing the prefix would try to
		// materialize the entire >V8-limit record just to resolve its children's window.
		writeSync(file, " ".repeat(1024 * 1024 - position - 9) + "\n");
		writeSync(
			file,
			'{"type":"message","id":"large001","parentId":"window","message":{"role":"toolResult","toolCallId":"fake","toolName":"read","content":[{"type":"image","mimeType":"image/png","data":"',
		);
		const chunk = Buffer.alloc(1024 * 1024, 65);
		for (let size = 0; size <= constants.MAX_STRING_LENGTH; size += chunk.length) {
			writeSync(file, chunk);
		}
		writeSync(file, '"}]}}\n');
		writeSync(file, message("older", "small marker older", "large001") + "\n");
		writeSync(
			file,
			message(
				"newer",
				[
					{ type: "text", text: "small marker newer" },
					{ type: "image", mimeType: "image/png", data: "AA==" },
				],
				"older",
			) + "\n",
		);
	} finally {
		closeSync(file);
	}
	const history = await historyAt(dir);
	const first = text(await history({ op: "search", all: true, query: "small marker", limit: 1 }));
	assert.match(first, /\[window window\] \[newer@[^\]]+\] \[user\] small marker newer/);
	const cursor = requireValue(first.match(/continue with cursor "([^"]+)"/)?.[1]);
	const next = text(
		await history({ op: "search", all: true, query: "small marker", limit: 1, cursor }),
	);
	assert.match(next, /\[window window\] \[older@[^\]]+\] \[user\] small marker older/);
	assert.doesNotMatch(next, /continue with cursor/);
	// A nonfinal record also exercises early archive iterator cleanup before the next read.
	const olderId = requireValue(next.match(/\[(older@[^\]]+)\]/)?.[1]);
	assert.match(
		text(await history({ op: "read", id: olderId })),
		/\[window window\].*\[user\] small marker older/,
	);
	const id = requireValue(first.match(/\[(newer@[^\]]+)\]/)?.[1]);
	const read = await history({ op: "read", id });
	assert.match(text(read), /\[user\] small marker newer/);
	assert.deepEqual(
		read.content.filter((part) => part.type === "image"),
		[{ type: "image", mimeType: "image/png", data: "AA==" }],
	);
});

await test("archive prefilter keeps boundary-spanning text and Unicode folds", async (t) => {
	const temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-boundary-archive-"));
	const dir = temp.path;
	t.after(() => {
		try {
			retainFile(dir, join(dir, "synthetic.jsonl"), "original");
		} finally {
			temp.remove();
		}
	});
	const file = openSync(join(dir, "synthetic.jsonl"), "wx");
	const cases = [
		["ascii", "small marker", "SMALL MARKER"],
		["unicode", "éclair 🐴", "ÉCLAIR 🐴"],
		["astral", "🐴 beacon", "🐴 BEACON"],
		["kelvin", "kelvin", "KELVIN"],
		["longs", "ſail", "ſAIL"],
		["dotted", "i\u0307stanbul", "İSTANBUL"],
		["escaped", 'say "needle"', 'say "needle"'],
	] as const;
	try {
		let position = writeSync(file, header(dir) + "malformed line\n");
		for (const [id, _query, value] of cases) {
			const prefix = `{"type":"message","id":"${id}","parentId":null,"message":{"role":"user","content":"`;
			position += writeSync(file, prefix);
			const padding =
				(1024 * 1024 - 1 - (position % (1024 * 1024)) + 1024 * 1024) % (1024 * 1024);
			position += writeSync(file, Buffer.alloc(padding, 32));
			position += writeSync(
				file,
				JSON.stringify(value).slice(1, -1) + '"}}' + (id === "escaped" ? "" : "\n"),
			);
		}
	} finally {
		closeSync(file);
	}
	const history = await historyAt(dir);
	for (const [id, query] of cases) {
		// Each query reopens the same generated archive; avoid concurrent scans of this fixture.
		const output = text(await history({ op: "search", all: true, query }));
		assert.match(output, new RegExp(`\\[${id}@[^\\]]+\\]`));
	}
	const controller = new AbortController();
	const reason = new Error("cancel archive scan");
	controller.abort(reason);
	await assert.rejects(
		history({ op: "search", all: true, query: "small marker" }, controller.signal),
		(error: unknown) => error === reason,
	);
});
