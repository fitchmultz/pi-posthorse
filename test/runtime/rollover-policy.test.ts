import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import {
	POSTHORSE_SOFT_REMINDER_TEXT,
	REMINDER_TYPE,
	RESET_DEFERRED_TYPE,
	isRecord,
} from "../../src/core-contracts.ts";
import { SUPPRESSED_REMINDER_TYPE } from "../../src/reminders.ts";
import {
	deepFreeze,
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	nextToolCallId,
	requireValue,
	record,
	stringValue,
} from "../harness.ts";
import { buildGuidance } from "../../src/budget.ts";
import { wrapGuidanceSection } from "../../src/guidance-placement.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { stripRetainedThinkingSignatures } from "../../src/rollover.ts";
import {
	type TestContext,
	emptyProjection,
	indexedBranch,
	setup,
	toolText,
	guidanceFor,
	projectContext,
	run,
	turnEnd,
	usageContext,
	automaticResult,
	automaticHandoff,
} from "../posthorse-helpers.ts";

await test("new_context requests a turn-boundary reset and automatic rollover builds a recovery record", async () => {
	const { handlers, tools, context } = await setup();
	const result = await run(tools, "new_context", { handoff: "continue here" }, context);
	assert.match(toolText(result), /Requested a fresh Pi context/);
	assert.equal(
		requireValue(handlers.get("session_before_compact"))({ reason: "manual" }, context),
		undefined,
		"manual /compact is left to Pi",
	);

	const handoff = automaticHandoff(handlers, context, [
		{
			type: "message",
			id: "user",
			timestamp: "2026-09-02T10:00:00Z",
			message: { role: "user", content: "keep working on the fix" },
		},
	]);
	assert.match(handoff, /^Automatic context rollover recovery record\./);
	assert.match(handoff, /owner input.*entry user/);
	assert.match(handoff, /keep working on the fix/);
	assert.match(handoff, /not current progress/);

	const prior = automaticHandoff(handlers, context, [
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "prior",
			timestamp: "2026-09-02T10:01:00Z",
			summary: "persisted task",
		},
	]);
	assert.match(prior, /older checkpoint; possibly stale/);
	assert.match(prior, /persisted task/);
	assert.match(prior, /No selected current-window/);
	assert.ok(prior.indexOf("No selected current-window") < prior.indexOf("older checkpoint"));

	const nonRecursive = automaticHandoff(handlers, context, [
		{
			type: "compaction",
			details: { posthorse: 1, reason: "threshold" },
			id: "prior-auto",
			timestamp: "2026-09-02T10:02:00Z",
			summary: "Automatic context rollover recovery record.\nSECRET NESTED TEXT",
		},
	]);
	assert.match(nonRecursive, /Earlier automatic records skipped/);
	assert.match(nonRecursive, /prior-auto/);
	assert.doesNotMatch(nonRecursive, /SECRET NESTED TEXT/);
});

await test("a minimum-budget automatic record keeps a complete history pointer without nested evidence", () => {
	const boundary = {
		type: "compaction",
		id: "deadbeef",
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
		summary: "Automatic context rollover recovery record.\nOLD_EVIDENCE",
	};
	const branches = [
		[boundary],
		Array.from({ length: 100 }, (_unused, index) => ({
			...boundary,
			id: `record-${index}`,
		})),
	];
	for (const [index, entries] of branches.entries()) {
		const handoff = buildAutoRecovery(entries, [], 1_000, {
			ownerQuestionRegistered: false,
		}).handoff;
		assert.ok(handoff.length <= 1_000);
		assert.match(
			handoff,
			index === 0 ? /use history read.*deadbeef/ : /use history read.*record-99/,
		);
		assert.doesNotMatch(handoff, /OLD_EVIDENCE/);
		if (index === 1) {
			const skipped = handoff
				.split("\n")
				.find((line) => line.startsWith("Earlier automatic records skipped"));
			const match =
				/^Earlier automatic records skipped \(not nested; use history read\): (.+); (\d+) earlier record\(s\) not listed\.$/u.exec(
					skipped ?? "",
				);
			assert.ok(match !== null);
			const listed = match[1]?.split(", ") ?? [];
			assert.ok(listed.length > 1);
			assert.equal(Number(match[2]), 100 - listed.length);
		}
	}
});

await test("automatic ancestry pins the chain root mission without resurrecting intermediate or pre-reset intent", async () => {
	const { handlers, context } = await setup();
	const automatic = (id: string) => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
		summary: "Automatic context rollover recovery record.\nSECRET_NESTED_TOOL_EVIDENCE",
	});
	const explicit = (id: string) => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "explicit" },
		summary: "Fresh context for new task.",
	});
	const branch = [
		{
			type: "message",
			id: "pre-reset",
			message: { role: "user", content: "PRE_RESET_OWNER_INTENT" },
		},
		explicit("reset-1"),
		{
			type: "message",
			id: "root-mission",
			timestamp: "2026-10-10T16:00:00Z",
			message: { role: "user", content: "ROOT_CHAIN_MISSION" },
		},
		{
			type: "message",
			id: "intermediate",
			timestamp: "2026-10-10T16:20:00Z",
			message: { role: "user", content: "INTERMEDIATE_OWNER_INTENT" },
		},
		automatic("auto-1"),
		{
			type: "message",
			id: "nearest-owner",
			timestamp: "2026-10-10T16:40:00Z",
			message: {
				role: "user",
				content: `CURRENT_OWNER_START ${"x".repeat(15_000)} CURRENT_OWNER_TAIL`,
			},
		},
		automatic("auto-2"),
		automatic("auto-3"),
	];
	const handoff = automaticHandoff(handlers, context, branch);
	assert.ok(handoff.length <= 20_000);
	assert.match(handoff, /ROOT_CHAIN_MISSION/);
	assert.match(
		handoff,
		/session root mission \(owner input; from 3 compactions ago — verify if still current\) \| 2026-10-10T16:00:00Z \| entry root-mission\]/,
	);
	assert.match(handoff, /CURRENT_OWNER_START/);
	assert.match(handoff, /CURRENT_OWNER_TAIL/);
	assert.match(
		handoff,
		/owner input; carried from an earlier window, possibly already handled; not current progress \(from 2 compactions ago — verify if still current\)/,
	);
	assert.match(handoff, /2026-10-10T16:40:00Z \| entry nearest-owner/);
	assert.match(handoff, /auto-3, auto-2/);
	assert.doesNotMatch(
		handoff,
		/PRE_RESET_OWNER_INTENT|INTERMEDIATE_OWNER_INTENT|SECRET_NESTED_TOOL_EVIDENCE|auto-1/,
	);
});

await test("a short owner follow-up keeps the earlier task in later recovery records", async () => {
	const { handlers, context } = await setup();
	const automatic = (id: string) => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
		summary: "Automatic context rollover recovery record.",
	});
	const task = {
		type: "message",
		id: "task",
		timestamp: "2026-11-10T21:14:15Z",
		message: { role: "user", content: `TASK_START ${"x".repeat(1_200)} TASK_RULES` },
	};
	const followUp = {
		type: "message",
		id: "follow-up",
		timestamp: "2026-11-10T22:00:50Z",
		message: { role: "user", content: "Continue." },
	};
	const carried = (id: string, compactionsAgo: number) =>
		new RegExp(
			`owner input; carried from an earlier window, possibly already handled; not current progress \\(from ${compactionsAgo} ${compactionsAgo === 1 ? "compaction" : "compactions"} ago — verify if still current\\) \\| [^|]+ \\| entry ${id}\\]`,
		);
	const inItsWindow = automaticHandoff(handlers, context, [task, automatic("auto-1"), followUp]);
	assert.match(inItsWindow, carried("task", 1));
	assert.match(inItsWindow, /TASK_START x+ TASK_RULES/);
	assert.match(
		inItsWindow,
		/\[owner input \| 2026-11-10T22:00:50Z \| entry follow-up\]\nContinue\./,
	);

	const later = automaticHandoff(handlers, context, [
		task,
		automatic("auto-1"),
		followUp,
		automatic("auto-2"),
		automatic("auto-3"),
	]);
	assert.match(later, carried("task", 3));
	assert.match(later, /TASK_START x+ TASK_RULES/);
	assert.match(later, carried("follow-up", 2));
	assert.ok(later.indexOf("entry task]") < later.indexOf("entry follow-up]"), "oldest first");
	assert.match(later, /auto-3, auto-2/);
	assert.doesNotMatch(later, /auto-1/);
});

