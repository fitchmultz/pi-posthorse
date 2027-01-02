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

	await test(
		"Durable federates archives, skips them locally, and fails open even when the provider ignores abort",
		{ timeout: 8_000 },
		async (t) => {
			const scope = "vault:durable";
			const path = "remote.md";
			let lastSignal: AbortSignal | undefined;
			const selectors: (string | undefined)[] = [];
			const archiveProvider: NotesArchiveProvider = {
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
