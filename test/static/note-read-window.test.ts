import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readNoteWindow } from "../../src/files.ts";

/** The original full-file scan, kept as an exact parity oracle. */
async function referenceReadWindow(
	path: string,
	offset: number,
	limit: number,
): Promise<
	{ readonly window: string; readonly offset: number; readonly total: number } | undefined
> {
	const file = await fsPromises.open(path, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const decoder = new StringDecoder("utf8");
		let bytesSeen = 0;
		let total = 0;
		let window = "";
		let start = offset;
		const accumulate = (text: string) => {
			if (total <= start + limit && total + text.length > start) {
				if (start >= total) {
					const before = text.codePointAt(start - total - 1) ?? 0;
					start = total + (before > 0xffff ? start - total - 1 : start - total);
				}
				window += text.slice(Math.max(0, start - total), start + limit + 1 - total);
			}
			total += text.length;
		};
		while (true) {
			const { bytesRead } = await file.read(buffer);
			const bytes = buffer.subarray(0, bytesRead);
			if (bytesSeen < 8_000 && bytes.subarray(0, 8_000 - bytesSeen).includes(0)) {
				return;
			}
			bytesSeen += bytesRead;
			accumulate(bytesRead === 0 ? decoder.end() : decoder.write(bytes));
			if (bytesRead === 0) {
				return { window, offset: start, total };
			}
		}
	} finally {
		await file.close();
	}
}

