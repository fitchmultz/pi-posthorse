import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { buildSessionProjection, SessionManager } from "@earendil-works/pi-coding-agent";
import { PROVIDER_SUMMARY_TOKENS } from "../../src/provider-summary.ts";
import {
	createRetainedTailLookup,
	findRetainedTailEnd,
	journalRetainedIds,
	retainedSpan,
	sameRetainedMessage,
	retainedTailEnd,
} from "../../src/retained-tail.ts";
import { retentionCosts } from "../../src/retention-cost.ts";
import { automaticRecovery } from "../../src/retention.ts";
import { requireValue } from "../harness.ts";
import { branchContext, setup } from "../posthorse-helpers.ts";

function retentionCapacity(options: {
	readonly keepRecentTokens: number;
	readonly reserveTokens?: number;
	readonly tokens?: number;
	readonly firstKeptEntryId?: string | undefined;
	readonly reservePending?: boolean;
	readonly providerSummary?: "prefix" | "window";
}) {
	const tokens = options.tokens ?? 1_000;
	return {
		host: {
			getCompactionSettings: () => ({
				enabled: true,
				reserveTokens: options.reserveTokens ?? 10_000,
				keepRecentTokens: options.keepRecentTokens,
			}),
			getContextUsage: () => ({ contextWindow: 100_000, tokens, percent: tokens / 1_000 }),
			getSystemPrompt: () => "",
		},
		toolTokens: 0,
		...(options.firstKeptEntryId === undefined
			? {}
			: { firstKeptEntryId: options.firstKeptEntryId }),
		...(options.reservePending === undefined ? {} : { reservePending: options.reservePending }),
		...(options.providerSummary === undefined
			? {}
			: { providerSummary: options.providerSummary }),
	};
}

await test("recovery reserves steering room for a provider block only when requesting one", () => {
	const manager = SessionManager.inMemory();
	const user = manager.appendMessage({ role: "user", content: "Inspect.", timestamp: 1 });
	const entries = manager.getBranch();
	const projected = buildSessionProjection(entries).entries;
	const capacity = retentionCapacity({
		keepRecentTokens: 100,
		reserveTokens: 16_384,
		tokens: 90_000,
	});
	const ordinary = requireValue(automaticRecovery(entries, projected, capacity, false));
	const summarized = requireValue(
		automaticRecovery(entries, projected, { ...capacity, providerSummary: "window" }, false),
	);
	assert.equal(ordinary.firstKeptEntryId, user);
	assert.equal(summarized.firstKeptEntryId, user);
	assert.equal(ordinary.providerSummary, undefined);
	assert.ok(summarized.providerSummary);
	assert.equal(
		ordinary.roomBeforeHandoff - summarized.roomBeforeHandoff,
		PROVIDER_SUMMARY_TOKENS,
	);
});

await test("retention preserves exactly the first safe suffix with balanced tool calls", () => {
	for (const [sequence, start] of [
		["AAa", 0], // Repeated calls before a result share one pending ID.
		["AaAa", 0], // The same ID can be used again after its first result.
		["ABba", 0], // Results need not follow call order.
		["AaABab", 0], // Interleaved reused IDs.
		["Aaa", 4], // A duplicate result invalidates every prefix that includes it.
		["aAa", 2], // A result before its call cannot be paired by that call.
		["BAa", 2], // Drop a dangling call while preserving the next pair.
		["AaB", 4], // A dangling call after a completed pair is still invalid.
		["X", 0], // Aborted partial tool call is omitted on replay and keeps earlier turns.
		["E", 0], // Errored partial tool call is omitted on replay and keeps earlier turns.
		["Xa", 3], // Aborted partial tool call cannot satisfy an orphan tool result.
		["Ea", 3], // Errored partial tool call cannot satisfy an orphan tool result.
		["AXAa", 0], // Ignored interrupted assistant does not clear matched repeated IDs.
		["L", 2], // Length-truncated tool call still requires a paired receipt.
		["La", 0], // Paired length-truncated tool call is retained.
	] as const) {
		const manager = SessionManager.inMemory();
		const ids = [
			manager.appendMessage({ role: "user", content: "Review the files.", timestamp: 1 }),
		];
		const stopReasons: Readonly<Record<string, "aborted" | "error" | "length">> = {
			X: "aborted",
			E: "error",
			L: "length",
		};
		for (const event of sequence) {
			const id = event in stopReasons ? "a" : event.toLowerCase();
			const stopReason = stopReasons[event] ?? "toolUse";
			ids.push(
				manager.appendMessage(
					event === id
						? {
								role: "toolResult",
								toolCallId: id,
								toolName: "read",
								isError: false,
								content: [{ type: "text", text: "File content" }],
								timestamp: 2,
							}
						: fauxAssistantMessage([{ ...fauxToolCall("read", { path: id }), id }], {
								stopReason,
							}),
				),
			);
		}
		ids.push(
			manager.appendMessage({ role: "user", content: "Show the results.", timestamp: 3 }),
		);
		const entries = manager.getBranch();
		const recovery = automaticRecovery(
			entries,
			buildSessionProjection(entries).entries,
			retentionCapacity({ keepRecentTokens: 20_000, firstKeptEntryId: ids[0] }),
			false,
		);
		assert.equal(recovery?.firstKeptEntryId, ids[start], sequence);
	}
});

