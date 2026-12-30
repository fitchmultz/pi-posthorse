import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	type StatOptions,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import pathModule, { join } from "node:path";
import { test, mock } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import { forkScope, isCaseInsensitiveNotesRoot, NOTES_BINDING } from "../../src/note-scopes.ts";
import { ensureManifest, readManifest } from "../../src/note-snapshots.ts";
import { NoteInventory } from "../../src/note-inventory.ts";
import { setup, toolText, run, notesIn } from "../posthorse-helpers.ts";
import {
	withObservedStats,
	temporaryNotes,
	forkBindingOf,
	recordNotesReceipt,
} from "./notes-test-helpers.ts";

await test("folder pages and local writes reuse siblings, including their search misses", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-siblings-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, ".pi", "notes");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const list = async (path?: string) => toolText(await notes(cwd, { op: "list", path }));
	const search = async () => toolText(await notes(cwd, { op: "search", query: "found" }));
	for (const name of ["left/a", "left/b", "right/deep/😀", "right/deep/z"]) {
		await notes(cwd, { op: "write", path: name, content: "old" });
		utimesSync(join(root, name), 1, 1);
	}
	const first = await list();
	const folder = [first.split("\n")[0], ...first.split("\n").slice(3)].join("\n");
	assert.match(await search(), /No notes match/u);
	const listing = mock.method(fsPromises, "readdir");
	const reads = mock.method(fsPromises, "readFile");
	syncBuiltinESMExports();
	try {
		assert.equal(await list("right"), folder);
		await notes(cwd, { op: "write", path: "left/a", content: "new" });
		await list();
		await notes(cwd, { op: "append", path: "left/a", content: "found" });
		assert.equal(await search(), "left/a:2: found");
		assert.equal(await list("right"), folder);
		assert.equal(
			listing.mock.calls.some(({ arguments: [path] }) =>
				String(path).startsWith(join(root, "right")),
			),
			false,
		);
		assert.deepEqual(
			reads.mock.calls.map(({ arguments: [path] }) => path),
			[join(root, "left/a")],
		);
	} finally {
		listing.mock.restore();
		reads.mock.restore();
		syncBuiltinESMExports();
	}
	writeFileSync(join(root, "right/deep/z"), "found");
	assert.match(await search(), /right\/deep\/z:1: found/u);
	const cold = await setup();
	for (const offset of [0, 1, folder.indexOf("😀") - folder.indexOf("\n")]) {
		const params = { op: "list", path: "right", offset, limit: 1 };
		assert.deepEqual(
			await notes(cwd, params),
			await notesIn(cold.tools, cold.context)(cwd, params),
		);
	}
});

await test("long ASCII queries find matching lines without exceeding regex limits", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-long-query-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const query = "a".repeat(50_000);
	await notes(cwd, { op: "write", path: "long", content: `first\n${query.toUpperCase()}` });
	assert.match(toolText(await notes(cwd, { op: "search", query })), /^long:2: A+/u);
});

await test("notes search reports truncation even past the last pageable match", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-search-limit-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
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

await test("dense ASCII partial matches use native search for misses and hits", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-dense-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const query = `b${"a".repeat(31)}`;
	const search = async () => toolText(await notes(cwd, { op: "search", query }));
	const body = "A".repeat(524_288);
	await notes(cwd, { op: "write", path: "dense", content: body });
	const prototype: unknown = Buffer.prototype;
	assert.ok(prototype instanceof Uint8Array);
	const decode = mock.method(prototype, "toString");
	try {
		assert.equal(await search(), `No notes match "${query}".`);
		assert.ok(
			decode.mock.calls.some(
				(call) => Buffer.isBuffer(call.this) && call.this.length === body.length,
			),
		);
	} finally {
		decode.mock.restore();
	}
	await notes(cwd, { op: "append", path: "dense", content: query.toUpperCase() });
	assert.equal(await search(), `dense:2: ${query.toUpperCase()}`);
});