await test("automatic recovery keeps whole graphemes in truncated owner previews", async () => {
	const { handlers, context } = await setup();
	const branch = ["start", "🚀".repeat(2500), "👩‍💻".repeat(1000), "end"].map((content, id) => ({
		type: "message",
		id: String(id),
		message: { role: "user", content },
	}));
	const handoff = automaticHandoff(handlers, context, branch);
	assert.match(handoff, /entry 1\] 🚀+…🚀+$/mu);
	assert.match(handoff, /entry 2\] (?:👩‍💻)+…(?:👩‍💻)+$/mu);
});

await test("long parent assignments share spare room without displacing earlier index entries", () => {
	const request = (id: string, content: string) => ({
		type: "message",
		id,
		message: { role: "user", content },
	});
	const prefix = "a".repeat(119);
	const short = "b".repeat(210);
	const render = (limit: number, expanded: boolean) =>
		buildAutoRecovery(
			[
				request("task", "Start."),
				{
					type: "message",
					id: "role",
					message: {
						role: "system",
						sections: { delegation_role: "Assigned by parent." },
					},
				},
				request("long", expanded ? `${prefix}${"x".repeat(4500)} FINAL` : `${prefix}…`),
				request("short", expanded ? short : `${short.slice(0, 119)}…`),
				{
					type: "custom_message",
					id: "report",
					customType: "status",
					display: true,
					content: "Working.",
				},
				request("end", "Continue."),
			],
			[],
			limit,
			{ ownerQuestionRegistered: false },
		).handoff;
	for (const limit of [1000, 2000, 2400]) {
		const actual = render(limit, true);
		assert.ok(actual.length <= limit);
		// A control with the original one-line previews must select exactly the same entries.
		assert.equal(
			actual.replace(/x+…x+ FINAL/u, "…").replace(short, `${short.slice(0, 119)}…`),
			render(limit, false),
		);
	}
	const shared = render(2400, true);
	assert.match(shared, /\[parent task [^\n]+entry long\] a+x+…x+ FINAL/u);
	assert.ok(shared.includes(`entry short] ${short}\n[visible status`));
	assert.ok(shared.includes("entry report]"));
});

await test("automatic recovery keeps owner anchors and visible coordination without stale transcript guesses", async () => {
	const { handlers, context, toolDefinitions } = await setup();
	toolDefinitions.push({ name: "ask_question" });
	const branch: Record<string, unknown>[] = [
		{
			type: "message",
			id: "old",
			message: { role: "user", content: "old completed task" },
		},
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "window-2",
			timestamp: "2026-09-02T10:00:00Z",
			summary: "Original approved goal",
		},
		{
			type: "custom_message",
			id: "hidden",
			timestamp: "2026-09-02T10:01:00Z",
			customType: "todo-list-context",
			content: "hidden state",
			display: false,
		},
		{
			type: "custom_message",
			id: "reminder",
			timestamp: "2026-09-02T10:02:00Z",
			customType: "posthorse-reminder",
			content: "stale reminder",
			display: true,
		},
		{
			type: "message",
			id: "owner-start",
			timestamp: "2026-09-02T10:03:00Z",
			message: {
				role: "user",
				content: `FIRST OWNER REQUEST ${"a".repeat(9_000)} OWNER REQUEST TAIL`,
			},
		},
		{
			type: "message",
			id: "ordinary-tool",
			timestamp: "2026-09-02T10:04:00Z",
			message: {
				role: "toolResult",
				toolName: "bash",
				content: "assistant-derived state",
			},
		},
	];
	for (let index = 0; index < 8; index++) {
		branch.push({
			type: "custom_message",
			id: `coord-${index}`,
			timestamp: `2026-09-02T10:${10 + index}:00Z`,
			customType: "intercom_message",
			content: `coordination ${index} ${"x".repeat(3_500)}`,
			display: true,
		});
		if (index === 3) {
			branch.push({
				type: "message",
				id: "owner-middle",
				timestamp: "2026-09-02T10:13:30Z",
				message: {
					role: "user",
					content: "Do not touch the billing tables\n\nuntil I confirm",
				},
			});
		}
	}
	branch.push(
		{
			type: "message",
			id: "question-call",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "question", name: "ask_question", arguments: {} },
				],
			},
		},
		{
			type: "message",
			id: "owner-answer",
			timestamp: "2026-09-02T10:20:00Z",
			message: {
				role: "toolResult",
				toolName: "ask_question",
				toolCallId: "question",
				isError: false,
				content: "OWNER APPROVED SHIP",
			},
		},
		{
			type: "custom_message",
			id: "latest-correction",
			timestamp: "2026-09-02T10:21:00Z",
			customType: "agent-irc",
			content: "LATEST COORDINATION CORRECTION",
			display: true,
		},
	);

	const handoff = automaticHandoff(handlers, context, branch);
	assert.ok(handoff.length <= 20_000);
	assert.match(handoff, /Original approved goal/);
	assert.match(handoff, /FIRST OWNER REQUEST/);
	assert.match(handoff, /OWNER REQUEST TAIL/);
	assert.match(handoff, /middle omitted/);
	assert.match(handoff, /OWNER APPROVED SHIP/);
	assert.match(handoff, /LATEST COORDINATION CORRECTION/);
	assert.match(handoff, /not direct owner input/);
	// Inputs outside the fixed anchors are indexed by entry; owner inputs keep a one-line preview.
	assert.match(
		handoff,
		/Other current-window inputs, oldest first \(recover with history read\):/,
	);
	for (let index = 0; index < 8; index++) {
		assert.match(handoff, new RegExp(`\\| entry coord-${index}\\]`));
	}
	assert.doesNotMatch(handoff, /coordination \d x/);
	assert.match(
		handoff,
		/\[owner input \| 2026-09-02T10:13:30Z \| entry owner-middle\]\nDo not touch the billing tables\n\nuntil I confirm/,
	);
	assert.ok(handoff.indexOf("entry owner-start") < handoff.indexOf("entry owner-answer"));
	assert.ok(handoff.indexOf("entry owner-answer") < handoff.indexOf("entry latest-correction"));
	assert.ok(handoff.indexOf("entry latest-correction") < handoff.indexOf("older checkpoint"));
	assert.doesNotMatch(
		handoff,
		/old completed task|hidden state|stale reminder|assistant-derived state/,
	);
});

