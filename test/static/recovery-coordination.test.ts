import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryLike, ProjectedEntry } from "../../src/core-contracts.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { supersededCoordinationMap } from "../../src/recovery-coordination.ts";

function projectEntries(
	entries: readonly EntryLike[],
	omittedIds: ReadonlySet<string> = new Set(),
): ProjectedEntry[] {
	return entries.flatMap((sourceEntry): ProjectedEntry[] => {
		if (sourceEntry.id !== undefined && omittedIds.has(sourceEntry.id)) {
			return [{ sourceEntry, messages: [] }];
		}
		if (sourceEntry.type === "message" && sourceEntry.message !== undefined) {
			return [{ sourceEntry, messages: [sourceEntry.message] }];
		}
		if (sourceEntry.type === "custom_message") {
			return [
				{
					sourceEntry,
					messages: [
						{
							role: "custom",
							customType: sourceEntry.customType,
							content: sourceEntry.content,
							details: sourceEntry.details,
						},
					],
				},
			];
		}
		return [];
	});
}

function ownerEntry(id: string, text: string): EntryLike {
	return {
		type: "message",
		id,
		timestamp: "2026-11-16T10:00:00Z",
		message: { role: "user", content: text },
	};
}

function toolPair(
	callEntryId: string,
	resultEntryId: string,
	callId: string,
	toolName: string,
	args: Readonly<Record<string, unknown>>,
	result: {
		readonly details?: unknown;
		readonly content?: string;
		readonly isError?: boolean;
		readonly namespace?: string;
	},
): EntryLike[] {
	return [
		{
			type: "message",
			id: callEntryId,
			timestamp: "2026-11-16T10:01:00Z",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: callId,
						name: toolName,
						namespace: result.namespace,
						arguments: args,
					},
				],
			},
		},
		{
			type: "message",
			id: resultEntryId,
			timestamp: "2026-11-16T10:01:01Z",
			message: {
				role: "toolResult",
				toolName,
				namespace: result.namespace,
				toolCallId: callId,
				isError: result.isError === true,
				content: result.content ?? JSON.stringify(result.details ?? {}),
				details: result.details,
			},
		},
	];
}

function bgCompleteEntry(
	id: string,
	jobs: readonly {
		readonly id: string;
		readonly status: string;
		readonly exitCode?: number;
		readonly commandPreview?: string;
		readonly tail?: string;
	}[],
	options?: {
		readonly details?: unknown;
		readonly hasCustomDetails?: boolean;
	},
): EntryLike {
	const blocks = jobs.map((job) => {
		const summary = JSON.stringify({
			id: job.id,
			status: job.status,
			exitCode: job.exitCode ?? (job.status === "succeeded" ? 0 : 1),
			commandPreview: job.commandPreview ?? "",
		});
		return job.tail === undefined ? summary : `${summary}\nOutput tail:\n${job.tail}`;
	});
	return {
		type: "custom_message",
		id,
		timestamp: "2026-11-16T10:02:00Z",
		customType: "background-command-complete",
		display: true,
		details:
			options?.hasCustomDetails === true
				? options.details
				: {
						jobIds: jobs.map((job) => job.id),
						jobs: jobs.map(({ id: jobId, status }) => ({ id: jobId, status })),
					},
		content: `Background commands finished:\n${blocks.join("\n\n")}`,
	};
}

function customEntry(
	id: string,
	customType: string,
	content: string,
	details?: unknown,
): EntryLike {
	return {
		type: "custom_message",
		id,
		timestamp: "2026-11-16T10:02:00Z",
		customType,
		display: true,
		content,
		details,
	};
}

await test("hidden coordination notices cannot supersede visible failures", () => {
	const failed = bgCompleteEntry("failed", [{ id: "job", status: "failed" }]);
	const hidden = {
		...bgCompleteEntry("hidden", [{ id: "job", status: "succeeded" }]),
		display: false,
	};
	const escalated = customEntry("escalated", "agent-escalation", "Failed run.", { id: "run" });
	const hiddenCompletion = {
		...customEntry("finished", "agent-completion", "Finished.", { id: "run" }),
		display: false,
	};
	const entries = [failed, hidden, escalated, hiddenCompletion];
	assert.equal(
		supersededCoordinationMap(entries, projectEntries(entries), {
			retained: new Set(),
		}).size,
		0,
	);
});

await test("coordination matching uses the admitted arguments of the tool result", () => {
	const failed = bgCompleteEntry("failed", [{ id: "job", status: "failed" }]);
	const entries = [
		failed,
		{
			type: "message",
			id: "call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "check",
						name: "background_command",
						arguments: { action: "status" },
						executionArguments: { action: "status", id: "job" },
					},
				],
			},
		},
		{
			type: "message",
			id: "result",
			message: {
				role: "toolResult",
				toolCallId: "check",
				toolName: "background_command",
				details: { status: "succeeded", id: "job" },
			},
		},
	];
	assert.deepEqual(
		supersededCoordinationMap(entries, projectEntries(entries), {
			retained: new Set(),
		}).get("failed"),
		{ byEntryId: "result", inRetainedTail: false },
	);
});

