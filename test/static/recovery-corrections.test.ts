import assert from "node:assert/strict";
import { test } from "node:test";
import {
	NESTED_QUESTION_TYPE,
	posthorseDetails,
	type EntryLike,
} from "../../src/core-contracts.ts";
import { contextEdits } from "../../src/history-entries.ts";
import { parseReplyBlock } from "../../src/host.ts";
import { nestedAnswer, ownerAnswers } from "../../src/owner-answers.ts";
import { recoveryInputs } from "../../src/recovery-inputs.ts";
import {
	autoRollover,
	customNotice,
	owner,
	projectFromCurrent,
	recover,
	toolCallMessage,
	toolResultMessage,
} from "./recovery-core-fixtures.ts";

function nested(id: string, answer: string): EntryLike {
	return {
		type: "custom",
		id,
		customType: NESTED_QUESTION_TYPE,
		data: { parentToolCallId: "parent", toolCallId: id, details: { answers: [{ answer }] } },
	};
}

function runAnswers(
	entries: readonly EntryLike[],
	edits = new Map<string, EntryLike>(),
): ReadonlyMap<string, string> {
	return ownerAnswers(entries, projectFromCurrent(entries), {
		chainStart: 0,
		currentStart: 0,
		edits,
	});
}

const root = owner("root", "Build a chart.");
const latest = owner("latest", "Show the result.");
const routine = owner("routine", "r".repeat(5_000));
const question = toolCallMessage("call", [
	{ type: "toolCall", id: "q", name: "ask_question", arguments: {} },
]);
const answer = toolResultMessage("result", "q", "ask_question", {
	details: { answers: [{ question: "Which color?", answer: "Blue" }] },
});

await test("attachment bookkeeping does not compete with real owner holds", () => {
	const hold = "Hold the deployment until the owner approves the chart.";
	const media = owner("attachment", [
		{ type: "text", text: "See the example." },
		{ type: "audio", mimeType: "audio/wav", data: "YQ==" },
	]);
	const { handoff } = recover([root, owner("hold", hold), media, latest], { maxChars: 650 });
	assert.ok(handoff.includes(`entry hold]\n${hold}`), handoff);
});

await test("correction wording promotes verbatim replies, not similar words, skill examples, or synthetic /skill prefixes", () => {
	const decisions = [
		"Stop!",
		"Don’t publish.",
		"Do not merge",
		"Actually, re-read it",
		"Leave the chart unchanged",
		"Leave it alone",
		"Hold",
		"Scratch that",
		"Only docs",
		"Policy exception",
	];
	const { handoff } = recover([
		root,
		...decisions.map((text, i) => owner(String(i), text)),
		owner("control", "Inspect the stopwatch and changelog."),
		owner(
			"guide",
			'<skill name="change-plan" location="change-plan.md">\nNever publish.\n</skill>\n\nDraw the graph.',
		),
		latest,
	]);
	for (const [i, text] of decisions.entries()) {
		assert.ok(handoff.includes(`entry ${i}]\n${text}`), text);
	}
	assert.match(handoff, /entry control\] Inspect the stopwatch/u);
	assert.match(handoff, /entry guide\] \/skill:change-plan Draw the graph/u);
	assert.doesNotMatch(handoff, /Never publish/u);
});

await test("selection syntax follows the host: only the parsed reply can promote a decision", () => {
	const text = "Replying to:\n> Stop everything.\n\nExplain.";
	const { handoff } = recover([root, owner("reply", text), latest]);
	if (parseReplyBlock(text) === null) {
		assert.ok(handoff.includes(`entry reply]\n${text}`));
		return;
	}
	assert.match(handoff, /entry reply\] Explain\. Quoted context only: Stop everything\./u);
});

await test("the protected allowance beats a crowded index and keeps nested receipts inside the retained tail", () => {
	const entries = [
		root,
		owner("hold", "Do not ship.\nWait for approval."),
		question,
		answer,
		...Array.from({ length: 300 }, (_, i) => owner(`filler-${i}`, "Inspect the chart.")),
		nested("receipt", "Weekly"),
		latest,
		owner("visible", "Keep the chart private."),
	];
	const retained = ["receipt", "visible"];
	const { handoff } = recover(entries, { retained });
	assert.match(
		handoff,
		/entry hold\]\nDo not ship\.\nWait for approval\.[\s\S]*entry result\]\nOwner answer: Blue\nQuestion \(context only\): Which color\?[\s\S]*entry receipt\]\nOwner answer: Weekly[\s\S]*entry latest\]/u,
	);
	assert.match(handoff, /earlier input\(s\) not listed/u);
	assert.doesNotMatch(handoff, /entry visible\]/u);
	assert.doesNotMatch(
		recover(entries, { retained, registered: false }).handoff,
		/owner answer via ask_question/u,
	);
});