for (const { contextWindow, reserve, remindAt } of [
	{ contextWindow: 100_000, reserve: 64_000, remindAt: 32_401 },
	{ contextWindow: 335_000, reserve: 16_384, remindAt: 286_756 },
	{ contextWindow: 335_000, reserve: 64_000, remindAt: 243_901 },
	{ contextWindow: 262_144, reserve: 64_000, remindAt: 178_331 },
	{ contextWindow: 262_144, reserve: 16_384, remindAt: 221_185 },
	{ contextWindow: 1_048_576, reserve: 16_384, remindAt: 1_000_193 },
]) {
	await test(`budget policy sends one reminder and lets Pi own rollover (window=${contextWindow}, reserve=${reserve})`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-test-"));
		try {
			// A project file that disagrees with Pi's effective policy must be ignored: Pi decides trust, not Posthorse.
			mkdirSync(join(dir, ".pi"));
			writeFileSync(
				join(dir, ".pi", "settings.json"),
				JSON.stringify({ compaction: { enabled: false, reserveTokens: 1 } }),
			);
			const { handlers, messages, tools } = await setup();
			const threshold = contextWindow - reserve;
			const rolloverAt = threshold + 1;
			let tokens = remindAt - 1;
			const branch: Record<string, unknown>[] = [
				{
					type: "compaction",
					details: { posthorse: 1, reason: "explicit" },
					id: "window-2",
				},
			];
			let branchReads = 0;
			const context: TestContext = {
				cwd: dir,
				model: { contextWindow },
				sessionManager: {
					...indexedBranch(branch),
					getSessionFile: (): string | undefined => undefined,
					buildSessionProjection: emptyProjection,
					getBranch: () => {
						branchReads++;
						return branch;
					},
					getSessionDir: () => dir,
				},
				getContextUsage: () => ({
					tokens,
					contextWindow,
					percent: (tokens / contextWindow) * 100,
				}),
				getCompactionSettings: () => ({
					enabled: true,
					reserveTokens: reserve,
				}),
				getSystemPrompt: () => "You are a test assistant.",
				hasPendingMessages: () => false,
			};

			await requireValue(handlers.get("session_start"))({}, context);
			branchReads = 0;
			turnEnd(handlers, context);
			assert.equal(messages.length, 0, "no reminder below the band");
			assert.equal(branchReads, 0, "below-band turns must not fetch history");
			tokens = remindAt;
			const resetId = nextToolCallId();
			await run(tools, "new_context", {}, context, undefined, resetId);
			turnEnd(handlers, context, [{ toolName: "new_context", toolCallId: resetId }]);
			assert.equal(messages.length, 0);
			requireValue(handlers.get("turn_end"))(
				{ message: { role: "assistant", stopReason: "error" }, toolResults: [] },
				context,
			);
			assert.equal(messages.length, 0);
			requireValue(handlers.get("turn_end"))(
				{ message: { role: "assistant", stopReason: "aborted" }, toolResults: [] },
				context,
			);
			assert.equal(messages.length, 0);
			assert.equal(
				branchReads,
				0,
				"successful rollover batches, errors, and aborts need no history",
			);

			turnEnd(handlers, context);
			assert.equal(messages.length, 1);
			assert.match(requireValue(messages[0]).content, /Routine task-note update/);
			assert.deepEqual(requireValue(messages[0]).details, {
				windowId: "window-2",
				contextWindow,
				reserveTokens: reserve,
			});
			assert.equal(
				branchReads,
				0,
				"reminder checks use by-id ancestry, not a full branch copy",
			);
			branch.push({
				type: "custom_message",
				customType: "posthorse-reminder",
				details: requireValue(messages[0]).details,
			});

			tokens = threshold;
			turnEnd(handlers, context);
			assert.equal(messages.length, 1, "Pi does not roll at exact threshold equality");
			branch.pop();
			messages.length = 0;
			turnEnd(handlers, context);
			assert.equal(messages.length, 1, "Posthorse still offers a checkpoint at equality");
			assert.equal(branchReads, 0, "in-band checks do not materialize the branch");

			messages.length = 0;
			tokens = rolloverAt;
			turnEnd(handlers, context);
			assert.equal(
				messages.length,
				0,
				"Pi owns the first token that actually triggers rollover",
			);
			assert.equal(branchReads, 0, "rollover equality must not fetch history");
			tokens += 1_000;
			turnEnd(handlers, context);
			assert.equal(
				messages.length,
				0,
				"Posthorse also stays out of Pi's over-threshold path",
			);
			assert.equal(branchReads, 0, "over-threshold turns must not fetch history");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

await test("reminders respect live pending messages and tool calls even with a stop reason", async () => {
	await Promise.all(
		[false, true].map(async (pending) => {
			const { handlers, messages, context } = await setup();
			const host = {
				...usageContext(context, 100_000, 80_000),
				hasPendingMessages: () => pending,
			};
			const event = {
				message: { role: "assistant", stopReason: "stop", content: [] },
				toolResults: [],
				entries: [],
				continue: false,
				context: { pendingMessages: [] },
			};
			requireValue(handlers.get("turn_end"))(event, host);
			assert.equal(messages.length, pending ? 1 : 0);
		}),
	);
	const { handlers, messages, context } = await setup();
	requireValue(handlers.get("turn_end"))(
		{
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{
						type: "toolCall",
						id: "id",
						name: "get_context_remaining",
						arguments: {},
					},
				],
			},
			toolResults: [],
			entries: [],
			continue: false,
			context: { pendingMessages: [] },
		},
		usageContext(context, 100_000, 80_000),
	);
	assert.equal(messages.length, 1, "tool calls make a stop turn a working turn");
});

await test("a large reserve does not send checkpoint reminders in a fresh window", async () => {
	const { handlers, messages, context: base } = await setup();
	for (const tokens of [1000, 9000]) {
		turnEnd(handlers, usageContext(base, 400_000, tokens, 390_000));
	}
	assert.equal(
		messages.length,
		0,
		"a fresh 10K usable window must not immediately checkpoint again",
	);
	turnEnd(handlers, usageContext(base, 400_000, 9001, 390_000));
	assert.equal(messages.length, 1);
	assert.match(requireValue(messages[0]).content, /Routine task-note update/);
});

await test("each safety evaluation reads native usage and policy once, including unknown pages and final handoff validation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-snapshot-"));
	try {
		mkdirSync(join(dir, ".pi", "notes"), { recursive: true });
		writeFileSync(join(dir, ".pi", "notes", "state.md"), "saved state");
		const { handlers, tools, context } = await setup();
		context.cwd = dir;
		let usageReads = 0,
			policyReads = 0,
			known = true,
			enabled = true,
			available = true;
		context.getContextUsage = () => {
			usageReads++;
			if (!available) {
				return;
			}
			return {
				tokens: known ? 1000 : null,
				contextWindow: 100_000,
				percent: known ? 1 : null,
			};
		};
		context.getCompactionSettings = () => {
			policyReads++;
			return { enabled, reserveTokens: 16_384 };
		};
		const once = async <T>(
			action: () => T,
			expectedPolicyReads = 1,
			expectedUsageReads = 1,
		): Promise<Awaited<T>> => {
			usageReads = 0;
			policyReads = 0;
			const result = await action();
			assert.equal(
				usageReads,
				expectedUsageReads,
				"one native acquisition per policy consumer",
			);
			assert.equal(
				policyReads,
				expectedPolicyReads,
				"at most one settings acquisition per evaluation, only when needed",
			);
			return result;
		};
		const guidance = await once(() => guidanceFor(handlers, context));
		assert.match(guidance, /rollover line is 83,617 tokens used/);
		let resetId = "";
		for (known of [true, false]) {
			for (const op of ["read", "list", "search"]) {
				assert.match(
					toolText(
						// Each evaluation owns the shared acquisition counters and current policy state.
						await once(() =>
							run(tools, "notes", { op, path: "state.md", query: "saved" }, context),
						),
					),
					/state\.md|saved state/,
				);
			}
			resetId = nextToolCallId();
			assert.match(
				toolText(
					await once(() =>
						run(
							tools,
							"new_context",
							{ handoff: "continue" },
							context,
							undefined,
							resetId,
						),
					),
				),
				/Requested/,
			);
		}
		enabled = false;
		const drafts = record(
			await once(() =>
				requireValue(handlers.get("turn_end"))(
					{
						message: { role: "assistant", stopReason: "toolUse" },
						toolResults: [{ toolName: "new_context", toolCallId: resetId }],
						entries: [],
						context: { pendingMessages: [] },
					},
					context,
				),
			),
		);
		assert.ok(Array.isArray(drafts["entries"]));
		assert.equal(
			record(drafts["entries"][0])["summary"],
			"continue",
			"final handoff evaluation is independent of execute",
		);
		const reminder = {
			role: "custom",
			customType: "posthorse-reminder",
			details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
		};
		const head = {
			role: "system",
			content: "",
			sections: { posthorse: guidanceFor(handlers, context) },
		};
		assert.deepEqual(
			await once(
				() =>
					requireValue(handlers.get("context_with_system"))(
						{
							messages: [
								head,
								...Array.from({ length: 30 }, () => ({ ...reminder })),
							],
						},
						context,
					),
				2,
				2,
			),
			{ messages: [head] },
		);
		available = false;
		assert.match(
			toolText(
				await once(() => run(tools, "notes", { op: "read", path: "state.md" }, context), 0),
			),
			/saved state/,
			"an absent native reading is memoized too",
		);
		assert.match(
			guidanceFor(handlers, {
				...context,
				model: { contextWindow: 2_000_000 },
				getContextUsage: (): ReturnType<TestContext["getContextUsage"]> => undefined,
			}),
			/capacity is unknown/,
			"a virtual declaration is not a replacement for the native routed limit",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const archived of [10, 43_000]) {
	await test(`reminder lookups are leaf-certified and preserve the full kept range (${archived} archived entries)`, async () => {
		const { handlers, messages, context: base } = await setup();
		const manager = SessionManager.inMemory();
		for (let i = 0; i < archived; i++) {
			manager.appendCustomEntry("old", {});
		}
		const window = manager.appendCompaction("carry on", null, 100, { posthorse: 1 });
		const fingerprint = { windowId: window, contextWindow: 100_000, reserveTokens: 16_384 };
		const reminder = manager.appendCustomMessageEntry(
			"posthorse-reminder",
			"Checkpoint now",
			true,
			fingerprint,
		);
		manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		manager.appendCompaction("native summary", reminder, 100);
		let reads = 0;
		const context = {
			...usageContext(base, 100_000, 76_000),
			sessionManager: {
				getHeader: () => manager.getHeader(),
				getEntries: () => manager.getEntries(),
				getSessionId: () => manager.getSessionId(),
				getLeafId: () => manager.getLeafId(),
				getEntry: (id: string) => {
					reads++;
					return manager.getEntry(id);
				},
				getBranch: () => {
					throw new Error("Reminder checks must not copy full history");
				},
				getSessionDir: () => manager.getSessionDir(),
				getSessionFile: (): string | undefined => undefined,
				buildSessionProjection: emptyProjection,
			},
		};
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			0,
			"native compaction retains a reminder before its own entry",
		);
		assert.equal(
			reads,
			4,
			"cold lookup stops at the Posthorse boundary, independent of archive size",
		);
		for (let i = 0; i < 5; i++) {
			turnEnd(handlers, context);
		}
		assert.equal(reads, 9, "unchanged leaf needs only one by-id certification");
		manager.appendCustomEntry("new", {});
		reads = 0;
		turnEnd(handlers, context);
		assert.equal(reads, 2, "append lookup stops at the certified previous leaf");
		assert.equal(messages.length, 0);
		const removed = manager.appendCompaction("removed reminder", null, 100);
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			1,
			"removal permits a new reminder in the same logical window",
		);
		assert.deepEqual(requireValue(messages[0]).details, fingerprint);
		manager.branch(reminder);
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			1,
			"navigation back restores the kept reminder without stale negative state",
		);
		manager.branch(removed);
		requireValue(handlers.get("session_tree"))({}, context);
		turnEnd(handlers, context);
		assert.equal(messages.length, 2, "navigation forward restores its absence");
		await requireValue(handlers.get("session_start"))({}, context);
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			3,
			"session lifecycle invalidates branch facts, not safety snapshots",
		);

		const initial = SessionManager.inMemory();
		for (let i = 0; i < archived; i++) {
			initial.appendCustomEntry("old", {});
		}
		const noWindow = {
			...context,
			sessionManager: {
				...context.sessionManager,
				getHeader: () => initial.getHeader(),
				getEntries: () => initial.getEntries(),
				getSessionId: () => initial.getSessionId(),
				getLeafId: () => initial.getLeafId(),
				getEntry: (id: string) => {
					reads++;
					return initial.getEntry(id);
				},
			},
		};
		reads = 0;
		turnEnd(handlers, noWindow);
		assert.equal(reads, archived, "a negative cold lookup is complete, never capped");
		reads = 0;
		turnEnd(handlers, noWindow);
		assert.equal(reads, 1, "negative state is cached only for the certified leaf and session");
		assert.equal(messages.at(-1)?.details?.windowId, "initial");
	});
}

