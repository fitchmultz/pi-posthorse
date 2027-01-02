import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotesArchiveProvider } from "../../src/contract.ts";
import {
	archiveHandlesScope,
	archiveReadText,
	archiveSearchNotice,
	archiveSearchRows,
	searchLocalWithArchive,
	searchNotesArchive,
} from "../../src/note-archive-access.ts";

const scope = "archive:project";
const path = 'some "note".md';
const provider: NotesArchiveProvider = {
	scheme: "fixture:",
	search: async () => ({ hits: [] }),
	read: async () => null,
};

await test("archive scope routing supports a custom prefix or predicate without claiming local selectors", () => {
	assert.equal(archiveHandlesScope(provider, "vault:archive"), false);
	assert.equal(archiveHandlesScope(provider, scope), false);
	assert.equal(archiveHandlesScope({ ...provider, scheme: "archive:" }, scope), true);
	assert.equal(archiveHandlesScope({ ...provider, scheme: "" }, scope), false);
	const custom = {
		...provider,
		scheme: "archive:",
		handlesScope: (value: string) => value === "example:item",
	};
	assert.equal(archiveHandlesScope(custom, scope), false);
	assert.equal(archiveHandlesScope(custom, "example:item"), true);
	assert.equal(archiveHandlesScope(custom, "local"), false);
});

await test("archive result text keeps exact selectors, bounds excerpts, and notes truncated results", () => {
	const hits = [
		{ scope, path, snippet: "hit\n" + "😀".repeat(100_000) },
		{ scope, path: "hidden.md", snippet: "hidden" },
	];
	const result = archiveSearchRows({ value: { hits, total: 4 } }, 1);
	assert.equal(result.rows.length, 1);
	const row = result.rows[0];
	assert.ok(row !== undefined);
	assert.ok(
		row.startsWith(`${path} [remote/archive; read ${JSON.stringify({ scope, path })}]  hit `),
	);
	assert.ok(row.isWellFormed());
	assert.ok(row.length < 350);
	assert.equal(
		archiveSearchNotice(result),
		"[More archive matches may exist; refine the query.]",
	);
	assert.equal(archiveSearchNotice(result, true), "");
});

await test("a context-clipped archive read continues from the shown UTF-16 body, not the provider's next page", () => {
	const text = archiveReadText(
		{
			scope,
			path,
			header: "Archived",
			content: "😀".repeat(4000),
			nextOffset: 8010,
			totalChars: 9000,
		},
		10,
		8_000,
		1_000,
	);
	const [, body, footer] = text.split("\n");
	assert.ok(body !== undefined);
	assert.ok(body.isWellFormed());
	assert.ok(body.startsWith("😀"));
	assert.ok(text.length <= 1_000);
	const next = 10 + body.length;
	assert.equal(footer, `[chars 10-${next} of 9000; continue with offset ${next}]`);
});

await test("a caller cancellation aborts the provider and does not look like an archive outage", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const search = searchNotesArchive(
		{
			...provider,
			async search({ signal }) {
				started.resolve(signal);
				return new Promise(() => {});
			},
		},
		{ query: "notes", limit: 1 },
		controller.signal,
	);
	const signal = await started.promise;
	const reason = new Error("cancelled by caller");
	controller.abort(reason);
	await assert.rejects(search, (error) => error === reason);
	assert.equal(signal?.reason, reason);
});

await test("a local search rejection immediately cancels its parallel archive request", async () => {
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const error = new Error("local file read failed");
	const cancelled = Promise.withResolvers<undefined>();
	const searching = searchLocalWithArchive(
		{
			...provider,
			async search({ signal }) {
				started.resolve(signal);
				signal?.addEventListener("abort", () => cancelled.resolve(undefined), {
					once: true,
				});
				return new Promise(() => {});
			},
		},
		{ query: "notes", limit: 1 },
		{
			async search() {
				await started.promise;
				throw error;
			},
			hasMore: () => false,
		},
	);
	await assert.rejects(searching, (cause) => cause === error);
	assert.equal((await started.promise)?.reason, error);
	await cancelled.promise;
});
