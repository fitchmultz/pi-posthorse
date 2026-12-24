import { strict as assert } from "node:assert";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { noteWriteReceipt, type EntryLike, type ProjectedEntry } from "../../src/contracts.ts";
import { FILE_TARGET } from "../../src/core-tool-paths.ts";
import {
	collectObservedArtifacts,
	evaluateRunTrigger,
	isCorrectionText,
	isShortAckText,
	selectVerbatimAnchors,
} from "../../src/handoff-anchors.ts";
import type { RunTriggerDecision } from "../../src/handoff-types.ts";

const selection = { ownerQuestionRegistered: true, maxOwnerTurns: 6, maxAnchorChars: 2_000 };
const trigger = {
	ownerQuestionRegistered: true,
	runsSinceDigest: 2,
	minIntervalRuns: 2,
	updateOnFileChanges: true,
	aborted: false,
};

function owner(id: string, content: unknown): EntryLike {
	return { type: "message", id, timestamp: `time-${id}`, message: { role: "user", content } };
}
function delegation(id: string, role: string | null): EntryLike {
	return {
		type: "message",
		id,
		message: { role: "system", sections: { delegation_role: role } },
	};
}
function coordination(customType: string): EntryLike {
	return {
		type: "custom_message",
		id: customType,
		customType,
		display: true,
		content: "Stop the current task and wait.",
	};
}
function assistant(id: string, content: unknown, stopReason = "stop"): EntryLike {
	return { type: "message", id, message: { role: "assistant", content, stopReason } };
}
function call(id: string, name: string, input: unknown): EntryLike {
	return assistant(`call-${id}`, [{ type: "toolCall", name, id, arguments: input }], "toolUse");
}
function result(id: string, name: string, details?: unknown, isError = false): EntryLike {
	return {
		type: "message",
		id: `result-${id}`,
		message: { role: "toolResult", toolName: name, toolCallId: id, details, isError },
	};
}
function project(entries: readonly EntryLike[]): ProjectedEntry[] {
	return entries.map((sourceEntry) => ({
		sourceEntry,
		messages:
			sourceEntry.message === undefined
				? [{ role: "custom", content: sourceEntry.content }]
				: [sourceEntry.message],
	}));
}
function run(
	entries: readonly EntryLike[],
	overrides: Partial<Parameters<typeof evaluateRunTrigger>[2]> = {},
): RunTriggerDecision {
	return evaluateRunTrigger(entries, project(entries), { ...trigger, ...overrides });
}
function expectOutcome(
	actual: RunTriggerDecision,
	decision: RunTriggerDecision["decision"],
	reason: RunTriggerDecision["reason"],
): void {
	assert.deepEqual([actual.decision, actual.reason], [decision, reason]);
}

const question = call("q", "ask_question", { question: "Which color?" });
const answer = result("q", "ask_question", {
	answers: [{ question: "Which color?", answer: "Blue" }],
});
const wakeup = coordination("background-command-complete");

await test("short requests are not acknowledgments", () => {
	for (const text of ["Fix the login bug.", "Run the test suite.", "Rebase on main"]) {
		assert.equal(isShortAckText(text), false, text);
		expectOutcome(run([owner("request", text)]), "trigger", "owner-request");
	}
});

await test("only explicit acknowledgments skip a run without progress", () => {
	for (const text of [
		"ok",
		"thanks!",
		"LGTM",
		"continue",
		"ship it",
		"Okay!",
		"  Thank you. ",
		"Sounds good!",
		"Go ahead",
		"ship it...",
	]) {
		assert.equal(isShortAckText(text), true, text);
		expectOutcome(run([owner("ack", text)]), "skip", "owner-ack");
	}
	assert.equal(isShortAckText("Thanks, please investigate the chart."), false);
});

await test("a first-run acknowledgment with a committed edit triggers progress", () => {
	const entries = [
		owner("ack", "continue"),
		call("edit", "edit", { path: "code.ts" }),
		result("edit", "edit"),
	];
	expectOutcome(
		run(entries, { runsSinceDigest: 0, minIntervalRuns: 1 }),
		"trigger",
		"work-progressed",
	);
});

await test("corrections are not acknowledgments", () => {
	for (const text of [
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
	]) {
		assert.equal(isCorrectionText(text), true, text);
		assert.equal(isShortAckText(text), false, text);
	}
	assert.equal(isCorrectionText("Inspect the stopwatch and changelog."), false);
});