await test("guidance uses request-local sections and preserves custom or forced prompts", async () => {
	const { handlers, context } = await setup();
	const handler = requireValue(handlers.get("before_agent_start"));
	const sections: Record<string, string> = { other: "Keep this policy" };
	const options = { sections, customPrompt: "Custom instructions" };
	assert.equal(
		await handler(
			{ systemPrompt: "Custom instructions", systemPromptOptions: options },
			context,
		),
		undefined,
	);
	assert.equal(sections["other"], "Keep this policy");
	const guidance = guidanceFor(handlers, context);
	assert.match(guidance, /Automatic context management \(Posthorse\)/);
	assert.match(guidance, /goal, progress, decisions, and next steps/);
	assert.match(guidance, /verify live state/);
	assert.match(guidance, /Configured context capacity: 100,000 tokens/);
	assert.match(guidance, /rollover line is 83,617 tokens used/);
	assert.match(
		guidance,
		/Before reporting a remaining-token count or changing your work plan because of context limits, call get_context_remaining/,
	);
	assert.match(guidance, /If usage is unknown, report it as unknown/);

	const forcedOptions = { sections: {}, forceSystemPrompt: "Forced instructions" };
	await handler({ systemPromptOptions: forcedOptions }, context);
	const event = {
		messages: [{ role: "system", content: "Forced instructions", timestamp: 0 }],
	};
	const forced = projectContext(handlers, context, event.messages);
	assert.equal(forcedOptions.forceSystemPrompt, "Forced instructions");
	assert.equal(requireValue(forced[0])["content"], "Forced instructions");
	assert.match(
		stringValue(requireValue(forced[1])["content"]),
		/Configured context capacity: 100,000 tokens/,
	);

	const compacted = {
		messages: [
			{ role: "system", content: "Forced instructions", timestamp: 0 },
			{ role: "system", content: "", timestamp: 0 },
			{ role: "compactionSummary", summary: "Earlier work", tokensBefore: 0, timestamp: 0 },
		],
	};
	assert.deepEqual(
		projectContext(handlers, context, compacted.messages).map((message) => message["role"]),
		["system", "system", "custom", "compactionSummary"],
		"the hidden guidance follows every leading system message",
	);

	// Options belong to the run, not its turns: before_agent_start fires before turn_start.
	requireValue(handlers.get("turn_start"))({}, context);
	const continuing = {
		messages: [{ role: "system", content: "Forced instructions", timestamp: 0 }],
	};
	assert.equal(
		projectContext(handlers, context, continuing.messages).length,
		2,
		"a continuing turn keeps forced guidance",
	);

	requireValue(handlers.get("agent_settled"))({}, context);
	const settled = [
		{ role: "system", content: "Forced instructions", sections: record({}), timestamp: 0 },
	];
	const projected = projectContext(handlers, context, settled);
	assert.equal(projected.length, 1, "a settled run clears the forced-prompt options");
	assert.match(
		stringValue(record(requireValue(projected[0])["sections"])["posthorse"]),
		/Configured context capacity: 100,000 tokens/,
	);
});

await test("disabled Pi compaction disables automatic Posthorse behavior but not new_context", async () => {
	const { handlers, messages, tools, context: base } = await setup();
	const context: TestContext = {
		...base,
		getContextUsage: () => ({ tokens: 99_000, contextWindow: 100_000, percent: 99 }),
		getCompactionSettings: () => ({ enabled: false, reserveTokens: 16_384 }),
	};
	const guidance = guidanceFor(handlers, context);
	assert.match(guidance, /Pi compaction is disabled/);
	assert.match(guidance, /Automatic context management \(Posthorse\)/);
	assert.match(guidance, /Configured context capacity: 100,000 tokens/);
	assert.match(guidance, /automatic rollover and checkpoint reminders are off/i);
	assert.match(guidance, /After a manual reset or compaction/);
	assert.doesNotMatch(guidance, /After rollover,/);
	assert.doesNotMatch(guidance, /rollover line is .* tokens used/);
	turnEnd(handlers, context);
	assert.equal(messages.length, 0);
	const remaining = toolText(await run(tools, "get_context_remaining", {}, context));
	assert.match(remaining, /Automatic rollover is disabled/);
	assert.match(remaining, /1,000 tokens until the configured context limit/);
	const result = await run(tools, "new_context", {}, context);
	assert.match(toolText(result), /Requested a fresh Pi context/);
});

