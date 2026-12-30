import { strict as assert } from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue, record, stringValue } from "../harness.ts";
import { hostFixture, textOf, toolResults, toolTurn } from "../host-helpers.ts";
import { decodeCursor, cursorFor } from "../../src/history-cursor.ts";
import { toWindowedEntry, windowProjection } from "../../src/history-entries.ts";
import { searchPage } from "../../src/history-pages.ts";
import { PageReservations } from "../../src/paging.ts";
import { needleLines, prefilterNeedles } from "../../src/session-files.ts";
import {
	historySearchPage,
	indexedBranch,
	branchContext,
	setup,
	toolText,
	archivedId,
	writeArchive,
	run,
	usageContext,
	automaticHandoff,
} from "../posthorse-helpers.ts";

await test("history reads current entries without opening every archived session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-history-test-"));
	try {
		mkdirSync(join(dir, "unrelated.jsonl"));
		const { tools, context: base } = await setup();
		const context = branchContext(base, {
			sessionDir: dir,
			branch: [
				{
					type: "message",
					id: "current",
					parentId: null,
					timestamp: "1",
					message: { role: "user", content: "keep me" },
				},
			],
		});

		const reads = await Promise.all(
			Array.from({ length: 5 }, () =>
				run(tools, "history", { op: "read", id: "current" }, context),
			),
		);
		for (const result of reads) {
			assert.match(toolText(result), /keep me/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session history recurses and returns newest matching entries first", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-recursive-history-test-"));
	try {
		const nested = join(dir, "subagents");
		mkdirSync(nested);
		const oldFile = join(dir, "old.jsonl");
		const newFile = join(nested, "new.jsonl");
		writeArchive(
			oldFile,
			JSON.stringify({
				type: "message",
				id: "old",
				parentId: null,
				timestamp: "1",
				message: { role: "user", content: "recursive needle old" },
			}),
		);
		writeArchive(
			newFile,
			[
				JSON.stringify({
					type: "compaction",
					details: { posthorse: 1, reason: "explicit" },
					id: "nested-window",
					parentId: null,
					timestamp: "2",
					summary: "resume",
				}),
				JSON.stringify({
					type: "message",
					id: "nested-old",
					parentId: "nested-window",
					timestamp: "3",
					message: { role: "user", content: "recursive needle nested old" },
				}),
				JSON.stringify({
					type: "message",
					id: "nested-new",
					parentId: "nested-old",
					timestamp: "4",
					message: { role: "user", content: "recursive needle nested newest" },
				}),
			].join("\n"),
		);
		utimesSync(oldFile, new Date(1_000), new Date(1_000));
		utimesSync(newFile, new Date(2_000), new Date(2_000));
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
			/^4 \[subagent\] \[window nested-window\] \[nested-new@[\w-]{10}\] .+nested newest/s,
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
		assert.match(toolText(read), /^4 \[subagent\] \[window nested-window\] .+nested newest/s);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history keeps the selected session after a cwd override but excludes foreign and unidentified archives", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-history-scope-"));
	try {
		const entry = (id: string, content: string) =>
			JSON.stringify({
				type: "message",
				id,
				parentId: null,
				message: { role: "user", content },
			});
		const header = (cwd?: string) => JSON.stringify({ type: "session", id: "fixture", cwd });
		const current = join(dir, "current.jsonl");
		writeFileSync(
			current,
			`${header(join(dir, "prior-cwd"))}\n${entry("current", "scope needle current")}`,
		);
		writeFileSync(
			join(dir, "same.jsonl"),
			`invalid prefix\nnull\n${header(process.cwd())}\n${entry("same", "scope needle same")}`,
		);
		writeFileSync(
			join(dir, "foreign.jsonl"),
			`${header(join(dir, "foreign"))}\n${entry("foreign", "scope needle foreign")}`,
		);
		writeFileSync(
			join(dir, "legacy.jsonl"),
			`${header()}\n${entry("legacy", "scope needle legacy")}`,
		);
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir, sessionFile: current });
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "scope needle", all: true },
				context,
			),
		);
		assert.match(hits, /\[user\] scope needle current/);
		assert.match(hits, /\[user\] scope needle same/);
		assert.doesNotMatch(hits, /\[user\] scope needle (foreign|legacy)/);
		assert.match(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: archivedId("current", "current.jsonl") },
					context,
				),
			),
			/scope needle current/,
		);
		await Promise.all(
			["foreign", "legacy"].map((source) =>
				assert.rejects(
					run(
						tools,
						"history",
						{ op: "read", id: archivedId(source, `${source}.jsonl`) },
						context,
					),
					/No history entry/,
				),
			),
		);
		await assert.rejects(
			run(tools, "history", { op: "read", id: "same@" }, context),
			/No history entry/,
		);
		await assert.rejects(
			run(tools, "history", { op: "read", id: "21:45:25.912Z" }, context),
			/Pass an id exactly as history search prints it, such as 1a2f07de/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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

await test("archived history preserves Unicode separators across chunks and an unterminated final record", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-jsonl-"));
	try {
		const { tools, context: base } = await setup();
		const body = `${"x".repeat(66_000)}unicode needle\u2028line\u2029paragraph`;
		const entries = [
			{
				type: "compaction",
				details: { posthorse: 1, reason: "explicit" },
				id: "unicode-window",
				parentId: null,
				summary: "prior\u2028checkpoint",
			},
			{
				type: "message",
				id: "unicode",
				parentId: "unicode-window",
				message: { role: "user", content: body },
			},
			{
				type: "message",
				id: "last",
				parentId: "unicode",
				message: { role: "user", content: "final needle\u2029tail" },
			},
		];
		writeArchive(
			join(dir, "session.jsonl"),
			entries.map((entry) => JSON.stringify(entry)).join("\r\n"),
		);
		const context = branchContext(base, { sessionDir: dir });
		const hits = toolText(
			await run(tools, "history", { op: "search", query: "needle", all: true }, context),
		);
		assert.ok(
			hits.includes(`[window unicode-window] [${archivedId("unicode", "session.jsonl")}]`),
		);
		assert.ok(
			hits.includes(`[window unicode-window] [${archivedId("last", "session.jsonl")}]`),
		);
		const read = toolText(
			await run(tools, "history", { op: "read", id: "unicode", offset: 66_000 }, context),
		);
		assert.ok(read.endsWith(body.slice(66_000 - "[user] ".length)));
		assert.ok(
			toolText(await run(tools, "history", { op: "read", id: "last" }, context)).endsWith(
				"[user] final needle\u2029tail",
			),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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

await test("all-session ranking keeps older originals ahead of newer echoes before applying the result limit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-ranking-test-"));
	try {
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
			toolText(
				await run(tools, "history", { op: "search", query, all: true, limit }, context),
			);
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("same-MIME context edits expose the original image without re-listing its replacement", async () => {
	const { tools, context } = await setup();
	const manager = SessionManager.inMemory();
	const caption = { type: "text", text: "same caption" } as const;
	const original = { type: "image", data: "AA==", mimeType: "image/png" } as const;
	const id = manager.appendMessage({ role: "user", content: [caption, original], timestamp: 1 });
	const edit = manager.appendContextEdit(id, {
		content: [caption, { ...original, data: "AQ==" }],
	});
	const ctx = { ...context, sessionManager: manager };
	const found = toolText(await run(tools, "history", { op: "search", query: "image/png" }, ctx));
	assert.ok(found.includes(`[${id}]`), found);
	assert.ok(!found.includes(`[${edit}]`), found);
	assert.deepEqual((await run(tools, "history", { op: "read", id }, ctx)).content.slice(1), [
		original,
	]);
});

await test("same-MIME edits and summaries preserve audio, video, and document attachments without returning raw non-image blocks", async () => {
	const { handlers, tools, context } = await setup();
	const caption = { type: "text", text: "same caption" } as const;
	const audio = { type: "audio", data: "QVVESU8=", mimeType: "audio/wav" } as const;
	const video = {
		type: "video",
		mimeType: "video/mp4",
		source: { kind: "file", path: "/tmp/demo.mp4", size: 128, mtimeMs: 1 },
	} as const;
	const document = {
		type: "document",
		filename: "brief.pdf",
		mimeType: "application/pdf",
		data: "UERGRkFLRQ==",
	} as const;
	const docNoName = {
		type: "document",
		mimeType: "application/pdf",
		blobRef: `${"a".repeat(64)}.pdf`,
	} as const;
	const audioEntry = {
		type: "message",
		id: "audio-1",
		parentId: null,
		timestamp: "1",
		message: { role: "user", content: [caption, audio], timestamp: 1 },
	};
	const audioEdit = {
		type: "context_edit",
		id: "audio-edit",
		parentId: "audio-1",
		timestamp: "2",
		targetId: "audio-1",
		replacement: { content: [caption, { ...audio, data: "TkVXQVVESU8=" }] },
	};
	const videoEntry = {
		type: "message",
		id: "video-1",
		parentId: "audio-edit",
		timestamp: "3",
		message: { role: "user", content: [caption, video], timestamp: 2 },
	};
	const videoEdit = {
		type: "context_edit",
		id: "video-edit",
		parentId: "video-1",
		timestamp: "4",
		targetId: "video-1",
		replacement: { content: [caption] },
	};
	const docEntry = {
		type: "message",
		id: "doc-1",
		parentId: "video-edit",
		timestamp: "5",
		message: { role: "user", content: [document], timestamp: 3 },
	};
	const docEdit = {
		type: "context_edit",
		id: "doc-edit",
		parentId: "doc-1",
		timestamp: "6",
		targetId: "doc-1",
		replacement: { content: [{ ...document, data: "TkVXUERG" }] },
	};
	const activeDocEntry = {
		type: "message",
		id: "doc-2",
		parentId: "doc-edit",
		timestamp: "7",
		message: { role: "user", content: [docNoName], timestamp: 4 },
	};
	const branch = [
		audioEntry,
		audioEdit,
		videoEntry,
		videoEdit,
		docEntry,
		docEdit,
		activeDocEntry,
	];
	const ctx = {
		...context,
		sessionManager: {
			...context.sessionManager,
			...indexedBranch(branch),
			buildSessionProjection: () => ({
				entries: [
					{
						sourceEntry: audioEntry,
						messages: [{ role: "user", content: audioEdit.replacement.content }],
					},
					{ sourceEntry: audioEdit, messages: [] },
					{
						sourceEntry: videoEntry,
						messages: [{ role: "user", content: videoEdit.replacement.content }],
					},
					{ sourceEntry: videoEdit, messages: [] },
					{
						sourceEntry: docEntry,
						messages: [{ role: "user", content: docEdit.replacement.content }],
					},
					{ sourceEntry: docEdit, messages: [] },
					{
						sourceEntry: activeDocEntry,
						messages: [activeDocEntry.message],
					},
				],
			}),
		},
	};
	const audioId = audioEntry.id;
	const videoId = videoEntry.id;
	const docId = docEntry.id;
	const activeDocId = activeDocEntry.id;

	const audioFound = toolText(
		await run(tools, "history", { op: "search", query: "audio/wav" }, ctx),
	);
	assert.ok(audioFound.includes(`[${audioId}]`), audioFound);
	assert.ok(!audioFound.includes(`[${audioEdit.id}]`), audioFound);
	assert.match(audioFound, /\[1 audio: audio\/wav\]/u);
	assert.doesNotMatch(audioFound, /QVVESU8|TkVXQVVESU8/u);

	const videoFound = toolText(
		await run(tools, "history", { op: "search", query: "video/mp4" }, ctx),
	);
	assert.ok(videoFound.includes(`[${videoId}]`), videoFound);
	assert.ok(!videoFound.includes(`[${videoEdit.id}]`), videoFound);
	assert.match(videoFound, /\[1 video: video\/mp4\]/u);

	const docFound = toolText(
		await run(tools, "history", { op: "search", query: "application/pdf" }, ctx),
	);
	assert.ok(docFound.includes(`[${docId}]`), docFound);
	assert.ok(!docFound.includes(`[${docEdit.id}]`), docFound);
	assert.ok(!docFound.includes(`[${activeDocId}]`), docFound);
	assert.match(docFound, /\[1 document: brief\.pdf \(application\/pdf\)\]/u);
	assert.match(docFound, /Skipped 2 matches already in your active context/u);

	for (const [id, expected] of [
		[audioId, /\[1 audio: audio\/wav\]/u],
		[videoId, /\[1 video: video\/mp4\]/u],
		[docId, /\[1 document: brief\.pdf \(application\/pdf\)\]/u],
		[activeDocId, /\[1 document: application\/pdf\]/u],
	] as const) {
		const read = await run(tools, "history", { op: "read", id }, ctx);
		assert.match(toolText(read), expected);
		assert.equal(read.content.length, 1, "history read never leaks non-image media blocks");
		assert.doesNotMatch(toolText(read), /QVVESU8|UERGRkFLRQ/u);
	}

	const handoff = automaticHandoff(handlers, context, [
		{
			type: "message",
			id: audioId,
			timestamp: "1",
			message: { role: "user", content: [audio] },
		},
		{
			type: "message",
			id: videoId,
			timestamp: "2",
			message: { role: "user", content: [video] },
		},
		{
			type: "message",
			id: docId,
			timestamp: "3",
			message: { role: "user", content: [document] },
		},
		{ type: "message", id: "reviewed", message: fauxAssistantMessage("Reviewed.") },
	]);
	assert.match(handoff, /\[1 audio: audio\/wav\] \(summary only\)/u);
	assert.match(handoff, /\[1 video: video\/mp4\] \(summary only\)/u);
	assert.match(handoff, /\[1 document: brief\.pdf \(application\/pdf\)\] \(summary only\)/u);
	assert.doesNotMatch(
		handoff,
		/recover with history read id|non-text content|QVVESU8|UERGRkFLRQ/u,
	);
});

await test("non-persisting history pages across active and archived entries, original before echo", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "history-memory-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previous;
		}
	});
	const peer = SessionManager.create(dir);
	const archived = peer.appendMessage({ role: "user", content: "needle peer", timestamp: 1 });
	peer.appendMessage(fauxAssistantMessage("done"));
	const manager = SessionManager.inMemory(dir);
	const active = manager.appendMessage({ role: "user", content: "needle active", timestamp: 1 });
	const echo = manager.appendMessage({
		role: "toolResult",
		toolCallId: "search",
		toolName: "history",
		content: [{ type: "text", text: "needle echo" }],
		isError: false,
		timestamp: 2,
	});
	manager.appendCompaction("after", null, 1000);
	const { tools, context } = await setup();
	const ctx = { ...context, cwd: dir, sessionManager: manager };
	const search = { op: "search", query: "needle", limit: 1 };
	assert.ok(toolText(await run(tools, "history", search, ctx)).includes(`[${active}]`));
	let cursor: string | undefined;
	const ids: string[] = [];
	do {
		const { id, output } = historySearchPage(
			await run(tools, "history", { ...search, all: true, cursor }, ctx),
		);
		assert.ok(!ids.includes(id));
		ids.push(id);
		assert.match(toolText(await run(tools, "history", { op: "read", id }, ctx)), /needle/u);
		cursor = output.match(/continue with cursor "([^"]+)"/u)?.[1];
	} while (cursor !== undefined);
	assert.deepEqual(
		ids.map((id) => id.split("@")[0]),
		[active, archived, echo],
	);
});

