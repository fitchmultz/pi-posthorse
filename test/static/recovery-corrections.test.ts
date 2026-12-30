import assert from "node:assert/strict";
import { test } from "node:test";
import { contextStart } from "../../src/boundary.ts";
import {
	AUTO_HANDOFF_PREFIX,
	NESTED_QUESTION_TYPE,
	posthorseDetails,
	type EntryLike,
	type ProjectedEntry,
} from "../../src/core-contracts.ts";
import { parseReplyBlock } from "../../src/host.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";

function owner(id: string, content: string): EntryLike {
	return { type: "message", id, timestamp: `time-${id}`, message: { role: "user", content } };
}
function rollover(id: string, firstKeptEntryId: string | null = null): EntryLike {
	return {
		type: "compaction",
		id,
		firstKeptEntryId,
		details: posthorseDetails("threshold"),
		summary: AUTO_HANDOFF_PREFIX,
	};
}
function nested(id: string, answer: string): EntryLike {
	return {
		type: "custom",
		id,
		customType: NESTED_QUESTION_TYPE,
		data: { parentToolCallId: "parent", toolCallId: id, details: { answers: [{ answer }] } },
	};
}
function recover(
	entries: readonly EntryLike[],
	options: {
		readonly registered?: boolean;
		readonly retained?: string[];
		readonly maxChars?: number;
		readonly omitted?: string;
	} = {},
): string {
	const projected = entries
		.slice(contextStart(entries).start)
		.map((sourceEntry): ProjectedEntry => ({
			sourceEntry,
			messages:
				sourceEntry.type === "custom" || sourceEntry.id === options.omitted
					? []
					: [sourceEntry.message ?? { role: "custom", content: sourceEntry.content }],
		}));
	const limit = options.maxChars ?? 20_000;
	const text = buildAutoRecovery(entries, projected, limit, {
		ownerQuestionRegistered: options.registered ?? true,
		retainedEntryIds: new Set(options.retained),
	}).handoff;
	assert.ok(text.length <= limit, `${text.length} > ${limit}`);
	return text;
}

const root = owner("root", "Build a chart.");
const latest = owner("latest", "Show the result.");
const routine = owner("routine", "r".repeat(5_000));
const question: EntryLike = {
	type: "message",
	id: "call",
	message: {
		role: "assistant",
		content: [{ type: "toolCall", id: "q", name: "ask_question", arguments: {} }],
	},
};
const answer: EntryLike = {
	type: "message",
	id: "result",
	message: {
		role: "toolResult",
		toolName: "ask_question",
		toolCallId: "q",
		isError: false,
		details: { answers: [{ question: "Which color?", answer: "Blue" }] },
	},
};

await test("attachment bookkeeping does not compete with real owner holds", () => {
	const hold = "Hold the deployment until the owner approves the chart.";
	const media = {
		type: "message",
		id: "attachment",
		message: {
			role: "user",
			content: [
				{ type: "text", text: "See the example." },
				{ type: "audio", mimeType: "audio/wav", data: "YQ==" },
			],
		},
	};
	const handoff = recover([root, owner("hold", hold), media, latest], { maxChars: 650 });
	assert.ok(handoff.includes(`entry hold]\n${hold}`), handoff);
});

await test("correction wording promotes verbatim replies, not similar words or skill examples", () => {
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
	const report = recover([
		root,
		...decisions.map((text, i) => owner(String(i), text)),
		owner("control", "Inspect the stopwatch and changelog."),
		owner(
			"guide",
			'<skill name="chart" location="chart.md">\nNever publish.\n</skill>\n\nDraw the graph.',
		),
		latest,
	]);
	for (const [i, text] of decisions.entries()) {
		assert.ok(report.includes(`entry ${i}]\n${text}`), text);
	}
	assert.match(report, /entry control\] Inspect the stopwatch/u);
	assert.match(report, /entry guide\] \/skill:chart Draw the graph/u);
	assert.doesNotMatch(report, /Never publish/u);
});

await test("selection syntax follows the host: only the parsed reply can promote a decision", () => {
	const text = "Replying to:\n> Stop everything.\n\nExplain.";
	const report = recover([root, owner("reply", text), latest]);
	if (parseReplyBlock(text) === null) {
		assert.ok(report.includes(`entry reply]\n${text}`));
		return;
	}
	assert.match(report, /entry reply\] Explain\. Quoted context only: Stop everything\./u);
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
	const report = recover(entries, { retained });
	assert.match(
		report,
		/entry hold\]\nDo not ship\.\nWait for approval\.[\s\S]*entry result\]\nOwner answer: Blue\nQuestion \(context only\): Which color\?[\s\S]*entry receipt\]\nOwner answer: Weekly[\s\S]*entry latest\]/u,
	);
	assert.match(report, /earlier input\(s\) not listed/u);
	assert.doesNotMatch(report, /entry visible\]/u);
	assert.doesNotMatch(
		recover(entries, { retained, registered: false }),
		/owner answer via ask_question/u,
	);
});

