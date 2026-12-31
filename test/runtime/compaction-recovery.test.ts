import assert from "node:assert/strict";
import { test } from "node:test";
import * as PiAi from "@earendil-works/pi-ai";
import {
	SessionManager,
	buildSessionProjection,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { freshPayloadChars } from "../../src/budget.ts";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_HANDOFF_CHARS,
	MIN_PAGE_CHARS,
	posthorseDetails,
	unknownArray,
	type EntryLike,
} from "../../src/core-contracts.ts";
import { NOTES_BINDING, NOTES_TOUCH, type NoteBinding } from "../../src/note-scopes.ts";
import type { ProviderSummaryScope } from "../../src/provider-summary.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { automaticRecovery } from "../../src/retention.ts";
import { record, requireValue } from "../harness.ts";
import {
	assistantWithSignatures,
	branchSessionContext,
	loadPosthorseFixture,
	policyHost,
	projectEntries,
	userMessage,
} from "./compaction-retention-helpers.ts";

function tightRecovery(entries: SessionEntry[]) {
	const projected = buildSessionProjection(entries).entries;
	const host = policyHost({ contextWindow: 64_000, keepRecentTokens: 0 });
	const capacity = freshPayloadChars(host, 0, {
		cap: Number.MAX_SAFE_INTEGER,
		guidance: "effective",
	});
	return (chars: number) =>
		automaticRecovery(entries, projected, { host, toolTokens: (capacity - chars) / 2 }, false)
			?.handoff;
}

function autoBoundary(id: string): EntryLike {
	return {
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: posthorseDetails("threshold"),
		summary: AUTO_HANDOFF_PREFIX,
	};
}

function toolPair(
	prefix: string,
	toolCallId: string,
	name: string,
	args: Record<string, unknown>,
	result: { readonly isError: boolean; readonly text: string },
): EntryLike[] {
	return [
		{
			type: "message",
			id: `a-${prefix}`,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: toolCallId, name, arguments: args }],
			},
		},
		{
			type: "message",
			id: `r-${prefix}`,
			message: {
				role: "toolResult",
				toolCallId,
				toolName: name,
				isError: result.isError,
				content: [{ type: "text", text: result.text }],
			},
		},
	];
}

function codemodeEntry(
	prefix: string,
	toolCallId: string,
	calls: readonly Record<string, unknown>[],
	text = "ok",
): EntryLike[] {
	return [
		{
			type: "message",
			id: `a-${prefix}`,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: toolCallId, name: "codemode", arguments: {} }],
			},
		},
		{
			type: "message",
			id: `r-${prefix}`,
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text }],
				nestedCalls: { calls },
			},
		},
	];
}

await test("a minimum-size rollover keeps the request, hold, and follow-up ahead of older work and notices", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(userMessage("Build the chart."));
	const boundary = manager.appendCompaction(
		`${AUTO_HANDOFF_PREFIX}\nOlder tool evidence.`,
		null,
		50_000,
		posthorseDetails("threshold"),
	);
	manager.appendMessage(userMessage("Apply the monthly totals."));
	manager.appendMessage(userMessage("Do not publish this."));
	manager.appendMessage(userMessage("Save the draft."));
	manager.appendCustomMessageEntry("background-command-complete", "Export finished.", true, {});
	const handoff = requireValue(tightRecovery(manager.getBranch())(MIN_PAGE_CHARS));
	assert.ok(handoff.length <= MIN_PAGE_CHARS);
	assert.match(
		handoff,
		/Apply the monthly totals\.[\s\S]*Do not publish this\.[\s\S]*Save the draft\./u,
	);
	assert.ok(handoff.includes(`use history read): ${boundary}`));
	assert.doesNotMatch(handoff, /Older tool evidence/u);
});

