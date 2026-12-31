import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { toWindowedEntry, windowProjection } from "../../src/history-entries.ts";
import { needleLines, prefilterNeedles } from "../../src/session-files.ts";
import { requireValue, setFixtureEnv } from "../harness.ts";
import { branchContext, run, setup, toolText, writeArchive } from "../posthorse-helpers.ts";
import { historyRoot } from "./history-fixtures.ts";

await test("all-session search finds the same entries with or without ripgrep, including text raw JSONL cannot show", async (t) => {
	const dir = realpathSync(historyRoot(t));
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
	{
		using env = new DisposableStack();
		setFixtureEnv(env, "PATH", "");
		setFixtureEnv(env, "PI_CODING_AGENT_DIR", dir);
		assert.deepEqual(
			await Promise.all(queries.map(hits)),
			expected,
			"without ripgrep every session file is scanned",
		);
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

await test("all-session and branch search agree on Unicode 16/17 case folds missed by ripgrep", async (t) => {
	const dir = historyRoot(t);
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
