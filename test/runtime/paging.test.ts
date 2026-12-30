import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { MIN_PAGE_CHARS, prepareHistoryArguments } from "../../src/core-contracts.ts";
import { forkScope } from "../../src/note-scopes.ts";
import { PageReservations } from "../../src/paging.ts";
import { codePointBoundary, pageEnd } from "../../src/text-boundaries.ts";
import { requireValue, record, stringValue } from "../harness.ts";
import { Check } from "typebox/value";
import {
	type ContextInput,
	historySearchPage,
	branchContext,
	setup,
	toolText,
	pageContext,
	archivedId,
	writeArchive,
	run,
	usageContext,
} from "../posthorse-helpers.ts";

await test("page ends clamp to the text and advance by a whole code point", () => {
	for (const [text, start, requestedEnd, expected] of [
		["a🚀", 0, 0, 1],
		["🚀", 0, 0, 2],
		["🚀", 0, 1, 2],
		["a🚀b", 0, 2, 1],
		["a", 0, 0, 1],
		["abcdef", 5, 2, 6],
		["a", 0, -5, 1],
		["🚀", -3, 12, 2],
		["a", 5, 1, 1],
		["", 0, 0, 0],
	] as const) {
		const end = pageEnd(text, start, requestedEnd);
		assert.equal(end, expected, JSON.stringify({ text, start, requestedEnd }));
		assert.ok(text.slice(Math.max(0, start), end).isWellFormed());
	}
	assert.equal(codePointBoundary("a🚀b", 2.5), 1);
	assert.equal(codePointBoundary("a🚀b", Number.NaN), 0);
	assert.equal(codePointBoundary("a🚀b", Number.NEGATIVE_INFINITY), 0);
	assert.equal(codePointBoundary("a😀", -1), 0);
	assert.equal(Object.is(codePointBoundary("a🚀b", -0), 0), true);
	assert.equal("a😀".slice(codePointBoundary("a😀", -1), pageEnd("a😀", -1, 3)), "a😀");
	// pageEnd always returns an integer code-point boundary >= clamped start and never splits pairs.
	for (const sample of ["a😀", "a😀🚀"]) {
		for (const start of [-1, 0, 1, 2, 3, 2.5, Number.NaN, sample.length]) {
			const clampedStart = Number.isFinite(start)
				? Math.max(0, Math.min(sample.length, Math.trunc(start)))
				: 0;
			const boundaryStart = codePointBoundary(sample, clampedStart);
			for (const requestedEnd of [0, 1, 2, 3, 4, Number.NaN, Number.POSITIVE_INFINITY]) {
				const end = pageEnd(sample, start, requestedEnd);
				assert.equal(Number.isInteger(end), true, JSON.stringify({ sample, start, end }));
				assert.equal(
					codePointBoundary(sample, end),
					end,
					JSON.stringify({ sample, start, requestedEnd, end }),
				);
				assert.ok(
					end >= clampedStart,
					JSON.stringify({ sample, start, requestedEnd, end }),
				);
				// Production callers normalize start via codePointBoundary before slicing.
				const pageEndFromBoundary = pageEnd(sample, boundaryStart, requestedEnd);
				assert.equal(pageEndFromBoundary, end);
				const slice = sample.slice(boundaryStart, pageEndFromBoundary);
				assert.equal(slice.isWellFormed(), true);
				if (boundaryStart < sample.length) {
					assert.ok(pageEndFromBoundary > boundaryStart);
				}
			}
		}
	}
	assert.equal(pageEnd("a🚀", 2, 2), 3);
	assert.equal(pageEnd("a😀🚀", 2, 4), 3);
});