await test("an assistant context edit disqualifies removed calls but keeps surviving calls", () => {
	const removed = {
		type: "toolCall",
		id: "a",
		name: "background_command",
		arguments: { action: "status", id: "a" },
	};
	const surviving = { ...removed, id: "b", arguments: { action: "status", id: "b" } };
	const entries = [
		bgCompleteEntry("failed-a", [{ id: "a", status: "failed" }]),
		bgCompleteEntry("failed-b", [{ id: "b", status: "failed" }]),
		{
			type: "message",
			id: "call",
			message: { role: "assistant", content: [removed, surviving] },
		},
		...["a", "b"].map((id) => ({
			type: "message",
			id: `result-${id}`,
			message: {
				role: "toolResult",
				toolCallId: id,
				toolName: "background_command",
				details: { action: "status", id, status: "succeeded" },
			},
		})),
		{
			type: "context_edit",
			id: "edit",
			targetId: "call",
			replacement: { content: [surviving] },
		},
	];
	assert.deepEqual(
		[
			...supersededCoordinationMap(entries, projectEntries(entries), {
				retained: new Set(),
			}),
		],
		[["failed-b", { byEntryId: "result-b", inRetainedTail: false }]],
	);
});

await test("background-command-complete is superseded by later notice or targeted single-job status/cancel for the same structured job ID", () => {
	const entries: EntryLike[] = [
		ownerEntry("u1", "Track background jobs."),
		bgCompleteEntry(
			"bg-unknown",
			[{ id: "j1", status: "unknown", tail: "STALE_UNKNOWN_BODY" }],
			{ hasCustomDetails: true, details: { jobIds: ["j1"] } },
		),
		bgCompleteEntry("bg-resolved", [{ id: "j1", status: "succeeded" }], {
			hasCustomDetails: true,
			details: { jobs: [{ id: "j1", status: "succeeded" }] },
		}),
		bgCompleteEntry("bg-status-target", [
			{ id: "j2", status: "failed", tail: "STALE_STATUS_BODY" },
		]),
		...toolPair(
			"status-call",
			"status-res",
			"c2",
			"background_command",
			{ action: "status", id: "j2" },
			{ details: { id: "j2", status: "failed", exitCode: 1 } },
		),
		bgCompleteEntry("bg-cancel-target", [
			{ id: "j3", status: "timed_out", tail: "STALE_CANCEL_BODY" },
		]),
		...toolPair(
			"cancel-call",
			"cancel-res",
			"c3",
			"background_command",
			{ action: "cancel", id: "j3" },
			{ details: { id: "j3", status: "cancelled" } },
		),
	];
	const retained = new Set(["bg-resolved", "cancel-res"]);
	const projected = projectEntries(entries);
	const map = supersededCoordinationMap(entries, projected, { retained });
	assert.deepEqual(map.get("bg-unknown"), { byEntryId: "bg-resolved", inRetainedTail: true });
	assert.equal(map.get("bg-resolved"), undefined);
	assert.deepEqual(map.get("bg-status-target"), {
		byEntryId: "status-res",
		inRetainedTail: false,
	});
	assert.deepEqual(map.get("bg-cancel-target"), {
		byEntryId: "cancel-res",
		inRetainedTail: true,
	});

	const handoff = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: retained,
	}).handoff;
	assert.match(
		handoff,
		/\[visible background-command-complete coordination input \(not direct owner input\); superseded by entry bg-resolved in retained tail \| 2026-11-16T10:02:00Z \| entry bg-unknown\]/,
	);
	assert.match(
		handoff,
		/\[visible background-command-complete coordination input \(not direct owner input\); superseded by later entry status-res \| 2026-11-16T10:02:00Z \| entry bg-status-target\]/,
	);
	assert.match(
		handoff,
		/\[visible background-command-complete coordination input \(not direct owner input\); superseded by entry cancel-res in retained tail \| 2026-11-16T10:02:00Z \| entry bg-cancel-target\]/,
	);
	assert.doesNotMatch(handoff, /STALE_UNKNOWN_BODY|STALE_STATUS_BODY|STALE_CANCEL_BODY/);
});

await test("list-form background_command status never supersedes a failed notice while targeted single-job status or cancel does", () => {
	const base: EntryLike[] = [
		ownerEntry("u1", "Run the full test suite."),
		bgCompleteEntry("bg-fail", [
			{
				id: "j1",
				status: "failed",
				exitCode: 1,
				commandPreview: "npm test",
				tail: "FAIL_UNIT_REGRESSION_J1",
			},
		]),
		...toolPair(
			"list-status-call",
			"list-status-res",
			"c-list",
			"background_command",
			{ action: "status" },
			{ details: { jobs: [{ id: "j1", status: "failed" }], total: 1 } },
		),
	];
	const baseProjected = projectEntries(base);
	assert.equal(
		supersededCoordinationMap(base, baseProjected, { retained: new Set() }).get("bg-fail"),
		undefined,
	);
	const unSupersededHandoff = buildAutoRecovery(base, baseProjected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["list-status-call", "list-status-res"]),
	}).handoff;
	assert.match(unSupersededHandoff, /FAIL_UNIT_REGRESSION_J1/);
	assert.doesNotMatch(unSupersededHandoff, /superseded by/);

	const withSingleStatus: EntryLike[] = [
		...base,
		...toolPair(
			"single-status-call",
			"single-status-res",
			"c-single",
			"background_command",
			{ action: "status", id: "j1" },
			{ details: { id: "j1", status: "failed" } },
		),
	];
	const singleProjected = projectEntries(withSingleStatus);
	assert.deepEqual(
		supersededCoordinationMap(withSingleStatus, singleProjected, {
			retained: new Set(["single-status-res"]),
		}).get("bg-fail"),
		{ byEntryId: "single-status-res", inRetainedTail: true },
	);
	const supersededHandoff = buildAutoRecovery(withSingleStatus, singleProjected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["single-status-call", "single-status-res"]),
	}).handoff;
	assert.doesNotMatch(supersededHandoff, /FAIL_UNIT_REGRESSION_J1/);
	assert.match(
		supersededHandoff,
		/Other current-window inputs, oldest first \(recover with history read\):\n\[visible background-command-complete coordination input \(not direct owner input\); superseded by entry single-status-res in retained tail \| 2026-11-16T10:02:00Z \| entry bg-fail\]/,
	);

	const withCancel: EntryLike[] = [
		...base,
		...toolPair(
			"single-cancel-call",
			"single-cancel-res",
			"c-cancel",
			"background_command",
			{ action: "cancel", id: "j1" },
			{ details: { id: "j1", status: "cancelled" } },
		),
	];
	assert.deepEqual(
		supersededCoordinationMap(withCancel, projectEntries(withCancel), {
			retained: new Set(),
		}).get("bg-fail"),
		{ byEntryId: "single-cancel-res", inRetainedTail: false },
	);
});

