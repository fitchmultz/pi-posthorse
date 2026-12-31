import { strict as assert } from "node:assert";
import { realpathSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import {
	indexedBranch,
	branchContext,
	setup,
	toolText,
	archivedId,
	writeArchive,
	run,
} from "../posthorse-helpers.ts";

import { historyJournal, historyRoot, historyUser } from "./history-fixtures.ts";

await test("all-session history recurses and returns newest matching entries first", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const cwd = process.cwd();
	historyJournal(
		join(dir, "old.jsonl"),
		{ id: "old", cwd },
		[historyUser("old", "recursive needle old")],
		1_000,
	);
	historyJournal(
		join(dir, "subagents", "new.jsonl"),
		{ id: "new", cwd },
		[
			{
				type: "compaction",
				details: { posthorse: 1, reason: "explicit" },
				id: "nested-window",
				parentId: null,
				summary: "resume",
			},
			historyUser("nested-old", "recursive needle nested old", "nested-window"),
			historyUser("nested-new", "recursive needle nested newest", "nested-old"),
		],
		2_000,
	);
	const { tools, context: base } = await setup();
	let mayReadCurrentBranch = false;
	const context = branchContext(base, {
		sessionDir: dir,
		branch: () => {
			assert.ok(
				mayReadCurrentBranch,
				"all-session search must not normalize the current branch",
			);
			return [];
		},
	});
	context.sessionManager.getLeafId = () => null;
	const search = await run(
		tools,
		"history",
		{ op: "search", query: "recursive needle", all: true, limit: 2 },
		context,
	);
	const text = toolText(search);
	assert.match(
		text,
		/\[subagent\] \[window nested-window\] \[nested-new@[\w-]{10}\] .+nested newest/u,
	);
	assert.doesNotMatch(text, /new\.jsonl/);
	assert.ok(text.includes(`[${archivedId("nested-new", "subagents/new.jsonl")}]`));
	assert.ok(text.indexOf("nested-new") < text.indexOf("nested-old"));
	assert.ok(!text.includes(`[${archivedId("old", "old.jsonl")}]`));
	mayReadCurrentBranch = true;
	const read = await run(
		tools,
		"history",
		{ op: "read", id: archivedId("nested-new", "subagents/new.jsonl") },
		context,
	);
	assert.match(toolText(read), /\[subagent\] \[window nested-window\] .+nested newest/u);
});

await test("history searches normalized text and reports native window ids", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "needle-only-in-id",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: "plain" },
		},
		{
			type: "message",
			id: "before",
			parentId: "needle-only-in-id",
			timestamp: "2",
			message: { role: "user", content: "needle before" },
		},
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "window-2",
			parentId: "before",
			timestamp: "3",
			summary: "continue",
		},
		{
			type: "message",
			id: "after",
			parentId: "window-2",
			timestamp: "4",
			message: { role: "assistant", content: "needle after" },
		},
		{
			type: "message",
			id: "long",
			parentId: "after",
			timestamp: "5",
			message: { role: "user", content: `${"x".repeat(40_100)}needle tail` },
		},
	];
	const context = branchContext(base, { branch });
	const result = await run(tools, "history", { op: "search", query: "needle" }, context);
	const text = toolText(result);
	assert.doesNotMatch(text, /needle-only-in-id/);
	assert.ok(text.indexOf("[long]") < text.indexOf("[after]"));
	assert.match(text, /\[window initial\] \[before\]/);
	assert.match(text, /\[window window-2\] \[after\]/);

	const firstPage = await run(tools, "history", { op: "read", id: "long" }, context);
	assert.match(toolText(firstPage), /offset 40000/);
	const secondPage = await run(
		tools,
		"history",
		{ op: "read", id: "long", offset: 40_000 },
		context,
	);
	assert.match(toolText(secondPage), /needle tail/);
});

