import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { commandGroups, MAX_INDEX_ROWS, ripgrepFilter } from "../../src/archive-filter.ts";
import { archiveSearchFixture, echo, fullScan, user } from "./archive-search-fixture.ts";
import { syncBuiltinESMExports } from "node:module";
import type { ProjectedEntry } from "../../src/core-contracts.ts";
import { cursorFor } from "../../src/history-cursor.ts";

const hasRipgrep = spawnSync("rg", ["--version"], { timeout: 5_000 }).status === 0;

await test(
	"ripgrepFilter caches both 65,536 offsets and the decision to stream 65,537 offsets",
	{ skip: !hasRipgrep },
	async (t) => {
		using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-max-rows-"));
		const dir = temp.path;
		const exactFile = join(dir, "exact.jsonl");
		const overFile = join(dir, "over.jsonl");
		writeFileSync(exactFile, "m\n".repeat(MAX_INDEX_ROWS));
		writeFileSync(overFile, "m\n".repeat(MAX_INDEX_ROWS + 1));
		const exactInfo = await fs.stat(exactFile);
		const overInfo = await fs.stat(overFile);

		const filter = ripgrepFilter(dir, ["m"], undefined, dir);
		const first = await filter([
			{ file: exactFile, info: exactInfo },
			{ file: overFile, info: overInfo },
		]);
		assert.equal(first.get(exactFile)?.starts.length, MAX_INDEX_ROWS);
		assert.equal(first.has(overFile), true);
		assert.equal(first.get(overFile), undefined);

		let spawns = 0;
		const onSpawn = () => spawns++;
		subscribe("child_process", onSpawn);
		t.after(() => unsubscribe("child_process", onSpawn));
		const alias =
			process.platform === "win32"
				? exactFile.toUpperCase()
				: `${dir}${sep}.${sep}exact.jsonl`;
		const second = await filter([
			{ file: alias, info: exactInfo },
			{ file: overFile, info: overInfo },
		]);
		assert.equal(second.get(alias)?.starts.length, MAX_INDEX_ROWS);
		assert.equal(second.has(overFile), true);
		assert.equal(second.get(overFile), undefined);
		assert.equal(spawns, 0);
	},
);

await test(
	"ripgrep recovers healthy hits and misses after a file vanishes",
	{ skip: !hasRipgrep },
	async (t) => {
		const { dir, file, write } = archiveSearchFixture(t);
		write([user("hit", null, "beacon")]);
		const miss = join(dir, "miss.jsonl");
		const vanished = join(dir, "vanished.jsonl");
		writeFileSync(miss, "quartz\n");
		writeFileSync(vanished, "beacon\n");
		const files = await Promise.all(
			[file, vanished, miss].map(async (path) => ({ file: path, info: await fs.stat(path) })),
		);
		await fs.unlink(vanished);
		const selected = await ripgrepFilter(dir, ["beacon"], undefined, dir)(files);
		assert.equal(selected.get(file)?.starts.length, 1);
		assert.equal(selected.has(miss), false);
		assert.equal(selected.has(vanished), true);
		assert.equal(selected.get(vanished), undefined);
	},
);

await test(
	"ripgrep retries a dense batch after its process hits maxBuffer",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { dir, file, write } = archiveSearchFixture(t);
		write([user("hit", null, "beacon")]);
		const miss = join(dir, "miss.jsonl");
		writeFileSync(miss, "quartz\n");
		await fs.mkdir(join(dir, "bin"));
		writeFileSync(
			join(dir, "bin", "rg"),
			`#!/bin/sh
while [ "$1" != -- ]; do shift; done
shift
if [ "$#" -gt 1 ]; then
	head -c 68157440 /dev/zero
elif [ "$1" = archive.jsonl ]; then
	printf '%s\\0000:hit\\n' "$1"
else
	exit 1
fi
`,
			{ mode: 0o700 },
		);
		const files = await Promise.all(
			[file, miss].map(async (path) => ({ file: path, info: await fs.stat(path) })),
		);
		const selected = await ripgrepFilter(dir, ["beacon"], undefined, dir)(files);
		assert.deepEqual(selected.get(file)?.starts, [0]);
		assert.equal(selected.has(miss), false);
	},
);