await test("multi-job background batch is superseded only when every structured job ID in the batch is superseded", () => {
	const base: EntryLike[] = [
		ownerEntry("u1", "Check two background jobs."),
		bgCompleteEntry("bg-batch", [
			{ id: "j1", status: "failed", tail: "FAIL_J1" },
			{ id: "j2", status: "failed", tail: "FAIL_J2" },
		]),
		...toolPair(
			"s1-call",
			"s1-res",
			"c1",
			"background_command",
			{ action: "status", id: "j1" },
			{ details: { id: "j1", status: "failed" } },
		),
	];
	assert.equal(
		supersededCoordinationMap(base, projectEntries(base), { retained: new Set() }).get(
			"bg-batch",
		),
		undefined,
	);

	const complete: EntryLike[] = [
		...base,
		...toolPair(
			"s2-call",
			"s2-res",
			"c2",
			"background_command",
			{ action: "cancel", id: "j2" },
			{ details: { id: "j2", status: "cancelled" } },
		),
	];
	assert.deepEqual(
		supersededCoordinationMap(complete, projectEntries(complete), {
			retained: new Set(["s2-res"]),
		}).get("bg-batch"),
		{ byEntryId: "s2-res", inRetainedTail: true },
	);
});

await test("text and command scraping are never used for background supersession", () => {
	const entries: EntryLike[] = [
		ownerEntry("u1", "Verify no guessing."),
		// Notice missing structured IDs: content mentions j-missing, but details has no IDs.
		bgCompleteEntry("bg-unstructured", [{ id: "j-missing", status: "failed" }], {
			hasCustomDetails: true,
			details: {},
		}),
		...toolPair(
			"status-missing-call",
			"status-missing-res",
			"cm1",
			"background_command",
			{ action: "status", id: "j-missing" },
			{ details: { id: "j-missing", status: "failed" } },
		),
		// Notice with structured ID, followed by tool result with JSON text only (no structured details).
		bgCompleteEntry("bg-text-only-status", [{ id: "j-text", status: "failed" }]),
		...toolPair(
			"text-status-call",
			"text-status-res",
			"ct1",
			"background_command",
			{ action: "status", id: "j-text" },
			{ content: JSON.stringify({ id: "j-text", status: "failed" }) },
		),
		// Different job IDs for identical commands (including watch-pr and same start cwd/command) never supersede.
		...toolPair(
			"start-1-call",
			"start-1-res",
			"cs1",
			"background_command",
			{ action: "start", command: "node watch-pr.mjs https://github.com/o/r/pull/42" },
			{
				details: {
					id: "j-pr-1",
					status: "starting",
					command: "node watch-pr.mjs https://github.com/o/r/pull/42",
					cwd: "/repo",
				},
			},
		),
		bgCompleteEntry("bg-pr-1", [
			{
				id: "j-pr-1",
				status: "failed",
				commandPreview: "node watch-pr.mjs https://github.com/o/r/pull/42",
				tail: "pr: https://github.com/o/r/pull/42",
			},
		]),
		...toolPair(
			"start-2-call",
			"start-2-res",
			"cs2",
			"background_command",
			{ action: "start", command: "node watch-pr.mjs https://github.com/o/r/pull/42" },
			{
				details: {
					id: "j-pr-2",
					status: "starting",
					command: "node watch-pr.mjs https://github.com/o/r/pull/42",
					cwd: "/repo",
				},
			},
		),
		bgCompleteEntry("bg-pr-2", [
			{
				id: "j-pr-2",
				status: "succeeded",
				commandPreview: "node watch-pr.mjs https://github.com/o/r/pull/42",
			},
		]),
	];
	const map = supersededCoordinationMap(entries, projectEntries(entries), {
		retained: new Set(),
	});
	assert.equal(map.size, 0);
});

function childReport(id: string, owner = "main"): EntryLike {
	return customEntry(`notice-${id}`, "agent-completion", "REPORT_BODY", {
		reportVersion: 1,
		owner,
		id,
		completed: true,
		name: "test\nlane",
		result: { status: "failed" },
	});
}

function handled(entryId: string, ids: string[], owner = "main"): EntryLike {
	return {
		type: "custom",
		customType: "agent-results-handled",
		id: entryId,
		data: { owner, ids },
	};
}

const reportOptions = { ownerQuestionRegistered: false, sessionId: "main" };