await test("older decisions survive exhausted ordinary carry, edits, model changes, and overlapping windows in branch order", () => {
	const branch: EntryLike[] = [
		{ type: "model_change", id: "m", provider: "provider", modelId: "model" },
		root,
		{
			type: "message",
			id: "proposal",
			message: { role: "assistant", stopReason: "stop", content: "Publish?" },
		},
		owner("original", "Sounds good."),
		owner("withdrawn", "Never ship."),
		question,
		answer,
		autoRollover("first", "result"),
		owner("later", "Keep the draft local."),
		autoRollover("second", "later"),
		autoRollover("third"),
		routine,
		{ type: "model_change", id: "m-new", provider: "new", modelId: "model" },
		{
			type: "context_edit",
			id: "edited",
			targetId: "original",
			replacement: { content: "Actually, wait." },
		},
		{ type: "context_edit", id: "removed", targetId: "withdrawn", replacement: null },
		latest,
	];
	const { handoff } = recover(branch);
	assert.match(
		handoff,
		/session root mission[\s\S]*from 3 compactions ago, while on provider\/model[^\n]+entry edited\]\nActually, wait\.[\s\S]*from 2 compactions ago[^\n]+entry result\]\nOwner answer: Blue[\s\S]*from 1 compaction ago[^\n]+entry later\]\nKeep the draft local\.[\s\S]*entry routine\]/u,
	);
	assert.doesNotMatch(handoff, /while on new\/model/u);
	assert.match(handoff, /before edited: history read id proposal/u);
	assert.doesNotMatch(handoff, /Never ship|Sounds good|entry original\]/u);
	for (const id of ["root", "edited", "result", "later"]) {
		assert.equal(handoff.split(`entry ${id}]`).length, 2);
	}
	assert.doesNotMatch(recover(branch, { registered: false }).handoff, /Owner answer: Blue/u);

	// An edit targeting an entry recorded before any model_change must not inherit the edit-time model.
	const preModelHandoff = recover(
		[
			owner("pre", "Orig."),
			autoRollover("auto-pre"),
			{ type: "model_change", id: "mc-later", provider: "new", modelId: "model" },
			{
				type: "context_edit",
				id: "pre-edit",
				targetId: "pre",
				replacement: { content: "Orig edited." },
			},
			owner("now", "Now."),
		],
		{ registered: false },
	).handoff;
	assert.ok(preModelHandoff.includes("Orig edited."), preModelHandoff);
	assert.doesNotMatch(preModelHandoff, /while on new\/model/u);
});

await test("only owner decisions cross windows, and neither native nor explicit resets leak prior decisions", () => {
	const delegation = (role: string | null): EntryLike => ({
		type: "message",
		id: role ?? "end",
		message: { role: "system", sections: { delegation_role: role } },
	});
	const branch: EntryLike[] = [
		root,
		delegation("parent"),
		owner("delegated", "Stop and report back."),
		delegation(null),
		{
			type: "context_edit",
			id: "patch",
			targetId: "delegated",
			replacement: { content: "Never proceed." },
		},
		customNotice("job", "agent-completion", "Cancel the task."),
		{ ...answer, id: "unmatched" },
		owner("decision", "Leave the data unchanged."),
		nested("nested", "Purple"),
		autoRollover("boundary"),
		routine,
		owner("hidden", "Wait for me."),
	];
	const { handoff } = recover(branch, { omitted: ["hidden"] });
	assert.match(handoff, /Leave the data unchanged\./u);
	assert.match(handoff, /Owner answer: Purple/u);
	assert.doesNotMatch(handoff, /Stop and report|Never proceed|Cancel the task|Blue|Wait for me/u);
	for (const details of [posthorseDetails("explicit"), {}]) {
		const reset: EntryLike = { type: "compaction", id: "reset", details, summary: "Fresh." };
		const fresh = recover([
			...branch,
			reset,
			owner("fresh", "Another task."),
			autoRollover("next"),
			latest,
		]).handoff;
		assert.doesNotMatch(fresh, /Purple|Leave the data|Build a chart/u);
		assert.match(fresh, /Another task/u);
	}
});