await test("delegation preserves carry selection and rollover eligibility across the prior-input cutoff", () => {
	const manager = SessionManager.inMemory();
	manager.appendModelChange("openai", "gpt-6.3-astra");
	manager.appendMessage(userMessage("Root."));
	manager.appendMessage(userMessage("No edits."));
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { delegation_role: "Assigned by parent." },
		timestamp: 2,
	});
	manager.appendMessage(userMessage("Continue.", 3));
	manager.appendCompaction(AUTO_HANDOFF_PREFIX, null, 50_000, posthorseDetails("threshold"));
	manager.appendMessage(userMessage("Go.", 4));
	const entries = manager.getBranch();
	const delegated = tightRecovery(entries);
	const direct = tightRecovery(
		entries.map((entry) =>
			entry.type === "message" && entry.message.role === "system"
				? Object.assign({}, entry, { message: { ...entry.message, sections: {} } })
				: entry,
		),
	);
	const summary = requireValue(delegated(1_156));
	assert.match(summary, /\[session root mission[^\n]+\]\nRoot\./u);
	assert.ok(summary.length <= 1_156);
	assert.match(requireValue(delegated(1_400)), /\[parent task; carried/u);
	// Native capacity advances four chars at a time; compare both sides of the cutoff without pinning wording.
	for (let chars = 1_000; chars <= 1_400; chars += 4) {
		assert.equal(
			delegated(chars)?.replaceAll("[parent task", "[owner input"),
			direct(chars),
			`capacity ${chars}`,
		);
	}
});

await test("mixed delegation keeps the first owner constraint and latest task within a tight rollover budget", () => {
	const manager = SessionManager.inMemory();
	manager.appendModelChange("faux", "test-model-0000");
	manager.appendMessage(userMessage("Past request."));
	manager.appendCompaction(AUTO_HANDOFF_PREFIX, null, 50_000, posthorseDetails("threshold"));
	manager.appendMessage(userMessage("No edits."));
	manager.appendMessage(userMessage("Watch only."));
	manager.appendMessage(userMessage("Report."));
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { delegation_role: "Assigned by parent." },
		timestamp: 2,
	});
	manager.appendMessage(userMessage("Review.", 3));
	manager.appendMessage(userMessage("Continue.", 4));
	const recover = tightRecovery(manager.getBranch());
	const summary = requireValue(recover(1_800));
	assert.match(summary, /\[owner input [^\n]+\]\nNo edits\./u);
	assert.match(summary, /\[parent task [^\n]+\]\nContinue\./u);
	assert.ok(requireValue(recover(1_080)).length <= 1_080);
});

await test("a fresh delegation keeps its origin through edits, unrelated section patches and rollover", () => {
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "role",
			message: { role: "system", sections: { delegation_role: "Assigned by parent." } },
		},
		{ type: "message", id: "root", message: userMessage("Discard this version.") },
		{
			type: "context_edit",
			id: "edit",
			targetId: "root",
			replacement: { content: "Updated assignment." },
		},
		autoBoundary("boundary"),
		{
			type: "message",
			id: "patch",
			message: { role: "system", sections: { unrelated: "Other instructions." } },
		},
		{ type: "message", id: "continued", message: userMessage("Continue.") },
	];
	const { handoff } = buildAutoRecovery(entries, [], MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
	});
	assert.match(handoff, /\[parent task; carried [^\n]+entry edit\]\nUpdated assignment\./u);
	assert.match(handoff, /\[parent task [^\n]+entry continued\]\nContinue\./u);
	assert.doesNotMatch(handoff, /\[owner input|Discard this version/u);
});

await test("a tight recovery budget admits the root mission before newer carried directives", () => {
	const owner = (id: string, content: string): EntryLike => ({
		type: "message",
		id,
		message: { role: "user", content },
	});
	const entries = [
		owner("root", `Design the color chart. ${"Detail. ".repeat(60)}`),
		autoBoundary("c1"),
		owner("earlier", "Explore a teal palette for a sample chart."),
		autoBoundary("c2"),
		owner("later", "Try a blue theme for another sample chart."),
		autoBoundary("c3"),
	];
	const { handoff } = buildAutoRecovery(entries, [], 1_000, { ownerQuestionRegistered: false });
	assert.match(handoff, /session root mission[^\n]+entry root\]\nDesign the color chart/u);
	assert.doesNotMatch(handoff, /entry later\]/u);
});