await test("outstanding child reports use only earlier visible receipts and exact branch markers", () => {
	const branch = [
		ownerEntry("owner", "Check the build."),
		handled("early", ["run-long"]),
		childReport("run-long"),
		childReport("foreign", "other"),
		childReport("removed"),
		childReport("edited"),
		childReport("omitted"),
		{ ...childReport("hidden"), display: false },
		{ type: "context_edit", id: "remove", targetId: "notice-removed", replacement: null },
		{
			type: "context_edit",
			id: "edit",
			targetId: "notice-edited",
			replacement: { content: "REPLACED_BODY" },
		},
		handled("other-owner", ["run-long"], "other"),
		handled("prefix", ["run"]),
		...["inspect", "list", "continue"].flatMap((action) =>
			toolPair(
				`${action}-call`,
				`${action}-result`,
				action,
				"agent_runs",
				{ action, id: "run-long" },
				{ content: "Queued." },
			),
		),
	];
	const recovery = (entries: EntryLike[]) =>
		buildAutoRecovery(
			entries,
			projectEntries(entries, new Set(["notice-omitted"])),
			20_000,
			reportOptions,
		).handoff;
	const before = recovery(branch);
	assert.match(before, /run-long.*failed.*test lane/u);
	assert.match(before, /edited.*failed/u);
	assert.doesNotMatch(
		before,
		/foreign|removed|hidden|omitted.*failed|REPORT_BODY|REPLACED_BODY/u,
	);
	const after = recovery([...branch, handled("complete", ["run-long", "edited"])]);
	assert.doesNotMatch(after, /run-long.*failed|edited.*failed|REPORT_BODY|REPLACED_BODY/u);
	assert.equal(recovery(branch), before);
});

await test("outstanding child reports return once a retained notice leaves the tail and stop at resets", () => {
	const entries = [
		ownerEntry("owner", "Check the release."),
		customEntry("notice", "agent-completion", "REPORT_BODY", {
			reportVersion: 1,
			owner: "main",
			id: "run-id",
			completed: true,
			status: "interrupted",
		}),
	];
	const kept = buildAutoRecovery(entries, projectEntries(entries), 20_000, {
		...reportOptions,
		retainedEntryIds: new Set(["notice"]),
	}).handoff;
	assert.doesNotMatch(kept, /run-id|REPORT_BODY/u);
	const boundary = {
		type: "compaction",
		id: "boundary",
		firstKeptEntryId: "notice",
		summary: kept,
	};
	const active = [...entries, { ...boundary, details: { posthorse: 1, reason: "rollover" } }];
	const rolled = buildAutoRecovery(
		active,
		projectEntries(active.slice(1)),
		20_000,
		reportOptions,
	).handoff;
	assert.match(rolled, /run-id.*interrupted/u);
	assert.doesNotMatch(rolled, /REPORT_BODY/u);
	for (const details of [undefined, { posthorse: 1, reason: "explicit" }]) {
		const reset = { type: "compaction", id: "reset", summary: "Start fresh.", details };
		assert.doesNotMatch(
			buildAutoRecovery([...active, reset], [], 20_000, reportOptions).handoff,
			/run-id|REPORT_BODY/u,
		);
	}
});

await test("outstanding child reports can replace just the heading at an exact-fit boundary", () => {
	const branch = [
		ownerEntry(
			"first",
			"Review the failing integration tests and identify which changes caused the regression before editing the migration script.",
		),
		childReport("earlier"),
		ownerEntry(
			"latest",
			"Keep the public interface intact, run the affected tests, and report any remaining failures with examples from the build log.",
		),
		...toolPair("call", "result", "test", "bash", { command: "test" }, { content: "Done." }),
	];
	const projected = projectEntries(branch);
	const options = { ...reportOptions, retainedEntryIds: new Set(["call", "result"]) };
	const limit = 1_000;
	const ordinary = buildAutoRecovery(branch, projected, limit, {
		...options,
		sessionId: "other",
	}).handoff;
	assert.match(ordinary, /Selected tasks and coordination inputs \(chronological\):/u);
	const summary = buildAutoRecovery(branch, projected, limit, options).handoff;
	assert.ok(summary.length <= limit);
	assert.equal(
		summary,
		ordinary.replace(
			"Selected tasks and coordination inputs (chronological):",
			'Child reports: agent_runs({action:"unhandled"})',
		),
	);
});

await test("outstanding child reports reserve a bounded pointer before expandable previews and optional evidence", () => {
	const branch = [
		ownerEntry("start", "First request."),
		...Array.from({ length: 100 }, (_, i) => childReport(`child-${i}`)),
		...Array.from({ length: 10 }, (_, i) => ownerEntry(`middle-${i}`, "x".repeat(5_000))),
		ownerEntry("end", "Last instruction."),
	];
	for (const limit of [1_000, 2_000, 20_000]) {
		const summary = buildAutoRecovery(
			branch,
			projectEntries(branch),
			limit,
			reportOptions,
		).handoff;
		assert.ok(summary.length <= limit);
		assert.match(summary, /agent_runs.*unhandled/u);
		assert.doesNotMatch(summary, /REPORT_BODY/u);
		if (limit > 1_000) {
			assert.match(summary, /First request\.[\s\S]*Last instruction\./u);
			assert.match(summary, /inspect.*handled/u);
			assert.match(summary, /child-\d+.*failed/u);
		}
	}
	const legacy = [
		customEntry("legacy", "agent-completion", "LEGACY_BODY", {
			owner: "main",
			id: "old",
			completed: true,
		}),
	];
	const previous = buildAutoRecovery(legacy, projectEntries(legacy), 20_000, {
		ownerQuestionRegistered: false,
	}).handoff;
	assert.match(previous, /LEGACY_BODY/u);
	assert.equal(
		buildAutoRecovery(legacy, projectEntries(legacy), 20_000, reportOptions).handoff,
		previous,
	);
});

