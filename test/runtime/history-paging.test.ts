import assert from "node:assert/strict";
import { mkdirSync, realpathSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { cursorFor, decodeCursor, MAX_HISTORY_CURSOR_LENGTH } from "../../src/history-cursor.ts";
import { windowProjection, toWindowedEntry } from "../../src/history-entries.ts";
import { historyReadPage, searchPage } from "../../src/history-pages.ts";
import { PageReservations, type PageAccess } from "../../src/paging.ts";
import type { TextResult } from "../../src/ui/display.ts";
import type { HistoryHit } from "../../src/core-contracts.ts";
import { requireValue } from "../harness.ts";
import {
	historySearchPage,
	branchContext,
	setup,
	toolText,
	pageContext,
	archivedId,
	writeArchive,
	run,
	usageContext,
} from "../posthorse-helpers.ts";
import { encodedCwd } from "../../src/session-project-scope.ts";
import { historyRoot, historyUser } from "./history-fixtures.ts";

const host = {
	getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
	getContextUsage: () => undefined,
	getSystemPrompt: () => "History regression fixture",
};
function fail(message: string): never {
	throw new Error(message);
}
function pageText(page: TextResult): string {
	const block = page.content[0];
	assert.equal(block?.type, "text");
	return block.text;
}
function pageBudget(chars: number): PageAccess {
	return {
		deliver: (_host, _request, build) => build(chars),
		error: (_host, message) => fail(message),
		notes: () => fail("unexpected notes page"),
	};
}
function continuation(output: string): string {
	return requireValue(output.match(/continue with cursor "([^"]+)"/u)?.[1]);
}
await test("history cursors finish partial headers and progress past growing lookup echoes", async () => {
	const { tools, handlers, context: base } = await setup();
	const branch: Record<string, unknown>[] = [
		{
			type: "message",
			id: "old",
			timestamp: "1",
			message: { role: "user", content: "needle oldest" },
		},
		{
			type: "message",
			id: "long",
			parentId: "old",
			timestamp: "T".repeat(4000),
			message: { role: "user", content: "needle long metadata" },
		},
		{
			type: "message",
			id: "echo",
			parentId: "long",
			message: {
				role: "toolResult",
				toolName: "history",
				content: "needle prior lookup",
			},
		},
	];
	const context = pageContext(
		handlers,
		branchContext(usageContext(base, 100_000, 98_700, 16_384, false), { branch }),
	);
	let cursor: string | undefined;
	let recovered = "";
	const returned: string[] = [];
	let pages = 0;
	for (; pages < 20; pages++) {
		requireValue(handlers.get("turn_start"))({}, context);
		branch.push({
			type: "message",
			id: `call-${pages}`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "needle", cursor },
					},
				],
			},
		});
		const result = await run(
			tools,
			"history",
			{ op: "search", query: "needle", limit: 1, cursor },
			context,
		);
		const { output, body, id } = historySearchPage(result);
		returned.push(id);
		if (id === "old" || id === "long") {
			recovered += body.replace(/^\[entry [^;]+; from char \d+\] /, "");
		}
		branch.push({
			type: "message",
			id: `result-${pages}`,
			message: { role: "toolResult", toolName: "history", content: output },
		});
		const next = output.match(
			/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
		)?.[1];
		assert.notEqual(next, cursor ?? "never", "every continued page advances");
		if (next === undefined) {
			break;
		}
		cursor = next;
	}
	assert.ok(
		pages < 20,
		`new echoes must not keep the search alive forever: ${JSON.stringify(returned)}`,
	);
	assert.match(
		recovered,
		new RegExp(`T{4000} \\[window initial\\] \\[long\\] \\[user\\] needle long metadata`),
	);
	assert.equal(recovered.match(/\[old\] \[user\] needle oldest/g)?.length, 1);
	assert.equal(returned.filter((id) => id === "echo").length, 1);
	assert.equal(returned.filter((id) => id === "old").length, 1);
	for (const params of [
		{ query: "different", cursor },
		{ query: "needle", cursor, all: true },
		{ query: "needle", cursor: "not-json" },
	]) {
		requireValue(handlers.get("turn_start"))({}, context);
		await assert.rejects(
			run(tools, "history", { op: "search", ...params }, context),
			/Invalid history cursor/,
		);
	}
});

