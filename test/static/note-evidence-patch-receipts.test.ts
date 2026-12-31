import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import type { EntryLike } from "../../src/core-contracts.ts";
import { sessionNoteTouches } from "../../src/note-evidence.ts";
import { noteOperations, verifiedNoteOperations } from "../../src/note-tool-effects.ts";
import { scope, evidence } from "./note-evidence-fixture.ts";

await test("note guards associate a move only with the immediately preceding update header", () => {
	for (const newline of ["\n", "\r\n", "\r"]) {
		const patch = (headers: readonly string[]) =>
			["*** Begin Patch", ...headers, "*** End Patch"].join(newline);
		assert.deepEqual(
			noteOperations(
				"apply_patch",
				patch(["*** Update File: source", "*** Move to: target"]),
			),
			[
				{ path: "source", action: "delete" },
				{ path: "target", action: "create" },
			],
		);
		for (const { header, action } of [
			{ header: "*** Add File: source", action: "create" },
			{ header: "*** Delete File: source", action: "delete" },
		]) {
			assert.deepEqual(
				noteOperations("apply_patch", patch([header, "*** Move to: target"])),
				[{ path: "source", action }],
			);
		}
		assert.deepEqual(noteOperations("apply_patch", patch(["*** Move to: target"])), []);
		assert.deepEqual(
			noteOperations(
				"apply_patch",
				patch(["*** Update File: source", "@@", "*** Move to: target"]),
			),
			[{ path: "source", action: "edit" }],
		);
	}
});

await test("apply_patch relative update after a move in the same batch stays classified as edit", () => {
	const movedSource = "/workspace/src/old.ts";
	const movedDest = "/workspace/src/new.ts";
	const noteTarget = "/workspace/.pi/notes/task.md";
	const patchArgs = {
		input: [
			"*** Begin Patch",
			"*** Update File: src/old.ts",
			"*** Move to: src/new.ts",
			"@@",
			"-a",
			"+b",
			"*** Update File: .pi/notes/task.md",
			"@@",
			"-old line",
			"+new line",
			"*** End Patch",
		].join("\n"),
	};
	const patchDetails = {
		modifiedFiles: [movedSource, movedDest, noteTarget],
		files: [
			{
				path: movedSource,
				moveTo: movedDest,
				operation: "move",
				status: "applied",
				bytesAfter: 2,
			},
			{
				path: noteTarget,
				operation: "patch",
				status: "applied",
				bytesAfter: 9,
			},
		],
	};
	assert.deepEqual(
		verifiedNoteOperations("apply_patch", patchArgs, {
			isError: false,
			details: patchDetails,
		}),
		[
			{ path: movedSource, action: "delete" },
			{ path: movedDest, action: "create" },
			{ path: noteTarget, action: "edit" },
		],
	);
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "call-patch",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-patch",
						name: "apply_patch",
						arguments: patchArgs,
					},
				],
			},
		},
		{
			type: "message",
			id: "result-patch",
			message: {
				role: "toolResult",
				toolCallId: "tc-patch",
				toolName: "apply_patch",
				content: "Patched 2 files",
				details: patchDetails,
			},
		},
	];
	const input = evidence(entries);
	assert.deepEqual(
		sessionNoteTouches(input).touches.map(({ notePath, kind }) => [notePath, kind]),
		[["task.md", "partial-write"]],
	);
});

await test("apply_patch treats the intermediate destination of chained moves as a deletion", () => {
	const a = join(scope.root, "a.md");
	const b = join(scope.root, "b.md");
	const c = join(scope.root, "c.md");
	const input = {
		input: `*** Begin Patch\n*** Update File: ${a}\n*** Move to: ${b}\n*** Update File: ${b}\n*** Move to: ${c}\n*** End Patch`,
	};
	assert.deepEqual(
		verifiedNoteOperations("apply_patch", input, {
			isError: false,
			details: {
				modifiedFiles: [a, b, c],
				files: [
					{ path: a, moveTo: b, operation: "move", status: "applied", bytesAfter: 10 },
					{ path: b, moveTo: c, operation: "move", status: "applied", bytesAfter: 10 },
				],
			},
		}),
		[
			{ path: a, action: "delete" },
			{ path: b, action: "delete" },
			{ path: c, action: "create" },
		],
	);
});

await test("a move receipt recognizes normalized destination paths without a matching operation", () => {
	const from = `${scope.root}/first.md`;
	const to = `${scope.root}/final.md`;
	assert.deepEqual(
		verifiedNoteOperations("apply_patch", "", {
			isError: true,
			details: {
				modifiedFiles: [from, to],
				files: [
					{
						path: `${scope.root}/./first.md`,
						moveTo: `${scope.root}/dir/../final.md`,
						operation: "move",
						bytesAfter: 0,
					},
				],
			},
		}),
		[
			{ path: from, action: "delete" },
			{ path: to, action: "create" },
		],
	);
});

await test("repeated paths use the last action and a clear needs matching byte evidence", () => {
	const path = `${scope.root}/task.md`;
	const files = [
		{ path, content: "old" },
		{ path: `${scope.root}/./task.md`, content: "" },
	];
	const committed = (bytesAfter: number) =>
		verifiedNoteOperations(
			"write_files",
			{ files },
			{
				isError: false,
				details: {
					modifiedFiles: [path],
					files: [
						{ path, operation: "rewrite", bytesAfter: 99 },
						{ path, operation: "rewrite", bytesAfter },
					],
				},
			},
		);
	assert.deepEqual(committed(3), [{ path, action: "clear" }]);
	assert.deepEqual(committed(4), [{ path, action: "write" }]);

	const partial = verifiedNoteOperations(
		"write_files",
		{
			files: [
				{ path: "missing-relative.md", content: "" },
				{ path: "task.md", content: "new" },
			],
		},
		{
			isError: true,
			details: {
				modifiedFiles: [path],
				files: [{ path, operation: "rewrite", bytesAfter: 3 }],
			},
		},
	);
	assert.deepEqual(partial, [{ path, action: "write" }]);
});