await test("notes and history page whole code points with lossless continuation offsets", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "unicode-pages-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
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

await test("read pages shrink to the remaining budget, down to a minimum page that keeps reading", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-page-test-")));
	try {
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
			toolText(
				await run(tools, "notes", { op: "read", path: "long.md", offset: 2000 }, tighter),
			),
			`${header}${"n".repeat(1000)}\n[chars 2000-3000 of 25000; continue with offset 3000]`,
		);
		handlers.get("turn_start")?.({}, tighter);
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: "long", offset: 2000 }, tighter),
			),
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("note and history pages share a batch budget without double-counting consumed pages", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-batch-pages-")));
	try {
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
		await run(
			tools,
			"notes",
			{ op: "write", path: "short.md", content: "s".repeat(800) },
			context,
		);
		const header = `File: ${join(dir, ".pi", "notes", "long.md")}\n`;
		const startTurn = () => handlers.get("turn_start")?.({}, context);
		startTurn();
		assert.match(
			toolText(await run(tools, "notes", { op: "read", path: "long.md" }, context)),
			new RegExp(`continue with offset ${4000 - header.length}`),
		);
		// The first page spent the shared budget, so its sibling gets a minimum page.
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: "long", offset: 4000 }, context),
			),
			/\[chars 4000-5000 of 25007\] h{1000}\nMore remains; call history read with id "long" and offset 5000\.$/,
		);
		startTurn();
		assert.match(
			toolText(await run(tools, "history", { op: "read", id: "long" }, context)),
			/offset 4000/,
		);
		assert.equal(
			toolText(
				await run(tools, "notes", { op: "read", path: "long.md", offset: 4000 }, context),
			),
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("paged listings measure escaped fork selectors and split only between code points", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-list-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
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

await test("notes list and search page every result through the shared budget, including oversized paths", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-search-pages-")));
	try {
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("mixed search/list/read outputs and no-match results share one reservation", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-mixed-pages-")));
	try {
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
			assert.ok(
				text.reduce((total, value) => total + Math.ceil(value.length / 4), 0) <= 2000,
			);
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history cursors finish partial headers and progress past growing lookup echoes", async () => {
	const { tools, handlers, context: base } = await setup();
	const branch: Record<string, unknown>[] = [
		{
			type: "message",
			id: "old",
			timestamp: "1",
			message: { role: "user", content: "needle oldest" },
		},
		{
			type: "message",
			id: "long",
			parentId: "old",
			timestamp: "T".repeat(4000),
			message: { role: "user", content: "needle long metadata" },
		},
		{
			type: "message",
			id: "echo",
			parentId: "long",
			message: {
				role: "toolResult",
				toolName: "history",
				content: "needle prior lookup",
			},
		},
	];
	const context = pageContext(
		handlers,
		branchContext(usageContext(base, 100_000, 98_700, 16_384, false), { branch }),
	);
	let cursor: string | undefined;
	let recovered = "";
	const returned: string[] = [];
	let pages = 0;
	for (; pages < 20; pages++) {
		requireValue(handlers.get("turn_start"))({}, context);
		branch.push({
			type: "message",
			id: `call-${pages}`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "needle", cursor },
					},
				],
			},
		});
		const result = await run(
			tools,
			"history",
			{ op: "search", query: "needle", limit: 1, cursor },
			context,
		);
		const { output, body, id } = historySearchPage(result);
		returned.push(id);
		if (id === "old" || id === "long") {
			recovered += body.replace(/^\[entry [^;]+; from char \d+\] /, "");
		}
		branch.push({
			type: "message",
			id: `result-${pages}`,
			message: { role: "toolResult", toolName: "history", content: output },
		});
		const next = output.match(
			/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
		)?.[1];
		assert.notEqual(next, cursor ?? "never", "every continued page advances");
		if (next === undefined) {
			break;
		}
		cursor = next;
	}
	assert.ok(
		pages < 20,
		`new echoes must not keep the search alive forever: ${JSON.stringify(returned)}`,
	);
	assert.match(
		recovered,
		new RegExp(`T{4000} \\[window initial\\] \\[long\\] \\[user\\] needle long metadata`),
	);
	assert.equal(recovered.match(/\[old\] \[user\] needle oldest/g)?.length, 1);
	assert.equal(returned.filter((id) => id === "echo").length, 1);
	assert.equal(returned.filter((id) => id === "old").length, 1);
	for (const params of [
		{ query: "different", cursor },
		{ query: "needle", cursor, all: true },
		{ query: "needle", cursor: "not-json" },
	]) {
		requireValue(handlers.get("turn_start"))({}, context);
		await assert.rejects(
			run(tools, "history", { op: "search", ...params }, context),
			/Invalid history cursor/,
		);
	}
});