await test("all-session cursors retain ranking and per-file entries across pages", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const { tools, handlers, context: base } = await setup();
	const original = {
		type: "message",
		id: "shared",
		message: { role: "user", content: "needle shared ancestor" },
	};
	const older = [
		original,
		{
			type: "message",
			id: "older",
			message: { role: "user", content: "needle older source" },
		},
	];
	const current: Record<string, unknown>[] = [
		original,
		{
			type: "message",
			id: "newer",
			message: { role: "user", content: "needle newer source" },
		},
		{
			type: "message",
			id: "prior-echo",
			message: { role: "toolResult", toolName: "notes", content: "needle prior echo" },
		},
	];
	const oldFile = join(dir, "old.jsonl"),
		activeFile = join(dir, "current.jsonl");
	writeArchive(oldFile, older.map((entry) => JSON.stringify(entry)).join("\n"));
	const context = branchContext(base, { sessionDir: dir });
	let cursor: string | undefined;
	const ids: string[] = [];
	for (let page = 0; page < 20; page++) {
		requireValue(handlers.get("turn_start"))({}, context);
		current.push({
			type: "message",
			id: `lookup-${page}`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "needle", cursor },
					},
				],
			},
		});
		writeArchive(activeFile, current.map((entry) => JSON.stringify(entry)).join("\n"));
		utimesSync(oldFile, new Date(1000), new Date(1000));
		utimesSync(activeFile, new Date(2000 + page), new Date(2000 + page));
		const result = await run(
			tools,
			"history",
			{ op: "search", query: "needle", limit: 1, all: true, cursor },
			context,
		);
		const text = toolText(result);
		ids.push(
			requireValue(requireValue(text.match(/^[^\n]*?\[window [^\]]+\] \[([^\]]+)\]/))[1]),
		);
		current.push({
			type: "message",
			id: `result-${page}`,
			message: { role: "toolResult", toolName: "history", content: text },
		});
		const next = text.match(
			/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
		)?.[1];
		if (next === undefined) {
			break;
		}
		cursor = next;
	}
	assert.deepEqual(ids.slice(0, 3), [
		archivedId("newer", "current.jsonl"),
		archivedId("shared", "current.jsonl"),
		archivedId("older", "old.jsonl"),
	]);
	assert.equal(new Set(ids).size, ids.length);
	assert.ok(
		ids.includes(archivedId("shared", "old.jsonl")),
		"copied entries keep distinct file references",
	);
	assert.ok(
		ids.includes(archivedId("prior-echo", "current.jsonl")),
		"pagination reaches the oldest echo and terminates",
	);
	assert.ok(ids.length < 20);
});

await test("non-persisting history pages across active and archived entries, original before echo", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const peer = SessionManager.create(dir, join(dir, "sessions", encodedCwd(dir)));
	const archived = peer.appendMessage({ role: "user", content: "needle peer", timestamp: 1 });
	peer.appendMessage(fauxAssistantMessage("done"));
	const manager = SessionManager.inMemory(dir);
	const active = manager.appendMessage({ role: "user", content: "needle active", timestamp: 1 });
	const echo = manager.appendMessage({
		role: "toolResult",
		toolCallId: "search",
		toolName: "history",
		content: [{ type: "text", text: "needle echo" }],
		isError: false,
		timestamp: 2,
	});
	manager.appendCompaction("after", null, 1000);
	const { tools, context } = await setup();
	const ctx = { ...context, cwd: dir, agentDir: dir, sessionManager: manager };
	const search = { op: "search", query: "needle", limit: 1 };
	assert.ok(toolText(await run(tools, "history", search, ctx)).includes(`[${active}]`));
	let cursor: string | undefined;
	const ids: string[] = [];
	do {
		const { id, output } = historySearchPage(
			await run(tools, "history", { ...search, all: true, cursor }, ctx),
		);
		assert.ok(!ids.includes(id));
		ids.push(id);
		assert.match(toolText(await run(tools, "history", { op: "read", id }, ctx)), /needle/u);
		cursor = output.match(/continue with cursor "([^"]+)"/u)?.[1];
	} while (cursor !== undefined);
	assert.deepEqual(
		ids.map((id) => id.split("@")[0]),
		[active, archived, echo],
	);
});

