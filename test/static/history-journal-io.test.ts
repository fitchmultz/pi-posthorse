import assert from "node:assert/strict";
import { mkdtempDisposableSync, truncateSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cursorFor, decodeCursor, MAX_HISTORY_CURSOR_LENGTH } from "../../src/history-cursor.ts";
import { rangeText } from "../../src/session-lines.ts";

await test("decodeCursor accepts the length boundary and rejects noncanonical base64url", () => {
	const key = "key";
	const make = (id: string) => cursorFor(key, { id, priority: 1 }, 0);
	const overhead = Buffer.from(make(""), "base64url").length;
	const id = "x".repeat((MAX_HISTORY_CURSOR_LENGTH * 3) / 4 - overhead);
	const boundary = make(id);
	assert.equal(boundary.length, MAX_HISTORY_CURSOR_LENGTH);
	assert.deepEqual(decodeCursor(boundary, key), [id, 1, 0, key]);
	assert.throws(() => decodeCursor(make(`${id}x`), key), /Invalid cursor encoding/u);

	const short = make("x".repeat(1 + ((3 - (overhead % 3)) % 3)));
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	const unusedBitSet =
		short.slice(0, -1) + alphabet.charAt(alphabet.indexOf(short.slice(-1)) | 1);
	assert.notEqual(unusedBitSet, short);
	assert.deepEqual(Buffer.from(unusedBitSet, "base64url"), Buffer.from(short, "base64url"));
	assert.throws(() => decodeCursor(unusedBitSet, key), /Invalid cursor encoding/u);
});

await test("rangeText rejects EOF after a selected journal line was truncated", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-range-"));
	const file = join(dir.path, "session.jsonl");
	const text = '{"id":"a","content":"a complete line"}';
	const header = "{}\n";
	writeFileSync(file, `${header}${text}\n`);
	await using handle = await open(file, "r");
	const line = { start: header.length, end: header.length + text.length, bytes: undefined };
	assert.equal(await rangeText(handle, line), text);
	truncateSync(file, line.start + 5);
	await assert.rejects(
		rangeText(handle, line),
		/Session file changed while reading a history entry/u,
	);
});
