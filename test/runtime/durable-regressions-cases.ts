import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { CompactionEntry, MemoryStorage, ResetEntry } from "@earendil-works/pi-durable";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_RECOVERY_RECORD_CHARS,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
} from "../../src/core-contracts.ts";
import { buildDurableRecoveryRecord, type DurableMessage } from "../../src/durable/index.ts";
import {
	makeModels,
	makeHarness,
	allEntries,
	toolResultText,
	makeExtension,
} from "./durable-test-helpers.ts";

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
			notesIndex: { entries: [{ path: "task.md", updatedAt: 10, bytes: 42, version: 1 }] },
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
					model: [{ role: "user", content: "earlier unrelated input", timestamp: 500 }],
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

await test("buildDurableRecoveryRecord enriches working set, tool outcomes, and scope, and preserves errors under tight budgets", () => {
	const messages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Fix the auth middleware and run tests" }],
			timestamp: 100,
		},
		{
			role: "assistant",
			content: [
				fauxToolCall("read", { path: "src/auth.ts" }, { id: "c1" }),
				fauxToolCall("edit", { path: "src/auth.ts" }, { id: "c2" }),
				fauxToolCall(
					"write_files",
					{ files: [{ path: "src/session.ts", mode: "create", content: "export {};" }] },
					{ id: "c3" },
				),
				fauxToolCall(
					"apply_patch",
					{ input: "*** Begin Patch\n*** Update File: src/router.ts\n@@\n*** End Patch" },
					{ id: "c4" },
				),
				fauxToolCall("bash", { command: "npm test" }, { id: "c5" }),
				fauxToolCall("codemode", { code: "return true;" }, { id: "c6" }),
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
			timestamp: 101,
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "export function auth() {}" }],
			isError: false,
			timestamp: 102,
		},
		{
			role: "toolResult",
			toolCallId: "c2",
			toolName: "edit",
			content: [{ type: "text", text: "Edited src/auth.ts" }],
			isError: false,
			timestamp: 103,
		},
		{
			role: "toolResult",
			toolCallId: "c3",
			toolName: "write_files",
			content: [{ type: "text", text: "Created src/session.ts" }],
			isError: false,
			timestamp: 104,
		},
		{
			role: "toolResult",
			toolCallId: "c4",
			toolName: "apply_patch",
			content: [{ type: "text", text: "Patched src/router.ts" }],
			isError: false,
			timestamp: 105,
		},
		{
			role: "toolResult",
			toolCallId: "c5",
			toolName: "bash",
			content: [{ type: "text", text: "FAIL test/auth.test.ts: expected 401 got 500" }],
			isError: true,
			timestamp: 106,
		},
		{
			role: "toolResult",
			toolCallId: "c6",
			toolName: "codemode",
			content: [{ type: "text", text: "ran script" }],
			isError: false,
			details: {
				calls: [
					{ name: "read", status: "done", subject: { path: "src/config.ts" } },
					{
						name: "bash",
						status: "error",
						arguments: { command: "npm run lint" },
						error: "oxlint found 1 error in src/auth.ts",
					},
				],
			},
			timestamp: 107,
		},
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "npm run check" }, { id: "c7" })],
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
			timestamp: 108,
		},
		{
			role: "toolResult",
			toolCallId: "c7",
			toolName: "bash",
			content: [{ type: "text", text: "tsc passed with 0 errors" }],
			isError: false,
			timestamp: 109,
		},
	];
	const full = buildDurableRecoveryRecord({
		entries: [],
		messages,
		notesIndex: { entries: [{ path: "task.md", updatedAt: 10, bytes: 64, version: 2 }] },
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
	});
	assert.ok(
		full.includes("Working set (compacted window; verify live state if modified):"),
		full,
	);
	assert.ok(full.includes("- src/auth.ts (read; edited)"), full);
	assert.ok(full.includes("- src/session.ts (edited)"), full);
	assert.ok(full.includes("- src/router.ts (edited)"), full);
	assert.ok(full.includes("- src/config.ts (read)"), full);
	assert.ok(full.includes("Recent tool outcomes (compacted window; verify live state):"), full);
	assert.ok(
		full.includes("[error] bash (npm test): FAIL test/auth.test.ts: expected 401 got 500"),
		full,
	);
	assert.ok(
		full.includes("[error] bash (npm run lint): oxlint found 1 error in src/auth.ts"),
		full,
	);
	assert.ok(
		full.includes("[pending result] bash (npm run check): tsc passed with 0 errors"),
		full,
	);
	assert.ok(full.includes("Compacted window scope:"), full);

	// Tight-budget regression test: many touched files must not drop recent errors/outcomes.
	const manyFileCalls = Array.from({ length: 25 }, (_, index) =>
		fauxToolCall(
			"read",
			{ path: `src/modules/feature-${index}/implementation.ts` },
			{ id: `r${index}` },
		),
	);
	const manyFileResults: DurableMessage[] = manyFileCalls.map((call, index) => ({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: `file ${index}` }],
		isError: false,
		timestamp: 200 + index,
	}));
	const tightMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "CRITICAL_OWNER_GOAL" }],
			timestamp: 199,
		},
		{
			role: "assistant",
			content: [
				...manyFileCalls,
				fauxToolCall("edit", { path: "src/critical.ts" }, { id: "ce1" }),
				fauxToolCall("bash", { command: "npm test" }, { id: "cb1" }),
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
			timestamp: 200,
		},
		...manyFileResults,
		{
			role: "toolResult",
			toolCallId: "ce1",
			toolName: "edit",
			content: [{ type: "text", text: "Edited src/critical.ts" }],
			isError: false,
			timestamp: 250,
		},
		{
			role: "toolResult",
			toolCallId: "cb1",
			toolName: "bash",
			content: [{ type: "text", text: "FATAL_TEST_FAILURE: token mismatch" }],
			isError: true,
			timestamp: 251,
		},
	];
	const tightBudget = 1_100;
	const tight = buildDurableRecoveryRecord({
		entries: [],
		messages: tightMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: tightBudget,
	});
	assert.ok(tight.length <= tightBudget, `expected <= ${tightBudget}, got ${tight.length}`);
	assert.ok(tight.includes("CRITICAL_OWNER_GOAL"), tight);
	assert.ok(tight.includes("- src/critical.ts (edited)"), tight);
	assert.ok(
		tight.includes("FATAL_TEST_FAILURE: token mismatch"),
		`expected recent error outcome to survive under tight budget, got:\n${tight}`,
	);

	// Batch of pending non-error reads + an earlier completed error: error must be prioritized over pending reads.
	const pendingReadCalls = Array.from({ length: 12 }, (_, index) =>
		fauxToolCall("read", { path: `src/pending-${index}.ts` }, { id: `pr${index}` }),
	);
	const pendingReadResults: DurableMessage[] = pendingReadCalls.map((call, index) => ({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: `pending read content ${"x".repeat(160)} ${index}` }],
		isError: false,
		timestamp: 320 + index,
	}));
	const errorVsPendingMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Check failing tests" }],
			timestamp: 300,
		},
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "npm test" }, { id: "err-call" })],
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
			timestamp: 301,
		},
		{
			role: "toolResult",
			toolCallId: "err-call",
			toolName: "bash",
			content: [{ type: "text", text: "PRIORITIZED_ERROR: migration checksum mismatch" }],
			isError: true,
			timestamp: 302,
		},
		{
			role: "assistant",
			content: pendingReadCalls,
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
			timestamp: 310,
		},
		...pendingReadResults,
	];
	const errorVsPending = buildDurableRecoveryRecord({
		entries: [],
		messages: errorVsPendingMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 1_200,
	});
	assert.ok(errorVsPending.length <= 1_200);
	assert.ok(
		errorVsPending.includes("PRIORITIZED_ERROR: migration checksum mismatch"),
		`expected error to take priority over pending non-error reads, got:\n${errorVsPending}`,
	);

	// Large owner brief with no tool touches/outcomes: short scope line must not waste 1/3 of budget.
	const ownerBrief1 = `BRIEF_ONE ${"requirement ".repeat(120).trim()}`;
	const ownerBrief2 = `BRIEF_TWO ${"constraint ".repeat(120).trim()}`;
	const noToolsBudget = 3_600;
	const noToolsSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: [
			{ role: "user", content: [{ type: "text", text: ownerBrief1 }], timestamp: 400 },
			{ role: "user", content: [{ type: "text", text: ownerBrief2 }], timestamp: 401 },
		],
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: noToolsBudget,
	});
	assert.ok(noToolsSummary.length <= noToolsBudget);
	assert.ok(
		noToolsSummary.includes(ownerBrief1) && noToolsSummary.includes(ownerBrief2),
		`expected both large owner briefs to fit when no files/outcomes exist, got length ${noToolsSummary.length}:\n${noToolsSummary}`,
	);

	// 4 oversized notable command outputs + 1 earlier shorter notable output under tight budget:
	// MAX_NOTABLE_OUTCOMES must apply to retained notable outcomes, not pre-sliced candidates.
	const oversizedNotables: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Run checks" }], timestamp: 500 },
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "echo short" }, { id: "n-short" })],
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
			timestamp: 501,
		},
		{
			role: "toolResult",
			toolCallId: "n-short",
			toolName: "bash",
			content: [{ type: "text", text: "OK_SHORT" }],
			isError: false,
			timestamp: 502,
		},
		...[1, 2, 3, 4].flatMap<DurableMessage>((idx) => [
			{
				role: "assistant",
				content: [
					fauxToolCall(
						"bash",
						{ command: `long-cmd-${idx}-${"a".repeat(80)}` },
						{ id: `n-long-${idx}` },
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
				timestamp: 510 + idx * 2,
			},
			{
				role: "toolResult",
				toolCallId: `n-long-${idx}`,
				toolName: "bash",
				content: [{ type: "text", text: `LONG_OUTPUT_${idx} ${"z".repeat(220)}` }],
				isError: false,
				timestamp: 511 + idx * 2,
			},
		]),
		{
			role: "assistant",
			content: [{ type: "text", text: "finished checks" }],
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
			stopReason: "stop",
			timestamp: 530,
		},
	];
	// Pick a tight maxChars where the 4 long notable lines (~230 chars each) won't fit in the
	// outcomes budget (~125 chars left after header+inputs+scope), while the shorter earlier outcome fits cleanly.
	const notableSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: oversizedNotables,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 620,
	});
	assert.ok(notableSummary.length <= 620);
	assert.ok(
		notableSummary.includes("OK_SHORT"),
		`expected shorter earlier notable outcome to fit when 4 recent notables are oversized, got:\n${notableSummary}`,
	);

	// Bidirectional spillover + aligned reserve:
	// Many touched files + 1 short outcome + large owner brief -> unused outcomes share flows into working set.
	const manyFilesCalls = Array.from({ length: 18 }, (_, idx) =>
		fauxToolCall("edit", { path: `packages/core/src/module-${idx}.ts` }, { id: `mf-${idx}` }),
	);
	const manyFilesMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: `LARGE_OWNER_GOAL ${"detail ".repeat(170).trim()}` }],
			timestamp: 600,
		},
		{
			role: "assistant",
			content: [
				...manyFilesCalls,
				fauxToolCall("bash", { command: "true" }, { id: "mf-ok" }),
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
			timestamp: 601,
		},
		...manyFilesCalls.map<DurableMessage>((call, idx) => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "edit",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 602 + idx,
		})),
		{
			role: "toolResult",
			toolCallId: "mf-ok",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 630,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "done" }],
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
			stopReason: "stop",
			timestamp: 631,
		},
	];
	const spilloverBudget = 2_400;
	const spilloverSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: manyFilesMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: spilloverBudget,
	});
	assert.ok(spilloverSummary.length <= spilloverBudget);
	assert.ok(spilloverSummary.includes("LARGE_OWNER_GOAL"), spilloverSummary);
	// Working set must spill into unused outcomes budget (well over half of the ~750-char remaining room).
	const wsSectionStart = spilloverSummary.indexOf("Working set (compacted window;");
	const outSectionStart = spilloverSummary.indexOf("Recent tool outcomes (compacted window;");
	assert.ok(wsSectionStart >= 0 && outSectionStart > wsSectionStart, spilloverSummary);
	const wsSectionLen = outSectionStart - wsSectionStart;
	assert.ok(
		wsSectionLen > 450,
		`expected working set to spill into unused outcomes budget (>450 chars), got ${wsSectionLen}:\n${spilloverSummary}`,
	);

	// Many touched files + 1 long failing test under tight budget:
	// Outcomes/failures must be packed BEFORE expanding working set so the failing test is NEVER dropped
	// just to show extra file paths.
	const longFailureText = `LONG_TEST_FAILURE: assertion mismatch in checkout pipeline ${"detail ".repeat(22).trim()}`;
	const failureVsFilesMessages: DurableMessage[] = [
		{
			role: "user",
			content: [{ type: "text", text: "Fix checkout tests" }],
			timestamp: 700,
		},
		{
			role: "assistant",
			content: [
				...manyFilesCalls,
				fauxToolCall("bash", { command: "true" }, { id: "mf-short-ok" }),
				fauxToolCall(
					"bash",
					{ command: "npm test -- checkout.test.ts" },
					{ id: "mf-fail" },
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
			timestamp: 701,
		},
		...manyFilesCalls.map<DurableMessage>((call, idx) => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "edit",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 702 + idx,
		})),
		{
			role: "toolResult",
			toolCallId: "mf-short-ok",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 729,
		},
		{
			role: "toolResult",
			toolCallId: "mf-fail",
			toolName: "bash",
			content: [{ type: "text", text: longFailureText }],
			isError: true,
			timestamp: 730,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "investigating failure" }],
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
			stopReason: "stop",
			timestamp: 731,
		},
	];
	// Header + input + scope is ~520 chars; maxChars: 840 leaves ~320 chars for files + failure,
	// so half (~160 chars) is smaller than the ~235-char failure line, forcing outcome prioritization.
	const failureVsFiles = buildDurableRecoveryRecord({
		entries: [],
		messages: failureVsFilesMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 840,
	});
	assert.ok(failureVsFiles.length <= 840);
	assert.ok(
		failureVsFiles.includes("LONG_TEST_FAILURE: assertion mismatch in checkout pipeline"),
		`expected long failing test to survive ahead of extra file paths, got:\n${failureVsFiles}`,
	);

	// Reused provider toolCallId ("call_0") across turns must bind turn-locally, and
	// errorFloor must drop scopeLine if needed under an ultra-tight budget so errors survive.
	const reusedCallIdMessages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Fix build" }], timestamp: 800 },
		{
			role: "assistant",
			content: [fauxToolCall("edit", { path: "src/turn1-target.ts" }, { id: "call_0" })],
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
			timestamp: 801,
		},
		{
			role: "toolResult",
			toolCallId: "call_0",
			toolName: "edit",
			content: [{ type: "text", text: "edited" }],
			isError: false,
			timestamp: 802,
		},
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: "npm test" }, { id: "call_0" })],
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
			timestamp: 803,
		},
		{
			role: "toolResult",
			toolCallId: "call_0",
			toolName: "bash",
			content: [{ type: "text", text: "REUSED_ID_ERROR: build failed" }],
			isError: true,
			timestamp: 804,
		},
	];
	const reusedSummary = buildDurableRecoveryRecord({
		entries: [],
		messages: reusedCallIdMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 2_000,
	});
	assert.ok(reusedSummary.includes("src/turn1-target.ts (edited)"), reusedSummary);
	assert.ok(reusedSummary.includes("REUSED_ID_ERROR: build failed"), reusedSummary);
	assert.ok(reusedSummary.includes("2 tool calls"), reusedSummary);

	// Ultra-tight budget where header + input (~435 chars) + error (~105 chars) fit in 560 chars
	// ONLY when scopeLine (~70 chars) is dropped for errorFloor.
	const tightErrorDropScope = buildDurableRecoveryRecord({
		entries: [],
		messages: reusedCallIdMessages,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read) to inspect earlier entries",
		maxChars: 560,
	});
	assert.ok(tightErrorDropScope.length <= 560);
	assert.ok(
		tightErrorDropScope.includes("REUSED_ID_ERROR: build failed"),
		`expected errorFloor to drop scopeLine under tight budget, got:\n${tightErrorDropScope}`,
	);
});

