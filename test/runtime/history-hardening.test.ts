import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
	EntryLike,
	HistoryHit,
	MessageLike,
	ProjectedEntry,
} from "../../src/core-contracts.ts";
import { cursorFor, decodeCursor, MAX_HISTORY_CURSOR_LENGTH } from "../../src/history-cursor.ts";
import { toWindowedEntry, windowProjection } from "../../src/history-entries.ts";
import { historyReadPage, searchPage } from "../../src/history-pages.ts";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { observeSessionStart } from "../../src/host.ts";
import {
	excerpt,
	journalMedia,
	mediaSummary,
	skillInvocations,
	textOf,
} from "../../src/message-text.ts";
import type { PageAccess } from "../../src/paging.ts";
import type { TextResult } from "../../src/ui/display.ts";
import { requireValue } from "../harness.ts";
import {
	archivedId,
	branchContext,
	run,
	setup,
	toolText,
	writeArchive,
} from "../posthorse-helpers.ts";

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
function user(id: string, content: string) {
	return { type: "message", id, parentId: null, message: { role: "user", content } };
}
function edit(id: string, targetId: string, content: string) {
	return {
		type: "context_edit",
		id,
		parentId: null,
		timestamp: "2",
		targetId,
		replacement: { content },
	};
}
function echo(id: string) {
	return {
		type: "message",
		id,
		parentId: null,
		message: { role: "toolResult", toolName: "history", content: "needle echo" },
	};
}
function projected(sourceEntry: EntryLike, message: MessageLike): ProjectedEntry {
	return { sourceEntry, messages: [message] };
}
function fixtureDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-history-hardening-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
function historySource(
	dir: string,
	branch: readonly EntryLike[],
	projection: readonly ProjectedEntry[] = [],
	currentFile?: string,
): HistorySource {
	const scope = { dir, cwd: process.cwd(), currentFile };
	return {
		launchScope: scope,
		projectScope: () => scope,
		agentDir: () => join(dir, "agent"),
		branch: () => branch,
		entry: (id) => branch.find((entry) => entry.id === id),
		projection: () => projection,
	};
}
function continuation(output: string): string {
	return requireValue(output.match(/continue with cursor "([^"]+)"/u)?.[1]);
}
async function withoutRipgrep<T>(runWithout: () => Promise<T>): Promise<T> {
	const saved = process.env["PATH"];
	process.env["PATH"] = "";
	try {
		return await runWithout();
	} finally {
		if (saved === undefined) {
			delete process.env["PATH"];
		} else {
			process.env["PATH"] = saved;
		}
	}
}

await test("visibility requires the exact version, role, custom label, and tool identity and error state", async () => {
	const original = user("original", "approve");
	const prior = edit("draft", original.id, "approve");
	const latest = edit("latest", original.id, "do not approve");
	const tool = {
		type: "message",
		id: "tool",
		message: {
			role: "toolResult",
			content: "approve",
			toolName: "bash",
			toolCallId: "call",
			isError: true,
		},
	};
	const otherCall = { ...tool, id: "call" };
	const otherError = { ...tool, id: "error" };
	const custom = {
		type: "custom_message",
		id: "label",
		customType: "review",
		content: "approve",
	};
	const role = user("role", "approve");
	const source = historySource(
		tmpdir(),
		[original, prior, latest, tool, otherCall, otherError, custom, role],
		[
			projected(original, { role: "user", content: latest.replacement.content }),
			{ sourceEntry: latest, messages: [] },
			projected(tool, { ...tool.message, toolName: "read" }),
			projected(otherCall, { ...tool.message, toolCallId: "other" }),
			projected(otherError, { ...tool.message, isError: false }),
			projected(custom, { role: "custom", customType: "reply", content: "approve" }),
			projected(role, { role: "assistant", content: "approve" }),
		],
	);
	const result = await historyMatches(
		source,
		{ op: "search", query: "approve" },
		undefined,
		fail,
	);
	assert.deepEqual(
		result.hits.map(({ id }) => id),
		["role", "label", "error", "call", "tool", "draft", "original"],
	);
	assert.equal(result.skipped, 1);
});