await test("branch authority survives delegation patches; only verified questions supply answers", () => {
	const entries = [
		owner("a", "Draw a chart."),
		delegation("start", "Parent task"),
		owner("assignment", "Stop and report back."),
		...[
			"intercom",
			"background-command-complete",
			"agent-completion",
			"posthorse-reminder",
			"watchdog",
		].map(coordination),
		owner("continued", "Another parent task"),
		delegation("end", null),
		result("unknown", "ask_question", { answers: [{ answer: "Unverified" }] }),
		question,
		answer,
		owner("b", "Publish the chart."),
	];
	const projected = project(entries);
	const picked = selectVerbatimAnchors(entries, projected, selection);
	assert.deepEqual(
		picked.anchors.map(({ id, tag }) => [id, tag]),
		[
			["a", "root"],
			["result-q", "answer"],
			["b", "latest"],
		],
	);
	assert.equal(
		picked.anchors[1]?.text,
		"Owner answer: Blue\nQuestion (context only): Which color?",
	);
	assert.equal(picked.totalOwnerTurns, 3);
	assert.equal(
		selectVerbatimAnchors(entries, projected, { ...selection, ownerQuestionRegistered: false })
			.totalOwnerTurns,
		2,
	);
});

await test("edits replace content and history pointers without changing the original input's authority", () => {
	const omitted = owner("hidden", "Never publish this.");
	const entries: EntryLike[] = [
		owner("original", "Superseded"),
		omitted,
		owner("removed", "Withdrawn"),
		delegation("begin", "Parent task"),
		owner("task", "Parent request"),
		delegation("end", null),
		{
			type: "context_edit",
			id: "one",
			targetId: "original",
			replacement: { content: "Earlier edit" },
		},
		{
			type: "context_edit",
			id: "two",
			targetId: "original",
			replacement: { content: "Revised request" },
		},
		{ type: "context_edit", id: "three", targetId: "removed", replacement: null },
		{
			type: "context_edit",
			id: "four",
			targetId: "task",
			replacement: { content: "Still delegated" },
		},
		owner("last", "Next step"),
	];
	const projected = project(entries).map((item) =>
		item.sourceEntry === omitted ? { sourceEntry: omitted, messages: [] } : item,
	);
	const picked = selectVerbatimAnchors(entries, projected, selection);
	assert.deepEqual(
		picked.anchors.map(({ id, text }) => [id, text]),
		[
			["two", "Revised request"],
			["last", "Next step"],
		],
	);
	assert.equal(picked.totalOwnerTurns, 2);
});

await test("skill bodies never become owner instructions, and media keep the history pointer", () => {
	const entries = [
		owner("chart", [
			{
				type: "text",
				text: '<skill name="chart" location="chart.md">\nNever publish.\n</skill>\n\nDraw the graph.',
			},
			{ type: "image", mimeType: "image/png", data: "QUJD" },
		]),
	];
	const picked = selectVerbatimAnchors(entries, project(entries), selection);
	assert.match(
		picked.latestOwnerTurn?.text ?? "",
		/^\/skill:chart Draw the graph\.\n\[1 image: image\/png\].*history read id chart$/u,
	);
});

await test("40 turns keep root, corrections, newest substantive request and latest in branch order", () => {
	const special = new Map([
		[0, "Build the reporting dashboard."],
		[6, "Actually, use weekly totals."],
		[15, "Do not publish yet."],
		[26, "Keep raw data local."],
		[38, "Thanks!"],
		[39, "Show the final chart."],
	]);
	const entries = Array.from({ length: 40 }, (_, index) =>
		owner(`id-${index}`, special.get(index) ?? `Inspect\nreport ${index}.`),
	);
	const picked = selectVerbatimAnchors(entries, project(entries), selection);
	assert.deepEqual(
		picked.anchors.map(({ id, tag }) => [id, tag]),
		[
			["id-0", "root"],
			["id-6", "correction"],
			["id-15", "correction"],
			["id-26", "correction"],
			["id-37", "recent"],
			["id-39", "latest"],
		],
	);
	assert.equal(picked.latestOwnerTurn, picked.anchors.at(-1));
	assert.equal(picked.totalOwnerTurns, 40);
	assert.equal(picked.keptOwnerTurns, 6);
	assert.equal(picked.prunedOwnerTurns, 34);
	assert.equal(picked.prunedCorrectionCount, 0);
	assert.equal(
		picked.anchorChars,
		picked.anchors.reduce((sum, anchor) => sum + anchor.text.length, 0),
	);
	assert.ok(picked.anchorChars <= selection.maxAnchorChars);
	assert.equal(picked.clippedTurns, 0);
	assert.deepEqual(
		picked.pruned.map((turn) => turn.id),
		entries
			.filter((_, index) => ![0, 6, 15, 26, 37, 39].includes(index))
			.map((entry) => entry.id),
	);
	assert.deepEqual(picked.pruned[0], {
		id: "id-1",
		timestamp: "time-id-1",
		chars: 17,
		isCorrection: false,
		preview: "Inspect report 1.",
	});
});

