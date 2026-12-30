import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { noteReadHeader, type EntryLike } from "../../src/core-contracts.ts";
import { NOTES_TOUCH } from "../../src/note-scopes.ts";
import { noteOperations } from "../../src/note-tool-effects.ts";
import { collectTouches } from "../../src/recovery-note-touches.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { setup, automaticHandoff, automaticResult } from "../posthorse-helpers.ts";
import { record } from "../harness.ts";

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

await test("a retained note read is recognized by admitted arguments and its original caller", () => {
	const root = "/workspace/.pi/notes";
	const path = "task.md";
	const body = "Current status.";
	const header = noteReadHeader(`${root}/${path}`);
	const write: EntryLike = {
		type: "message",
		id: "write-result",
		message: {
			role: "toolResult",
			toolName: "codemode",
			nestedCalls: {
				calls: [
					{
						name: "notes",
						status: "ok",
						arguments: { op: "write", path, content: body },
						result: `Wrote ${root}/${path}`,
					},
				],
			},
		},
	};
	const effect: EntryLike = {
		type: "custom",
		id: "read-effect",
		customType: NOTES_TOUCH,
		data: {
			version: 1,
			owner: { id: "session", timestamp: "2026-12-29T00:00:00Z" },
			scope: { root, scope: "" },
			rootToolCallId: "read",
			toolCallId: "read",
			files: [{ root, scope: "", path, kind: "read" }],
		},
	};
	const result: EntryLike = {
		type: "message",
		id: "read-result",
		message: {
			role: "toolResult",
			toolName: "notes",
			toolCallId: "read",
			isError: false,
			content: header + body,
			details: {
				kind: "note-read",
				offset: 0,
				end: body.length,
				total: body.length,
				headerLength: header.length,
			},
		},
	};
	for (const edited of [false, true]) {
		const read = {
			type: "toolCall",
			id: "read",
			name: "notes",
			arguments: { op: edited ? "read" : "list", path },
			executionArguments: { op: "read", path },
		};
		const replacement = [{ type: "text", text: "Read the current state." }, read];
		const call: EntryLike = {
			type: "message",
			id: "read-call",
			message: { role: "assistant", content: [read] },
		};
		const edit: EntryLike = {
			type: "context_edit",
			id: "edit",
			targetId: "read-call",
			replacement: { content: replacement },
		};
		const entries = [write, call, effect, result, ...(edited ? [edit] : [])];
		const projected = entries.flatMap((sourceEntry) =>
			sourceEntry.message === undefined
				? []
				: [
						{
							sourceEntry,
							messages: [
								sourceEntry === call && edited
									? { ...sourceEntry.message, content: replacement }
									: sourceEntry.message,
							],
						},
					],
		);
		const section =
			sessionNotesEvidence(entries, entries, projected, {
				retained: new Set(["read-call", "read-result"]),
				span: { firstId: "read-call", lastId: "read-result" },
			}).section(10_000) ?? "";
		assert.match(section, /full note.*entry read-result/u);
		assert.doesNotMatch(section, /read full note now/u);
	}
});