await test("older decisions survive exhausted ordinary carry, edits and overlapping windows in original branch order", () => {
	const branch = [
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
		rollover("first", "result"),
		owner("later", "Keep the draft local."),
		rollover("second", "later"),
		rollover("third"),
		routine,
		{
			type: "context_edit",
			id: "edited",
			targetId: "original",
			replacement: { content: "Actually, wait." },
		},
		{ type: "context_edit", id: "removed", targetId: "withdrawn", replacement: null },
		latest,
	];
	const report = recover(branch);
	assert.match(
		report,
		/session root mission[\s\S]*from 3 compactions ago, while on provider\/model[^\n]+entry edited\]\nActually, wait\.[\s\S]*from 2 compactions ago[^\n]+entry result\]\nOwner answer: Blue[\s\S]*from 1 compaction ago[^\n]+entry later\]\nKeep the draft local\.[\s\S]*entry routine\]/u,
	);
	assert.match(report, /before edited: history read id proposal/u);
	assert.doesNotMatch(report, /Never ship|Sounds good|entry original\]/u);
	for (const id of ["root", "edited", "result", "later"]) {
		assert.equal(report.split(`entry ${id}]`).length, 2);
	}
	assert.doesNotMatch(recover(branch, { registered: false }), /Owner answer: Blue/u);
});

await test("only owner decisions cross windows, and neither native nor explicit resets leak prior decisions", () => {
	const delegation = (role: string | null) => ({
		type: "message",
		id: role ?? "end",
		message: { role: "system", sections: { delegation_role: role } },
	});
	const branch = [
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
		{
			type: "custom_message",
			id: "job",
			customType: "agent-completion",
			display: true,
			content: "Cancel the task.",
		},
		{ ...answer, id: "unmatched" },
		owner("decision", "Leave the data unchanged."),
		nested("nested", "Purple"),
		rollover("boundary"),
		routine,
		owner("hidden", "Wait for me."),
	];
	const report = recover(branch, { omitted: "hidden" });
	assert.match(report, /Leave the data unchanged\./u);
	assert.match(report, /Owner answer: Purple/u);
	assert.doesNotMatch(report, /Stop and report|Never proceed|Cancel the task|Blue|Wait for me/u);
	for (const details of [posthorseDetails("explicit"), {}]) {
		const reset = { type: "compaction", id: "reset", details, summary: "Fresh." };
		const fresh = recover([
			...branch,
			reset,
			owner("fresh", "Another task."),
			rollover("next"),
			latest,
		]);
		assert.doesNotMatch(fresh, /Purple|Leave the data|Build a chart/u);
		assert.match(fresh, /Another task/u);
	}
});

await test("root, normal carry, fixed anchors and retained edits never consume a second slot", () => {
	const entries = [
		owner("root", "Keep the title."),
		owner("previous", "Wait for approval."),
		rollover("first"),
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
	const report = recover(entries, { retained: ["visible"] });
	for (const id of ["root", "previous", "begin", "mid", "end"]) {
		assert.equal(report.split(`entry ${id}]`).length, 2);
	}
	assert.doesNotMatch(report, /Cancel the update|Other current-window inputs/u);
});

await test("a full batch of tool headers cannot displace the correction or first and latest requests", () => {
	const receipts = Array.from({ length: 600 }, (_, i) => ({
		type: "message",
		id: `receipt-${i}`,
		message: { role: "toolResult", toolCallId: `call-${i}`, content: "Received." },
	}));
	const correction = `Actually, ${"x".repeat(3_500)} use the corrected totals.`;
	const report = recover([root, owner("decision", correction), latest, ...receipts]);
	assert.ok(report.includes(`entry decision]\n${correction}`));
	assert.match(
		report,
		/Build a chart\.[\s\S]*Show the result\.[\s\S]*Omitted \d+ earlier tool result[\s\S]*entry receipt-599\]/u,
	);
});

await test("newest decisions win; an oversized correction pays for its header and separator and keeps both ends", () => {
	const branch = [
		root,
		owner("old", "Stop the rollout."),
		owner("long", `Actually, ${"x".repeat(9_000)} LAST WORD`),
		nested("recent", "Monthly"),
		latest,
	];
	for (const maxChars of [4_000, 20_000, 40_000]) {
		const report = recover(branch, { maxChars });
		assert.match(
			report,
			/entry long\]\nActually, x+\n… middle omitted …\nx+ LAST WORD\n\n[^\n]+entry recent\]\nOwner answer: Monthly/u,
		);
		assert.match(report, /entry old\] Stop the rollout\./u);
		const start = report.indexOf("[owner input | time-long");
		const end = report.indexOf("[owner input | time-latest");
		assert.equal(end - start, Math.min(4_000, maxChars / 5));
	}
	for (const maxChars of [1_000, 1_500, 1_700, 2_000]) {
		const report = recover(branch, { maxChars });
		assert.match(report, /entry root\][\s\S]*entry latest\]/u);
		assert.doesNotMatch(report, /entry (?:long|recent)\]\n\n/u);
		if (maxChars >= 1_700) {
			assert.match(report, /Build a chart\.[\s\S]*Show the result\./u);
		}
	}
});