await test("mixed steering origins keep the real mission and decisions across rollover", () => {
	const text = "Never publish this report.";
	const input = (
		id: string,
		kind: "agent" | "human" | "job" | "extension" | "parent",
		content = text,
	): EntryLike => ({
		...owner(id, content, "same-time"),
		message: { role: "user", content, origin: { kind } },
	});
	const entries: EntryLike[] = [
		input("agent", "agent"),
		{
			type: "message",
			id: "delegation",
			message: { role: "system", sections: { delegation_role: "Parent assignment" } },
		},
		input("human-root", "human", "Inspect the report."),
		input("human", "human"),
		input("parent", "parent"),
		input("job", "job"),
		input("extension", "extension"),
	];
	const first = recover(entries, { retained: ["extension"] }).handoff;
	assert.match(first, /\[owner input [^\n]+entry human\]\nNever publish/u);
	assert.match(first, /\[parent task [^\n]+entry parent\]/u);
	assert.match(first, /\[job coordination input [^\n]+entry job\]/u);
	assert.doesNotMatch(first, /entry extension\]/u);
	const next = recover([...entries, autoRollover("boundary"), routine, latest]).handoff;
	assert.match(
		next,
		/session root mission \(owner input;[^\n]+entry human-root\]\nInspect the report\./u,
	);
	assert.match(next, /entry human\]\nNever publish/u);
	assert.doesNotMatch(next, /entry (agent|job|extension)\]/u);
});

await test("root, normal carry, fixed anchors, and retained edits never consume a second slot", () => {
	const entries: EntryLike[] = [
		owner("root", "Keep the title."),
		owner("previous", "Wait for approval."),
		autoRollover("first"),
		owner("begin", "Only charts."),
		owner("mid", "Do not ship."),
		owner("end", "Hold everything."),
		owner("visible", "Inspect."),
		{
			type: "context_edit",
			id: "change",
			targetId: "visible",
			replacement: { content: "Cancel the update." },
		},
	];
	const { handoff } = recover(entries, { retained: ["visible"] });
	for (const id of ["root", "previous", "begin", "mid", "end"]) {
		assert.equal(handoff.split(`entry ${id}]`).length, 2);
	}
	assert.doesNotMatch(handoff, /Cancel the update|Other current-window inputs/u);
});

await test("a full batch of tool headers cannot displace corrections or first and latest requests", () => {
	const receipts = Array.from({ length: 600 }, (_, i) =>
		toolResultMessage(`receipt-${i}`, `call-${i}`, undefined, { content: "Received." }),
	);
	const correction = `Actually, ${"x".repeat(3_500)} use the corrected totals.`;
	const { handoff } = recover([root, owner("decision", correction), latest, ...receipts]);
	assert.ok(handoff.includes(`entry decision]\n${correction}`));
	assert.match(
		handoff,
		/Build a chart\.[\s\S]*Show the result\.[\s\S]*Omitted \d+ earlier tool result[\s\S]*entry receipt-599\]/u,
	);
});

await test("newest decisions win; an oversized correction pays for its header and separator and keeps both ends", () => {
	const branch: EntryLike[] = [
		root,
		owner("old", "Stop the rollout."),
		owner("long", `Actually, ${"x".repeat(9_000)} LAST WORD`),
		nested("recent", "Monthly"),
		latest,
	];
	for (const maxChars of [4_000, 25_000]) {
		const { handoff } = recover(branch, { maxChars });
		assert.match(
			handoff,
			/entry long\]\nActually, x+\n… middle omitted …\nx+ LAST WORD\n\n[^\n]+entry recent\]\nOwner answer: Monthly/u,
		);
		assert.match(handoff, /entry old\] Stop the rollout\./u);
		const start = handoff.indexOf("[owner input | time-long");
		const end = handoff.indexOf("[owner input | time-latest");
		assert.equal(end - start, Math.min(4_000, maxChars / 5));
	}
	for (const maxChars of [1_000, 1_700]) {
		const { handoff } = recover(branch, { maxChars });
		assert.match(handoff, /entry root\][\s\S]*entry latest\]/u);
		assert.doesNotMatch(handoff, /entry (?:long|recent)\]\n\n/u);
		if (maxChars >= 1_700) {
			assert.match(handoff, /Build a chart\.[\s\S]*Show the result\./u);
		}
	}
});