await test("history and its all parameter describe child runs in project-wide searches", async () => {
	const { toolDefinitions } = await setup();
	const history = requireValue(toolDefinitions.find(({ name }) => name === "history"));
	const properties = record(record(history.parameters).properties);
	assert.match(
		stringValue(history.description),
		/all=true includes this project's other sessions and child runs/u,
	);
	assert.match(stringValue(record(properties.all).description), /other sessions and child runs/u);
});

await test("the reference explains rollover, history visibility, and child run provenance", () => {
	const reference = readFileSync(new URL("../../docs/reference.md", import.meta.url), "utf8");
	assert.ok(reference.includes("Automatic rollover without a generated progress summary"));
	assert.ok(
		reference.includes(
			"`search` skips content already visible in the active context, but earlier image-bearing versions remain searchable",
		),
	);
	assert.ok(/Hits from child runs .* are tagged `\[subagent\]`/u.test(reference));
});

await test("history returns stored images for a requested entry and summarizes them elsewhere", async () => {
	const { handlers, tools, context: base } = await setup();
	const png = { type: "image", data: "UE5HREFUQQ==", mimeType: "image/png" };
	const jpeg = { type: "image", data: "SlBFR0RBVEE=", mimeType: "image/jpeg" };
	const webp = { type: "image", data: "V0VCUERBVEE=", mimeType: "image/webp" };
	const branch = [
		{
			type: "message",
			id: "img-user",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: [png] },
		},
		{
			type: "message",
			id: "img-tool",
			parentId: "img-user",
			timestamp: "2",
			message: { role: "toolResult", toolName: "screenshot", content: [jpeg] },
		},
		{
			type: "message",
			id: "mixed",
			parentId: "img-tool",
			timestamp: "3",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "look at this" },
					webp,
					{ type: "text", text: "and fix it" },
				],
			},
		},
	];
	const context = branchContext(base, { branch });

	const user = await run(tools, "history", { op: "read", id: "img-user" }, context);
	assert.match(
		stringValue(requireValue(user.content[0]).text),
		/\[user\] \[1 image: image\/png\]/,
	);
	assert.deepEqual(user.content.slice(1), [png]);
	const tool = await run(tools, "history", { op: "read", id: "img-tool" }, context);
	assert.match(
		stringValue(requireValue(tool.content[0]).text),
		/\[toolResult\] \[1 image: image\/jpeg\]/,
	);
	assert.deepEqual(tool.content.slice(1), [jpeg]);
	const mixed = await run(tools, "history", { op: "read", id: "mixed" }, context);
	assert.match(
		stringValue(requireValue(mixed.content[0]).text),
		/look at this\nand fix it\n\[1 image: image\/webp\]/,
	);
	assert.deepEqual(mixed.content.slice(1), [webp]);
	const laterPage = await run(tools, "history", { op: "read", id: "mixed", offset: 5 }, context);
	assert.equal(laterPage.content.length, 1, "images ride along with the first page only");

	const longImage = [
		{
			type: "message",
			id: "long-image",
			parentId: null,
			timestamp: "4",
			message: {
				role: "user",
				content: [{ type: "text", text: "z".repeat(25_000) }, png],
			},
		},
	];
	const tightImage = branchContext(usageContext(base, 100_000, 82_117), { branch: longImage });
	const tight = await run(tools, "history", { op: "read", id: "long-image" }, tightImage);
	assert.deepEqual(tight.content.slice(1), [png], "a tight read still returns the next image");
	assert.match(
		toolText(tight),
		/\[chars 0-1000 of \d+\][\s\S]*and offset 1000 and imageOffset 1\./,
	);

	const search = toolText(
		await run(tools, "history", { op: "search", query: "image/" }, context),
	);
	assert.match(search, /\[img-tool\] \[toolResult\] \[1 image: image\/jpeg\]/);
	assert.match(search, /\[img-user\] \[user\] \[1 image: image\/png\]/);
	assert.doesNotMatch(search, /UE5HREFUQQ|SlBFR0RBVEE/);

	const handoff = automaticHandoff(handlers, context, [
		...branch,
		{ type: "message", id: "reviewed", message: fauxAssistantMessage("Reviewed.") },
	]);
	assert.match(
		handoff,
		/\[owner input \| 1 \| entry img-user\]\n\[1 image: image\/png\] — recover with history read id img-user/,
	);
	assert.match(
		handoff,
		/look at this\nand fix it\n\[1 image: image\/webp\] — recover with history read id mixed/,
	);
	assert.doesNotMatch(handoff, /UE5HREFUQQ|SlBFR0RBVEE|V0VCUERBVEE/);
});