await test("ripgrep measures POSIX arguments in bytes and never launches when flags exhaust its budget", async (t) => {
	const { dir, file, write } = archiveSearchFixture(t);
	write([user("hit", null, "beacon")]);
	for (const [paths, budget, split] of [
		[["aaaa", "bbbb"], 10, true],
		[["雪雪", "宙宙"], 14, process.platform !== "win32"],
	] as const) {
		assert.deepEqual(
			commandGroups(paths, budget),
			split ? paths.map((path) => [path]) : [paths],
		);
	}
	let spawns = 0;
	const onSpawn = () => spawns++;
	subscribe("child_process", onSpawn);
	t.after(() => unsubscribe("child_process", onSpawn));
	const info = await fs.stat(file);
	const sizes =
		process.platform === "linux" || process.platform === "android"
			? [90_000, 44_000]
			: [90_000];
	for (const size of sizes) {
		const selected = await ripgrepFilter(
			dir,
			["雪".repeat(size)],
			undefined,
			dir,
		)([{ file, info }]);
		assert.deepEqual([...selected], [[file, undefined]]);
	}
	assert.equal(spawns, 0);
});

function journalReads(t: TestContext) {
	const bytes = new Map<string, number>();
	const open = fs.open.bind(fs);
	const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
		const path = String(args[0]);
		const handle = await open(...args);
		const read = handle.read.bind(handle);
		t.mock.method(handle, "read", async (...params: Parameters<typeof handle.read>) => {
			const result = await read(...params);
			bytes.set(path, (bytes.get(path) ?? 0) + result.bytesRead);
			return result;
		});
		return handle;
	});
	syncBuiltinESMExports();
	t.after(() => {
		spy.mock.restore();
		syncBuiltinESMExports();
	});
	return bytes;
}

await test(
	"dense hits parse only ranked lookahead and a warm page reads only the tail",
	{ skip: !hasRipgrep },
	async (t) => {
		const { file, write, search } = archiveSearchFixture(t);
		const content = `beacon ${"x".repeat(8192)}`;
		write(
			Array.from({ length: 512 }, (_, i) =>
				i % 2 === 0
					? user(String(i), null, content)
					: echo(String(i), String(i - 1), content),
			),
		);
		const parse = JSON.parse;
		let parsed = 0;
		t.mock.method(JSON, "parse", (line: string): unknown => {
			if (line.startsWith('{"type":"message"')) {
				parsed++;
			}
			return parse(line);
		});
		const reads = journalReads(t);
		const first = await search("beacon");
		assert.equal(first.hits.length, 4);
		assert.equal(parsed, 4);
		reads.clear();
		assert.deepEqual(await search("beacon"), first);
		const bytes = reads.get(file) ?? 0;
		assert.ok(bytes > 0 && bytes < 256 * 1024, `warm page read ${bytes} bytes`);
	},
);

await test(
	"repeating a search across many small journals reuses their indexes",
	{ skip: !hasRipgrep },
	async (t) => {
		const { dir, write, search } = archiveSearchFixture(t);
		write([user("current", null, "beacon warm current")]);
		const pad = "x".repeat(150_000);
		for (let index = 0; index < 40; index++) {
			const id = `warm-${index}`;
			writeFileSync(
				join(dir, `${id}.jsonl`),
				[
					JSON.stringify({ type: "session", version: 3, id, cwd: dir }),
					JSON.stringify(user("pad", null, pad)),
					JSON.stringify(user("hit", "pad", "beacon warm hit")),
				].join("\n"),
			);
		}
		const reads = journalReads(t);
		const first = await search("beacon warm", undefined, [], 50);
		assert.equal(first.hits.length, 41);
		assert.equal([...reads.values()].filter((bytes) => bytes >= pad.length).length, 40);
		reads.clear();
		assert.deepEqual(await search("beacon warm", undefined, [], 50), first);
		assert.equal(reads.size, 41);
		assert.ok([...reads.values()].every((bytes) => bytes < pad.length));
	},
);

