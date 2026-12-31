import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { MAX_HANDOFF_CHARS, type EntryLike } from "../../src/core-contracts.ts";
import { workingSet } from "../../src/recovery-working-set.ts";
import { cwd, handoff, indexLines, operation, reply } from "./recovery-working-set-fixture.ts";

await test("ranged receipts cannot hide separate JSON reads on the same file", () => {
	const path = join(cwd, "state.json");
	const entries = [
		...operation("json", "read", { path, json: { path: "/rows" } }, { content: "[]" }),
		...operation("different-lines", "read", { path, offset: 8 }, { content: "other line" }),
		...operation("visible", "read", { path, limit: 1 }, { content: "first line" }),
	].map((entry) => Object.assign(entry, { cwd, retained: entry.id.startsWith("visible-") }));
	assert.deepEqual(indexLines(workingSet(entries, new Set(), 2_000, { cwd }).index ?? ""), [
		`${path} (read; read L8)`,
	]);
});

await test("working-set ranges count returned lines, not the slot after a final newline", () => {
	const record = handoff([
		...operation("empty", "read", { path: "empty" }, { content: "" }),
		...operation("newline", "read", { path: "newline" }, { content: "\n" }),
		...operation("whole", "read", { path: "whole" }, { content: "🌲\n🌲\n" }),
		...operation("blank", "read", { path: "blank", offset: 4 }, { content: "a\r\n\r\n" }),
		...operation("last", "read", { path: "last", offset: 9, limit: 4 }, { content: "z\n" }),
		...operation(
			"tail",
			"read",
			{ path: "tail", offset: 99 },
			{
				content:
					"[Offset 99 is past the end: the file has 3 lines. Reading from line 2 instead.]\n\nb\nc\n",
			},
		),
		reply("answered"),
	]);
	assert.deepEqual(indexLines(record), [
		`${join(cwd, "tail")} (read L2-3)`,
		`${join(cwd, "last")} (read L9)`,
		`${join(cwd, "blank")} (read L4-5)`,
		`${join(cwd, "whole")} (read L1-2)`,
		`${join(cwd, "newline")} (read L1)`,
		`${join(cwd, "empty")} (read)`,
	]);
});

await test("the working set counts file text, not attachment captions or image omission notices", () => {
	function read(path: string, text: string, ...attachments: unknown[]): EntryLike[] {
		const content = [{ type: "text", text }, ...attachments];
		return operation(path, "read", { path }, { content });
	}
	const omitted = "[Image omitted: could not be converted to a supported inline image format.]";
	const reads = [
		...read("old.bmp", `Read image file [image/bmp]\n${omitted}`),
		...read("broken image.bmp", `Read image file broken image.bmp [image/bmp]\n${omitted}`),
		...read("help.txt", "Read image file [image/png]\nExample text."),
	];
	for (const attachment of [
		{ type: "image", mimeType: "image/png", data: "YQ==" },
		{ type: "audio", mimeType: "audio/wav", data: "YQ==" },
		{ type: "video", mimeType: "video/mp4", data: "YQ==" },
		{ type: "document", mimeType: "application/pdf", filename: "document", data: "YQ==" },
	]) {
		const { type, mimeType } = attachment;
		reads.push(...read(type, `Read ${type} file [${mimeType}]`, attachment));
	}
	assert.deepEqual(indexLines(handoff([...reads, reply("answered")])), [
		`${join(cwd, "document")} (read)`,
		`${join(cwd, "video")} (read)`,
		`${join(cwd, "audio")} (read)`,
		`${join(cwd, "image")} (read)`,
		`${join(cwd, "help.txt")} (read L1-2)`,
		`${join(cwd, "broken image.bmp")} (read)`,
		`${join(cwd, "old.bmp")} (read)`,
	]);
});

await test("only JSON selection suppresses the original file's line ranges", () => {
	const plain = operation(
		"plain",
		"read",
		{ path: "plain.json", json: false, offset: 2 },
		{
			content: "a\nb",
		},
	);
	const selected = operation(
		"select",
		"read",
		{ path: "select.json", json: { path: "/rows" } },
		{
			content: "[\n  4\n]",
		},
	);
	assert.deepEqual(indexLines(handoff([...plain, ...selected, reply("answered")])), [
		`${join(cwd, "select.json")} (read)`,
		`${join(cwd, "plain.json")} (read L2-3)`,
	]);
});