await test("disabling compaction filters persisted reminders without changing history or deduplication", async () => {
	const { handlers, context: base, messages } = await setup();
	let enabled = true;
	const reminder = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "Checkpoint now",
		details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const branch = [{ ...reminder, type: "custom_message", id: "reminder" }];
	const context = {
		...usageContext(base, 100_000, 76_000),
		getCompactionSettings: () => ({ enabled, reserveTokens: 16_384 }),
		sessionManager: {
			...indexedBranch(branch),
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: emptyProjection,
			getSessionDir: () => tmpdir(),
		},
	};
	const owner = { role: "user", content: "continue" };
	const head = {
		role: "system",
		content: "",
		sections: { posthorse: guidanceFor(handlers, context) },
	};
	assert.equal(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, owner, reminder] },
			context,
		),
		undefined,
	);
	enabled = false;
	const disabled = {
		...head,
		sections: { posthorse: wrapGuidanceSection(buildGuidance(context)) },
	};
	assert.match(disabled.sections.posthorse, /Pi compaction is disabled/);
	assert.deepEqual(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, owner, reminder] },
			context,
		),
		{
			messages: [disabled, owner],
		},
	);
	assert.equal(requireValue(branch[0]).content, "Checkpoint now", "raw history stays intact");
	enabled = true;
	turnEnd(handlers, context);
	assert.equal(messages.length, 0, "reenabling does not emit another reminder");
});

await test("reminder-free context never reads history", async () => {
	const { handlers, context } = await setup();
	const head = {
		role: "system",
		content: "",
		sections: { posthorse: guidanceFor(handlers, context) },
	};

	const user = { role: "user", content: "posthorse-reminder is just text here" };
	const other = { role: "custom", customType: "intercom_message", content: "keep" };
	let branchReads = 0;
	context.sessionManager.getBranch = () => {
		branchReads++;
		return [];
	};
	for (const messages of [[head], [head, user, other]]) {
		const original = structuredClone(messages);
		assert.equal(
			requireValue(handlers.get("context_with_system"))({ messages }, context),
			undefined,
		);
		assert.deepEqual(messages, original, "unrelated messages remain unchanged");
	}
	assert.equal(branchReads, 0);
});

await test("context filtering removes reminders from an older window or a different budget", async () => {
	const { handlers, context } = await setup();
	const head = {
		role: "system",
		content: "",
		sections: { posthorse: guidanceFor(handlers, context) },
	};

	const current = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "current",
		details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const old = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "old",
		details: { windowId: "old", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const otherModel = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "smaller model",
		details: { windowId: "initial", contextWindow: 50_000, reserveTokens: 16_384 },
	};
	const otherReserve = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "other reserve",
		details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 64_000 },
	};
	const other = { role: "custom", customType: "intercom_message", content: "keep" };
	const filtered = record(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, old, otherModel, otherReserve, other, current] },
			context,
		),
	);
	assert.deepEqual(filtered["messages"], [head, other, current]);
	assert.equal(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, other, current] },
			context,
		),
		undefined,
	);
	// Before any rollover the window is "initial"; a reminder computed for another model size is still stale.
	const initial = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "initial",
		details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const filteredInitial = record(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, otherModel, initial] },
			context,
		),
	);
	assert.deepEqual(filteredInitial["messages"], [head, initial]);
});

await test("a reminder before a native compaction does not suppress the next reminder", async () => {
	const { handlers, messages, context: base } = await setup();
	const branch: Record<string, unknown>[] = [
		{
			type: "custom_message",
			id: "old-reminder",
			customType: "posthorse-reminder",
			details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
		},
		{ type: "message", id: "kept", message: { role: "user", content: "kept tail" } },
		{ type: "compaction", id: "native", summary: "native summary", firstKeptEntryId: "kept" },
	];
	const context = {
		...usageContext(base, 100_000, 76_000),
		sessionManager: {
			...indexedBranch(branch),
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: emptyProjection,
			getSessionDir: () => tmpdir(),
		},
	};
	turnEnd(handlers, context);
	assert.equal(messages.length, 1);
	branch.push({
		type: "custom_message",
		id: "new-reminder",
		customType: "posthorse-reminder",
		details: requireValue(messages[0]).details,
	});
	turnEnd(handlers, context);
	assert.equal(messages.length, 1, "still one reminder per window and budget");
});

await test("new_context beside a failed sibling tool does not suppress the reminder", async () => {
	const { handlers, messages, tools, context: base } = await setup();
	const context = usageContext(base, 100_000, 76_000);
	const failedBatchId = nextToolCallId();
	await run(tools, "new_context", {}, context, undefined, failedBatchId);
	turnEnd(handlers, context, [
		{ toolName: "new_context", toolCallId: failedBatchId },
		{ toolName: "bash", isError: true },
	]);
	assert.equal(
		messages.length,
		1,
		"Pi will not commit the boundary, so the checkpoint reminder still applies",
	);
	messages.length = 0;
	const okBatchId = nextToolCallId();
	await run(tools, "new_context", {}, context, undefined, okBatchId);
	turnEnd(handlers, context, [
		{ toolName: "new_context", toolCallId: okBatchId },
		{ toolName: "bash", isError: false },
	]);
	assert.equal(messages.length, 0, "a fully successful batch rolls over; no reminder needed");
});

