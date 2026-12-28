import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { searchIndexed } from "../../src/archive-index.ts";
import type { HistoryHit, ProjectedEntry } from "../../src/contracts.ts";
import { cursorFor } from "../../src/history-cursor.ts";
import { historyHit } from "../../src/history-entries.ts";
import { searchPage } from "../../src/history-pages.ts";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { PageReservations } from "../../src/paging.ts";
import { sessionWindowEntries } from "../../src/session-files.ts";

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-offsets-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "archive.jsonl");
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id: "archive",
		cwd: dir,
		timestamp: "2026-01-01T00:00:00Z",
	});
	const write = (lines: readonly unknown[]) =>
		writeFileSync(file, [header, ...lines.map((line) => JSON.stringify(line))].join("\r\n"));
	const scope = { dir, cwd: dir, currentFile: file };
	const search = (
		query: string,
		cursor?: string,
		active: readonly ProjectedEntry[] = [],
		limit = 1,
	) => {
		const source: HistorySource = {
			launchScope: scope,
			agentDir: () => dir,
			projectScope: () => scope,
			projection: () => active,
			branch: () => [],
			entry: () => undefined,
		};
		return historyMatches(
			source,
			{
				op: "search",
				all: true,
				query,
				...(cursor === undefined ? {} : { cursor }),
				limit,
			},
			undefined,
			(message) => {
				throw new Error(message);
			},
		);
	};
	return { dir, write, file, search };
}
function user(id: string, parentId: string | null, content: unknown) {
	return { type: "message", id, parentId, message: { role: "user", content } };
}
function echo(id: string, parentId: string, content: string) {
	return {
		type: "message",
		id,
		parentId,
		message: { role: "toolResult", toolName: "history", toolCallId: id, content },
	};
}
async function fullScan(file: string, query: string) {
	const hits: HistoryHit[] = [];
	for await (const item of sessionWindowEntries(file)) {
		const hit = historyHit(item, query.toLowerCase(), { source: "archive.jsonl" });
		if (hit !== undefined) {
			hits.push(hit);
		}
	}
	return hits.reverse().sort((a, b) => a.priority - b.priority);
}
const host = {
	getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
	getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
	getSystemPrompt: () => "Archive search",
};

await test("project pages equal an unfiltered scan through forks, compactions, recovery calls, edits and Unicode", async (t) => {
	const { file, write, search } = fixture(t);
	const call = {
		type: "toolCall",
		name: "notes",
		id: "lookup",
		arguments: { query: "beacon" },
		executionArguments: { query: "beacon" },
	};
	write([
		user("first", null, "beacon İSTANBUL"),
		{
			type: "compaction",
			id: "one",
			parentId: "first",
			details: { posthorse: 1, reason: "threshold" },
			summary: "beacon automatic",
		},
		user("bridge", "one", "unrelated parent"),
		{ type: "compaction", id: "native", parentId: "bridge", summary: "beacon native" },
		echo("result", "native", "beacon lookup result"),
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "two",
			parentId: "result",
			summary: "beacon checkpoint",
		},
		{
			type: "message",
			id: "mixed",
			parentId: "two",
			message: {
				role: "assistant",
				content: [call, { type: "text", text: "beacon Kelvin 🐴" }],
			},
		},
		{
			type: "message",
			id: "lookup",
			parentId: "mixed",
			message: { role: "assistant", content: [{ ...call, argumentsError: "Invalid JSON" }] },
		},
		{
			type: "custom_message",
			id: "reminder",
			parentId: "lookup",
			customType: "posthorse-reminder",
			content: "beacon",
		},
		{
			type: "context_edit",
			id: "edit",
			parentId: "reminder",
			targetId: "mixed",
			replacement: { content: "beacon replacement" },
		},
		user("fork", "native", [
			{ type: "text", text: 'beacon "escape"' },
			{ type: "image", mimeType: "image/png", data: "AA==" },
		]),
		echo("newest", "fork", "beacon newest echo"),
	]);
	for (const query of [
		"beacon",
		"İstanbul",
		"kelvin 🐴",
		'beacon "escape"',
		"call id",
		"execution arguments",
		"arguments error",
		"1 image",
		"[",
	]) {
		const expected = await fullScan(file, query);
		assert.ok(expected.length > 0, query);
		let cursor: string | undefined;
		for (const [index, hit] of expected.entries()) {
			const result = await search(query, cursor);
			assert.deepEqual(result.hits[0], hit);
			const partial = cursorFor(result.key, hit, hit.headerLength);
			assert.deepEqual((await search(query, partial)).hits[0], hit);
			const params = { op: "search", all: true, query, limit: 1 } as const;
			const actual = searchPage(result, params, host, new PageReservations(() => 0));
			const oracle = searchPage(
				{ ...result, hits: expected.slice(index) },
				params,
				host,
				new PageReservations(() => 0),
			);
			assert.deepEqual(actual, oracle);
			const body = actual.content[0];
			assert.ok(body?.type === "text");
			cursor = body.text.match(/continue with cursor "([^"]+)"/u)?.[1];
			assert.equal(cursor !== undefined, index + 1 < expected.length);
		}
	}
});

