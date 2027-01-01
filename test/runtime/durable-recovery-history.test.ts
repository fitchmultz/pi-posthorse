import assert from "node:assert/strict";
import { test } from "node:test";
import { peerSkipReason } from "../pi-loader.ts";
import type { DurableMessage } from "../../src/durable/index.ts";
import type { CompactionSettings } from "@earendil-works/pi-durable";

if (peerSkipReason !== undefined) {
	await test("Durable recovery history", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { CompactionEntry, MemoryStorage, ResetEntry, defineDoc } =
		await import("@earendil-works/pi-durable");
	const {
		AUTO_HANDOFF_PREFIX,
		DURABLE_SUMMARY_PREFIX,
		DURABLE_SUMMARY_SUFFIX,
		MAX_RECOVERY_RECORD_CHARS,
	} = await import("../../src/core-contracts.ts");
	const { buildDurableRecoveryRecord } = await import("../../src/durable/index.ts");
	const { makeModels, makeHarness, allEntries, toolResultText, makeExtension } =
		await import("./durable-test-helpers.ts");

	await test("buildDurableRecoveryRecord respects ContextEdit omissions, reset provenance, and user-quoted prefixes", async () => {
		const { models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			const resetTimestamp = 1_000;
			const userTimestamp = 2_000;
			const entries = await root.commit(async (tx) => {
				const e1 = await tx.appendEntry(root.id, {
					kind: ResetEntry.kind,
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "shared text" }],
							timestamp: resetTimestamp,
						},
					],
				});
				const e2 = await tx.appendEntry(root.id, {
					kind: "pi.user",
					edits: [{ target: e1.id, action: "omit" }],
				});
				const e3 = await tx.appendEntry(root.id, {
					kind: ResetEntry.kind,
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "fresh reset wrapper" }],
							timestamp: 3_000,
						},
					],
				});
				const e4 = await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					model: [
						{
							role: "user",
							content: [
								{
									type: "text",
									text: `${DURABLE_SUMMARY_PREFIX}old summary${DURABLE_SUMMARY_SUFFIX}`,
								},
							],
							timestamp: 500,
						},
					],
					data: { reason: "manual" },
				});
				return [e1, e2, e3, e4];
			}, BACKGROUND_CONTEXT);
			const quotedPrefix = `${AUTO_HANDOFF_PREFIX} User pasted this heading with a correction.`;
			const summary = buildDurableRecoveryRecord({
				entries,
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `${DURABLE_SUMMARY_PREFIX}old summary${DURABLE_SUMMARY_SUFFIX}`,
							},
						],
						timestamp: 500,
					},
					{
						role: "user",
						content: [{ type: "text", text: "shared text" }],
						timestamp: userTimestamp,
					},
					{
						role: "user",
						content: [{ type: "text", text: "fresh reset wrapper" }],
						timestamp: 3_000,
					},
					{
						role: "user",
						content: [{ type: "text", text: quotedPrefix }],
						timestamp: 4_000,
					},
				],
				notesIndex: {
					entries: [{ path: "task.md", updatedAt: 10, bytes: 42, version: 1 }],
				},
				notesToolName: "notes",
				historyPointer: "use history (search/read) to inspect earlier entries",
			});
			assert.ok(summary.startsWith(AUTO_HANDOFF_PREFIX));
			assert.ok(
				summary.includes("shared text"),
				"surviving user message with same text must be kept",
			);
			assert.ok(
				summary.includes("User pasted this heading with a correction."),
				"real user message quoting AUTO_HANDOFF_PREFIX must never be dropped",
			);
			assert.equal(summary.includes("fresh reset wrapper"), false);
			assert.equal(summary.includes("old summary"), false);
			assert.ok(summary.includes("task.md"));
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("standalone durable recovery preserves owner messages starting with literal <sender> XML", async () => {
		const literal = '<sender kind="plugin" id="p"/> keep this literal owner text';
		const { models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			const unrelated = await root.commit(
				(tx) =>
					tx.appendEntry(root.id, {
						kind: "pi.user",
						model: [
							{ role: "user", content: "earlier unrelated input", timestamp: 500 },
						],
					}),
				BACKGROUND_CONTEXT,
			);
			const summary = buildDurableRecoveryRecord({
				entries: [unrelated],
				messages: [
					{ role: "user", content: [{ type: "text", text: literal }], timestamp: 1_000 },
				],
				notesIndex: undefined,
				historyPointer: "use history (search/read) to inspect earlier entries",
				hostKind: "durable",
			});
			assert.ok(summary.includes(literal), summary);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("Durable recovery attributes each message in a mixed entry before filtering owner inputs", async () => {
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			const text = `${AUTO_HANDOFF_PREFIX}\n\nRecovery tools:\nKEEP_THIS_LITERAL_OWNER_TEXT`;
			const input = { role: "user" as const, content: text, timestamp: 500 };
			const messages = [
				{ ...input, origin: { kind: "agent" as const, name: "reviewer" } },
				{ ...input, origin: { kind: "human" as const } },
				{ ...input, origin: { kind: "job" as const } },
			];
			const entry = await root.commit(
				(tx) => tx.appendEntry(root.id, { kind: "pi.user", model: messages }),
				BACKGROUND_CONTEXT,
			);
			const summary = buildDurableRecoveryRecord({
				entries: [entry],
				messages: entry.model ?? [],
				notesIndex: undefined,
				historyPointer: "use history",
			});
			assert.equal(summary.split("KEEP_THIS_LITERAL_OWNER_TEXT").length - 1, 1, summary);
			assert.match(summary, /; 1 owner input\./u);
			const unbound = {
				...input,
				origin: { kind: "human" as const },
				content: "UNBOUND_EDIT_IS_NOT_OWNER",
			};
			const edit = await root.commit(
				(tx) =>
					tx.appendEntry(root.id, {
						kind: "pi.user",
						edits: [{ action: "replace", target: entry.id, messages: [unbound] }],
					}),
				BACKGROUND_CONTEXT,
			);
			const read = fauxToolCall("history", { op: "read", id: String(entry.id) });
			faux.setResponses([
				fauxAssistantMessage([read], { stopReason: "toolUse" }),
				fauxAssistantMessage("checked sender boundaries"),
			]);
			await (
				await root.submit({ type: "input", content: "Read history" }, BACKGROUND_CONTEXT)
			).wait(BACKGROUND_CONTEXT);
			assert.ok(
				toolResultText(await allEntries(root), "history", read.id).endsWith(
					`[agent:reviewer]\n${text}\n[human]\n${text}\n[job]\n${text}`,
				),
			);
			const unboundRecovery = buildDurableRecoveryRecord({
				entries: [entry],
				postCutEntries: [edit],
				messages: (await root.context(BACKGROUND_CONTEXT)).messages.filter(
					(message) => message.role === "user" && message.content === unbound.content,
				),
				notesIndex: undefined,
				historyPointer: "use history",
			});
			assert.doesNotMatch(unboundRecovery, /UNBOUND_EDIT_IS_NOT_OWNER/u);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("Durable recovery keeps the original sender when actual ContextEdit replacements disagree", async () => {
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			const agent = { kind: "agent" as const, name: "reviewer" };
			const human = { kind: "human" as const };
			const inputs = [
				{ role: "user" as const, timestamp: 10, content: "old assignment", origin: agent },
				{ role: "user" as const, timestamp: 11, content: "old correction", origin: human },
			];
			const replacements = [
				{
					role: "user" as const,
					timestamp: 20,
					content: "edited assignment",
					origin: human,
				},
				{
					role: "user" as const,
					timestamp: 21,
					content: "edited correction",
					origin: agent,
				},
			];
			const { targets, edit } = await root.commit(async (tx) => {
				const originals = [];
				for (const input of inputs) {
					originals.push(
						await tx.appendEntry(root.id, { kind: "pi.user", model: [input] }),
					);
				}
				const changes = await tx.appendEntry(root.id, {
					kind: "pi.user",
					edits: originals.map((target, index) => ({
						action: "replace" as const,
						target: target.id,
						messages: replacements.slice(index, index + 1),
					})),
				});
				return { targets: originals, edit: changes };
			}, BACKGROUND_CONTEXT);
			const { messages } = await root.context(BACKGROUND_CONTEXT);
			assert.deepEqual(
				messages.filter((message) => message.role === "user").map(({ content }) => content),
				["edited assignment", "edited correction"],
			);
			const summary = buildDurableRecoveryRecord({
				entries: targets,
				postCutEntries: [edit],
				messages,
				notesIndex: undefined,
				historyPointer: "use history",
			});
			assert.match(summary, /edited correction/u);
			assert.doesNotMatch(summary, /edited assignment|old correction|old assignment/u);
			const read = fauxToolCall("history", { op: "read", id: String(edit.id) });
			const search = fauxToolCall("history", {
				op: "search",
				query: "[human]\nedited correction",
			});
			faux.setResponses([
				fauxAssistantMessage([read, search], { stopReason: "toolUse" }),
				fauxAssistantMessage("checked edited history"),
			]);
			const turn = await root.submit(
				{ type: "input", content: "Read edits" },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			const entries = await allEntries(root);
			const history = toolResultText(entries, "history", read.id);
			assert.ok(history.includes("[agent:reviewer]\nedited assignment"), history);
			assert.ok(history.includes("[human]\nedited correction"), history);
			assert.match(
				toolResultText(entries, "history", search.id),
				new RegExp(`#${edit.id}\\b`, "u"),
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("Durable history reuses on-page origins and reads each off-page target once", async (t) => {
		const { faux, models } = makeModels(16_000);
		const storage = new MemoryStorage();
		const harness = await makeHarness(storage, [makeExtension()], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			const human = { kind: "human" as const };
			const agent = { kind: "agent" as const, name: "reviewer" };
			const input = (content: string, origin: typeof human | typeof agent) => ({
				role: "user" as const,
				timestamp: 10,
				content,
				origin,
			});
			const entries = await root.commit(async (tx) => {
				const distant = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [input("Earlier input", human)],
				});
				// A full history page separates the first target from the edits referencing it.
				for (let index = 0; index < 200; index++) {
					await tx.appendEntry(root.id, { kind: "fixture.log" });
				}
				const nearby = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [input("Earlier input", agent)],
				});
				const mixed = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [input("Earlier input", human), input("Earlier input", agent)],
				});
				for (const revision of ["first", "second"]) {
					await tx.appendEntry(root.id, {
						kind: "pi.user",
						edits: [
							{
								action: "replace",
								target: distant.id,
								messages: [input(`${revision} owner edit`, agent)],
							},
							{
								action: "replace",
								target: nearby.id,
								messages: [input(`${revision} agent edit`, human)],
							},
							{
								action: "replace",
								target: mixed.id,
								messages: [input(`${revision} mixed edit`, human)],
							},
						],
					});
				}
				return { distant, nearby, mixed };
			}, BACKGROUND_CONTEXT);
			const scans = t.mock.method(storage, "scanEntries");
			const absent = fauxToolCall("history", {
				op: "search",
				query: "needle-not-in-history",
			});
			faux.setResponses([
				fauxAssistantMessage([absent], { stopReason: "toolUse" }),
				fauxAssistantMessage("checked all history"),
			]);
			await (
				await root.submit(
					{ type: "input", content: "Search the full history" },
					BACKGROUND_CONTEXT,
				)
			).wait(BACKGROUND_CONTEXT);
			assert.match(
				toolResultText(await allEntries(root), "history", absent.id),
				/No history entries match/u,
			);
			const targets = new Set([entries.distant.id, entries.nearby.id, entries.mixed.id]);
			assert.deepEqual(
				scans.mock.calls.flatMap(({ arguments: [{ minEntryId, maxEntryId }] }) =>
					minEntryId !== undefined && minEntryId === maxEntryId && targets.has(minEntryId)
						? [minEntryId]
						: [],
				),
				[entries.distant.id],
			);

			const queries = [
				["second owner edit", "[human]"],
				["second agent edit", "[agent:reviewer]"],
				["second mixed edit", "[unknown]"],
			] as const;
			const searches = queries.map(([query]) =>
				fauxToolCall("history", { op: "search", query }),
			);
			faux.setResponses([
				fauxAssistantMessage(searches, { stopReason: "toolUse" }),
				fauxAssistantMessage("checked sender labels"),
			]);
			await (
				await root.submit({ type: "input", content: "Find the edits" }, BACKGROUND_CONTEXT)
			).wait(BACKGROUND_CONTEXT);
			const history = await allEntries(root);
			for (const [index, [query, label]] of queries.entries()) {
				const search = searches[index];
				assert.ok(search !== undefined);
				const text = toolResultText(history, "history", search.id);
				assert.ok(text.includes(`${label} ${query}`), text);
			}
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("durable history preserves ContextEdit omit and replace provenance markers", async () => {
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [makeExtension()], models);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			const { target1, target2, editEntry } = await root.commit(async (tx) => {
				const e1 = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [{ role: "user", content: "original one", timestamp: 10 }],
				});
				const e2 = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [{ role: "user", content: "original two", timestamp: 11 }],
				});
				const edited = await tx.appendEntry(root.id, {
					kind: "pi.user",
					edits: [
						{ target: e1.id, action: "omit" },
						{
							target: e2.id,
							action: "replace",
							messages: [
								{ role: "user", content: "replaced body text", timestamp: 12 },
							],
						},
					],
				});
				return { target1: e1.id, target2: e2.id, editEntry: edited.id };
			}, BACKGROUND_CONTEXT);

			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"history",
							{ op: "read", id: String(editEntry) },
							{ id: "h-read" },
						),
						fauxToolCall(
							"history",
							{ op: "search", query: `[edit omit #${target1}]` },
							{ id: "h-search-omit" },
						),
						fauxToolCall(
							"history",
							{ op: "search", query: `[edit replace #${target2}]` },
							{ id: "h-search-replace" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("checked edit provenance"),
			]);
			const turn = await root.submit(
				{ type: "input", content: "inspect edits in history" },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			const entries = await allEntries(root);
			const readText = toolResultText(entries, "history", "h-read");
			assert.ok(readText.includes(`[edit omit #${target1}]`), readText);
			assert.ok(
				readText.includes(`[edit replace #${target2}]\nreplaced body text`),
				readText,
			);
			assert.ok(
				toolResultText(entries, "history", "h-search-omit").includes(`#${editEntry}`),
			);
			assert.ok(
				toolResultText(entries, "history", "h-search-replace").includes(`#${editEntry}`),
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("Recovery preserves user-quoted prefixes while omitting generated wrappers", () => {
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
				{
					role: "user",
					content: [{ type: "text", text: AUTO_HANDOFF_PREFIX }],
					timestamp: 20,
				},
				{
					role: "user",
					content: [
						{ type: "text", text: `${AUTO_HANDOFF_PREFIX}\nWhy did this trigger?` },
					],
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

	await test("nested codemode skips cancelled/running touches and parses compact JSON args strings", () => {
		const messages: DurableMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "Inspect nested codemode calls" }],
				timestamp: 10,
			},
			{
				role: "assistant",
				content: [fauxToolCall("codemode", { code: "return true;" }, { id: "cm1" })],
				api: "faux",
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 11,
			},
			{
				role: "toolResult",
				toolCallId: "cm1",
				toolName: "codemode",
				content: [{ type: "text", text: "script output" }],
				isError: false,
				details: {
					calls: [
						{
							name: "read",
							status: "cancelled",
							subject: { path: "src/cancelled.ts" },
						},
						{
							name: "edit",
							status: "running",
							args: JSON.stringify({ path: "src/running.ts" }),
						},
						{
							name: "read",
							status: "ok",
							args: JSON.stringify({ path: "src/from-json-args.ts" }),
						},
						{ name: "read", status: "ok", args: '{"path":"src/truncated...' },
						{
							name: "bash",
							status: "error",
							args: JSON.stringify({ command: "npm run verify" }),
							error: "verification failed",
						},
					],
				},
				timestamp: 12,
			},
		];
		const summary = buildDurableRecoveryRecord({
			entries: [],
			messages,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history (search/read) to inspect earlier entries",
		});
		assert.equal(summary.includes("src/cancelled.ts"), false, summary);
		assert.equal(summary.includes("src/running.ts"), false, summary);
		assert.ok(summary.includes("- src/from-json-args.ts (read)"), summary);
		assert.ok(summary.includes("[error] bash (npm run verify): verification failed"), summary);
	});

	await test("recovery context normalizes touch paths, clips oversized tight-budget errors, and avoids double-counting nested errors", () => {
		const messages: DurableMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "Fix normalized paths" }],
				timestamp: 10,
			},
			{
				role: "assistant",
				content: [
					fauxToolCall("read", { path: "./src/a.ts" }, { id: "p1" }),
					fauxToolCall("edit", { path: "src//a.ts" }, { id: "p2" }),
					fauxToolCall("read", { path: "/abs//file.ts" }, { id: "p3" }),
					fauxToolCall("read", { path: "C:\\win\\.\\path.ts" }, { id: "p4" }),
					fauxToolCall("read", { path: "../shared//util.ts" }, { id: "p5" }),
					fauxToolCall("read", { path: "link/../real.ts" }, { id: "p6" }),
					fauxToolCall(
						"codemode",
						{ code: "await tools.bash({ command: 'fail' });" },
						{ id: "cm-err" },
					),
				],
				api: "faux",
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 11,
			},
			{
				role: "toolResult",
				toolCallId: "p1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 12,
			},
			{
				role: "toolResult",
				toolCallId: "p2",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 13,
			},
			{
				role: "toolResult",
				toolCallId: "p3",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 14,
			},
			{
				role: "toolResult",
				toolCallId: "p4",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 15,
			},
			{
				role: "toolResult",
				toolCallId: "p5",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 16,
			},
			{
				role: "toolResult",
				toolCallId: "p6",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 17,
			},
			{
				role: "toolResult",
				toolCallId: "cm-err",
				toolName: "codemode",
				content: [{ type: "text", text: "Script failed: nested bash rejected" }],
				isError: true,
				details: {
					calls: [
						{
							name: "bash",
							status: "error",
							args: JSON.stringify({ command: "npm test" }),
							error: "assertion failed",
						},
					],
				},
				timestamp: 18,
			},
			fauxAssistantMessage("done investigating", { timestamp: 19 }),
		];
		const full = buildDurableRecoveryRecord({
			entries: [],
			messages,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history (search/read)",
		});
		assert.ok(full.includes("- src/a.ts (read; edited)"), full);
		assert.equal(full.includes("./src/a.ts"), false, full);
		assert.equal(full.includes("src//a.ts"), false, full);
		assert.ok(full.includes("- /abs/file.ts (read)"), full);
		assert.ok(full.includes("- C:/win/path.ts (read)"), full);
		assert.ok(full.includes("- ../shared/util.ts (read)"), full);
		assert.ok(full.includes("- link/../real.ts (read)"), full);
		assert.ok(full.includes("1 error"), `expected 1 error (no double count), got:\n${full}`);
		assert.equal(full.includes("2 errors"), false, full);

		// Tight budget where the single error line exceeds available outcomes budget:
		// packOutcomes clips the highest-priority error instead of dropping it completely.
		const tightErrorMessages: DurableMessage[] = [
			{ role: "user", content: [{ type: "text", text: "Goal" }], timestamp: 20 },
			{
				role: "assistant",
				content: [fauxToolCall("bash", { command: "npm test" }, { id: "e-tight" })],
				api: "faux",
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 21,
			},
			{
				role: "toolResult",
				toolCallId: "e-tight",
				toolName: "bash",
				content: [{ type: "text", text: `BOOM_${"🚀".repeat(120)}` }],
				isError: true,
				timestamp: 22,
			},
		];
		const tightSummary = buildDurableRecoveryRecord({
			entries: [],
			messages: tightErrorMessages,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history",
			maxChars: 520,
		});
		assert.ok(tightSummary.length <= 520, tightSummary);
		assert.equal(tightSummary.isWellFormed(), true);
		assert.ok(
			tightSummary.includes("Recent tool outcomes (compacted window; verify live state):"),
			`expected clipped error section to survive tight budget, got:\n${tightSummary}`,
		);
		assert.ok(tightSummary.includes("[pending error] bash (npm test): BOOM_"), tightSummary);
	});

	await test("normalizeTouchPath preserves Windows UNC //server/share roots distinct from /server/share", () => {
		const messages: DurableMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "Check UNC vs root path" }],
				timestamp: 10,
			},
			{
				role: "assistant",
				content: [
					fauxToolCall("read", { path: "//server/share/a.ts" }, { id: "u1" }),
					fauxToolCall("read", { path: "\\\\server\\share\\.\\a.ts" }, { id: "u2" }),
					fauxToolCall("edit", { path: "/server/share/a.ts" }, { id: "u3" }),
					fauxToolCall("read", { path: "///posix//root.ts" }, { id: "u4" }),
				],
				api: "faux",
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 11,
			},
			{
				role: "toolResult",
				toolCallId: "u1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 12,
			},
			{
				role: "toolResult",
				toolCallId: "u2",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 13,
			},
			{
				role: "toolResult",
				toolCallId: "u3",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 14,
			},
			{
				role: "toolResult",
				toolCallId: "u4",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 15,
			},
			fauxAssistantMessage("done", { timestamp: 16 }),
		];
		const summary = buildDurableRecoveryRecord({
			entries: [],
			messages,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history (search/read)",
		});
		assert.ok(summary.includes("- //server/share/a.ts (read)"), summary);
		assert.ok(summary.includes("- /server/share/a.ts (edited)"), summary);
		assert.equal(summary.includes("- /server/share/a.ts (read; edited)"), false, summary);
		assert.ok(summary.includes("- /posix/root.ts (read)"), summary);
	});

	await test("A tool failure followed by a length stop is completed, not pending", () => {
		const lengthErrorSummary = buildDurableRecoveryRecord({
			entries: [],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Run check" }], timestamp: 100 },
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: "npm test" }, { id: "lc1" })],
					{
						stopReason: "toolUse",
					},
				),
				{
					role: "toolResult",
					toolCallId: "lc1",
					toolName: "bash",
					content: [{ type: "text", text: "LENGTH_FOLLOWED_ERROR: failed" }],
					isError: true,
					timestamp: 102,
				},
				fauxAssistantMessage("partial explanation", { stopReason: "length" }),
			],
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history (search/read) to inspect earlier entries",
			maxChars: 2_000,
		});
		assert.ok(lengthErrorSummary.includes("- [error] bash"), lengthErrorSummary);
		assert.equal(lengthErrorSummary.includes("[pending error]"), false, lengthErrorSummary);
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

	await test("Oversized notes do not crowd out previews that fit", () => {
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
	});
}