await test("small-context configurations are unsupported; larger ones derive honest budgets", async () => {
	await Promise.all(
		[4096, 8_192, 16_384].map(async (contextWindow) => {
			const { handlers, tools, messages, context: base } = await setup();
			const context = usageContext(base, contextWindow, contextWindow - 500);
			const guidance = guidanceFor(handlers, context);
			assert.match(guidance, /unsupported configuration/);
			assert.match(
				guidance,
				new RegExp(
					`Configured context capacity: ${contextWindow.toLocaleString("en-US")} tokens`,
				),
			);
			assert.match(
				guidance,
				contextWindow < 10_000
					? /context window is under 10,000 tokens/
					: /Lower compaction.reserveTokens in Pi settings or use a larger-context model/,
			);
			if (contextWindow < 10_000) {
				assert.doesNotMatch(guidance, /Lower compaction\.reserveTokens/);
			}
			assert.match(guidance, /leaves 0 usable tokens/);
			assert.doesNotMatch(guidance, /leaves -/);
			assert.match(guidance, /After Pi's own compaction or a manual reset/);
			assert.match(guidance, /Automatic Posthorse rollover and checkpoint reminders are off/);
			assert.doesNotMatch(guidance, /% used/);
			turnEnd(handlers, context);
			assert.equal(messages.length, 0, `${contextWindow}: no reminder`);
			assert.equal(
				automaticResult(handlers, context, []),
				undefined,
				`${contextWindow}: Pi keeps its own compaction`,
			);
			const remaining = toolText(await run(tools, "get_context_remaining", {}, context));
			assert.match(remaining, /unsupported configuration/);
			assert.match(remaining, /500 tokens until the configured context limit/);
			const rollover = await run(tools, "new_context", { handoff: "still works" }, context);
			assert.match(toolText(rollover), /Requested a fresh Pi context/);
			const oldLimit = Math.min(20_000, Math.floor(contextWindow / 2) * 4);
			if (oldLimit < 20_000) {
				await assert.rejects(
					run(tools, "new_context", { handoff: "x".repeat(oldLimit) }, context),
					/too large for the active model/i,
				);
			}
		}),
	);

	{
		const { handlers, messages, context: base } = await setup();
		// 32,768 - 16,384 leaves 16,384 usable: line at 16,385 (50%), band 1,638 tokens wide.
		const context = usageContext(base, 32_768, 15_000);
		const guidance = guidanceFor(handlers, context);
		assert.match(guidance, /rollover line is 16,385 tokens used/);
		turnEnd(handlers, context);
		assert.equal(messages.length, 1);
		assert.match(requireValue(messages[0]).content, /Routine task-note update/);
		assert.ok(automaticResult(handlers, context, []));
	}

	{
		const { handlers, tools, context: base } = await setup();
		const large = usageContext(base, 400_000, 1_000, 64_000);
		const guidance = guidanceFor(handlers, large);
		assert.match(guidance, /Configured context capacity: 400,000 tokens/);
		assert.match(guidance, /rollover line is 336,001 tokens used/);
		assert.match(
			guidance,
			/does not generate a progress summary; a supported host may add a one-line provider pointer/,
		);
		assert.match(guidance, /After rollover,/);
		assert.match(guidance, /No routine budget checks are needed/);
		// A 272K window with a 64K reserve has its line at 208,001 (76%).
		const sol = usageContext(base, 272_000, 205_000, 64_000);
		const switched = guidanceFor(handlers, sol);
		assert.match(switched, /Configured context capacity: 272,000 tokens/);
		assert.match(switched, /rollover line is 208,001 tokens used/);
		assert.doesNotMatch(switched, /400,000|336,001/);
		const unknownCapacity = guidanceFor(handlers, {
			...base,
			model: { contextWindow: 0 },
			getContextUsage: (): ReturnType<TestContext["getContextUsage"]> => undefined,
		});
		assert.match(unknownCapacity, /Configured context capacity is unknown/);
		assert.doesNotMatch(unknownCapacity, /rollover line is .* tokens used/);
		assert.match(
			unknownCapacity,
			/Automatic rollover and checkpoint reminders are unavailable until the active model's context capacity is known/,
		);
		assert.doesNotMatch(unknownCapacity, /Pi rolls context over automatically/);
		assert.match(unknownCapacity, /After a rollover, Pi's own compaction, or a manual reset/);
		assert.match(
			toolText(await run(tools, "get_context_remaining", {}, sol)),
			/^≈3,001 tokens until automatic rollover \(line at 208,001\); ≈67,000 tokens until the configured context limit/,
		);
		const remaining = toolText(
			await run(
				tools,
				"get_context_remaining",
				{},
				usageContext(base, 100_000, 36_000, 64_000),
			),
		);
		assert.match(
			remaining,
			/^≈1 tokens until automatic rollover \(line at 36,001\); ≈64,000 tokens until the configured context limit \(36,000\/100,000 used, 36%\)\. Best available native estimate\./,
		);
		const unknown = toolText(
			await run(
				tools,
				"get_context_remaining",
				{},
				{
					...base,
					getContextUsage: (): ReturnType<TestContext["getContextUsage"]> => undefined,
				},
			),
		);
		assert.match(unknown, /not known until the next model response/);
	}
});

await test("prepared tool costs survive settlement until the active tool list changes", async () => {
	const { handlers, tools, context: base } = await setup();
	const context = usageContext(base, 32_768, 1000);
	tools.set("codemode", requireValue(tools.get("history")));
	const prepare = (name: string) =>
		projectContext(handlers, context, [
			{
				role: "system",
				content: "",
				timestamp: 0,
				toolsAdded: [
					{ name, description: "x".repeat(100_000), parameters: { type: "object" } },
				],
			},
		]);
	const reset = async () => {
		// Each probe is a separate foreground turn, including rejected handoffs.
		await requireValue(handlers.get("turn_start"))({}, context);
		return run(tools, "new_context", { handoff: "continue" }, context);
	};
	await requireValue(handlers.get("before_agent_start"))(
		{
			systemPromptOptions: { sections: {}, hiddenTools: ["hidden"] },
		},
		context,
	);
	prepare("hidden");
	await reset();
	prepare("visible");
	await assert.rejects(reset(), /limit 0/u);
	await handlers.get("session_shutdown")?.({ reason: "quit" }, context);
	await assert.rejects(reset(), /limit 0/u);
	await requireValue(handlers.get("agent_settled"))({}, context);
	await assert.rejects(reset(), /limit 0/u);
	await requireValue(handlers.get("session_tree"))({}, context);
	await reset();
	prepare("visible");
	await assert.rejects(reset(), /limit 0/u);
	tools.set("extra", requireValue(tools.get("notes")));
	await reset();
	prepare("hidden");
	await assert.rejects(reset(), /limit 0/u);
});

await test("fresh payload budgets count the system prompt and cancel unsafe automatic recovery", async (t) => {
	const errors: unknown[] = [];
	t.mock.method(console, "error", (message: unknown) => errors.push(message));
	const { handlers, tools, context: base } = await setup();
	const context = {
		...usageContext(base, 32_768, 1000),
		getSystemPrompt: () => "s".repeat(60_000),
	};
	await assert.doesNotReject(run(tools, "new_context", {}, context));
	await assert.rejects(
		run(tools, "new_context", { handoff: "h".repeat(10_000) }, context),
		/limit 0/,
	);
	assert.deepEqual(automaticResult(handlers, context, []), { cancel: true });
	assert.ok(
		errors.some(
			(message) =>
				typeof message === "string" &&
				/automatic rollover cancelled/.test(message) &&
				/reserveTokens/.test(message) &&
				/tool/.test(message) &&
				/system prompt/i.test(message),
		),
		"automatic rollover cancellation names reserveTokens, tools, and system prompt overhead",
	);
});

await test("an aborted tool turn emits no checkpoint reminder", async () => {
	const { handlers, messages, context } = await setup();
	const host = usageContext(context, 100_000, 76_000);
	const event = {
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "id",
					name: "get_context_remaining",
					arguments: {},
				},
			],
		},
		toolResults: [],
		entries: [],
		continue: true,
		outcome: "aborted",
		context: { pendingMessages: [] },
	};
	requireValue(handlers.get("turn_end"))(event, host);
	assert.equal(messages.length, 0, "aborted outcome skips the reminder");
	const abortedHost = { ...host, signal: AbortSignal.abort() };
	requireValue(handlers.get("turn_end"))({ ...event, outcome: "completed" }, abortedHost);
	assert.equal(messages.length, 0, "aborted signal skips the reminder");
	turnEnd(handlers, host);
	assert.equal(messages.length, 1, "a completed working turn still gets its reminder");
});

await test("explicit reset deferral names capacity rather than queued messages when none are pending", async () => {
	const { handlers, tools, context } = await setup();
	const pendingFree = usageContext(context, 100_000, 1000);
	const capacityId = nextToolCallId();
	await run(tools, "new_context", { handoff: "continue" }, pendingFree, undefined, capacityId);
	const constrained = {
		...pendingFree,
		getSystemPrompt: () => "s".repeat(400_000),
	};
	const result = record(
		requireValue(handlers.get("turn_end"))(
			{
				message: { role: "assistant", stopReason: "toolUse" },
				toolResults: [{ toolName: "new_context", toolCallId: capacityId }],
				entries: [],
				continue: true,
				outcome: "completed",
				context: { pendingMessages: [] },
			},
			constrained,
		),
	);
	const entries = result["entries"];
	assert.ok(Array.isArray(entries));
	const deferred = record(entries.at(-1));
	assert.equal(deferred["customType"], RESET_DEFERRED_TYPE);
	assert.match(stringValue(deferred["content"]), /too little fresh context capacity/);
	assert.doesNotMatch(stringValue(deferred["content"]), /queued messages/);

	const queuedId = nextToolCallId();
	await run(tools, "new_context", { handoff: "continue" }, pendingFree, undefined, queuedId);
	const queued = record(
		requireValue(handlers.get("turn_end"))(
			{
				message: { role: "assistant", stopReason: "toolUse" },
				toolResults: [{ toolName: "new_context", toolCallId: queuedId }],
				entries: [],
				continue: true,
				outcome: "completed",
				context: { pendingMessages: [{ role: "user", content: "queued" }] },
			},
			constrained,
		),
	);
	const queuedEntries = queued["entries"];
	assert.ok(Array.isArray(queuedEntries));
	const queuedDeferred = record(queuedEntries.at(-1));
	assert.equal(queuedDeferred["customType"], RESET_DEFERRED_TYPE);
	assert.match(stringValue(queuedDeferred["content"]), /queued messages leave too little room/);
});

