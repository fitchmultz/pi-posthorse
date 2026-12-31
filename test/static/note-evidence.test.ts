import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import type { EntryLike } from "../../src/core-contracts.ts";
import { FILE_TARGET } from "../../src/core-tool-paths.ts";
import { sessionNoteTouches } from "../../src/note-evidence.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { scope, owner, record, evidence } from "./note-evidence-fixture.ts";

await test("bare writes use branch file targets even when custom entries project no messages", () => {
	const notePath = "task\u00a0plan.md";
	const path = join(scope.root, notePath);
	const call = {
		type: "toolCall",
		id: "write",
		name: "write",
		arguments: { path, content: "plan" },
	};
	const entries: EntryLike[] = [
		{ type: "message", id: "call", message: { role: "assistant", content: [call] } },
		record("touch", call.id, [{ ...scope, path: notePath, kind: "write" }], call.id),
		{
			type: "custom",
			id: "target",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: call.id, path },
		},
		{
			type: "message",
			id: "result",
			message: { role: "toolResult", toolName: "write", toolCallId: call.id, isError: false },
		},
	];
	const input = evidence(entries);
	assert.deepEqual(
		sessionNoteTouches(input).touches.map((touch) => [touch.notePath, touch.kind, touch.owner]),
		[[notePath, "full-write", owner]],
	);
	const projected = input.projected.map((item) =>
		item.sourceEntry.id === "result" ? { ...item, messages: [] } : item,
	);
	assert.deepEqual(sessionNoteTouches({ ...input, projected }).touches, []);
});

await test("native note inference follows recorded targets rather than an aliased argument", () => {
	const path = `${scope.root}/plain name.md`;
	const exact = `${scope.root}/\u3000plain\u00a0name.md\u202f`;
	const entries = [exact, "/workspace/@.pi/notes/plain name.md"].flatMap<EntryLike>(
		(workingTarget, index) => {
			const id = `write-${index}`;
			const call = {
				type: "toolCall",
				id,
				name: "write",
				arguments: { path, content: "kept" },
			};
			return [
				{ type: "message", id, message: { role: "assistant", content: [call] } },
				{
					type: "message",
					id: `${id}-result`,
					message: {
						role: "toolResult",
						toolCallId: id,
						toolName: "write",
						details: { workingPath: path, workingTarget },
					},
				},
			];
		},
	);
	assert.deepEqual(
		sessionNoteTouches(evidence(entries)).touches.map((touch) => [
			touch.absPath,
			touch.notePath,
		]),
		[[exact, "\u3000plain\u00a0name.md\u202f"]],
	);
});

await test("absolute write_files receipts prove retained full writes despite aliased inputs", () => {
	const files = [
		{ path: "~/.pi/notes/note-a.md", mode: "create", content: "home checkpoint" },
		{ path: "note-b.md", mode: "replace", content: "relative checkpoint" },
		{ path: "./note-c.md", mode: "replace", content: "rewritten checkpoint" },
		{ path: "cleared.md", mode: "replace", content: "" },
	];
	const receipts = [
		["/home/user/.pi/notes/note-a.md", "create", 15],
		[`${scope.root}/note-b.md`, "replace", 19],
		[`${scope.root}/note-c.md`, "rewrite", 20],
		[`${scope.root}/cleared.md`, "rewrite", 0],
	] as const;
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "batch-call",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "batch", name: "write_files", arguments: { files } },
				],
			},
		},
		{
			type: "message",
			id: "batch-result",
			message: {
				role: "toolResult",
				toolCallId: "batch",
				toolName: "write_files",
				details: {
					modifiedFiles: receipts.map(([path]) => path),
					files: receipts.map(([path, operation, bytesAfter]) => ({
						path,
						operation,
						bytesAfter,
						status: "applied",
					})),
				},
			},
		},
	];
	const input = { ...evidence(entries), retained: new Set(["batch-call", "batch-result"]) };
	assert.deepEqual(
		sessionNoteTouches(input).touches.map(({ notePath, kind }) => [notePath, kind]),
		[
			["note-a.md", "full-write"],
			["note-b.md", "full-write"],
			["note-c.md", "full-write"],
			["cleared.md", "clear"],
		],
	);
	const rendered = sessionNotesEvidence(entries, entries, input.projected, {
		retained: input.retained,
		span: { firstId: "batch-call", lastId: "batch-result" },
	}).section(10_000);
	assert.match(rendered ?? "", /latest full write .* already visible above at entry batch-call/u);
	assert.doesNotMatch(rendered ?? "", /partial edits|read full note|cleared\.md/u);
});