await test("a reused call ID cannot satisfy a dangling call across a receipt or user turn", () => {
	for (const interveningUser of [false, true]) {
		const manager = SessionManager.inMemory();
		const appendCalls = (ids: string[]) =>
			manager.appendMessage(
				fauxAssistantMessage(
					ids.map((id) => ({ ...fauxToolCall("read", { path: id }), id })),
					{ stopReason: "toolUse" },
				),
			);
		const result = (id: string) =>
			manager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "File content" }],
			});
		const first = appendCalls(["a", "b"]);
		result("a");
		const next = interveningUser
			? manager.appendMessage({ role: "user", content: "Next task", timestamp: 3 })
			: undefined;
		const last = appendCalls(["b"]);
		result("b");
		const entries = manager.getBranch();
		assert.equal(
			automaticRecovery(
				entries,
				buildSessionProjection(entries).entries,
				retentionCapacity({
					keepRecentTokens: 20_000,
					firstKeptEntryId: first,
					reservePending: false,
				}),
				false,
			)?.firstKeptEntryId,
			next ?? last,
		);
	}
});

await test("an omitted image can keep its dimensions note without changing retained identity", () => {
	const dimensions = {
		type: "text",
		text: "[Image: original 3024x1964, displayed at 1568x1018. Multiply coordinates by 1.93 to map to original image.]",
	};
	const screenshot = {
		role: "user",
		timestamp: 1,
		content: [{ type: "image", data: "raw" }, dimensions],
	};
	const omitted = { type: "text", text: "[Image omitted: exceeds model request size limit.]" };
	assert.equal(
		sameRetainedMessage(screenshot, { ...screenshot, content: [omitted, dimensions] }),
		true,
	);
	for (const type of ["video", "audio", "document", "reasoning"]) {
		const message = { role: "user", timestamp: 1, content: [{ type, source: { path: "/a" } }] };
		assert.equal(
			sameRetainedMessage(message, {
				...message,
				content: [{ type, source: { path: "/b" } }],
			}),
			false,
			type,
		);
	}
});

await test("foreign system sections cannot stand in for a retained custom message", () => {
	const retained = {
		role: "custom",
		timestamp: 1,
		customType: "posthorse-reminder",
		content: "Check your notes.",
	};
	const summary = { role: "compactionSummary", summary: "Earlier" };
	for (const sections of [{}, { posthorse: "guidance" }, { delegation_role: "child" }]) {
		assert.equal(
			retainedTailEnd([summary, { role: "system", timestamp: 1, sections, content: "" }], 0, [
				retained,
			]),
			undefined,
		);
	}
});

await test("retained image rewrites build the collision index once per projection and recompute after reset", () => {
	const manager = SessionManager.inMemory();
	const image = {
		role: "user" as const,
		timestamp: 1,
		content: [{ type: "image" as const, data: "raw", mimeType: "image/png" }],
	};
	const id = manager.appendMessage(image);
	manager.appendCompaction("Earlier", id, 2_000);
	let projectionCalls = 0;
	let messageReads = 0;
	const ctx = {
		sessionManager: {
			getSessionId: manager.getSessionId.bind(manager),
			getSessionFile: manager.getSessionFile.bind(manager),
			getLeafId: manager.getLeafId.bind(manager),
			getEntry: manager.getEntry.bind(manager),
			getBranch: manager.getBranch.bind(manager),
			buildSessionProjection: () => {
				projectionCalls += 1;
				const projected = manager.buildSessionProjection();
				return {
					...projected,
					entries: projected.entries.map((entry) => ({
						sourceEntry: entry.sourceEntry,
						get messages() {
							messageReads += 1;
							return entry.messages;
						},
					})),
				};
			},
		},
	};
	const lookup = createRetainedTailLookup();
	const messages = [
		{ role: "compactionSummary", summary: "Earlier" },
		{ ...image, content: [{ ...image.content[0], data: "resized" }] },
	];
	const options = { stale: () => false, staleKey: "current" };
	assert.equal(lookup.find(messages, 0, ctx, options), 2);
	const readsAfterFirst = messageReads;
	assert.equal(projectionCalls, 1);
	assert.ok(readsAfterFirst > 0);
	assert.equal(lookup.find(messages, 0, ctx, options), 2);
	assert.equal(projectionCalls, 1);
	assert.equal(messageReads, readsAfterFirst);
	lookup.reset();
	assert.equal(lookup.find(messages, 0, ctx, options), 2);
	assert.equal(projectionCalls, 2);
	assert.ok(messageReads > readsAfterFirst);
});

