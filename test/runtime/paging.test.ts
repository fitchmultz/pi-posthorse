import assert from "node:assert/strict";
import { mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { MIN_PAGE_CHARS, prepareHistoryArguments } from "../../src/core-contracts.ts";
import { forkScope } from "../../src/note-scopes.ts";
import { PageReservations } from "../../src/paging.ts";
import { codePointBoundary, pageEnd } from "../../src/text-boundaries.ts";
import { notePreview } from "../../src/ui/display.ts";
import { textOf } from "../../src/ui/text.ts";
import { requireValue, record, stringValue } from "../harness.ts";
import {
	type ContextInput,
	branchContext,
	setup,
	toolText,
	pageContext,
	run,
	usageContext,
} from "../posthorse-helpers.ts";
import { historyRoot } from "./history-fixtures.ts";

await test("page boundaries clamp and make progress without splitting a surrogate pair", () => {
	for (const [text, start, budgetEnd, expected] of [
		["", 0, 0, 0],
		["a", 5, 1, 1],
		["abcdef", 5, 2, 6],
		["🚀", 0, 1, 2],
		["a🚀b", 0, 2, 1],
		["a🚀", 2, 2, 3],
		["a😀🚀", 2, 4, 3],
		["🚀", -3, 12, 2],
		["a🚀b", Number.NaN, Number.POSITIVE_INFINITY, 4],
	] as const) {
		const boundary = codePointBoundary(text, start);
		const end = pageEnd(text, start, budgetEnd);
		assert.equal(pageEnd(text, boundary, budgetEnd), expected);
		assert.equal(end, expected, JSON.stringify({ text, start, budgetEnd }));
		assert.ok(text.slice(boundary, end).isWellFormed());
	}
	for (const [offset, expected] of [
		[2.5, 1],
		[Number.NaN, 0],
		[Number.NEGATIVE_INFINITY, 0],
		[-1, 0],
		[-0, 0],
	] as const) {
		assert.equal(codePointBoundary("a🚀b", offset), expected);
	}
});

await test("notes and history page whole code points with lossless continuation offsets", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const { tools, context } = await setup();
	const manager = SessionManager.inMemory(dir);
	const ctx = { ...context, cwd: dir, sessionManager: manager };
	const content = "a".repeat(39_999 - "[user] ".length) + "💡end";
	const id = manager.appendMessage({ role: "user", content, timestamp: 1 });
	const path = "task.md";
	await run(tools, "notes", { op: "write", path, content: "💡z" }, ctx);
	for (const [name, args, expected] of [
		["notes", { path, limit: 1 }, "💡z"],
		["history", { id }, `[user] ${content}`],
	] as const) {
		let offset = 0;
		let restored = "";
		do {
			const result = await run(tools, name, { op: "read", ...args, offset }, ctx);
			const page = result.details;
			assert.ok(page?.kind === "note-read" || page?.kind === "history-read");
			const text = toolText(result);
			assert.ok(text.isWellFormed());
			assert.ok(page.end > offset);
			const start = requireValue(page.headerLength);
			restored += text.slice(start, start + page.end - offset);
			offset = page.end;
		} while (offset < expected.length);
		assert.equal(restored, expected);
	}
	// The emoji straddles the 64 KiB decoder boundary. Later chunks must keep the page start.
	const prefix = "a".repeat(64 * 1024 - 2);
	await run(tools, "notes", { op: "write", path, content: `${prefix}💡end` }, ctx);
	const offset = prefix.length - 1;
	const page = await run(tools, "notes", { op: "read", path, offset, limit: 4 }, ctx);
	assert.equal(page.details?.kind, "note-read");
	assert.equal(page.details.offset, offset);
	assert.equal(page.details.end, offset + 4);
	assert.match(toolText(page), /\na💡e\n\[chars /u);
});

await test("read pages shrink to the remaining budget, down to a minimum page that keeps reading", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const { tools, handlers, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "long",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: "h".repeat(25_000) },
		},
	];
	const withBranch = (context: ContextInput) =>
		pageContext(handlers, branchContext(context, { cwd: dir, branch }));
	await run(
		tools,
		"notes",
		{ op: "write", path: "long.md", content: "n".repeat(25_000) },
		withBranch(base),
	);

	// Line at 83,617; 1,500 tokens short of it leaves 500 tokens after the margin: a 2,000-character page.
	const tight = withBranch(usageContext(base, 100_000, 82_117));
	const note = toolText(await run(tools, "notes", { op: "read", path: "long.md" }, tight));
	const header = `File: ${join(dir, ".pi", "notes", "long.md")}\n`;
	const end = 2000 - header.length;
	assert.equal(
		note,
		`${header}${"n".repeat(end)}\n[chars 0-${end} of 25000; continue with offset ${end}]`,
	);
	// These compare independent reads at the same starting usage, not sibling calls.
	handlers.get("turn_start")?.({}, tight);
	const entry = toolText(await run(tools, "history", { op: "read", id: "long" }, tight));
	assert.match(
		entry,
		/\[chars 0-2000 of 25007\] \[user\] h{1993}\nMore remains; call history read with id "long" and offset 2000\.$/,
	);

	// 1,100 tokens short of the line leaves less than a minimum page after the margin.
	const tighter = withBranch(usageContext(base, 100_000, 82_517));
	handlers.get("turn_start")?.({}, tighter);
	assert.equal(
		toolText(await run(tools, "notes", { op: "read", path: "long.md", offset: 2000 }, tighter)),
		`${header}${"n".repeat(1000)}\n[chars 2000-3000 of 25000; continue with offset 3000]`,
	);
	handlers.get("turn_start")?.({}, tighter);
	assert.match(
		toolText(await run(tools, "history", { op: "read", id: "long", offset: 2000 }, tighter)),
		/\[chars 2000-3000 of 25007\] h{1000}\nMore remains; call history read with id "long" and offset 3000\.$/,
	);

	// Disabled compaction measures against the configured context limit instead of the rollover line.
	const disabled = withBranch(usageContext(base, 100_000, 98_000, 16_384, false));
	assert.match(
		toolText(await run(tools, "notes", { op: "read", path: "long.md" }, disabled)),
		new RegExp(`continue with offset ${4000 - header.length}`),
	);
	const unknown = withBranch({
		...base,
		model: { contextWindow: 4096 },
		getContextUsage: () => ({ tokens: null, contextWindow: 4096, percent: null }),
	});
	handlers.get("turn_start")?.({}, unknown);
	const unknownPage = toolText(
		await run(tools, "notes", { op: "read", path: "long.md" }, unknown),
	);
	const unknownOffset = unknownPage.match(/continue with offset (\d+)/)?.[1];
	assert.notEqual(unknownOffset, undefined);
	assert.ok(Number(unknownOffset) < 8192);
});