await test("branch search and reads include provider blocks, system sections, and normalized failures", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "compaction",
			id: "checkpoint",
			summary: "ordinary record",
			providerSummary: { block: { type: "compaction", content: "Provider note" } },
		},
		{
			type: "branch_summary",
			id: "window",
			providerSummary: {
				block: { type: "compaction", encrypted_content: "opaque-provider-secret" },
			},
		},
		{
			type: "message",
			id: "prompt",
			message: {
				role: "system",
				content: "Base prompt",
				sections: { rules: "Extra directive", deleted: null },
			},
		},
		{
			type: "message",
			id: "tool",
			message: { role: "toolResult", toolName: "", content: [], isError: true },
		},
		{
			type: "message",
			id: "assistant",
			message: { role: "assistant", stopReason: "  ", errorMessage: "quota" },
		},
	];
	const context = branchContext(base, { branch });
	for (const [query, id] of [
		["Provider note", "checkpoint"],
		["encrypted content", "window"],
		["Extra directive", "prompt"],
		["[error]", "tool"],
		["[error] quota", "assistant"],
	] as const) {
		const result = await run(tools, "history", { op: "search", query }, context);
		assert.ok(toolText(result).includes(`[${id}]`), toolText(result));
	}
	const read = async (id: string) =>
		toolText(await run(tools, "history", { op: "read", id }, context));
	assert.match(await read("checkpoint"), /Provider summary: prefix\nProvider note/u);
	assert.doesNotMatch(await read("window"), /opaque-provider-secret/u);
	assert.match(await read("prompt"), /Base prompt\n\nExtra directive/u);
	assert.match(await read("tool"), /Tool: tool\n\[error\]/u);
});

await test("archived history finds persisted provider summaries without exposing encrypted payloads", async (t) => {
	const dir = fixtureDir(t);
	const journal = "provider-summaries.jsonl";
	const file = join(dir, journal);
	const note = "Recover the archived task note.";
	const opaque = "opaque-provider-window-payload";
	const rows = [
		{
			type: "compaction",
			id: "prefix",
			parentId: null,
			summary: "Local checkpoint",
			providerSummary: { block: { type: "compaction", content: note } },
		},
		{
			type: "branch_summary",
			id: "window",
			parentId: "prefix",
			summary: "Local branch checkpoint",
			providerSummary: { block: { type: "compaction", encrypted_content: opaque } },
		},
	];
	writeArchive(file, rows.map((entry) => JSON.stringify(entry)).join("\n"));
	const { tools, context: base } = await setup();
	const context = branchContext(base, { sessionDir: dir, sessionFile: file });
	const search = async (query: string) =>
		toolText(await run(tools, "history", { op: "search", query, all: true }, context));
	const prefixId = archivedId("prefix", journal);
	const windowId = archivedId("window", journal);
	const read = async (id: string) =>
		toolText(await run(tools, "history", { op: "read", id }, context));
	assert.ok((await search(note)).includes(`[${prefixId}]`));
	assert.ok((await search("Provider summary: prefix")).includes(`[${prefixId}]`));
	assert.ok((await read(prefixId)).includes(`Provider summary: prefix\n${note}`));

	const marker = "Provider summary: window (encrypted content)";
	const window = await search(marker);
	assert.ok(window.includes(`[${windowId}]`));
	assert.ok(window.includes(marker));
	assert.ok(!window.includes(opaque));
	const windowRead = await read(windowId);
	assert.ok(windowRead.includes(marker));
	assert.ok(!windowRead.includes(opaque));
	assert.match(await search(opaque), /^No history matches /u);
});

await test("journal text keeps whitespace-sensitive skill blocks, unnamed documents, and short truncation markers", () => {
	assert.equal(
		textOf({
			role: "system",
			content: " \n",
			sections: { rules: "Keep this", blank: " ", removed: null },
		}),
		"Keep this",
	);
	const block = '<skill name="guide" location="guide.md">\nBody\n</skill>';
	assert.deepEqual(skillInvocations(`${block}\n\n `), [
		{ name: "guide", start: 0, argsStart: block.length, end: block.length },
	]);
	assert.equal(
		mediaSummary(
			journalMedia([
				{ type: "document", mimeType: "application/pdf", filename: null, data: "AA==" },
			]),
		),
		"[1 document: application/pdf]",
	);
	assert.equal(excerpt("a📨bcdef", 3), "a…");
	assert.equal(excerpt("📨xyz", 1), "…");
	assert.equal(excerpt("abc", 0), "");
});