await test("journalRetainedIds returns entries between firstKeptEntryId and latest compaction, or undefined when unlocatable", () => {
	const msgA = { type: "message", id: "a" };
	const msgB = { type: "message", id: "b" };
	const cases = [
		[
			"valid retained slice",
			[
				msgA,
				msgB,
				{ type: "compaction", id: "c", firstKeptEntryId: "b" },
				{ type: "message", id: "d" },
			],
			["b"],
		],
		["no compaction", [msgA], undefined],
		[
			"null firstKeptEntryId",
			[msgA, { type: "compaction", id: "c", firstKeptEntryId: null }],
			undefined,
		],
		[
			"empty firstKeptEntryId",
			[msgA, { type: "compaction", id: "c", firstKeptEntryId: "" }],
			undefined,
		],
		[
			"missing firstKeptEntryId",
			[msgA, { type: "compaction", id: "c", firstKeptEntryId: "missing" }],
			undefined,
		],
		[
			"firstKeptEntryId after compaction",
			[{ type: "compaction", id: "c", firstKeptEntryId: "a" }, msgA],
			undefined,
		],
	] as const;
	for (const [label, branch, expected] of cases) {
		const actual = journalRetainedIds(branch);
		assert.deepEqual(actual === undefined ? undefined : [...actual], expected, label);
	}
});

await test("an empty Pi projection never guesses the end of a retained tail from journal positions", () => {
	const retained = {
		type: "message",
		id: "retained",
		message: { role: "user", content: "kept" },
	};
	const compaction = { type: "compaction", id: "boundary", firstKeptEntryId: retained.id };
	const messages = [{ role: "compactionSummary", summary: "past" }, retained.message];
	const ctx = {
		sessionManager: {
			getBranch: () => [retained, compaction],
			buildSessionProjection: () => ({ entries: [], messages: [] }),
		},
	};
	assert.equal(
		findRetainedTailEnd(messages, 0, ctx, () => false),
		undefined,
	);
});

await test("the span prefers retained entries that produce a message", () => {
	const branch = [
		{ type: "custom", id: "anchor" },
		{ type: "message", id: "m1" },
		{ type: "custom_message", id: "m2" },
	];
	assert.deepEqual(retainedSpan(branch, new Set(["anchor", "m1", "m2"])), {
		firstId: "m1",
		lastId: "m2",
	});
	assert.deepEqual(retainedSpan(branch, new Set(["anchor"])), {
		firstId: "anchor",
		lastId: "anchor",
	});
	assert.equal(retainedSpan(branch, new Set()), undefined);
});

await test("a retained message keeps its identity under a system-role presentation", () => {
	const user = { role: "user", content: [{ type: "text", text: "Continue." }] };
	assert.ok(sameRetainedMessage(user, user));
	assert.ok(sameRetainedMessage(user, { ...user, role: "system" }));
	assert.ok(!sameRetainedMessage(user, { ...user, content: [{ type: "text", text: "Stop." }] }));
	assert.ok(!sameRetainedMessage(user, { role: "assistant", content: user.content }));
	const reminder = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "[posthorse] Routine task-note update.",
		details: { windowId: "w1" },
	};
	assert.ok(sameRetainedMessage(reminder, { ...reminder, role: "system" }));
	assert.ok(!sameRetainedMessage(reminder, { ...reminder, details: { windowId: "w2" } }));
});