await test("all-session cursors retain ranking and per-file entries across pages", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-cursor-forks-"));
	try {
		const { tools, handlers, context: base } = await setup();
		const original = {
			type: "message",
			id: "shared",
			message: { role: "user", content: "needle shared ancestor" },
		};
		const older = [
			original,
			{
				type: "message",
				id: "older",
				message: { role: "user", content: "needle older source" },
			},
		];
		const current: Record<string, unknown>[] = [
			original,
			{
				type: "message",
				id: "newer",
				message: { role: "user", content: "needle newer source" },
			},
			{
				type: "message",
				id: "prior-echo",
				message: { role: "toolResult", toolName: "notes", content: "needle prior echo" },
			},
		];
		const oldFile = join(dir, "old.jsonl"),
			activeFile = join(dir, "current.jsonl");
		writeArchive(oldFile, older.map((entry) => JSON.stringify(entry)).join("\n"));
		const context = branchContext(base, { sessionDir: dir });
		let cursor: string | undefined;
		const ids: string[] = [];
		for (let page = 0; page < 20; page++) {
			requireValue(handlers.get("turn_start"))({}, context);
			current.push({
				type: "message",
				id: `lookup-${page}`,
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "history",
							arguments: { op: "search", query: "needle", cursor },
						},
					],
				},
			});
			writeArchive(activeFile, current.map((entry) => JSON.stringify(entry)).join("\n"));
			utimesSync(oldFile, new Date(1000), new Date(1000));
			utimesSync(activeFile, new Date(2000 + page), new Date(2000 + page));
			const result = await run(
				tools,
				"history",
				{ op: "search", query: "needle", limit: 1, all: true, cursor },
				context,
			);
			const text = toolText(result);
			ids.push(
				requireValue(requireValue(text.match(/^[^\n]*?\[window [^\]]+\] \[([^\]]+)\]/))[1]),
			);
			current.push({
				type: "message",
				id: `result-${page}`,
				message: { role: "toolResult", toolName: "history", content: text },
			});
			const next = text.match(
				/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
			)?.[1];
			if (next === undefined) {
				break;
			}
			cursor = next;
		}
		assert.deepEqual(ids.slice(0, 3), [
			archivedId("newer", "current.jsonl"),
			archivedId("shared", "current.jsonl"),
			archivedId("older", "old.jsonl"),
		]);
		assert.equal(new Set(ids).size, ids.length);
		assert.ok(
			ids.includes(archivedId("shared", "old.jsonl")),
			"copied entries keep distinct file references",
		);
		assert.ok(
			ids.includes(archivedId("prior-echo", "current.jsonl")),
			"pagination reaches the oldest echo and terminates",
		);
		assert.ok(ids.length < 20);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("past-end offsets on notes list, search, read, and history read return soft guidance", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-soft-offsets-")));
	try {
		const { tools, context: base } = await setup();
		const branch = [
			{
				type: "message",
				id: "text-entry",
				message: { role: "user", content: "alpha beta" },
			},
			{
				type: "message",
				id: "mixed-entry",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "with pic" },
						{ type: "image", mimeType: "image/png", data: "AA==" },
					],
				},
			},
		];
		const context = branchContext({ ...base, cwd: dir }, { branch });
		await run(tools, "notes", { op: "write", path: "note.md", content: "hello" }, context);
		await run(tools, "notes", { op: "write", path: "empty.md", content: "seed" }, context);
		await run(tools, "notes", { op: "write", path: "empty.md", content: "" }, context);

		assert.equal(
			toolText(
				await run(tools, "notes", { op: "read", path: "note.md", offset: 99 }, context),
			),
			"Offset 99 is past the end of note.md (5 chars). Restart with offset 0.",
		);
		assert.equal(
			toolText(
				await run(tools, "notes", { op: "read", path: "empty.md", offset: 1 }, context),
			),
			"Offset 1 is past the end of empty.md (0 chars). Restart with offset 0.",
		);

		const listed = toolText(await run(tools, "notes", { op: "list" }, context));
		const listBodyLen = listed.slice(
			`Notes directory: ${join(dir, ".pi", "notes")}\n`.length,
		).length;
		assert.equal(
			toolText(await run(tools, "notes", { op: "list", offset: listBodyLen }, context)),
			`Offset ${listBodyLen} is at or past the end (${listBodyLen} chars); no more entries. Restart with offset 0.`,
		);
		const pastList = await run(
			tools,
			"notes",
			{ op: "list", offset: listBodyLen + 10 },
			context,
		);
		assert.equal(pastList.details, undefined);
		assert.equal(
			toolText(pastList),
			`Offset ${listBodyLen + 10} is at or past the end (${listBodyLen} chars); no more entries. Restart with offset 0.`,
		);
		const emptySearch = await run(
			tools,
			"notes",
			{ op: "search", query: "unmatched", offset: 10 },
			context,
		);
		assert.equal(emptySearch.details, undefined);
		assert.equal(
			toolText(emptySearch),
			"Offset 10 is at or past the end (0 chars); no more entries. Restart with offset 0.",
		);

		const searched = toolText(
			await run(tools, "notes", { op: "search", query: "hello" }, context),
		);
		assert.equal(
			toolText(
				await run(
					tools,
					"notes",
					{ op: "search", query: "hello", offset: searched.length + 10 },
					context,
				),
			),
			`Offset ${searched.length + 10} is at or past the end (${searched.length} chars); no more entries. Restart with offset 0.`,
		);

		const textLen = "[user] alpha beta".length;
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "text-entry", offset: textLen },
					context,
				),
			),
			`End of history entry "text-entry" (${textLen} chars). Restart with offset 0.`,
		);
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "text-entry", offset: textLen + 5 },
					context,
				),
			),
			`Offset ${textLen + 5} is past the end of history entry "text-entry" (${textLen} chars). Restart with offset 0.`,
		);
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "text-entry", imageOffset: 1 },
					context,
				),
			),
			'Image offset 1 is past the end of history entry "text-entry" (0 images). Restart with offset 0.',
		);

		const mixedLen = "[user] with pic\n[1 image: image/png]".length;
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "mixed-entry", offset: mixedLen, imageOffset: 1 },
					context,
				),
			),
			`End of history entry "mixed-entry" (${mixedLen} chars, 1 image). Restart with offset 0 and imageOffset 0.`,
		);
		const remainingImage = await run(
			tools,
			"history",
			{ op: "read", id: "mixed-entry", offset: mixedLen, imageOffset: 0 },
			context,
		);
		assert.equal(remainingImage.content.length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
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