await test("history validates and cancels before taking a branch or visibility snapshot", async () => {
	const { tools, context: base } = await setup();
	const context = branchContext(base, { branch: [user("visible", "needle")] });
	let branches = 0;
	let projections = 0;
	const getBranch = context.sessionManager.getBranch;
	const projection = context.sessionManager.buildSessionProjection;
	context.sessionManager.getBranch = () => {
		branches++;
		return getBranch();
	};
	context.sessionManager.buildSessionProjection = () => {
		projections++;
		return projection();
	};
	const search = { op: "search", query: "needle" };
	const read = { op: "read", id: "visible" };
	for (const [params, message] of [
		[{ ...search, limit: 99 }, /History search limit/u],
		[{ ...search, query: "" }, /"query" is required/u],
		[{ ...read, id: "" }, /"id" is required/u],
	] as const) {
		await assert.rejects(() => run(tools, "history", params, context), message);
	}
	for (const params of [search, read]) {
		await assert.rejects(() => run(tools, "history", params, context, AbortSignal.abort()), {
			name: "AbortError",
		});
	}
	assert.equal(branches, 0);
	assert.equal(projections, 0);
	const controller = new AbortController();
	const source = historySource(tmpdir(), [user("found", "needle")]);
	await assert.rejects(
		historyMatches(
			{
				...source,
				branch: () => {
					controller.abort();
					return source.branch();
				},
			},
			{ op: "search", query: "needle" },
			controller.signal,
			fail,
		),
		{ name: "AbortError" },
	);
});

await test("tool-only hosts without agentDir can search and read exact branch IDs containing @", async () => {
	const { tools, context: base } = await setup();
	const context = branchContext(base, {
		sessionDir: "",
		branch: [user("a@b", "needle one"), user("a@abcdefghij", "needle two")],
	});
	observeSessionStart({ toolHost: true }, context);
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "needle" }, context)),
		/\[a@b\]/u,
	);
	for (const id of ["a@b", "a@abcdefghij"]) {
		assert.match(
			toolText(await run(tools, "history", { op: "read", id }, context)),
			/needle /u,
		);
	}
	await assert.rejects(
		() => run(tools, "history", { op: "search", query: "needle", all: true }, context),
		/must provide an explicit agentDir/u,
	);
});