await test("same-content receipts still belong to their own tool calls and outcomes", () => {
	const receipt = {
		role: "toolResult",
		toolCallId: "retained-call",
		toolName: "read",
		content: [{ type: "text", text: "same output" }],
		isError: false,
	};
	for (const changed of [
		{ toolCallId: "other-call" },
		{ toolName: "write" },
		{ namespace: "other" },
		{ isError: true },
	]) {
		assert.equal(sameRetainedMessage(receipt, { ...receipt, ...changed }), false);
	}
	assert.equal(
		retainedTailEnd(
			[
				{ role: "compactionSummary", summary: "record" },
				{ ...receipt, toolCallId: "other-call" },
				receipt,
			],
			0,
			[receipt],
		),
		3,
	);
});

await test("retainedTailEnd lands after the certified tail, skips interleaved messages, and rejects uncertified tails", () => {
	const record = { role: "compactionSummary", summary: "record" };
	const first = { role: "user", content: [{ type: "text", text: "First." }] };
	const second = { role: "assistant", content: [{ type: "text", text: "Second." }] };
	const newer = { role: "user", content: [{ type: "text", text: "Newer." }] };
	const foreign = { role: "custom", customType: "directory-snapshot", content: "snapshot" };
	const edited = { role: "user", content: [{ type: "text", text: "Edited." }] };
	const missing = { role: "assistant", content: [{ type: "text", text: "Missing." }] };
	const cases = [
		[
			"after last certified message",
			[{ role: "system", content: "guidance" }, record, first, second, newer],
			1,
			[first, second],
			4,
		],
		["empty retained tail", [{ role: "system", content: "guidance" }, record, first], 1, [], 2],
		[
			"interleaved message inside tail",
			[record, first, foreign, second, newer],
			0,
			[first, second],
			4,
		],
		[
			"system presentation without swallowing trailing foreign message",
			[record, { ...first, role: "system" }, second, foreign],
			0,
			[first, second],
			3,
		],
		["edited and missing tail", [record, edited, newer], 0, [first, missing], undefined],
		["missing retained message after record", [record], 0, [first], undefined],
	] as const;
	for (const [label, messages, summaryIndex, retained, expected] of cases) {
		assert.equal(retainedTailEnd(messages, summaryIndex, retained), expected, label);
	}
});

await test("an opaque system patch preserves its timestamp and journal order", () => {
	const record = { role: "compactionSummary", summary: "record" };
	const snapshot = {
		role: "custom",
		customType: "change-working-dir:context",
		content: "notice",
		details: { cwd: "/w", notice: "notice" },
		timestamp: 123,
	};
	const user = { role: "user", content: [{ type: "text", text: "Continue." }] };
	// The presenter keeps the timestamp but replaces custom type, details, and content.
	const patch = {
		role: "system",
		content: "",
		sections: { cwd: "/w", "change-working-dir": "x" },
		timestamp: 123,
	};
	assert.ok(!sameRetainedMessage(snapshot, patch));
	// The retained tail is [snapshot, user]; a foreign system message is interleaved between
	// their presentations. The patch matches its timestamp, the foreign message is skipped,
	// and the record lands after the whole tail.
	const messages = [
		record,
		patch,
		{ role: "system", content: "foreign" },
		user,
		{ role: "user", content: "Newer." },
	];
	assert.equal(retainedTailEnd(messages, 0, [snapshot, user]), 4);
	const presented = {
		role: "user",
		timestamp: 123,
		content: "<cwd>\n/w\n</cwd>\n\n<change-working-dir>\nnotice\n</change-working-dir>",
	};
	assert.equal(retainedTailEnd([record, presented, user], 0, [snapshot, user]), 3);
	for (const foreign of [
		{ ...presented, timestamp: 124 },
		{ ...presented, content: "unrelated" },
		{ ...presented, content: "<cwd>\n/other\n</cwd>" },
	]) {
		assert.equal(retainedTailEnd([record, foreign], 0, [snapshot]), undefined);
	}
	// An unrelated system message before the final retained patch must not consume it.
	assert.equal(
		retainedTailEnd(
			[record, user, { role: "system", content: "foreign", timestamp: 123 }, patch],
			0,
			[user, snapshot],
		),
		4,
	);
	assert.equal(
		retainedTailEnd([record, { role: "system", content: "foreign" }], 0, [snapshot]),
		undefined,
	);
});

