import assert from "node:assert/strict";
import { mkdtempDisposableSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { searchIndexed } from "../../src/archive-index.ts";
import { needleLines, sessionWindowEntries } from "../../src/session-files.ts";
import { archiveSearchFixture, fullScan, user } from "./archive-search-fixture.ts";

await test("streaming and indexed history skip a journal removed before open", async (t) => {
	const { file, write } = archiveSearchFixture(t);
	write([user("gone", null, "needle")]);
	const info = await fs.stat(file);
	await fs.unlink(file);
	assert.deepEqual(await fullScan(file, "needle"), []);
	assert.equal(
		await searchIndexed(file, { info, starts: [0] }, undefined, {
			needed: () => "all",
			match: () => assert.fail("removed journal produced a hit"),
		}),
		true,
	);
});

await test("searchIndexed rejects a journal replaced between stat and open so streaming runs instead", async (t) => {
	const { file, write } = archiveSearchFixture(t);
	write([user("old", null, "beacon alpha")]);
	utimesSync(file, new Date(1000), new Date(1000));
	const staleStat = await fs.stat(file);
	const firstOffset = (await fs.readFile(file, "utf8")).indexOf("\r\n") + 2;
	const seenFirst: string[] = [];
	assert.equal(
		await searchIndexed(file, { info: staleStat, starts: [firstOffset] }, undefined, {
			needed: () => "all",
			match: (entry) => {
				seenFirst.push(entry.entry.id ?? "");
			},
		}),
		true,
	);
	assert.deepEqual(seenFirst, ["old"]);

	// Replace the file after capturing staleStat; searchIndexed must validate handle.stat() and bail.
	write([user("new", null, "completely different replacement text")]);
	utimesSync(file, new Date(2000), new Date(2000));
	const seenStale: string[] = [];
	assert.equal(
		await searchIndexed(file, { info: staleStat, starts: [firstOffset] }, undefined, {
			needed: () => "all",
			match: (entry) => {
				seenStale.push(entry.entry.id ?? "");
			},
		}),
		false,
	);
	assert.deepEqual(seenStale, []);
});

await test("indexed history retries a transient EOF and evicts a warm index on mid-read truncation", async (t) => {
	const { dir, file, write } = archiveSearchFixture(t);
	const entry = user("hit", null, `beacon ${"x".repeat(1_100_000)}`);
	write([entry]);
	const alias =
		process.platform === "win32" ? file.toUpperCase() : `${dir}${sep}.${sep}archive.jsonl`;
	let info = await fs.stat(file);
	const start = (await fs.readFile(file, "utf8")).indexOf("\r\n") + 2;
	let mode: "short-build" | "normal" | "truncate" = "short-build";
	let reads = 0;
	let matches = 0;
	const { open } = fs;
	const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (args[0] === file || args[0] === alias) {
			const read = handle.read.bind(handle);
			const stat = handle.stat.bind(handle);
			t.mock.method(handle, "read", async (...params: Parameters<typeof read>) => {
				reads++;
				if (mode === "short-build" && reads === 2) {
					await fs.truncate(file, start);
				}
				return read(...params);
			});
			t.mock.method(handle, "stat", async () => {
				const value = await stat();
				if (mode === "truncate") {
					await fs.truncate(file, start);
				}
				return value;
			});
		}
		return handle;
	});
	syncBuiltinESMExports();
	const visit = {
		needed: () => "all" as const,
		match: () => matches++,
	};
	try {
		assert.equal(await searchIndexed(file, { info, starts: [start] }, undefined, visit), false);
		assert.equal(matches, 0);
		mode = "normal";
		write([entry]);
		info = await fs.stat(file);
		assert.equal(await searchIndexed(file, { info, starts: [start] }, undefined, visit), true);
		assert.equal(matches, 1);
		reads = 0;
		assert.equal(
			await searchIndexed(alias, { info, starts: [start] }, undefined, {
				...visit,
				needed: () => "skip",
			}),
			true,
		);
		assert.equal(reads, 0);
		mode = "truncate";
		assert.equal(await searchIndexed(file, { info, starts: [start] }, undefined, visit), false);
		assert.equal(matches, 1);
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("a truncated indexed scan does not replay matches its visitor has already consumed", async (t) => {
	const { file, write } = archiveSearchFixture(t);
	write([user("older", null, `beacon ${"x".repeat(150_000)}`), user("newer", "older", "beacon")]);
	const journal = await fs.readFile(file);
	const starts = [journal.indexOf(10) + 1, journal.lastIndexOf(10) + 1];
	const candidates = { info: await fs.stat(file), starts };
	const needed = () => "all" as const;
	assert.equal(
		await searchIndexed(file, candidates, undefined, {
			needed,
			match: () => undefined,
		}),
		true,
	);
	const emitted: Array<string | undefined> = [];
	assert.equal(
		await searchIndexed(file, candidates, undefined, {
			needed,
			match: ({ entry }) => {
				emitted.push(entry.id);
				// The earlier row spans buffers, so it will be read after this callback.
				writeFileSync(file, "");
			},
		}),
		true,
	);
	assert.deepEqual(emitted, ["newer"]);
});

await test("streaming and indexed history skip permission errors, but propagate aborts and I/O failures", async (t) => {
	const { file, write } = archiveSearchFixture(t);
	write([user("hit", null, "beacon")]);
	const info = await fs.stat(file);
	const { open } = fs;
	let error: Error = Object.assign(new Error("permission revoked"), { code: "EACCES" });
	const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
		if (args[0] === file) {
			throw error;
		}
		return open(...args);
	});
	syncBuiltinESMExports();
	const indexed = () =>
		searchIndexed(file, { info, starts: [0] }, undefined, {
			needed: () => "all",
			match: () => assert.fail("unreadable journal produced a match"),
		});
	try {
		assert.deepEqual(await fullScan(file, "beacon"), []);
		assert.equal(await indexed(), true);
		for (const failure of [
			Object.assign(new Error("I/O failed"), { code: "EIO" }),
			new DOMException("aborted", "AbortError"),
		]) {
			error = failure;
			await assert.rejects(fullScan(file, "beacon"), failure);
			await assert.rejects(indexed(), failure);
		}
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("streaming and indexed history decode a UTF-8 BOM only at byte zero", async (t) => {
	const { file } = archiveSearchFixture(t);
	const first = `\uFEFF${JSON.stringify(user("first", null, "beacon"))}\n`;
	writeFileSync(file, `${first}\uFEFF${JSON.stringify(user("invalid", "first", "beacon"))}\n`);
	assert.equal((await fullScan(file, "beacon")).length, 1);
	const seen: Array<string | undefined> = [];
	assert.equal(
		await searchIndexed(
			file,
			{ info: await fs.stat(file), starts: [0, Buffer.byteLength(first)] },
			undefined,
			{
				needed: () => "all",
				match: (item) => {
					seen.push(item.entry.id);
				},
			},
		),
		true,
	);
	assert.deepEqual(seen, ["first"]);
});

await test("sessionWindowEntries reuses UTF-8 StringDecoder cleanly across split multi-byte chunk boundaries", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-utf8-split-"));
	const dir = temp.path;
	const file = join(dir, "split.jsonl");
	const boundary = 1024 * 1024;
	const header = JSON.stringify({ type: "session", version: 3, id: "split", cwd: dir }) + "\n";

	// Line 1 has NO earlier match; the 2-byte UTF-8 "É" (0xC3 0x89) of "Éclair" physically
	// straddles the 1 MiB chunk boundary so chunk 0 ends with 0xC3 and chunk 1 starts with 0x89.
	const line1Prefix =
		'{"type":"message","id":"line1","parentId":null,"message":{"role":"user","content":"';
	const pad1 = boundary - 1 - Buffer.byteLength(header) - Buffer.byteLength(line1Prefix);
	const line1 = `${line1Prefix}${"a".repeat(pad1)}Éclair"}}\n`;

	// Line 2 matches early AND splits a 4-byte emoji across the 2 MiB chunk boundary so decoder
	// retains buffered bytes when matches is already true; line 3 then starts with "Éclair".
	const line2Prefix =
		'{"type":"message","id":"line2","parentId":"line1","message":{"role":"user","content":"éclair ';
	const line2Offset = Buffer.byteLength(header + line1);
	const pad2 = 2 * boundary - 2 - line2Offset - Buffer.byteLength(line2Prefix);
	const line2 = `${line2Prefix}${"b".repeat(pad2)}🐴 tail"}}\n`;
	const line3 =
		'{"type":"message","id":"line3","parentId":"line2","message":{"role":"user","content":"Éclair third line"}}\n';
	writeFileSync(file, header + line1 + line2 + line3, "utf8");

	const matcher = needleLines(["éclair"]);
	const ids: string[] = [];
	for await (const item of sessionWindowEntries(file, undefined, undefined, matcher)) {
		ids.push(item.entry.id ?? "");
	}
	assert.deepEqual(ids, ["line1", "line2", "line3"]);
});