await test("agent-escalation and agent-completion follow exact supersession rules", () => {
	const entries: EntryLike[] = [
		ownerEntry("u1", "Coordinate subagents."),
		customEntry("esc-1", "agent-escalation", "Paused run-1", { id: "run-1" }),
		customEntry("esc-2", "agent-escalation", "Paused run-2", { id: "run-2" }),
		customEntry("esc-3", "agent-escalation", "Paused run-3", { id: "run-3" }),
		customEntry("esc-4", "agent-escalation", "Paused run-4", { id: "run-4" }),
		customEntry("esc-no-id", "agent-escalation", "Missing id", {}),
		customEntry("comp-1", "agent-completion", "Done run-1", { id: "run-1" }),
		customEntry("comp-5", "agent-completion", "Done run-5", { id: "run-5" }),
		customEntry("comp-6", "agent-completion", "Done run-6", { id: "run-6" }),
		customEntry("comp-7", "agent-completion", "Done run-7", { id: "run-7" }),
		// run-2 superseded by later escalation; run-3 by review(approved); run-4 by stop.
		customEntry("esc-2b", "agent-escalation", "Paused run-2 again", { id: "run-2" }),
		...toolPair(
			"rev3-call",
			"rev3-res",
			"r3",
			"agent_runs",
			{ action: "review", id: "run-3", verdict: "approved", summary: "ok" },
			{ content: "Approved" },
		),
		...toolPair(
			"stop4-call",
			"stop4-res",
			"r4",
			"agent_runs",
			{ action: "stop", id: "run-4" },
			{ content: "Stopped" },
		),
		// run-1 completion superseded by continue; run-5 by review(changes_requested).
		...toolPair(
			"cont1-call",
			"cont1-res",
			"r1",
			"agent_runs",
			{ action: "continue", id: "run-1", prompt: "Fix tests" },
			{ content: "Continued" },
		),
		...toolPair(
			"rev5-call",
			"rev5-res",
			"r5",
			"agent_runs",
			{ action: "review", id: "run-5", verdict: "changes_requested", summary: "Fix" },
			{ content: "Requested changes" },
		),
		// Negative checks: approved review and stop do NOT supersede agent-completion; inspect does NOT supersede escalation.
		...toolPair(
			"rev6-call",
			"rev6-res",
			"r6",
			"agent_runs",
			{ action: "review", id: "run-6", verdict: "approved", summary: "LGTM" },
			{ content: "Approved" },
		),
		...toolPair(
			"stop7-call",
			"stop7-res",
			"r7",
			"agent_runs",
			{ action: "stop", id: "run-7" },
			{ content: "Stopped" },
		),
		...toolPair(
			"insp2-call",
			"insp2-res",
			"r2i",
			"agent_runs",
			{ action: "inspect", id: "run-2" },
			{ content: "Inspected" },
		),
	];
	const map = supersededCoordinationMap(entries, projectEntries(entries), {
		retained: new Set(["rev5-res"]),
	});
	// esc-1 is superseded by both comp-1 and cont1-res; latest wins (cont1-res).
	assert.deepEqual(map.get("esc-1"), { byEntryId: "cont1-res", inRetainedTail: false });
	assert.deepEqual(map.get("esc-2"), { byEntryId: "esc-2b", inRetainedTail: false });
	assert.equal(map.get("esc-2b"), undefined);
	assert.deepEqual(map.get("esc-3"), { byEntryId: "rev3-res", inRetainedTail: false });
	assert.deepEqual(map.get("esc-4"), { byEntryId: "stop4-res", inRetainedTail: false });
	assert.equal(map.get("esc-no-id"), undefined);
	assert.deepEqual(map.get("comp-1"), { byEntryId: "cont1-res", inRetainedTail: false });
	assert.deepEqual(map.get("comp-5"), { byEntryId: "rev5-res", inRetainedTail: true });
	assert.equal(map.get("comp-6"), undefined);
	assert.equal(map.get("comp-7"), undefined);
});

await test("guards reject errors, non-terminal statuses, namespaced tools, omitted entries, and non-coordination types", () => {
	const entries: EntryLike[] = [
		ownerEntry("u1", "Check guards."),
		bgCompleteEntry("bg-j1", [{ id: "j1", status: "failed" }]),
		// Error status for j1 must NOT supersede.
		...toolPair(
			"err-status-call",
			"err-status-res",
			"es1",
			"background_command",
			{ action: "status", id: "j1" },
			{ isError: true, details: { id: "j1", status: "failed" } },
		),
		// Non-terminal status for j1 must NOT supersede.
		...toolPair(
			"run-status-call",
			"run-status-res",
			"rs1",
			"background_command",
			{ action: "status", id: "j1" },
			{ details: { id: "j1", status: "running" } },
		),
		// Namespaced background_command must NOT supersede.
		...toolPair(
			"ns-status-call",
			"ns-status-res",
			"ns1",
			"background_command",
			{ action: "status", id: "j1" },
			{ namespace: "other", details: { id: "j1", status: "failed" } },
		),
		// Omitted via projection must NOT supersede.
		bgCompleteEntry("bg-j1-omitted", [{ id: "j1", status: "succeeded" }]),
		// Omitted via context_edit (replacement: null) must NOT supersede.
		...toolPair(
			"edit-omit-call",
			"edit-omit-res",
			"eo1",
			"background_command",
			{ action: "status", id: "j1" },
			{ details: { id: "j1", status: "failed" } },
		),
		{
			type: "context_edit",
			id: "omit-edit-1",
			targetId: "edit-omit-res",
			replacement: null,
		},
		// Agent escalation with error agent_runs or omitted assistant call must NOT supersede.
		customEntry("esc-err", "agent-escalation", "Paused", { id: "run-err" }),
		...toolPair(
			"err-run-call",
			"err-run-res",
			"er1",
			"agent_runs",
			{ action: "continue", id: "run-err", prompt: "Retry" },
			{ isError: true, content: "Run not found" },
		),
		...toolPair(
			"omitted-run-call",
			"omitted-run-res",
			"or1",
			"agent_runs",
			{ action: "continue", id: "run-err", prompt: "Retry" },
			{ content: "Continued" },
		),
		// Never-superseded customTypes.
		customEntry("ic-1", "intercom_message", "Hello", { id: "same" }),
		customEntry("ic-2", "intercom_message", "Hello again", { id: "same" }),
		customEntry("cm-1", "codemode-background", "Done 1", { id: "same" }),
		customEntry("cm-2", "codemode-background", "Done 2", { id: "same" }),
		customEntry("unk-1", "custom-alert", "Alert 1", { id: "same" }),
		customEntry("unk-2", "custom-alert", "Alert 2", { id: "same" }),
	];
	const projected = projectEntries(entries, new Set(["bg-j1-omitted", "omitted-run-call"]));
	const map = supersededCoordinationMap(entries, projected, { retained: new Set() });
	assert.equal(map.size, 0);
});