await test("history ignores stray paging fields and distinguishes the end of an entry from overshooting it", async () => {
	const { tools, context: base } = await setup();
	const branch = ["one", "two"].map((id) => ({
		type: "message",
		id,
		message: { role: "user", content: `needle ${id}` },
	}));
	const context = branchContext(base, { branch });
	const search = async (cursor?: string) =>
		historySearchPage(
			await run(
				tools,
				"history",
				{ op: "search", query: "needle", limit: 1, cursor, offset: 5 },
				context,
			),
		);
	const first = await search();
	assert.equal(first.id, "two");
	assert.match(first.output, /Search uses cursor, not offset/);
	const cursor = requireValue(first.output.match(/continue with cursor "([^"]+)"/)?.[1]);
	const next = await search(cursor);
	assert.equal(next.id, "one");
	assert.match(next.output, /Search uses cursor, not offset/);
	const read = async (offset: number) =>
		toolText(
			await run(tools, "history", { op: "read", id: next.id, limit: 1, offset }, context),
		);
	const entry = await read(0);
	assert.match(entry, /\[user\] needle one/);
	assert.match(entry, /\[Omit limit for history read/);
	const end = "[user] needle one".length;
	assert.match(await read(end), /End of history entry "one"/);
	assert.match(await read(end + 1), /Offset \d+ is past the end of history entry "one"/);
});

await test("history text and image end offsets remain independently readable", async () => {
	const { tools, context: base } = await setup();
	const image = { type: "image", mimeType: "image/png", data: "AA==" };
	const context = branchContext(base, {
		branch: [
			historyUser("text", "alpha beta"),
			{
				type: "message",
				id: "mixed",
				message: { role: "user", content: [{ type: "text", text: "with pic" }, image] },
			},
		],
	});
	const read = (id: string, params: Record<string, unknown>) =>
		run(tools, "history", { op: "read", id, ...params }, context);
	const end = "[user] with pic\n[1 image: image/png]".length;
	assert.match(
		toolText(await read("text", { imageOffset: 1 })),
		/Image offset 1 is past the end of history entry "text" \(0 images\)/u,
	);
	assert.match(
		toolText(await read("mixed", { offset: end, imageOffset: 1 })),
		/End of history entry "mixed" .*Restart with offset 0 and imageOffset 0/u,
	);
	assert.deepEqual((await read("mixed", { offset: end, imageOffset: 0 })).content.slice(1), [
		image,
	]);
});

await test("search pages only reserve cursors for reached hits and resume across large labels", () => {
	const params = { op: "search", query: "needle" } as const;
	const hit = (id: string, body: string, continuationLabel = " [user]"): HistoryHit => ({
		id,
		priority: 0,
		text: body,
		headerLength: 0,
		continuationLabel,
	});
	const normal = hit("normal", "normal needle");
	const tooLarge = hit("x".repeat(2000), "later needle");
	const key = "key";
	const page = (
		hits: readonly HistoryHit[],
		limit: number,
		cursor?: ReturnType<typeof decodeCursor>,
		chars = 1000,
	) =>
		pageText(
			searchPage({ hits, skipped: 0, cursor, key, limit }, params, host, pageBudget(chars)),
		);
	const first = page([normal, tooLarge], 1);
	assert.match(first, /^normal needle/u);
	assert.equal(decodeCursor(continuation(first), key)?.[0], normal.id);
	assert.throws(() => page([tooLarge, normal], 1), /too large for pagination/u);
	const fitting = hit("x".repeat(460), `${"x".repeat(460)} needle`);
	assert.equal(page([fitting], 1), fitting.text);
	const custom = hit("custom", "z".repeat(1150), ` [custom:${"z".repeat(1100)}]`);
	const partial = decodeCursor(continuation(page([custom], 1)), key);
	const resumed = page([custom], 1, partial);
	assert.match(resumed, /^\[entry custom; from char \d+\] z+/u);
	assert.ok(resumed.length <= 1000);
});

await test("search fragmentation stays within a UTF-16 budget even at a surrogate boundary", () => {
	const key = "key";
	const hit: HistoryHit = {
		id: "x",
		priority: 0,
		text: "📨".repeat(100),
		headerLength: 0,
		continuationLabel: " [user]",
	};
	const anchor = cursorFor(key, hit, 2);
	const cursor = decodeCursor(anchor, key);
	const prefix = "[entry x; from char 2] ";
	const footerLength =
		`\n[More results; continue with cursor "${cursorFor(key, hit, hit.text.length)}" and the same query/scope.]`
			.length;
	// Including the optional label leaves only one unit, not enough for the first pair.
	const budget = prefix.length + hit.continuationLabel.length + 1 + footerLength;
	const result = pageText(
		searchPage(
			{ hits: [hit], skipped: 0, cursor, key, limit: 1 },
			{ op: "search", query: "x" },
			host,
			pageBudget(budget),
		),
	);
	assert.ok(result.length <= budget && result.isWellFormed());
	assert.ok(result.startsWith(`${prefix}${"📨".repeat(4)}\n`));
	assert.equal(decodeCursor(continuation(result), key)?.[2], 10);
});

await test("read pages resolve explicit undefined data and do not spend text budget on missing blobs", () => {
	const blob = {
		type: "image",
		mimeType: "image/png",
		data: undefined,
		blobRef: `${"a".repeat(64)}.png`,
	};
	const entry = {
		...historyUser("images", ""),
		message: {
			role: "user",
			content: [
				{ type: "text", text: "x".repeat(25_000) },
				...Array.from({ length: 9 }, () => blob),
			],
		},
	};
	const item = requireValue(toWindowedEntry(entry, windowProjection()(entry)));
	const params = { op: "read", id: "images" } as const;
	const missing = historyReadPage(
		item,
		params,
		{ host, pages: pageBudget(40_000) },
		{ readBlob: () => undefined },
	);
	assert.equal(missing.details?.kind, "history-read");
	assert.equal(missing.details.end, item.text.length);
	assert.equal(missing.details.imageEnd, 9);
	assert.match(pageText(missing), /Attachment 9 unavailable/u);
	assert.equal(missing.content.length, 1);
	const recovered = historyReadPage(
		item,
		params,
		{ host, pages: pageBudget(1000) },
		{ readBlob: () => "AA==" },
	);
	assert.deepEqual(recovered.content.slice(1), [
		{ type: "image", mimeType: "image/png", data: "AA==" },
	]);
});

await test("read pages bound repeated skill labels without hiding first and last guide positions", () => {
	const body = Array.from(
		{ length: 12 },
		(_, i) => `<skill name="skill${i}" location="s.md">\nBody ${i}\n</skill>`,
	).join("\n\n");
	const entry = historyUser("skills", body);
	const item = requireValue(toWindowedEntry(entry, windowProjection()(entry)));
	const result = pageText(
		historyReadPage(item, { op: "read", id: entry.id }, { host, pages: pageBudget(1000) }),
	);
	assert.equal(result.match(/\[skill source/gu)?.length, 2);
	assert.ok(result.endsWith(item.text));
});

await test("cursor decoding rejects an overlength token and a noncanonical base64url alias", () => {
	const key = "test-scope";
	const long = cursorFor(key, { id: "x".repeat(MAX_HISTORY_CURSOR_LENGTH), priority: 0 }, 0);
	assert.throws(() => decodeCursor(long, key), /Invalid cursor encoding/u);
	const bytes = Buffer.from('["anchor",0,10,"test-scope"]');
	const encoded = bytes.toString("base64url");
	assert.notEqual(bytes.length % 3, 0);
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	const value = alphabet.indexOf(encoded.slice(-1));
	const alias = encoded.slice(0, -1) + alphabet.charAt(value + 1);
	assert.deepEqual(Buffer.from(alias, "base64url"), bytes);
	assert.deepEqual(decodeCursor(encoded, key), ["anchor", 0, 10, key]);
	assert.throws(() => decodeCursor(alias, key), /Invalid cursor encoding/u);
});

await test("all-session history cursors fit the declared limit for nested session files", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const source = join("a".repeat(180), "b".repeat(180), "newest.jsonl");
	const nested = join(dir, "a".repeat(180), "b".repeat(180));
	mkdirSync(nested, { recursive: true });
	for (const [file, id, time] of [
		[join(nested, "newest.jsonl"), "newest", 2_000],
		[join(dir, "older.jsonl"), "older", 1_000],
	] as const) {
		writeArchive(
			file,
			JSON.stringify({
				type: "message",
				id,
				parentId: null,
				message: { role: "user", content: "needle" },
			}),
		);
		utimesSync(file, new Date(time), new Date(time));
	}
	const { tools, context: base } = await setup();
	const context = branchContext(base, { sessionDir: dir });
	const first = toolText(
		await run(
			tools,
			"history",
			{ op: "search", query: "needle", all: true, limit: 1 },
			context,
		),
	);
	assert.ok(first.includes(`[${archivedId("newest", source)}]`));
	const cursor = first.match(/\[More results; continue with cursor "([^"]+)"/)?.[1];
	assert.notEqual(cursor, undefined);
	assert.ok(requireValue(cursor).length <= 512);
	const next = toolText(
		await run(
			tools,
			"history",
			{ op: "search", query: "needle", all: true, limit: 1, cursor },
			context,
		),
	);
	assert.ok(next.includes(`[${archivedId("older", "older.jsonl")}]`));
	assert.ok(first.includes("[subagent]"), "nested session hits are marked as child runs");
	assert.ok(!next.includes("[subagent]"), "top-level session hits carry no subagent marker");
	const read = toolText(
		await run(tools, "history", { op: "read", id: archivedId("newest", source) }, context),
	);
	assert.ok(read.includes(`[subagent] [window initial] [${archivedId("newest", source)}]`));
	assert.ok(read.endsWith("[user] needle"));
});

await test("searchPage errors when an oversized entry id cannot fit even one hit and decodeCursor rejects invalid or mismatched cursors", async () => {
	// A 500-char ID can fit alone but cannot fit together with its continuation cursor.
	const oversizedId = "x".repeat(500);
	const key = "scope-key";
	const hit = {
		id: oversizedId,
		priority: 0 as const,
		text: `[window initial] [${oversizedId}] [user] needle payload`,
		continuationLabel: " [user]",
		headerLength: 20 + oversizedId.length,
	};
	const tightHost = {
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 95_000, contextWindow: 100_000, percent: 95 }),
		getSystemPrompt: () => "Oversized id pagination",
	};
	assert.throws(
		() =>
			searchPage(
				{
					hits: [hit, { ...hit, id: "older" }],
					skipped: 0,
					cursor: undefined,
					key,
					limit: 10,
				},
				{ op: "search", query: "needle" },
				tightHost,
				new PageReservations(() => 0),
			),
		/History entry id is too large for pagination\./u,
	);

	// Direct decodeCursor validation across malformed encodings, bad tuples, invalid fields, and mismatched scopes.
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	assert.equal(decodeCursor(undefined, key), undefined);
	assert.equal(decodeCursor("", key), undefined);
	for (const bad of [
		"   ",
		"!!!not-json!!!",
		encode("not-a-tuple"),
		encode(["e1", 0, 0]),
		encode(["e1", 0, 0, key, "extra"]),
		encode(["", 0, 0, key]),
		encode([123, 0, 0, key]),
		encode(["e1", 2, 0, key]),
		encode(["e1", -1, 0, key]),
		encode(["e1", "0", 0, key]),
		encode(["e1", 0, -1, key]),
		encode(["e1", 0, 1.5, key]),
		encode(["e1", 0, Number.MAX_SAFE_INTEGER + 1, key]),
		encode(["e1", 0, 0, "other-scope-key"]),
	]) {
		assert.throws(() => decodeCursor(bad, key), `must reject malformed cursor: ${bad}`);
	}
	const valid = cursorFor(key, { id: "e1", priority: 0 }, 12);
	assert.deepEqual(decodeCursor(valid, key), ["e1", 0, 12, key]);
	// Strict base64url rejects non-alphabet characters (e.g. "$") that Buffer.from silently strips.
	assert.throws(
		() => decodeCursor(`${valid.slice(0, 4)}$${valid.slice(4)}`, key),
		/Invalid cursor encoding\./u,
	);

	// End-to-end tool rejection for cross-query and cross-scope (all: false vs all: true) cursor reuse,
	// plus verifying a 400-char entry id emits a cursor accepted by the history tool schema.
	const { tools, context: base } = await setup();
	const longId = "a".repeat(400);
	const context = branchContext(base, {
		branch: [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "1",
				message: { role: "user", content: "cursor-alpha shared" },
			},
			{
				type: "message",
				id: longId,
				parentId: "m1",
				timestamp: "2",
				message: { role: "user", content: "cursor-alpha shared" },
			},
		],
	});
	const page = toolText(
		await run(tools, "history", { op: "search", query: "cursor-alpha", limit: 1 }, context),
	);
	const cursor = requireValue(page.match(/continue with cursor "([^"]+)"/u)?.[1]);
	assert.ok(cursor.length > 512, `expected 400-char id cursor > 512 chars, got ${cursor.length}`);
	const nextPage = toolText(
		await run(
			tools,
			"history",
			{ op: "search", query: "cursor-alpha", cursor, limit: 1 },
			context,
		),
	);
	assert.match(nextPage, /\[m1\] \[user\] cursor-alpha shared/u);
	await assert.rejects(
		() => run(tools, "history", { op: "search", query: "shared", cursor, limit: 1 }, context),
		/Invalid history cursor or changed query\/scope/u,
	);
	await assert.rejects(
		() =>
			run(
				tools,
				"history",
				{ op: "search", query: "cursor-alpha", all: true, cursor, limit: 1 },
				context,
			),
		/Invalid history cursor or changed query\/scope/u,
	);

	// Even with generous page capacity, searchPage never emits a cursor exceeding schema maxLength.
	const hugeId = "z".repeat(2_000);
	const generousHost = {
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 1_000, contextWindow: 200_000, percent: 1 }),
		getSystemPrompt: () => "Huge id pagination",
	};
	assert.throws(
		() =>
			searchPage(
				{
					hits: [
						{
							id: hugeId,
							priority: 0,
							text: `[window initial] [${hugeId}] [user] needle 1`,
							continuationLabel: " [user]",
							headerLength: 20 + hugeId.length,
						},
						{
							id: "second",
							priority: 0,
							text: "[window initial] [second] [user] needle 2",
							continuationLabel: " [user]",
							headerLength: 26,
						},
					],
					skipped: 0,
					cursor: undefined,
					key,
					limit: 1,
				},
				{ op: "search", query: "needle", limit: 1 },
				generousHost,
				new PageReservations(() => 0),
			),
		/History entry id is too large for pagination\./u,
	);
});