await test("root mission stays pinned past C05 in a bounded slot and carried inputs record age and active model", () => {
	const model = (id: string, provider: string, modelId: string): EntryLike => ({
		type: "model_change",
		id,
		provider,
		modelId,
	});
	const userAt = (id: string, timestamp: string, content: string): EntryLike => ({
		type: "message",
		id,
		timestamp,
		message: { role: "user", content },
	});
	const entries: EntryLike[] = [
		model("mc-astra-0", "chatgpt-rotate", "gpt-6.3-astra"),
		userAt(
			"root-0",
			"2026-12-10T01:00:00Z",
			`ORIGINAL_MISSION_HEAD ${"m".repeat(2_400)} ORIGINAL_MISSION_TAIL`,
		),
		autoBoundary("c1"),
		model("mc-gemini", "google", "gemini-4-neon"),
		userAt(
			"gemini-directive",
			"2026-12-10T02:00:00Z",
			"YOU ARE NOW GEMINI 4 NEON — DELEGATE CODING TO ASTRA",
		),
		autoBoundary("c2"),
		userAt("mid-2", "2026-12-10T03:00:00Z", `MID_2 ${"w".repeat(1_800)}`),
		autoBoundary("c3"),
		userAt("mid-3", "2026-12-10T04:00:00Z", `MID_3 ${"w".repeat(1_800)}`),
		autoBoundary("c4"),
		model("mc-astra-1", "chatgpt-rotate", "gpt-6.3-astra"),
		userAt("recent-4", "2026-12-10T05:00:00Z", `RECENT_4 ${"z".repeat(1_500)}`),
		autoBoundary("c5"),
		autoBoundary("c6"),
	];
	const { handoff } = buildAutoRecovery(entries, projectEntries(entries), MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
	});
	assert.match(
		handoff,
		/\[session root mission \(owner input; from 6 compactions ago, while on chatgpt-rotate\/gpt-6\.3-astra — verify if still current\) \| 2026-12-10T01:00:00Z \| entry root-0\]/u,
	);
	assert.match(handoff, /ORIGINAL_MISSION_HEAD/u);
	assert.match(handoff, /ORIGINAL_MISSION_TAIL/u);
	const rootStart = handoff.indexOf("[session root mission");
	const rootEnd = handoff.indexOf("\n\n[", rootStart);
	assert.ok(rootStart >= 0 && rootEnd > rootStart);
	assert.ok(
		rootEnd - rootStart <= 1_250,
		`root mission slot should stay bounded near 1,000 chars (got ${rootEnd - rootStart})`,
	);

	const geminiCarry = buildAutoRecovery(
		[
			requireValue(entries[0]),
			requireValue(entries[1]),
			autoBoundary("c1"),
			requireValue(entries[3]),
			requireValue(entries[4]),
			autoBoundary("c2"),
			autoBoundary("c3"),
			autoBoundary("c4"),
			autoBoundary("c5"),
			autoBoundary("c6"),
			requireValue(entries[10]),
			autoBoundary("c7"),
		],
		[],
		MAX_HANDOFF_CHARS,
		{ ownerQuestionRegistered: false },
	).handoff;
	assert.match(
		geminiCarry,
		/owner input; carried from an earlier window, possibly already handled; not current progress \(from 6 compactions ago, while on google\/gemini-4-neon — verify if still current\) \| 2026-12-10T02:00:00Z \| entry gemini-directive\]/u,
	);
});

