import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { requireValue, record } from "../harness.ts";
import { hostFixture, textOf, toolResults, toolTurn } from "../host-helpers.ts";
import {
	branchContext,
	setup,
	toolText,
	archivedId,
	writeArchive,
	run,
} from "../posthorse-helpers.ts";
import { historyJournal, historyRoot, historyUser } from "./history-fixtures.ts";

await test("history finds current branch entries without needing an archive directory", async (t) => {
	const dir = historyRoot(t);
	const { tools, context: base } = await setup();
	const context = branchContext(base, {
		sessionDir: join(dir, "missing"),
		branch: [historyUser("current", "keep me")],
	});
	assert.match(
		toolText(await run(tools, "history", { op: "read", id: "current" }, context)),
		/keep me/u,
	);
});

await test("history keeps the selected session after a cwd override but excludes foreign and unidentified archives", async (t) => {
	const dir = historyRoot(t);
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
		await run(tools, "history", { op: "search", query: "scope needle", all: true }, context),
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
});

await test("archived history preserves Unicode separators across chunks and an unterminated final record", async (t) => {
	const dir = historyRoot(t);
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
	assert.ok(hits.includes(`[window unicode-window] [${archivedId("unicode", "session.jsonl")}]`));
	assert.ok(hits.includes(`[window unicode-window] [${archivedId("last", "session.jsonl")}]`));
	const read = toolText(
		await run(tools, "history", { op: "read", id: "unicode", offset: 66_000 }, context),
	);
	assert.ok(read.endsWith(body.slice(66_000 - "[user] ".length)));
	assert.ok(
		toolText(await run(tools, "history", { op: "read", id: "last" }, context)).endsWith(
			"[user] final needle\u2029tail",
		),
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

await test("source-qualified references distinguish text, identical copies, and media with reused entry IDs", async (t) => {
	const root = historyRoot(t);
	const cwd = process.cwd();
	for (const [id, content, mtime] of [
		["older", "needle approved requirement", 1_000],
		["newer", "needle unrelated request", 2_000],
	] as const) {
		historyJournal(
			join(root, `${id}.jsonl`),
			{ id, cwd },
			[
				historyUser("shared", content),
				historyUser("copy", "exact repeated request", "shared"),
				{
					...historyUser("image", "", "copy"),
					message: {
						role: "user",
						content: [
							{
								type: "image",
								mimeType: "image/png",
								data: Buffer.from(id).toString("base64"),
							},
						],
					},
				},
			],
			mtime,
		);
	}
	const { tools, context: base } = await setup();
	const ctx = { ...branchContext(base, { sessionDir: root }), agentDir: root };
	const search = (query: string, limit: number, cursor?: string) =>
		run(tools, "history", { op: "search", query, all: true, limit, cursor }, ctx).then(
			toolText,
		);
	const older = await search("approved", 1);
	const id = requireValue(/\[window initial\] \[([^\]]+)\]/u.exec(older)?.[1]);
	assert.equal(id, archivedId("shared", "older.jsonl"));
	assert.match(
		toolText(await run(tools, "history", { op: "read", id }, ctx)),
		/needle approved requirement$/u,
	);
	const first = await search("needle", 1);
	assert.match(first, /needle unrelated request/u);
	const cursor = requireValue(/continue with cursor "([^"]+)"/u.exec(first)?.[1]);
	assert.ok((await search("needle", 1, cursor)).includes(`[${id}]`));

	for (const [query, entry] of [
		["image/png", "image"],
		["exact repeated", "copy"],
	] as const) {
		const hits = await search(query, 10);
		for (const source of ["older.jsonl", "newer.jsonl"]) {
			assert.ok(hits.includes(`[${archivedId(entry, source)}]`), hits);
		}
	}
	const image = await run(
		tools,
		"history",
		{ op: "read", id: archivedId("image", "older.jsonl") },
		ctx,
	);
	assert.deepEqual(image.content.slice(1), [
		{ type: "image", mimeType: "image/png", data: Buffer.from("older").toString("base64") },
	]);
});

await test("archive reads use newest mtime then code-unit filename order for bare IDs", async (t) => {
	const dir = historyRoot(t);
	for (const [name, mtime] of [
		["z", 1000],
		["m", 2000],
		["a", 2000],
	] as const) {
		historyJournal(
			join(dir, `${name}.jsonl`),
			{ id: name, cwd: process.cwd() },
			[historyUser("shared", "shared ancestor"), historyUser(name, "mtime needle", "shared")],
			mtime,
		);
	}
	const { tools, context: base } = await setup();
	const ctx = { ...branchContext(base, { sessionDir: dir }), agentDir: dir };
	const hits = toolText(
		await run(tools, "history", { op: "search", query: "mtime needle", all: true }, ctx),
	);
	assert.deepEqual(
		hits.split("\n").map((line) => /\[window initial\] \[([^\]]+)\]/u.exec(line)?.[1]),
		["a", "m", "z"].map((name) => archivedId(name, `${name}.jsonl`)),
	);
	const read = toolText(await run(tools, "history", { op: "read", id: "shared" }, ctx));
	assert.ok(read.includes(`[${archivedId("shared", "a.jsonl")}]`), read);
});

await test("history normalizes operation to op without exposing operation or relaxing strict validation", async (t) => {
	const { toolDefinitions } = await setup();
	const history = requireValue(toolDefinitions.find(({ name }) => name === "history"));
	const schema = record(history.parameters);
	const properties = record(schema["properties"]);
	assert.equal(schema["additionalProperties"], false);
	assert.equal(Object.hasOwn(properties, "operation"), false);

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
