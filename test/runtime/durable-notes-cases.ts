import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	CompactionEntry,
	GenerationTask,
	MemoryStorage,
	defineDoc,
	defineDocFamily,
	defineExtension,
	hook,
	section,
	type CompactionSettings,
	type Storage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_NOTE_BYTES,
	MAX_RECOVERY_RECORD_CHARS,
} from "../../src/core-contracts.ts";
import {
	buildDurableRecoveryRecord,
	createPosthorseSoftReminder,
	POSTHORSE_SOFT_REMINDER_TEXT,
	type NoteBodyState,
	type NotesIndexState,
} from "../../src/durable/index.ts";
import { compareNoteIndexEntries } from "../../src/durable/tool-support.ts";
import {
	makeModels,
	makeHarness,
	allEntries,
	toolResultText,
	toolResultError,
	makeExtension,
	makeSummarySupportedExtension,
	WINDOW_POLICY,
	hasBeforeRequest,
} from "./durable-test-helpers.ts";

await test("durable notes enforce validation, caps, exact-once idempotency past 130 mutations, fork isolation, and SQLite persistence", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "posthorse-durable-"));
	const dbPath = join(tempDir, "session.sqlite");
	const { faux, models } = makeModels(16_000);
	const compaction: CompactionSettings = { enabled: true, reserveTokens: 2_000 };
	let storage = await openNodeSqliteStorage(dbPath);
	let harness = await makeHarness(storage, [makeExtension({ compaction })], models, compaction);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);

		// Write, then append with explicit idempotencyKey in the next turn so write deterministically
		// precedes append; reject traversal and oversize concurrently on distinct paths.
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "task.md", content: "goal: verify" },
						{ id: "c1" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "../escape.md", content: "no" },
						{ id: "c3" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "big.md", content: "x".repeat(MAX_NOTE_BYTES + 1) },
						{ id: "c4" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "__proto__", content: "proto-safe" },
						{ id: "proto-w" },
					),
					fauxToolCall(
						"notes",
						{ op: "write", path: "constructor", content: "ctor-safe" },
						{ id: "ctor-w" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{
							op: "append",
							path: "task.md",
							content: "step 1",
							idempotencyKey: "once-key",
						},
						{ id: "c2" },
					),
					fauxToolCall("notes", { op: "read", path: "__proto__" }, { id: "proto-r" }),
					fauxToolCall("notes", { op: "list", limit: 10 }, { id: "proto-l" }),
					fauxToolCall("notes", { op: "search", query: "ctor-safe" }, { id: "ctor-s" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "__proto__", content: "" },
						{ id: "proto-d" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("initial notes done"),
		]);
		const first = await root.submit(
			{ type: "input", content: "setup notes" },
			BACKGROUND_CONTEXT,
		);
		await first.wait(BACKGROUND_CONTEXT);

		let entries = await allEntries(root);
		assert.equal(toolResultError(entries, "notes", "c1"), false);
		assert.equal(toolResultError(entries, "notes", "c2"), false);
		const initialReceipt = toolResultText(entries, "notes", "c2");
		assert.equal(toolResultError(entries, "notes", "c3"), true);
		assert.equal(toolResultError(entries, "notes", "c4"), true);
		assert.equal(toolResultError(entries, "notes", "proto-w"), false);
		assert.equal(toolResultError(entries, "notes", "ctor-w"), false);
		assert.ok(toolResultText(entries, "notes", "proto-r").includes("proto-safe"));
		assert.ok(toolResultText(entries, "notes", "proto-l").includes("__proto__"));
		assert.ok(toolResultText(entries, "notes", "ctor-s").includes("constructor"));
		assert.ok(toolResultText(entries, "notes", "proto-d").includes("Deleted __proto__"));

		// Perform >130 distinct note mutations, then replay "once-key" to prove ZERO eviction!
		const mutationCalls = Array.from({ length: 132 }, (_, index) =>
			fauxToolCall(
				"notes",
				{ op: "write", path: `many/n-${index}.md`, content: `value-${index}` },
				{ id: `m-${index}` },
			),
		);
		// Batch in chunks so each assistant message stays clean.
		for (let offset = 0; offset < mutationCalls.length; offset += 22) {
			faux.setResponses([
				fauxAssistantMessage(mutationCalls.slice(offset, offset + 22), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(`batch ${offset} done`),
			]);
			const batch = await root.submit(
				{ type: "input", content: `batch ${offset}` },
				BACKGROUND_CONTEXT,
			);
			await batch.wait(BACKGROUND_CONTEXT);
		}
		entries = await allEntries(root);
		for (let index = 0; index < mutationCalls.length; index++) {
			assert.equal(
				toolResultError(entries, "notes", `m-${index}`),
				false,
				`mutation m-${index} must succeed`,
			);
			assert.ok(
				toolResultText(entries, "notes", `m-${index}`).includes(`Wrote many/n-${index}.md`),
				`mutation m-${index} must record write receipt`,
			);
		}

		// Replay the exact same idempotencyKey after 132 mutations, verify reusing it
		// for a different mutation fails with isError and leaves the second note untouched,
		// and read back task.md and other.md in the next step after replay/conflict finish!
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{
							op: "append",
							path: "task.md",
							content: "step 1",
							idempotencyKey: "once-key",
						},
						{ id: "replay-1" },
					),
					fauxToolCall(
						"notes",
						{
							op: "write",
							path: "other.md",
							content: "should-not-write",
							idempotencyKey: "once-key",
						},
						{ id: "conflict-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "read", path: "other.md" },
						{ id: "conflict-read" },
					),
					fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "read-1" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("replayed"),
		]);
		const replay = await root.submit(
			{ type: "input", content: "replay check" },
			BACKGROUND_CONTEXT,
		);
		await replay.wait(BACKGROUND_CONTEXT);
		entries = await allEntries(root);
		assert.equal(toolResultError(entries, "notes", "replay-1"), false);
		assert.equal(toolResultText(entries, "notes", "replay-1"), initialReceipt);
		assert.equal(toolResultError(entries, "notes", "conflict-1"), true);
		assert.ok(
			toolResultText(entries, "notes", "conflict-1").includes("Idempotency key"),
			`expected conflict message, got: ${toolResultText(entries, "notes", "conflict-1")}`,
		);
		assert.equal(toolResultError(entries, "notes", "conflict-read"), true);
		const body = toolResultText(entries, "notes", "read-1");
		const occurrences = body.split("step 1").length - 1;
		assert.equal(
			occurrences,
			1,
			`Expected exact-once append after 132 mutations, got: ${body}`,
		);

		// Fork isolation: modifying task.md on fork must NOT mutate parent.
		const forkAt = entries.at(-1)?.id;
		assert.ok(forkAt !== undefined);
		const fork = await root.fork(
			forkAt,
			{ ownership: { kind: "ownerless" } },
			BACKGROUND_CONTEXT,
		);
		// Verify fork inherits parent's pre-fork note via `fork: "asOf"` before mutating it.
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "f-pre" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("fork pre-read"),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "task.md", content: "forked state" },
						{ id: "f1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("fork wrote"),
		]);
		const forkPreRead = await fork.submit(
			{ type: "input", content: "read inherited note" },
			BACKGROUND_CONTEXT,
		);
		await forkPreRead.wait(BACKGROUND_CONTEXT);
		const preForkText = toolResultText(await allEntries(fork), "notes", "f-pre");
		assert.equal(preForkText, body);
		const forkRun = await fork.submit(
			{ type: "input", content: "edit fork" },
			BACKGROUND_CONTEXT,
		);
		await forkRun.wait(BACKGROUND_CONTEXT);

		// Reopen SQLite across restart and verify parent kept original note and fork kept forked note.
		await harness.close(BACKGROUND_CONTEXT);
		storage = await openNodeSqliteStorage(dbPath);
		harness = await makeHarness(storage, [makeExtension({ compaction })], models, compaction);
		const reopenedRoot = await harness.root(BACKGROUND_CONTEXT);
		const reopenedFork = await harness.conversation(fork.id, BACKGROUND_CONTEXT);
		assert.ok(reopenedFork !== undefined);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "pr" }),
					fauxToolCall("notes", { op: "search", query: "GOAL" }, { id: "ps" }),
					fauxToolCall("notes", { op: "list", path: "many", limit: 3 }, { id: "pl" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("parent checked"),
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "task.md" }, { id: "fr" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("fork checked"),
		]);
		const pCheck = await reopenedRoot.submit(
			{ type: "input", content: "check parent" },
			BACKGROUND_CONTEXT,
		);
		await pCheck.wait(BACKGROUND_CONTEXT);
		const fCheck = await reopenedFork.submit(
			{ type: "input", content: "check fork" },
			BACKGROUND_CONTEXT,
		);
		await fCheck.wait(BACKGROUND_CONTEXT);

		const parentEntries = await allEntries(reopenedRoot);
		const forkEntries = await allEntries(reopenedFork);
		assert.ok(toolResultText(parentEntries, "notes", "pr").includes("goal: verify"));
		assert.ok(toolResultText(parentEntries, "notes", "ps").includes("task.md"));
		assert.ok(toolResultText(parentEntries, "notes", "pl").includes("many/n-"));
		assert.ok(toolResultText(forkEntries, "notes", "fr").includes("forked state"));
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		await rm(tempDir, { recursive: true, force: true });
	}
});