await test("the working set merges actual read ranges and marks confirmed edits", () => {
	const path = join(cwd, "src", "file.ts");
	const entries = [
		...operation("a", "read", { path: "./src/file.ts", limit: 3 }, { content: "a\nb\nc" }),
		...operation(
			"b",
			"read",
			{ path, offset: 3, limit: 20 },
			{
				content: "c\nd\ne\n\n[Showing lines 3-5 of 30. Use offset=6 to continue.]",
				details: { truncation: { outputLines: 3 } },
			},
		),
		...operation(
			"c",
			"read",
			{ path, offset: 6, limit: 2 },
			{
				content: "f\ng\n\n[23 more lines in file. Use offset=8 to continue.]",
			},
		),
		...operation("d", "read", { path, offset: 12 }, { content: "l\nm" }),
		...operation("edit", "edit", { path }),
		...operation("patch", "apply_patch", {
			input: "*** Begin Patch\n*** Add File: patch.ts\n+x\n*** End Patch",
		}),
		...operation("replace", "replace_text", { files: [{ path: "replace.ts" }] }),
		...operation("batch", "write_files", { files: [{ path: "batch.ts", mode: "create" }] }),
		...operation("write", "write", { path: "write.ts" }),
		...operation("failed", "read", { path: "failed.ts" }, { isError: true }),
		...operation("preview", "replace_text", { preview: true, files: [{ path: "preview.ts" }] }),
		...operation(
			"nested",
			"codemode",
			{ code: "Read and edit files" },
			{
				nestedCalls: {
					calls: [
						{
							name: "read",
							status: "ok",
							arguments: { path: "nested-read.ts", offset: 22 },
						},
						{ name: "edit", status: "ok", arguments: { path: "nested-edit.ts" } },
						{
							name: "read",
							status: "unfinished",
							arguments: { path: "unfinished.ts" },
						},
					],
				},
			},
		),
		reply("answered"),
		...operation("tail-overlap", "read", { path, offset: 2 }, { content: "b\nc" }),
		...operation("tail-only", "read", { path: "tail.ts" }, { content: "visible" }),
		...operation("evidence", "read", { path: "evidence.ts" }, { content: "still visible" }),
	];
	const record = handoff(
		entries,
		new Set(["tail-overlap-call", "tail-overlap-result", "tail-only-call", "tail-only-result"]),
	);
	assert.deepEqual(indexLines(record), [
		`${path} (read L1, L4-7, L12-13; edited)`,
		`${join(cwd, "nested-edit.ts")} (edited)`,
		`${join(cwd, "nested-read.ts")} (read)`,
		`${join(cwd, "write.ts")} (edited)`,
		`${join(cwd, "batch.ts")} (edited)`,
		`${join(cwd, "replace.ts")} (edited)`,
		`${join(cwd, "patch.ts")} (edited)`,
	]);
	assert.match(record, /still visible/);
	assert.doesNotMatch(record, /\[result entry (?:tail-only|tail-overlap)-result\]/u);
});

await test("a large working set fits only in spare handoff room without clipping recovery evidence", () => {
	const historical = Array.from({ length: 300 }, (_, index) =>
		operation(`file-${index}`, "read", { path: `file-${index}.ts` }, { content: "line" }),
	).flat();
	const priorities = [
		{
			type: "message",
			id: "owner",
			message: { role: "user", content: "Owner request.".repeat(500) },
		},
		...operation(
			"task-note",
			"notes",
			{ op: "write", path: "task.md", content: "Goal and progress." },
			{
				content: `Wrote ${join(cwd, ".pi", "notes", "task.md")}`,
			},
		),
		...operation(
			"recent",
			"bash",
			{ command: "npm test" },
			{ content: "Recent evidence.".repeat(200) },
		),
	];
	const baseline = handoff(priorities);
	assert.match(baseline, /Task notes in this session:/u);
	const record = handoff([...historical, ...priorities]);
	assert.ok(record.startsWith(`${baseline}\n\nWorking set (`));
	assert.ok(record.length <= MAX_HANDOFF_CHARS);
	const lines = indexLines(record);
	assert.ok(lines.length > 0 && lines.length < 300);
	assert.equal(lines[0], `${join(cwd, "file-299.ts")} (read L1)`);
	const tightBaseline = handoff(priorities, new Set(), 1_100);
	const tight = handoff([...historical, ...priorities], new Set(), 1_100);
	assert.ok(tight.startsWith(tightBaseline));
	assert.ok(tightBaseline.length <= 1_100);
	assert.match(tightBaseline, /entry owner\]\nOwner request\./u);
	assert.match(tight, /entry owner\]\nOwner request\./u);
	assert.ok(tight.length <= 1_100);
	assert.ok(indexLines(tight).length < lines.length);
});
