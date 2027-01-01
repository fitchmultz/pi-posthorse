import assert from "node:assert/strict";
import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { cursorFor } from "../../src/history-cursor.ts";
import { searchPage } from "../../src/history-pages.ts";
import { PageReservations } from "../../src/paging.ts";
import { needleLines, prefilterNeedles } from "../../src/session-files.ts";
import { archiveSearchFixture, echo, fullScan, user } from "./archive-search-fixture.ts";

const host = {
	getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
	getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
	getSystemPrompt: () => "Archive search",
};

await test("project pages equal an unfiltered scan through forks, compactions, recovery calls, edits and Unicode", async (t) => {
	const { file, write, search } = archiveSearchFixture(t);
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
	]) {
		const expected = await fullScan(file, query);
		assert.ok(expected.length > 0, query);
		let cursor: string | undefined;
		for (const [index, hit] of expected.entries()) {
			const result = await search(query, cursor);
			assert.deepEqual(result.hits[0], hit);
			const params = { op: "search", all: true, query, limit: 1 } as const;
			const actual = searchPage(result, params, host, new PageReservations(() => 0));
			const body = actual.content[0];
			assert.ok(body?.type === "text");
			cursor = body.text.match(/continue with cursor "([^"]+)"/u)?.[1];
			assert.equal(cursor !== undefined, index + 1 < expected.length);
		}
	}
});

await test("a cursor inside a search excerpt repeats the speaker outside the remaining text", async (t) => {
	const { write, search } = archiveSearchFixture(t);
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
	const { file, write, search } = archiveSearchFixture(t);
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

await test("streaming and indexed search agree on ancestry across a malformed matching line", async (t) => {
	const { dir, file, search } = archiveSearchFixture(t);
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id: "malformed-parity",
		cwd: dir,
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

	const needles = prefilterNeedles("beacon");
	assert.ok(needles);
	const streamed = await fullScan(file, "beacon", needleLines(needles));
	const indexed = (await search("beacon", undefined, [], 10)).hits;
	assert.equal(streamed.length, 1);
	assert.match(streamed[0]?.text ?? "", /\[window win-1\] \[child@/u);
	assert.deepEqual(indexed, streamed);
});

await test("indexed and streaming history keep a sender whose origin key crosses a journal block", async (t) => {
	const { dir, file, search } = archiveSearchFixture(t);
	const header = `${JSON.stringify({ type: "session", version: 3, id: "split-origin", cwd: dir })}\n`;
	function original(content: string): string {
		const entry = user("original", null, content);
		return JSON.stringify({
			...entry,
			message: { ...entry.message, origin: { kind: "agent", name: "reviewer" } },
		});
	}
	const beforeOrigin = Buffer.byteLength(header) + original("").indexOf('"origin"');
	const edited = JSON.stringify({
		type: "context_edit",
		id: "edited",
		parentId: "original",
		targetId: "original",
		replacement: { content: "beacon edited text" },
	});
	writeFileSync(
		file,
		`${header}${original("x".repeat(1024 * 1024 - beforeOrigin - 3))}\n${edited}\n`,
	);
	const needles = prefilterNeedles("beacon");
	assert.ok(needles);
	const streamed = await fullScan(file, "beacon", needleLines(needles));
	assert.equal(streamed.length, 1);
	assert.match(
		streamed[0]?.text ?? "",
		/\[context_edit\] \[agent:reviewer\] beacon edited text/u,
	);
	assert.deepEqual((await search("beacon", undefined, [], 10)).hits, streamed);
});

await test("archive prefilters preserve escaped text and whitespace-formatted label matches", async (t) => {
	const { dir, file, search } = archiveSearchFixture(t);
	const first = { type: "session", version: 3, id: "archive", cwd: dir };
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
		assert.deepEqual(await fullScan(file, query, needleLines(needles)), expected, query);
	}
});