await test("history search skips entries already in the active context and says how many", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "earlier",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: "needle from an earlier window" },
		},
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "window-2",
			parentId: "earlier",
			timestamp: "2",
			summary: "needle handoff",
		},
		{
			type: "message",
			id: "current",
			parentId: "window-2",
			timestamp: "3",
			message: { role: "user", content: "needle already visible" },
		},
		{
			type: "context_edit",
			id: "edit",
			parentId: "current",
			timestamp: "4",
			targetId: "current",
			replacement: { content: "needle replacement visible" },
		},
		{
			type: "custom_message",
			id: "reminder",
			parentId: "edit",
			timestamp: "5",
			customType: "posthorse-reminder",
			content: "needle checkpoint",
			display: true,
		},
	];
	// Pi projects the edited entry under its own id with the replacement text, as the model sees it. Pi also
	// projects checkpoint reminders that Posthorse may strip from model input.
	const context = {
		...base,
		sessionManager: {
			...base.sessionManager,
			...indexedBranch(branch),
			buildSessionProjection: () => ({
				entries: [
					{
						sourceEntry: requireValue(branch[1]),
						messages: [{ role: "compactionSummary", summary: "needle handoff" }],
					},
					{
						sourceEntry: requireValue(branch[2]),
						messages: [{ role: "user", content: "needle replacement visible" }],
					},
					{
						sourceEntry: requireValue(branch[4]),
						messages: [{ role: "custom", content: "needle checkpoint" }],
					},
				],
			}),
		},
	};
	const result = await run(tools, "history", { op: "search", query: "needle" }, context);
	const text = toolText(result);
	assert.match(text, /\[earlier\] \[user\] needle from an earlier window/);
	// The model sees only the replacement, so the original stays searchable even though "needle" survived the edit.
	assert.match(text, /\[current\] \[user\] needle already visible/);
	assert.match(text, /\[reminder\] \[custom:posthorse-reminder\] needle checkpoint/);
	assert.doesNotMatch(text, /replacement visible|needle handoff/);
	assert.match(text, /\n\[Skipped 2 matches already in your active context\.\]$/);
	assert.deepEqual(
		[
			result.details?.kind === "history-search" && result.details.skipped,
			result.details?.kind === "history-search" && result.details.more,
		],
		[2, false],
	);

	// An edit that keeps the text but drops an image leaves the image recoverable.
	const shot = {
		type: "message",
		id: "shot",
		parentId: null,
		timestamp: "6",
		message: {
			role: "user",
			content: [
				{ type: "text", text: "keep this text" },
				{ type: "image", data: "AA==", mimeType: "image/png" },
			],
		},
	};
	const trimmed = {
		...context,
		sessionManager: {
			...context.sessionManager,
			getBranch: () => [
				shot,
				{
					type: "context_edit",
					id: "shot-edit",
					parentId: "shot",
					timestamp: "7",
					targetId: "shot",
					replacement: { content: "keep this text" },
				},
			],
			buildSessionProjection: () => ({
				entries: [
					{
						sourceEntry: shot,
						messages: [{ role: "user", content: "keep this text" }],
					},
				],
			}),
		},
	};
	const image = toolText(
		await run(tools, "history", { op: "search", query: "image/png" }, trimmed),
	);
	assert.match(image, /\[shot\] \[user\] keep this text\n\[1 image: image\/png\]/);
	assert.doesNotMatch(image, /Skipped/);
});