await test("note and history pages share a batch budget without double-counting consumed pages", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const { tools, handlers, context: base } = await setup();
	let tokens = 98_000;
	const context = pageContext(handlers, {
		...branchContext(usageContext(base, 100_000, tokens, 16_384, false), {
			cwd: dir,
			branch: [
				{
					type: "message",
					id: "long",
					message: { role: "user", content: "h".repeat(25_000) },
				},
			],
		}),
		getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: tokens / 1000 }),
	});
	await run(
		tools,
		"notes",
		{ op: "write", path: "long.md", content: "n".repeat(25_000) },
		context,
	);
	await run(tools, "notes", { op: "write", path: "short.md", content: "s".repeat(800) }, context);
	const header = `File: ${join(dir, ".pi", "notes", "long.md")}\n`;
	const startTurn = () => handlers.get("turn_start")?.({}, context);
	startTurn();
	assert.match(
		toolText(await run(tools, "notes", { op: "read", path: "long.md" }, context)),
		new RegExp(`continue with offset ${4000 - header.length}`),
	);
	// The first page spent the shared budget, so its sibling gets a minimum page.
	assert.match(
		toolText(await run(tools, "history", { op: "read", id: "long", offset: 4000 }, context)),
		/\[chars 4000-5000 of 25007\] h{1000}\nMore remains; call history read with id "long" and offset 5000\.$/,
	);
	startTurn();
	assert.match(
		toolText(await run(tools, "history", { op: "read", id: "long" }, context)),
		/offset 4000/,
	);
	assert.equal(
		toolText(await run(tools, "notes", { op: "read", path: "long.md", offset: 4000 }, context)),
		`${header}${"n".repeat(1000)}\n[chars 4000-5000 of 25000; continue with offset 5000]`,
	);

	startTurn();
	tokens = 97_000;
	const shortHeader = `File: ${join(dir, ".pi", "notes", "short.md")}\n`;
	assert.equal(
		toolText(await run(tools, "notes", { op: "read", path: "short.md" }, context)),
		shortHeader + "s".repeat(800),
	);
	// Serial execution has already added the complete result to native usage.
	tokens += Math.ceil((shortHeader.length + 800) / 4);
	assert.match(
		toolText(await run(tools, "notes", { op: "read", path: "long.md" }, context)),
		new RegExp(`continue with offset ${(99_000 - tokens) * 4 - header.length}`),
	);
});

