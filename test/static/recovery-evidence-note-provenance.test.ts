import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAutoRecovery } from "../../src/recovery.ts";
import type { EntryLike } from "../../src/core-contracts.ts";
import { collectTouches } from "../../src/recovery-note-touches.ts";

/** The record describes discarded receipts. Unseen media stays in the live tail instead. */
function discardedHandoff(entries: readonly EntryLike[]): string {
	const projected = entries.flatMap((sourceEntry) =>
		sourceEntry.message === undefined ? [] : [{ sourceEntry, messages: [sourceEntry.message] }],
	);
	return buildAutoRecovery(entries, projected, 20_000, { ownerQuestionRegistered: false })
		.handoff;
}

function touchesOf(entries: readonly (EntryLike & { readonly id: string })[]) {
	return collectTouches(
		entries.map((entry) => ({
			entry,
			entryId: entry.id,
			inRetained: false,
		})),
		new Set(),
		new Map(),
	);
}

await test("nested note touches require a local call without a failure status", () => {
	const { touches } = touchesOf([
		{
			type: "message",
			id: "batch",
			message: {
				role: "toolResult",
				toolName: "codemode",
				details: {
					calls: [
						...["cancelled", "failed", "timed_out", "skipped", "ok", undefined].map(
							(status) => ({
								name: "notes",
								status,
								arguments: { op: "write", path: `${status ?? "legacy"}.md` },
							}),
						),
						{
							name: "write",
							namespace: "remote",
							status: "ok",
							arguments: { path: "/workspace/.pi/notes/remote.md" },
						},
					],
				},
			},
		},
	]);
	assert.deepEqual(
		touches.map(({ notePath }) => notePath),
		["ok.md", "legacy.md"],
	);
});

await test("a direct local notes call requires a matching local notes result", () => {
	const call = {
		type: "message",
		id: "call",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					name: "notes",
					id: "write",
					arguments: { op: "write", path: "task.md", content: "state" },
				},
			],
		},
	};
	for (const attribution of [{ toolName: "notes", namespace: "remote" }, { toolName: "other" }]) {
		const { touches } = touchesOf([
			call,
			{
				type: "message",
				id: "result",
				message: { role: "toolResult", toolCallId: "write", ...attribution },
			},
		]);
		assert.deepEqual(touches, []);
	}
});

await test("foreign calls and receipts cannot claim local note writes or nested note actions", () => {
	for (const [tool, callNamespace, resultNamespace] of [
		["write", "mcp", undefined],
		["write", undefined, "mcp"],
		["codemode", "mcp", undefined],
		["codemode", undefined, "mcp"],
		["write", undefined, undefined],
		["codemode", undefined, undefined],
	] as const) {
		const { touches } = touchesOf([
			{
				type: "message",
				id: "call",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: tool,
							id: "invoke",
							namespace: callNamespace,
							arguments: { path: "/workspace/.pi/notes/direct.md", content: "state" },
						},
					],
				},
			},
			{
				type: "message",
				id: "result",
				message: {
					role: "toolResult",
					toolName: tool,
					toolCallId: "invoke",
					namespace: resultNamespace,
					nestedCalls: {
						calls:
							tool === "codemode"
								? [
										{
											name: "notes",
											status: "ok",
											arguments: { op: "write", path: "nested.md" },
										},
									]
								: [],
					},
				},
			},
		]);
		assert.deepEqual(
			touches.map(({ notePath }) => notePath),
			callNamespace === undefined && resultNamespace === undefined
				? [tool === "write" ? "direct.md" : "nested.md"]
				: [],
			`${tool}: caller ${callNamespace ?? "local"}, receipt ${resultNamespace ?? "local"}`,
		);
	}
});

await test("background note touches require an unnamespaced launch when its caller is known", () => {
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
					{ name: "notes", status: "ok", arguments: { op: "write", path: "task.md" } },
				],
			},
		},
	};
	for (const namespace of ["mcp", undefined]) {
		const { touches } = touchesOf([
			{
				type: "message",
				id: "launch",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "script", name: "codemode", namespace }],
				},
			},
			completion,
		]);
		assert.deepEqual(
			touches.map(({ kind, notePath, receiptId }) => ({ kind, notePath, receiptId })),
			namespace === undefined
				? [{ kind: "observed-write", notePath: "task.md", receiptId: "background" }]
				: [],
		);
	}
});

