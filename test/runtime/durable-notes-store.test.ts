import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Conversation, Storage } from "@earendil-works/pi-durable";
import { peerSkipReason } from "../pi-loader.ts";
import type { NoteBodyState, NotesIndexState } from "../../src/durable/index.ts";

if (peerSkipReason !== undefined) {
	await test("Durable notes store", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const ctx = BACKGROUND_CONTEXT;
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { MemoryStorage, defineDoc, defineDocFamily } =
		await import("@earendil-works/pi-durable");
	const { openNodeSqliteStorage } =
		await import("@earendil-works/pi-durable/storage/sqlite/node");
	const { MAX_NOTE_BYTES } = await import("../../src/core-contracts.ts");
	const { buildDurableRecoveryRecord } = await import("../../src/durable/index.ts");
	const { makeModels, makeHarness, allEntries, toolResultText, toolResultError, makeExtension } =
		await import("./durable-test-helpers.ts");

	type NoteCall = readonly [id: string, args: Parameters<typeof fauxToolCall>[1]];

	async function fixture(
		onCleanup: (close: () => Promise<void>) => void,
		storage: Storage = new MemoryStorage(),
	) {
		const { faux, models } = makeModels(16_000);
		const compaction = { enabled: false };
		const harness = await makeHarness(storage, [makeExtension()], models, compaction);
		onCleanup(() => harness.close(ctx));
		const root = await harness.root(ctx, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		return {
			root,
			harness,
			async turn(this: void, conversation: Conversation, calls: readonly NoteCall[]) {
				faux.setResponses([
					fauxAssistantMessage(
						calls.map(([id, args]) => fauxToolCall("notes", args, { id })),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done"),
				]);
				const task = await conversation.submit(
					{ type: "input", content: "Update task notes" },
					ctx,
				);
				assert.equal((await task.wait(ctx)).status, "done");
			},
		};
	}

	await test("Notes reject traversal, oversized bodies, and malformed idempotency keys", async (t) => {
		const { root, turn } = await fixture((close) => t.after(close));
		const cases = [
			["traversal", { op: "write", path: "../escape.md", content: "no" }],
			["too-large", { op: "write", path: "big.md", content: "x".repeat(MAX_NOTE_BYTES + 1) }],
			[
				"surrogate",
				{
					op: "write",
					path: "bad.md",
					content: "no",
					idempotencyKey: "lone-\uD800-surrogate",
				},
			],
		] satisfies readonly NoteCall[];
		await turn(root, cases);
		const entries = await allEntries(root);
		for (const [id] of cases) {
			assert.equal(toolResultError(entries, "notes", id), true, id);
		}
		assert.match(toolResultText(entries, "notes", "surrogate"), /surrogate/iu);
	});

	await test("Special property names remain ordinary notes through read, list, search, and deletion", async (t) => {
		const { root, turn } = await fixture((close) => t.after(close));
		await turn(root, [
			["proto", { op: "write", path: "__proto__", content: "proto-safe" }],
			["ctor", { op: "write", path: "constructor", content: "ctor-safe" }],
		]);
		await turn(root, [
			["read", { op: "read", path: "__proto__" }],
			["list", { op: "list", limit: 10 }],
			["search", { op: "search", query: "ctor-safe" }],
		]);
		await turn(root, [["delete", { op: "write", path: "__proto__", content: "" }]]);
		await turn(root, [["after-delete", { op: "read", path: "__proto__" }]]);
		const entries = await allEntries(root);
		assert.match(toolResultText(entries, "notes", "read"), /proto-safe/u);
		assert.match(toolResultText(entries, "notes", "list"), /__proto__/u);
		assert.match(toolResultText(entries, "notes", "search"), /constructor/u);
		assert.equal(toolResultError(entries, "notes", "after-delete"), true);
	});

	await test("List accepts relative prefixes and rejects absolute ones", async (t) => {
		const { root, turn } = await fixture((close) => t.after(close));
		await turn(root, [["seed", { op: "write", path: "sub/item.md", content: "nested note" }]]);
		const cases = [
			["./", false],
			["sub//", false],
			["/", true],
			["//", true],
		] as const;
		await turn(
			root,
			cases.map(([path]) => [path, { op: "list", path }]),
		);
		const entries = await allEntries(root);
		for (const [path, isError] of cases) {
			assert.equal(toolResultError(entries, "notes", path), isError, path);
			if (!isError) {
				assert.match(toolResultText(entries, "notes", path), /sub\/item\.md/u);
			}
		}
	});

	await test("An idempotency receipt survives 132 mutations and cannot be reused for a different write", async (t) => {
		const { root, turn } = await fixture((close) => t.after(close));
		const append = { op: "append", path: "task.md", content: "step 1", idempotencyKey: "once" };
		await turn(root, [["first", append]]);
		const mutations = Array.from({ length: 132 }, (_, i): NoteCall => [
			`write-${i}`,
			{ op: "write", path: `many/n-${i}.md`, content: `value-${i}` },
		]);
		for (let i = 0; i < mutations.length; i += 22) {
			await turn(root, mutations.slice(i, i + 22));
		}
		await turn(root, [
			["replay", append],
			["conflict", { ...append, op: "write", path: "other.md" }],
		]);
		await turn(root, [
			["body", { op: "read", path: "task.md" }],
			["conflict-body", { op: "read", path: "other.md" }],
		]);
		const entries = await allEntries(root);
		assert.equal(
			entries
				.flatMap((entry) => entry.model ?? [])
				.filter(
					(message) =>
						message.role === "toolResult" &&
						message.toolCallId.startsWith("write-") &&
						!message.isError,
				).length,
			132,
		);
		assert.equal(
			toolResultText(entries, "notes", "replay"),
			toolResultText(entries, "notes", "first"),
		);
		assert.equal(toolResultError(entries, "notes", "conflict"), true);
		assert.match(toolResultText(entries, "notes", "conflict"), /Idempotency key/u);
		assert.equal(toolResultError(entries, "notes", "conflict-body"), true);
		assert.equal(toolResultText(entries, "notes", "body").match(/step 1/gu)?.length, 1);
	});

	await test("Distinct turns can append using the same provider tool call ID", async (t) => {
		const { root, turn } = await fixture((close) => t.after(close));
		for (const content of ["first entry", "second entry"]) {
			await turn(root, [["call_0", { op: "append", path: "log.md", content }]]);
		}
		await turn(root, [["read", { op: "read", path: "log.md" }]]);
		assert.match(
			toolResultText(await allEntries(root), "notes", "read"),
			/first entry\s+second entry/u,
		);
	});

	await test("A fork inherits notes, and parent and child edits stay separate after SQLite reopens", async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-durable-notes-"));
		const path = join(dir.path, "session.sqlite");
		const read = (id: string): NoteCall => [id, { op: "read", path: "task.md" }];
		const write = (content: string): NoteCall => [
			"write",
			{ op: "write", path: "task.md", content },
		];
		const forkId = await (async () => {
			await using cleanup = new AsyncDisposableStack();
			const { root, turn } = await fixture(
				(close) => cleanup.defer(close),
				await openNodeSqliteStorage(path),
			);
			await turn(root, [write("parent goal")]);
			const forkAt = (await allEntries(root)).at(-1);
			assert.ok(forkAt);
			const fork = await root.fork(forkAt.id, { ownership: { kind: "ownerless" } }, ctx);
			await turn(fork, [read("inherited")]);
			assert.match(
				toolResultText(await allEntries(fork), "notes", "inherited"),
				/parent goal/u,
			);
			await turn(fork, [write("fork goal")]);
			return fork.id;
		})();
		await using cleanup = new AsyncDisposableStack();
		const { root, harness, turn } = await fixture(
			(close) => cleanup.defer(close),
			await openNodeSqliteStorage(path),
		);
		const fork = await harness.conversation(forkId, ctx);
		assert.ok(fork);
		await turn(root, [read("parent")]);
		await turn(fork, [read("fork")]);
		assert.match(toolResultText(await allEntries(root), "notes", "parent"), /parent goal/u);
		assert.match(toolResultText(await allEntries(fork), "notes", "fork"), /fork goal/u);
	});

	await test("Note previews order timestamp ties by code unit", () => {
		const summary = buildDurableRecoveryRecord({
			entries: [],
			messages: [],
			notesIndex: {
				entries: ["a.md", "B.md"].map((path) => ({
					path,
					updatedAt: 100,
					bytes: 10,
					version: 1,
				})),
			},
			notesToolName: "notes",
			historyPointer: "use history",
		});
		assert.match(summary, /- B\.md[^\n]*\n- a\.md/u);
	});

	await test("notes search reads only through the first matching body beyond the requested page", async (t) => {
		const storage = new MemoryStorage();
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(
			storage,
			[makeExtension()],
			models,
			{},
			{ documentRetentionMs: 0 },
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			const writes = Array.from({ length: 10 }, (_, index) =>
				fauxToolCall(
					"notes",
					{
						op: "write",
						path: `${index}.md`,
						content: `${"İ".repeat(100)} shared-marker`,
					},
					{ id: `seed-${index}` },
				),
			);
			faux.setResponses([
				fauxAssistantMessage(writes, { stopReason: "toolUse" }),
				fauxAssistantMessage("seeded"),
			]);
			const seed = await root.submit({ type: "input", content: "seed" }, BACKGROUND_CONTEXT);
			await seed.wait(BACKGROUND_CONTEXT);

			const reads = t.mock.method(storage, "findDocument");
			for (const offset of [0, 1, 9]) {
				reads.mock.resetCalls();
				const id = `search-${offset}`;
				const search = fauxToolCall(
					"notes",
					{ op: "search", query: "shared-marker", offset, limit: 1 },
					{ id },
				);
				faux.setResponses([
					fauxAssistantMessage([search], { stopReason: "toolUse" }),
					fauxAssistantMessage("searched"),
				]);
				const turn = await root.submit({ type: "input", content: id }, BACKGROUND_CONTEXT);
				await turn.wait(BACKGROUND_CONTEXT);
				const bodies = reads.mock.calls.filter(
					(call) => call.arguments[0].kind === "posthorse.notes.body",
				);
				assert.equal(bodies.length, Math.min(10, offset + 2));
				const page = toolResultText(await allEntries(root), "notes", id);
				assert.equal(page.match(/shared-marker/gu)?.length, 1);
				if (offset === 9) {
					assert.doesNotMatch(page, /offset=/u);
				} else {
					assert.ok(page.includes(`Pass offset=${offset + 1} to continue.`), page);
				}
			}
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("notes search reads index and candidate bodies inside one atomic consistent snapshot across a concurrent multi-note swap", async () => {
		const innerStorage = new MemoryStorage();
		let armedForSearch = false;
		let swapTriggered = false;
		let triggerSwap: (() => void) | undefined;

		const storage = new Proxy(innerStorage, {
			get(target, property, receiver) {
				if (property === "findDocument") {
					const findDocument: Storage["findDocument"] = async (address, at, context) => {
						const found = await target.findDocument(address, at, context);
						if (
							armedForSearch &&
							!swapTriggered &&
							address.kind === "posthorse.notes.body"
						) {
							// Synchronously enqueue the atomic V1->V2 swap on the Session line while
							// the first note body read is in flight. Non-atomic snapshot loops finish
							// this read, let the queued swap commit, and then read V2 for the second
							// note; a single-transaction search holds the Session line across both reads.
							swapTriggered = true;
							triggerSwap?.();
						}
						return found;
					};
					return findDocument;
				}
				const value: unknown = Reflect.get(target, property, receiver);
				if (typeof value === "function") {
					return (...args: readonly unknown[]): unknown =>
						Reflect.apply(value, target, args);
				}
				return value;
			},
		});

		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(
			storage,
			[makeExtension()],
			models,
			{},
			{ documentRetentionMs: 0 },
		);
		const indexDoc = defineDoc<NotesIndexState>({
			kind: "posthorse.notes.index",
			version: 1,
			scope: "conversation",
			history: "rewindable",
			fork: "asOf",
			initial: () => ({ entries: [] }),
			checkpointWhen: (_value, ops) => ops.length >= 16,
		});
		const bodyDoc = defineDocFamily<NoteBodyState, string>({
			kind: "posthorse.notes.body",
			version: 1,
			scope: "conversation",
			history: "rewindable",
			fork: "asOf",
			family: true,
			initial: () => ({ exists: false, content: "", bytes: 0, updatedAt: 0, version: 0 }),
			checkpointWhen: (_value, ops) => ops.length >= 16,
		});
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);

			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "write", path: "a.md", content: "STATE_V1 shared-marker" },
							{ id: "seed-a" },
						),
						fauxToolCall(
							"notes",
							{ op: "write", path: "b.md", content: "STATE_V1 shared-marker" },
							{ id: "seed-b" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("seeded"),
			]);
			const seed = await root.submit(
				{ type: "input", content: "seed pair" },
				BACKGROUND_CONTEXT,
			);
			await seed.wait(BACKGROUND_CONTEXT);

			let swapPromise: Promise<void> | undefined;
			triggerSwap = () => {
				swapPromise = root.commit(async (tx) => {
					const idx = await tx.doc(indexDoc, root.id);
					const a = await tx.doc(bodyDoc, root.id, "a.md", "a.md");
					const b = await tx.doc(bodyDoc, root.id, "b.md", "b.md");
					a.content = "STATE_V2 shared-marker";
					a.version += 1;
					a.updatedAt += 100;
					b.content = "STATE_V2 shared-marker";
					b.version += 1;
					b.updatedAt += 100;
					for (const entry of idx.entries) {
						if (entry.path === "a.md") {
							idx.entries[idx.entries.indexOf(entry)] = {
								...entry,
								version: a.version,
								updatedAt: a.updatedAt,
							};
						} else if (entry.path === "b.md") {
							idx.entries[idx.entries.indexOf(entry)] = {
								...entry,
								version: b.version,
								updatedAt: b.updatedAt,
							};
						}
					}
				}, BACKGROUND_CONTEXT);
			};

			armedForSearch = true;
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "search", query: "shared-marker" },
							{ id: "search-atomic" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("searched"),
			]);
			const searchTurn = await root.submit(
				{ type: "input", content: "search during swap" },
				BACKGROUND_CONTEXT,
			);
			await searchTurn.wait(BACKGROUND_CONTEXT);
			assert.equal(swapTriggered, true, "expected concurrent swap to fire mid-search");
			assert.ok(swapPromise !== undefined);
			await swapPromise;

			const entriesAfterFirst = await allEntries(root);
			const firstSearch = toolResultText(entriesAfterFirst, "notes", "search-atomic");
			assert.ok(firstSearch.includes("a.md"), firstSearch);
			assert.ok(firstSearch.includes("b.md"), firstSearch);
			const hasV1 = firstSearch.includes("STATE_V1");
			const hasV2 = firstSearch.includes("STATE_V2");
			assert.notEqual(
				hasV1,
				hasV2,
				`Expected atomic snapshot (all V1 or all V2), got torn mixture:\n${firstSearch}`,
			);

			// Confirm subsequent search observes the committed V2 swap for both notes.
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "search", query: "shared-marker" },
							{ id: "search-after" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("searched after"),
			]);
			const afterTurn = await root.submit(
				{ type: "input", content: "search after swap" },
				BACKGROUND_CONTEXT,
			);
			await afterTurn.wait(BACKGROUND_CONTEXT);
			const secondSearch = toolResultText(await allEntries(root), "notes", "search-after");
			assert.equal(secondSearch.includes("STATE_V1"), false, secondSearch);
			assert.ok(
				secondSearch.includes("a.md") && secondSearch.includes("STATE_V2"),
				secondSearch,
			);
			assert.ok(
				secondSearch.includes("b.md") && secondSearch.includes("STATE_V2"),
				secondSearch,
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});
}