await test("automatic handoff carries trailing synchronous results, with entry ids and no base64", async () => {
	const { handlers, context } = await setup();
	const image = {
		type: "image",
		data: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
		mimeType: "image/png",
	};
	const batch: EntryLike[] = [
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "older-window",
			summary: "FIRST read obsolete-checkpoint.md",
		},
		{
			type: "message",
			id: "owner",
			timestamp: "1",
			message: { role: "user", content: "run the checks" },
		},
		{
			type: "message",
			id: "assistant-1",
			timestamp: "2",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{ type: "text", text: "ASSISTANT PROSE" },
					{
						type: "toolCall",
						id: "call-1",
						name: "bash",
						arguments: { command: "npm test" },
					},
					{
						type: "toolCall",
						id: "call-2",
						name: "read",
						arguments: { path: "missing.txt" },
					},
					{ type: "toolCall", id: "call-3", name: "screenshot", arguments: {} },
				],
			},
		},
		{
			type: "message",
			id: "result-1",
			timestamp: "3",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [
					{
						type: "text",
						text: `3 tests failed FAILURE DETAIL ${"z".repeat(30_000)} FAILURE TAIL`,
					},
				],
			},
		},
		{
			type: "message",
			id: "result-2",
			timestamp: "4",
			message: {
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "read",
				isError: true,
				content: "ENOENT missing.txt",
			},
		},
		{
			type: "message",
			id: "result-3",
			timestamp: "5",
			message: {
				role: "toolResult",
				toolCallId: "call-3",
				toolName: "screenshot",
				content: [image],
			},
		},
	];
	const pending = record(record(automaticResult(handlers, context, batch))["compaction"]);
	assert.equal(pending["firstKeptEntryId"], "assistant-1");
	const handoff = discardedHandoff(batch);
	assert.ok(handoff.length <= 20_000);
	assert.match(
		handoff,
		/Tool result evidence \(current projected window; may already have been received or handled; not current progress\)/,
	);
	assert.match(handoff, /Tool-call entry assistant-1/);
	assert.match(handoff, /\[result entry result-1\]\n3 tests failed FAILURE DETAIL/);
	assert.match(handoff, /Call arguments: \{"command":"npm test"\}/);
	assert.match(handoff, /middle omitted[\s\S]*FAILURE TAIL/);
	assert.match(handoff, /\[error entry result-2\]\nENOENT missing.txt/);
	assert.match(
		handoff,
		/\[result entry result-3\]\n\[1 image: image\/png\] — recover with history read id result-3/,
	);
	assert.doesNotMatch(handoff, /ASSISTANT PROSE|QUJDREVG/);
	assert.ok(
		handoff.indexOf("entry result-1") < handoff.indexOf("entry result-2"),
		"results keep their order",
	);
	assert.ok(handoff.indexOf("entry owner") < handoff.indexOf("Tool result evidence"));
	assert.ok(handoff.indexOf("entry result-3") < handoff.indexOf("older checkpoint"));
	assert.match(handoff, /FIRST read obsolete-checkpoint\.md/);

	for (const stopReason of ["error", "aborted", "length"]) {
		const interrupted = discardedHandoff([
			...batch,
			{
				type: "message",
				id: "assistant-interrupted",
				timestamp: "6",
				message: { role: "assistant", stopReason, content: "I received these results" },
			},
		]);
		assert.match(interrupted, /Tool result evidence/);
		assert.match(interrupted, /entry result-3/);
		assert.doesNotMatch(interrupted, /no model has seen|no model has consumed/);
	}

	const truncatedCall = automaticHandoff(handlers, context, [
		...batch,
		{
			type: "message",
			id: "assistant-length",
			timestamp: "6",
			message: {
				role: "assistant",
				stopReason: "length",
				content: [
					{
						type: "toolCall",
						id: "truncated-call",
						name: "write",
						arguments: { path: "secret" },
					},
				],
			},
		},
		{
			type: "message",
			id: "truncated-result",
			timestamp: "7",
			message: {
				role: "toolResult",
				toolCallId: "truncated-call",
				toolName: "write",
				isError: true,
				content: "not executed",
			},
		},
	]);
	assert.match(truncatedCall, /Tool-call entry assistant-length/);
	assert.match(truncatedCall, /\[error entry truncated-result\]\nnot executed/);
	assert.doesNotMatch(truncatedCall, /entry result-3/);

	const consumed = automaticHandoff(handlers, context, [
		...batch,
		{
			type: "message",
			id: "assistant-2",
			timestamp: "6",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "All done." }],
			},
		},
	]);
	assert.doesNotMatch(consumed, /Tool result evidence|FAILURE DETAIL|ENOENT/);
	assert.match(consumed, /run the checks/);

	const calls = Array.from({ length: 300 }, (_, index) => ({
		type: "toolCall",
		id: `stress-call-${index}`,
		name: "read",
		arguments: { path: `${index}.txt` },
	}));
	const resultIds = calls.map(
		(_, index) => `00000000-0000-7000-8000-${index.toString().padStart(12, "0")}`,
	);
	const stressed = automaticHandoff(handlers, context, [
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "prior",
			summary: "p".repeat(6000),
		},
		{
			type: "message",
			id: "first-owner",
			timestamp: "1",
			message: { role: "user", content: "a".repeat(6000) },
		},
		{
			type: "message",
			id: "latest-owner",
			timestamp: "2",
			message: { role: "user", content: "b".repeat(6000) },
		},
		{
			type: "custom_message",
			id: "latest-input",
			timestamp: "3",
			customType: "intercom",
			content: "c".repeat(6000),
			display: true,
		},
		{
			type: "message",
			id: "stress-assistant",
			timestamp: "4",
			message: { role: "assistant", stopReason: "toolUse", content: calls },
		},
		...calls.map((call, index) => ({
			type: "message",
			id: resultIds[index],
			timestamp: `${index + 5}`,
			message: {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: `result ${index} ${"r".repeat(1000)}`,
			},
		})),
	]);
	assert.ok(stressed.length <= 20_000);
	for (const id of resultIds) {
		assert.match(stressed, new RegExp(`entry ${id}\\]`));
	}
});