function writeTemporary(
	t: { after: (fn: () => void) => void },
	name: string,
	bytes: Buffer | string,
) {
	const dir = fs.mkdtempSync(join(tmpdir(), "posthorse-note-window-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, name);
	fs.writeFileSync(path, bytes);
	return path;
}

await test("readNoteWindow counts ASCII pages without decoding and matches exact windows", async (t) => {
	const content = "0123456789abcdef".repeat(20_000) + "end";
	const path = writeTemporary(t, "ascii.md", content);
	assert.ok(isUtf8(Buffer.from(content)));
	for (const [offset, limit] of [
		[0, 0],
		[0, 100],
		[1, 7],
		[4096, 4096],
		[65_535, 40_000],
		[65_536, 3],
		[content.length - 5, 100],
		[content.length, 10],
		[content.length + 50, 10],
	] as const) {
		const expected = await referenceReadWindow(path, offset, limit);
		const actual = await readNoteWindow(path, offset, limit);
		assert.deepEqual(actual, expected, `${offset}/${limit}`);
	}
	assert.deepEqual(await readNoteWindow(path, 10, 5), {
		window: content.slice(10, 16),
		offset: 10,
		total: content.length,
	});
});

await test("readNoteWindow paginates valid UTF-8, surrogates, and cross-chunk sequences exactly", async (t) => {
	const firstBoundary = `${"a".repeat(65_535)}€`;
	const content = `${firstBoundary}${"😀é中İstanbul ſail Kelvin ".repeat(600)}${"x".repeat(70_000)}`;
	const path = writeTemporary(t, "utf8.md", content);
	const emojiStart = content.indexOf("😀");
	const offsets = [
		0,
		1,
		1000,
		65_534,
		65_535,
		65_536,
		65_537,
		emojiStart - 1,
		emojiStart,
		emojiStart + 1,
		content.indexOf("İstanbul") + 1,
		content.indexOf("ſail"),
		content.length - 20,
		content.length,
	];
	for (const offset of offsets) {
		for (const limit of [0, 1, 5, 100, 4096]) {
			const expected = await referenceReadWindow(path, offset, limit);
			const actual = await readNoteWindow(path, offset, limit);
			assert.deepEqual(actual, expected, `${offset}/${limit}`);
		}
	}
	const splitSurrogate = await readNoteWindow(path, emojiStart + 1, 2);
	assert.ok(splitSurrogate);
	assert.equal(splitSurrogate.offset, emojiStart);
	assert.ok(splitSurrogate.window.startsWith("😀"));
});

await test("readNoteWindow flushes truncated UTF-8 before an ASCII fast-path chunk", async (t) => {
	for (const truncated of [[0xe2], [0xe2, 0x82], [0xf0, 0x9f, 0x98]]) {
		const prefix = Buffer.alloc(64 * 1024 - truncated.length, 0x61);
		const suffix = Buffer.from("ASCII-after-truncated-".repeat(4_000));
		const bytes = Buffer.concat([prefix, Buffer.from(truncated), suffix]);
		const path = writeTemporary(t, `truncated-${truncated.join("-")}.md`, bytes);
		for (const [offset, limit] of [
			[0, 5],
			[65_530, 1],
			[65_533, 5],
			[65_535, 5],
			[65_536, 20],
			[65_540, 4096],
			[bytes.length - 100, 200],
		] as const) {
			const expected = await referenceReadWindow(path, offset, limit);
			const actual = await readNoteWindow(path, offset, limit);
			assert.deepEqual(actual, expected, `${truncated.join("-")} ${offset}/${limit}`);
		}
		const boundary = await readNoteWindow(path, 64 * 1024 + 5, 40);
		assert.equal(boundary?.total, new StringDecoder("utf8").end(bytes).length);
	}
});

await test("readNoteWindow revalidates cached lengths when a writer appends during a read", async (t) => {
	const base = "a".repeat(200_000);
	const appended = " appended text";
	const path = writeTemporary(t, "growing.md", base);
	const tailPath = writeTemporary(t, "growing-tail.md", "tail");
	assert.deepEqual(await readNoteWindow(path, 0, 10), {
		window: base.slice(0, 11),
		offset: 0,
		total: base.length,
	});
	assert.deepEqual(await readNoteWindow(tailPath, 0, 10), {
		window: "tail",
		offset: 0,
		total: 4,
	});
	const pending = new Map<string, string>([
		[path, appended],
		[tailPath, appended],
	]);
	const open = fsPromises.open.bind(fsPromises);
	const spy = t.mock.method(
		fsPromises,
		"open",
		async (...args: Parameters<typeof fsPromises.open>) => {
			const handle = await open(...args);
			if (args[0] !== path && args[0] !== tailPath) {
				return handle;
			}
			const stat = handle.stat.bind(handle);
			let firstStat = true;
			t.mock.method(handle, "stat", async (...params: Parameters<typeof handle.stat>) => {
				const result = await stat(...params);
				if (firstStat && typeof args[0] === "string") {
					firstStat = false;
					const suffix = pending.get(args[0]);
					if (suffix !== undefined) {
						pending.delete(args[0]);
						fs.appendFileSync(args[0], suffix);
					}
				}
				return result;
			});
			return handle;
		},
	);
	syncBuiltinESMExports();
	try {
		const expected = base + appended;
		assert.deepEqual(await readNoteWindow(path, 1000, 100), {
			window: expected.slice(1000, 1101),
			offset: 1000,
			total: expected.length,
		});
		const expectedTail = `tail${appended}`;
		assert.deepEqual(await readNoteWindow(tailPath, 4, 100), {
			window: expectedTail.slice(4, 105),
			offset: 4,
			total: expectedTail.length,
		});
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("readNoteWindow reuses cached lengths and invalidates on edits and binary changes", async (t) => {
	const content = `${"a".repeat(1024 * 512)}${"é".repeat(1000)}`;
	const path = writeTemporary(t, "large.md", content);
	const open = fsPromises.open.bind(fsPromises);
	const totalBytes = Buffer.byteLength(content);
	let bytesReadCount = 0;
	let countReads = false;
	const spy = t.mock.method(
		fsPromises,
		"open",
		async (...args: Parameters<typeof fsPromises.open>) => {
			const handle = await open(...args);
			if (args[0] !== path) {
				return handle;
			}
			const read = handle.read.bind(handle);
			t.mock.method(handle, "read", async (...params: Parameters<typeof handle.read>) => {
				const result = await read(...params);
				if (countReads) {
					bytesReadCount += result.bytesRead;
				}
				return result;
			});
			return handle;
		},
	);
	syncBuiltinESMExports();
	try {
		countReads = true;
		assert.deepEqual(await readNoteWindow(path, 1000, 100), {
			window: content.slice(1000, 1101),
			offset: 1000,
			total: content.length,
		});
		assert.equal(bytesReadCount, totalBytes, "cold read scans every byte");
		bytesReadCount = 0;
		const warm = await readNoteWindow(path, 2000, 100);
		assert.deepEqual(warm, {
			window: content.slice(2000, 2101),
			offset: 2000,
			total: content.length,
		});
		assert.ok(
			bytesReadCount > 0 && bytesReadCount < totalBytes,
			`warm page read ${bytesReadCount} of ${totalBytes} bytes`,
		);
		bytesReadCount = 0;
		assert.deepEqual(await readNoteWindow(path, 400_000, 20), {
			window: content.slice(400_000, 400_021),
			offset: 400_000,
			total: content.length,
		});
		assert.ok(
			bytesReadCount > 0 && bytesReadCount < totalBytes,
			`warm far page read ${bytesReadCount} of ${totalBytes} bytes`,
		);

		const edited = `${"z".repeat(300)}${"é".repeat(50)}`;
		countReads = false;
		fs.writeFileSync(path, edited);
		fs.utimesSync(path, new Date(5_000), new Date(5_000));
		assert.deepEqual(await readNoteWindow(path, 10, 20), {
			window: edited.slice(10, 31),
			offset: 10,
			total: edited.length,
		});

		const sameSize = `${"q".repeat(300)}${"é".repeat(50)}`;
		fs.writeFileSync(path, sameSize);
		fs.utimesSync(path, new Date(6_000), new Date(6_000));
		assert.deepEqual(await readNoteWindow(path, 10, 20), {
			window: sameSize.slice(10, 31),
			offset: 10,
			total: sameSize.length,
		});

		fs.writeFileSync(path, Buffer.from("text\0binary"));
		fs.utimesSync(path, new Date(7_000), new Date(7_000));
		assert.equal(await readNoteWindow(path, 0, 10), undefined);
		fs.writeFileSync(path, "fresh text");
		fs.utimesSync(path, new Date(8_000), new Date(8_000));
		assert.deepEqual(await readNoteWindow(path, 0, 100), {
			window: "fresh text",
			offset: 0,
			total: 10,
		});
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});