await test(
	"seeking an original skips newer originals but keeps recovery hits",
	{ skip: !hasRipgrep },
	async (t) => {
		const { file, write, search } = archiveSearchFixture(t);
		write([
			user("one", null, "beacon one"),
			user("two", "one", "beacon two"),
			user("long", "two", `beacon ${"x".repeat(500_000)}`),
			echo("echo", "long", "beacon lookup"),
		]);
		const expected = await fullScan(file, "beacon");
		const listing = await search("beacon", undefined, [], 50);
		assert.deepEqual(listing.hits, expected);
		const anchor = expected[1];
		assert.ok(anchor !== undefined && anchor.id.startsWith("two@"));
		const cursor = cursorFor(listing.key, anchor, anchor.text.length);
		const reads = journalReads(t);
		assert.deepEqual((await search("beacon", cursor)).hits, expected.slice(2));
		const bytes = reads.get(file) ?? 0;
		assert.ok(bytes > 0 && bytes < 256 * 1024, `cursor read ${bytes} bytes`);
	},
);

await test(
	"warm indexed search skips unrelated context_edits, skips unused skipped counts on cursor pages, and stops early for priority-1 cursors",
	{ skip: !hasRipgrep },
	async (t) => {
		const { write, search } = archiveSearchFixture(t);
		const visibleUser = user("vis-1", null, "beacon visible");
		const unrelatedEdits = Array.from({ length: 40 }, (_, i) => ({
			type: "context_edit",
			id: `edit-${i}`,
			parentId: i === 0 ? "vis-1" : `edit-${i - 1}`,
			targetId: `other-target-${i}`,
			replacement: { content: `beacon unrelated edit ${i}` },
		}));
		const echoes = Array.from({ length: 10 }, (_, i) =>
			echo(`echo-${i}`, i === 0 ? "edit-39" : `echo-${i - 1}`, `beacon echo ${i}`),
		);
		write([
			visibleUser,
			...unrelatedEdits,
			user("orig-1", "edit-39", "beacon original 1"),
			user("orig-2", "orig-1", "beacon original 2"),
			...echoes,
		]);
		const active: readonly ProjectedEntry[] = [
			{ sourceEntry: visibleUser, messages: [visibleUser.message] },
		];
		// Warm the archive index once.
		const first = await search("beacon", undefined, active, 1);
		assert.equal(first.skipped, 1);

		const origParse = JSON.parse;
		let parsedEdits = 0;
		let parsedVisible = 0;
		let parsedEchoes = 0;
		const spy = t.mock.method(JSON, "parse", (line: string): unknown => {
			if (line.includes('"type":"context_edit"')) {
				parsedEdits++;
			}
			if (line.includes('"id":"vis-1"')) {
				parsedVisible++;
			}
			if (line.includes('"id":"echo-')) {
				parsedEchoes++;
			}
			return origParse(line);
		});
		try {
			// Warm page 1 with visible.size > 0 must NOT re-parse the 40 unrelated context_edits.
			await search("beacon", undefined, active, 1);
			assert.equal(
				parsedEdits,
				0,
				"unrelated context_edits must not be parsed when visible.size > 0",
			);
			assert.equal(parsedVisible, 1, "visible entry is parsed once to count skipped");

			// Priority-1 cursor continuation page must NOT parse vis-1 or echoes newer than the anchor.
			const allEchoes = (await search("beacon", undefined, active, 50)).hits.filter(
				(hit) => hit.priority === 1,
			);
			const anchor = allEchoes[5];
			assert.ok(anchor);
			parsedEdits = 0;
			parsedVisible = 0;
			parsedEchoes = 0;
			const echoCursor = cursorFor(first.key, anchor, anchor.text.length);
			const page = await search("beacon", echoCursor, active, 1);
			assert.equal(page.hits.length, 2);
			assert.equal(
				parsedVisible,
				0,
				"cursor continuation page must not parse visible entries solely for skipped",
			);
			assert.equal(parsedEdits, 0);
			assert.equal(
				parsedEchoes,
				3,
				"priority-1 cursor parses only anchor + limit + 1 older echoes (skipping newer echoes)",
			);
		} finally {
			spy.mock.restore();
		}
	},
);