await test("history image continuations preserve order and text, even near the rollover line", async () => {
	await Promise.all(
		["short", "x".repeat(25_000)].map(async (text) => {
			const { handlers, tools, context: base } = await setup();
			const images = Array.from({ length: 13 }, (_, index) => ({
				type: "image",
				mimeType: "image/png",
				data: Buffer.from(`image ${index}`).toString("base64"),
			}));
			const context = branchContext(usageContext(base, 32_000, 1_000), {
				branch: [
					{
						type: "message",
						id: "images",
						message: { role: "user", content: [{ type: "text", text }, ...images] },
					},
				],
			});
			let offset = 0,
				imageOffset = 0;
			let recoveredText = "";
			const recoveredImages = [];
			for (let page = 0; page < 30; page++) {
				requireValue(handlers.get("turn_start"))({}, context);
				const result = await run(
					tools,
					"history",
					{ op: "read", id: "images", offset, imageOffset },
					context,
				);
				const display = result.details;
				assert.equal(display?.kind, "history-read");
				recoveredText += toolText(result).slice(
					display.headerLength,
					display.headerLength + display.end - display.offset,
				);
				recoveredImages.push(...result.content.slice(1));
				const next =
					toolText(result).match(/and offset (\d+) and imageOffset (\d+)\./) ?? undefined;
				if (next === undefined) {
					break;
				}
				offset = Number(next[1]);
				imageOffset = Number(next[2]);
				assert.ok(offset > display.offset || imageOffset > (display.imageOffset ?? 0));
			}
			assert.equal(recoveredText, `[user] ${text}\n[13 images: image/png]`);
			assert.deepEqual(recoveredImages, images);
			const pastImage = await run(
				tools,
				"history",
				{ op: "read", id: "images", imageOffset: 14 },
				context,
			);
			assert.equal(
				toolText(pastImage),
				'Image offset 14 is past the end of history entry "images" (13 images). Restart with offset 0 and imageOffset 0.',
			);
			assert.equal(pastImage.content.length, 1);
			const tight = usageContext(context, 32_000, 14_117);
			const page = await run(
				tools,
				"history",
				{ op: "read", id: "images", offset: 5, imageOffset: 4 },
				tight,
			);
			assert.deepEqual(page.content.slice(1), [images[4]]);
			assert.match(toolText(page), /and offset \d+ and imageOffset 5\./);
		}),
	);
});