await test("IMP-114: nested codemode skips cancelled/running touches and parses compact JSON args strings", () => {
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
					{ name: "read", status: "cancelled", subject: { path: "src/cancelled.ts" } },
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

await test("IMP-116: recovery truncation preserves UTF-16 well-formedness across non-BMP surrogate boundaries", () => {
	const longEmojiInput = `a${"🚀".repeat(MAX_RECOVERY_RECORD_CHARS)}`;
	const longEmojiTarget = `cmd-${"🔥".repeat(80)}`;
	const longEmojiError = `err-${"🧪".repeat(200)}`;
	const messages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: longEmojiInput }], timestamp: 10 },
		{
			role: "assistant",
			content: [fauxToolCall("bash", { command: longEmojiTarget }, { id: "e1" })],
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
			toolCallId: "e1",
			toolName: "bash",
			content: [{ type: "text", text: longEmojiError }],
			isError: true,
			timestamp: 12,
		},
	];
	for (const maxChars of [120, 251, 350, 481, 600, 901, 1_500, 4_000]) {
		const summary = buildDurableRecoveryRecord({
			entries: [],
			messages,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history (search/read)",
			maxChars,
		});
		assert.ok(summary.length <= maxChars, `length ${summary.length} > ${maxChars}`);
		assert.equal(summary.isWellFormed(), true, `lone surrogate at maxChars=${maxChars}`);
	}
});