await test("retained edited async receipts are excluded by source identity while discarded edits keep history pointers", () => {
	const call = {
		type: "message",
		id: "call-entry",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "receipt-call",
					name: "work",
					async: true,
					arguments: {},
				},
			],
		},
	};
	const result = {
		type: "message",
		id: "result-entry",
		message: {
			role: "toolResult",
			toolCallId: "receipt-call",
			toolName: "work",
			content: "PRIVATE_ORIGINAL_RECEIPT",
		},
	};
	const edit = {
		type: "context_edit",
		id: "edit-entry",
		targetId: result.id,
		replacement: { content: "APPROVED_RECEIPT" },
	};
	const projected = [
		{ sourceEntry: call, messages: [call.message] },
		{
			sourceEntry: result,
			messages: [{ ...result.message, content: edit.replacement.content }],
		},
	];
	const entries = [call, result, edit];
	const discarded = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
	}).handoff;
	assert.match(discarded, /\[result entry edit-entry\]\nAPPROVED_RECEIPT/);
	assert.doesNotMatch(discarded, /PRIVATE_ORIGINAL_RECEIPT/);
	const retained = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set([call.id, result.id]),
	}).handoff;
	assert.doesNotMatch(retained, /Tool result evidence|APPROVED_RECEIPT|PRIVATE_ORIGINAL_RECEIPT/);
});

await test("async receipt recovery shares the handoff header budget across earlier batches", async () => {
	const { handlers, context } = await setup();
	const branch: Record<string, unknown>[] = [
		{
			type: "message",
			id: "owner",
			message: { role: "user", content: "Check prior receipts before taking action." },
		},
	];
	for (let index = 0; index < 600; index++) {
		const id = `00000000-0000-7000-8000-${index.toString().padStart(12, "0")}`;
		branch.push(
			{
				type: "message",
				id: `call-${index}`,
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [
						{
							type: "toolCall",
							id,
							name: "work",
							async: true,
							arguments: { index },
						},
					],
				},
			},
			{
				type: "message",
				id,
				message: {
					role: "toolResult",
					toolCallId: id,
					toolName: "work",
					content: `Receipt ${index} ${"r".repeat(1000)}`,
				},
			},
			{
				type: "message",
				id: `response-${index}`,
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: "Complete" }],
				},
			},
		);
	}
	const handoff = automaticHandoff(handlers, context, branch);
	assert.ok(handoff.length <= 20_000);
	const omitted = Number(
		handoff.match(/Omitted (\d+) earlier tool result\(s\) whose headers could not fit/)?.[1],
	);
	assert.ok(
		omitted > 0 && omitted < 599,
		"earlier batches remain eligible under the shared header budget",
	);
	assert.equal((handoff.match(/\[result entry /g) ?? []).length, 600 - omitted);
	assert.match(handoff, /entry 00000000-0000-7000-8000-000000000599\]/);
	assert.match(handoff, /history search\/read to recover them/);
	assert.match(handoff, /owner input.*entry owner/);
	assert.doesNotMatch(handoff, /no model has seen|no model has consumed/);
});