await test("ASCII notes decode once; Unicode folds, binary sampling and size limits stay exact", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-ascii-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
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
	const prototype: unknown = Buffer.prototype;
	assert.ok(prototype instanceof Uint8Array);
	const decode = mock.method(prototype, "toString");
	try {
		assert.equal(
			await search("ABC-xyz"),
			`${header}later:2: AbC-XyZ\nascii:1: ABc-XyZ\nmixed:1: aBc-XYz`,
		);
		for (const size of [ascii.length, hit.length]) {
			assert.deepEqual(
				decode.mock.calls
					.filter((call) => Buffer.isBuffer(call.this) && call.this.length === size)
					.map((call) => call.arguments),
				[["latin1"]],
			);
		}
	} finally {
		decode.mock.restore();
	}
	assert.equal(await search("["), `${header}No notes match "[".`);
	assert.equal(await search("i"), `${header}ascii:3: i\nmixed:2: İ`);
	assert.equal(await search("k"), `${header}limit:2: K\nascii:2: K\nmixed:3: K`);
	assert.equal(await search("İ"), `${header}mixed:2: İ`);
	assert.equal(await search("K"), await search("k"));
	assert.doesNotMatch(await search("s"), /mixed:/u);
	assert.equal(await search("ſ"), `${header}mixed:4: ſ`);
});

await test("cached notes listings stay live across nested changes, appends and alias retargets", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-live-notes-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	const nested = join(root, "nested");
	const file = join(nested, "one.md");
	mkdirSync(nested, { recursive: true });
	writeFileSync(file, "old");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const list = async () => toolText(await notes(dir, { op: "list" }));
	const first = await list();
	assert.match(first, /one\.md  3B/u);
	const listing = mock.method(fsPromises, "readdir");
	syncBuiltinESMExports();
	try {
		assert.equal(await list(), first);
		assert.equal(
			listing.mock.calls.some(({ arguments: args }) => args[0] === nested),
			false,
		);
	} finally {
		listing.mock.restore();
		syncBuiltinESMExports();
	}
	const search = async () => toolText(await notes(dir, { op: "search", query: "match" }));
	assert.doesNotMatch(await search(), /one\.md/u);
	appendFileSync(file, " match");
	assert.match(await list(), /one\.md  9B/u);
	assert.match(await search(), /one\.md:1: old match/u);
	await notes(dir, { op: "append", path: "nested/one.md", content: "more" });
	assert.match(await list(), /one\.md  15B/u);
	await notes(dir, { op: "write", path: "nested/two.md", content: "new" });
	assert.match(await list(), /two\.md  3B/u);
	rmSync(file);
	assert.doesNotMatch(await list(), /one\.md/u);
	const alias = join(root, "alias.md");
	symlinkSync(join(nested, "two.md"), alias);
	assert.match(await list(), /alias\.md  3B/u);
	unlinkSync(alias);
	const outside = join(dir, "outside.md");
	symlinkSync(outside, alias);
	assert.doesNotMatch(await list(), /alias\.md/u);
	writeFileSync(outside, "restored");
	assert.match(await list(), /alias\.md  8B/u);
});