await test("note evidence rejects parent segments and infers directories from normalized relative paths", () => {
	const root = "/workspace/project-notes";
	for (const path of ["sub/./task.md", "sub//task.md", "sub/.."]) {
		const valid = path !== "sub/..";
		const { touches, defaultDir } = touchesOf([
			{
				type: "message",
				id: "call",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "notes",
							id: "write",
							arguments: { op: "write", path },
						},
					],
				},
			},
			{
				type: "message",
				id: "result",
				message: {
					role: "toolResult",
					toolName: "notes",
					toolCallId: "write",
					content: valid ? `Wrote ${root}/sub/task.md` : "Done.",
				},
			},
		]);
		assert.equal(defaultDir, valid ? root : undefined);
		assert.deepEqual(
			touches.map(({ notePath }) => notePath),
			valid ? ["sub/task.md"] : [],
		);
	}
});

await test("automatic recovery keeps verified paths from a partially failed editing receipt", () => {
	const source = "/workspace/.pi/notes/source.md";
	const destination = "/workspace/.pi/notes/copied.md";
	const entries = [
		{
			type: "message",
			id: "move-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "move",
						name: "apply_patch",
						arguments: {
							input: `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-old\n+new\n*** Delete File: /workspace/.pi/notes/unattempted.md\n*** End Patch`,
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "move-receipt",
			message: {
				role: "toolResult",
				toolName: "apply_patch",
				toolCallId: "move",
				isError: true,
				content: "The destination committed but the move did not finish.",
				details: {
					modifiedFiles: [destination],
					files: [
						{ path: source, moveTo: destination, operation: "move", status: "failed" },
						{
							path: "/workspace/.pi/notes/unattempted.md",
							operation: "delete",
							status: "unattempted",
						},
						{
							path: "/workspace/.pi/notes/uncertain.md",
							operation: "edit",
							status: "uncertain",
						},
					],
				},
			},
		},
	];
	const projected = entries.map((sourceEntry) => ({
		sourceEntry,
		messages: [sourceEntry.message],
	}));
	const handoff = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
	}).handoff;
	assert.match(handoff, /Active note \(written\): copied\.md/u);
	assert.doesNotMatch(
		handoff,
		/^- (?:Active|Referenced) note.*(?:source\.md|unattempted\.md|uncertain\.md)/mu,
	);
});

await test("notes listings, folder reads, and search results are not note touches, even with receipt-like filenames", () => {
	const header = "Notes directory: /workspace/.pi/notes\n";
	for (const [args, content] of [
		[{ op: "read", path: "subdir", scope: "" }, `${header}subdir/state.md  16B  2026-11-10`],
		[{ op: "list" }, `${header}Wrote draft.md  16B  2026-11-10`],
		[{ op: "search", query: "checkpoint" }, "Appended to draft.md:1: checkpoint"],
	] as const) {
		const { op } = args;
		const handoff = discardedHandoff([
			{
				type: "message",
				id: `${op}-call`,
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: op, name: "notes", arguments: args }],
				},
			},
			{
				type: "message",
				id: `${op}-receipt`,
				message: {
					role: "toolResult",
					toolName: "notes",
					toolCallId: op,
					isError: false,
					content,
				},
			},
		]);
		assert.doesNotMatch(handoff, /^- (?:Active|Referenced) note/mu);
	}
});

await test("automatic recovery ignores relative file-tool note paths whose working directory is unknown", () => {
	const entries = ["relative", "absolute"].flatMap((name) => [
		{
			type: "message",
			id: `${name}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: name,
						name: "read",
						arguments: {
							path:
								name === "relative"
									? ".pi/notes/relative.md"
									: "/workspace/.pi/notes/absolute.md",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: `${name}-receipt`,
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId: name,
				isError: false,
				content: "note text",
			},
		},
	]);
	const projected = entries.map((sourceEntry) => ({
		sourceEntry,
		messages: [sourceEntry.message],
	}));
	const handoff = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
	}).handoff;
	assert.match(
		handoff,
		/Referenced note \(read\): absolute\.md \(\/workspace\/\.pi\/notes\/absolute\.md\)/u,
	);
	assert.doesNotMatch(handoff, /relative\.md/u);
});
