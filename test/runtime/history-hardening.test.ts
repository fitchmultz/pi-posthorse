import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { EntryLike, MessageLike, ProjectedEntry } from "../../src/core-contracts.ts";
import { cursorFor } from "../../src/history-cursor.ts";
import { searchPage } from "../../src/history-pages.ts";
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
import { requireValue, setFixtureEnv } from "../harness.ts";
import {
	archivedId,
	branchContext,
	run,
	setup,
	toolText,
	writeArchive,
} from "../posthorse-helpers.ts";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { historyRoot } from "./history-fixtures.ts";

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
	using env = new DisposableStack();
	setFixtureEnv(env, "PATH", "");
	return await runWithout();
}

await test("visibility distinguishes two historical revisions from the latest native context edit", async () => {
	const { tools, context } = await setup();
	const manager = SessionManager.inMemory();
	const original = manager.appendMessage({ role: "user", content: "approve", timestamp: 1 });
	const prior = manager.appendContextEdit(original, { content: "approve draft" });
	const current = manager.appendContextEdit(original, { content: "approve final" });
	const result = await run(
		tools,
		"history",
		{ op: "search", query: "approve" },
		{ ...context, sessionManager: manager },
	);
	const text = toolText(result);
	assert.ok(text.includes(`[${original}]`), text);
	assert.ok(text.includes(`[${prior}]`), text);
	assert.ok(!text.includes(`[${current}]`), text);
	assert.match(text, /Skipped 1 match already in your active context/u);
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
	const dir = historyRoot(t);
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

await test("history validates and cancels before taking a branch or visibility snapshot", async (t) => {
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
	const source = historySource(historyRoot(t), [user("found", "needle")]);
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
	const dir = historyRoot(t);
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
	await assert.rejects(
		() => read(archivedId("missing with spaces", "current.jsonl")),
		/No history entry/u,
	);
});

await test("project cursors reject a destination change even when both archives share the anchor ID", async (t) => {
	const dir = historyRoot(t);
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
	const dir = historyRoot(t);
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

await test(
	"warm indexed search counts an already-visible duplicate once despite lookahead",
	{ skip: spawnSync("rg", ["--version"]).status !== 0 },
	async (t) => {
		const dir = historyRoot(t);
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
		assert.deepEqual(await search(), full);
	},
);

await test("streaming echo continuations do not return already-ranked originals", async (t) => {
	const dir = historyRoot(t);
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
		const next = await historyMatches(source, { ...params, cursor }, undefined, fail);
		assert.deepEqual(
			next.hits.map(({ id }) => id),
			[archivedId("older-echo", "echoes.jsonl")],
		);
	});
});
