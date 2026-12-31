import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { MAX_HANDOFF_CHARS, type EntryLike } from "../../src/core-contracts.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { FILE_TARGET } from "../../src/core-tool-paths.ts";
import { sessionHasChangeDir, workingSet } from "../../src/recovery-working-set.ts";
import {
	cwd,
	handoff,
	indexLines,
	operation,
	recover,
	reply,
} from "./recovery-working-set-fixture.ts";

await test("nested covered receipts stay out of the index and prepared failures are reconciled", () => {
	const [launch, result] = operation(
		"script",
		"codemode",
		{},
		{
			details: {
				calls: [
					{
						name: "write",
						status: "ok",
						error: "disk full",
						arguments: { path: "failed.ts" },
					},
					{
						name: "edit",
						status: "ok",
						isError: true,
						arguments: { path: "also-failed.ts" },
					},
					{ name: "edit", input: { path: "covered.ts" } },
				],
			},
		},
	);
	const caller = { ...launch, retained: false, prepared: true, cwd };
	const receipt = { ...result, retained: false, prepared: false, cwd };
	const fileOps = { written: ["failed.ts"], edited: ["also-failed.ts"] };
	const hidden = workingSet([caller, receipt], new Set(), 2_000, { cwd, fileOps });
	assert.deepEqual(hidden.fileLists.modifiedFiles, [join(cwd, "covered.ts")]);
	assert.deepEqual(indexLines(hidden.index ?? ""), [`${join(cwd, "covered.ts")} (edited)`]);
	const covered = workingSet([caller, receipt], new Set([receipt]), 2_000, { cwd, fileOps });
	assert.deepEqual(covered.fileLists, hidden.fileLists);
	assert.equal(covered.index, undefined);
});

await test("background codemode completions reconcile prepared paths and retained coverage", () => {
	const base = join(cwd, "project");
	const target = join(base, "@literal");
	const read = join(base, "sub", "input");
	const completion = {
		type: "custom_message",
		id: "receipt",
		customType: "codemode-background",
		content: "completed",
		details: {
			runId: "job",
			nestedCalls: {
				calls: [
					{ id: "job/1", name: "write", status: "ok", arguments: { path: "@literal" } },
					{ id: "job/2", name: "write", status: "error", arguments: { path: "failed" } },
					{ id: "job/3", name: "change_dir", status: "ok", arguments: { path: "sub" } },
					{ id: "job/4", name: "read", status: "ok", arguments: { path: "input" } },
				],
			},
		},
	};
	const entries = [
		{
			type: "custom_message",
			id: "cwd",
			customType: "change-working-dir:context",
			details: { cwd: base },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "job/1", path: target },
		},
		...operation("job", "codemode", { code: "background" }),
		// The final snapshot is delivered before the background receipt. Start replay at
		// the linked caller's directory so the nested change isn't applied twice.
		{
			type: "custom_message",
			id: "moved",
			customType: "change-working-dir:context",
			details: { cwd: join(base, "sub") },
		},
		completion,
	];
	const projected = entries.map((sourceEntry) => {
		if (sourceEntry === completion) {
			return { sourceEntry, messages: [{ ...completion, role: "custom" }] };
		}
		const message = "message" in sourceEntry ? sourceEntry.message : undefined;
		return { sourceEntry, messages: message === undefined ? [] : [message] };
	});
	for (const retained of [false, true]) {
		const result = buildAutoRecovery(entries, projected, MAX_HANDOFF_CHARS, {
			cwd,
			ownerQuestionRegistered: false,
			retainedEntryIds: new Set(retained ? ["receipt"] : []),
			fileOps: { written: ["@literal", "failed"], read: ["input"] },
		});
		assert.deepEqual(result.fileLists, { modifiedFiles: [target], readFiles: [read] });
		assert.deepEqual(
			indexLines(result.handoff),
			retained ? [] : [`${read} (read)`, `${target} (edited)`],
		);
	}
});

await test("nested file tools resolve against the directory at each call, not the final receipt", () => {
	const destination = join(cwd, "next");
	const script = operation(
		"script",
		"codemode",
		{ code: "Read across directories" },
		{
			nestedCalls: {
				calls: [
					{ name: "read", status: "ok", arguments: { path: "README.md" } },
					{ name: "change_dir", status: "ok", arguments: { path: "next" } },
					{ name: "change_dir", status: "error", arguments: { path: "missing" } },
					{ name: "read", status: "ok", arguments: { path: "README.md" } },
					{ name: "change_dir", status: "ok" },
					{ name: "read", status: "ok", arguments: { path: "unknown.md" } },
					{ name: "change_dir", status: "ok", arguments: { path: destination } },
					{ name: "edit", status: "ok", arguments: { path: "README.md" } },
				],
			},
		},
	);
	const receiptDirectory = {
		type: "custom_message",
		id: "cwd-change",
		customType: "change-working-dir:context",
		details: { cwd: destination },
	};
	const entries = [
		...script.slice(0, 1),
		receiptDirectory,
		...script.slice(1),
		reply("answered"),
	];
	assert.deepEqual(indexLines(handoff(entries)), [
		`${join(destination, "README.md")} (read; edited)`,
		`${join(cwd, "README.md")} (read)`,
	]);
});