await test("history flattens bashExecution entries and honors excludeFromContext", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "sh",
			parentId: null,
			timestamp: "1",
			message: { role: "bashExecution", command: "ls -la", output: "total 0\nnotes.md" },
		},
		{
			type: "message",
			id: "hidden",
			parentId: "sh",
			timestamp: "2",
			message: {
				role: "bashExecution",
				command: "cat token",
				output: "TOPSECRET",
				excludeFromContext: true,
			},
		},
	];
	const context = branchContext(base, { branch });
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "notes.md" }, context)),
		/\[sh\] \[bashExecution\] \$ ls -la\ntotal 0\nnotes\.md/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "read", id: "sh" }, context)),
		/\[bashExecution\] \$ ls -la\ntotal 0\nnotes\.md$/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "TOPSECRET" }, context)),
		/No history matches/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "cat token" }, context)),
		/No history matches/,
	);
	const hidden = toolText(await run(tools, "history", { op: "read", id: "hidden" }, context));
	assert.match(hidden, /\[bashExecution\] \(excluded from model context by Pi\)$/);
	assert.doesNotMatch(hidden, /TOPSECRET|cat token/);
	const excluded = requireValue(branch[1]);
	context.sessionManager = {
		...context.sessionManager,
		buildSessionProjection: () => ({
			entries: [{ sourceEntry: excluded, messages: [excluded.message] }],
		}),
	};
	const result = await run(
		tools,
		"history",
		{ op: "search", query: "excluded from model context" },
		context,
	);
	assert.match(
		toolText(result),
		/\[hidden\] \[bashExecution\] \(excluded from model context by Pi\)/,
	);
	assert.doesNotMatch(toolText(result), /Skipped/);
});