await test("context-edited replacements use replacement entry IDs for both superseded and superseder entries", () => {
	const entries: EntryLike[] = [
		ownerEntry("u1", "Handle edited notice."),
		bgCompleteEntry("bg-orig", [{ id: "j1", status: "failed", tail: "ORIG_FAIL" }]),
		{
			type: "context_edit",
			id: "bg-edit",
			targetId: "bg-orig",
			replacement: { content: "EDITED_FAIL" },
		},
		...toolPair(
			"status-call",
			"status-orig",
			"c1",
			"background_command",
			{ action: "status", id: "j1" },
			{ details: { id: "j1", status: "failed" } },
		),
		{
			type: "context_edit",
			id: "status-edit",
			targetId: "status-orig",
			replacement: { content: "EDITED_STATUS" },
		},
	];
	const map = supersededCoordinationMap(entries, projectEntries(entries), {
		retained: new Set(["status-orig"]),
	});
	assert.deepEqual(map.get("bg-edit"), { byEntryId: "status-edit", inRetainedTail: true });
	assert.equal(map.get("bg-orig"), undefined);
});

await test("anchors promotes still-active earlier failure to fixed when later coordination event is superseded", () => {
	const entries: EntryLike[] = [
		ownerEntry("u1", "Ship PR 1 and PR 2."),
		bgCompleteEntry("bg-active-failure", [
			{
				id: "j-active",
				status: "failed",
				exitCode: 4,
				tail: "ACTIVE_FAILURE_J1",
			},
		]),
		bgCompleteEntry("bg-stale-failure", [
			{
				id: "j-stale",
				status: "failed",
				exitCode: 3,
				tail: "STALE_FAILURE_J2",
			},
		]),
		...toolPair(
			"status-call",
			"status-res",
			"c-stale",
			"background_command",
			{ action: "status", id: "j-stale" },
			{ details: { id: "j-stale", status: "failed", exitCode: 3 } },
		),
	];
	const handoff = buildAutoRecovery(entries, projectEntries(entries), 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["status-call", "status-res"]),
	}).handoff;
	// Active earlier failure is promoted to fixed (full body quoted); stale later failure is demoted to others.
	assert.match(handoff, /ACTIVE_FAILURE_J1/);
	assert.doesNotMatch(handoff, /STALE_FAILURE_J2/);
	assert.match(
		handoff,
		/Other current-window inputs, oldest first \(recover with history read\):\n\[visible background-command-complete coordination input \(not direct owner input\); superseded by entry status-res in retained tail \| 2026-11-16T10:02:00Z \| entry bg-stale-failure\]/,
	);
});

function codemodePair(
	callEntryId: string,
	resultEntryId: string,
	callId: string,
	nestedCalls: {
		readonly calls: readonly Record<string, unknown>[];
		readonly complete: boolean;
	},
	options?: { readonly isError?: boolean; readonly namespace?: string },
): EntryLike[] {
	return [
		{
			type: "message",
			id: callEntryId,
			timestamp: "2026-11-16T10:03:00Z",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: callId,
						name: "codemode",
						namespace: options?.namespace,
						arguments: { code: "// orchestrated coordination" },
					},
				],
			},
		},
		{
			type: "message",
			id: resultEntryId,
			timestamp: "2026-11-16T10:03:01Z",
			message: {
				role: "toolResult",
				toolName: "codemode",
				namespace: options?.namespace,
				toolCallId: callId,
				isError: options?.isError === true,
				content: "ok",
				nestedCalls,
			},
		},
	];
}

await test("nested coordination uses terminal results and the admitted argument shape", () => {
	const failed = bgCompleteEntry("failed", [{ id: "job", status: "failed" }]);
	const status = { action: "status", id: "job" };
	const call = { name: "background_command", arguments: status, status: "ok" };
	const terminal = { status: "succeeded", id: "job" };
	for (const [nested, wins] of [
		[{ name: call.name, input: status, result: terminal }, true],
		[
			{
				...call,
				arguments: { action: "status" },
				executionArguments: JSON.stringify(status),
				result: { details: terminal },
			},
			true,
		],
		[{ name: call.name, args: JSON.stringify(status), details: terminal }, true],
		[{ ...call, details: { ...terminal, status: "running" } }, false],
		[{ ...call, details: { jobs: [terminal] } }, false],
		[{ ...call, result: { ...terminal, id: "other" } }, false],
		[{ ...call, error: "not received" }, false],
	] as const) {
		const [launch, result] = codemodePair("launch", "receipt", "run", {
			calls: [nested],
			complete: true,
		});
		assert.ok(launch?.message && result?.message);
		for (const details of [{ calls: [nested] }, { nestedCalls: { calls: [nested] } }]) {
			const entries: EntryLike[] = [
				failed,
				launch,
				{ ...result, message: { ...result.message, nestedCalls: undefined, details } },
			];
			assert.equal(
				supersededCoordinationMap(entries, projectEntries(entries), {
					retained: new Set(),
				}).has("failed"),
				wins,
			);
		}
	}
});

