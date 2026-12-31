import assert from "node:assert/strict";
import { test } from "node:test";
import type { DurableMessage } from "../../src/durable/index.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable recovery budget", { skip: peerSkipReason });
} else {
	const { fauxToolCall } = await import("@earendil-works/pi-ai");
	const { MAX_RECOVERY_RECORD_CHARS } = await import("../../src/core-contracts.ts");
	const { buildDurableRecoveryRecord } = await import("../../src/durable/index.ts");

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
						{
							files: [
								{ path: "src/session.ts", mode: "create", content: "export {};" },
							],
						},
						{ id: "c3" },
					),
					fauxToolCall(
						"apply_patch",
						{
							input: "*** Begin Patch\n*** Update File: src/router.ts\n@@\n*** End Patch",
						},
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
		assert.ok(
			full.includes("Recent tool outcomes (compacted window; verify live state):"),
			full,
		);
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
			fauxToolCall(
				"edit",
				{ path: `packages/core/src/module-${idx}.ts` },
				{ id: `mf-${idx}` },
			),
		);
		const manyFilesMessages: DurableMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: `LARGE_OWNER_GOAL ${"detail ".repeat(170).trim()}` },
				],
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

	await test("recovery truncation preserves UTF-16 well-formedness across non-BMP surrogate boundaries", () => {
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

	await test("linear fitInputsWithinBudget and rich section packing match exact boundary behavior", () => {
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

	await test("tight-budget error preservation stays monotonic when short non-error outcomes follow a long pending error", () => {
		const messages: DurableMessage[] = [
			{ role: "user", content: [{ type: "text", text: "Run tests" }], timestamp: 10 },
			{
				role: "assistant",
				content: [
					fauxToolCall(
						"bash",
						{ command: "npm test -- --filter=auth-suite" },
						{ id: "e1" },
					),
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
				assert.ok(
					hasError,
					`error disappeared monotonically at budget=${budget}:\n${summary}`,
				);
			}
			if (hasError) {
				sawError = true;
			}
		}
		assert.equal(sawError, true);
	});
}
