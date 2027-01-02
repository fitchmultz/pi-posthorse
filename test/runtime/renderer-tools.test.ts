import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { requireValue } from "../harness.ts";
import { fixtureDisplay } from "../results.ts";
import {
	clickAt,
	createCard,
	createToolContext,
	executeTool,
	renderedLines,
	renderedText,
	setupRenderers,
	textResult,
} from "./renderer-test-helpers.ts";

function tempDir(t: TestContext, prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

await test("notes show page range and next offset even when the preview fills the compact card", async (t) => {
	const fixture = await setupRenderers();
	const cwd = tempDir(t, "posthorse-render-");
	const ctx = createToolContext(cwd);
	const body = `START ${"n".repeat(56_176)} END`;
	await executeTool(fixture, "notes", { op: "write", path: "ledger.md", content: body }, ctx);
	const args = { op: "read", path: "ledger.md" };
	const output = await executeTool(fixture, "notes", args, ctx);
	const snapshot = structuredClone(output);
	const component = createCard(fixture, "notes", args);
	component.updateResult({ ...output, isError: false });
	const compact = renderedText(component, 40);
	const end = 40_000 - `File: ${join(cwd, ".pi", "notes", "ledger.md")}\n`.length;
	assert.match(compact, new RegExp(`0[–-]${end.toLocaleString("en-US")}.*56,186`, "s"));
	assert.match(compact, new RegExp(`offset ${end.toLocaleString("en-US")}`));
	assert.match(compact, /START/);
	assert.doesNotMatch(compact, /File:/, "path header must not displace compact content preview");
	assert.ok(renderedLines(component, 40).length <= 10);
	assert.equal(clickAt(component, 40, 4)?.handled, true, "the visible body also expands");
	assert.match(renderedText(component), new RegExp(`continue with offset ${end}`));
	assert.ok(renderedText(component, 196).includes(join(cwd, ".pi", "notes", "ledger.md")));
	assert.deepEqual(output, snapshot, "rendering must not mutate model-visible output");
	assert.ok(JSON.stringify(output.details).length < 200, "page metadata must not duplicate note");
});

await test("empty, whitespace-only, error, and submitted note results stay distinct", async () => {
	const renderers = await setupRenderers();
	const empty = createCard(renderers, "notes", { op: "read", path: "empty.md" });
	empty.updateResult(textResult(""));
	assert.match(renderedText(empty), /Empty note/);

	const ok = createCard(renderers, "notes", { op: "read", path: "missing.md" });
	ok.updateResult(textResult("No note at missing.md. Use list.", undefined, false));
	const error = createCard(renderers, "notes", { op: "read", path: "missing.md" });
	error.updateResult(textResult("No note at missing.md. Use list.", undefined, true));
	assert.doesNotMatch(renderedText(error), /· error/i);
	assert.match(renderedText(error), /No note at missing\.md/);
	assert.notEqual(
		error.render(80).join("\n"),
		ok.render(80).join("\n"),
		"error results use error styling without altering the static call title",
	);

	const write = createCard(renderers, "notes", {
		op: "write",
		path: "draft.md",
		content: "SUBMITTED TEXT",
	});
	write.updateResult(textResult("Wrote .pi/notes/draft.md"));
	write.setExpanded(true);
	assert.match(renderedText(write), /SUBMITTED TEXT/);

	const raw = " \t\n  ";
	const header = "File: spaced.md\n";
	for (const output of [
		textResult(raw),
		textResult(header + raw, {
			kind: "note-read",
			headerLength: header.length,
			offset: 0,
			end: raw.length,
			total: raw.length,
		}),
	]) {
		const component = createCard(renderers, "notes", { op: "read", path: "spaced.md" });
		component.updateResult(output);
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			const visible = renderedText(component);
			assert.match(visible, /\(whitespace only\)/);
			assert.doesNotMatch(visible, /Empty note/);
			if (expanded && output.details !== undefined) {
				assert.match(visible, /File: spaced\.md/);
			}
		}
	}
});