await test("only a current local launch can give a background completion precedence", () => {
	const failed = bgCompleteEntry("failed", [{ id: "job", status: "failed" }]);
	const status = { action: "status", id: "job" };
	const namespaced = codemodePair(
		"foreign",
		"unused",
		"run",
		{ calls: [], complete: true },
		{ namespace: "mcp" },
	)[0];
	assert.ok(namespaced);
	const completion = customEntry("done", "codemode-background", "OK", {
		runId: "run",
		nestedCalls: { calls: [{ name: "background_command", arguments: status, status: "ok" }] },
	});
	const catalog = (entries: EntryLike[], omitted?: ReadonlySet<string>) =>
		supersededCoordinationMap(entries, projectEntries(entries, omitted), {
			retained: new Set(),
		});
	assert.equal(catalog([failed, namespaced, completion]).size, 0);
	const [local, receipt] = toolPair(
		"local",
		"local-result",
		"run",
		"background_command",
		status,
		{
			details: { ...status, status: "succeeded" },
		},
	);
	assert.ok(local && receipt?.message);
	assert.equal(catalog([failed, local, completion], new Set(["local"])).size, 0);
	const orphan = { ...receipt, message: { ...receipt.message, toolCallId: undefined } };
	assert.equal(catalog([failed, orphan]).size, 0);
	const cut = { type: "compaction", id: "cp", firstKeptEntryId: "cp" };
	assert.equal(
		catalog([namespaced, cut, failed, local, receipt]).get("failed")?.byEntryId,
		"local-result",
	);
});

await test("agent_runs respects exact IDs and unique prefixes of at least eight hex digits", () => {
	const entries: EntryLike[] = [
		customEntry("hyphen", "agent-completion", "Still active", { id: "run-1" }),
		customEntry("plain", "agent-completion", "Continued", { id: "run1" }),
		customEntry("longer", "agent-completion", "Still active", { id: "run-2" }),
		customEntry("short", "agent-completion", "Still active", {
			id: "12345678-c001-4000-a000-123456789abc",
		}),
		customEntry("unique", "agent-completion", "Continued", {
			id: "abcdef12-c001-4000-a000-123456789abc",
		}),
		...toolPair(
			"direct",
			"result",
			"resume",
			"agent_runs",
			{ action: "continue", id: "run1" },
			{ details: { id: "successor", predecessor: "run1" } },
		),
		...codemodePair("script", "nested", "script-call", {
			complete: true,
			calls: ["run-", "1234567", "ABCDEF12"].map((id) => ({
				name: "agent_runs",
				arguments: { action: "continue", id },
				status: "ok",
			})),
		}),
	];
	const map = supersededCoordinationMap(entries, projectEntries(entries), {
		retained: new Set(),
	});
	assert.equal(map.get("plain")?.byEntryId, "result");
	assert.equal(map.get("unique")?.byEntryId, "nested");
	assert.equal(map.size, 2);
});

await test("background codemode coordination calls supersede earlier notices when the completion is visible", () => {
	const entries: EntryLike[] = [
		bgCompleteEntry("job", [{ id: "j1", status: "failed", tail: "STALE_JOB" }]),
		customEntry("agent", "agent-escalation", "STALE_ESCALATION", { id: "r1" }),
		customEntry("failed-agent", "agent-escalation", "ACTIVE_ESCALATION", { id: "r2" }),
		customEntry("script", "codemode-background", "Script threw after handling the notice.", {
			runId: "background-script",
			isError: true,
			nestedCalls: {
				complete: true,
				calls: [
					{
						name: "background_command",
						arguments: { action: "status", id: "j1" },
						status: "ok",
					},
					{
						name: "agent_runs",
						arguments: { action: "continue", id: "r1" },
						status: "ok",
					},
					{
						name: "agent_runs",
						arguments: { action: "continue", id: "r2" },
						status: "error",
					},
				],
			},
		}),
	];
	const retained = new Set(["script"]);
	const result = supersededCoordinationMap(entries, projectEntries(entries), { retained });
	const superseder = { byEntryId: "script", inRetainedTail: true };
	assert.deepEqual(result.get("job"), superseder);
	assert.deepEqual(result.get("agent"), superseder);
	assert.equal(result.has("failed-agent"), false);
	const omitted = projectEntries(entries, new Set(["script"]));
	assert.equal(supersededCoordinationMap(entries, omitted, { retained }).size, 0);
	const script = entries.at(-1);
	assert.equal(script?.id, "script");
	const hidden = [...entries.slice(0, -1), { ...script, display: false }];
	assert.equal(supersededCoordinationMap(hidden, projectEntries(hidden), { retained }).size, 0);
});