await test("IMP-117: linear fitInputsWithinBudget and rich section packing match exact boundary behavior", () => {
	const inputs = Array.from({ length: 400 }, (_, index) => ({
		role: "user" as const,
		content: [{ type: "text" as const, text: `step-${index + 1}: ${"x".repeat(12)}` }],
		timestamp: 1_000 + index,
	}));
	const full = buildDurableRecoveryRecord({
		entries: [],
		messages: inputs,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read)",
		maxChars: 20_000,
	});
	assert.ok(full.includes("1. step-1:"), full);
	assert.ok(full.includes("400. step-400:"), full);
	assert.equal(full.includes("earlier input"), false);

	// Exact boundary: shrinking by 1 char from full omits input #1 and inserts omission line.
	const tight = buildDurableRecoveryRecord({
		entries: [],
		messages: inputs,
		notesIndex: undefined,
		notesToolName: "notes",
		historyPointer: "use history (search/read)",
		maxChars: full.length - 1,
	});
	assert.ok(tight.length <= full.length - 1);
	assert.ok(tight.includes("earlier input"), tight);
	assert.ok(tight.includes("400. step-400:"), tight);

	// Fallback when no input fits: omits all 400 inputs cleanly with and without history.
	for (const historyAvailable of [true, false]) {
		const fallback = buildDurableRecoveryRecord({
			entries: [],
			messages: inputs,
			notesIndex: undefined,
			notesToolName: "notes",
			historyPointer: "use history",
			historyAvailable,
			maxChars: 380,
		});
		assert.ok(fallback.length <= 380);
		assert.ok(
			fallback.includes(
				historyAvailable
					? "(400 earlier inputs omitted; inspect history)"
					: "(400 earlier inputs omitted)",
			),
			fallback,
		);
	}
});