await test("automatic recovery tracks session notes across tools, codemode, context edits, clears, and explicit resets", () => {
	const entries = [
		{
			type: "message",
			id: "pre-reset-write",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-pre",
						name: "notes",
						arguments: { op: "write", path: "obsolete.md", content: "old task" },
					},
				],
			},
		},
		{
			type: "compaction",
			id: "explicit-reset",
			summary: "Fresh explicit task window.",
			firstKeptEntryId: null,
			details: { posthorse: 1, reason: "explicit" },
		},
		{
			type: "message",
			id: "owner-1",
			timestamp: "2026-11-01T00:00:00Z",
			message: { role: "user", content: "Ship the durable recovery fix." },
		},
		{
			type: "message",
			id: "codemode-res",
			message: {
				role: "toolResult",
				toolName: "codemode",
				toolCallId: "cm-1",
				isError: false,
				content: "read note",
				nestedCalls: {
					calls: [
						{
							name: "notes",
							arguments: { op: "read", path: "durable-session-recovery.md" },
							result: "File: /workspace/.pi/notes/durable-session-recovery.md\nprior context",
						},
					],
				},
			},
		},
		{
			type: "message",
			id: "compacted-write-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "nw-1",
						name: "notes",
						arguments: {
							op: "write",
							path: "pi-durable-pr.md",
							content: "# Goal\nShip PR",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "compacted-write-res",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-1",
				isError: false,
				content: "Wrote /workspace/.pi/notes/pi-durable-pr.md",
			},
		},
		{
			type: "message",
			id: "temp-calls",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "nw-temp",
						name: "notes",
						arguments: { op: "write", path: "scratch.md", content: "temp" },
					},
					{
						type: "toolCall",
						id: "nw-clear",
						name: "notes",
						arguments: { op: "write", path: "scratch.md", content: "" },
					},
				],
			},
		},
		{
			type: "message",
			id: "temp-write",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-temp",
				isError: false,
				content: "Wrote /workspace/.pi/notes/scratch.md",
			},
		},
		{
			type: "message",
			id: "temp-clear",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-clear",
				isError: false,
				content: "Wrote /workspace/.pi/notes/scratch.md",
			},
		},
		{
			type: "message",
			id: "omitted-write",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-omit",
				isError: false,
				content: "Wrote /workspace/.pi/notes/redacted.md",
			},
		},
		{
			type: "context_edit",
			id: "edit-omit",
			targetId: "omitted-write",
			replacement: null,
		},
		{
			type: "message",
			id: "failed-edit-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "rt-fail",
						name: "replace_text",
						arguments: {
							files: [{ path: "/workspace/.pi/notes/failed-note.md", edits: [] }],
						},
					},
					{
						type: "toolCall",
						id: "rt-preview",
						name: "replace_text",
						arguments: {
							preview: true,
							files: [{ path: "/workspace/.pi/notes/preview-only.md", edits: [] }],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "failed-edit-res",
			message: {
				role: "toolResult",
				toolName: "replace_text",
				toolCallId: "rt-fail",
				isError: true,
				content: "Anchor not found",
			},
		},
		{
			type: "message",
			id: "retained-partial-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "rt-ok",
						name: "replace_text",
						arguments: {
							files: [{ path: "/workspace/.pi/notes/pi-durable-pr.md", edits: [] }],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "retained-partial-res",
			message: {
				role: "toolResult",
				toolName: "replace_text",
				toolCallId: "rt-ok",
				isError: false,
				content: "Updated 1 file",
			},
		},
	];
	const projected = entries
		.filter((entry) => entry.type === "message" && entry.id !== "omitted-write")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));

	// Case 1: Only a partial edit (replace_text) is in the retained tail; the full write was compacted.
	const partialRetained = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["retained-partial-call", "retained-partial-res"]),
	}).handoff;
	assert.doesNotMatch(
		partialRetained,
		/obsolete\.md|scratch\.md|redacted\.md|failed-note\.md|preview-only\.md/,
	);
	assert.match(
		partialRetained,
		/Context rolled over after entry retained-partial-res\. Earlier turns before entry retained-partial-call left active context and remain available through history; entries retained-partial-call through retained-partial-res above are the carried-over recent tail from before this rollover\. Their inputs and tool evidence are not repeated in this record; new messages follow below\. Start the new context window from here\./,
	);
	assert.doesNotMatch(partialRetained, /Recent messages follow separately/);
	assert.match(
		partialRetained,
		/- Active note \(written\): pi-durable-pr\.md \(\/workspace\/\.pi\/notes\/pi-durable-pr\.md\) \[only partial edits are in the retained tail above at entry retained-partial-call — read full note now\]/,
	);
	assert.match(
		partialRetained,
		/- Referenced note \(read\): durable-session-recovery\.md \(\/workspace\/\.pi\/notes\/durable-session-recovery\.md\) \[compacted before entry retained-partial-call\]/,
	);
	assert.match(
		partialRetained,
		/Read pi-durable-pr\.md \(notes read or read on its path\) before continuing/,
	);

	// Case 2: The full write itself is inside the retained tail -> tell the model not to rewrite it unnecessarily.
	const fullRetained = buildAutoRecovery(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set([
			"compacted-write-call",
			"compacted-write-res",
			"retained-partial-call",
			"retained-partial-res",
		]),
	}).handoff;
	assert.match(
		fullRetained,
		/- Active note \(written\): pi-durable-pr\.md \(\/workspace\/\.pi\/notes\/pi-durable-pr\.md\) \[latest full write is in the retained tail above at entry compacted-write-call, updated at entry retained-partial-call\]/,
	);
	assert.match(
		fullRetained,
		/Your latest full write to pi-durable-pr\.md is already visible above at entry compacted-write-call; do not rewrite it unless new findings after entry retained-partial-res require it\./,
	);

	const replacement: EntryLike[] = [
		{
			type: "message",
			id: "replacement-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "replacement",
						name: "notes",
						arguments: { op: "write", path: "pi-durable-pr.md", content: "New state" },
					},
				],
			},
		},
		{
			type: "message",
			id: "replacement-receipt",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "replacement",
				isError: false,
				content: "Wrote /workspace/.pi/notes/pi-durable-pr.md",
			},
		},
	];
	const renderFollowing = (following: readonly EntryLike[]) => {
		const branch: EntryLike[] = [...entries, ...following];
		return buildAutoRecovery(
			branch,
			branch.flatMap((sourceEntry) =>
				sourceEntry.message === undefined
					? []
					: [{ sourceEntry, messages: [sourceEntry.message] }],
			),
			20_000,
			{
				ownerQuestionRegistered: false,
				retainedEntryIds: new Set([
					"compacted-write-call",
					"compacted-write-res",
					"retained-partial-call",
					"retained-partial-res",
					...following.map((entry) => entry.id ?? ""),
				]),
			},
		).handoff;
	};
	const replaced = renderFollowing(replacement);
	assert.match(
		replaced,
		/latest full write is in the retained tail above at entry replacement-call\]/,
	);
	assert.doesNotMatch(replaced, /updated at entry retained-partial-call/);
	const observed: EntryLike = {
		type: "message",
		id: "observed-receipt",
		message: {
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "observed",
			isError: false,
			content: "Saved a newer checkpoint.",
			nestedCalls: {
				calls: [
					{
						name: "notes",
						arguments: {
							op: "write",
							path: "pi-durable-pr.md",
							content: "Newer state",
						},
						result: "Wrote /workspace/.pi/notes/pi-durable-pr.md",
					},
				],
			},
		},
	};
	const effectOnly = renderFollowing([...replacement, observed]);
	assert.match(
		effectOnly,
		/pi-durable-pr\.md.*verified effect at entry observed-receipt.*read this note now/,
	);
	assert.doesNotMatch(effectOnly, /latest full write is in the retained tail/);
	const restored = renderFollowing([observed, ...replacement]);
	assert.match(
		restored,
		/latest full write is in the retained tail above at entry replacement-call\]/,
	);
	assert.doesNotMatch(restored, /verified effect at entry observed-receipt/);
});

