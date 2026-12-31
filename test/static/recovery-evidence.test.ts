import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { AUTO_HANDOFF_PREFIX, posthorseDetails, type EntryLike } from "../../src/core-contracts.ts";
import { handoff as recoveryHandoff, reply } from "./recovery-working-set-fixture.ts";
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

await test("rapid rollover advice uses only assistant turns after the previous automatic boundary", () => {
	const before = Array.from({ length: 30 }, (_, index) => reply(`old-${index}`));
	const previous = {
		type: "compaction",
		id: "previous",
		details: posthorseDetails("threshold"),
		firstKeptEntryId: "old-0",
		summary: AUTO_HANDOFF_PREFIX,
	};
	const after = Array.from({ length: 20 }, (_, index) => reply(`new-${index}`));
	assert.match(
		recoveryHandoff([...before, previous, ...after.slice(0, 19)]),
		/Rapid rollovers:.*offset\/limit.*grep.*notes/u,
	);
	assert.doesNotMatch(recoveryHandoff([...before, previous, ...after]), /Rapid rollovers:/u);
	assert.doesNotMatch(recoveryHandoff(after.slice(0, 19)), /Rapid rollovers:/u);
	for (const boundary of [
		{ type: "compaction", id: "reset", details: posthorseDetails("explicit") },
		{ type: "compaction", id: "native" },
		{ type: "compaction", id: "other-posthorse", details: posthorseDetails("legacy") },
	]) {
		assert.doesNotMatch(
			recoveryHandoff([previous, boundary, ...after.slice(0, 19)]),
			/Rapid rollovers:/u,
			boundary.id,
		);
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
