import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { setup, automaticHandoff } from "../posthorse-helpers.ts";

await test("automatic recovery labels current owner input separately from an older checkpoint", async () => {
	const { handlers, context } = await setup();
	const checkpoint = {
		type: "compaction",
		details: { posthorse: 1, reason: "explicit" },
		id: "prior",
		summary: "persisted task",
	};
	const current = {
		type: "message",
		id: "user",
		message: { role: "user", content: "keep working on the fix" },
	};
	const handoff = automaticHandoff(handlers, context, [checkpoint, current]);
	assert.match(handoff, /^Automatic context rollover recovery record\./u);
	assert.match(handoff, /owner input[^\n]*entry user\]\nkeep working on the fix/u);
	assert.match(handoff, /older checkpoint; possibly stale[\s\S]*persisted task/u);
	assert.ok(handoff.indexOf("entry user") < handoff.indexOf("older checkpoint"));
	const prior = automaticHandoff(handlers, context, [checkpoint]);
	assert.match(prior, /No selected current-window[\s\S]*older checkpoint/u);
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
	for (const limit of [1000, 2400]) {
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
	for (let index = 0; index < 6; index++) {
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
	for (let index = 0; index < 6; index++) {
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