await test("a task note written in the automatic chain supersedes the older checkpoint", () => {
	const reset: EntryLike = {
		type: "compaction",
		id: "explicit-reset",
		summary: `SUPERSEDED_HANDOFF_START ${"h".repeat(3_000)} SUPERSEDED_HANDOFF_TAIL`,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "explicit" },
	};
	const automatic: EntryLike = {
		type: "compaction",
		id: "auto-1",
		summary: "Automatic context rollover recovery record.",
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
	};
	const ownerText = `OWNER_START ${"o".repeat(3_000)} OWNER_TAIL`;
	const ownerMessage = { role: "user", content: ownerText };
	const owner: EntryLike = {
		type: "message",
		id: "owner",
		timestamp: "2026-11-16T10:00:00Z",
		message: ownerMessage,
	};
	const notesCall = (
		id: string,
		args: Readonly<Record<string, unknown>>,
		receipt: string,
	): EntryLike[] => [
		{
			type: "message",
			id: `${id}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id,
						name: "notes",
						arguments: { path: "task.md", ...args },
					},
				],
			},
		},
		{
			type: "message",
			id: `${id}-receipt`,
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: id,
				isError: false,
				content: receipt,
			},
		},
	];
	const wrote = "Wrote /workspace/.pi/notes/task.md";
	const write = notesCall("write", { op: "write", content: "Goal: rotate the secret." }, wrote);
	const clear = notesCall("clear", { op: "write", content: "" }, wrote);
	const read = notesCall(
		"read",
		{ op: "read" },
		"File: /workspace/.pi/notes/task.md\nGoal: rotate the secret.",
	);
	// Pi projects only the current window. A 6,000-character record quotes the owner input in
	// full only when no checkpoint shares its room.
	const recordFor = (entries: readonly EntryLike[], maxChars = 6_000) =>
		buildAutoRecovery(entries, [{ sourceEntry: owner, messages: [ownerMessage] }], maxChars, {
			ownerQuestionRegistered: false,
		}).handoff;
	const pointers = "Earlier automatic records skipped (not nested; use history read): auto-1";
	const activeNote =
		"- Active note (written): task.md (/workspace/.pi/notes/task.md) [compacted at entry write-call — read this note now]";
	const readNote =
		"- Referenced note (read): task.md (/workspace/.pi/notes/task.md) [compacted at entry read-call]";

	const superseded = recordFor([reset, ...write, automatic, owner]);
	assert.ok(superseded.length <= 6_000);
	assert.doesNotMatch(superseded, /older checkpoint|SUPERSEDED_HANDOFF|explicit-reset/u);
	assert.ok(superseded.includes(`Task notes in this session:\n${activeNote}\n`));
	assert.ok(superseded.includes(ownerText), "the omitted checkpoint takes none of the room");
	assert.ok(superseded.endsWith(`${ownerText}\n\n${pointers}`));

	// A record too small for the notes section keeps the checkpoint's history id.
	const tight = recordFor([reset, ...write, automatic, owner], 1_000);
	assert.ok(tight.length <= 1_000);
	assert.doesNotMatch(tight, /Task notes in this session|task\.md/u);
	assert.match(tight, /entry owner\]\nOWNER_START[\s\S]*OWNER_TAIL/u);
	assert.match(
		tight,
		/\[older checkpoint; possibly stale \| context-window entry explicit-reset\]/u,
	);
	assert.ok(tight.endsWith(pointers));
	// Scaling the optional reserve leaves room for notes and the owner anchor on a 1,500-char record.
	const tighter = recordFor([reset, ...write, automatic, owner], 1_500);
	assert.ok(tighter.length <= 1_500);
	assert.match(tighter, /Task notes in this session:\n- Active note \(written\): task\.md/u);
	assert.doesNotMatch(tighter, /older checkpoint|SUPERSEDED_HANDOFF/u);
	assert.match(tighter, /entry owner\]\nOWNER_START[\s\S]*OWNER_TAIL/u);

	const corrections = ["Keep the existing key active.", "Do not deploy yet."].map(
		(content, index) => ({
			type: "message",
			id: `correction-${index}`,
			message: { role: "user", content },
		}),
	);
	const crowded = recordFor([reset, ...corrections, ...write, automatic, owner], 1_500);
	assert.ok(crowded.length <= 1_500);
	assert.ok(crowded.includes(activeNote));
	assert.match(crowded, /entry owner\]\nOWNER_START[\s\S]*OWNER_TAIL/u);
	assert.doesNotMatch(crowded, /older checkpoint|SUPERSEDED_HANDOFF/u);

	// A notes section too small to list the written note still tells the model to read it.
	const longNote = `${"n".repeat(400)}.md`;
	const named = recordFor([
		reset,
		...read,
		...notesCall(
			"long",
			{ op: "write", path: longNote, content: "Goal: rotate the secret." },
			`Wrote /workspace/.pi/notes/${longNote}`,
		),
		automatic,
		owner,
	]);
	assert.doesNotMatch(named, /older checkpoint|SUPERSEDED_HANDOFF|Active note/u);
	assert.ok(
		named.includes(
			`\n\nTask notes in this session:\n${readNote}\nRead ${longNote} (notes read or read on its path) before continuing that task.`,
		),
	);

	const checkpoint =
		/\n\n\[older checkpoint; possibly stale \| context-window entry explicit-reset\]\nSUPERSEDED_HANDOFF_START h+\n… middle omitted …\nh+ SUPERSEDED_HANDOFF_TAIL\n\n/u;
	for (const [chain, entries, notes] of [
		["no note", [reset, automatic, owner], undefined],
		["a note only read", [reset, ...read, automatic, owner], readNote],
		["a note written before the chain", [...write, reset, automatic, owner], undefined],
		["a cleared note", [reset, ...write, ...clear, automatic, owner], undefined],
	] as const) {
		const kept = recordFor(entries);
		assert.ok(kept.length <= 6_000, chain);
		assert.match(kept, checkpoint, chain);
		assert.ok(kept.endsWith(`SUPERSEDED_HANDOFF_TAIL\n\n${pointers}`), chain);
		assert.ok(!kept.includes(ownerText), `${chain}: the checkpoint shares the room`);
		assert.doesNotMatch(kept, /Active note \(written\)/u, chain);
		assert.equal(kept.includes("Task notes in this session:"), notes !== undefined, chain);
		assert.ok(notes === undefined || kept.includes(`\n${notes}\n`), chain);
	}
});

await test("rollover preamble copy distinguishes single-entry, multi-entry, and retain-none rollovers", () => {
	const ownerMessage = { role: "user", content: "Keep going." };
	const owner: EntryLike = {
		type: "message",
		id: "single-retained",
		timestamp: "2026-11-16T10:00:00Z",
		message: ownerMessage,
	};
	const single = buildAutoRecovery(
		[owner],
		[{ sourceEntry: owner, messages: [ownerMessage] }],
		20_000,
		{ ownerQuestionRegistered: false, retainedEntryIds: new Set(["single-retained"]) },
	).handoff;
	assert.match(
		single,
		/Context rolled over after entry single-retained\. Earlier turns before entry single-retained left active context and remain available through history; entry single-retained above is the carried-over recent turn from before this rollover\. Their inputs and tool evidence are not repeated in this record; new messages follow below\. Start the new context window from here\./,
	);
	assert.doesNotMatch(single, /Recent messages follow separately/);

	const retainNone = buildAutoRecovery(
		[owner],
		[{ sourceEntry: owner, messages: [ownerMessage] }],
		20_000,
		{ ownerQuestionRegistered: false },
	).handoff;
	assert.doesNotMatch(
		retainNone,
		/Context rolled over after entry|new messages follow below|Recent messages follow separately/,
	);
});

await test("secondary written notes soften directives by recency while primary note stays imperative", () => {
	const notesWrite = (id: string, path: string, content = "state"): EntryLike[] => [
		{
			type: "message",
			id: `${id}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id,
						name: "notes",
						arguments: { op: "write", path, content },
					},
				],
			},
		},
		{
			type: "message",
			id: `${id}-res`,
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: id,
				isError: false,
				content: `Wrote /workspace/.pi/notes/${path}`,
			},
		},
	];
	const editFile = (id: string, path: string): EntryLike[] => [
		{
			type: "message",
			id: `${id}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id,
						name: "edit",
						arguments: { path, oldText: "old", newText: "new" },
					},
				],
			},
		},
		{
			type: "message",
			id: `${id}-res`,
			message: {
				role: "toolResult",
				toolName: "edit",
				toolCallId: id,
				isError: false,
				content: "Edited",
			},
		},
	];
	const observedWrite = (id: string, path: string): EntryLike => ({
		type: "message",
		id,
		message: {
			role: "toolResult",
			toolName: "codemode",
			toolCallId: id,
			isError: false,
			content: "Saved",
			nestedCalls: {
				calls: [
					{
						name: "notes",
						arguments: { op: "write", path, content: "nested" },
						result: `Wrote /workspace/.pi/notes/${path}`,
					},
				],
			},
		},
	});
	const rollover1: EntryLike = {
		type: "compaction",
		id: "auto-rollover-1",
		summary: "Automatic context rollover recovery record.",
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
	};
	const retainedTurn: EntryLike = {
		type: "message",
		id: "tail-msg",
		message: { role: "user", content: "Latest message." },
	};
	const project = (list: readonly EntryLike[]) =>
		list.flatMap((sourceEntry) =>
			sourceEntry.message === undefined
				? []
				: [{ sourceEntry, messages: [sourceEntry.message] }],
		);

	// Scenario 1: earlier-window secondary (own + cross-scope), current-window compacted secondary, primary.
	const multiWindow: EntryLike[] = [
		...notesWrite("w1-own", "earlier-own.md"),
		...editFile("w1-cross", "/other/.pi/notes/cross.md"),
		rollover1,
		...notesWrite("w2-sec", "current-sec.md"),
		...notesWrite("w2-primary", "primary.md"),
		retainedTurn,
	];
	const withTail = buildAutoRecovery(multiWindow, project(multiWindow), 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["tail-msg"]),
	}).handoff;
	assert.match(
		withTail,
		/^- Active note \(written\): primary\.md \(\/workspace\/\.pi\/notes\/primary\.md\) \[compacted before entry tail-msg — read this note now\]$/mu,
	);
	assert.match(
		withTail,
		/^- Active note \(written\): current-sec\.md \(\/workspace\/\.pi\/notes\/current-sec\.md\) \[compacted before entry tail-msg; not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		withTail,
		/^- Earlier note \(written\): \/other\/\.pi\/notes\/cross\.md \[compacted in an earlier window at entry w1-cross-call; not in window — read on its path only if still relevant\]$/mu,
	);
	assert.match(
		withTail,
		/^- Earlier note \(written\): earlier-own\.md \(\/workspace\/\.pi\/notes\/earlier-own\.md\) \[compacted in an earlier window at entry w1-own-call; not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		withTail,
		/^Read primary\.md \(notes read or read on its path\) before continuing/mu,
	);

	// Retain-none secondary in current window uses "compacted at entry ...; not in window".
	const withoutTail = buildAutoRecovery(multiWindow, project(multiWindow), 20_000, {
		ownerQuestionRegistered: false,
	}).handoff;
	assert.match(
		withoutTail,
		/^- Active note \(written\): primary\.md \(\/workspace\/\.pi\/notes\/primary\.md\) \[compacted at entry w2-primary-call — read this note now\]$/mu,
	);
	assert.match(
		withoutTail,
		/^- Active note \(written\): current-sec\.md \(\/workspace\/\.pi\/notes\/current-sec\.md\) \[compacted at entry w2-sec-call; not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		withoutTail,
		/^- Earlier note \(written\): earlier-own\.md \(\/workspace\/\.pi\/notes\/earlier-own\.md\) \[compacted in an earlier window at entry w1-own-call; not in window — read only if still relevant\]$/mu,
	);

	// Scenario 2: secondary full, partial, and effect-only proofs in the current window.
	const proofMix: EntryLike[] = [
		...notesWrite("full-sec", "full-sec.md"),
		...editFile("partial-sec", "/workspace/.pi/notes/partial-sec.md"),
		observedWrite("effect-sec", "effect-sec.md"),
		...notesWrite("top-primary", "top-primary.md"),
	];
	const mixed = buildAutoRecovery(proofMix, project(proofMix), 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set([
			"full-sec-call",
			"full-sec-res",
			"partial-sec-call",
			"partial-sec-res",
		]),
	}).handoff;
	assert.match(
		mixed,
		/^- Active note \(written\): top-primary\.md \(\/workspace\/\.pi\/notes\/top-primary\.md\) \[compacted before entry full-sec-call — read this note now\]$/mu,
	);
	assert.match(
		mixed,
		/^- Active note \(written\): effect-sec\.md \(\/workspace\/\.pi\/notes\/effect-sec\.md\) \[verified effect at entry effect-sec; full content is not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		mixed,
		/^- Active note \(written\): partial-sec\.md \(\/workspace\/\.pi\/notes\/partial-sec\.md\) \[only partial edits are in the retained tail above at entry partial-sec-call — read full note only if still relevant\]$/mu,
	);
	assert.match(
		mixed,
		/^- Active note \(written\): full-sec\.md \(\/workspace\/\.pi\/notes\/full-sec\.md\) \[latest full write is in the retained tail above at entry full-sec-call\]$/mu,
	);
});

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

await test("automatic recovery summarizes non-image media in owner inputs and tool results without base64", async () => {
	const { handlers, context } = await setup();
	const blobRef = `${"b".repeat(64)}.wav`;
	const batch: EntryLike[] = [
		{
			type: "message",
			id: "owner-audio",
			timestamp: "1",
			message: {
				role: "user",
				content: [{ type: "audio", mimeType: "audio/wav", blobRef }],
			},
		},
		{
			type: "message",
			id: "call-entry",
			timestamp: "2",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{
						type: "toolCall",
						id: "c-video",
						name: "read",
						arguments: { path: "demo.mp4" },
					},
					{
						type: "toolCall",
						id: "c-doc",
						name: "read",
						arguments: { path: "spec.pdf" },
					},
					{
						type: "toolCall",
						id: "c-mixed",
						name: "read",
						arguments: { path: "bundle" },
					},
				],
			},
		},
		{
			type: "message",
			id: "res-video",
			timestamp: "3",
			message: {
				role: "toolResult",
				toolCallId: "c-video",
				toolName: "read",
				content: [{ type: "video", mimeType: "video/mp4", data: "VklERU9CQVNFNjQ=" }],
			},
		},
		{
			type: "message",
			id: "res-doc",
			timestamp: "4",
			message: {
				role: "toolResult",
				toolCallId: "c-doc",
				toolName: "read",
				content: [
					{
						type: "document",
						filename: "spec.pdf",
						mimeType: "application/pdf",
						source: { kind: "file", path: "/tmp/spec.pdf", size: 42, mtimeMs: 1 },
					},
				],
			},
		},
		{
			type: "message",
			id: "res-mixed",
			timestamp: "5",
			message: {
				role: "toolResult",
				toolCallId: "c-mixed",
				toolName: "read",
				content: [
					{ type: "image", mimeType: "image/png", data: "SU1BR0U=" },
					{ type: "audio", mimeType: "audio/wav", data: "QVVESU8=" },
				],
			},
		},
	];
	const pending = record(record(automaticResult(handlers, context, batch))["compaction"]);
	assert.equal(pending["firstKeptEntryId"], "call-entry");
	const handoff = discardedHandoff(batch);
	assert.match(
		handoff,
		/\[owner input \| 1 \| entry owner-audio\]\n\[1 audio: audio\/wav\] \(summary only\)/u,
	);
	assert.match(handoff, /\[result entry res-video\]\n\[1 video: video\/mp4\] \(summary only\)/u);
	assert.match(
		handoff,
		/\[result entry res-doc\]\n\[1 document: spec\.pdf \(application\/pdf\)\] \(summary only\)/u,
	);
	assert.match(
		handoff,
		/\[result entry res-mixed\]\n\[1 image: image\/png\] — recover with history read id res-mixed; \[1 audio: audio\/wav\] \(summary only\)/u,
	);
	assert.doesNotMatch(handoff, /recover with history read id (?:owner-audio|res-video|res-doc)/u);
	assert.doesNotMatch(handoff, /non-text content|empty result|VklERU9CQVNFNjQ|SU1BR0U|QVVESU8/u);
});