await test("retained-tail correlation survives context image resizing, omission notices, and video notice rewrites", () => {
	const record = { role: "compactionSummary", summary: "record" };
	const rawScreenshot = {
		role: "user",
		timestamp: 1_700_000_000_001,
		content: [
			{ type: "text", text: "Inspect this layout regression." },
			{ type: "image", data: "RAW_PNG_BASE64", mimeType: "image/png" },
		],
	};
	const resizedScreenshot = (note: string) => ({
		...rawScreenshot,
		content: [
			{ type: "text", text: "Inspect this layout regression." },
			{ type: "image", data: "RESIZED_JPEG_BASE64", mimeType: "image/jpeg" },
			{ type: "text", text: note },
		],
	});
	const omittedImageOnly = {
		role: "user",
		timestamp: 1_700_000_000_002,
		content: [{ type: "image", data: "HUGE_BASE64", mimeType: "image/png" }],
	};
	const omittedNotice = {
		...omittedImageOnly,
		content: [
			{
				type: "text",
				text: "[Image omitted: encoded source exceeds the Anthropic resize safety limit.]",
			},
		],
	};
	const watchCallReply = {
		role: "assistant",
		timestamp: 1_700_000_000_003,
		content: [{ type: "toolCall", id: "call_video_1", name: "watch_video", arguments: {} }],
	};
	const watchReceipt = {
		role: "toolResult",
		toolCallId: "call_video_1",
		toolName: "watch_video",
		isError: false,
		timestamp: 1_700_000_000_004,
		details: { mode: "native", path: "/tmp/demo.mp4", format: "mp4" },
		content: [
			{
				type: "text",
				text: "Attached video demo.mp4 (video/mp4, 12,345 bytes) for native video inspection.",
			},
		],
	};
	const rewrittenWatchReceipt = {
		...watchReceipt,
		content: [
			{
				type: "text",
				text: "[Video /tmp/demo.mp4 is not attached to this request (the active model does not support native inline video). Call watch_video again or switch routes; do not guess video contents.]",
			},
		],
	};

	assert.ok(sameRetainedMessage(omittedImageOnly, omittedNotice));
	assert.ok(sameRetainedMessage(watchReceipt, rewrittenWatchReceipt));
	assert.equal(
		sameRetainedMessage(omittedImageOnly, {
			...omittedImageOnly,
			timestamp: 1_700_000_000_005,
			content: [{ type: "text", text: "Unrelated post-rollover prompt." }],
		}),
		false,
	);

	for (const note of [
		"[Image: original 3024x1964, displayed at 1568x1018. Multiply coordinates by 1.93 to map to original image.]",
		"[Image: original 3024x1964, displayed at 1568x1018. Multiply x coordinates by 3024/1568 and y coordinates by 1964/1018 to map to original image.]",
	]) {
		const resized = resizedScreenshot(note);
		const messages = [
			{ role: "system", content: "guidance" },
			record,
			resized,
			omittedNotice,
			watchCallReply,
			rewrittenWatchReceipt,
			{ role: "user", timestamp: 1_700_000_000_005, content: "Post-rollover follow-up." },
		];
		assert.equal(
			retainedTailEnd(messages, 1, [
				rawScreenshot,
				omittedImageOnly,
				watchCallReply,
				watchReceipt,
			]),
			6,
			note,
		);
	}
	assert.equal(
		sameRetainedMessage(
			rawScreenshot,
			resizedScreenshot(
				"[Image: original 3024x1964, displayed at 1568x1018. Check this preview.]",
			),
		),
		false,
	);
});

await test("a same-timestamp [done] message cannot stand in for a dropped image", () => {
	const summary = { role: "compactionSummary", summary: "record" };
	const image = {
		role: "user",
		timestamp: 123,
		content: [{ type: "image", data: "PNG_BASE64", mimeType: "image/png" }],
	};
	const done = {
		role: "user",
		timestamp: 123,
		content: [{ type: "text", text: "[done]" }],
	};
	const projected = [image, done];
	assert.equal(
		retainedTailEnd([summary, done], 0, [image], () => projected),
		undefined,
	);
	assert.equal(
		retainedTailEnd([summary, structuredClone(image), done], 0, [image], () => projected),
		2,
	);
});