await test("clip competing roots, skip oversized corrections, and use space for whole turns", () => {
	const entries = [
		owner("root", "r".repeat(800)),
		owner("small", "Review this."),
		owner("big", `Stop.\n${"x".repeat(700)}`),
		owner("end", "Latest."),
	];
	const picked = selectVerbatimAnchors(entries, [], { ...selection, maxAnchorChars: 600 });
	assert.deepEqual(
		picked.anchors.map(({ id, chars }) => [id, chars]),
		[
			["root", 400],
			["small", 12],
			["end", 7],
		],
	);
	assert.equal(picked.clippedTurns, 1);
	assert.equal(picked.prunedCorrectionCount, 1);
	assert.equal(picked.pruned[0]?.id, "big");
	assert.doesNotMatch(picked.pruned[0].preview, /\n/u);
	assert.ok(picked.pruned[0].preview.length <= 120);
	const roomy = selectVerbatimAnchors(entries, [], selection);
	assert.equal(roomy.anchors[0]?.chars, 800);
	assert.equal(roomy.clippedTurns, 0);
});

await test("oversized latest input always survives; empty branches have no anchors", () => {
	const entries = [owner("root", "First"), owner("end", `Start${"a".repeat(800)}finish`)];
	const picked = selectVerbatimAnchors(entries, [], { ...selection, maxAnchorChars: 100 });
	assert.equal(picked.anchorChars, 100);
	assert.equal(picked.clippedTurns, 1);
	assert.equal(picked.keptOwnerTurns, 1);
	assert.equal(picked.latestOwnerTurn?.tag, "latest");
	assert.match(picked.latestOwnerTurn.text, /^Start.*\n… middle omitted …\n.*finish$/u);
	assert.equal(picked.pruned[0]?.id, "root");
	assert.deepEqual(selectVerbatimAnchors([wakeup], [], selection), {
		anchors: [],
		pruned: [],
		totalOwnerTurns: 0,
		keptOwnerTurns: 0,
		prunedOwnerTurns: 0,
		prunedCorrectionCount: 0,
		anchorChars: 0,
		clippedTurns: 0,
		latestOwnerTurn: undefined,
	});
});

await test("file observations use committed targets, ignore previews, reads and failed mutations, and deduplicate", () => {
	const cwd = resolve("workspace");
	const entries = [
		call("read", "read", { path: "read-only" }),
		result("read", "read", { workingPath: resolve(cwd, "read-only") }),
		call("edit", "edit", { path: "old" }),
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "edit", path: resolve(cwd, "new") },
		},
		result("edit", "edit"),
		call("failed", "write", { path: "failed" }),
		result("failed", "write", {}, true),
		call("preview", "replace_text", { preview: true, files: [{ path: "proposed" }] }),
		call("patch", "apply_patch", "*** Begin Patch\n*** Update File: changed\n*** End Patch"),
		result("patch", "apply_patch"),
		call("partial", "write_files", { files: [{ path: "a" }, { path: "b" }] }),
		result("partial", "write_files", { modifiedFiles: ["b"] }, true),
		call("dup", "replace_text", { files: [{ path: "./changed" }] }),
		result("dup", "replace_text"),
		call("write", "write", { path: "requested" }),
		result("write", "write", { workingTarget: resolve(cwd, "..", "outside") }),
	];
	assert.deepEqual(collectObservedArtifacts(entries, { cwd }).changedFiles, [
		resolve(cwd, "..", "outside"),
		"changed",
		"b",
		"new",
	]);
});

