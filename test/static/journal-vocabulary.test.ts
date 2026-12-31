import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyBoundary } from "../../src/boundary.ts";
import {
	BOUNDARY_TYPE,
	REMINDER_TYPE,
	RESET_DEFERRED_TYPE,
	RETAINED_TAIL_TYPE,
	noteAppendReceipt,
	noteReadHeader,
	noteWriteReceipt,
	notesDirectoryHeader,
	posthorseDetails,
} from "../../src/core-contracts.ts";
import { extractNotesResultTarget, notesDirectoryOf } from "../../src/recovery-note-touches.ts";
import { journalRetainedIds } from "../../src/retained-tail.ts";

await test("notes format the persisted receipt and directory markers consumed by recovery", () => {
	const path = "/workspace/notes with spaces/ü/state.md";
	for (const [format, line, kind] of [
		[noteWriteReceipt, `Wrote ${path}`, "full-write"],
		[noteAppendReceipt, `Appended to ${path}`, "partial-write"],
		[noteReadHeader, `File: ${path}\n`, "read"],
	] as const) {
		assert.equal(format(path), line);
		assert.deepEqual(extractNotesResultTarget(`preamble\n${line}\ntrailing`), {
			kind,
			rawPath: path,
		});
	}
	const dir = "/workspace/notes with spaces";
	assert.equal(notesDirectoryHeader(dir), `Notes directory: ${dir}\n`);
	assert.equal(notesDirectoryOf(`Notes directory: ${dir}`), dir);
	assert.equal(notesDirectoryOf("No notes yet."), undefined);
});

await test("receipt parsing keeps precedence and ignores prose or missing paths", () => {
	for (const malformed of ["prefix Wrote /notes/a.md", "Wrote", "Appended to \r\n", "File:"]) {
		assert.equal(extractNotesResultTarget(malformed), undefined, JSON.stringify(malformed));
	}
	const read = "File: /notes/a.md";
	const append = "Appended to /notes/c.md";
	assert.deepEqual(extractNotesResultTarget([read, "Wrote /notes/b.md", append].join("\n")), {
		kind: "full-write",
		rawPath: "/notes/b.md",
	});
	assert.deepEqual(extractNotesResultTarget([read, append].join("\n")), {
		kind: "partial-write",
		rawPath: "/notes/c.md",
	});
	assert.deepEqual(extractNotesResultTarget("File: subdir/state.md"), {
		kind: "read",
		rawPath: "subdir/state.md",
	});
});

await test("existing journals keep their custom entry and compaction markers", () => {
	assert.equal(BOUNDARY_TYPE, "posthorse-boundary");
	assert.equal(RESET_DEFERRED_TYPE, "posthorse-reset-deferred");
	assert.equal(RETAINED_TAIL_TYPE, "posthorse-retained-tail");
	assert.equal(REMINDER_TYPE, "posthorse-reminder");
	assert.deepEqual(posthorseDetails("threshold"), { posthorse: 1, reason: "threshold" });
	assert.equal(
		classifyBoundary({
			type: "compaction",
			details: { posthorse: 2, reason: "threshold" },
		})?.kind,
		"native",
	);
});

await test("an inert journal marker is retained by an actual compaction, but never establishes its own tail", () => {
	const marker = { type: "custom", id: "marker", customType: "posthorse-boundary", data: {} };
	const entries = [{ type: "message", id: "kept" }, marker];
	assert.equal(classifyBoundary(marker), undefined);
	assert.equal(journalRetainedIds(entries), undefined);
	assert.deepEqual(
		journalRetainedIds([
			...entries,
			{ type: "compaction", id: "boundary", firstKeptEntryId: "kept" },
			{ type: "message", id: "after" },
		]),
		new Set(["kept", "marker"]),
	);
});