await test("a same-timestamp notice cannot take a retained screenshot's position", () => {
	const summary = { role: "compactionSummary", summary: "record" };
	const screenshot = {
		role: "user",
		timestamp: 123,
		content: [
			{ type: "text", text: "Inspect this layout." },
			{ type: "image", data: "ORIGINAL_PNG", mimeType: "image/png" },
		],
	};
	const notice = {
		...screenshot,
		content: [{ type: "text", text: "Synthetic context notice." }],
	};
	const resized = {
		...screenshot,
		content: [
			{ type: "text", text: "Inspect this layout." },
			{ type: "image", data: "RESIZED_PNG", mimeType: "image/png" },
		],
	};
	assert.equal(retainedTailEnd([summary, notice, resized], 0, [screenshot]), 3);
	assert.ok(
		!sameRetainedMessage(
			{ ...screenshot, content: [screenshot.content[1]] },
			{ ...notice, content: [{ type: "text", text: "[Image omitted: synthetic notice.]" }] },
		),
	);
});

await test("a codemode receipt belongs to the nested calls it recorded", () => {
	const summary = { role: "compactionSummary", summary: "record" };
	const receipt = {
		role: "toolResult",
		timestamp: 123,
		toolCallId: "codemode-call",
		toolName: "codemode",
		isError: false,
		content: [{ type: "text", text: "done" }],
		nestedCalls: { calls: [{ toolCallId: "nested-call", toolName: "history" }] },
	};
	const synthetic = {
		...receipt,
		nestedCalls: { calls: [{ toolCallId: "other-call", toolName: "notes" }] },
	};
	assert.equal(retainedTailEnd([summary, synthetic, structuredClone(receipt)], 0, [receipt]), 3);
	assert.ok(!sameRetainedMessage(receipt, { ...receipt, nestedCalls: undefined }));
});

await test("prepareRollover reuses the projection cache for an unchanged leaf", async () => {
	const { handlers, context } = await setup();
	const entry = {
		type: "message",
		id: "user-1",
		parentId: null,
		timestamp: "2026-12-26T00:00:00Z",
		message: { role: "user", content: "keep working on the projection cache" },
	};
	const branch = [entry];
	const projected = [{ sourceEntry: entry, messages: [entry.message] }];
	const base = branchContext(context, { branch });
	let projectionCalls = 0;
	const ctx = {
		...base,
		sessionManager: {
			...base.sessionManager,
			buildSessionProjection: () => {
				projectionCalls += 1;
				return { entries: projected, messages: [] };
			},
		},
	};
	const handler = requireValue(handlers.get("session_before_compact"));
	const event = {
		type: "session_before_compact",
		reason: "threshold",
		branchEntries: branch,
		signal: new AbortController().signal,
		preparation: {
			settings: { ...ctx.getCompactionSettings(), keepRecentTokens: 0 },
			tokensBefore: 100,
		},
	};
	const first = handler(event, ctx);
	assert.equal(projectionCalls, 1);
	assert.ok(first !== undefined);
	const second = handler(event, ctx);
	assert.equal(projectionCalls, 1, "same leaf must reuse the cached projection");
	assert.deepEqual(second, first);
});