await test("notes discovery warnings never replace empty results or count as rows on any page", async (t) => {
	const fixture = await setupRenderers();
	const cwd = tempDir(t, "posthorse-notices-");
	const ctx = createToolContext(cwd);
	const root = join(cwd, ".pi", "notes");
	const forks = join(root, ".forks");
	mkdirSync(forks, { recursive: true });
	writeFileSync(join(forks, ".DS_Store"), "");
	for (const name of ["one.md", "two.md"]) {
		writeFileSync(join(root, name), "needle");
	}
	const page = async (args: Readonly<Record<string, unknown>>) => {
		const output = await executeTool(fixture, "notes", args, ctx);
		const display = fixtureDisplay(output.details);
		assert.ok(display.kind === "notes-list" || display.kind === "notes-search");
		assert.ok(display.page);
		const component = createCard(fixture, "notes", args);
		component.updateResult({ ...output, isError: false });
		const compact = renderedText(component);
		component.setExpanded(true);
		const full = renderedText(component, 196);
		assert.doesNotMatch(full, /\.DS_Store/);
		return {
			compact,
			full,
			count: display.count,
			end: display.page.end,
			total: display.page.total,
		};
	};

	const missing = { op: "search", query: "absent" };
	assert.equal((await page(missing)).count, 0);
	const clean = await page({ op: "list" });
	assert.equal(clean.count, 2);

	mkdirSync(join(forks, "incomplete"));
	const search = await page(missing);
	assert.equal(search.count, 0);
	assert.match(search.compact, /No matches · 1 warning/);
	assert.match(search.full, /No notes match "absent"/);

	const listing = await page({ op: "list", path: "missing" });
	assert.equal(listing.count, 0);
	assert.match(listing.compact, /No notes yet · 1 warning/);
	assert.match(listing.full, /no notes in missing/);
	for (const empty of [search, listing]) {
		assert.match(empty.full, /Not indexed:[\s\S]*incomplete\./);
		assert.doesNotMatch(empty.full, /continue with offset/);
	}

	for (const args of [{ op: "list" }, { op: "search", query: "needle" }]) {
		const all = await page(args);
		assert.equal(all.count, 2);
		assert.equal(
			all.total,
			args.op === "list" ? clean.total : "one.md:1: needle\ntwo.md:1: needle".length,
		);
		const first = await page({ ...args, limit: 1 });
		const last = await page({ ...args, limit: 1, offset: first.end });
		for (const single of [first, last]) {
			assert.equal(single.count, 1);
			assert.match(single.full, /Not indexed:[\s\S]*incomplete\./);
			assert.match(single.compact, /1 (?:note|match) returned · 1 warning/);
			assert.doesNotMatch(single.compact, /Not indexed/);
			assert.match(single.compact, /(?:one|two)\.md/);
		}
		assert.match(first.full, new RegExp(`continue with offset ${first.end}`));
		assert.equal(last.end, all.total);
		assert.doesNotMatch(last.full, /continue with offset/);
	}

	writeFileSync(join(root, "large.log"), "x".repeat(1024 * 1024 + 1));
	const mixed = await page({ op: "search", query: "needle" });
	assert.match(mixed.compact, /2 matches returned · 1 warning/);
	assert.match(mixed.compact, /Not searched: 1 note over 1 MiB/);
	assert.match(mixed.compact, /(?:one|two)\.md/);
	assert.doesNotMatch(mixed.compact, /Not indexed/);
	assert.match(mixed.full, /Not searched: 1 note over 1 MiB/);
	assert.match(mixed.full, /Not indexed:[\s\S]*incomplete\./);

	for (let i = 0; i < 20; i++) {
		mkdirSync(join(forks, `unknown-${i}`));
	}
	const crowded = await page(missing);
	assert.match(crowded.compact, /No matches · 21 warnings/);
	assert.match(crowded.compact, /Not searched: 1 note over 1 MiB/);
	assert.match(crowded.full, /Additional discovery warnings omitted: \d+/);
	assert.equal(crowded.total, search.total);
});

await test("collapsed zero-hit notes searches keep archive notices visible", async () => {
	const fixture = await setupRenderers();
	for (const notice of [
		"[Remote archive search unavailable: timed out]",
		"[More archive matches may exist; refine the query.]",
	]) {
		const card = createCard(fixture, "notes", { op: "search", query: "needle" });
		card.updateResult(
			textResult(`No notes match "needle".\n${notice}`, {
				kind: "notes-search",
				count: 0,
				headerLength: 0,
				noticeLength: notice.length + 1,
				page: { offset: 0, end: 0, total: 0 },
			}),
		);
		const collapsed = renderedText(card);
		assert.match(collapsed, /No matches/);
		assert.ok(collapsed.includes(notice), collapsed);
	}
});