await test("history ranks matching original content before recovery and lookup echoes without hiding either", async () => {
	const { tools, context: base } = await setup();
	const image = { type: "image", data: "UE5HREFUQQ==", mimeType: "image/png" };
	const branch = [
		{
			type: "message",
			id: "owner",
			message: { role: "user", content: "needle original request" },
		},
		{
			type: "message",
			id: "assistant",
			message: { role: "assistant", content: "needle original response" },
		},
		{
			type: "message",
			id: "result",
			message: {
				role: "toolResult",
				toolName: "read",
				content: "needle original output",
			},
		},
		{
			type: "message",
			id: "namespaced-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						namespace: "lab",
						arguments: { query: "needle" },
					},
				],
			},
		},
		{
			type: "message",
			id: "namespaced-result",
			message: { role: "toolResult", toolName: "notes", namespace: "lab", content: "needle" },
		},
		{
			type: "compaction",
			details: { posthorse: 1, reason: "explicit" },
			id: "window",
			summary: "needle checkpoint",
		},
		{ type: "compaction", id: "summary", summary: "needle summary" },
		{ type: "branch_summary", id: "branch-summary", summary: "needle branch summary" },
		{
			type: "custom_message",
			id: "reminder",
			customType: "posthorse-reminder",
			content: "needle reminder",
		},
		{
			type: "message",
			id: "notes",
			message: { role: "toolResult", toolName: "notes", content: "needle saved note" },
		},
		{
			type: "message",
			id: "lookup",
			message: {
				role: "toolResult",
				toolName: "history",
				content: [{ type: "text", text: "needle recovered output" }, image],
			},
		},
		{
			type: "message",
			id: "rollover",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", name: "new_context", arguments: { handoff: "needle" } },
				],
			},
		},
		{
			type: "message",
			id: "mixed-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "notes",
						arguments: { op: "write", content: `needle ECHO ${"x".repeat(500)}` },
					},
					{
						type: "toolCall",
						name: "bash",
						arguments: { command: "needle MATCHING SIBLING" },
					},
				],
			},
		},
		{
			type: "message",
			id: "mixed-prose",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "needle MATCHING PROSE" },
					{ type: "text", text: "second line" },
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: `needle ECHO ${"x".repeat(500)}` },
					},
				],
			},
		},
		{
			type: "message",
			id: "mixed-echo",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "needle lookup-only" },
					},
					{ type: "text", text: "ordinary prose does not match" },
				],
			},
		},
		{
			type: "message",
			id: "current-search",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "[assistant] needle MATCHING PROSE" },
					},
				],
			},
		},
	].map((entry, index, entries) =>
		Object.assign({}, entry, {
			timestamp: `${index}`,
			parentId: entries[index - 1]?.id ?? null,
		}),
	);
	const context = branchContext(base, { branch });
	const search = async (query: string, limit = 50) =>
		toolText(await run(tools, "history", { op: "search", query, limit }, context));
	const ids = (text: string) =>
		[...text.matchAll(/\[window [^\]]+\] \[([^\]]+)\]/g)].map((match) => match[1]);
	const all = await search("NEEDLE");
	assert.deepEqual(ids(all), [
		"mixed-prose",
		"mixed-call",
		"namespaced-result",
		"namespaced-call",
		"result",
		"assistant",
		"owner",
		"current-search",
		"mixed-echo",
		"rollover",
		"lookup",
		"notes",
		"reminder",
		"branch-summary",
		"summary",
		"window",
	]);
	const originals = await search("needle", 7);
	assert.deepEqual(ids(originals), ids(all).slice(0, 7));
	assert.match(originals, /MATCHING PROSE/);
	assert.match(originals, /MATCHING SIBLING/);
	assert.doesNotMatch(originals, /ECHO/);
	assert.deepEqual(ids(await search("needle", 1)), ["mixed-prose"]);
	assert.deepEqual(ids(await search("needle MATCHING PROSE\nsecond line", 1)), ["mixed-prose"]);
	assert.deepEqual(ids(await search("[assistant] needle MATCHING PROSE", 1)), ["mixed-prose"]);
	assert.deepEqual(ids(await search("lookup-only")), ["mixed-echo"]);
	assert.match(all, /\[window window\] \[mixed-call\]/);
	const read = await run(tools, "history", { op: "read", id: "mixed-call" }, context);
	assert.match(toolText(read), /needle ECHO/);
	assert.match(toolText(read), /MATCHING SIBLING/);
	const recovered = await run(tools, "history", { op: "read", id: "lookup" }, context);
	assert.match(toolText(recovered), /needle recovered output/);
	assert.deepEqual(recovered.content.slice(1), [image]);
});