await test("paged listings measure escaped fork selectors and split only between code points", async (t) => {
	const cwd = realpathSync(historyRoot(t));
	const root = join(cwd, ".pi", "notes");
	const owner = { id: "fork", timestamp: "2026-01-01T00:00:00Z" };
	const scope = forkScope(owner);
	const directory = join(root, scope);
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, "..", "manifest.json"),
		JSON.stringify({
			kind: "fork",
			version: 1,
			root,
			scope,
			owner,
			seeds: [],
			absent: [],
			source: null,
		}),
	);
	const name = process.platform === "win32" ? "😀.md" : '😀"quoted".md';
	const note = join(directory, name);
	writeFileSync(note, "one");
	writeFileSync(join(root, "project.md"), "two");
	utimesSync(note, 1, 1);
	const { tools, context } = await setup();
	const listing = async (offset: number, limit: number) =>
		run(tools, "notes", { op: "list", offset, limit }, { ...context, cwd });
	const header = `Notes directory: ${root}\n`;
	const text = toolText(await listing(0, 2)).slice(header.length);
	assert.ok(text.includes(JSON.stringify({ scope: directory, path: name })));
	const page = await listing(0, 1);
	assert.ok(page.details?.kind === "notes-list");
	assert.equal(page.details.page?.total, text.length);
	const offset = text.indexOf(name);
	assert.equal(toolText(await listing(offset + 1, 1)), header + text.slice(offset));
});

await test("notes list and search page every result through the shared budget, including oversized paths", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const { tools, handlers, context: base } = await setup();
	const context = pageContext(handlers, {
		...usageContext(base, 100_000, 98_750, 16_384, false),
		cwd: dir,
	});
	const root = join(dir, ".pi", "notes");
	const nested = Array.from({ length: 4 }, () => "d".repeat(180)).join("/");
	mkdirSync(join(root, nested), { recursive: true });
	const files = Array.from(
		{ length: 120 },
		(_, index) => `${index.toString().padStart(3, "0")}-${"n".repeat(180)}.md`,
	);
	files.push(`${nested}/long-${"f".repeat(70)}.md`);
	const modified = (index: number) =>
		new Date(Date.UTC(2026, 0, 1) + (files.length - index) * 60_000);
	for (const [index, path] of files.entries()) {
		writeFileSync(join(root, path), `needle sample ${"s".repeat(180)}`);
		utimesSync(join(root, path), modified(index), modified(index));
	}
	const read = await run(
		tools,
		"notes",
		{ op: "read", path: files[0], offset: 2, limit: 3 },
		context,
	);
	assert.ok(toolText(read).endsWith("\nedl\n[chars 2-5 of 194; continue with offset 5]"));
	for (const op of ["list", "search"]) {
		const expectedRows = files.map((path, index) =>
			op === "list"
				? `${path}  194B  ${modified(index).toISOString().slice(0, 16)}Z`
				: `${path}:1: needle sample ${"s".repeat(180)}`,
		);
		const expected = expectedRows.join("\n");
		const header = op === "list" ? `Notes directory: ${root}\n` : "";
		const first = await run(tools, "notes", { op, query: "needle", limit: 1 }, context);
		const firstRow = requireValue(expectedRows[0]);
		assert.ok(toolText(first).startsWith(`${header}${firstRow}\n[chars `));
		const next = await run(
			tools,
			"notes",
			{ op, query: "needle", limit: 1, offset: firstRow.length },
			context,
		);
		assert.ok(
			toolText(next).startsWith(`${header}\n${requireValue(expectedRows[1])}\n[chars `),
		);
		let offset = 0;
		let recovered = "";
		for (let page = 0; page < 100; page++) {
			requireValue(handlers.get("turn_start"))({}, context);
			const result = await run(tools, "notes", { op, query: "needle", offset }, context);
			const display = result.details;
			assert.ok(display?.kind === "notes-list" || display?.kind === "notes-search");
			assert.ok(display.page, "list/search must expose continuation metadata");
			const { end, total } = display.page;
			const text = toolText(result);
			assert.ok(
				text.startsWith(header),
				"every listing page identifies the shared directory",
			);
			assert.ok(
				text.length <= header.length + 1000,
				"rows and continuation fit the minimum page after the header",
			);
			if (display.more === true) {
				// Search stops reading once the page is decided, so its total is a lower bound.
				assert.ok(op === "search" && end < total && total <= expected.length);
				assert.match(text, /; more matches follow; continue with offset/);
			} else {
				assert.equal(total, expected.length);
			}
			let position = 0;
			const count = expectedRows.filter((row) => {
				const overlap = position < end && position + row.length > offset;
				position += row.length + 1;
				return overlap;
			}).length;
			assert.equal(
				display.count,
				count,
				"count describes only row portions actually returned",
			);
			assert.ok(op !== "search" || count <= 20);
			recovered += text.slice(header.length, header.length + end - offset);
			assert.ok(end > offset);
			if (end === total) {
				break;
			}
			assert.match(text, new RegExp(`continue with offset ${end}`));
			offset = end;
		}
		assert.equal(
			recovered,
			expected,
			"no result tail is lost even when a single path spans pages",
		);
	}
});