await test("paginated notes searches surface next offset, early-stop totals, and narrow priority overflow", async (t) => {
	const fixture = await setupRenderers();
	const cwd = tempDir(t, "posthorse-list-render-");
	const ctx = createToolContext(cwd);
	await executeTool(
		fixture,
		"notes",
		{
			op: "write",
			path: "ledger.md",
			content: Array.from(
				{ length: 30 },
				(_, index) => `needle ${index} ${"n".repeat(150)}`,
			).join("\n"),
		},
		ctx,
	);
	ctx.getContextUsage = () => ({ tokens: 98_000, contextWindow: 100_000, percent: 98 });
	ctx.getCompactionSettings = () => ({ enabled: false, reserveTokens: 16_384 });

	const searchResult = await executeTool(
		fixture,
		"notes",
		{ op: "search", query: "needle" },
		ctx,
	);
	const details = fixtureDisplay(searchResult.details);
	assert.equal(details.kind, "notes-search");
	assert.ok(details.page && details.page.end < details.page.total);
	const notes = createCard(fixture, "notes", { op: "search", query: "needle" });
	notes.updateResult({ ...searchResult, isError: false });
	assert.match(renderedText(notes), new RegExp(`${details.count} matches returned`));
	assert.match(renderedText(notes), /Next offset/);
	notes.setExpanded(true);
	assert.match(renderedText(notes), new RegExp(`continue with offset ${details.page.end}`));

	await executeTool(
		fixture,
		"notes",
		{
			op: "write",
			path: "more.md",
			content: Array.from(
				{ length: 300 },
				(_, index) => `needle ${index} ${"m".repeat(150)}`,
			).join("\n"),
		},
		ctx,
	);
	const partial = await executeTool(fixture, "notes", { op: "search", query: "needle" }, ctx);
	const found = fixtureDisplay(partial.details);
	assert.ok(found.kind === "notes-search" && found.more === true && found.page);
	const partialCard = createCard(fixture, "notes", { op: "search", query: "needle" });
	partialCard.updateResult({ ...partial, isError: false });
	assert.match(
		renderedText(partialCard),
		new RegExp(`of ${found.page.total.toLocaleString("en-US")}\\+\\s+Next offset`),
		"a search that stopped early must not show its count so far as the total",
	);

	// Overflowing narrow (24-column) summaries keep priority paging offsets and the expand cue.
	const crowdedSearch = createCard(fixture, "notes", { op: "search", query: "needle" });
	crowdedSearch.updateResult(
		textResult("note.md:1: needle", {
			kind: "notes-search",
			count: 20,
			warningCount: 12,
			skipped: 3,
			headerLength: 0,
			page: { offset: 0, end: 1200, total: 50_000 },
			more: true,
		}),
	);
	const narrowCrowded = renderedText(crowdedSearch, 24);
	assert.match(narrowCrowded, /Next offset 1,200/);
	assert.match(narrowCrowded, /details hidden|to expand/);
	assert.ok(renderedLines(crowdedSearch, 24).filter((row) => row.trim().length > 0).length <= 8);
});