await test("duplicate and missing IDs never collide in priority selection, ancestry carry, or kept-range overlap", () => {
	for (const id of ["dup", undefined] as const) {
		const entries: EntryLike[] = [
			owner(id, "First anchor A"),
			owner(id, `STOP ${"x".repeat(4_000)}`),
			owner(id, "Latest anchor B"),
			customNotice(id, "status", "Status C"),
		];
		const { handoff } = recover(entries, { maxChars: 2_000, registered: false });
		assert.ok(handoff.includes("First anchor A"), handoff);
		assert.ok(handoff.includes("Latest anchor B"), handoff);
		assert.equal(handoff.split("STOP ").length - 1, 1, handoff);
	}

	const ancestry = recover(
		[
			owner(undefined, "ANCIENT_ROOT_MISSION"),
			owner(undefined, "NEVER_DELETE_DB"),
			autoRollover("auto-1"),
			owner(undefined, "Continue."),
		],
		{ registered: false },
	).handoff;
	assert.ok(ancestry.includes("ANCIENT_ROOT_MISSION"), ancestry);
	assert.ok(ancestry.includes("NEVER_DELETE_DB"), ancestry);
	assert.ok(
		ancestry.indexOf("ANCIENT_ROOT_MISSION") < ancestry.indexOf("NEVER_DELETE_DB"),
		"chronological order preserved for id-less entries",
	);

	// An ID-less owner input inside an automatic rollover's kept range must not be duplicated.
	const overlap = recover(
		[
			owner("root", "Root work."),
			owner(undefined, "Never deploy without QA."),
			autoRollover("auto-keep", "root"),
			owner("now", "Continue."),
		],
		{ registered: false },
	).handoff;
	assert.equal(overlap.split("Never deploy without QA.").length - 1, 1, overlap);
});

await test("carried root mission and priority corrections stay pinned ahead of routine carry under tight budgets", () => {
	const deepEntries: EntryLike[] = [
		owner("root", "Build billing."),
		owner("hold", "Never deploy."),
		...Array.from({ length: 12 }, (_, i) => owner(`check-${i}`, `Check ${i}.`)),
		...Array.from({ length: 250 }, (_, i) =>
			autoRollover(`auto-compaction-${String(i).padStart(4, "0")}`),
		),
		owner("now", "Ok."),
		toolResultMessage("res", "c1", undefined, { content: "Done." }),
	];
	const deepHandoff = recover(deepEntries, { maxChars: 6_000, registered: false }).handoff;
	assert.ok(deepHandoff.includes("Build billing."), deepHandoff);
	assert.ok(deepHandoff.includes("Never deploy."), deepHandoff);

	const tightHandoff = recover(
		[
			owner("root", "Build billing."),
			owner("corr", `Never deploy. ${"R".repeat(100)}`),
			autoRollover("a1"),
			owner("now", "Continue."),
		],
		{ maxChars: 1_111, registered: false },
	).handoff;
	assert.ok(tightHandoff.includes("Build billing."), tightHandoff);

	const idLessOverlapRoot: EntryLike[] = [
		{
			type: "message",
			id: "anchor",
			message: { role: "assistant", stopReason: "stop", content: "Ready." },
		},
		owner(undefined, "Build billing."),
		autoRollover("a1", "anchor"),
		owner("r0", "Routine check 0."),
		autoRollover("a2", null),
		owner("now", "Continue."),
	];
	const overlapSelected = recoveryInputs(
		idLessOverlapRoot,
		projectFromCurrent(idLessOverlapRoot),
		{
			ownerQuestionRegistered: false,
			retained: new Set(),
			maxChars: 20_000,
			edits: contextEdits(idLessOverlapRoot),
		},
	).select(270);
	assert.deepEqual(
		overlapSelected.selected.map((record) => record.text),
		["Build billing.", "Continue."],
	);
});