await test("aborted, errored, and empty-length assistant attempts are never selected as firstKeptEntryId even after zero-message metadata rewind", () => {
	const cases = [
		[
			"aborted",
			fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" })], {
				stopReason: "aborted",
				errorMessage: "Interrupted",
			}),
		],
		[
			"error",
			fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" })], {
				stopReason: "error",
				errorMessage: "Interrupted",
			}),
		],
		[
			"empty length",
			fauxAssistantMessage([], {
				stopReason: "length",
			}),
		],
		[
			"whitespace length",
			fauxAssistantMessage([{ type: "text", text: "   \n\t  " }], {
				stopReason: "length",
			}),
		],
		[
			"think-only length",
			fauxAssistantMessage([{ type: "thinking", thinking: "pondering ".repeat(200) }], {
				stopReason: "length",
			}),
		],
	] as const;

	for (const [label, skipped] of cases) {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: `OLD ${"o".repeat(80_000)}`, timestamp: 1 });
		const recent = manager.appendMessage({
			role: "user",
			content: "RECENT_USER",
			timestamp: 2,
		});
		const guidance = manager.appendCustomEntry("posthorse-window-guidance", {
			version: 2,
		});
		const incomplete = manager.appendMessage(skipped);
		const entries = manager.getBranch();
		const projected = buildSessionProjection(entries).entries;

		for (const [cutLabel, firstKeptEntryId] of [
			["direct", incomplete],
			["rewound metadata", guidance],
		] as const) {
			assert.equal(
				automaticRecovery(
					entries,
					projected,
					retentionCapacity({ keepRecentTokens: 1, firstKeptEntryId }),
					false,
				)?.firstKeptEntryId,
				recent,
				`${label} (${cutLabel}) prepared cut recovers preceding visible turn`,
			);
		}

		// Prefix provider summaries must not treat skipped turns as an assistant start.
		assert.equal(
			automaticRecovery(
				entries,
				projected,
				retentionCapacity({
					keepRecentTokens: 1,
					firstKeptEntryId: guidance,
					providerSummary: "prefix",
				}),
				false,
			)?.firstKeptEntryId,
			undefined,
			`${label} cannot satisfy assistantStart for prefix provider summary`,
		);

		const oversized = SessionManager.inMemory();
		oversized.appendMessage({
			role: "user",
			content: `HUGE ${"o".repeat(400_000)}`,
			timestamp: 1,
		});
		const oversizedGuidance = oversized.appendCustomEntry("posthorse-window-guidance", {
			version: 2,
		});
		const lone = oversized.appendMessage(skipped);
		const oversizedEntries = oversized.getBranch();
		const oversizedProjected = buildSessionProjection(oversizedEntries).entries;
		for (const firstKeptEntryId of [lone, oversizedGuidance]) {
			assert.equal(
				automaticRecovery(
					oversizedEntries,
					oversizedProjected,
					retentionCapacity({ keepRecentTokens: 20_000, firstKeptEntryId }),
					false,
				)?.firstKeptEntryId,
				undefined,
				`${label} is never retained as a standalone tail`,
			);
		}
	}

	// A length-truncated turn with real text remains a valid completed start.
	const partial = SessionManager.inMemory();
	partial.appendMessage({ role: "user", content: `OLD ${"o".repeat(80_000)}`, timestamp: 1 });
	const partialReply = partial.appendMessage(
		fauxAssistantMessage("Partial usable answer", { stopReason: "length" }),
	);
	const partialEntries = partial.getBranch();
	assert.equal(
		automaticRecovery(
			partialEntries,
			buildSessionProjection(partialEntries).entries,
			retentionCapacity({
				keepRecentTokens: 1,
				firstKeptEntryId: partialReply,
				providerSummary: "prefix",
			}),
			false,
		)?.firstKeptEntryId,
		partialReply,
	);
});

await test("pairing stays valid through invisible entries and rejects user turns inside an open tool call", () => {
	// Valid pair with zero-message metadata, system entry, and think-only length turns around/inside.
	const valid = SessionManager.inMemory();
	const start = valid.appendMessage({ role: "user", content: "Start.", timestamp: 1 });
	const call = valid.appendMessage(
		fauxAssistantMessage([{ ...fauxToolCall("read", { path: "a.ts" }), id: "c1" }], {
			stopReason: "toolUse",
		}),
	);
	valid.appendCustomEntry("posthorse-window-guidance", { version: 2 });
	valid.appendMessage({
		role: "toolResult",
		toolCallId: "c1",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "ok" }],
		timestamp: 2,
	});
	valid.appendCustomEntry("posthorse-window-guidance", { version: 2 });
	valid.appendMessage(
		fauxAssistantMessage([{ type: "thinking", thinking: "t".repeat(10_000) }], {
			stopReason: "length",
		}),
	);
	const validEntries = valid.getBranch();
	const validProjected = buildSessionProjection(validEntries).entries;
	assert.equal(
		automaticRecovery(
			validEntries,
			validProjected,
			retentionCapacity({ keepRecentTokens: 1, firstKeptEntryId: validEntries.at(-1)?.id }),
			false,
		)?.firstKeptEntryId,
		call,
	);
	assert.equal(
		automaticRecovery(
			validEntries,
			validProjected,
			retentionCapacity({ keepRecentTokens: 20_000, firstKeptEntryId: start }),
			false,
		)?.firstKeptEntryId,
		start,
	);

	// A user turn between a toolCall and its toolResult breaks pairing even if a skipped assistant intervenes.
	for (const withSkipped of [false, true]) {
		const broken = SessionManager.inMemory();
		const s = broken.appendMessage({ role: "user", content: "start", timestamp: 1 });
		broken.appendMessage(
			fauxAssistantMessage([{ ...fauxToolCall("read", { path: "a.ts" }), id: "dup" }], {
				stopReason: "toolUse",
			}),
		);
		if (withSkipped) {
			broken.appendMessage(
				fauxAssistantMessage([{ ...fauxToolCall("read", { path: "x.ts" }), id: "dup" }], {
					stopReason: "aborted",
					errorMessage: "aborted",
				}),
			);
		}
		broken.appendMessage({ role: "user", content: "interrupting user", timestamp: 2 });
		broken.appendMessage({
			role: "toolResult",
			toolCallId: "dup",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "orphan" }],
			timestamp: 3,
		});
		const end = broken.appendMessage({ role: "user", content: "end", timestamp: 4 });
		const entries = broken.getBranch();
		assert.equal(
			automaticRecovery(
				entries,
				buildSessionProjection(entries).entries,
				retentionCapacity({ keepRecentTokens: 20_000, firstKeptEntryId: s }),
				false,
			)?.firstKeptEntryId,
			end,
			`withSkipped=${String(withSkipped)}`,
		);
	}
});