await test("history ignores stray paging fields and distinguishes the end of an entry from overshooting it", async () => {
	const { tools, context: base } = await setup();
	const branch = ["one", "two"].map((id) => ({
		type: "message",
		id,
		message: { role: "user", content: `needle ${id}` },
	}));
	const context = branchContext(base, { branch });
	const search = async (cursor?: string) =>
		historySearchPage(
			await run(
				tools,
				"history",
				{ op: "search", query: "needle", limit: 1, cursor, offset: 5 },
				context,
			),
		);
	const first = await search();
	assert.equal(first.id, "two");
	assert.match(first.output, /Search uses cursor, not offset/);
	const cursor = requireValue(first.output.match(/continue with cursor "([^"]+)"/)?.[1]);
	const next = await search(cursor);
	assert.equal(next.id, "one");
	assert.match(next.output, /Search uses cursor, not offset/);
	const read = async (offset: number) =>
		toolText(
			await run(tools, "history", { op: "read", id: next.id, limit: 1, offset }, context),
		);
	const entry = await read(0);
	assert.match(entry, /\[user\] needle one/);
	assert.match(entry, /\[Omit limit for history read/);
	const end = "[user] needle one".length;
	assert.match(await read(end), /End of history entry "one"/);
	assert.match(await read(end + 1), /Offset \d+ is past the end of history entry "one"/);
});

await test("project search skips visible fork copies and edits once, retaining originals and fork-only changes", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-lineage-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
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

await test("all-session search returns fork copies with their source-qualified references", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-fork-test-"));
	try {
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session history reads the searched entry when independent sessions reuse an entry id", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-id-collision-"));
	try {
		for (const [name, content, time] of [
			["older", "needle approved requirement", 1_000],
			["newer", "needle unrelated request", 2_000],
		] as const) {
			const file = join(dir, `${name}.jsonl`);
			writeFileSync(
				file,
				[
					{
						type: "session",
						version: 3,
						id: `session-${name}`,
						timestamp: new Date(time).toISOString(),
						cwd: process.cwd(),
					},
					{
						type: "message",
						id: "deadbeef",
						parentId: null,
						timestamp: new Date(time).toISOString(),
						message: { role: "user", content },
					},
					{
						type: "message",
						id: "samecopy",
						parentId: "deadbeef",
						timestamp: new Date(3_000).toISOString(),
						message: { role: "user", content: "exact repeated request" },
					},
					{
						type: "message",
						id: "feedface",
						parentId: "samecopy",
						timestamp: new Date(3_000).toISOString(),
						message: {
							role: "user",
							content: [
								{
									type: "image",
									mimeType: "image/png",
									data: Buffer.from(name).toString("base64"),
								},
							],
						},
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			utimesSync(file, new Date(time), new Date(time));
		}
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const search = (query: string, cursor?: string) =>
			run(tools, "history", { op: "search", query, all: true, limit: 1, cursor }, context);
		const older = toolText(await search("approved"));
		const id = older.match(/\[window initial\] \[([^\]]+)\]/)?.[1];
		assert.notEqual(id, undefined);
		assert.equal(id, archivedId("deadbeef", "older.jsonl"));
		const read = toolText(await run(tools, "history", { op: "read", id }, context));
		assert.match(read, /\[user\] needle approved requirement$/);

		const first = toolText(await search("needle"));
		assert.match(
			first,
			new RegExp(
				`^\\S+ \\[window initial\\] \\[${archivedId("deadbeef", "newer.jsonl")}\\] \\[user\\] needle unrelated request`,
			),
		);
		const cursor = first.match(/\[More results; continue with cursor "([^"]+)"/)?.[1];
		assert.notEqual(
			cursor,
			undefined,
			"the older session must not be hidden by a colliding id",
		);
		const second = toolText(await search("needle", cursor));
		assert.match(second, /\[user\] needle approved requirement/);
		assert.ok(second.includes(`[${id}]`), "the paged hit must use the same read reference");

		const images = toolText(
			await run(tools, "history", { op: "search", query: "image/png", all: true }, context),
		);
		assert.ok(images.includes(`[${archivedId("feedface", "newer.jsonl")}]`));
		assert.ok(images.includes(`[${archivedId("feedface", "older.jsonl")}]`));
		const olderImage = await run(
			tools,
			"history",
			{ op: "read", id: archivedId("feedface", "older.jsonl") },
			context,
		);
		assert.deepEqual(olderImage.content.slice(1), [
			{
				type: "image",
				mimeType: "image/png",
				data: Buffer.from("older").toString("base64"),
			},
		]);
		const repeated = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "exact repeated", all: true },
				context,
			),
		);
		assert.ok(repeated.includes(`[${archivedId("samecopy", "older.jsonl")}]`));
		assert.ok(repeated.includes(`[${archivedId("samecopy", "newer.jsonl")}]`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session history cursors fit the declared limit for nested session files", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-long-source-"));
	try {
		const source = join("a".repeat(180), "b".repeat(180), "newest.jsonl");
		const nested = join(dir, "a".repeat(180), "b".repeat(180));
		mkdirSync(nested, { recursive: true });
		for (const [file, id, time] of [
			[join(nested, "newest.jsonl"), "newest", 2_000],
			[join(dir, "older.jsonl"), "older", 1_000],
		] as const) {
			writeArchive(
				file,
				JSON.stringify({
					type: "message",
					id,
					parentId: null,
					message: { role: "user", content: "needle" },
				}),
			);
			utimesSync(file, new Date(time), new Date(time));
		}
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const first = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "needle", all: true, limit: 1 },
				context,
			),
		);
		assert.ok(first.includes(`[${archivedId("newest", source)}]`));
		const cursor = first.match(/\[More results; continue with cursor "([^"]+)"/)?.[1];
		assert.notEqual(cursor, undefined);
		assert.ok(requireValue(cursor).length <= 512);
		const next = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "needle", all: true, limit: 1, cursor },
				context,
			),
		);
		assert.ok(next.includes(`[${archivedId("older", "older.jsonl")}]`));
		assert.ok(first.includes("[subagent]"), "nested session hits are marked as child runs");
		assert.ok(!next.includes("[subagent]"), "top-level session hits carry no subagent marker");
		const read = toolText(
			await run(tools, "history", { op: "read", id: archivedId("newest", source) }, context),
		);
		assert.ok(read.includes(`[subagent] [window initial] [${archivedId("newest", source)}]`));
		assert.ok(read.endsWith("[user] needle"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session search finds the same entries with or without ripgrep, including text raw JSONL cannot show", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-prefilter-"));
	try {
		const archive = (name: string, content: string) =>
			writeArchive(
				join(dir, `${name}.jsonl`),
				JSON.stringify({
					type: "message",
					id: name,
					parentId: null,
					message: { role: "user", content },
				}),
			);
		archive("quoted", 'say "needle" twice');
		archive("plain", "a plain needle");
		archive("other", "nothing here");
		archive("dotted", `${"İstanbul Airport (IST)\n".repeat(144)}Arrival gate changed to B19.`);
		archive("lone", "half \ud83d moon");
		writeArchive(
			join(dir, "image.jsonl"),
			JSON.stringify({
				type: "message",
				id: "image",
				parentId: null,
				message: {
					role: "user",
					content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
				},
			}),
		);
		const { tools, context: base } = await setup();
		const context = {
			...base,
			sessionManager: { ...base.sessionManager, getSessionDir: () => dir },
		};
		const hits = async (query: string) =>
			[
				...toolText(
					await run(tools, "history", { op: "search", query, all: true }, context),
				).matchAll(/\[window \S+\] \[([^@\]]+)@/g),
			]
				.map((match) => requireValue(match[1]))
				.sort();
		// JSON escapes quotes and lone surrogates, the renderer adds image counts, and İ folds to two characters.
		const queries = ["needle", '"needle"', "1 image", "İstanbul", "half \ud83d"];
		const expected = [["plain", "quoted"], ["quoted"], ["image"], ["dotted"], ["lone"]];
		// Run without rg first so a stat-cached offset list cannot bypass the streaming path.
		const { PATH, PI_CODING_AGENT_DIR } = process.env;
		process.env.PATH = "";
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			assert.deepEqual(
				await Promise.all(queries.map(hits)),
				expected,
				"without ripgrep every session file is scanned",
			);
		} finally {
			if (PATH === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = PATH;
			}
			if (PI_CODING_AGENT_DIR === undefined) {
				delete process.env.PI_CODING_AGENT_DIR;
			} else {
				process.env.PI_CODING_AGENT_DIR = PI_CODING_AGENT_DIR;
			}
		}
		assert.deepEqual(await Promise.all(queries.map(hits)), expected);
		assert.match(
			toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "arrival gate", all: true },
					context,
				),
			),
			/Arrival gate changed to B19/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function normalizedOnlyQueries(normalized: string, raw: string): readonly string[] {
	const words = [...normalized.matchAll(/[\p{L}\p{N}_./-]+/gu)];
	const queries: string[] = [];
	for (const [first, word] of words.entries()) {
		for (let last = first; last < Math.min(words.length, first + 3); last++) {
			const end = requireValue(words[last]);
			const query = normalized.slice(word.index, end.index + end[0].length);
			if (!raw.includes(query)) {
				queries.push(query);
			}
		}
	}
	return queries;
}