for (const withArguments of [false, true]) {
	await test(`completed clear/delete effects replace adoption without losing other files (arguments=${withArguments})`, () => {
		const entries: EntryLike[] = [
			record("adopt-clear", "edit", [{ ...scope, path: "clear.md", kind: "adopt" }]),
			record("adopt-delete", "edit", [{ ...scope, path: "delete.md", kind: "adopt" }]),
			record("separate-adoption", "edit", [{ ...scope, path: "keep.md", kind: "adopt" }]),
			record("finished", "edit", [
				{ ...scope, path: "clear.md", kind: "clear" },
				{ ...scope, path: "delete.md", kind: "delete" },
			]),
			{
				type: "message",
				id: "receipt",
				message: {
					role: "toolResult",
					toolName: "codemode",
					toolCallId: "batch",
					content: "Finished",
					nestedCalls: {
						calls: [
							{
								id: "edit",
								name: "replace_text",
								status: "ok",
								...(withArguments
									? {
											arguments: {
												files: [
													{
														path: "/workspace/.pi/notes/clear.md",
														edits: [
															{
																oldText: "small existing note",
																newText: "",
															},
														],
													},
												],
											},
										}
									: {}),
							},
						],
					},
				},
			},
		];
		const input = evidence(entries);
		const touches = sessionNoteTouches(input).touches;
		assert.deepEqual(
			touches.map(({ notePath, kind }) => [notePath, kind]),
			[
				["keep.md", "observed-write"],
				["clear.md", "clear"],
				["delete.md", "clear"],
			],
		);
		const rendered = sessionNotesEvidence(entries, entries, input.projected, {
			retained: input.retained,
			span: undefined,
		}).section(10_000);
		assert.doesNotMatch(rendered ?? "", /clear\.md|delete\.md/u);
		assert.match(rendered ?? "", /keep\.md/u);
	});
}

await test("same-receipt calls replay a clear before a later write", () => {
	const entries: EntryLike[] = [
		record("clear", "first", [{ ...scope, path: "task.md", kind: "clear" }]),
		record("write", "second", [{ ...scope, path: "task.md", kind: "write" }]),
		{
			type: "message",
			id: "receipt",
			message: {
				role: "toolResult",
				toolName: "codemode",
				toolCallId: "batch",
				content: "Finished",
				nestedCalls: {
					calls: [
						{
							id: "first",
							name: "notes",
							status: "ok",
							arguments: { op: "write", path: "task.md", content: "" },
							result: "Wrote /workspace/.pi/notes/task.md",
						},
						{
							id: "second",
							name: "notes",
							status: "ok",
							arguments: { op: "write", path: "task.md", content: "restored" },
							result: "Wrote /workspace/.pi/notes/task.md",
						},
					],
				},
			},
		},
	];
	const input = evidence(entries);
	const touches = sessionNoteTouches(input).touches;
	assert.deepEqual(
		touches.map(({ kind }) => kind),
		["clear", "observed-write"],
	);
	assert.match(
		sessionNotesEvidence(entries, entries, input.projected, {
			retained: input.retained,
			span: undefined,
		}).section(10_000) ?? "",
		/Active note \(written\): task\.md/u,
	);
});

await test("rollover recovers notes written in a background codemode completion", () => {
	const done: EntryLike = {
		type: "custom_message",
		id: "completed",
		customType: "codemode-background",
		display: true,
		content: "Background run finished",
		details: {
			runId: "script",
			isError: false,
			nestedCalls: {
				complete: true,
				calls: [
					{
						id: "script/1",
						name: "notes",
						status: "ok",
						arguments: { op: "write", path: "task.md", content: "resume here" },
					},
					{
						id: "script/2",
						name: "notes",
						status: "error",
						arguments: { op: "write", path: "failed.md", content: "failed" },
					},
				],
			},
		},
	};
	const input = evidence([done]);
	const projected = [
		{
			sourceEntry: done,
			messages: [{ role: "custom", customType: done.customType, details: done.details }],
		},
	];
	const rendered = sessionNotesEvidence(input.branch, input.allEntries, projected, {
		retained: new Set(["completed"]),
		span: undefined,
	}).section(10_000);
	assert.match(rendered ?? "", /Active note \(written\): task\.md.*read this note now/u);
	assert.doesNotMatch(rendered ?? "", /failed\.md/u);
});

await test("write_files empty replacement preserving a 3-byte UTF-8 BOM stays classified as clear", () => {
	const target = "/workspace/.pi/notes/bom-clear.md";
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "call-bom",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-bom",
						name: "write_files",
						arguments: {
							files: [{ path: target, content: "", mode: "replace" }],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "result-bom",
			message: {
				role: "toolResult",
				toolCallId: "tc-bom",
				toolName: "write_files",
				content: "Replaced bom-clear.md",
				details: {
					modifiedFiles: [target],
					files: [
						{ path: target, operation: "rewrite", status: "applied", bytesAfter: 3 },
					],
				},
			},
		},
	];
	const input = evidence(entries);
	assert.deepEqual(
		sessionNoteTouches(input).touches.map(({ notePath, kind }) => [notePath, kind]),
		[["bom-clear.md", "clear"]],
	);
});
