import assert from "node:assert/strict";
import { test } from "node:test";
import { posthorseDetails, type EntryLike } from "../../src/core-contracts.ts";
import { supersededCoordinationMap } from "../../src/recovery-coordination.ts";
import { withChildReports, type ChildReport } from "../../src/recovery-reports.ts";
import {
	customNotice,
	owner,
	projectFromCurrent,
	recover,
	toolCallMessage,
	toolPair,
	toolResultMessage,
} from "./recovery-core-fixtures.ts";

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
		readonly display?: boolean;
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
	return customNotice(
		id,
		"background-command-complete",
		`Background commands finished:\n${blocks.join("\n\n")}`,
		{
			display: options?.display,
			details:
				options?.hasCustomDetails === true
					? options.details
					: {
							jobIds: jobs.map((job) => job.id),
							jobs: jobs.map(({ id: jobId, status }) => ({ id: jobId, status })),
						},
		},
	);
}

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
		toolCallMessage(callEntryId, [
			{
				type: "toolCall",
				id: callId,
				name: "codemode",
				...(options?.namespace === undefined ? {} : { namespace: options.namespace }),
				arguments: { code: "// orchestrated coordination" },
			},
		]),
		toolResultMessage(resultEntryId, callId, "codemode", {
			namespace: options?.namespace,
			isError: options?.isError,
			content: "ok",
			nestedCalls,
		}),
	];
}

function superseded(
	entries: readonly EntryLike[],
	options?: { readonly retained?: readonly string[]; readonly omitted?: readonly string[] },
) {
	return supersededCoordinationMap(
		entries,
		projectFromCurrent(entries, new Set(options?.omitted)),
		{ retained: new Set(options?.retained) },
	);
}

function childReport(
	id: string,
	options?: {
		readonly entryId?: string | undefined;
		readonly owner?: string;
		readonly status?: string;
		readonly topLevelStatus?: boolean;
		readonly name?: string;
		readonly display?: boolean;
	},
): EntryLike {
	const status = options?.status ?? "failed";
	return customNotice(
		options && "entryId" in options ? options.entryId : `notice-${id}`,
		"agent-completion",
		"REPORT_BODY",
		{
			display: options?.display,
			details: {
				reportVersion: 1,
				owner: options?.owner ?? "main",
				id,
				completed: true,
				...(options?.name === undefined ? {} : { name: options.name }),
				...(options?.topLevelStatus === true ? { status } : { result: { status } }),
			},
		},
	);
}

function handled(entryId: string | undefined, ids: readonly string[], ownerId = "main"): EntryLike {
	return {
		type: "custom",
		...(entryId === undefined ? {} : { id: entryId }),
		customType: "agent-results-handled",
		data: { owner: ownerId, ids },
	};
}

await test("background-command-complete is superseded by later notices or targeted single-job status/cancel, never list status", () => {
	const entries: EntryLike[] = [
		owner("u1", "Track background jobs."),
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
		bgCompleteEntry("bg-list-only", [
			{ id: "j4", status: "failed", tail: "ACTIVE_LIST_ONLY_BODY" },
		]),
		...toolPair(
			"list-status-call",
			"list-status-res",
			"c-list",
			"background_command",
			{ action: "status" },
			{ details: { jobs: [{ id: "j4", status: "failed" }], total: 1 } },
		),
	];
	const retained = ["bg-resolved", "cancel-res", "list-status-call", "list-status-res"];
	const map = superseded(entries, { retained });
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
	assert.equal(map.get("bg-list-only"), undefined);

	const { handoff } = recover(entries, { registered: false, retained });
	assert.match(
		handoff,
		/\[visible background-command-complete coordination input \(not direct owner input\); superseded by entry bg-resolved in retained tail \| 2026-11-16T10:02:00Z \| entry bg-unknown\]/u,
	);
	assert.match(
		handoff,
		/\[visible background-command-complete coordination input \(not direct owner input\); superseded by later entry status-res \| 2026-11-16T10:02:00Z \| entry bg-status-target\]/u,
	);
	assert.match(
		handoff,
		/\[visible background-command-complete coordination input \(not direct owner input\); superseded by entry cancel-res in retained tail \| 2026-11-16T10:02:00Z \| entry bg-cancel-target\]/u,
	);
	assert.doesNotMatch(handoff, /STALE_UNKNOWN_BODY|STALE_STATUS_BODY|STALE_CANCEL_BODY/u);
	assert.match(handoff, /ACTIVE_LIST_ONLY_BODY/u);
});