await test("archive prefilters preserve every normalized-only query", () => {
	const image = (mimeType?: string) => ({
		type: "image",
		data: "AA==",
		...(mimeType === undefined ? {} : { mimeType }),
	});

	const entries = [
		{
			type: "message",
			id: "pix",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "two shots" },
					image("image/png"),
					image("image/jpeg"),
					image(""),
					image(),
				],
			},
		},
		{
			type: "message",
			id: "media",
			message: {
				role: "user",
				content: [
					{ type: "audio", data: "AA==", mimeType: "audio/wav" },
					{ type: "audio", data: "AA==", mimeType: "audio/mpeg" },
					{
						type: "video",
						mimeType: "video/mp4",
						source: { kind: "file", path: "/tmp/clip.mp4", size: 1, mtimeMs: 1 },
					},
					{ type: "video", data: "AA==", mimeType: "" },
					{
						type: "document",
						filename: "a.pdf",
						mimeType: "application/pdf",
						data: "AA==",
					},
					{
						type: "document",
						filename: "b.pdf",
						mimeType: "application/pdf",
						source: { kind: "uri", uri: "https://example.org/b.pdf" },
					},
				],
			},
		},
		{
			type: "message",
			id: "invoke",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "toolu_a",
						name: "record",
						namespace: "lab",
						arguments: { target: "a" },
						executionArguments: { target: "b" },
					},
				],
				stopReason: "error",
				errorMessage: "quota hit",
			},
		},
		{
			type: "message",
			id: "outcome",
			message: {
				role: "toolResult",
				toolName: "record",
				namespace: "lab",
				toolCallId: "toolu_a",
				content: [{ type: "text", text: "done" }, image("image/png")],
			},
		},
		{
			type: "message",
			id: "sh",
			message: { role: "bashExecution", command: "ls", output: "notes.md" },
		},
		{
			type: "message",
			id: "quiet",
			message: {
				role: "bashExecution",
				command: "cat secret",
				output: "x",
				excludeFromContext: true,
			},
		},
		{ type: "compaction", id: "digest", summary: "summarized" },
		{ type: "branch_summary", id: "fork", summary: "branched" },
		{
			type: "custom_message",
			id: "note",
			customType: "intercom_message",
			content: [{ type: "text", text: "ping" }, image("image/png")],
		},

		{ type: "custom_message", id: "plain", content: "hush" },
		{
			type: "custom",
			id: "nested",
			customType: "fitch-kit-nested-question",
			data: {
				parentToolCallId: "task",
				toolCallId: "task/1",
				details: { answers: [{ question: "Publish?", answer: "Hold." }] },
			},
		},
		{
			type: "context_edit",
			id: "trim",
			targetId: "outcome",
			replacement: { content: "trimmed" },
		},
	];
	const project = windowProjection();
	for (const entry of entries) {
		const normalized = requireValue(toWindowedEntry(entry, project(entry))).text.toLowerCase();
		const raw = JSON.stringify(entry);
		for (const query of normalizedOnlyQueries(normalized, raw.toLowerCase())) {
			const needles = prefilterNeedles(query);
			if (needles !== undefined) {
				const matcher = needleLines(needles);
				assert.ok(
					matcher.test(Buffer.from(raw).toString(matcher.encoding)),
					`${entry.id}: ${JSON.stringify(query)}`,
				);
			}
		}
	}
});