await test("a cursor inside a search excerpt repeats the speaker outside the remaining text", async (t) => {
	const { write, search } = fixture(t);
	write([user("one", null, "beacon survives")]);
	const first = await search("beacon");
	const [hit] = first.hits;
	assert.ok(hit);
	const cursor = cursorFor(first.key, hit, hit.text.indexOf("survives"));
	const page = searchPage(
		await search("beacon", cursor),
		{ op: "search", all: true, query: "beacon", cursor },
		host,
		new PageReservations(() => 0),
	);
	const [body] = page.content;
	assert.ok(body?.type === "text");
	assert.match(body.text, /from char \d+\] \[user\] survives$/u);
});

await test("cached offsets follow visibility changes, appended lines, and same-size replacements", async (t) => {
	const { file, write, search } = fixture(t);
	const visible = user("visible", null, "beacon visible");
	write([
		visible,
		user("second", "visible", "beacon two"),
		user("third", "second", "beacon three"),
		echo("echo", "third", "beacon"),
		echo("last", "echo", "beacon"),
	]);
	assert.equal((await search("beacon")).skipped, 0);
	assert.equal(
		(await search("beacon", undefined, [{ sourceEntry: visible, messages: [visible.message] }]))
			.skipped,
		1,
	);
	assert.deepEqual((await search("absent")).hits, []);
	appendFileSync(file, `\n${JSON.stringify(user("added", "last", "absent"))}\n`);
	assert.match((await search("absent")).hits[0]?.id ?? "", /^added@/u);
	write([user("start", null, "beacon")]);
	utimesSync(file, new Date(1000), new Date(1000));
	assert.match((await search("beacon")).hits[0]?.id ?? "", /^start@/u);
	write([user("other", null, "absent")]);
	utimesSync(file, new Date(2000), new Date(2000));
	assert.deepEqual((await search("beacon")).hits, []);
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
	{ skip: spawnSync("rg", ["--version"]).status !== 0 },
	async (t) => {
		const { file, write, search } = fixture(t);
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
		assert.ok((reads.get(file) ?? 0) > 4 * 1024 * 1024);
		reads.clear();
		assert.deepEqual(await search("beacon"), first);
		const bytes = reads.get(file) ?? 0;
		assert.ok(bytes > 0 && bytes < 256 * 1024, `warm page read ${bytes} bytes`);
	},
);

for (const mode of ["streaming", "indexed"]) {
	await test(`${mode} history skips a journal removed immediately before open`, async (t) => {
		const { file, write } = fixture(t);
		write([user("gone", null, "needle")]);
		const info = await fs.stat(file);
		const { open } = fs;
		const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
			if (args[0] === file) {
				await fs.unlink(file);
			}
			return open(...args);
		});
		syncBuiltinESMExports();
		try {
			if (mode === "streaming") {
				assert.deepEqual(await fullScan(file, "needle"), []);
			} else {
				await searchIndexed(file, { info, starts: [0] }, undefined, {
					needed: () => "all",
					match: () => assert.fail("removed journal produced a hit"),
				});
			}
			assert.equal(spy.mock.callCount(), 1);
		} finally {
			spy.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

await test("searchIndexed rejects a journal replaced between stat and open so streaming runs instead", async (t) => {
	const { file, write } = fixture(t);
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

await test(
	"repeating a search across many small journals reuses their indexes",
	{ skip: spawnSync("rg", ["--version"]).status !== 0 },
	async (t) => {
		const { dir, write, search } = fixture(t);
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
	{ skip: spawnSync("rg", ["--version"]).status !== 0 },
	async (t) => {
		const { file, write, search } = fixture(t);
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