await test("mixed search/list/read outputs and no-match results share one reservation", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const { tools, handlers, context: base } = await setup();
	const branch = Array.from({ length: 60 }, (_, index) => ({
		type: "message",
		id: `entry-${index}`,
		message: { role: "user", content: `needle ${"h".repeat(500)}` },
	}));
	const context = branchContext(usageContext(base, 100_000, 98_000, 16_384, false), {
		cwd: dir,
		branch,
	});
	mkdirSync(join(dir, ".pi", "notes"), { recursive: true });
	writeFileSync(
		join(dir, ".pi", "notes", "long.md"),
		Array.from({ length: 60 }, () => `needle ${"n".repeat(300)}`).join("\n"),
	);
	for (const first of ["history", "notes"]) {
		requireValue(handlers.get("turn_start"))({}, context);
		// Complete this sibling batch before resetting its shared reservation for the next order.
		const results = await Promise.allSettled([
			run(
				tools,
				first,
				first === "history"
					? { op: "search", query: "needle", limit: 50 }
					: { op: "search", query: "needle" },
				context,
			),
			run(tools, "notes", { op: "list" }, context),
			run(tools, "notes", { op: "read", path: "long.md" }, context),
			run(tools, "history", { op: "read", id: "entry-0" }, context),
		]);
		const text = results.map((result) =>
			result.status === "fulfilled"
				? toolText(result.value)
				: stringValue(record(result.reason)["message"]),
		);
		assert.ok(
			results.every((result) => result.status === "fulfilled"),
			"siblings past the shared budget get minimum pages, not refusals",
		);
		assert.ok(text.reduce((total, value) => total + Math.ceil(value.length / 4), 0) <= 2000);
	}
	requireValue(handlers.get("turn_start"))({}, context);
	const hugeQuery = "absent".repeat(20_000);
	for (const tool of ["notes", "history"]) {
		const output = toolText(
			// These no-match results intentionally consume one shared batch reservation in order.
			await run(tools, tool, { op: "search", query: hugeQuery }, context),
		);
		assert.ok(output.length < 300, "a no-match echo cannot reprint an unbounded query");
		assert.match(output, /No (notes|history) match/);
	}
});

