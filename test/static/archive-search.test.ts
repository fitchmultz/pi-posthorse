import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { commandGroups, MAX_INDEX_ROWS, ripgrepFilter } from "../../src/archive-filter.ts";
import { searchIndexed } from "../../src/archive-index.ts";
import type { HistoryHit, ProjectedEntry } from "../../src/contracts.ts";
import { cursorFor } from "../../src/history-cursor.ts";
import { historyHit } from "../../src/history-entries.ts";
import { searchPage } from "../../src/history-pages.ts";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { shortKey } from "../../src/message-text.ts";
import { PageReservations } from "../../src/paging.ts";
import { ripgrepArgumentBudget } from "../../src/paths.ts";
import { needleLines, prefilterNeedles, sessionWindowEntries } from "../../src/session-files.ts";
import { parseSessionLine } from "../../src/session-lines.ts";
import { branchContext, run, setup, toolText } from "../posthorse-helpers.ts";

const hasRipgrep = spawnSync("rg", ["--version"], { timeout: 5_000 }).status === 0;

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
	{ skip: !hasRipgrep },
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

await test("indexed history retries a transient EOF and evicts a warm index on mid-read truncation", async (t) => {
	const { dir, file, write } = fixture(t);
	write([user("hit", null, `beacon ${"x".repeat(1_100_000)}`)]);
	const alias =
		process.platform === "win32" ? file.toUpperCase() : `${dir}${sep}.${sep}archive.jsonl`;
	const info = await fs.stat(file);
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
				const value = await read(...params);
				return mode === "short-build" && reads === 2 ? { ...value, bytesRead: 0 } : value;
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
	const { file, write } = fixture(t);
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
	const { file, write } = fixture(t);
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
	const { file } = fixture(t);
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

await test(
	"repeating a search across many small journals reuses their indexes",
	{ skip: !hasRipgrep },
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
	{ skip: !hasRipgrep },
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

await test(
	"warm indexed search skips unrelated context_edits, skips unused skipped counts on cursor pages, and stops early for priority-1 cursors",
	{ skip: !hasRipgrep },
	async (t) => {
		const { write, search } = fixture(t);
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
			parsedEdits = 0;
			parsedVisible = 0;
			parsedEchoes = 0;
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

await test("streaming and indexed search agree on ancestry across a malformed matching line", async (t) => {
	const { file, search } = fixture(t);
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id: "malformed-parity",
		cwd: file.slice(0, file.lastIndexOf("/")),
		timestamp: "2026-01-01T00:00:00Z",
	});
	const lines = [
		header,
		JSON.stringify({
			type: "compaction",
			id: "win-1",
			parentId: null,
			details: { posthorse: 1, reason: "explicit" },
			summary: "window boundary",
		}),
		// Valid entryHead prefix, matching query "beacon", but truncated malformed JSON!
		'{"type":"message","id":"broken","parentId":"win-1","message":{"role":"user","content":"beacon truncated',
		JSON.stringify(user("child", "broken", "beacon child survives")),
	];
	writeFileSync(file, `${lines.join("\n")}\n`);

	const streamed: HistoryHit[] = [];
	const needles = prefilterNeedles("beacon");
	const matcher = needles === undefined ? undefined : needleLines(needles);
	for await (const item of sessionWindowEntries(file, undefined, undefined, matcher)) {
		const hit = historyHit(item, "beacon", { source: "archive.jsonl" });
		if (hit !== undefined) {
			streamed.push(hit);
		}
	}
	const indexed = (await search("beacon", undefined, [], 10)).hits;
	assert.equal(streamed.length, 1);
	assert.match(streamed[0]?.text ?? "", /\[window win-1\] \[child@/u);
	assert.deepEqual(indexed, streamed);
});

await test(
	"ripgrepFilter caches both 65,536 offsets and the decision to stream 65,537 offsets",
	{ skip: !hasRipgrep },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "posthorse-max-rows-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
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

		// commandGroups accounts for per-path quoting headroom (+2) + separator (+1).
		const groups = commandGroups(["aaaa", "bbbb"], 10);
		assert.deepEqual(groups, [["aaaa"], ["bbbb"]]);
		assert.ok(ripgrepArgumentBudget("win32", 4_000) < ripgrepArgumentBudget("win32", 0));
	},
);

await test("history read finds space-formatted JSONL ids and JSON-escaped qualified ids", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-spaced-id-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "spaced.jsonl");
	writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id: "s1", cwd: dir }),
			'{ "type": "message", "id": "spaced-id-42", "parentId": null, "message": { "role": "user", "content": "pretty formatted entry" } }',
			'{"type":"message","id":"esca\\u0070ed","parentId":"spaced-id-42","message":{"role":"user","content":"neutral id entry"}}',
		].join("\n") + "\n",
	);
	const { tools, context: base } = await setup();
	const rawContext = branchContext(base, {
		cwd: dir,
		sessionDir: dir,
		sessionFile: undefined,
		branch: [],
	});
	const context = {
		...rawContext,
		sessionManager: {
			...rawContext.sessionManager,
			getHeader: () => ({
				type: "session" as const,
				version: 3,
				id: "current",
				timestamp: "2026-01-01T00:00:00Z",
				cwd: dir,
			}),
		},
	};
	const result = toolText(
		await run(tools, "history", { op: "read", id: "spaced-id-42" }, context),
	);
	assert.match(result, /pretty formatted entry/u);
	const fileKey = shortKey("spaced.jsonl");
	const qualified = toolText(
		await run(tools, "history", { op: "read", id: `spaced-id-42@${fileKey}` }, context),
	);
	assert.match(qualified, /pretty formatted entry/u);
	const escaped = toolText(
		await run(tools, "history", { op: "read", id: `escaped@${fileKey}` }, context),
	);
	assert.match(escaped, /neutral id entry/u);
	const unqualified = toolText(
		await run(tools, "history", { op: "read", id: "escaped" }, context),
	);
	assert.match(unqualified, /neutral id entry/u);
});