await test("buildDurableRecoveryRecord caps active note preview so long note paths never crowd out recent user intent", () => {
	const longNotes = Array.from({ length: 20 }, (_, index) => ({
		path: `deep/${"segment-".repeat(30)}note-${index}.md`,
		updatedAt: 100 - index,
		bytes: 128,
		version: 1,
	}));
	const correction = "CRITICAL USER CORRECTION: keep the existing public export signature.";
	const summary = buildDurableRecoveryRecord({
		entries: [],
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: correction }],
				timestamp: 1_000,
			},
		],
		notesIndex: { entries: longNotes },
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
	});
	assert.ok(summary.startsWith(AUTO_HANDOFF_PREFIX));
	assert.ok(
		summary.includes("more notes"),
		`expected (+N more) truncation line, got:\n${summary}`,
	);
	assert.ok(
		summary.includes(correction),
		"recent user correction must survive note preview capping",
	);
});

await test("a notes snapshot version mismatch still places a threshold recovery record without a model summary", async () => {
	const compaction: CompactionSettings = {
		enabled: true,
		reserveTokens: 2_000,
		keepRecentTokens: 120,
		backgroundTokens: 0,
	};
	const { faux, models } = makeModels(12_000);
	const harness = await makeHarness(
		new MemoryStorage(),
		[makeExtension({ compaction })],
		models,
		compaction,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);

		// Store an incompatible v2 PosthorseNotesIndexDoc so v1 snapshot/snapshotAsOf throws.
		const futureIndexDoc = defineDoc<{ entries: { path: string }[]; schema: "v2" }>({
			kind: "posthorse.notes.index",
			version: 2,
			scope: "conversation",
			history: "rewindable",
			fork: "asOf",
			initial: () => ({ entries: [], schema: "v2" }),
			checkpointWhen: () => true,
		});
		await root.commit(async (tx) => {
			const idx = await tx.doc(futureIndexDoc, root.id);
			idx.entries.push({ path: "future.md" });
		}, BACKGROUND_CONTEXT);

		faux.setResponses([
			fauxAssistantMessage("ack one"),
			fauxAssistantMessage("ack two"),
			fauxAssistantMessage("after zero-llm rollover"),
		]);
		const s1 = await root.submit(
			{ type: "input", content: `Owner goal one. ${"alpha ".repeat(4_000)}` },
			BACKGROUND_CONTEXT,
		);
		await s1.wait(BACKGROUND_CONTEXT);
		const s2 = await root.submit(
			{ type: "input", content: `Owner goal two. ${"beta ".repeat(4_000)}` },
			BACKGROUND_CONTEXT,
		);
		await s2.wait(BACKGROUND_CONTEXT);
		const s3 = await root.submit(
			{ type: "input", content: "continue after incompatible index" },
			BACKGROUND_CONTEXT,
		);
		await s3.wait(BACKGROUND_CONTEXT);

		const entries = await allEntries(root);
		const thresholdCompaction = entries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(thresholdCompaction !== undefined, "expected automatic threshold compaction");
		const compactionText = JSON.stringify(thresholdCompaction.model);
		assert.ok(compactionText.includes(AUTO_HANDOFF_PREFIX));
		assert.ok(compactionText.includes("Owner goal one."));
		// Exactly 3 normal turn replies, ZERO native LLM summarizer calls.
		assert.equal(faux.state.callCount, 3);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("notes append without idempotencyKey never collides when two turns reuse provider toolCallId 'call_0'", async () => {
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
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
						{ op: "append", path: "log.md", content: "turn one entry" },
						{ id: "call_0" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("turn 1 done"),
		]);
		const t1 = await root.submit(
			{ type: "input", content: "first append" },
			BACKGROUND_CONTEXT,
		);
		await t1.wait(BACKGROUND_CONTEXT);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "append", path: "log.md", content: "turn two entry" },
						{ id: "call_0" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "log.md" }, { id: "read_log" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("turn 2 done"),
		]);
		const t2 = await root.submit(
			{ type: "input", content: "second append" },
			BACKGROUND_CONTEXT,
		);
		await t2.wait(BACKGROUND_CONTEXT);

		const entries = await allEntries(root);
		const callZeroResults = entries
			.flatMap((entry) => entry.model ?? [])
			.filter(
				(message) =>
					message.role === "toolResult" &&
					message.toolName === "notes" &&
					message.toolCallId === "call_0",
			);
		assert.equal(callZeroResults.length, 2);
		for (const result of callZeroResults) {
			if (result.role === "toolResult") {
				assert.equal(result.isError, false, JSON.stringify(result.content));
			}
		}
		const content = toolResultText(entries, "notes", "read_log");
		assert.ok(content.includes("turn one entry"), content);
		assert.ok(content.includes("turn two entry"), content);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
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
				{ op: "write", path: `${index}.md`, content: `${"İ".repeat(100)} shared-marker` },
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
				return (...args: readonly unknown[]): unknown => Reflect.apply(value, target, args);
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
		const seed = await root.submit({ type: "input", content: "seed pair" }, BACKGROUND_CONTEXT);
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
		assert.ok(secondSearch.includes("a.md") && secondSearch.includes("STATE_V2"), secondSearch);
		assert.ok(secondSearch.includes("b.md") && secondSearch.includes("STATE_V2"), secondSearch);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("system prompt section stays byte-invariant across note writes and soft-reminder delivery/consumption", async () => {
	const { faux, models } = makeModels(16_000);
	const softReminder = createPosthorseSoftReminder();
	const policy = { ...WINDOW_POLICY, softReminder };
	const baseExt = makeSummarySupportedExtension({ models });
	const baseSection = baseExt.sections?.[0];
	const baseBeforeRequest = baseExt.hooks?.find(
		(entry) => entry.task === GenerationTask.definition.name,
	);
	assert.ok(baseSection && baseBeforeRequest);
	if (!hasBeforeRequest(baseBeforeRequest.handlers)) {
		throw new Error("expected beforeRequest handler");
	}
	const runBeforeRequest = baseBeforeRequest.handlers.beforeRequest;
	let lastTaskId: TaskId | undefined;
	const wrapped = defineExtension({
		name: "posthorse",
		tools: baseExt.tools ?? [],
		sections: [
			section("posthorse", (input, context) => {
				const pinnedInput = { ...input, policy };
				return baseSection.render(pinnedInput, context);
			}),
		],
		hooks: [
			...(baseExt.hooks ?? []).filter(
				(entry) => entry.task !== GenerationTask.definition.name,
			),
			hook(GenerationTask, {
				beforeRequest(request, api, context) {
					lastTaskId = api.taskId;
					const pinnedApi = { ...api, policy };
					return runBeforeRequest(request, pinnedApi, context);
				},
			}),
		],
	});
	const harness = await makeHarness(new MemoryStorage(), [wrapped], models, {
		enabled: true,
		reserveTokens: 2_000,
	});
	const capturedSections: string[] = [];
	const capturedReminderFlags: boolean[] = [];
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		const capture = (context: TranscriptContext): void => {
			for (const message of context.messages) {
				if (
					message.role === "system" &&
					"sections" in message &&
					typeof message.sections["posthorse"] === "string"
				) {
					capturedSections.push(message.sections["posthorse"]);
				}
			}
			capturedReminderFlags.push(
				context.messages.some(
					(message) =>
						message.role === "user" &&
						JSON.stringify(message.content).includes(POSTHORSE_SOFT_REMINDER_TEXT),
				),
			);
		};
		faux.setResponses([
			(context) => {
				capture(context);
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "write", path: "task.md", content: "v1" },
							{ id: "nw-1" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				capture(context);
				return fauxAssistantMessage("saved note 1");
			},
			(context) => {
				capture(context);
				return fauxAssistantMessage("acknowledged reminder");
			},
			(context) => {
				capture(context);
				return fauxAssistantMessage("after reminder consumed");
			},
		]);
		const t1 = await root.submit(
			{ type: "input", content: "write a note" },
			BACKGROUND_CONTEXT,
		);
		await t1.wait(BACKGROUND_CONTEXT);

		// Simulate Durable firing the passive soft reminder entry + marking AgentDoc.softReminderKey.
		assert.ok(lastTaskId !== undefined);
		const reminder = softReminder.hook({
			conversationId: root.id,
			taskId: lastTaskId,
			tokens: 13_000,
			threshold: 12_600,
			contextWindow: 16_000,
		});
		await root.commit(async (tx) => {
			Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: reminder.key });
			await tx.appendEntry(root.id, {
				kind: reminder.entry.kind,
				data: reminder.entry.data,
			});
		}, BACKGROUND_CONTEXT);

		const t2 = await root.submit({ type: "input", content: "next step" }, BACKGROUND_CONTEXT);
		await t2.wait(BACKGROUND_CONTEXT);

		// Once the assistant answered after the reminder entry, subsequent turns must NOT repeat it.
		const t3 = await root.submit({ type: "input", content: "third step" }, BACKGROUND_CONTEXT);
		await t3.wait(BACKGROUND_CONTEXT);

		assert.equal(capturedSections.length, 4);
		for (const sectionText of capturedSections) {
			assert.equal(sectionText, capturedSections[0]);
			assert.equal(sectionText.includes("saved)"), false, sectionText);
			assert.equal(sectionText.includes(POSTHORSE_SOFT_REMINDER_TEXT), false, sectionText);
		}
		assert.deepEqual(capturedReminderFlags, [false, false, true, false]);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("IMP-115: durable notes rejects lone UTF-16 surrogates in idempotencyKey and normalizes list prefixes", async () => {
	const { faux, models } = makeModels(16_000);
	const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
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
						{ op: "write", path: "sub/item.md", content: "nested note" },
						{ id: "w-sub" },
					),
					fauxToolCall(
						"notes",
						{
							op: "write",
							path: "bad.md",
							content: "nope",
							idempotencyKey: "lone-\uD800-surrogate",
						},
						{ id: "w-bad-key" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("notes", { op: "list", path: "./" }, { id: "list-dot-slash" }),
					fauxToolCall(
						"notes",
						{ op: "list", path: "sub//" },
						{ id: "list-sub-slashes" },
					),
					fauxToolCall("notes", { op: "list", path: "/" }, { id: "list-root-slash" }),
					fauxToolCall("notes", { op: "list", path: "//" }, { id: "list-double-slash" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("checked notes validation"),
		]);
		const turn = await root.submit(
			{ type: "input", content: "validate notes keys and list prefixes" },
			BACKGROUND_CONTEXT,
		);
		await turn.wait(BACKGROUND_CONTEXT);
		const entries = await allEntries(root);
		assert.equal(toolResultError(entries, "notes", "w-sub"), false);
		assert.equal(toolResultError(entries, "notes", "w-bad-key"), true);
		assert.match(toolResultText(entries, "notes", "w-bad-key"), /surrogate/iu);
		assert.equal(toolResultError(entries, "notes", "list-dot-slash"), false);
		assert.ok(toolResultText(entries, "notes", "list-dot-slash").includes("sub/item.md"));
		assert.equal(toolResultError(entries, "notes", "list-sub-slashes"), false);
		assert.ok(toolResultText(entries, "notes", "list-sub-slashes").includes("sub/item.md"));
		assert.equal(toolResultError(entries, "notes", "list-root-slash"), true);
		assert.equal(toolResultError(entries, "notes", "list-double-slash"), true);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("IMP-119: compareNoteIndexEntries orders ties by deterministic code-unit order ('B.md' before 'a.md')", () => {
	const entries = [
		{ path: "a.md", updatedAt: 100, bytes: 10, version: 1 },
		{ path: "B.md", updatedAt: 100, bytes: 10, version: 1 },
	];
	const sorted = entries.toSorted(compareNoteIndexEntries);
	assert.deepEqual(
		sorted.map((entry) => entry.path),
		["B.md", "a.md"],
	);
	const summary = buildDurableRecoveryRecord({
		entries: [],
		messages: [],
		notesIndex: { entries },
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.ok(summary.indexOf("- B.md") < summary.indexOf("- a.md"), summary);
});

await test("IMP-124: formatNoteLines skips oversized notes to fit shorter ones and isSyntheticWrapperText preserves bare prefix user messages", () => {
	// 1. Oversized first note (newest) must be skipped via continue so shorter older notes still appear.
	const oversizedPath = `huge/${"segment-".repeat(600)}big.md`;
	const summaryWithNotes = buildDurableRecoveryRecord({
		entries: [],
		messages: [],
		notesIndex: {
			entries: [
				{ path: oversizedPath, updatedAt: 200, bytes: 10, version: 1 },
				{ path: "short.md", updatedAt: 100, bytes: 10, version: 1 },
			],
		},
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.equal(summaryWithNotes.includes(oversizedPath), false);
	assert.ok(summaryWithNotes.includes("- short.md (v1, 10 bytes)"), summaryWithNotes);
	assert.ok(summaryWithNotes.includes("- (+1 more note)"), summaryWithNotes);
	// Off-by-one reservation check: with 2 notes where note 0 fits alongside "- (+1 more note)"
	// (16 chars) but would NOT fit alongside "- (+2 more notes)" (17 chars), note 0 must survive!
	const exactBoundaryLen =
		MAX_RECOVERY_RECORD_CHARS - "-  (v1, 10 bytes)".length - 1 - "- (+1 more note)".length;
	const exactFitPath = "n".repeat(exactBoundaryLen);
	const exactFitSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: [],
		notesIndex: {
			entries: [
				{ path: exactFitPath, updatedAt: 200, bytes: 10, version: 1 },
				{ path: "second.md", updatedAt: 100, bytes: 10, version: 1 },
			],
		},
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.ok(exactFitSummary.includes(`- ${exactFitPath} (v1, 10 bytes)`), exactFitSummary);
	assert.ok(exactFitSummary.includes("- (+1 more note)"), exactFitSummary);

	// 2. Bare AUTO_HANDOFF_PREFIX and bare prefix + user question are preserved, while real generated records are skipped.
	const generatedRecord = buildDurableRecoveryRecord({
		entries: [],
		messages: [{ role: "user", content: [{ type: "text", text: "inner" }], timestamp: 1 }],
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history",
	});
	const nextSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: [
			{ role: "user", content: [{ type: "text", text: generatedRecord }], timestamp: 10 },
			{ role: "user", content: [{ type: "text", text: AUTO_HANDOFF_PREFIX }], timestamp: 20 },
			{
				role: "user",
				content: [{ type: "text", text: `${AUTO_HANDOFF_PREFIX}\nWhy did this trigger?` }],
				timestamp: 30,
			},
		],
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history",
	});
	assert.ok(nextSummary.includes(`1. ${AUTO_HANDOFF_PREFIX}`), nextSummary);
	assert.ok(nextSummary.includes("Why did this trigger?"), nextSummary);
	assert.equal(
		nextSummary.includes(
			"1. Automatic context rollover recovery record. This record preserves",
		),
		false,
		nextSummary,
	);
});