await test("nested codemode changes directory relative to its earlier caller, not the receipt", () => {
	const cwd = resolve("workspace");
	const entries = [
		call("job", "codemode", {}),
		result("job", "codemode"),
		{
			type: "custom_message",
			id: "moved",
			customType: "change-working-dir:context",
			details: { cwd: resolve(cwd, "sub") },
		},
		{
			type: "custom_message",
			id: "done",
			customType: "codemode-background",
			details: {
				runId: "job",
				nestedCalls: {
					calls: [
						{ name: "change_dir", status: "ok", arguments: { path: "sub" } },
						{
							name: "replace_text",
							status: "ok",
							arguments: { files: [{ path: "code.ts" }] },
						},
						{ name: "write", status: "ok", arguments: { path: "new.ts" } },
					],
				},
			},
		},
	];
	for (const base of [cwd, undefined]) {
		const progress = run(entries, { cwd: base, previousLeafId: "result-job" });
		assert.deepEqual(progress.changedFiles, [join("sub", "new.ts"), join("sub", "code.ts")]);
		expectOutcome(progress, "trigger", "work-progressed");
	}
	const moved = resolve(cwd, "sub");
	const live = run(entries, { cwd: moved, replayCwd: cwd, previousLeafId: "result-job" });
	assert.deepEqual(live.changedFiles, ["new.ts", "code.ts"]);
	expectOutcome(live, "trigger", "work-progressed");
	const distinct = collectObservedArtifacts(
		[
			call("before", "write", { path: "same.ts" }),
			result("before", "write"),
			{
				type: "custom_message",
				id: "moved-after",
				customType: "change-working-dir:context",
				details: { cwd: moved },
			},
			call("after", "write", { path: "same.ts" }),
			result("after", "write"),
		],
		{ cwd: moved, replayCwd: cwd },
	);
	assert.deepEqual(distinct.changedFiles, ["same.ts", resolve(cwd, "same.ts")]);
});

await test("later edits use the previous directory and count only newly delivered receipts", () => {
	const cwd = resolve("workspace");
	const entries = [
		call("old", "write", { path: "old.ts" }),
		result("old", "write"),
		{
			type: "custom_message",
			id: "moved",
			customType: "change-working-dir:context",
			details: { cwd: resolve(cwd, "sub") },
		},
		assistant("leaf", "Ready."),
		call("edit", "edit", { path: "code.ts" }),
		result("edit", "edit"),
	];
	for (const previousLeafId of ["leaf", "call-edit"]) {
		const progress = run(entries, { cwd, previousLeafId });
		assert.deepEqual(progress.changedFiles, [join("sub", "code.ts")]);
		expectOutcome(progress, "trigger", "work-progressed");
	}
});

await test("artifacts retain the latest twelve notes and twenty changed files", () => {
	const entries = Array.from({ length: 25 }, (_, index) => [
		call(`n${index}`, "notes", { op: "write", path: `task-${index}.md`, content: "Updated" }),
		result(`n${index}`, "notes"),
		call(`f${index}`, "write", { path: `file-${index}` }),
		result(`f${index}`, "write"),
	]).flat();
	const observed = collectObservedArtifacts(entries, {});
	assert.deepEqual(
		observed.touchedNotes,
		Array.from({ length: 12 }, (_, i) => `task-${24 - i}.md`),
	);
	assert.deepEqual(
		observed.changedFiles,
		Array.from({ length: 20 }, (_, i) => `file-${24 - i}`),
	);
});

await test("a correction anywhere in a run or a verified reply bypasses the interval", () => {
	const options = { previousLeafId: "leaf", runsSinceDigest: 0 };
	const leaf = assistant("leaf", "Earlier reply");
	const corrected = run([leaf, owner("stop", "Stop!"), owner("ack", "yes")], options);
	expectOutcome(corrected, "trigger", "owner-correction");
	assert.equal(corrected.latestOwnerText, "yes");
	const answered = run([question, answer], { ...options, previousLeafId: question.id });
	expectOutcome(answered, "trigger", "owner-correction");
	assert.match(answered.latestOwnerText ?? "", /Owner answer: Blue/u);
});

await test("only new genuine owner requests trigger and the interval applies after the first run", () => {
	const leaf = owner("leaf", "Stop here.");
	const request = owner("ask", "Please analyze the traffic report for the last quarter.");
	const interval = { previousLeafId: "leaf", runsSinceDigest: 0 };
	expectOutcome(run([request], { runsSinceDigest: 0 }), "trigger", "owner-request");
	expectOutcome(run([leaf, request], interval), "skip", "interval-throttled");
	expectOutcome(run([leaf, request], { previousLeafId: "leaf" }), "trigger", "owner-request");
	expectOutcome(run([request], { previousLeafId: "other-branch" }), "trigger", "owner-request");
	expectOutcome(run([leaf, owner("ack", "ok")], interval), "skip", "owner-ack");
	expectOutcome(run([leaf, wakeup], interval), "skip", "no-material-change");
	expectOutcome(
		run([delegation("leaf", "Parent task"), owner("parent", "Stop.")], interval),
		"skip",
		"no-material-change",
	);
});