await test("skipped assistants with large partial args and opaque thinking signatures cost zero and preserve roomBeforeHandoff", () => {
	const model = {
		provider: "faux",
		api: "openai-codex-responses",
		id: "faux-1",
		name: "faux-1",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"] satisfies ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 16_384,
	};
	const variants = [
		[
			"aborted",
			fauxAssistantMessage(
				[
					{
						type: "thinking",
						thinking: "",
						thinkingSignature: `rs_${"s".repeat(120_000)}`,
					},
					{
						...fauxToolCall("inspect", { path: "big.ts", payload: "p".repeat(80_000) }),
						id: "ab_sig",
					},
				],
				{ stopReason: "aborted", errorMessage: "abort" },
			),
		],
		[
			"error",
			fauxAssistantMessage(
				[
					{
						type: "thinking",
						thinking: "",
						thinkingSignature: `rs_${"s".repeat(120_000)}`,
					},
					{
						...fauxToolCall("inspect", { path: "big.ts", payload: "p".repeat(80_000) }),
						id: "err_sig",
					},
				],
				{ stopReason: "error", errorMessage: "stream reset" },
			),
		],
		[
			"think-only length",
			fauxAssistantMessage(
				[
					{
						type: "thinking",
						thinking: "t".repeat(80_000),
						thinkingSignature: `rs_${"s".repeat(120_000)}`,
					},
				],
				{ stopReason: "length" },
			),
		],
	] as const;

	const makeBranch = (skipped?: (typeof variants)[number][1]) => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: `OLD ${"o".repeat(260_000)}`,
			timestamp: 1,
		});
		const validId = manager.appendMessage({
			...fauxAssistantMessage(
				[{ ...fauxToolCall("inspect", { path: "valid.ts" }), id: "v1" }],
				{ stopReason: "toolUse" },
			),
			provider: model.provider,
			api: model.api,
			model: model.id,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "v1",
			toolName: "inspect",
			isError: false,
			content: [{ type: "text", text: "VALID" }],
			timestamp: 2,
		});
		const skippedId =
			skipped === undefined
				? undefined
				: manager.appendMessage({
						...skipped,
						provider: model.provider,
						api: model.api,
						model: model.id,
					});
		return { entries: manager.getBranch(), validId, skippedId };
	};

	const control = makeBranch();
	const controlProj = buildSessionProjection(control.entries).entries;
	const capacity = {
		host: {
			getCompactionSettings: () => ({
				enabled: true,
				reserveTokens: 16_384,
				keepRecentTokens: 10_000,
			}),
			getContextUsage: () => ({ contextWindow: 100_000, tokens: 90_000, percent: 90 }),
			getSystemPrompt: () => "",
			estimationModel: model,
		},
		toolTokens: 0,
		providerSummary: "window" as const,
	};
	const ctrlRec = requireValue(automaticRecovery(control.entries, controlProj, capacity, false));
	assert.equal(ctrlRec.firstKeptEntryId, control.validId);

	for (const [label, skipped] of variants) {
		const run = makeBranch(skipped);
		const proj = buildSessionProjection(run.entries).entries;
		const cost = requireValue(
			retentionCosts(proj, model).find((c) => c.entry.sourceEntry.id === run.skippedId),
		);
		assert.equal(cost.content, 0, `${label} content`);
		assert.equal(cost.replay, 0, `${label} replay`);
		assert.equal(cost.strippedReplay, 0, `${label} strippedReplay`);
		assert.equal(cost.opaque, false, `${label} opaque`);

		const rec = requireValue(automaticRecovery(run.entries, proj, capacity, false));
		assert.equal(rec.firstKeptEntryId, run.validId, `${label} firstKeptEntryId`);
		assert.equal(
			rec.roomBeforeHandoff,
			ctrlRec.roomBeforeHandoff,
			`${label} roomBeforeHandoff`,
		);
	}
});