await test("history preserves assistant failures and ranks them ahead of recovery echoes", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "failed",
			message: {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "HTTP 429 QUOTA_EXCEEDED",
			},
		},
		{
			type: "message",
			id: "partial",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Partial response" },
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "prior state" },
					},
				],
				stopReason: "aborted",
				errorMessage: "QUOTA_EXCEEDED while streaming",
			},
		},
		{
			type: "message",
			id: "echo",
			message: {
				role: "toolResult",
				toolName: "notes",
				content: "QUOTA_EXCEEDED copied into notes",
			},
		},
	];
	const context = branchContext(base, { branch });
	assert.ok(
		toolText(await run(tools, "history", { op: "read", id: "failed" }, context)).endsWith(
			"[assistant] [error] HTTP 429 QUOTA_EXCEEDED",
		),
	);
	const partial = toolText(await run(tools, "history", { op: "read", id: "partial" }, context));
	assert.match(partial, /Partial response/);
	assert.match(partial, /\[aborted\] QUOTA_EXCEEDED while streaming/);
	const hit = toolText(
		await run(tools, "history", { op: "search", query: "QUOTA_EXCEEDED", limit: 1 }, context),
	);
	assert.match(hit, /\[partial\] \[assistant\] \[aborted\] QUOTA_EXCEEDED while streaming/);
	assert.doesNotMatch(hit, /\[echo\]/);
});

await test("all-session ranking keeps older originals ahead of newer echoes before applying the result limit", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const old = {
		type: "message",
		id: "old",
		message: { role: "user", content: "needle oldest original" },
	};
	const newer = {
		type: "message",
		id: "newer",
		message: { role: "toolResult", toolName: "bash", content: "needle newer original" },
	};
	const echoes = Array.from({ length: 6 }, (_, index) => ({
		type: "message",
		id: `echo-${index}`,
		message: {
			role: "toolResult",
			toolName: "history",
			content: `needle echo-only ${index}`,
		},
	}));
	for (const [index, entries] of [[old], [newer, ...echoes], [echoes[5]]].entries()) {
		const file = join(dir, `${index}.jsonl`);
		writeArchive(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
		utimesSync(file, new Date((index + 1) * 1000), new Date((index + 1) * 1000));
	}
	const { tools, context: base } = await setup();
	const context = branchContext(base, { sessionDir: dir });
	const search = async (query: string, limit: number) =>
		toolText(await run(tools, "history", { op: "search", query, all: true, limit }, context));
	const ids = (text: string) =>
		[...text.matchAll(/\[window initial\] \[([^\]]+)\]/g)].map((match) => match[1]);
	assert.deepEqual(ids(await search("needle", 1)), [archivedId("newer", "1.jsonl")]);
	assert.deepEqual(ids(await search("needle", 2)), [
		archivedId("newer", "1.jsonl"),
		archivedId("old", "0.jsonl"),
	]);
	assert.deepEqual(ids(await search("needle", 4)), [
		archivedId("newer", "1.jsonl"),
		archivedId("old", "0.jsonl"),
		archivedId("echo-5", "2.jsonl"),
		archivedId("echo-5", "1.jsonl"),
	]);
	const all = await search("needle", 50);
	assert.deepEqual(ids(all), [
		archivedId("newer", "1.jsonl"),
		archivedId("old", "0.jsonl"),
		archivedId("echo-5", "2.jsonl"),
		...echoes.map((entry) => archivedId(entry.id, "1.jsonl")).reverse(),
	]);
	assert.ok(
		all
			.split("\n")
			.some(
				(line) =>
					line.includes(`[${archivedId("echo-5", "2.jsonl")}]`) &&
					!line.includes("[subagent]"),
			),
	);
	assert.doesNotMatch(all, /\d\.jsonl/);
	assert.deepEqual(ids(await search("echo-only", 2)), [
		archivedId("echo-5", "2.jsonl"),
		archivedId("echo-5", "1.jsonl"),
	]);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(
		run(
			tools,
			"history",
			{ op: "search", query: "needle", all: true },
			context,
			controller.signal,
		),
		{ name: "AbortError" },
	);
});