await test("priority root promotion uses full allowance when uncrowded and falls back without letting coordination evict root", () => {
	const fullConstraint = `${"a".repeat(990)} Keep the staging database. ${"b".repeat(990)}`;
	const checks = (prefix: string) =>
		Array.from({ length: 10 }, (_, i) =>
			owner(`${prefix}-${i}`, `Check ${i}.`, "2026-12-29T18:00:01.000Z"),
		);
	const promotedHandoff = recover(
		[
			owner("root-constraint", fullConstraint, "2026-12-29T18:00:00.000Z"),
			...checks("chk"),
			autoRollover("auto-after"),
		],
		{ registered: false },
	).handoff;
	assert.ok(promotedHandoff.includes(fullConstraint), promotedHandoff);
	assert.equal(promotedHandoff.split("entry root-constraint]").length - 1, 1);
	assert.ok(promotedHandoff.includes("Check 9."), promotedHandoff);

	const headTag = "ROOT_HEAD keep staging DB";
	const tailTag = "ROOT_TAIL_KEEP_DB";
	const crowdedEntries: EntryLike[] = [
		owner(
			"root-slot",
			`${headTag} ${"r".repeat(1_800)} ${tailTag}`,
			"2026-12-29T18:00:00.000Z",
		),
		owner("newer-corr", `Never deploy. ${"p".repeat(3_590)}`, "2026-12-29T18:00:00.500Z"),
		...checks("c"),
		autoRollover("auto-crowded"),
	];
	const crowdedHandoff = recover(crowdedEntries, { registered: false }).handoff;
	assert.ok(crowdedHandoff.includes(headTag), crowdedHandoff);
	assert.ok(crowdedHandoff.includes(tailTag), crowdedHandoff);
	assert.equal(crowdedHandoff.split("entry root-slot]").length - 1, 1);
	assert.ok(crowdedHandoff.includes("Never deploy."), crowdedHandoff);

	const competingEntries: EntryLike[] = [
		...crowdedEntries,
		customNotice("coord-1", "agent-escalation", `Escalation pending: ${"e".repeat(160)}`, {
			timestamp: "2026-12-29T18:00:02.000Z",
		}),
	];
	const competingPlan = recoveryInputs(competingEntries, projectFromCurrent(competingEntries), {
		ownerQuestionRegistered: false,
		retained: new Set(),
		maxChars: 20_000,
		edits: contextEdits(competingEntries),
	});
	for (const budget of [4_100, 4_010]) {
		const selected = competingPlan.select(budget, budget);
		assert.ok(
			selected.selected.some((record) => record.id === "root-slot"),
			`root-slot missing at budget ${budget}`,
		);
		assert.ok(selected.used <= budget);
	}
});

await test("carry caps reject oversized older directives, terminal checkpoints survive early breaks, and promotion skips unaffordable candidates", () => {
	const carryHandoff = recover(
		[
			owner("root", "Short mission."),
			owner("huge", `HUGE_OLD ${"a".repeat(100_000)}`),
			owner("recent", `RECENT_DIR ${"b".repeat(3_500)}`),
			autoRollover("auto-1"),
			owner("now", "Ok."),
		],
		{ registered: false },
	).handoff;
	assert.ok(carryHandoff.includes("RECENT_DIR"), carryHandoff);
	assert.ok(!carryHandoff.includes("HUGE_OLD"), "oversized older directive must not be carried");

	const checkpointHandoff = recover(
		[
			{
				type: "compaction",
				id: "checkpoint-C",
				details: posthorseDetails("explicit"),
				summary: "Explicit prior checkpoint state.",
			},
			owner("old-1", "Earlier window 1 task."),
			autoRollover("B1"),
			owner("old-2", `Long directive ${"z".repeat(4_500)}`),
			autoRollover("B2"),
			owner("now", "Continue."),
		],
		{ registered: false },
	).handoff;
	assert.ok(
		checkpointHandoff.includes(
			"[older checkpoint; possibly stale | context-window entry checkpoint-C]",
		),
		checkpointHandoff,
	);

	// At maxChars=560, the nested answer header (~121 chars) cannot fit promotion budget while "Hold!" does.
	const skippedPromotion = recover(
		[
			owner("root", "Start."),
			owner("short-corr", "Hold!"),
			{
				type: "custom",
				id: "nested-ans",
				timestamp: "t".repeat(70),
				customType: NESTED_QUESTION_TYPE,
				data: {
					parentToolCallId: "p1",
					toolCallId: "q1",
					details: { answers: [{ answer: "Yes" }] },
				},
			},
			owner("latest", "End."),
		],
		{ maxChars: 560, registered: true },
	).handoff;
	assert.ok(skippedPromotion.includes("Hold!"), skippedPromotion);
	assert.ok(!skippedPromotion.includes("Owner answer: Yes"), skippedPromotion);
});