await test("multi-job background batches supersede only once every structured job ID is resolved", () => {
	const base: EntryLike[] = [
		owner("u1", "Check two background jobs."),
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
	assert.equal(superseded(base).get("bg-batch"), undefined);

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
	assert.deepEqual(superseded(complete, { retained: ["s2-res"] }).get("bg-batch"), {
		byEntryId: "s2-res",
		inRetainedTail: true,
	});
});

await test("background supersession requires structured IDs and never scrapes text or commands", () => {
	const watchCmd = "node watch-pr.mjs https://github.com/o/r/pull/42";
	const entries: EntryLike[] = [
		owner("u1", "Verify no guessing."),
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
		bgCompleteEntry("bg-text-only-status", [{ id: "j-text", status: "failed" }]),
		...toolPair(
			"text-status-call",
			"text-status-res",
			"ct1",
			"background_command",
			{ action: "status", id: "j-text" },
			{ content: JSON.stringify({ id: "j-text", status: "failed" }) },
		),
		...toolPair(
			"start-1-call",
			"start-1-res",
			"cs1",
			"background_command",
			{ action: "start", command: watchCmd },
			{ details: { id: "j-pr-1", status: "starting", command: watchCmd, cwd: "/repo" } },
		),
		bgCompleteEntry("bg-pr-1", [
			{ id: "j-pr-1", status: "failed", commandPreview: watchCmd, tail: "pr: 42" },
		]),
		...toolPair(
			"start-2-call",
			"start-2-res",
			"cs2",
			"background_command",
			{ action: "start", command: watchCmd },
			{ details: { id: "j-pr-2", status: "starting", command: watchCmd, cwd: "/repo" } },
		),
		bgCompleteEntry("bg-pr-2", [
			{ id: "j-pr-2", status: "succeeded", commandPreview: watchCmd },
		]),
	];
	assert.equal(superseded(entries).size, 0);
});

await test("agent-escalation and agent-completion follow action, verdict, and ID prefix rules", () => {
	const runAction = (tag: string, args: Readonly<Record<string, unknown>>) =>
		toolPair(`${tag}-call`, `${tag}-res`, tag, "agent_runs", args, { content: "ok" });
	const entries: EntryLike[] = [
		owner("u1", "Coordinate subagents."),
		...[1, 2, 3, 4].map((n) =>
			customNotice(`esc-${n}`, "agent-escalation", `Paused run-${n}`, {
				details: { id: `run-${n}` },
			}),
		),
		customNotice("esc-no-id", "agent-escalation", "Missing id", { details: {} }),
		...[1, 5, 6, 7].map((n) =>
			customNotice(`comp-${n}`, "agent-completion", `Done run-${n}`, {
				details: { id: `run-${n}` },
			}),
		),
		customNotice("esc-2b", "agent-escalation", "Paused run-2 again", {
			details: { id: "run-2" },
		}),
		...runAction("rev3", { action: "review", id: "run-3", verdict: "approved", summary: "ok" }),
		...runAction("stop4", { action: "stop", id: "run-4" }),
		...runAction("cont1", { action: "continue", id: "run-1", prompt: "Fix tests" }),
		...runAction("rev5", {
			action: "review",
			id: "run-5",
			verdict: "changes_requested",
			summary: "Fix",
		}),
		...runAction("rev6", {
			action: "review",
			id: "run-6",
			verdict: "approved",
			summary: "LGTM",
		}),
		...runAction("stop7", { action: "stop", id: "run-7" }),
		...runAction("insp2", { action: "inspect", id: "run-2" }),
	];
	const map = superseded(entries, { retained: ["rev5-res"] });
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

	// Exact IDs, predecessor details, and unique >=8-hex prefixes match; ambiguous/short prefixes do not.
	const prefixEntries: EntryLike[] = [
		customNotice("hyphen", "agent-completion", "Still active", { details: { id: "run-1" } }),
		customNotice("plain", "agent-completion", "Continued", { details: { id: "run1" } }),
		customNotice("longer", "agent-completion", "Still active", { details: { id: "run-2" } }),
		customNotice("short", "agent-completion", "Still active", {
			details: { id: "12345678-c001-4000-a000-123456789abc" },
		}),
		customNotice("unique", "agent-completion", "Continued", {
			details: { id: "abcdef12-c001-4000-a000-123456789abc" },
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
	const prefixMap = superseded(prefixEntries);
	assert.equal(prefixMap.get("plain")?.byEntryId, "result");
	assert.equal(prefixMap.get("unique")?.byEntryId, "nested");
	assert.equal(prefixMap.size, 2);
});

await test("guards reject hidden notices, errors, non-terminal statuses, namespaced tools, omitted entries, and non-coordination types", () => {
	const entries: EntryLike[] = [
		owner("u1", "Check guards."),
		bgCompleteEntry("bg-j1", [{ id: "j1", status: "failed" }]),
		bgCompleteEntry("bg-j1-hidden", [{ id: "j1", status: "succeeded" }], { display: false }),
		bgCompleteEntry("bg-j1-omitted", [{ id: "j1", status: "succeeded" }]),
		...toolPair(
			"err-status-call",
			"err-status-res",
			"es1",
			"background_command",
			{ action: "status", id: "j1" },
			{ isError: true, details: { id: "j1", status: "failed" } },
		),
		...toolPair(
			"run-status-call",
			"run-status-res",
			"rs1",
			"background_command",
			{ action: "status", id: "j1" },
			{ details: { id: "j1", status: "running" } },
		),
		...toolPair(
			"ns-status-call",
			"ns-status-res",
			"ns1",
			"background_command",
			{ action: "status", id: "j1" },
			{ namespace: "other", details: { id: "j1", status: "failed" } },
		),
		...toolPair(
			"edit-omit-call",
			"edit-omit-res",
			"eo1",
			"background_command",
			{ action: "status", id: "j1" },
			{ details: { id: "j1", status: "failed" } },
		),
		{ type: "context_edit", id: "omit-edit-1", targetId: "edit-omit-res", replacement: null },
		customNotice("esc-err", "agent-escalation", "Paused", { details: { id: "run-err" } }),
		customNotice("comp-hidden", "agent-completion", "Finished.", {
			display: false,
			details: { id: "run-err" },
		}),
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
		...["intercom_message", "codemode-background", "custom-alert"].flatMap((type, i) => [
			customNotice(`other-${i}a`, type, "First", { details: { id: "same" } }),
			customNotice(`other-${i}b`, type, "Second", { details: { id: "same" } }),
		]),
	];
	assert.equal(superseded(entries, { omitted: ["bg-j1-omitted", "omitted-run-call"] }).size, 0);
});

await test("admitted executionArguments and context_edit replacements control matching and effective IDs", () => {
	const execEntries: EntryLike[] = [
		bgCompleteEntry("failed", [{ id: "job", status: "failed" }]),
		...toolPair(
			"call",
			"result",
			"check",
			"background_command",
			{ action: "status" },
			{
				executionArguments: { action: "status", id: "job" },
				details: { status: "succeeded", id: "job" },
			},
		),
	];
	assert.deepEqual(superseded(execEntries).get("failed"), {
		byEntryId: "result",
		inRetainedTail: false,
	});

	// An assistant context_edit disqualifies removed calls while keeping surviving calls.
	const removed = {
		type: "toolCall",
		id: "a",
		name: "background_command",
		arguments: { action: "status", id: "a" },
	};
	const surviving = { ...removed, id: "b", arguments: { action: "status", id: "b" } };
	const editCallEntries: EntryLike[] = [
		bgCompleteEntry("failed-a", [{ id: "a", status: "failed" }]),
		bgCompleteEntry("failed-b", [{ id: "b", status: "failed" }]),
		toolCallMessage("call", [removed, surviving]),
		...["a", "b"].map((id) =>
			toolResultMessage(`result-${id}`, id, "background_command", {
				details: { action: "status", id, status: "succeeded" },
			}),
		),
		{
			type: "context_edit",
			id: "edit",
			targetId: "call",
			replacement: { content: [surviving] },
		},
	];
	assert.deepEqual(
		[...superseded(editCallEntries)],
		[["failed-b", { byEntryId: "result-b", inRetainedTail: false }]],
	);

	// Replacement entry IDs are used for both superseded and superseder while preserving retained-tail membership.
	const replacedEntries: EntryLike[] = [
		owner("u1", "Handle edited notice."),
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
	const replacedMap = superseded(replacedEntries, { retained: ["status-orig"] });
	assert.deepEqual(replacedMap.get("bg-edit"), {
		byEntryId: "status-edit",
		inRetainedTail: true,
	});
	assert.equal(replacedMap.get("bg-orig"), undefined);
});

await test("anchors promotes still-active earlier failure when a later coordination notice is superseded", () => {
	const entries: EntryLike[] = [
		owner("u1", "Ship PR 1 and PR 2."),
		bgCompleteEntry("bg-active-failure", [
			{ id: "j-active", status: "failed", exitCode: 4, tail: "ACTIVE_FAILURE_J1" },
		]),
		bgCompleteEntry("bg-stale-failure", [
			{ id: "j-stale", status: "failed", exitCode: 3, tail: "STALE_FAILURE_J2" },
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
	const { handoff } = recover(entries, {
		registered: false,
		retained: ["status-call", "status-res"],
	});
	assert.match(handoff, /ACTIVE_FAILURE_J1/u);
	assert.doesNotMatch(handoff, /STALE_FAILURE_J2/u);
	assert.match(
		handoff,
		/Other current-window inputs, oldest first \(recover with history read\):\n\[visible background-command-complete coordination input \(not direct owner input\); superseded by entry status-res in retained tail \| 2026-11-16T10:02:00Z \| entry bg-stale-failure\]/u,
	);
});

await test("nested codemode calls match terminal results, admitted argument shapes, and current local launches", () => {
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
			assert.equal(superseded(entries).has("failed"), wins);
		}
	}

	// Only a current-window local launch grants precedence to a background completion or receipt.
	const namespaced = codemodePair(
		"foreign",
		"unused",
		"run",
		{ calls: [], complete: true },
		{ namespace: "mcp" },
	)[0];
	assert.ok(namespaced);
	const completion = customNotice("done", "codemode-background", "OK", {
		details: { runId: "run", nestedCalls: { calls: [call] } },
	});
	assert.equal(superseded([failed, namespaced, completion]).size, 0);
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
	assert.equal(superseded([failed, local, completion], { omitted: ["local"] }).size, 0);
	const orphan = { ...receipt, message: { ...receipt.message, toolCallId: undefined } };
	assert.equal(superseded([failed, orphan]).size, 0);
	const cut: EntryLike = { type: "compaction", id: "cp", firstKeptEntryId: "cp" };
	assert.equal(
		superseded([namespaced, cut, failed, local, receipt]).get("failed")?.byEntryId,
		"local-result",
	);
});

await test("codemode and background codemode nestedCalls supersede handled events while enforcing per-call and outer guards", () => {
	const nestedCall = (
		name: "background_command" | "agent_runs",
		args: Readonly<Record<string, unknown>> | undefined,
		status = "ok",
		extra: Readonly<Record<string, unknown>> = {},
	): Record<string, unknown> => ({
		name,
		...(args === undefined ? {} : { arguments: args }),
		status,
		...extra,
	});
	const bgEntries: EntryLike[] = [
		bgCompleteEntry("job", [{ id: "j1", status: "failed", tail: "STALE_JOB" }]),
		customNotice("agent", "agent-escalation", "STALE_ESCALATION", { details: { id: "r1" } }),
		customNotice("failed-agent", "agent-escalation", "ACTIVE_ESCALATION", {
			details: { id: "r2" },
		}),
		customNotice("script", "codemode-background", "Script threw after handling.", {
			details: {
				runId: "background-script",
				isError: true,
				nestedCalls: {
					complete: true,
					calls: [
						nestedCall("background_command", { action: "status", id: "j1" }),
						nestedCall("agent_runs", { action: "continue", id: "r1" }),
						nestedCall("agent_runs", { action: "continue", id: "r2" }, "error"),
					],
				},
			},
		}),
	];
	const bgMap = superseded(bgEntries, { retained: ["script"] });
	assert.deepEqual(bgMap.get("job"), { byEntryId: "script", inRetainedTail: true });
	assert.deepEqual(bgMap.get("agent"), { byEntryId: "script", inRetainedTail: true });
	assert.equal(bgMap.has("failed-agent"), false);
	assert.equal(superseded(bgEntries, { retained: ["script"], omitted: ["script"] }).size, 0);
	const hiddenBg = [...bgEntries.slice(0, -1), { ...bgEntries.at(-1), display: false }];
	assert.equal(superseded(hiddenBg, { retained: ["script"] }).size, 0);

	const entries: EntryLike[] = [
		owner("u1", "Orchestrate jobs and subagents."),
		...codemodePair("cm-early-call", "cm-early-res", "c-early", {
			complete: true,
			calls: [nestedCall("background_command", { action: "status", id: "j-later" })],
		}),
		bgCompleteEntry("bg-later", [{ id: "j-later", status: "failed", tail: "ACTIVE_LATER_J" }]),
		bgCompleteEntry("bg-cm-batch", [
			{ id: "j-cm-2a", status: "failed", tail: "STALE_CM_BATCH_A" },
			{ id: "j-cm-2b", status: "timed_out", tail: "STALE_CM_BATCH_B" },
		]),
		bgCompleteEntry("bg-cm-unguarded", [
			{ id: "j-cm-err", status: "failed", tail: "ACTIVE_CM_ERR_BODY" },
		]),
		customNotice("esc-cm-stop", "agent-escalation", "STALE_ESC_STOP", {
			details: { id: "run-cm-2" },
		}),
		customNotice("comp-cm-cont", "agent-completion", "STALE_COMP_CONT", {
			details: { id: "run-cm-1" },
		}),
		customNotice("comp-cm-stop", "agent-completion", "ACTIVE_COMP_STOP", {
			details: { id: "run-cm-3" },
		}),
		customNotice("esc-cm-err", "agent-escalation", "ACTIVE_ESC_ERR", {
			details: { id: "run-cm-err" },
		}),
		...codemodePair("cm-main-call", "cm-main-res", "c-main", {
			complete: false,
			calls: [
				nestedCall("background_command", { action: "status", id: "j-cm-2a" }),
				nestedCall("background_command", { action: "cancel", id: "j-cm-2b" }),
				nestedCall("agent_runs", { action: "continue", id: "run-cm-1", prompt: "Ship" }),
				nestedCall("agent_runs", { action: "stop", id: "run-cm-2" }),
				nestedCall("agent_runs", { action: "stop", id: "run-cm-3" }),
				nestedCall("background_command", { action: "status" }),
				nestedCall("background_command", { action: "status", id: "null" }),
				nestedCall("background_command", { action: "status", id: "j-cm-err" }, "error", {
					error: "Unknown job",
				}),
				nestedCall(
					"background_command",
					{ action: "cancel", id: "j-cm-err" },
					"unfinished",
				),
				nestedCall("agent_runs", { action: "continue", id: "run-cm-err" }, "error", {
					error: "Run not found",
				}),
				nestedCall("agent_runs", undefined, "ok", { argumentsBytes: 9_216 }),
			],
		}),
		...codemodePair(
			"cm-outer-err-call",
			"cm-outer-err-res",
			"c-outer-err",
			{
				complete: true,
				calls: [nestedCall("background_command", { action: "status", id: "j-cm-err" })],
			},
			{ isError: true },
		),
		...codemodePair("cm-omitted-call", "cm-omitted-res", "c-omitted", {
			complete: true,
			calls: [nestedCall("agent_runs", { action: "continue", id: "run-cm-err" })],
		}),
	];

	const retained = ["cm-main-call", "cm-main-res"];
	const map = superseded(entries, { retained, omitted: ["cm-omitted-call"] });
	assert.equal(map.get("bg-later"), undefined);
	assert.deepEqual(map.get("bg-cm-batch"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.equal(map.get("bg-cm-unguarded"), undefined);
	assert.deepEqual(map.get("esc-cm-stop"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.deepEqual(map.get("comp-cm-cont"), { byEntryId: "cm-main-res", inRetainedTail: true });
	assert.equal(map.get("comp-cm-stop"), undefined);
	assert.equal(map.get("esc-cm-err"), undefined);

	const { handoff } = recover(entries, {
		registered: false,
		retained,
		omitted: ["cm-omitted-call"],
	});
	assert.doesNotMatch(
		handoff,
		/STALE_CM_BATCH_A|STALE_CM_BATCH_B|STALE_ESC_STOP|STALE_COMP_CONT/u,
	);
	assert.match(handoff, /ACTIVE_CM_ERR_BODY|ACTIVE_COMP_STOP|ACTIVE_ESC_ERR/u);
	assert.match(
		handoff,
		/\[visible agent-completion coordination input \(not direct owner input\); superseded by entry cm-main-res in retained tail \| 2026-11-16T10:02:00Z \| entry comp-cm-cont\]/u,
	);
});

await test("outstanding child reports track visible receipts, settle on exact markers, and clear on resets", () => {
	const omittedIdLess = childReport("omitted-idless", { entryId: undefined });
	const branch: EntryLike[] = [
		owner("owner", "Check the build."),
		handled("early", ["run-long"]),
		childReport("run-long", { name: "test\nlane" }),
		childReport("foreign", { owner: "other" }),
		childReport("removed"),
		childReport("edited"),
		childReport("omitted"),
		omittedIdLess,
		childReport("hidden", { display: false }),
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
	const run = (entries: readonly EntryLike[]) =>
		recover(entries, {
			sessionId: "main",
			registered: false,
			projected: projectFromCurrent(entries, new Set(["notice-omitted"])).map((entry) =>
				entry.sourceEntry === omittedIdLess
					? { sourceEntry: omittedIdLess, messages: [] }
					: entry,
			),
		}).handoff;

	const before = run(branch);
	assert.match(before, /run-long.*failed.*test lane/u);
	assert.match(before, /edited.*failed/u);
	assert.doesNotMatch(
		before,
		/foreign|removed|hidden|omitted.*failed|omitted-idless|REPORT_BODY|REPLACED_BODY/u,
	);
	assert.doesNotMatch(run([...branch, handled("complete", ["run-long"])]), /run-long.*failed/u);
	assert.doesNotMatch(
		run([...branch, handled(undefined, ["run-long", "edited"])]),
		/run-long.*failed|edited.*failed|REPORT_BODY|REPLACED_BODY/u,
	);
	assert.equal(run(branch), before);

	// Retained notices stay hidden until leaving the tail, and native/explicit/id-less resets clear reports.
	const tailEntries: EntryLike[] = [
		owner("owner", "Check the release."),
		{
			type: "custom",
			id: "continued",
			customType: "agent-results-handled",
			data: { owner: "main", ids: ["run-late"], continued: true },
		},
		{
			...childReport("run-id", {
				entryId: "notice",
				status: "interrupted",
				topLevelStatus: true,
			}),
			origin: { kind: "extension", name: "subagents" },
		},
	];
	const late = {
		...childReport("run-late"),
		origin: { kind: "agent" as const, name: "reviewer" },
	};
	const kept = recover(tailEntries, {
		sessionId: "main",
		registered: false,
		retained: ["notice"],
	}).handoff;
	assert.doesNotMatch(kept, /run-id|REPORT_BODY/u);
	const active: EntryLike[] = [
		...tailEntries,
		{
			type: "compaction",
			id: "boundary",
			firstKeptEntryId: "notice",
			summary: kept,
			details: posthorseDetails("rollover"),
		},
	];
	const rolled = recover([...active, late], { sessionId: "main", registered: false }).handoff;
	assert.match(rolled, /run-id.*interrupted/u);
	assert.doesNotMatch(rolled, /run-late|REPORT_BODY/u);
	for (const reset of [
		{ type: "compaction", id: "native-reset", summary: "Fresh." },
		{
			type: "compaction",
			id: "explicit-reset",
			summary: "Fresh.",
			details: posthorseDetails("explicit"),
		},
		{ type: "compaction", summary: "Fresh.", details: posthorseDetails("explicit") },
	] satisfies EntryLike[]) {
		const fresh = recover([...active, reset, owner("u2", "New work."), late], {
			sessionId: "main",
			registered: false,
		}).handoff;
		assert.doesNotMatch(fresh, /run-id|REPORT_BODY/u);
		assert.match(fresh, /run-late.*failed/u);
	}
});

await test("child reports honor sessionId, legacy completions, top-level statuses, sanitization, and bounded pointers", () => {
	// Versioned reports suppress body text only when sessionId is set; legacy completions stay verbatim.
	const versioned = [childReport("r1", { entryId: "comp-1", status: "completed" })];
	assert.ok(recover(versioned, { registered: false }).handoff.includes("REPORT_BODY"));
	const withSession = recover(versioned, { sessionId: "main", registered: false }).handoff;
	assert.ok(!withSession.includes("REPORT_BODY") && withSession.includes("r1 completed"));

	const legacy = [
		customNotice("legacy", "agent-completion", "LEGACY_BODY", {
			details: { owner: "main", id: "old", completed: true },
		}),
	];
	const legacyBase = recover(legacy, { registered: false }).handoff;
	assert.match(legacyBase, /LEGACY_BODY/u);
	assert.equal(recover(legacy, { sessionId: "main", registered: false }).handoff, legacyBase);

	// Top-level statuses and sanitized IDs/names (newlines and lone surrogates).
	const statusHandoff = recover(
		[
			owner("u1", "Check runs."),
			...(["completed", "failed", "stopped"] as const).map((status) =>
				childReport(`run-${status}`, { status, topLevelStatus: true }),
			),
			childReport("run-1\nforged", {
				entryId: "notice-bad",
				status: "failed",
				topLevelStatus: true,
				name: "bad\uD800name",
			}),
			childReport("run-\uD800-surrogate", {
				entryId: "notice-surrogate",
				status: "failed",
				topLevelStatus: true,
			}),
		],
		{ sessionId: "main", registered: false },
	).handoff;
	assert.match(statusHandoff, /run-completed completed/u);
	assert.match(statusHandoff, /run-failed failed/u);
	assert.match(statusHandoff, /run-stopped stopped/u);
	assert.doesNotMatch(statusHandoff, /^forged/mu);
	assert.ok(statusHandoff.includes('"run-1 forged" failed'), statusHandoff);

	// Zero-reserve pointer, tight maxChars, exact-fit heading replacement, and bounded 100-child section.
	const singleReport = new Map<string, ChildReport>([
		["run-1", { status: "failed", name: undefined }],
	]);
	assert.deepEqual(withChildReports("", singleReport, 0), { title: "", report: undefined });
	recover([childReport("run-1", { topLevelStatus: true })], {
		maxChars: 420,
		sessionId: "main",
		registered: false,
	});

	const exactFitBranch: EntryLike[] = [
		owner(
			"first",
			"Review the failing integration tests and identify which changes caused the regression before editing the migration script.",
		),
		childReport("earlier"),
		owner(
			"latest",
			"Keep the public interface intact, run the affected tests, and report any remaining failures with examples from the build log.",
		),
		...toolPair("call", "result", "test", "bash", { command: "test" }, { content: "Done." }),
	];
	const ordinary = recover(exactFitBranch, {
		maxChars: 1_000,
		sessionId: "other",
		registered: false,
		retained: ["call", "result"],
	}).handoff;
	assert.match(ordinary, /Selected tasks and coordination inputs \(chronological\):/u);
	assert.equal(
		recover(exactFitBranch, {
			maxChars: 1_000,
			sessionId: "main",
			registered: false,
			retained: ["call", "result"],
		}).handoff,
		ordinary.replace(
			"Selected tasks and coordination inputs (chronological):",
			'Child reports: agent_runs({action:"unhandled"})',
		),
	);

	const manyBranch: EntryLike[] = [
		owner("start", "First request."),
		...Array.from({ length: 100 }, (_, i) => childReport(`child-${i}`)),
		...Array.from({ length: 10 }, (_, i) => owner(`middle-${i}`, "x".repeat(5_000))),
		owner("end", "Last instruction."),
	];
	for (const maxChars of [1_000, 2_000]) {
		const { handoff } = recover(manyBranch, {
			maxChars,
			sessionId: "main",
			registered: false,
		});
		assert.match(handoff, /agent_runs.*unhandled/u);
		assert.doesNotMatch(handoff, /REPORT_BODY/u);
		if (maxChars > 1_000) {
			assert.match(handoff, /First request\.[\s\S]*Last instruction\./u);
			assert.match(handoff, /inspect.*handled/u);
			assert.match(handoff, /child-\d+.*failed/u);
		}
	}
});