await test("notes offsets at or beyond the payload return guidance without a page", async (t) => {
	const dir = realpathSync(historyRoot(t));
	const { tools, context: base } = await setup();
	const context = { ...base, cwd: dir };
	const notes = (params: Record<string, unknown>) => run(tools, "notes", params, context);
	await notes({ op: "write", path: "note.md", content: "hello" });
	await notes({ op: "write", path: "empty.md", content: "seed" });
	await notes({ op: "write", path: "empty.md", content: "" });
	const list = toolText(await notes({ op: "list" }));
	const listLength = list.length - `Notes directory: ${join(dir, ".pi", "notes")}\n`.length;
	const searchLength = toolText(await notes({ op: "search", query: "hello" })).length;
	for (const [query, offset, total] of [
		[{ op: "list" }, listLength, listLength],
		[{ op: "list" }, listLength + 10, listLength],
		[{ op: "search", query: "unmatched" }, 10, 0],
		[{ op: "search", query: "hello" }, searchLength + 10, searchLength],
	] as const) {
		const past = await notes({ ...query, offset });
		assert.equal(past.details, undefined);
		assert.equal(
			toolText(past),
			`Offset ${offset} is at or past the end (${total} chars); no more entries. Restart with offset 0.`,
		);
	}
	for (const [path, offset, size] of [
		["note.md", 99, 5],
		["empty.md", 1, 0],
	] as const) {
		assert.equal(
			toolText(await notes({ op: "read", path, offset })),
			`Offset ${offset} is past the end of ${path} (${size} chars). Restart with offset 0.`,
		);
	}
});

await test("a tightly budgeted notes search reserves space for its final truncation notice", async () => {
	const { context: base } = await setup();
	const context = usageContext(base, 100_000, 99_000, 16_384, false);
	const pages = new PageReservations(() => 0);
	const body = "a.md:1: ".padEnd(MIN_PAGE_CHARS, "a");
	const notice = "\n[Search truncated at offset 40,000; refine the query to see more matches.]";
	const page = {
		kind: "notes-search" as const,
		rows: [body],
		notices: [],
		skipped: 0,
		maxRows: 20,
		empty: "No notes match.",
		offsetLimit: 40_000,
		truncated: true,
		more: true,
	};
	const first = pages.notes(context, { ...page, offset: 0 });
	assert.equal(first.details?.kind, "notes-search");
	assert.equal(first.details.truncated, true);
	assert.equal(first.details.more, true);
	const end = MIN_PAGE_CHARS - notice.length;
	assert.deepEqual(first.details.page, { offset: 0, end, total: body.length });
	assert.deepEqual(first.content, [
		{
			type: "text",
			text: `${body.slice(0, end)}\n[chars 0-${end}; more matches follow; continue with offset ${end}]`,
		},
	]);

	const final = pages.notes(context, { ...page, offset: end });
	assert.equal(final.details?.kind, "notes-search");
	assert.equal(final.details.truncated, true);
	assert.equal(final.details.more, undefined);
	assert.deepEqual(final.details.page, { offset: end, end: body.length, total: body.length });
	assert.deepEqual(final.content, [{ type: "text", text: `${body.slice(end)}${notice}` }]);
});

await test("a context-limited notes search keeps the archive notice above its footer and in the card preview", async () => {
	const { context: base } = await setup();
	const context = usageContext(base, 100_000, 99_000, 16_384, false);
	const pages = new PageReservations(() => 0);
	const row = "one.md:1: ".padEnd(MIN_PAGE_CHARS * 2, "x");
	const notice = "[Remote archive search unavailable: timed out]";
	const result = pages.notes(context, {
		kind: "notes-search",
		rows: [row],
		notices: [],
		skipped: 0,
		maxRows: 20,
		empty: "No notes match.",
		offset: 0,
		suffix: notice,
	});
	assert.equal(result.details?.kind, "notes-search");
	const { end } = requireValue(result.details.page);
	assert.ok(end > 0 && end < row.length);
	const body = `${row.slice(0, end)}\n${notice}`;
	const text = textOf(result.content);
	assert.equal(text, `${body}\n[chars 0-${end} of ${row.length}; continue with offset ${end}]`);
	assert.deepEqual(notePreview(text, result.details), { body, trimmed: true });
});