await test("project search skips visible fork copies and edits once, retaining originals and fork-only changes", async (t) => {
	const dir = historyRoot(t);
	const manager = SessionManager.create(dir, dir);
	const original = manager.appendMessage({
		role: "user",
		content: "lineage original",
		timestamp: 1,
	});
	manager.appendMessage(fauxAssistantMessage("lineage answer"));
	const earlierEdit = manager.appendContextEdit(original, { content: "lineage edited" });
	manager.appendContextEdit(original, { content: "lineage edited and extended" });
	const file = requireValue(manager.getSessionFile());
	const fork = SessionManager.forkFrom(file, dir, dir);
	const change = fork.appendContextEdit(original, { content: "lineage fork only" });
	const forkFile = requireValue(fork.getSessionFile());
	// Reused entry IDs in independent sessions must not hide even identical text.
	writeFileSync(
		join(dir, "other.jsonl"),
		[
			JSON.stringify({ type: "session", version: 3, id: "other", cwd: dir }),
			JSON.stringify({
				type: "message",
				id: original,
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				message: { role: "user", content: "lineage edited and extended" },
			}),
		].join("\n"),
	);
	const { tools, context } = await setup();
	const result = await run(
		tools,
		"history",
		{ op: "search", query: "lineage", all: true },
		{ ...context, cwd: dir, sessionManager: manager },
	);
	const text = toolText(result);
	assert.ok(text.includes(`[${archivedId(original, basename(file))}]`), text);
	assert.ok(text.includes(`[${archivedId(original, basename(forkFile))}]`), text);
	assert.ok(text.includes(`[${archivedId(change, basename(forkFile))}]`), text);
	assert.ok(
		text.includes(
			`[${archivedId(original, "other.jsonl")}] [user] lineage edited and extended`,
		),
		text,
	);
	assert.ok(
		text.includes(`[${archivedId(earlierEdit, basename(file))}] [context_edit] lineage edited`),
	);
	assert.doesNotMatch(text, /lineage answer|\[context_edit\] lineage edited and extended/);
	assert.equal(result.details?.kind === "history-search" && result.details.skipped, 2);
});

await test("all-session search returns fork copies with their source-qualified references", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const original = join(dir, "original.jsonl");
	const fork = join(dir, "fork.jsonl");
	const sibling = join(dir, "sibling.jsonl");
	const grandchild = join(dir, "grandchild.jsonl");
	const sessionHeader = (id: string, parentSession?: string) =>
		JSON.stringify({
			type: "session",
			version: 3,
			id,
			...(parentSession === undefined ? {} : { parentSession }),
			timestamp: "2026-01-01T00:00:00Z",
			cwd: process.cwd(),
		});
	const shared = JSON.stringify({
		type: "message",
		id: "shared",
		parentId: null,
		message: { role: "user", content: "fork needle shared" },
	});
	const forkNew = JSON.stringify({
		type: "message",
		id: "fork-new",
		parentId: "shared",
		message: { role: "user", content: "fork needle newer" },
	});
	writeFileSync(original, [sessionHeader("original"), shared].join("\n"));
	writeFileSync(fork, [sessionHeader("fork", original), shared, forkNew].join("\n"));
	writeFileSync(sibling, [sessionHeader("sibling", original), shared, forkNew].join("\n"));
	writeFileSync(
		grandchild,
		[
			sessionHeader("grandchild", fork),
			shared,
			forkNew,
			JSON.stringify({
				type: "message",
				id: "grand-new",
				parentId: "fork-new",
				message: { role: "user", content: "fork needle latest" },
			}),
		].join("\n"),
	);
	utimesSync(original, new Date(1_000), new Date(1_000));
	utimesSync(fork, new Date(2_000), new Date(2_000));
	utimesSync(sibling, new Date(3_000), new Date(3_000));
	utimesSync(grandchild, new Date(4_000), new Date(4_000));
	const { tools, context: base } = await setup();
	const context = branchContext(base, { sessionDir: dir });
	const text = toolText(
		await run(
			tools,
			"history",
			{ op: "search", query: "fork needle", all: true, limit: 10 },
			context,
		),
	);
	assert.deepEqual(
		text.split("\n").map((line) => line.match(/\[window initial\] \[([^\]]+)\]/)?.[1]),
		[
			archivedId("grand-new", "grandchild.jsonl"),
			archivedId("fork-new", "grandchild.jsonl"),
			archivedId("shared", "grandchild.jsonl"),
			archivedId("fork-new", "sibling.jsonl"),
			archivedId("shared", "sibling.jsonl"),
			archivedId("fork-new", "fork.jsonl"),
			archivedId("shared", "fork.jsonl"),
			archivedId("shared", "original.jsonl"),
		],
	);
});