await test("unmatched mutation calls are not committed files or progress", () => {
	for (const tool of ["write", "edit"]) {
		const pending = call("pending", tool, { path: "unwritten.ts" });
		const incomplete = [pending, assistant("cancel", "Interrupted", "aborted")];
		assert.deepEqual(collectObservedArtifacts(incomplete, {}).changedFiles, []);
		const next = run([...incomplete, assistant("done", "Resumed")]);
		assert.deepEqual(next.changedFiles, []);
		expectOutcome(next, "skip", "no-material-change");
		const committed = run([pending, result("pending", tool)]);
		assert.deepEqual(committed.changedFiles, ["unwritten.ts"]);
		expectOutcome(committed, "trigger", "work-progressed");
	}
});

await test("background edits and note receipts advance work only when enabled and due", () => {
	const entries = [
		assistant("leaf", "Prior response"),
		wakeup,
		call("e", "edit", { path: "code.ts" }),
		result("e", "edit"),
	];
	const progress = run(entries, { previousLeafId: "leaf" });
	expectOutcome(progress, "trigger", "work-progressed");
	assert.deepEqual(progress.changedFiles, ["code.ts"]);
	assert.equal(progress.latestOwnerText, undefined);
	assert.equal(progress.latestAssistantText, undefined);
	expectOutcome(
		run(entries, { previousLeafId: "leaf", runsSinceDigest: 0 }),
		"skip",
		"interval-throttled",
	);
	expectOutcome(run(entries, { runsSinceDigest: 0 }), "trigger", "work-progressed");
	expectOutcome(run(entries, { updateOnFileChanges: false }), "skip", "no-material-change");
	expectOutcome(run(entries, { previousLeafId: "result-e" }), "skip", "no-material-change");
	const note = {
		type: "message",
		id: "note",
		message: {
			role: "toolResult",
			toolName: "notes",
			toolCallId: "n",
			content: noteWriteReceipt("progress.md"),
		},
	};
	const ack = [owner("ack", "OK"), note];
	expectOutcome(run(ack), "trigger", "work-progressed");
	assert.deepEqual(run(ack).touchedNotes, ["progress.md"]);
	expectOutcome(run(ack, { previousLeafId: "note" }), "skip", "no-material-change");
	expectOutcome(
		run([assistant("leaf", "Ready."), ...ack], { previousLeafId: "leaf", runsSinceDigest: 0 }),
		"skip",
		"owner-ack",
	);
});

await test("forced refresh uses the whole branch despite an aborted or errored follow-up", () => {
	for (const stop of ["aborted", "error"]) {
		const entries = [
			owner("root", "Build the report."),
			assistant("done", "Drafted the report.", "length"),
			owner("next", "Actually, use sales data."),
			assistant("failed", "Discard this.", stop),
		];
		expectOutcome(run(entries), "skip", "aborted-run");
		const forced = run(entries, { force: true, aborted: true, previousLeafId: "next" });
		expectOutcome(forced, "trigger", "owner-request");
		assert.equal(forced.latestOwnerText, "Actually, use sales data.");
		assert.equal(forced.latestAssistantText, "Drafted the report.");
	}
});

await test("assistant failures beat owner corrections; only completed visible prose reaches the digest", () => {
	const correction = owner("stop", "Stop!");
	const failed = assistant("error", "No response", "error");
	expectOutcome(run([correction, failed, wakeup]), "skip", "aborted-run");
	expectOutcome(run([correction, assistant("bad", "", "aborted")]), "skip", "aborted-run");
	expectOutcome(run([correction], { aborted: true }), "skip", "aborted-run");
	const success = assistant("done", [
		{ type: "thinking", thinking: "hidden" },
		{ type: "text", text: `Start${"x".repeat(2_000)}end` },
		{ type: "toolCall", name: "read", arguments: { path: "hidden" } },
	]);
	const actual = run([correction, failed, success]);
	expectOutcome(actual, "trigger", "owner-correction");
	assert.equal(actual.latestAssistantText, `Start${"x".repeat(2_000)}end`);
});