await test("nested project-package notes do not leak through outer package list or search", async () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-nested-package-")));
	try {
		const outer = join(join(project, ".pi"), "git", "github.com", "acme", "outer");
		const inner = join(outer, ".pi", "git", "github.com", "acme", "inner");
		mkdirSync(inner, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: outer });
		execFileSync("git", ["init", "-q"], { cwd: inner });
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		await notes(outer, { op: "write", path: "outer.md", content: "outer checkpoint" });
		await notes(inner, { op: "write", path: "inner.md", content: "inner checkpoint" });
		const outerList = toolText(await notes(outer, { op: "list" }));
		assert.match(outerList, /outer\.md/);
		assert.doesNotMatch(outerList, /inner\.md/);
		assert.doesNotMatch(
			toolText(await notes(outer, { op: "search", query: "checkpoint" })),
			/inner checkpoint/,
		);
		assert.match(
			toolText(await notes(inner, { op: "search", query: "checkpoint" })),
			/inner checkpoint/,
		);
		assert.doesNotMatch(toolText(await notes(inner, { op: "list" })), /outer\.md/);
		// An outer note named like the nested checkout's path remains only an outer note.
		await notes(outer, {
			op: "write",
			path: ".pi/git/github.com/acme/inner/notes/inner.md",
			content: "not the inner note",
		});
		assert.match(
			toolText(await notes(inner, { op: "read", path: "inner.md" })),
			/inner checkpoint$/,
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("notes list and search follow aliases while skipping cycles and missing targets", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-note-cycles-")));
	try {
		const notesDir = join(dir, ".pi", "notes");
		mkdirSync(join(notesDir, "nested"), { recursive: true });
		writeFileSync(join(notesDir, "nested", "state.md"), "checkpoint");
		symlinkSync("nested", join(notesDir, "alias"), "dir");
		symlinkSync("..", join(notesDir, "nested", "back"), "dir");
		symlinkSync("deleted.md", join(notesDir, "missing.md"));
		symlinkSync("deleted-directory", join(notesDir, "missing-directory"), "dir");
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd: dir });

		assert.equal(
			toolText(await notes({ op: "list" })).split("\n")[0],
			`Notes directory: ${notesDir}`,
		);
		assert.match(
			toolText(await notes({ op: "list" }))
				.split("\n")
				.slice(1)
				.join("\n"),
			/^alias\/state\.md  10B  \S+\nnested\/state\.md  10B  \S+$/,
		);
		assert.equal(
			toolText(await notes({ op: "search", query: "checkpoint" })),
			"alias/state.md:1: checkpoint\nnested/state.md:1: checkpoint",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const change of ["remove file", "remove folder", "replace folder with file"]) {
	await test(`notes search keeps sibling hits after stat: ${change}`, async (t) => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-search-")));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const root = join(cwd, ".pi", "notes");
		const target = join(root, "gone");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "kept"), "needle");
		if (change === "remove file") {
			writeFileSync(target, "needle");
		} else {
			mkdirSync(target);
		}
		const { tools, context } = await setup();
		const result = await withObservedStats(
			(path) => {
				if (path === target) {
					rmSync(target, { recursive: true });
					if (change === "replace folder with file") {
						writeFileSync(target, "replacement");
					}
				}
			},
			() => run(tools, "notes", { op: "search", query: "needle" }, { ...context, cwd }),
		);
		assert.equal(toolText(result), "kept:1: needle");
	});
}

