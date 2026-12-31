import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setup, toolText, notesIn } from "../posthorse-helpers.ts";
import { temporaryNotes, noteRunner, notesTempDirectory } from "./notes-test-helpers.ts";

await test("long ASCII queries find matching lines without exceeding regex limits", async (t) => {
	const cwd = notesTempDirectory(t);
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const query = "a".repeat(50_000);
	await notes(cwd, { op: "write", path: "long", content: `first\n${query.toUpperCase()}` });
	assert.match(toolText(await notes(cwd, { op: "search", query })), /^long:2: A+/u);
});

await test("notes search reports truncation even past the last pageable match", async (t) => {
	const cwd = notesTempDirectory(t);
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	await notes(cwd, {
		op: "write",
		path: "log.md",
		content: `hit ${"x".repeat(95)}\n`.repeat(10_000),
	});
	const search = (offset: number) => notes(cwd, { op: "search", query: "hit", offset });
	const page = await search(999_800);
	assert.ok(page.details?.kind === "notes-search" && page.details.page);
	assert.equal(page.details.truncated, true);
	assert.equal(page.details.page.end, page.details.page.total);
	assert.match(toolText(page), /Search truncated at offset 1,000,000; refine the query/u);
	const pastEnd = toolText(await search(page.details.page.end));
	assert.match(pastEnd, /Search truncated at offset 1,000,000; refine the query/u);
	assert.doesNotMatch(pastEnd, /no more entries/u);
});

await test("dense partial matches still find a later exact match", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const { notes } = await noteRunner(cwd);
	const query = `b${"a".repeat(31)}`;
	const search = async () => toolText(await notes({ op: "search", query }));
	writeFileSync(join(root, "dense"), "A".repeat(524_288));
	assert.equal(await search(), `No notes match "${query}".`);
	await notes({ op: "append", path: "dense", content: query.toUpperCase() });
	assert.equal(await search(), `dense:2: ${query.toUpperCase()}`);
});

await test("search folds Unicode and honors binary sampling and size boundaries", async (t) => {
	const cwd = notesTempDirectory(t);
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const ascii = `-${"A".repeat(511_999)}`;
	const hit = "ABc-XyZ\nK\ni";
	const files = [
		["miss", ascii],
		["mixed", "aBc-XYz\nİ\nK\nſ"],
		["ascii", hit],
		["binary", `${" ".repeat(7999)}\0abc-xyz`],
		["later", `${" ".repeat(8000)}\0\nAbC-XyZ`],
		["limit", `${" ".repeat(1024 * 1024 - 2)}\nK`],
		["over", `${" ".repeat(1024 * 1024)}K`],
	] as const;
	for (const [index, [name, content]] of files.entries()) {
		writeFileSync(join(root, name), content);
		utimesSync(join(root, name), index + 1, index + 1);
	}
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const search = async (query: string) => toolText(await notes(cwd, { op: "search", query }));
	const header = "[Not searched: 1 note over 1 MiB.]\n";
	assert.equal(
		await search("ABC-xyz"),
		`${header}later:2: AbC-XyZ\nascii:1: ABc-XyZ\nmixed:1: aBc-XYz`,
	);
	assert.equal(await search("["), `${header}No notes match "[".`);
	assert.equal(await search("i"), `${header}ascii:3: i\nmixed:2: İ`);
	assert.equal(await search("k"), `${header}limit:2: K\nascii:2: K\nmixed:3: K`);
	assert.equal(await search("İ"), `${header}mixed:2: İ`);
	assert.equal(await search("K"), await search("k"));
	assert.doesNotMatch(await search("s"), /mixed:/u);
	assert.equal(await search("ſ"), `${header}mixed:4: ſ`);
});

await test("search pages all eligible matches without reading beyond the requested page", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const { notes } = await noteRunner(cwd);
	const files = [
		["oldest.md", "needle oldest"],
		// Put the unreadable note beyond the inventory's first read batch.
		...Array.from({ length: 13 }, (_, i) => [`unrelated-${i}.md`, "unrelated"] as const),
		["third.md", "needle third"],
		["middle.md", "needle middle"],
		["newest.md", "needle newest"],
		["oversized.md", `needle ${"x".repeat(1024 * 1024)}`],
	] as const;
	for (const [i, [name, content]] of files.entries()) {
		writeFileSync(join(root, name), content);
		utimesSync(join(root, name), i + 1, i + 1);
	}
	const search = (query: string, offset = 0) => notes({ op: "search", query, offset, limit: 2 });
	const denyRead = process.platform !== "win32" && process.getuid?.() !== 0;
	const oldest = join(root, "oldest.md");
	if (denyRead) {
		chmodSync(oldest, 0o000);
	}
	let first;
	try {
		if (denyRead) {
			await assert.rejects(search("oldest"), { code: "EACCES" });
		}
		first = await search("needle");
	} finally {
		if (denyRead) {
			chmodSync(oldest, 0o644);
		}
	}
	const header = "[Not searched: 1 note over 1 MiB.]\n";
	const expected = "newest.md:1: needle newest\nmiddle.md:1: needle middle";
	const details = first.details;
	assert.ok(details?.kind === "notes-search" && details.page);
	assert.equal(details.more, true);
	assert.equal(
		toolText(first),
		`${header}${expected}\n[chars 0-${details.page.end}; more matches follow; continue with offset ${details.page.end}]`,
	);
	assert.equal(
		toolText(await search("needle", details.page.end)),
		`${header}\nthird.md:1: needle third\noldest.md:1: needle oldest`,
	);
	await assert.rejects(search("needle", 1_000_000), /search for something more specific/u);
});

await test("search centers a truncated snippet on the match", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const { notes } = await noteRunner(cwd);
	writeFileSync(
		join(root, "search.md"),
		`${" ".repeat(100)}${"x".repeat(250)} needle-here ${"y".repeat(100)}\n   ${"İ".repeat(100)} needle-here ${"y".repeat(100)}`,
	);
	assert.match(
		toolText(await notes({ op: "search", query: "NEEDLE-here" })),
		/^search\.md:1: …x{49} needle-here y{100}\nsearch\.md:2: …İ{49} needle-here y{100}$/u,
	);
});

await test("multiline searches find repeated Unicode matches by their starting lines", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	writeFileSync(
		join(root, "task.md"),
		"heading\nİ NEEDLE\nSecond line\nunrelated\nneedle\nSECOND LINE",
	);
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	for (let repeat = 0; repeat < 2; repeat++) {
		const results = toolText(await notes(cwd, { op: "search", query: "needle\nsecond line" }));
		assert.deepEqual(
			results.split("\n").map((row) => row.match(/^task\.md:\d+:/u)?.[0]),
			["task.md:2:", "task.md:5:"],
		);
		assert.match(results, /NEEDLE\\nSecond line/u);
	}
});

await test("list and search cap oversized row requests at 100", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const { notes } = await noteRunner(cwd);
	for (let i = 0; i < 105; i++) {
		writeFileSync(join(root, `page-${i}.md`), "needle");
	}
	for (const params of [
		{ op: "list", limit: 105 },
		{ op: "search", query: "needle", limit: 105 },
	]) {
		const text = toolText(await notes(params));
		assert.equal((text.match(/page-\d+\.md/gu) ?? []).length, 100);
	}
});