await test("codemode nestedCalls supersede handled agent_runs and targeted background_command events while rejecting errored, unfinished, list, and earlier calls", () => {
	const entries: EntryLike[] = [
		ownerEntry("u1", "Orchestrate background jobs and subagents from codemode."),
		// Earlier nested status while j-later is still running must NOT supersede a later completion notice.
		...codemodePair("cm-early-call", "cm-early-res", "c-early", {
			complete: true,
			calls: [
				{
					id: "c-early/1",
					name: "background_command",
					arguments: { action: "status", id: "j-later" },
					status: "ok",
				},
			],
		}),
		bgCompleteEntry("bg-later", [{ id: "j-later", status: "failed", tail: "ACTIVE_LATER_J" }]),
		bgCompleteEntry("bg-cm-status", [
			{ id: "j-cm-1", status: "failed", tail: "STALE_CM_STATUS_BODY" },
		]),
		bgCompleteEntry("bg-cm-batch", [
			{ id: "j-cm-2a", status: "failed", tail: "STALE_CM_BATCH_A" },
			{ id: "j-cm-2b", status: "timed_out", tail: "STALE_CM_BATCH_B" },
		]),
		bgCompleteEntry("bg-cm-unguarded", [
			{ id: "j-cm-err", status: "failed", tail: "ACTIVE_CM_ERR_BODY" },
		]),
		customEntry("esc-cm-cont", "agent-escalation", "STALE_ESC_CONT", { id: "run-cm-1" }),
		customEntry("esc-cm-stop", "agent-escalation", "STALE_ESC_STOP", { id: "run-cm-2" }),
		customEntry("comp-cm-cont", "agent-completion", "STALE_COMP_CONT", { id: "run-cm-1" }),
		customEntry("comp-cm-stop", "agent-completion", "ACTIVE_COMP_STOP", { id: "run-cm-3" }),
		customEntry("esc-cm-err", "agent-escalation", "ACTIVE_ESC_ERR", { id: "run-cm-err" }),
		// Non-errored codemode result with mixed ok, error, unfinished, omitted-args, and list-form nested calls.
		...codemodePair("cm-main-call", "cm-main-res", "c-main", {
			complete: false,
			calls: [
				{
					id: "c-main/1",
					name: "background_command",
					arguments: { action: "status", id: "j-cm-1" },
					status: "ok",
				},
				{
					id: "c-main/2",
					name: "background_command",
					arguments: { action: "status", id: "j-cm-2a" },
					status: "ok",
				},
				{
					id: "c-main/3",
					name: "background_command",
					arguments: { action: "cancel", id: "j-cm-2b" },
					status: "ok",
				},
				{
					id: "c-main/4",
					name: "agent_runs",
					arguments: { action: "continue", id: "run-cm-1", prompt: "Ship fix" },
					status: "ok",
				},
				{
					id: "c-main/5",
					name: "agent_runs",
					arguments: { action: "stop", id: "run-cm-2" },
					status: "ok",
				},
				{
					id: "c-main/6",
					name: "agent_runs",
					arguments: { action: "stop", id: "run-cm-3" },
					status: "ok",
				},
				// Rejected nested calls: list status, id:"null" placeholder, error, unfinished, omitted >8KB args.
				{
					id: "c-main/7",
					name: "background_command",
					arguments: { action: "status" },
					status: "ok",
				},
				{
					id: "c-main/8",
					name: "background_command",
					arguments: { action: "status", id: "null" },
					status: "ok",
				},
				{
					id: "c-main/9",
					name: "background_command",
					arguments: { action: "status", id: "j-cm-err" },
					status: "error",
					error: "Unknown job",
				},
				{
					id: "c-main/10",
					name: "background_command",
					arguments: { action: "cancel", id: "j-cm-err" },
					status: "unfinished",
				},
				{
					id: "c-main/11",
					name: "agent_runs",
					arguments: { action: "continue", id: "run-cm-err", prompt: "Retry" },
					status: "error",
					error: "Run not found",
				},
				{
					id: "c-main/12",
					name: "agent_runs",
					argumentsBytes: 9_216,
					status: "ok",
				},
			],
		}),
		// Errored outer codemode call and omitted assistant codemode call must NOT supersede.
		...codemodePair(
			"cm-outer-err-call",
			"cm-outer-err-res",
			"c-outer-err",
			{
				complete: true,
				calls: [
					{
						id: "c-outer-err/1",
						name: "background_command",
						arguments: { action: "status", id: "j-cm-err" },
						status: "ok",
					},
				],
			},
			{ isError: true },
		),
		...codemodePair("cm-omitted-call", "cm-omitted-res", "c-omitted", {
			complete: true,
			calls: [
				{
					id: "c-omitted/1",
					name: "agent_runs",
					arguments: { action: "continue", id: "run-cm-err", prompt: "Continue" },
					status: "ok",
				},
			],
		}),
	];

	const retained = new Set(["cm-main-call", "cm-main-res"]);
	const projected = projectEntries(entries, new Set(["cm-omitted-call"]));
	const map = supersededCoordinationMap(entries, projected, { retained });

	assert.equal(map.get("bg-later"), undefined);
	assert.deepEqual(map.get("bg-cm-status"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.deepEqual(map.get("bg-cm-batch"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.equal(map.get("bg-cm-unguarded"), undefined);
	assert.deepEqual(map.get("esc-cm-cont"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.deepEqual(map.get("esc-cm-stop"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.deepEqual(map.get("comp-cm-cont"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.equal(map.get("comp-cm-stop"), undefined);
	assert.equal(map.get("esc-cm-err"), undefined);

	const handoff = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: retained,
	}).handoff;
	assert.doesNotMatch(
		handoff,
		/STALE_CM_STATUS_BODY|STALE_CM_BATCH_A|STALE_CM_BATCH_B|STALE_ESC_CONT|STALE_ESC_STOP|STALE_COMP_CONT/u,
	);
	assert.match(handoff, /ACTIVE_CM_ERR_BODY|ACTIVE_COMP_STOP|ACTIVE_ESC_ERR/u);
	assert.match(
		handoff,
		/\[visible agent-completion coordination input \(not direct owner input\); superseded by entry cm-main-res in retained tail \| 2026-11-16T10:02:00Z \| entry comp-cm-cont\]/u,
	);
});