await test("session search and archived reads preserve modification-time ordering including ties", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-mtime-test-"));
	try {
		for (const [name, mtime] of [
			["z", 1000],
			["m", 2000],
			["a", 2000],
		] as const) {
			const file = join(dir, `${name}.jsonl`);
			writeArchive(
				file,
				[
					{
						type: "message",
						id: "shared",
						message: { role: "user", content: "shared ancestor" },
					},
					{
						type: "message",
						id: name,
						parentId: "shared",
						message: { role: "user", content: "mtime needle" },
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		}
		const expected = readdirSync(dir).sort(
			(a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs,
		);
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const search = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "mtime needle", all: true },
				context,
			),
		);
		assert.deepEqual(
			search.split("\n").map((line) => line.match(/\[window initial\] \[([^\]]+)\]/)?.[1]),
			expected.map((file) => archivedId(file.replace(/\.jsonl$/, ""), file)),
		);
		const read = toolText(await run(tools, "history", { op: "read", id: "shared" }, context));
		assert.ok(
			read.includes(`[${archivedId("shared", requireValue(expected[0]))}]`),
			"a bare id resolves in the newest session and prints its qualified id",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history normalizes operation to op without exposing operation or relaxing strict validation", async (t) => {
	const { tools, toolDefinitions, context: base } = await setup();
	const history = requireValue(toolDefinitions.find(({ name }) => name === "history"));
	const schema = record(history.parameters);
	const properties = record(schema.properties);
	assert.equal(schema.additionalProperties, false);
	assert.equal(Object.hasOwn(properties, "operation"), false);

	const context = branchContext(base, {
		branch: [
			{
				type: "message",
				id: "alias-hit",
				parentId: null,
				timestamp: "1",
				message: { role: "user", content: "alias needle payload" },
			},
		],
	});
	const searched = await run(
		tools,
		"history",
		{ operation: "search", query: "alias needle" },
		context,
	);
	assert.match(toolText(searched), /\[alias-hit\].*alias needle payload/u);
	const entry = await run(tools, "history", { operation: "read", id: "alias-hit" }, context);
	assert.match(toolText(entry), /alias needle payload/u);

	await assert.rejects(
		() =>
			run(
				tools,
				"history",
				{ op: "search", operation: "read", query: "alias needle" },
				context,
			),
		/must satisfy the registered schema/u,
	);
	await assert.rejects(
		() =>
			run(
				tools,
				"history",
				{ operation: "search", query: "alias needle", unknown: true },
				context,
			),
		/must satisfy the registered schema/u,
	);
	await assert.rejects(
		() =>
			run(tools, "history", { op: "search", query: "alias needle", unknown: true }, context),
		/must satisfy the registered schema/u,
	);

	const h = await hostFixture(t);
	const id = h.sessionManager.appendMessage({
		role: "user",
		content: "ALIAS_HOST_NEEDLE",
		timestamp: 1,
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Verify history operation alias." })),
		toolTurn(
			fauxToolCall("history", { operation: "search", query: "ALIAS_HOST_NEEDLE" }),
			fauxToolCall("history", { operation: "read", id }),
			fauxToolCall("history", {
				op: "search",
				operation: "read",
				query: "ALIAS_HOST_NEEDLE",
			}),
			fauxToolCall("history", {
				operation: "search",
				query: "ALIAS_HOST_NEEDLE",
				unknown: true,
			}),
			fauxToolCall("history", {
				op: "search",
				query: "ALIAS_HOST_NEEDLE",
				extra: 1,
			}),
		),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Run history alias checks.");
	const [hostSearch, hostRead, hostConflict, hostUnknownAlias, hostUnknownOp] = toolResults(
		h.sessionManager,
		"history",
	);
	assert.equal(requireValue(hostSearch).isError, false, textOf(hostSearch));
	assert.match(textOf(hostSearch), /ALIAS_HOST_NEEDLE/u);
	assert.equal(requireValue(hostRead).isError, false, textOf(hostRead));
	assert.match(textOf(hostRead), /ALIAS_HOST_NEEDLE/u);
	assert.equal(requireValue(hostConflict).isError, true);
	assert.match(textOf(hostConflict), /Validation failed for tool "history"/u);
	assert.match(textOf(hostConflict), /operation/u);
	assert.equal(requireValue(hostUnknownAlias).isError, true);
	assert.match(textOf(hostUnknownAlias), /Validation failed for tool "history"/u);
	assert.match(textOf(hostUnknownAlias), /unknown/u);
	assert.equal(requireValue(hostUnknownOp).isError, true);
	assert.match(textOf(hostUnknownOp), /Validation failed for tool "history"/u);
	assert.match(textOf(hostUnknownOp), /extra/u);
});

await test("searchPage errors when an oversized entry id cannot fit even one hit and decodeCursor rejects invalid or mismatched cursors", async () => {
	// A 500-char ID can fit alone but cannot fit together with its continuation cursor.
	const oversizedId = "x".repeat(500);
	const key = "scope-key";
	const hit = {
		id: oversizedId,
		priority: 0 as const,
		text: `[window initial] [${oversizedId}] [user] needle payload`,
		continuationLabel: " [user]",
		headerLength: 20 + oversizedId.length,
	};
	const host = {
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 95_000, contextWindow: 100_000, percent: 95 }),
		getSystemPrompt: () => "Oversized id pagination",
	};
	assert.throws(
		() =>
			searchPage(
				{
					hits: [hit, { ...hit, id: "older" }],
					skipped: 0,
					cursor: undefined,
					key,
					limit: 10,
				},
				{ op: "search", query: "needle" },
				host,
				new PageReservations(() => 0),
			),
		/History entry id is too large for pagination\./u,
	);

	// Direct decodeCursor validation across malformed encodings, bad tuples, invalid fields, and mismatched scopes.
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	assert.equal(decodeCursor(undefined, key), undefined);
	assert.equal(decodeCursor("", key), undefined);
	for (const bad of [
		"   ",
		"!!!not-json!!!",
		encode("not-a-tuple"),
		encode(["e1", 0, 0]),
		encode(["e1", 0, 0, key, "extra"]),
		encode(["", 0, 0, key]),
		encode([123, 0, 0, key]),
		encode(["e1", 2, 0, key]),
		encode(["e1", -1, 0, key]),
		encode(["e1", "0", 0, key]),
		encode(["e1", 0, -1, key]),
		encode(["e1", 0, 1.5, key]),
		encode(["e1", 0, Number.MAX_SAFE_INTEGER + 1, key]),
		encode(["e1", 0, 0, "other-scope-key"]),
	]) {
		assert.throws(() => decodeCursor(bad, key), `must reject malformed cursor: ${bad}`);
	}
	const valid = cursorFor(key, { id: "e1", priority: 0 }, 12);
	assert.deepEqual(decodeCursor(valid, key), ["e1", 0, 12, key]);
	// Strict base64url rejects non-alphabet characters (e.g. "$") that Buffer.from silently strips.
	assert.throws(
		() => decodeCursor(`${valid.slice(0, 4)}$${valid.slice(4)}`, key),
		/Invalid cursor encoding\./u,
	);

	// End-to-end tool rejection for cross-query and cross-scope (all: false vs all: true) cursor reuse,
	// plus verifying a 400-char entry id emits a cursor accepted by the history tool schema.
	const { tools, context: base } = await setup();
	const longId = "a".repeat(400);
	const context = branchContext(base, {
		branch: [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "1",
				message: { role: "user", content: "cursor-alpha shared" },
			},
			{
				type: "message",
				id: longId,
				parentId: "m1",
				timestamp: "2",
				message: { role: "user", content: "cursor-alpha shared" },
			},
		],
	});
	const page = toolText(
		await run(tools, "history", { op: "search", query: "cursor-alpha", limit: 1 }, context),
	);
	const cursor = requireValue(page.match(/continue with cursor "([^"]+)"/u)?.[1]);
	assert.ok(cursor.length > 512, `expected 400-char id cursor > 512 chars, got ${cursor.length}`);
	const nextPage = toolText(
		await run(
			tools,
			"history",
			{ op: "search", query: "cursor-alpha", cursor, limit: 1 },
			context,
		),
	);
	assert.match(nextPage, /\[m1\] \[user\] cursor-alpha shared/u);
	await assert.rejects(
		() => run(tools, "history", { op: "search", query: "shared", cursor, limit: 1 }, context),
		/Invalid history cursor or changed query\/scope/u,
	);
	await assert.rejects(
		() =>
			run(
				tools,
				"history",
				{ op: "search", query: "cursor-alpha", all: true, cursor, limit: 1 },
				context,
			),
		/Invalid history cursor or changed query\/scope/u,
	);

	// Even with generous page capacity, searchPage never emits a cursor exceeding schema maxLength.
	const hugeId = "z".repeat(2_000);
	const generousHost = {
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 1_000, contextWindow: 200_000, percent: 1 }),
		getSystemPrompt: () => "Huge id pagination",
	};
	assert.throws(
		() =>
			searchPage(
				{
					hits: [
						{
							id: hugeId,
							priority: 0,
							text: `[window initial] [${hugeId}] [user] needle 1`,
							continuationLabel: " [user]",
							headerLength: 20 + hugeId.length,
						},
						{
							id: "second",
							priority: 0,
							text: "[window initial] [second] [user] needle 2",
							continuationLabel: " [user]",
							headerLength: 26,
						},
					],
					skipped: 0,
					cursor: undefined,
					key,
					limit: 1,
				},
				{ op: "search", query: "needle", limit: 1 },
				generousHost,
				new PageReservations(() => 0),
			),
		/History entry id is too large for pagination\./u,
	);
});

