import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotesArchiveProvider } from "../../src/contract.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable notes archive", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { MemoryStorage } = await import("@earendil-works/pi-durable");
	const { createPosthorseDurableExtension } = await import("../../src/durable/index.ts");
	const { allEntries, makeHarness, makeModels, toolResultError, toolResultText } =
		await import("./durable-test-helpers.ts");

	await test("Durable local aliases and remote listing and search paging keep distinct scopes", async (t) => {
		const scope = "vault:scope";
		const archiveProvider: NotesArchiveProvider = {
			scheme: "vault:",
			async search({ limit, query }) {
				const total = query === "broad" ? 120 : 5;
				return {
					total,
					hits: Array.from({ length: Math.min(limit, total) }, (_, i) => ({
						scope,
						path: `archive-${i + 1}.md`,
						snippet: query,
					})),
				};
			},
			async read() {
				return null;
			},
		};
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(
			new MemoryStorage(),
			[createPosthorseDurableExtension({ archiveProvider })],
			models,
			{ enabled: false },
		);
		t.after(() => harness.close(ctx));
		const conversation = await harness.root(ctx, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		type Args = Parameters<typeof fauxToolCall>[1];
		const turn = (calls: Readonly<Record<string, Args>>) =>
			fauxAssistantMessage(
				Object.entries(calls).map(([id, args]) => fauxToolCall("notes", args, { id })),
				{ stopReason: "toolUse" },
			);
		const search = (offset: number, limit: number, query = "needle") =>
			({ op: "search", offset, limit, query }) as const;
		faux.setResponses([
			turn({ seed: { op: "write", path: "local.md", content: "local needle" } }),
			turn({
				"archive-list": { op: "list", scope },
				"local-list": { op: "list", scope: "local" },
				"plain-list": { op: "list" },
				"local-read": { op: "read", scope: "local", path: "local.md" },
				"plain-read": { op: "read", path: "local.md" },
				first: search(0, 1),
				middle: search(2, 2),
				last: search(4, 2),
				past: search(6, 2),
				"scoped-first": { ...search(0, 1), scope },
				"scoped-last": { ...search(4, 1), scope },
				"scoped-past": { ...search(5, 1), scope },
				"window-end": { ...search(99, 2, "broad"), scope },
			}),
			fauxAssistantMessage("Done."),
		]);
		const task = await conversation.submit(
			{ type: "input", content: "Search the archive" },
			ctx,
		);
		assert.equal((await task.wait(ctx)).status, "done");
		const entries = await allEntries(conversation);
		const text = (id: string) => toolResultText(entries, "notes", id);
		assert.equal(text("local-list"), text("plain-list"));
		assert.equal(text("local-read"), text("plain-read"));
		assert.match(text("first"), /Pass offset=1/u);
		assert.doesNotMatch(text("first"), /archive-1\.md/u);
		assert.match(
			text("middle"),
			/^archive-2\.md [^\n]+\narchive-3\.md [^\n]+\n\[More matches available\. Pass offset=4/u,
		);
		assert.match(text("last"), /^archive-4\.md [^\n]+\narchive-5\.md /u);
		assert.doesNotMatch(text("last"), /Pass offset/u);
		assert.equal(text("past"), "No matches at offset 6 (6 total).");
		assert.match(
			text("scoped-first"),
			/^archive-1\.md [^\n]+\n\[More matches available\. Pass offset=1/u,
		);
		assert.match(text("scoped-last"), /^archive-5\.md /u);
		assert.doesNotMatch(text("scoped-last"), /Pass offset/u);
		assert.equal(text("scoped-past"), "No matches at offset 5 (5 total).");
		assert.match(text("window-end"), /^archive-100\.md /u);
		assert.doesNotMatch(text("window-end"), /Pass offset/u);
		assert.equal(toolResultError(entries, "notes", "archive-list"), true);
		assert.equal(text("archive-list"), "Remote notes archive does not support listing.");
	});

	await test(
		"Durable federates archives, skips them locally, and fails open even when the provider ignores abort",
		{ timeout: 8_000 },
		async (t) => {
			const scope = "vault:durable";
			const path = "remote.md";
			let lastSignal: AbortSignal | undefined;
			const selectors: (string | undefined)[] = [];
			const archiveProvider: NotesArchiveProvider = {
				scheme: "vault:",
				async search({ query, scope: selector, signal }) {
					selectors.push(selector);
					lastSignal = signal;
					if (query === "timeout") {
						return new Promise(() => {});
					}
					if (query === "offline") {
						throw new Error("not connected");
					}
					return { hits: [{ scope, path, snippet: "checkpoint archived" }] };
				},
				async read({ scope: target, path: file, offset, limit }) {
					assert.equal(target, scope);
					assert.equal(file, path);
					return offset === 0 && limit === 5
						? {
								scope,
								path,
								content: "check",
								totalChars: 10,
								nextOffset: 5,
								header: "Archived",
							}
						: {
								scope,
								path,
								content: offset === 5 ? "point" : "checkpoint",
								totalChars: 10,
								header: "Archived",
							};
				},
				async list({ scope: target }) {
					assert.equal(target, scope);
					return { text: path };
				},
			};
			const { faux, models } = makeModels(16_000);
			const harness = await makeHarness(
				new MemoryStorage(),
				[createPosthorseDurableExtension({ archiveProvider })],
				models,
				{ enabled: false },
			);
			t.after(() => harness.close(ctx));
			const conversation = await harness.root(ctx, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			async function turn(
				calls: readonly (readonly [string, Parameters<typeof fauxToolCall>[1]])[],
			) {
				faux.setResponses([
					fauxAssistantMessage(
						calls.map(([id, args]) => fauxToolCall("notes", args, { id })),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Done."),
				]);
				const task = await conversation.submit(
					{ type: "input", content: "Check notes" },
					ctx,
				);
				assert.equal((await task.wait(ctx)).status, "done");
			}
			await turn([
				[
					"seed",
					{
						op: "write",
						path: "local.md",
						content: "checkpoint local\nnot offline or timeout",
					},
				],
			]);
			await turn([["local", { op: "search", query: "checkpoint", scope: "local" }]]);
			assert.equal(selectors.length, 0);
			await turn([
				["merged", { op: "search", query: "checkpoint" }],
				["archive", { op: "search", query: "checkpoint", scope }],
				["first", { op: "read", scope, path, limit: 5 }],
				["next", { op: "read", scope, path, offset: 5 }],
				["list", { op: "list", scope }],
				["write", { op: "write", scope, path: "local.md", content: "bad" }],
				["append", { op: "append", scope, path: "local.md", content: "bad" }],
			]);
			assert.equal(selectors.length, 2);
			assert.ok(selectors.includes(scope));
			assert.ok(selectors.includes(undefined));
			await turn([["failed", { op: "search", query: "offline" }]]);
			await turn([["timed-out", { op: "search", query: "timeout" }]]);
			assert.equal(lastSignal?.aborted, true);
			const entries = await allEntries(conversation);
			const text = (id: string) => toolResultText(entries, "notes", id);
			const remote = `remote.md [remote/archive; read ${JSON.stringify({ scope, path })}]  checkpoint archived`;
			assert.match(text("local"), /^- local\.md \(v1\): checkpoint local/u);
			assert.equal(text("merged"), `${text("local")}\n${remote}`);
			assert.equal(text("archive"), remote);
			assert.equal(
				text("first"),
				"Archived\ncheck\n[chars 0-5 of 10; continue with offset 5]",
			);
			assert.equal(text("next"), "Archived\npoint");
			assert.equal(text("list"), path);
			for (const id of ["write", "append"]) {
				assert.equal(toolResultError(entries, "notes", id), true);
				assert.equal(text(id), "Remote archive notes are read-only.");
			}
			for (const [id, reason] of [
				["failed", "not connected"],
				["timed-out", "timed out"],
			] as const) {
				assert.equal(toolResultError(entries, "notes", id), false);
				assert.match(text(id), /^- local\.md /u);
				assert.equal(
					text(id).split("\n").at(-1),
					`[Remote archive search unavailable: ${reason}]`,
				);
			}
		},
	);
}