await test("IMP-118: recovery context normalizes touch paths, clips oversized tight-budget errors, and avoids double-counting nested errors", () => {
	const messages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Fix normalized paths" }], timestamp: 10 },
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

await test("IMP-120: durable history preserves ContextEdit omit and replace provenance markers", async () => {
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
						messages: [{ role: "user", content: "replaced body text", timestamp: 12 }],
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
		assert.ok(readText.includes(`[edit replace #${target2}]\nreplaced body text`), readText);
		assert.ok(toolResultText(entries, "history", "h-search-omit").includes(`#${editEntry}`));
		assert.ok(toolResultText(entries, "history", "h-search-replace").includes(`#${editEntry}`));
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("IMP-118 regression: normalizeTouchPath preserves Windows UNC //server/share roots distinct from /server/share", () => {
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

await test("IMP-118 regression: tight-budget error preservation stays monotonic when short non-error outcomes follow a long pending error", () => {
	const messages: DurableMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Run tests" }], timestamp: 10 },
		{
			role: "assistant",
			content: [
				fauxToolCall("bash", { command: "npm test -- --filter=auth-suite" }, { id: "e1" }),
				fauxToolCall("read", { path: "a.ts" }, { id: "r1" }),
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
			toolCallId: "e1",
			toolName: "bash",
			content: [{ type: "text", text: `ASSERTION_FAILURE_${"x".repeat(200)}` }],
			isError: true,
			timestamp: 12,
		},
		{
			role: "toolResult",
			toolCallId: "r1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 13,
		},
	];
	let sawError = false;
	for (let budget = 400; budget <= 650; budget++) {
		const summary = buildDurableRecoveryRecord({
			entries: [],
			messages,
			notesIndex: undefined,
			historyPointer: "history",
			maxChars: budget,
		});
		assert.ok(summary.length <= budget, `budget=${budget} exceeded (${summary.length})`);
		assert.equal(summary.isWellFormed(), true, `lone surrogate at budget=${budget}`);
		const hasError = summary.includes("[pending error] bash");
		if (budget === 438 || budget === 439) {
			assert.ok(hasError, `expected pending error at budget=${budget}, got:\n${summary}`);
			assert.equal(
				summary.includes("[pending result] read"),
				false,
				`short read must not displace pending error at budget=${budget}:\n${summary}`,
			);
		}
		if (sawError) {
			assert.ok(hasError, `error disappeared monotonically at budget=${budget}:\n${summary}`);
		}
		if (hasError) {
			sawError = true;
		}
	}
	assert.equal(sawError, true);
});