await test("owner question dismissals, cancelled/pending replies, malformed edits, and nestedAnswer boundaries", () => {
	const askCall = toolCallMessage("ask-call", [
		{
			type: "toolCall",
			id: "q1",
			name: "ask_question",
			arguments: { question: "Color?", delivery: "steer" },
		},
	]);
	const pendingReceipt = toolResultMessage("ask-pending", "q1", "ask_question", {
		details: { id: "req1", pending: true },
	});
	const blueReply = customNotice("reply-blue", "fitch-kit-question-reply", "Blue", {
		details: { id: "req1", answers: [{ answer: "Blue" }] },
	});
	const relayed = { ...blueReply, id: "relayed", origin: { kind: "agent" as const } };
	const verified = { ...blueReply, origin: { kind: "human" as const } };
	assert.deepEqual(
		[...runAnswers([askCall, pendingReceipt, relayed, verified])],
		[["reply-blue", "Owner answer: Blue"]],
	);
	const dismissCall = toolCallMessage("dismiss-call", [
		{ type: "toolCall", id: "d1", name: "ask_question", arguments: { dismissId: "req1" } },
	]);
	const dismissResult = toolResultMessage("dismiss-res", "d1", "ask_question", {
		details: { id: "req1", dismissed: true },
	});
	const idLessDismissResult = toolResultMessage(undefined, "d1", "ask_question", {
		details: { id: "req1", dismissed: true },
	});

	// Custom dismissals, matched dismiss tool receipts (normal, id-less, deleted), and id-less cancelled replies all close pending.
	for (const { closing, edits } of [
		{
			closing: [{ type: "custom", customType: "fitch-kit-question-dismissal", data: "req1" }],
		},
		{
			closing: [
				{
					type: "custom",
					customType: "fitch-kit-question-dismissal",
					data: { id: "req1" },
				},
			],
		},
		{ closing: [dismissCall, dismissResult] },
		{ closing: [dismissCall, idLessDismissResult] },
		{
			closing: [dismissCall, dismissResult],
			edits: new Map<string, EntryLike>([
				[
					"dismiss-res",
					{
						type: "context_edit",
						id: "del-dismiss",
						targetId: "dismiss-res",
						replacement: null,
					},
				],
			]),
		},
		{
			closing: [
				customNotice(undefined, "fitch-kit-question-reply", "Cancelled", {
					details: { id: "req1", cancelled: true },
				}),
			],
		},
		{
			closing: [
				{
					...customNotice("cancel", "fitch-kit-question-reply", "Cancelled", {
						details: { id: "req1", cancelled: true },
					}),
					origin: { kind: "extension", name: "ask-question" },
				} satisfies EntryLike,
			],
		},
	]) {
		assert.equal(runAnswers([askCall, pendingReceipt, ...closing, blueReply], edits).size, 0);
	}

	// A reply with details.pending === true leaves the pending request open.
	assert.equal(
		runAnswers([
			askCall,
			pendingReceipt,
			customNotice("p2", "fitch-kit-question-reply", "Pending", {
				details: { id: "req1", pending: true },
			}),
			blueReply,
		]).get("reply-blue"),
		"Owner answer: Blue",
	);

	// Malformed context_edit without replacement keeps the real call and blocking answer.
	const blockingResult = toolResultMessage("t1", "q1", "ask_question", {
		details: { answers: [{ answer: "Blue" }] },
	});
	const noopEdits = new Map<string, EntryLike>([
		["t1", { type: "context_edit", id: "noop-t1", targetId: "t1" }],
		["ask-call", { type: "context_edit", id: "noop-call", targetId: "ask-call" }],
	]);
	assert.equal(runAnswers([askCall, blockingResult], noopEdits).get("t1"), "Owner answer: Blue");

	// Empty-string ask_question IDs are ignored; nestedAnswer requires type: "custom" and trims whitespace prompts.
	assert.equal(
		runAnswers([
			toolCallMessage("empty-call", [
				{ type: "toolCall", id: "", name: "ask_question", arguments: {} },
			]),
			toolResultMessage("empty-res", "", "ask_question", {
				details: { answers: [{ answer: "Accident" }] },
			}),
		]).size,
		0,
	);
	assert.equal(
		nestedAnswer({
			type: "message",
			customType: NESTED_QUESTION_TYPE,
			data: {
				parentToolCallId: "p1",
				toolCallId: "t1",
				details: { answers: [{ answer: "Spoof" }] },
			},
		}),
		undefined,
	);
	assert.equal(
		nestedAnswer({
			type: "custom",
			customType: NESTED_QUESTION_TYPE,
			data: {
				parentToolCallId: "p1",
				toolCallId: "t1",
				details: { answers: [{ selectedOptions: ["Opt A"], question: "   \n  " }] },
			},
		}),
		'Owner answer: ["Opt A"]',
	);
});