await test("notes list and search skip entries removed while an earlier folder is walked", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-cleanup-")));
	try {
		const root = join(dir, ".pi", "notes");
		mkdirSync(join(root, "a-many"), { recursive: true });
		writeFileSync(join(root, "a-many", "first.md"), "needle in a-many");
		const { tools, context } = await setup();
		// Another session's cleanup removes later entries once the walk is inside a-many.
		const cleanupDuring = async (params: Readonly<Record<string, unknown>>) => {
			mkdirSync(join(root, "z-doomed"), { recursive: true });
			writeFileSync(join(root, "z-doomed", "note.md"), "needle in a removed folder");
			writeFileSync(join(root, "z-doomed.md"), "needle in a removed note");
			let removed = false;
			const result = await withObservedStats(
				(path) => {
					if (path === join(root, "a-many", "first.md") && !removed) {
						rmSync(join(root, "z-doomed"), { recursive: true });
						rmSync(join(root, "z-doomed.md"));
						removed = true;
					}
				},
				async () => run(tools, "notes", params, { ...context, cwd: dir }),
			);
			assert.equal(removed, true, "the cleanup ran during the walk");
			return toolText(result);
		};
		assert.match(
			await cleanupDuring({ op: "list" }),
			/^Notes directory: .+\na-many\/first\.md {2}16B {2}\S+$/,
		);
		assert.equal(
			await cleanupDuring({ op: "search", query: "needle" }),
			"a-many/first.md:1: needle in a-many",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes list, folder reads and search let Pi keep running and stop when cancelled mid-walk", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-walk-")));
	try {
		const root = join(dir, ".pi", "notes", "project");
		for (let topic = 0; topic < 20; topic++) {
			mkdirSync(join(root, `topic-${topic}`), { recursive: true });
			for (let note = 0; note < 50; note++) {
				writeFileSync(join(root, `topic-${topic}`, `note-${note}.md`), "checkpoint");
			}
		}
		const { tools, context } = await setup();
		const execute = (params: Readonly<Record<string, unknown>>, signal: AbortSignal) =>
			run(tools, "notes", params, { ...context, cwd: dir }, signal);
		const exercise = async (params: Readonly<Record<string, unknown>>) => {
			let turned = false;
			setImmediate(() => {
				turned = true;
			});
			const result = toolText(await execute(params, new AbortController().signal));
			assert.equal(turned, true, `${JSON.stringify(params)} let Pi run other work meanwhile`);
			return result;
		};
		const cancelMidWalk = async (params: Readonly<Record<string, unknown>>) => {
			const controller = new AbortController();
			await withObservedStats(
				(path) => {
					if (path.endsWith("note-0.md")) {
						controller.abort();
					}
				},
				async () =>
					assert.rejects(execute(params, controller.signal), { name: "AbortError" }),
			);
		};
		const listed = /^project\/topic-\d+\/note-\d+\.md {2}10B /m;
		assert.match(await exercise({ op: "list" }), listed);
		assert.match(await exercise({ op: "read", path: "project" }), listed);
		assert.match(
			await exercise({ op: "search", query: "checkpoint" }),
			/^project\/topic-\d+\/note-\d+\.md:1: checkpoint$/m,
		);

		// A walk that continues after the abort reaches this loop and fails with ELOOP instead.
		symlinkSync("zz-loop", join(root, "zz-loop"));
		await cancelMidWalk({ op: "list" });
		await cancelMidWalk({ op: "read", path: "project" });
		await cancelMidWalk({ op: "search", query: "checkpoint" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes list newest first with sizes, read folders as listings, and search only text notes", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-listing-")));
	try {
		const root = join(dir, ".pi", "notes");
		mkdirSync(join(root, "task"), { recursive: true });
		const files: Array<[string, string | Buffer, number]> = [
			["old.md", "needle old", 1_000],
			[
				"task/fixture.sqlite",
				Buffer.concat([
					Buffer.from("SQLite format 3\0"),
					Buffer.from("needle inside binary"),
				]),
				2_000,
			],
			["task/current.md", "needle current", 3_000],
		];
		for (const [path, content, time] of files) {
			writeFileSync(join(root, path), content);
			utimesSync(join(root, path), new Date(time), new Date(time));
		}
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd: dir });
		assert.equal(
			toolText(await notes({ op: "list" })),
			[
				`Notes directory: ${root}`,
				"task/current.md  14B  1970-01-01T00:00Z",
				"task/fixture.sqlite  36B  1970-01-01T00:00Z",
				"old.md  10B  1970-01-01T00:00Z",
			].join("\n"),
		);
		const folder = toolText(await notes({ op: "list", path: "task" }));
		assert.match(
			folder.split("\n").slice(1).join("\n"),
			/^task\/current\.md .+\ntask\/fixture\.sqlite .+$/,
		);
		assert.equal(
			toolText(await notes({ op: "read", path: "task" })),
			folder,
			"reading a folder lists it instead of failing",
		);
		assert.equal(
			toolText(await notes({ op: "search", query: "needle" })),
			"task/current.md:1: needle current\nold.md:1: needle old",
		);
		await assert.rejects(
			notes({ op: "read", path: "task/fixture.sqlite" }),
			/binary file \(36B\); notes read returns text only/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Evidence trees in .pi/notes once held tens of gigabytes. Search read every file and kept every
// match before paging, so a broad query exhausted Pi's memory.
await test("notes search stops reading at the requested page, skips notes over 1 MiB and still pages every match", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-bounded-search-"));
	const root = join(dir, ".pi", "notes");
	const oldest = join(root, "oldest.md");
	try {
		mkdirSync(root, { recursive: true });
		const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000);
		writeFileSync(join(root, "huge.log"), `needle in a log\n${"l".repeat(1024 * 1024)}`);
		utimesSync(join(root, "huge.log"), at(1000), at(1000));
		const rows = Array.from({ length: 300 }, (_, index) => {
			const name = `note-${String(index).padStart(3, "0")}.md`;
			const line = `needle ${index} ${"n".repeat(150)}`;
			writeFileSync(join(root, name), `${line}\n`);
			utimesSync(join(root, name), at(900 - index), at(900 - index));
			return `${name}:1: ${line}`;
		});
		writeFileSync(oldest, "the needle in the oldest note");
		utimesSync(oldest, at(0), at(0));
		const expected = [...rows, "oldest.md:1: the needle in the oldest note"].join("\n");
		const header = "[Not searched: 1 note over 1 MiB.]\n";
		const { tools, handlers, context: base } = await setup();
		const context = { ...base, cwd: dir };
		const search = (query: string, offset: number, limit?: number) => {
			requireValue(handlers.get("turn_start"))({}, context);
			return run(
				tools,
				"notes",
				{ op: "search", query, offset, ...(limit === undefined ? {} : { limit }) },
				context,
			);
		};

		const first = await (async () => {
			const denyRead = process.getuid?.() !== 0 && process.platform !== "win32";
			try {
				// Root reads mode-000 files, so only an unprivileged run exercises denial.
				if (denyRead) {
					chmodSync(oldest, 0o000);
					await assert.rejects(
						search("oldest", 0),
						/EACCES/,
						"a full scan reaches the oldest note",
					);
				}
				const single = await search("needle 1", 0, 1);
				assert.ok(toolText(single).includes("note-001.md"));
				return await search("needle", 0);
			} finally {
				if (denyRead) {
					chmodSync(oldest, 0o644);
				}
			}
		})();
		const display = first.details;
		assert.ok(display?.kind === "notes-search" && display.page);
		assert.equal(display.more, true);
		const { end } = display.page;
		assert.equal(
			toolText(first),
			`${header}${expected.slice(0, end)}\n[chars 0-${end}; more matches follow; continue with offset ${end}]`,
		);
		await assert.rejects(search("needle", 1_000_000), /search for something more specific/);

		let offset = 0;
		let recovered = "";
		for (let page = 0; page < 100; page++) {
			const result = await search("needle", offset);
			const text = toolText(result);
			assert.ok(result.details?.kind === "notes-search" && result.details.page);
			assert.ok(text.startsWith(header), "every page says which notes were not searched");
			const { end: pageEnd, total } = result.details.page;
			recovered += text.slice(header.length, header.length + pageEnd - offset);
			if (result.details.more !== true && pageEnd === total) {
				break;
			}
			offset = pageEnd;
		}
		assert.equal(recovered, expected, "paging recovers every match from every searched note");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("long notes page fully, empty writes clear, appends stay separated, and search centers on the match", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-ops-test-")));
	try {
		const { tools, context: base } = await setup();
		const context = { ...base, cwd: dir };
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, context);
		const header = `File: ${join(dir, ".pi", "notes", "big.md")}\n`;
		const pageChars = 40_000 - header.length;
		// The emoji straddles the 64 KiB read boundary; offsets count UTF-16 code units.
		const body = `${"é".repeat(32_767)}😀${"c".repeat(52_231)}`;
		await notes({ op: "write", path: "big.md", content: body });
		const first = toolText(await notes({ op: "read", path: "big.md" }));
		assert.equal(
			first,
			`${header}${body.slice(0, pageChars)}\n[chars 0-${pageChars} of 85000; continue with offset ${pageChars}]`,
		);
		const second = toolText(await notes({ op: "read", path: "big.md", offset: pageChars }));
		assert.equal(
			second,
			`${header}${body.slice(pageChars, pageChars * 2)}\n[chars ${pageChars}-${pageChars * 2} of 85000; continue with offset ${pageChars * 2}]`,
		);
		const third = toolText(await notes({ op: "read", path: "big.md", offset: pageChars * 2 }));
		assert.equal(third, header + body.slice(pageChars * 2));
		assert.equal(
			toolText(await notes({ op: "read", path: "big.md", offset: 85_000 })),
			"Offset 85000 is past the end of big.md (85000 chars). Restart with offset 0.",
		);
		const controller = new AbortController();
		const opened = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		const { open } = fsPromises;
		const opens = mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
			const handle = await open(...args);
			if (args[0] === join(dir, ".pi", "notes", "big.md") && args[1] === "r") {
				opened.resolve(undefined);
				await resume.promise;
			}
			return handle;
		});
		syncBuiltinESMExports();
		try {
			const pending = run(
				tools,
				"notes",
				{ op: "read", path: "big.md" },
				context,
				controller.signal,
			);
			await Promise.race([opened.promise, pending]);
			controller.abort();
			resume.resolve(undefined);
			await assert.rejects(pending, { name: "AbortError" });
		} finally {
			resume.resolve(undefined);
			opens.mock.restore();
			syncBuiltinESMExports();
		}

		await notes({ op: "write", path: "big.md", content: "" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "big.md"), "utf8"), "");
		assert.equal(toolText(await notes({ op: "read", path: "big.md" })), header);
		await assert.rejects(
			notes({ op: "write", path: "big.md" }),
			/"content" is required for op "write"/,
		);

		for (const op of ["write", "append"]) {
			await assert.rejects(notes({ op, content: "text" }), {
				message: `notes ${op} requires "path" relative to the notes directory (for example: {"op":"${op}","path":"task.md","content":"..."})`,
			});
		}

		await notes({ op: "append", path: "log.md", content: "A" });
		await notes({ op: "append", path: "log.md", content: "B\n" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "log.md"), "utf8"), "A\nB\n");
		await notes({ op: "write", path: "log.md", content: "X" });
		await notes({ op: "append", path: "log.md", content: "Y" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "log.md"), "utf8"), "X\nY\n");
		await assert.rejects(
			notes({ op: "append", path: "log.md", content: "" }),
			/"content" is required/,
		);

		await notes({
			op: "write",
			path: "search.md",
			content: `${" ".repeat(100)}${"x".repeat(250)} needle-here ${"y".repeat(100)}\n   ${"İ".repeat(100)} needle-here ${"y".repeat(100)}`,
		});
		const hits = toolText(await notes({ op: "search", query: "NEEDLE-here" }));
		assert.match(
			hits,
			/^search\.md:1: …x{49} needle-here y{100}\nsearch\.md:2: …İ{49} needle-here y{100}$/u,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test(
	"a looping or escaping parent alias blocks the older note without hiding healthy references",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const parentRoot = join(cwd, "parent-notes");
		const grandRoot = join(cwd, "grand-notes");
		mkdirSync(grandRoot);
		const grand = { root: grandRoot, scope: "" };
		for (const file of ["escape.md", "loop.md", "healthy.md"]) {
			writeFileSync(join(grandRoot, file), `grandparent ${file}`);
		}
		const parentBinding = forkBindingOf(SessionManager.inMemory(cwd), parentRoot, grand);
		await ensureManifest(parentBinding);
		const parentDirectory = join(parentRoot, parentBinding.scope);
		mkdirSync(parentDirectory, { recursive: true });
		symlinkSync(join(grandRoot, "escape.md"), join(parentDirectory, "escape.md"));
		symlinkSync("loop.md", join(parentDirectory, "loop.md"));
		const sessionManager = SessionManager.inMemory(cwd);
		sessionManager.appendCustomEntry(NOTES_BINDING, parentBinding);
		recordNotesReceipt(
			sessionManager,
			grand,
			["escape.md", "loop.md", "healthy.md"].map((path) => ({
				root: grandRoot,
				scope: "",
				path,
				kind: "read",
			})),
		);
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd, sessionManager });
		const listed = toolText(await notes({ op: "list" }));
		assert.match(listed, /healthy\.md/u);
		assert.match(listed, /1 unavailable ancestor note reference/u);
		assert.doesNotMatch(listed, /(?:escape|loop)\.md/u);
		const searched = toolText(await notes({ op: "search", query: "grandparent" }));
		assert.match(searched, /grandparent healthy\.md/u);
		assert.doesNotMatch(searched, /(?:escape|loop)\.md/u);
		const scope = forkScope(requireValue(sessionManager.getHeader()));
		const binding = requireValue(await readManifest(join(root, scope)));
		assert.deepEqual(
			binding.seeds.map(({ path }) => path),
			["healthy.md"],
		);
	},
);