await test("bare and qualified reads honor escaped IDs and newest duplicates with or without ripgrep", async (t) => {
	const dir = fixtureDir(t);
	const file = join(dir, "current.jsonl");
	const { tools, context: base } = await setup();
	const ctx = {
		...branchContext(base, { sessionDir: dir, sessionFile: file }),
		agentDir: join(dir, "agent"),
	};
	writeArchive(
		file,
		[
			JSON.stringify(user("reused-id", "old copy")),
			JSON.stringify(user("reused-id", "newest copy")).replace(
				'"reused-id"',
				'"reus\\u0065d-id"',
			),
			JSON.stringify(user("only-escaped", "escaped entry")).replace(
				'"only-escaped"',
				'"only-esc\\u0061ped"',
			),
			JSON.stringify(user("with@sign", "literal at sign")),
		].join("\n"),
	);
	const read = async (id: string) =>
		toolText(await run(tools, "history", { op: "read", id }, ctx));
	const verifyReads = async () => {
		for (const [id, expected] of [
			["reused-id", /newest copy/u],
			["only-escaped", /escaped entry/u],
			["with@sign", /literal at sign/u],
		] as const) {
			assert.match(await read(id), expected);
			assert.match(await read(archivedId(id, "current.jsonl")), expected);
		}
	};
	await withoutRipgrep(verifyReads);
	await verifyReads();
	const opens = t.mock.method(fs, "open");
	syncBuiltinESMExports();
	try {
		await assert.rejects(
			() => read(archivedId("missing with spaces", "current.jsonl")),
			/No history entry/u,
		);
		assert.equal(opens.mock.calls.filter(({ arguments: args }) => args[0] === file).length, 1);
	} finally {
		opens.mock.restore();
		syncBuiltinESMExports();
	}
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
		...user("images", ""),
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
	const entry = user("skills", body);
	const item = requireValue(toWindowedEntry(entry, windowProjection()(entry)));
	const result = pageText(
		historyReadPage(item, { op: "read", id: entry.id }, { host, pages: pageBudget(1000) }),
	);
	assert.equal(result.match(/\[skill source/gu)?.length, 2);
	assert.ok(result.endsWith(item.text));
});

await test("project cursors reject a destination change even when both archives share the anchor ID", async (t) => {
	const dir = fixtureDir(t);
	const a = join(dir, "a");
	const b = join(dir, "b");
	for (const dest of [a, b]) {
		mkdirSync(dest);
		writeArchive(
			join(dest, "journal.jsonl"),
			[user("older", `needle from ${dest}`), user("anchor", "needle shared")]
				.map((entry) => JSON.stringify(entry))
				.join("\n"),
		);
	}
	const params = { op: "search", query: "needle", all: true, limit: 1 } as const;
	const first = await historyMatches(historySource(a, []), params, undefined, fail);
	const cursor = continuation(pageText(searchPage(first, params, host, pageBudget(1000))));
	const next = { ...params, cursor };
	assert.equal(
		(await historyMatches(historySource(a, []), next, undefined, fail)).hits.length,
		1,
	);
	await assert.rejects(
		historyMatches(historySource(b, []), next, undefined, fail),
		/changed query\/scope/u,
	);
});

await test("peer visibility preserves timestamp-less reused IDs and edits of different targets", async (t) => {
	const dir = fixtureDir(t);
	const current = join(dir, "current.jsonl");
	const peer = join(dir, "peer.jsonl");
	const one = user("shared", "needle shared");
	const two = { ...user("second", "needle shared"), timestamp: "1" };
	const currentEdit = edit("edit", one.id, "needle shared");
	const peerEdit = edit("edit", two.id, "needle shared");
	for (const [file, entries] of [
		[current, [one, two, currentEdit]],
		[peer, [one, peerEdit]],
	] as const) {
		writeArchive(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
	}
	const source = historySource(
		dir,
		[],
		[
			projected(one, one.message),
			projected(two, two.message),
			{ sourceEntry: currentEdit, messages: [] },
		],
		current,
	);
	const result = await historyMatches(
		source,
		{ op: "search", query: "needle", all: true },
		undefined,
		fail,
	);
	assert.deepEqual(
		result.hits.map(({ id }) => id).sort(),
		[archivedId("edit", "peer.jsonl"), archivedId("shared", "peer.jsonl")].sort(),
	);
	assert.equal(result.skipped, 3);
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

await test(
	"warm indexed search does not reparse already-counted visible duplicates after lookahead fills",
	{ skip: spawnSync("rg", ["--version"]).status !== 0 },
	async (t) => {
		const dir = fixtureDir(t);
		const file = join(dir, "warm.jsonl");
		const visible = user("visible", "needle visible");
		const rows = [
			visible,
			echo("old-echo"),
			echo("new-echo"),
			user("older", "needle"),
			user("newer", "needle"),
			visible,
		];
		writeArchive(file, rows.map((entry) => JSON.stringify(entry)).join("\n"));
		const source = historySource(dir, [], [projected(visible, visible.message)], file);
		const search = () =>
			historyMatches(
				source,
				{ op: "search", all: true, query: "needle", limit: 1 },
				undefined,
				fail,
			);
		const full = await search();
		assert.equal(full.hits.length, 4);
		assert.equal(full.skipped, 1);
		let parses = 0;
		const parse = JSON.parse;
		const spy = t.mock.method(JSON, "parse", (line: string): unknown => {
			if (line.includes('"id":"visible"')) {
				parses++;
			}
			return parse(line);
		});
		try {
			assert.deepEqual(await search(), full);
			assert.equal(parses, 1, "the second copy cannot add to the skipped count");
		} finally {
			spy.mock.restore();
		}
	},
);

await test("streaming echo continuations do not format originals they cannot return", async (t) => {
	const dir = fixtureDir(t);
	const file = join(dir, "echoes.jsonl");
	const rows = [
		echo("older-echo"),
		user("one", "needle original"),
		echo("anchor-echo"),
		user("two", "needle original"),
	];
	writeArchive(file, rows.map((entry) => JSON.stringify(entry)).join("\n"));
	const source = historySource(dir, []);
	const params = { op: "search", all: true, query: "needle" } as const;
	await withoutRipgrep(async () => {
		const first = await historyMatches(source, params, undefined, fail);
		const anchor = requireValue(
			first.hits.find((hit) => hit.id === archivedId("anchor-echo", "echoes.jsonl")),
		);
		const cursor = cursorFor(first.key, anchor, anchor.text.length);
		const spy = t.mock.method(String.prototype, "toLowerCase");
		try {
			const next = await historyMatches(source, { ...params, cursor }, undefined, fail);
			assert.deepEqual(
				next.hits.map(({ id }) => id),
				[archivedId("older-echo", "echoes.jsonl")],
			);
			assert.ok(!spy.mock.calls.some((call) => call.this === "[user] needle original"));
		} finally {
			spy.mock.restore();
		}
	});
});