await test("suppressed reminder persistence failures do not block stale reminder filtering", async () => {
	const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	manager.appendMessage(fauxAssistantMessage("reply"));
	const reminderId = manager.appendCustomMessageEntry(
		REMINDER_TYPE,
		POSTHORSE_SOFT_REMINDER_TEXT,
		true,
		{ windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
	);
	manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	runtime.appendEntry = (type, data) => {
		if (type === SUPPRESSED_REMINDER_TYPE) {
			throw new Error("journal unavailable");
		}
		manager.appendCustomEntry(type, data);
	};
	runtime.getActiveTools = () => ["notes"];
	runtime.getAllTools = () => [
		{
			name: "notes",
			description: "notes",
			parameters: {},
			exposure: "direct",
			sourceInfo: {
				path: "fixture",
				source: "fixture",
				scope: "temporary",
				origin: "top-level",
			},
		},
	];
	const notices: string[] = [];
	const context = {
		hasUI: true,
		cwd: manager.getCwd(),
		sessionManager: manager,
		model: { id: "faux-1", provider: "faux", api: "faux", contextWindow: 100_000 },
		getSystemPrompt: () => "System prompt",
		getContextUsage: () => ({ tokens: 1_000, contextWindow: 100_000, percent: 1 }),
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 64_000 }),
		ui: { notify: (message: string) => notices.push(message) },
	};
	const messages = deepFreeze([
		{ role: "system", content: "policy", timestamp: 0 },
		...manager.buildSessionProjection().messages,
	]);
	const handlers = requireValue(extension.handlers.get("context_with_system"));
	assert.equal(handlers.length, 3);
	const result = await requireValue(handlers[1])({ messages }, context);
	const filtered = record(result)["messages"];
	assert.ok(Array.isArray(filtered));
	assert.equal(
		filtered.some((message) => isRecord(message) && message["customType"] === REMINDER_TYPE),
		false,
		"the stale reminder is filtered even though the suppression write failed",
	);
	assert.ok(
		notices.some((message) => /could not persist suppressed reminders/.test(message)),
		"the failed write is reported without aborting the context hook",
	);
	assert.equal(manager.getEntry(reminderId)?.type, "custom_message");

	// Retry once persistence succeeds: suppression is persisted and survives a later assistant reply.
	let failSuppressed = false;
	runtime.appendEntry = (type, data) => {
		if (failSuppressed && type === SUPPRESSED_REMINDER_TYPE) {
			throw new Error("journal unavailable");
		}
		manager.appendCustomEntry(type, data);
	};
	failSuppressed = false;
	const retried = await requireValue(handlers[1])({ messages }, context);
	const retriedFiltered = record(retried)["messages"];
	assert.ok(Array.isArray(retriedFiltered));
	assert.equal(
		retriedFiltered.some(
			(message) => isRecord(message) && message["customType"] === REMINDER_TYPE,
		),
		false,
	);
	assert.equal(
		manager
			.getBranch()
			.some(
				(entry) => entry.type === "custom" && entry.customType === SUPPRESSED_REMINDER_TYPE,
			),
		true,
		"retrying once persistence recovers records the suppression marker",
	);
	manager.appendMessage(fauxAssistantMessage("reply 2"));
	manager.appendMessage({ role: "user", content: "after reply", timestamp: 4 });
	const laterMessages = deepFreeze([
		{ role: "system", content: "policy", timestamp: 0 },
		...manager.buildSessionProjection().messages,
	]);
	const afterReply = await requireValue(handlers[1])({ messages: laterMessages }, context);
	const afterFiltered = record(afterReply)["messages"];
	assert.ok(Array.isArray(afterFiltered));
	assert.equal(
		afterFiltered.some(
			(message) => isRecord(message) && message["customType"] === REMINDER_TYPE,
		),
		false,
		"persisted suppression keeps the reminder filtered after a later assistant reply",
	);
});

await test("tail-less compaction boundaries stop reminder ancestry scans without walking to root", async () => {
	const { handlers, context: base } = await setup();
	const archived = 43_000;

	const explicitManager = SessionManager.inMemory();
	for (let i = 0; i < archived; i++) {
		explicitManager.appendCustomEntry("old", {});
	}
	explicitManager.appendCompaction("clean reset", null, 100, {
		posthorse: 1,
		reason: "explicit",
	});
	let explicitReads = 0;
	const explicitCtx = {
		...usageContext(base, 100_000, 76_000),
		sessionManager: {
			getHeader: () => explicitManager.getHeader(),
			getEntries: () => explicitManager.getEntries(),
			getSessionId: () => explicitManager.getSessionId(),
			getLeafId: () => explicitManager.getLeafId(),
			getEntry: (id: string) => {
				explicitReads++;
				return explicitManager.getEntry(id);
			},
			getBranch: () => {
				throw new Error("Reminder checks must not copy full history");
			},
			getSessionDir: () => explicitManager.getSessionDir(),
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: emptyProjection,
		},
	};
	turnEnd(handlers, explicitCtx);
	assert.equal(explicitReads, 1, "Posthorse firstKeptEntryId: null stops on the boundary entry");

	const nativeManager = SessionManager.inMemory();
	for (let i = 0; i < archived; i++) {
		nativeManager.appendCustomEntry("old", {});
	}
	nativeManager.appendCompaction("posthorse window", null, 100, {
		posthorse: 1,
		reason: "explicit",
	});
	nativeManager.appendMessage({ role: "user", content: "one", timestamp: 1 });
	nativeManager.appendMessage({ role: "user", content: "two", timestamp: 2 });
	nativeManager.appendCompaction("native null-kept", null, 100);
	let nativeReads = 0;
	const nativeCtx = {
		...usageContext(base, 100_000, 76_000),
		sessionManager: {
			...explicitCtx.sessionManager,
			getHeader: () => nativeManager.getHeader(),
			getEntries: () => nativeManager.getEntries(),
			getSessionId: () => nativeManager.getSessionId(),
			getLeafId: () => nativeManager.getLeafId(),
			getEntry: (id: string) => {
				nativeReads++;
				return nativeManager.getEntry(id);
			},
		},
	};
	turnEnd(handlers, nativeCtx);
	assert.equal(
		nativeReads,
		4,
		"native null-kept compaction 3 entries after Posthorse boundary stops at the Posthorse boundary",
	);
});