await test("collapsed note previews strip continuation footers from real tool output while expanded keeps them", async (t) => {
	const fixture = await setupRenderers();
	const cwd = tempDir(t, "posthorse-note-footer-");
	const ctx = createToolContext(cwd);
	await executeTool(
		fixture,
		"notes",
		{ op: "write", path: "page.md", content: `alpha\n${"z".repeat(40)}` },
		ctx,
	);
	const readOut = await executeTool(
		fixture,
		"notes",
		{ op: "read", path: "page.md", limit: 5 },
		ctx,
	);
	const readCard = createCard(fixture, "notes", { op: "read", path: "page.md", limit: 5 });
	readCard.updateResult({ ...readOut, isError: false });
	const readCompact = renderedText(readCard, 80);
	assert.match(readCompact, /Next offset 5/);
	assert.match(readCompact, /alpha/);
	assert.doesNotMatch(readCompact, /\[chars|continue with offset/);
	readCard.setExpanded(true);
	assert.match(renderedText(readCard, 80), /\[chars 0-5 of 46; continue with offset 5\]/);

	await executeTool(
		fixture,
		"notes",
		{ op: "write", path: "more.md", content: "needle one\nneedle two\nneedle three" },
		ctx,
	);
	const searchOut = await executeTool(
		fixture,
		"notes",
		{ op: "search", query: "needle", limit: 1 },
		ctx,
	);
	const searchCard = createCard(fixture, "notes", { op: "search", query: "needle", limit: 1 });
	searchCard.updateResult({ ...searchOut, isError: false });
	const searchCompact = renderedText(searchCard, 80);
	assert.match(searchCompact, /1 match returned/);
	assert.match(searchCompact, /Next offset/);
	assert.match(searchCompact, /more\.md:1: needle one/);
	assert.doesNotMatch(searchCompact, /\[chars|continue with offset/);
	assert.match(searchCompact, /details hidden|to expand/);
	searchCard.setExpanded(true);
	assert.match(renderedText(searchCard, 80), /\[chars 0-\d+.*continue with offset \d+\]/);
});

await test("notes cards surface foreign scopes, read-only references, and clean whitespace list paths", async () => {
	const renderers = await setupRenderers();
	for (const args of [
		{ op: "read", path: "task.md", scope: "/repo/.pi/notes/.forks/abc/notes" },
		{ op: "list", scope: "/repo/.pi/notes/.forks/abc/notes" },
		{ op: "search", query: "plan", scope: "/repo/.pi/notes/.forks/abc/notes" },
	]) {
		const scoped = createCard(renderers, "notes", args);
		scoped.markExecutionStarted();
		assert.doesNotMatch(renderedText(scoped, 120), /Scope:/);
		scoped.setExpanded(true);
		assert.match(renderedText(scoped, 120), /Scope: \/repo\/\.pi\/notes\/\.forks\/abc\/notes/);
	}
	const blankScope = createCard(renderers, "notes", {
		op: "read",
		path: "task.md",
		scope: "   ",
	});
	blankScope.markExecutionStarted();
	blankScope.setExpanded(true);
	assert.doesNotMatch(renderedText(blankScope, 120), /Scope:/);

	for (const path of ["", "   ", "\t\n"]) {
		const list = createCard(renderers, "notes", { op: "list", path });
		list.markExecutionStarted();
		const callLine = renderedLines(list, 80).find((line) => line.includes("Notes · list"));
		assert.equal(callLine?.trim(), "▸ Notes · list");
	}
	const withPath = createCard(renderers, "notes", { op: "list", path: "ledger" });
	withPath.markExecutionStarted();
	assert.match(renderedText(withPath, 80), /▸ Notes · list · ledger/);

	const header =
		'Read-only live reference: notes read {"scope":"/repo/.pi/notes/.forks/abc/notes","path":"task.md"}\n';
	const raw = `${header}restored checkpoint`;
	const structured = createCard(renderers, "notes", { op: "read", path: "task.md" });
	structured.updateResult(
		textResult(raw, {
			kind: "note-read",
			headerLength: header.length,
			offset: 0,
			end: "restored checkpoint".length,
			total: "restored checkpoint".length,
			readOnly: true,
		}),
	);
	const compact = renderedText(structured, 80);
	assert.match(compact, /Read-only reference/);
	assert.match(compact, /restored checkpoint/);
	assert.doesNotMatch(compact, /Read-only live reference/);
	structured.setExpanded(true);
	assert.match(renderedText(structured, 120), /Read-only live reference:/);

	const legacy = createCard(renderers, "notes", { op: "read", path: "task.md" });
	legacy.updateResult(textResult(raw, undefined));
	assert.match(renderedText(legacy, 80), /Read-only reference/);
});

await test("history searches render empty, full, and budget-paginated results with identifiers", async (t) => {
	const fixture = await setupRenderers();
	const cwd = tempDir(t, "posthorse-empty-history-");
	const emptyArgs = { op: "search", query: "absent", all: true };
	const emptyOut = await executeTool(fixture, "history", emptyArgs, createToolContext(cwd));
	const emptyCard = createCard(fixture, "history", emptyArgs);
	emptyCard.updateResult({ ...emptyOut, isError: false });
	assert.match(renderedText(emptyCard), /No matches · all sessions/);
	assert.doesNotMatch(renderedText(emptyCard), /No history matches/);
	emptyCard.setExpanded(true);
	assert.match(renderedText(emptyCard), /No history matches "absent"\./);
	assert.deepEqual(emptyOut.content, [{ type: "text", text: 'No history matches "absent".' }]);

	const legacyNoMatches = createCard(fixture, "history", { op: "search", query: "nothing" });
	legacyNoMatches.updateResult(textResult('No history matches "nothing".'));
	assert.match(renderedText(legacyNoMatches), /No history matches/);

	const fullBranch = Array.from({ length: 30 }, (_, index) => ({
		type: "message",
		id: `entry-${index}`,
		timestamp: "2026-09-06T17:43:46.741Z",
		message: {
			role: "user",
			content: `Relay station ${index}: ${"route details ".repeat(20)}`,
		},
	}));
	const fullArgs = { op: "search", query: "Relay station", limit: 30 };
	const fullOut = await executeTool(
		fixture,
		"history",
		fullArgs,
		createToolContext(tmpdir(), fullBranch),
	);
	const fullCard = createCard(fixture, "history", fullArgs);
	fullCard.updateResult({ ...fullOut, isError: false });
	assert.match(renderedText(fullCard, 40), /30 matches/);
	assert.match(renderedText(fullCard, 40), /Relay station 29/);
	assert.match(renderedText(fullCard, 40), /Relay station 28/);
	assert.doesNotMatch(renderedText(fullCard, 40), /2026-09-06T17/);
	assert.ok(renderedLines(fullCard, 40).length <= 10);
	fullCard.setExpanded(true);
	const fullExpanded = renderedText(fullCard, 196);
	for (let index = 0; index < 30; index++) {
		assert.match(fullExpanded, new RegExp(`\\[entry-${index}\\]`));
	}
	assert.ok(fullExpanded.indexOf("Relay station 29") < fullExpanded.indexOf("2026-09-06T17"));
	assert.ok(JSON.stringify(fullOut.details).length < 2000);

	const pagedBranch = Array.from({ length: 60 }, (_, index) => ({
		type: "message",
		id: `entry-${index}`,
		timestamp: "2026-09-06T17:43:46.741Z",
		message: { role: "user", content: `needle station ${index} ${"r".repeat(500)}` },
	}));
	const pagedArgs = { op: "search", query: "needle", limit: 50 };
	const late = createToolContext(tmpdir(), pagedBranch);
	late.getContextUsage = () => ({ tokens: 78_000, contextWindow: 100_000, percent: 78 });
	const pagedOut = await executeTool(fixture, "history", pagedArgs, late);
	const display = fixtureDisplay(pagedOut.details);
	assert.equal(display.kind, "history-search");
	assert.ok(display.entries.length < 50);
	assert.ok(display.footerLength !== undefined && display.footerLength > 0);

	const raw = pagedOut.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	assert.ok(raw.length <= 20_000);
	assert.equal(
		display.entries.reduce((sum, span) => sum + span.length + 1, -1),
		raw.length - display.footerLength,
	);
	const pagedCard = createCard(fixture, "history", pagedArgs);
	pagedCard.updateResult({ ...pagedOut, isError: false });
	assert.match(renderedText(pagedCard), new RegExp(`${display.entries.length} matches`));
	assert.match(renderedText(pagedCard), /More results; continue with cursor/);
	pagedCard.setExpanded(true);
	assert.match(renderedText(pagedCard, 196), /\[entry-59\]/);
	assert.match(renderedText(pagedCard, 196), /\[More results; continue with cursor/);
	assert.match(
		renderedText(pagedCard, 196),
		new RegExp(
			requireValue(
				requireValue(raw.slice(-display.footerLength).match(/cursor "([^"]+)"/))[1],
			),
		),
	);
});

await test("history pages keep paging, metadata, and native image attachments without copied bodies", async () => {
	const fixture = await setupRenderers();
	const image = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	};
	const body = `ENTRY HEAD ${"route ".repeat(8000)} ENTRY TAIL`;
	const branch = [
		{
			type: "message",
			id: "picture-entry",
			timestamp: "2026-09-06T17:43:46Z",
			message: { role: "user", content: [{ type: "text", text: body }, image] },
		},
	];
	const args = { op: "read", id: "picture-entry" };
	const output = await executeTool(fixture, "history", args, createToolContext(tmpdir(), branch));
	const component = createCard(fixture, "history", args);
	component.updateResult({ ...output, isError: false });
	component.setShowImages(false);
	assert.match(renderedText(component, 40), /Next offset 40,000/);
	assert.match(renderedText(component, 40), /Images 1–1 of 1 \(hidden\)/);
	assert.doesNotMatch(renderedText(component, 40), /images? attached|Image offset|imageOffset/);
	assert.ok(renderedLines(component, 40).filter((row) => row.trim().length > 0).length <= 8);
	assert.deepEqual(output.content.slice(1), [image]);
	assert.ok(JSON.stringify(output.details).length < 200);
	component.setExpanded(true);
	const expanded = renderedText(component, 196);
	assert.ok(expanded.indexOf("ENTRY HEAD") < expanded.indexOf("2026-09-06T17"));
	assert.match(expanded, /\[picture-entry\]/);
	assert.match(expanded, /More remains; call history read/);

	const continuation = await executeTool(
		fixture,
		"history",
		{ ...args, offset: 40_000 },
		createToolContext(tmpdir(), branch),
	);
	assert.equal(continuation.content.length, 1);

	const manyImages = [
		{
			...branch[0],
			message: {
				role: "user",
				content: [{ type: "text", text: body }, ...Array.from({ length: 13 }, () => image)],
			},
		},
	];
	const imagePage = await executeTool(
		fixture,
		"history",
		args,
		createToolContext(tmpdir(), manyImages),
	);
	const imageDetails = fixtureDisplay(imagePage.details);
	assert.equal(imageDetails.kind, "history-read");
	assert.notEqual(imageDetails.imageEnd, undefined);
	component.setExpanded(false);
	component.updateResult({ ...imagePage, isError: false });
	for (const width of [24, 100]) {
		const compact = renderedText(component, width);
		assert.match(
			compact,
			new RegExp(
				`Chars 0–${imageDetails.end.toLocaleString("en-US")} of\\s+${imageDetails.total.toLocaleString("en-US")}`,
			),
		);
		assert.match(
			compact,
			new RegExp(`Next offset ${imageDetails.end.toLocaleString("en-US")}`),
		);
		assert.match(compact, new RegExp(`Image offset ${requireValue(imageDetails.imageEnd)}`));
		assert.doesNotMatch(compact, /imageOffset|images attached/);
		assert.match(
			compact,
			new RegExp(
				`Images ${(imageDetails.imageOffset ?? 0) + 1}–${requireValue(imageDetails.imageEnd)} of ${requireValue(imageDetails.imageTotal)}\\s+\\(hidden\\)`,
			),
		);
		assert.match(compact, /details hidden|to expand/, "hidden content keeps an expand cue");
		assert.equal(compact.match(/Next offset/g)?.length, 1);
		assert.ok(
			renderedLines(component, width).filter((row) => row.trim().length > 0).length <= 8,
		);
	}
	const wide = renderedText(component, 80);
	assert.match(wide, /ENTRY HEAD/, "image-bearing history cards keep a preview row at width 80");
	assert.match(wide, /Images 1–9 of 13 \(hidden\)/);
	component.setShowImages(true);
	const shown = renderedText(component, 80);
	assert.match(shown, /Images 1–9 of 13/);
	assert.doesNotMatch(shown, /\(hidden\)|images attached/);
	component.setExpanded(true);
	assert.match(
		renderedText(component, 196),
		new RegExp(
			`and offset ${imageDetails.end} and imageOffset ${requireValue(imageDetails.imageEnd)}`,
		),
	);

	// Short history read with continuation + limit hint keeps footers out of the compact preview.
	const shortManyImages = [
		{
			...branch[0],
			message: {
				role: "user",
				content: [
					{ type: "text", text: "SHORT BODY" },
					...Array.from({ length: 13 }, () => image),
				],
			},
		},
	];
	const shortRead = await executeTool(
		fixture,
		"history",
		{ op: "read", id: "picture-entry", limit: 5 },
		createToolContext(tmpdir(), shortManyImages),
	);
	const shortCard = createCard(fixture, "history", {
		op: "read",
		id: "picture-entry",
		limit: 5,
	});
	shortCard.updateResult({ ...shortRead, isError: false });
	const shortCompact = renderedText(shortCard, 80);
	assert.match(shortCompact, /SHORT BODY/);
	assert.match(shortCompact, /Next offset/);
	assert.match(shortCompact, /Image offset/);
	assert.doesNotMatch(shortCompact, /More remains|Omit limit/);
	shortCard.setExpanded(true);
	const shortExpanded = renderedText(shortCard, 196);
	assert.match(shortExpanded, /More remains; call history read/);
	assert.match(shortExpanded, /Omit limit for history read/);

	// Legacy history-read receipts without image range fields retain separate attachment lines.
	const legacy = createCard(fixture, "history", { op: "read", id: "legacy-img" });
	const legacyHeader = "2026-09-06T17:43:46Z [window w] [legacy-img] [user] [chars 0-5 of 50] ";
	legacy.updateResult({
		content: [{ type: "text", text: `${legacyHeader}hello` }, image],
		details: {
			kind: "history-read",
			headerLength: legacyHeader.length,
			offset: 0,
			end: 5,
			total: 50,
		},
		isError: false,
	});
	legacy.setShowImages(false);
	const legacyText = renderedText(legacy, 80);
	assert.match(legacyText, /1 image attached \(display hidden\)/);
	assert.doesNotMatch(legacyText, /Images /);
});

await test("legacy history and malformed display spans fall back to complete text and strip only line-1 headers", async () => {
	const renderers = await setupRenderers();
	const raw =
		"archive.jsonl 2026-09-06T17:43:46Z [window old] [owner-1] [user] Relay station is ready.\nSECOND LINE";
	for (const details of [
		undefined,
		{ kind: "history-search", entries: [{ headerLength: 99_999, length: 3 }] },
		{ kind: "history-search", entries: [null] },
		{ kind: "context", usage: { tokens: "not-number", contextWindow: 100, percent: null } },
	]) {
		const component = createCard(renderers, "history", {
			op: "search",
			query: "Relay station",
		});
		component.updateResult(textResult(raw, details));
		assert.match(renderedText(component, 40), /Relay station/);
		assert.ok(renderedLines(component, 40).length <= 10);
		component.setExpanded(true);
		assert.doesNotMatch(renderedText(component), /NaN|tokens to rollover/);
		for (const line of raw.split("\n")) {
			assert.ok(renderedText(component, 196).includes(line));
		}
	}

	const blankBlocks = createCard(renderers, "history", { op: "read", id: "spaced" });
	blankBlocks.updateResult({
		content: [
			{ type: "text", text: "FIRST" },
			{ type: "text", text: "" },
			{ type: "text", text: "LAST" },
		],
		isError: false,
	});
	blankBlocks.setExpanded(true);
	assert.ok(/FIRST[ \t]*\n[ \t]*\n[ \t]*LAST/.test(renderedText(blankBlocks)));

	const component = createCard(renderers, "history", { op: "read", id: "owner-1", offset: 4000 });
	const header = "2026-09-06T17:43:46Z [window old] [owner-1] ";
	for (const speaker of ["", "[user] "]) {
		const paged = `${header}${speaker}[chars 4000-8000 of 25007] [DONE] text\n[NEXT] line`;
		component.setExpanded(false);
		component.updateResult(textResult(paged));
		assert.match(renderedText(component), /\[DONE\] text\n\s*\[NEXT\] line/);
		assert.doesNotMatch(renderedText(component), /\[chars |\[user\]/);
		component.setExpanded(true);
		assert.ok(renderedText(component, 196).includes(paged.split("\n")[0] ?? ""));
	}
	component.setExpanded(false);
	component.updateResult(textResult(`${header}[DONE] text`));
	assert.match(renderedText(component), /\[DONE\] text/);

	// Only line 1's leading header is stripped on legacy history read; body lines stay intact.
	component.setExpanded(false);
	component.updateResult(
		textResult(
			"2026-09-06T17:43:46Z [window w] [e1] real first line\nquote: [window old] [e0] SECRET\nthird line",
		),
	);
	const readPreview = renderedText(component);
	assert.match(readPreview, /real first line/);
	assert.match(readPreview, /quote: \[window old\] \[e0\] SECRET/);
	assert.match(readPreview, /third line/);
});