await test("manual rollover strips stale Responses signatures and carries task switches and notes through automatic recovery", async () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(userMessage("ORIGINAL_MISSION"));
	const call = PiAi.fauxToolCall("notes", {
		op: "write",
		path: "mission.md",
		content: "NOTE_BODY",
	});
	manager.appendMessage(PiAi.fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "notes",
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: "Wrote /project/.pi/notes/mission.md" }],
	});
	manager.appendMessage(userMessage(`CARRIED_DIRECTIVE ${"d".repeat(5_000)}`, 3));
	const kept = manager.appendMessage(
		assistantWithSignatures({
			text: "Latest answer.",
			thinking: "Retained thought.",
			thinkingSignature: "rs_old",
			timestamp: 4,
		}),
	);
	const capacity = {
		host: policyHost({ contextWindow: 100_000, keepRecentTokens: 1 }),
		toolTokens: 0,
	};
	const recover = (providerSummary?: ProviderSummaryScope) =>
		requireValue(
			automaticRecovery(
				manager.getBranch(),
				manager.buildSessionProjection().entries,
				{ ...capacity, providerSummary },
				false,
			),
		);
	const manual = recover();
	assert.equal(manual.firstKeptEntryId, kept);
	manager.appendCompaction(manual.handoff, kept, 50_000, posthorseDetails("rollover"));
	const { extension } = await loadPosthorseFixture();
	const ctx = { sessionManager: manager, ...capacity.host };
	let messages: unknown = manager.buildSessionProjection().messages;
	for (const handler of extension.handlers.get("context_with_system") ?? []) {
		const result: unknown = await handler({ type: "context_with_system", messages }, ctx);
		if (result !== undefined) {
			messages = record(result)["messages"];
		}
	}
	const replay = requireValue(unknownArray(messages));
	assert.deepEqual(
		record(replay.find((message) => record(message)["role"] === "assistant"))["content"],
		[
			{ type: "thinking", thinking: "Retained thought." },
			{ type: "text", text: "Latest answer." },
		],
	);
	const taskSwitch = manager.appendMessage(
		userMessage("Hold the migration. Review the export and its tests.", 5),
	);
	const automatic = recover();
	assert.equal(automatic.firstKeptEntryId, taskSwitch);
	assert.match(automatic.handoff, /session root mission[^\n]*\nORIGINAL_MISSION/u);
	assert.match(automatic.handoff, /carried from an earlier window[^\n]*\nCARRIED_DIRECTIVE/u);
	assert.match(automatic.handoff, /mission\.md/u);
	assert.doesNotMatch(automatic.handoff, /Rapid rollovers|NOTE_BODY/u);

	manager.appendCompaction(automatic.handoff, taskSwitch, 50_000, posthorseDetails("threshold"));
	const correction = manager.appendMessage(
		userMessage("Actually, skip the tests. Do not edit the export.", 6),
	);
	const switched = recover();
	assert.match(switched.handoff, /Hold the migration\. Review the export and its tests\./u);
	assert.equal(switched.firstKeptEntryId, correction);
	assert.doesNotMatch(switched.handoff, /Actually, skip the tests|NOTE_BODY/u);
	assert.match(
		switched.handoff,
		/Read mission\.md .*keep it current if it matches the active request/iu,
	);

	manager.appendMessage(assistantWithSignatures({ text: "Reviewing the export.", timestamp: 7 }));
	const withBlock = recover("prefix");
	assert.match(withBlock.handoff, /Actually, skip the tests\. Do not edit the export\./u);
	assert.match(
		requireValue(withBlock.providerSummary).instructions,
		/name the active request .*point to the latest note `[^`]*mission\.md` .*read it if relevant and continue the active request/u,
	);
	manager.appendCompaction("Fresh context.", null, 100, posthorseDetails("explicit"));
	manager.appendMessage(userMessage("Different mission", 8));
	assert.doesNotMatch(
		recover().handoff,
		/ORIGINAL_MISSION|CARRIED_DIRECTIVE|mission\.md|Hold the migration|skip the tests/u,
	);
});

await test("explicit /new-context resets the root mission slot and retained-only window keeps empty-input header", () => {
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "old-task",
			timestamp: "2026-12-10T01:00:00Z",
			message: { role: "user", content: "OLD_ABANDONED_MISSION" },
		},
		{
			type: "compaction",
			id: "explicit-reset",
			firstKeptEntryId: null,
			details: posthorseDetails("explicit"),
			summary: "Fresh context.",
		},
		{
			type: "message",
			id: "new-task",
			timestamp: "2026-12-10T02:00:00Z",
			message: { role: "user", content: "NEW_RETAINED_MISSION" },
		},
	];
	const { handoff } = buildAutoRecovery(entries, projectEntries(entries), MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["new-task"]),
	});
	assert.doesNotMatch(handoff, /OLD_ABANDONED_MISSION/u);
	assert.match(
		handoff,
		/No discarded owner or visible coordination inputs were selected for this recovery record\./u,
	);
});

await test("a failed reattempt cannot erase confirmed files from the prior compaction", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(userMessage("Review the project."));
	const previous = { readFiles: ["/repo/read.ts"], modifiedFiles: ["/repo/changed.ts"] };
	manager.appendCompaction("Already inspected those files.", null, 2_000, previous);
	manager.appendMessage(
		PiAi.fauxAssistantMessage(
			[
				{ ...PiAi.fauxToolCall("read", { path: "/repo/read.ts" }), id: "read" },
				{ ...PiAi.fauxToolCall("edit", { path: "/repo/changed.ts" }), id: "edit" },
				{ ...PiAi.fauxToolCall("edit", { path: "/repo/new.ts" }), id: "new" },
			],
			{ stopReason: "toolUse" },
		),
	);
	for (const [id, name] of [
		["read", "read"],
		["edit", "edit"],
		["new", "edit"],
	] as const) {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			isError: true,
			timestamp: 2,
			content: [{ type: "text", text: "File is unavailable" }],
		});
	}
	manager.appendMessage(userMessage("Continue."));
	const entries = manager.getBranch();
	const recovery = requireValue(
		automaticRecovery(
			entries,
			buildSessionProjection(entries).entries,
			{
				host: policyHost({ contextWindow: 80_000, keepRecentTokens: 0 }),
				toolTokens: 0,
				fileOps: {
					read: previous.readFiles,
					edited: [...previous.modifiedFiles, "/repo/new.ts"],
				},
			},
			false,
		),
	);
	assert.deepEqual(recovery.fileLists, previous);
	assert.match(recovery.handoff, /\/repo\/changed\.ts \(edited\)/u);
});

await test("session_before_compact merges preparation.fileOps into working set and details while vetoing failed edits", async () => {
	const { extension } = await loadPosthorseFixture();
	const compactHandler = requireValue(
		extension.handlers.get("session_before_compact")?.[0],
		"session_before_compact handler",
	);
	const branchEntries: EntryLike[] = [
		{
			type: "message",
			id: "u1",
			timestamp: "2026-12-13T10:00:00Z",
			message: { role: "user", content: "Refactor renderer and check logs." },
		},
		...toolPair(
			"read",
			"tc-read",
			"read",
			{ path: "/repo/src/failed-core.ts" },
			{ isError: false, text: "line 1\nline 2" },
		),
		...toolPair(
			"rel-fail",
			"tc-rel-fail",
			"edit",
			{ path: "config.ts" },
			{ isError: true, text: "match not found" },
		),
		{
			type: "custom_message",
			id: "cd-other",
			customType: "change-working-dir:context",
			display: false,
			content: "",
			details: { cwd: "/other" },
		},
		...toolPair(
			"rel-read",
			"tc-rel-read",
			"read",
			{ path: "config.ts" },
			{ isError: false, text: "export const ok = true;" },
		),
		{
			type: "message",
			id: "r-nested-fail",
			message: {
				role: "toolResult",
				toolCallId: "cm-nested",
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text: "script done" }],
				nestedCalls: {
					calls: [
						{
							id: "nested-1",
							name: "edit",
							arguments: { path: "nested-fail.ts" },
							status: "error",
						},
						{
							id: "nested-bad-url",
							name: "edit",
							arguments: { path: "file://invalid-host/bad%zz" },
							status: "error",
						},
					],
				},
			},
		},
		...toolPair(
			"fail",
			"tc-fail",
			"edit",
			{ path: "/repo/src/failed-core.ts" },
			{ isError: true, text: "match not found" },
		),
	];
	const ctx = branchSessionContext({
		id: "s-fileops",
		leafId: "r-rel-read",
		branch: branchEntries,
		cwd: "/repo",
		keepRecentTokens: 0,
		tokens: 200_000,
	});
	const result: unknown = await compactHandler(
		{
			reason: "threshold",
			branchEntries,
			signal: new AbortController().signal,
			preparation: {
				settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
				tokensBefore: 200_000,
				fileOps: {
					edited: new Set([
						"/repo/src/patched.ts",
						"/repo/src/nbsp\u00A0file.ts",
						"/repo/src/failed-core.ts",
						"config.ts",
						"nested-fail.ts",
						"file://invalid-host/bad%zz",
					]),
					written: new Set(["/repo/src/created.ts"]),
					read: new Set([
						"/repo/src/inspected.ts",
						"/repo/src/patched.ts",
						"/repo/src/failed-core.ts",
						"config.ts",
					]),
				},
			},
		},
		ctx,
	);
	const compaction = record(record(result)["compaction"]);
	const summary = requireValue(
		typeof compaction["summary"] === "string" ? compaction["summary"] : undefined,
	);
	const workingSetSection = requireValue(
		summary
			.split("\n\n")
			.find((part) =>
				part.startsWith("Working set (compacted window; verify live state if modified):"),
			),
	);
	assert.match(workingSetSection, /\/repo\/src\/patched\.ts \(read; edited\)/u);
	assert.match(workingSetSection, /\/repo\/src\/nbsp\u00A0file\.ts \(edited\)/u);
	assert.match(workingSetSection, /\/repo\/src\/created\.ts \(edited\)/u);
	assert.match(workingSetSection, /\/repo\/src\/inspected\.ts \(read\)/u);
	assert.match(workingSetSection, /\/other\/config\.ts \(read L1\)/u);
	assert.doesNotMatch(workingSetSection, /\/other\/config\.ts \([^)]*edited/u);
	assert.match(workingSetSection, /\/repo\/src\/failed-core\.ts \(read L1-2\)/u);
	assert.doesNotMatch(workingSetSection, /\/repo\/src\/failed-core\.ts \([^)]*edited/u);
	assert.doesNotMatch(workingSetSection, /nested-fail\.ts|invalid-host/u);
	const details = record(compaction["details"]);
	assert.equal(details["posthorse"], 1);
	assert.equal(details["reason"], "threshold");
	assert.deepEqual(details["modifiedFiles"], [
		"/repo/src/patched.ts",
		"/repo/src/nbsp\u00A0file.ts",
		"/repo/src/created.ts",
	]);
	assert.deepEqual(details["readFiles"], [
		"/repo/src/inspected.ts",
		"/repo/src/failed-core.ts",
		"/other/config.ts",
	]);
});

await test("retained nested codemode change_dir + edit resolves against nested dir without rendering in compacted working set", () => {
	const branch: EntryLike[] = [
		{
			type: "message",
			id: "u-ret",
			timestamp: "2026-12-13T11:00:00Z",
			message: { role: "user", content: "Edit inside /other via codemode." },
		},
		...codemodeEntry("ret-cm", "cm-ret", [
			{ id: "cd-1", name: "change_dir", arguments: { path: "/other" }, status: "ok" },
			{ id: "ed-1", name: "edit", arguments: { path: "retained-rel.ts" }, status: "ok" },
		]),
	];
	const recovery = buildAutoRecovery(branch, projectEntries(branch), MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["a-ret-cm", "r-ret-cm"]),
		cwd: "/repo",
		fileOps: { edited: new Set(["retained-rel.ts"]) },
	});
	assert.doesNotMatch(recovery.handoff, /Working set \(/u);
	assert.deepEqual(recovery.fileLists.modifiedFiles, ["/other/retained-rel.ts"]);
});

await test("post-cut retained codemode edit under /other does not confirm a pre-cut failed edit of the same relative path under /repo", () => {
	const branch: EntryLike[] = [
		{
			type: "message",
			id: "u-pre",
			timestamp: "2026-12-13T12:00:00Z",
			message: { role: "user", content: "Edit config.ts in /repo." },
		},
		...codemodeEntry(
			"pre-cm",
			"cm-pre",
			[{ id: "ed-pre", name: "edit", arguments: { path: "config.ts" }, status: "error" }],
			"failed",
		),
		{
			type: "message",
			id: "u-cut",
			timestamp: "2026-12-13T12:05:00Z",
			message: { role: "user", content: "Now edit config.ts in /other." },
		},
		...codemodeEntry("post-cm", "cm-post", [
			{ id: "cd-post", name: "change_dir", arguments: { path: "/other" }, status: "ok" },
			{ id: "ed-post", name: "edit", arguments: { path: "config.ts" }, status: "ok" },
		]),
	];
	const recovery = buildAutoRecovery(branch, projectEntries(branch), MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["u-cut", "a-post-cm", "r-post-cm"]),
		preparedFirstKeptEntryId: "u-cut",
		cwd: "/repo",
		fileOps: { edited: new Set(["config.ts"]) },
	});
	assert.deepEqual(recovery.fileLists.modifiedFiles, []);
});

await test("canonicalizes session-local note keys across absPath and bare nested codemode touches", () => {
	const notesRoot = "/workspace/vice-metal/.pi/notes";
	const binding: NoteBinding = {
		version: 1,
		kind: "project",
		owner: { id: "sess-1", timestamp: "2026-12-10T00:00:00.000Z" },
		root: notesRoot,
		scope: "",
	};
	const touchEntry = (
		id: string,
		toolCallId: string,
		path: string,
		kind: "read" | "write",
	): EntryLike => ({
		type: "custom",
		id,
		customType: NOTES_TOUCH,
		data: {
			version: 1,
			owner: binding.owner,
			scope: { root: notesRoot, scope: "" },
			rootToolCallId: "cm-1",
			toolCallId,
			files: [{ root: notesRoot, scope: "", path, kind }],
		},
	});
	const entries: EntryLike[] = [
		{ type: "custom", id: "b1", customType: NOTES_BINDING, data: binding },
		// A second notes directory forces collectTouches().defaultDir to be undefined.
		...toolPair(
			"other",
			"call-other",
			"notes",
			{ op: "read", path: "other.md" },
			{ isError: false, text: "File: /other-repo/.pi/notes/other.md\ncontent" },
		),
		{
			type: "message",
			id: "5603404d",
			message: {
				role: "toolResult",
				toolCallId: "cm-1",
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text: "ok" }],
				nestedCalls: {
					calls: [
						{
							id: "n-write",
							name: "notes",
							arguments: { op: "write", path: "frame-throughput.md", content: "v1" },
							status: "ok",
						},
						{
							id: "n-read",
							name: "notes",
							arguments: { op: "read", path: "perf-2x.md" },
							status: "ok",
						},
					],
				},
			},
		},
		touchEntry("t1", "n-write", "frame-throughput.md", "write"),
		touchEntry("t2", "n-read", "perf-2x.md", "read"),
	];
	const section = requireValue(
		sessionNotesEvidence(entries, entries, projectEntries(entries), {
			retained: new Set(),
			span: undefined,
			notes: {
				binding,
				entries,
				bindings: [binding],
				destination: notesRoot,
				fork: undefined,
			},
		}).section(2_000),
	);
	const lines = section.split("\n");
	assert.equal(
		lines.filter((line) => line.startsWith("- ") && line.includes("frame-throughput.md"))
			.length,
		1,
		section,
	);
	assert.equal(
		lines.filter((line) => line.startsWith("- ") && line.includes("perf-2x.md")).length,
		1,
		section,
	);
	assert.ok(lines.some((line) => line.includes("/other-repo/.pi/notes/other.md")));
});