await test("thresholdFallback preserves fileLists, catches automaticRecovery errors, and reportAutomaticFailure notifies UI", async () => {
	const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
	const manager = SessionManager.inMemory();
	const dir = mkdtempSync(join(tmpdir(), "posthorse-fallback-"));
	try {
		const readCall = {
			type: "toolCall" as const,
			id: "call-read",
			name: "read",
			arguments: { path: "src/app.ts" },
		};
		const editCall = {
			type: "toolCall" as const,
			id: "call-edit",
			name: "edit",
			arguments: { path: "src/fix.ts" },
		};
		manager.appendCompaction("earlier", null, 100, { posthorse: 1, reason: "threshold" });
		manager.appendMessage(
			fauxAssistantMessage([readCall, editCall], { stopReason: "toolUse" }),
		);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: readCall.id,
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 2,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: editCall.id,
			toolName: "edit",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		});
		runtime.getActiveTools = () => [];
		runtime.getAllTools = () => [];
		runtime.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
		const notices: { readonly message: string; readonly level: string | undefined }[] = [];
		const baseCtx = {
			hasUI: true,
			cwd: dir,
			sessionManager: manager,
			model: { id: "faux-1", provider: "faux", api: "faux", contextWindow: 100_000 },
			getSystemPrompt: () => "System prompt",
			getContextUsage: () => ({ tokens: 85_000, contextWindow: 100_000, percent: 85 }),
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
			hasPendingMessages: () => false,
			ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
		};

		const turnEndHandler = requireValue(extension.handlers.get("turn_end")?.[0]);
		const projected = manager.buildSessionProjection().entries;
		const draft = record(
			await turnEndHandler(
				{
					outcome: "completed",
					message: fauxAssistantMessage("working"),
					toolResults: [],
					entries: [],
					continue: true,
					context: { contextEntries: projected, pendingMessages: [] },
				},
				baseCtx,
			),
		);
		assert.ok(Array.isArray(draft["entries"]));
		const compaction = record(draft["entries"].at(-1));
		const details = record(compaction["details"]);
		assert.equal(details["reason"], "threshold");
		assert.deepEqual(details["readFiles"], [join(dir, "src/app.ts")]);
		assert.deepEqual(details["modifiedFiles"], [join(dir, "src/fix.ts")]);

		// Oversized pending toolResult media triggers a throw inside automaticRecovery; thresholdFallback catches and notifies UI.
		const mediaManager = SessionManager.inMemory();
		const mediaCall = {
			type: "toolCall" as const,
			id: "call-media",
			name: "read",
			arguments: { path: "img.png" },
		};
		mediaManager.appendCompaction("earlier", null, 100, { posthorse: 1, reason: "threshold" });
		mediaManager.appendMessage(fauxAssistantMessage([mediaCall], { stopReason: "toolUse" }));
		mediaManager.appendMessage({
			role: "toolResult",
			toolCallId: mediaCall.id,
			toolName: "read",
			content: Array.from({ length: 30 }, () => ({
				type: "image" as const,
				data: "YQ==",
				mimeType: "image/png",
			})),
			isError: false,
			timestamp: 2,
		});
		const tightCtx = {
			...baseCtx,
			sessionManager: mediaManager,
			model: { id: "faux-1", provider: "faux", api: "faux", contextWindow: 27_384 },
			getContextUsage: () => ({ tokens: 12_000, contextWindow: 27_384, percent: 44 }),
		};
		const caught = await turnEndHandler(
			{
				outcome: "completed",
				message: fauxAssistantMessage("working"),
				toolResults: [],
				entries: [],
				continue: true,
				context: {
					contextEntries: mediaManager.buildSessionProjection().entries,
					pendingMessages: [],
				},
			},
			tightCtx,
		);
		assert.equal(caught, undefined);
		assert.ok(
			notices.some(
				(n) =>
					n.level === "error" &&
					/Pending media cannot fit in a fresh context/.test(n.message),
			),
			"UI receives error notification when thresholdFallback catches an automaticRecovery error",
		);

		// session_before_compact also reports automatic failures via ui.notify(..., "error") when hasUI is true.
		notices.length = 0;
		const compactHandler = requireValue(extension.handlers.get("session_before_compact")?.[0]);
		const compactResult = await compactHandler(
			{
				reason: "threshold",
				branchEntries: manager.getBranch(),
				signal: new AbortController().signal,
				preparation: {
					settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
					tokensBefore: 12_000,
				},
			},
			{
				...tightCtx,
				getSystemPrompt: () => "s".repeat(60_000),
			},
		);
		assert.deepEqual(compactResult, { cancel: true });
		assert.ok(
			notices.some(
				(n) => n.level === "error" && /automatic rollover cancelled/.test(n.message),
			),
			"UI receives error notification when session_before_compact fails",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("get_context_remaining reports unknown usage for invalid budgets and omits rolloverAt unless enabled", async () => {
	const { tools, context: base } = await setup();
	for (const invalid of [
		{
			getContextUsage: () => ({ tokens: 1_000, contextWindow: 0, percent: 0 }),
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		},
		{
			getContextUsage: () => ({ tokens: 1_000, contextWindow: NaN, percent: 0 }),
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		},
		{
			getContextUsage: () => ({ tokens: 1_000, contextWindow: 100_000, percent: 1 }),
			getCompactionSettings: () => ({ enabled: true, reserveTokens: NaN }),
		},
	]) {
		const result = await run(tools, "get_context_remaining", {}, { ...base, ...invalid });
		assert.equal(toolText(result), "Context usage is not known until the next model response.");
		assert.deepEqual(result.details, { kind: "context" });
	}

	const disabled = await run(
		tools,
		"get_context_remaining",
		{},
		usageContext(base, 100_000, 10_000, 16_384, false),
	);
	assert.equal(disabled.details?.kind, "context");
	assert.equal(disabled.details.rollover, "disabled");
	assert.equal("rolloverAt" in disabled.details, false);

	const unsupported = await run(
		tools,
		"get_context_remaining",
		{},
		usageContext(base, 8_192, 1_000, 16_384, true),
	);
	assert.equal(unsupported.details?.kind, "context");
	assert.equal(unsupported.details.rollover, "unsupported");
	assert.equal("rolloverAt" in unsupported.details, false);

	const enabled = await run(
		tools,
		"get_context_remaining",
		{},
		usageContext(base, 100_000, 10_000, 16_384, true),
	);
	assert.equal(enabled.details?.kind, "context");
	assert.equal(enabled.details.rollover, "enabled");
	assert.equal(enabled.details.rolloverAt, 83_617);
});

await test("activeToolTokens deduplicates colliding tool names preferring unnamespaced tools, and stripRetainedThinkingSignatures avoids copying unchanged tails", async () => {
	for (const order of ["unnamespaced-first", "namespaced-first"] as const) {
		const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
		const unnamespaced = {
			name: "read",
			description: "short",
			parameters: { type: "object" },
			exposure: "direct" as const,
			sourceInfo: extension.sourceInfo,
		};
		const namespaced = {
			name: "read",
			namespace: { name: "mcp" },
			description: "x".repeat(60_000),
			parameters: { type: "object" },
			exposure: "direct" as const,
			sourceInfo: extension.sourceInfo,
		};
		runtime.getActiveTools = () => ["read", "new_context"];
		runtime.getAllTools = () =>
			order === "unnamespaced-first"
				? [unnamespaced, namespaced]
				: [namespaced, unnamespaced];
		const context = {
			cwd: process.cwd(),
			model: { contextWindow: 32_768 },
			sessionManager: {
				...indexedBranch([]),
				getSessionFile: (): string | undefined => undefined,
				buildSessionProjection: emptyProjection,
				getSessionDir: () => tmpdir(),
			},
			getContextUsage: () => ({ tokens: 1_000, contextWindow: 32_768, percent: 3 }),
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
			getSystemPrompt: () => "Short prompt.",
			hasPendingMessages: () => false,
		};
		// If the 60k-char namespaced duplicate were counted or won over unnamespaced "read", freshPayloadChars would be 0.
		const result = await executeFixtureTool(
			extension,
			"new_context",
			{ handoff: "fits cleanly" },
			context,
		);
		const text = result.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("\n");
		assert.match(text, /Requested a fresh Pi context/);
	}

	const anthropic = {
		...fauxAssistantMessage([
			{ type: "thinking", thinking: "plan", thinkingSignature: "sig_a" },
		]),
		api: "anthropic-messages",
	};
	const plainOpenAi = {
		...fauxAssistantMessage([{ type: "thinking", thinking: "plan" }]),
		api: "openai-responses",
	};
	const unchanged = [anthropic, plainOpenAi];
	assert.equal(
		stripRetainedThinkingSignatures(unchanged),
		unchanged,
		"tails without OpenAI Responses thinkingSignature return the original array reference",
	);

	const signedOpenAi = {
		...fauxAssistantMessage([
			{ type: "thinking", thinking: "", thinkingSignature: "rs_empty" },
			{ type: "thinking", thinking: "keep text", thinkingSignature: "rs_keep" },
			{ type: "text", text: "answer" },
		]),
		api: "openai-responses",
	};
	const stripped = stripRetainedThinkingSignatures([anthropic, signedOpenAi]);
	assert.notEqual(stripped, unchanged);
	assert.equal(stripped[0], anthropic);
	assert.deepEqual(record(stripped[1])["content"], [
		{ type: "thinking", thinking: "keep text" },
		{ type: "text", text: "answer" },
	]);
});