await test(
	"FIFO notes never enter a listing or text read",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		execFileSync("mkfifo", [join(root, "pipe.md")], { timeout: 5_000 });
		writeFileSync(join(root, "regular.md"), "checkpoint");
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		assert.doesNotMatch(toolText(await notes(cwd, { op: "list" })), /pipe\.md/u);
		assert.match(toolText(await notes(cwd, { op: "list", path: "pipe.md" })), /no notes/u);
		assert.equal(
			toolText(await notes(cwd, { op: "search", query: "checkpoint" })),
			"regular.md:1: checkpoint",
		);
		await assert.rejects(notes(cwd, { op: "read", path: "pipe.md" }), /not a regular file/u);
	},
);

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

await test("recorded cache invalidations work through case aliases and forget deleted names with unchanged directory stats", async (t) => {
	const { root } = temporaryNotes(t);
	const gone = join(root, "Task.md");
	writeFileSync(gone, "original");
	writeFileSync(join(root, "kept.md"), "retained");
	const { stat } = fsPromises;
	const unchanged = await stat(root);
	let deletedStats = 0;
	let deleted = false;
	const stats = t.mock.method(
		fsPromises,
		"stat",
		async (path: string, options?: Readonly<StatOptions>) => {
			if (path === root) {
				return unchanged;
			}
			if (deleted && path === gone) {
				deletedStats++;
			}
			return stat(path, options);
		},
	);
	syncBuiltinESMExports();
	try {
		const inventory = new NoteInventory();
		const scope = { root, scope: "" };
		const list = () =>
			inventory.under(scope, undefined, {
				signal: undefined,
				notice: (message) => assert.fail(message),
			});
		const initial = requireValue((await list()).find((file) => file.path === gone));
		if (isCaseInsensitiveNotesRoot(root)) {
			inventory.invalidate(scope, "task.md", false);
			assert.notEqual(
				(await list()).find((file) => file.path === gone),
				initial,
			);
		}
		unlinkSync(gone);
		deleted = true;
		inventory.invalidate(scope, "Task.md", true);
		for (let attempt = 0; attempt < 2; attempt++) {
			assert.deepEqual(
				(await list()).map((file) => pathModule.basename(file.path)),
				["kept.md"],
			);
		}
		assert.equal(deletedStats, 0, "a delete refreshes directory names before statting files");
	} finally {
		stats.mock.restore();
		syncBuiltinESMExports();
	}
});