await test("PageReservations ignores non-finite usage readings and preserves diagnostics on past-end notes pages", async () => {
	const { context: base } = await setup();
	for (const badUsage of [Number.NaN, Number.POSITIVE_INFINITY]) {
		const pages = new PageReservations(() => 0);
		const readings = [1_000, badUsage, 1_000];
		const sizes: number[] = [];
		for (const tokens of readings) {
			const ctx = {
				...usageContext(base, 100_000, 1_000),
				getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: 1 }),
			};
			pages.deliver(ctx, {}, (chars) => {
				sizes.push(chars);
				return { content: [{ type: "text", text: "x".repeat(400) }], details: undefined };
			});
		}
		assert.equal(sizes.length, 3);
		for (const size of sizes) {
			assert.equal(Number.isFinite(size), true);
			assert.ok(size >= MIN_PAGE_CHARS && size <= 40_000);
		}
	}

	const ctx = usageContext(base, 100_000, 1_000);
	const pages = new PageReservations(() => 0);
	const textOfResult = (result: ReturnType<PageReservations["notes"]>): string =>
		result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
	const warning = "[Not indexed: corrupted fork directory.]";
	const searchAtZero = textOfResult(
		pages.notes(ctx, {
			kind: "notes-search",
			rows: [],
			notices: [warning],
			skipped: 2,
			maxRows: 20,
			offset: 0,
			empty: "No notes match.",
		}),
	);
	const searchPastEnd = textOfResult(
		pages.notes(ctx, {
			kind: "notes-search",
			rows: [],
			notices: [warning],
			skipped: 2,
			maxRows: 20,
			offset: 5,
			empty: "No notes match.",
		}),
	);
	for (const output of [searchAtZero, searchPastEnd]) {
		assert.ok(output.includes("[Not searched: 2 notes over 1 MiB.]"));
		assert.ok(output.includes(warning));
	}
	assert.ok(
		searchPastEnd.endsWith(
			"Offset 5 is at or past the end (0 chars); no more entries. Restart with offset 0.",
		),
	);
	const cleanPastEnd = textOfResult(
		pages.notes(ctx, {
			kind: "notes-search",
			rows: [],
			notices: [],
			skipped: 0,
			maxRows: 20,
			offset: 5,
			empty: "No notes match.",
		}),
	);
	assert.equal(
		cleanPastEnd,
		"Offset 5 is at or past the end (0 chars); no more entries. Restart with offset 0.",
	);
	const listPastEndWithWarning = textOfResult(
		pages.notes(ctx, {
			kind: "notes-list",
			header: "Notes directory: /tmp/notes\n",
			window: () => ({ start: 0, total: 0, rows: [] }),
			notices: [warning],
			maxRows: 100,
			offset: 5,
			empty: "(no notes yet)",
		}),
	);
	assert.equal(
		listPastEndWithWarning,
		`${warning}\nOffset 5 is at or past the end (0 chars); no more entries. Restart with offset 0.`,
	);
});

await test("notes, history, and new_context tool schemas disallow unknown extra properties", async () => {
	const { toolDefinitions } = await setup();
	const byName = new Map(toolDefinitions.map((tool) => [tool.name, tool]));
	const cases = [
		{
			name: "notes",
			valid: { op: "list" },
			invalid: { op: "list", unknownExtra: true },
		},
		{
			name: "history",
			valid: { op: "search", query: "needle" },
			invalid: { op: "search", query: "needle", unknownExtra: 1 },
		},
		{
			name: "new_context",
			valid: { handoff: "continue" },
			invalid: { handoff: "continue", unknownExtra: "nope" },
		},
		{
			name: "get_context_remaining",
			valid: {},
			invalid: { unknownExtra: true },
		},
	] as const;
	for (const { name, valid, invalid } of cases) {
		const schema = requireValue(byName.get(name)?.parameters, `${name} schema`);
		assert.equal(record(schema)["additionalProperties"], false, `${name} additionalProperties`);
		assert.equal(Check(schema, valid), true, `${name} accepts valid input`);
		assert.equal(Check(schema, invalid), false, `${name} rejects extra properties`);
	}
	const history = requireValue(byName.get("history")?.parameters);
	const args = { op: "search", query: "needle", operation: undefined };
	assert.equal(Check(history, args), false);
	const prepared = prepareHistoryArguments(args);
	assert.deepEqual(prepared, { op: "search", query: "needle" });
	assert.equal(Check(history, prepared), true);
});