await test("namespaced nested and outer tools cannot claim local paths or directory changes", () => {
	const change = {
		name: "change_dir",
		status: "ok",
		arguments: { path: join(cwd, "foreign") },
	};
	const nestedCalls = {
		calls: [
			{ ...change, namespace: "server" },
			{ name: "write", namespace: "server", status: "ok", arguments: { path: "remote.ts" } },
			{ name: "write", status: "ok", arguments: { path: "local.ts" } },
		],
	};
	const spoofed = {
		calls: [change, { name: "write", status: "ok", arguments: { path: "spoofed.ts" } }],
	};
	const entries: EntryLike[] = [
		...operation("local", "codemode", {}, { nestedCalls }),
		reply("foreign-outer", [
			{ type: "toolCall", id: "foreign", name: "codemode", namespace: "server" },
		]),
		{
			type: "message",
			id: "foreign-result",
			message: {
				role: "toolResult",
				toolCallId: "foreign",
				toolName: "codemode",
				nestedCalls: spoofed,
			},
		},
		{
			type: "message",
			id: "namespaced-result",
			message: {
				role: "toolResult",
				toolCallId: "unlinked",
				toolName: "codemode",
				namespace: "server",
				nestedCalls: spoofed,
			},
		},
		reply("answered"),
	];
	const result = recover(entries);
	assert.deepEqual(indexLines(result.handoff), [`${join(cwd, "local.ts")} (edited)`]);
	assert.equal(sessionHasChangeDir(entries), false);
	assert.deepEqual(result.fileLists.modifiedFiles, [join(cwd, "local.ts")]);
});

await test("a namespaced background launch cannot claim local paths or directory changes", () => {
	const completion = {
		type: "custom_message",
		id: "background",
		customType: "codemode-background",
		display: true,
		content: "Script completed.",
		details: {
			runId: "script",
			nestedCalls: {
				calls: [
					{ name: "change_dir", status: "ok", arguments: { path: "sub" } },
					{ name: "edit", status: "ok", arguments: { path: "file.ts" } },
				],
			},
		},
	};
	for (const namespace of ["mcp", undefined]) {
		const launch = reply("launch", [
			{ type: "toolCall", id: "script", name: "codemode", namespace },
		]);
		const entries = [launch, completion];
		const projected = [
			{ sourceEntry: launch, messages: launch.message === undefined ? [] : [launch.message] },
			{
				sourceEntry: completion,
				messages: [{ role: "custom", content: completion.content }],
			},
		];
		const result = buildAutoRecovery(entries, projected, MAX_HANDOFF_CHARS, {
			cwd,
			ownerQuestionRegistered: false,
		});
		assert.equal(sessionHasChangeDir(entries), namespace === undefined);
		const expected = join(cwd, "sub", "file.ts");
		assert.deepEqual(
			indexLines(result.handoff),
			namespace === undefined ? [`${expected} (edited)`] : [],
		);
		assert.deepEqual(result.fileLists.modifiedFiles, namespace === undefined ? [expected] : []);
	}
});

await test("an orphaned failed nested directory change leaves the receipt cwd intact", () => {
	const completion = {
		type: "custom_message",
		id: "receipt",
		customType: "codemode-background",
		display: true,
		content: "Completed with a failed directory change.",
		details: {
			runId: "absent",
			nestedCalls: {
				calls: [
					{ name: "change_dir", status: "error", arguments: { path: "missing" } },
					{ name: "edit", status: "ok", arguments: { path: "local.ts" } },
				],
			},
		},
	};
	const result = buildAutoRecovery(
		[completion],
		[
			{
				sourceEntry: completion,
				messages: [{ role: "custom", content: completion.content }],
			},
		],
		MAX_HANDOFF_CHARS,
		{ cwd, ownerQuestionRegistered: false },
	);
	assert.deepEqual(indexLines(result.handoff), [`${join(cwd, "local.ts")} (edited)`]);
	assert.deepEqual(result.fileLists.modifiedFiles, [join(cwd, "local.ts")]);
});

await test("nested receipts honor previews and partial edits in each journal representation", () => {
	const calls = [
		{ name: "change_dir", status: "ok", arguments: { path: "sub" } },
		{
			name: "apply_patch",
			status: "ok",
			arguments: { input: "*** Begin Patch\n*** Add File: preview.ts\n+x\n*** End Patch" },
			details: { preview: true },
		},
		{
			name: "replace_text",
			status: "ok",
			arguments: { files: [{ path: "failed.ts" }, { path: "modified.ts" }] },
			details: { error: "One edit failed", modifiedFiles: ["modified.ts"] },
		},
		{
			name: "write_files",
			status: "ok",
			arguments: { files: [{ path: "skipped.ts" }, { path: "written.ts" }] },
			result: { error: "One write failed", modifiedFiles: ["written.ts"] },
		},
	];
	for (const receipt of [
		{ nestedCalls: { calls } },
		{ details: { calls } },
		{
			details: { nestedCalls: { calls } },
		},
	]) {
		const entries = [...operation("batch", "codemode", {}, receipt), reply("answered")];
		const result = recover(entries);
		assert.deepEqual(indexLines(result.handoff), [
			`${join(cwd, "sub", "written.ts")} (edited)`,
			`${join(cwd, "sub", "modified.ts")} (edited)`,
		]);
		assert.deepEqual(result.fileLists.modifiedFiles, [
			join(cwd, "sub", "modified.ts"),
			join(cwd, "sub", "written.ts"),
		]);
		assert.equal(sessionHasChangeDir(entries), true);
	}
});