await test("all-session and branch search agree on Unicode 16/17 case folds missed by ripgrep", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-unicode17-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const branch = [
		{
			type: "message",
			id: "latin-ext",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: "upper \uA7CE\uA7D2\uA7D4 marker" },
		},
		{
			type: "message",
			id: "beria",
			parentId: "latin-ext",
			timestamp: "2",
			message: { role: "user", content: "upper \u{16EA0}\u{16EB8} marker" },
		},
		{
			type: "message",
			id: "rams-horn",
			parentId: "beria",
			timestamp: "3",
			message: { role: "user", content: "upper \uA7CB marker" },
		},
		{
			type: "message",
			id: "lambda-stroke",
			parentId: "rams-horn",
			timestamp: "4",
			message: { role: "user", content: "upper \uA7DC marker" },
		},
	];
	const file = join(dir, "u17.jsonl");
	writeArchive(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id: "u17", cwd: dir }),
			...branch.map((entry) => JSON.stringify(entry)),
		].join("\n") + "\n",
	);
	const { tools, context: base } = await setup();
	const context = branchContext(base, {
		cwd: dir,
		sessionDir: dir,
		sessionFile: file,
		branch,
	});

	for (const [query, expectedId] of [
		["\uA7CF", "latin-ext"],
		["\u{16EBB}", "beria"],
		["\u0264", "rams-horn"],
		["\u019B", "lambda-stroke"],
	] as const) {
		assert.equal(prefilterNeedles(query), undefined);
		const branchResult = toolText(
			await run(tools, "history", { op: "search", query, all: false }, context),
		);
		const allResult = toolText(
			await run(tools, "history", { op: "search", query, all: true }, context),
		);
		assert.match(branchResult, new RegExp(`\\[${expectedId}\\]`, "u"));
		assert.match(allResult, new RegExp(`\\[${expectedId}@`, "u"));
	}
});