await test(
	"ripgrep recovers healthy hits and misses after a file vanishes",
	{ skip: !hasRipgrep },
	async (t) => {
		const { dir, file, write } = fixture(t);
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
		const { dir, file, write } = fixture(t);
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
	const { dir, file, write } = fixture(t);
	write([user("hit", null, "beacon")]);
	const paths = ["雪雪", "宙宙"];
	assert.deepEqual(
		commandGroups(paths, 14),
		process.platform === "win32" ? [paths] : paths.map((path) => [path]),
	);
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

await test("archived compaction and branch summaries preserve provider summary metadata", () => {
	const prefix = { block: { type: "compaction", content: "A short summary." } };
	const window = { block: { type: "compaction", encrypted_content: "opaque" } };
	assert.deepEqual(
		parseSessionLine(JSON.stringify({ type: "compaction", providerSummary: prefix }))
			?.providerSummary,
		prefix,
	);
	assert.deepEqual(
		parseSessionLine(JSON.stringify({ type: "branch_summary", providerSummary: window }))
			?.providerSummary,
		window,
	);
});

await test("generated provider summary labels prefilter on the archived metadata field", () => {
	for (const query of [
		"provider summary",
		"provider summary: prefix",
		"provider summary: window (encrypted content)",
	]) {
		assert.equal(prefilterNeedles(query)?.includes('"providerSummary"'), true, query);
	}
});

await test("archive prefilters preserve escaped text and whitespace-formatted label matches", async (t) => {
	const { file, search } = fixture(t);
	const first = { type: "session", version: 3, id: "archive", cwd: file };
	const entries = [
		user("slash", null, "https://example.com/path"),
		user("mime", "slash", "image/png"),
		user("media", "mime", [{ type: "image", data: "abcd", mimeType: "image/png" }]),
		{
			type: "message",
			id: "bash",
			parentId: "media",
			message: {
				role: "bashExecution",
				command: "ls",
				output: "result",
				excludeFromContext: true,
			},
		},
		{
			type: "message",
			id: "call",
			parentId: "bash",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", name: "shell", id: "lookup", arguments: {} }],
			},
		},
		{
			type: "custom_message",
			id: "custom",
			parentId: "call",
			content: "mystery",
			display: true,
		},
		user("escaped", "custom", "header"),
	];
	const lines = [first, ...entries].map((entry) =>
		JSON.stringify(entry)
			.replaceAll('":', '": ')
			.replaceAll("/", "\\/")
			.replace('"header"', '"\\u0068eader"'),
	);
	writeFileSync(file, lines.join("\n"));
	for (const query of [
		"https://example.com/path",
		"image/png",
		"1 image",
		"excluded from model context by pi",
		"call id",
		"unknown",
		"header",
	]) {
		const expected = await fullScan(file, query);
		assert.ok(expected.length > 0, query);
		assert.deepEqual((await search(query, undefined, [], 20)).hits, expected, query);
		const needles = prefilterNeedles(query);
		assert.ok(needles !== undefined, query);
		const filtered: HistoryHit[] = [];
		for await (const entry of sessionWindowEntries(
			file,
			undefined,
			undefined,
			needleLines(needles),
		)) {
			const hit = historyHit(entry, query, { source: "archive.jsonl" });
			if (hit !== undefined) {
				filtered.unshift(hit);
			}
		}
		assert.deepEqual(
			filtered.sort((a, b) => a.priority - b.priority),
			expected,
			query,
		);
	}
});

await test("sessionWindowEntries reuses UTF-8 StringDecoder cleanly across split multi-byte chunk boundaries", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-utf8-split-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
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

	const raw = readFileSync(file);
	assert.equal(raw[boundary - 1], 0xc3);
	assert.equal(raw[boundary], 0x89);
	assert.equal(raw[2 * boundary - 2], 0xf0);
	assert.equal(raw[2 * boundary - 1], 0x9f);

	const matcher = needleLines(["éclair"]);
	assert.equal(matcher.encoding, "utf8");
	const ids: string[] = [];
	for await (const item of sessionWindowEntries(file, undefined, undefined, matcher)) {
		ids.push(item.entry.id ?? "");
	}
	assert.deepEqual(ids, ["line1", "line2", "line3"]);
});
