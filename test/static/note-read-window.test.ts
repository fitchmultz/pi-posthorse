import assert from "node:assert/strict";
import { appendFileSync, mkdtempDisposableSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readNoteWindow } from "../../src/files.ts";

await test("note windows count UTF-16 units across chunks and keep lookahead after the requested page", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-note-window-"));
	const path = join(dir.path, "note.md");
	const ascii = "0123456789".repeat(6_553) + "01234";
	const start = ascii.length;
	const content = `${ascii}€😀é中tail`;
	writeFileSync(path, content);
	for (const [label, offset, limit, expectedOffset, window] of [
		["ASCII with lookahead", 1, 2, 1, "123"],
		["long page spanning chunks", 8, 65_536, 8, content.slice(8, 65_545)],
		["multi-byte sequence straddles a chunk", start - 1, 2, start - 1, "4€\ud83d"],
		["surrogate offset backs up to its lead unit", start + 2, 2, start + 1, "😀é"],
		["short final page", content.length - 2, 20, content.length - 2, "il"],
		["EOF", content.length, 10, content.length, ""],
		["past EOF", content.length + 1, 10, content.length + 1, ""],
	] as const) {
		assert.deepEqual(
			await readNoteWindow(path, offset, limit),
			{
				window,
				offset: expectedOffset,
				total: content.length,
			},
			label,
		);
	}
});

await test("malformed UTF-8 flushes at an ASCII chunk and at EOF", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-note-invalid-"));
	const prefix = Buffer.alloc(64 * 1024 - 2, 0x61);
	const truncated = Buffer.from([0xe2, 0x82]);
	for (const [name, suffix] of [
		["next-chunk", "ascii"],
		["eof", ""],
	] as const) {
		const path = join(dir.path, `${name}.md`);
		writeFileSync(path, Buffer.concat([prefix, truncated, Buffer.from(suffix)]));
		assert.deepEqual(await readNoteWindow(path, prefix.length - 1, 20), {
			window: `a\ufffd${suffix}`,
			offset: prefix.length - 1,
			total: prefix.length + 1 + suffix.length,
		});
	}
});

await test("cached note lengths invalidate after text and binary edits", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-note-cache-"));
	const path = join(dir.path, "note.md");
	const content = `${"a".repeat(65_536)}é`;
	writeFileSync(path, content);
	const expected = { window: "aaaaaa", offset: 1000, total: content.length };
	assert.deepEqual(await readNoteWindow(path, 1000, 5), expected);

	for (const [index, replacement, total] of [
		[1, "é", 1],
		[2, "ab", 2],
		[3, "\0b", undefined],
		[4, "xy", 2],
	] as const) {
		writeFileSync(path, replacement);
		utimesSync(path, index, index);
		assert.deepEqual(
			await readNoteWindow(path, 0, 5),
			total === undefined ? undefined : { window: replacement, offset: 0, total },
		);
	}
});

await test("cached pages and cached EOF recheck the file when another writer appends mid-read", async (t) => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-note-race-"));
	const appended = " appended text";
	const cases = [
		{ path: join(dir.path, "page.md"), base: "a".repeat(200_000), offset: 1000 },
		{ path: join(dir.path, "eof.md"), base: "tail", offset: 4 },
	];
	for (const { path, base } of cases) {
		writeFileSync(path, base);
		assert.equal((await readNoteWindow(path, 0, 10))?.total, base.length);
	}
	const pending = new Set(cases.map(({ path }) => path));
	const open = fsPromises.open.bind(fsPromises);
	const spy = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		const [path] = args;
		if (typeof path === "string" && pending.has(path)) {
			const stat = handle.stat.bind(handle);
			t.mock.method(handle, "stat", async (...params: Parameters<typeof stat>) => {
				const result = await stat(...params);
				if (pending.delete(path)) {
					appendFileSync(path, appended);
				}
				return result;
			});
		}
		return handle;
	});
	syncBuiltinESMExports();
	try {
		for (const { path, base, offset } of cases) {
			const expected = base + appended;
			assert.deepEqual(await readNoteWindow(path, offset, 100), {
				window: expected.slice(offset, offset + 101),
				offset,
				total: expected.length,
			});
		}
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});
