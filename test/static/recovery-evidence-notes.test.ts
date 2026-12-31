import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_HANDOFF_CHARS,
	posthorseDetails,
	type EntryLike,
} from "../../src/core-contracts.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { message, operation, project } from "./recovery-working-set-fixture.ts";

const root = "/workspace/.pi/notes";

function write(id: string, path: string, content = "state") {
	return operation(
		id,
		"notes",
		{ op: "write", path, content },
		{ content: `Wrote ${root}/${path}` },
	);
}

function nestedNote(id: string, path: string, op: "read" | "write") {
	return message(id, {
		role: "toolResult",
		toolName: "codemode",
		toolCallId: id,
		nestedCalls: {
			calls: [
				{
					name: "notes",
					status: "ok",
					arguments: op === "read" ? { op, path } : { op, path, content: "nested" },
					result:
						op === "read"
							? `File: ${root}/${path}\nprior context`
							: `Wrote ${root}/${path}`,
				},
			],
		},
	});
}

function latestNote(
	branch: readonly EntryLike[],
	retained: readonly string[] = [],
	omitted?: string,
) {
	const visible = omitted === undefined ? branch : branch.filter(({ id }) => id !== omitted);
	return buildAutoRecovery(branch, project(visible), MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(retained),
	}).handoff;
}

await test("note recovery drops pre-reset, cleared, projected-out, failed, and preview-only writes", () => {
	const [call, result] = write("hidden", "redacted.md");
	const reset = { type: "compaction", id: "reset", details: posthorseDetails("explicit") };
	const edit = (path: string) => [
		{ path: `${root}/${path}`, edits: [{ oldText: "x", newText: "y" }] },
	];
	const branch: EntryLike[] = [
		...write("before", "obsolete.md"),
		reset,
		nestedNote("read", "reference.md", "read"),
		...write("scratch", "scratch.md"),
		...write("clear", "scratch.md", ""),
		call,
		result,
		{ type: "context_edit", targetId: result.id, replacement: null },
		...operation(
			"failure",
			"replace_text",
			{ files: edit("failed.md") },
			{ isError: true, content: "Anchor not found" },
		),
		...operation(
			"preview",
			"replace_text",
			{ preview: true, files: edit("preview.md") },
			{ details: { preview: true } },
		),
		...write("checkpoint", "task.md"),
	];
	const handoff = latestNote(branch, [], result.id);
	assert.match(handoff, /Active note \(written\): task\.md/u);
	assert.match(handoff, /Referenced note \(read\): reference\.md/u);
	assert.doesNotMatch(
		handoff,
		/^- (?:Active|Referenced) note.*(?:obsolete|scratch|redacted|failed|preview)\.md/mu,
	);
});

await test("the newest visible full write, partial edit, or verified effect determines whether to reread", () => {
	const first = write("first", "task.md");
	const partial = operation(
		"partial",
		"replace_text",
		{
			files: [{ path: `${root}/task.md`, edits: [{ oldText: "state", newText: "edited" }] }],
		},
		{ content: "Updated 1 file" },
	);
	const replacement = write("replacement", "task.md", "new state");
	const observed = nestedNote("observed", "task.md", "write");
	const branch = [...first, ...partial];
	const kept = (entries: typeof branch) => entries.map(({ id }) => id);
	for (const [entries, retained, expected] of [
		[branch, kept(partial), /only partial edits.*entry partial-call.*read full note now/u],
		[
			branch,
			kept(branch),
			/latest full write.*entry first-call, updated at entry partial-call/u,
		],
		[
			[...branch, ...replacement, observed],
			kept([...branch, ...replacement, observed]),
			/verified effect at entry observed.*read this note now/u,
		],
		[
			[...branch, observed, ...replacement],
			kept([...branch, observed, ...replacement]),
			/latest full write.*entry replacement-call\]/u,
		],
	] as const) {
		assert.match(latestNote(entries, retained), expected);
	}
});

await test("a current task note supersedes an older checkpoint only when recovery can point to it", () => {
	const reset = {
		type: "compaction",
		id: "reset",
		summary: `OLD_HEAD ${"h".repeat(3_000)} OLD_TAIL`,
		firstKeptEntryId: null,
		details: posthorseDetails("explicit"),
	};
	const automatic = {
		type: "compaction",
		id: "automatic",
		summary: AUTO_HANDOFF_PREFIX,
		firstKeptEntryId: null,
		details: posthorseDetails("threshold"),
	};
	const ownerText = `OWNER_HEAD ${"o".repeat(3_000)} OWNER_TAIL`;
	const owner = message("owner", { role: "user", content: ownerText });
	const note = write("write", "task.md");
	const read = operation(
		"read",
		"notes",
		{ op: "read", path: "task.md" },
		{ content: `File: ${root}/task.md\nstate` },
	);
	const recordFor = (entries: readonly EntryLike[], limit = 6_000) =>
		buildAutoRecovery([...entries, automatic, owner], project([owner]), limit, {
			ownerQuestionRegistered: false,
		}).handoff;
	const checkpoint = /\[older checkpoint; possibly stale \| context-window entry reset\]/u;
	const pointer = /Earlier automatic records skipped.*automatic$/u;
	const active = /Active note \(written\): task\.md.*entry write-call/u;

	const roomy = recordFor([reset, ...note]);
	assert.match(roomy, active);
	assert.ok(roomy.includes(ownerText));
	assert.match(roomy, pointer);
	assert.doesNotMatch(roomy, /older checkpoint|OLD_HEAD/u);

	for (const [limit, expected, absent] of [
		[1_000, checkpoint, active],
		[1_500, active, checkpoint],
	] as const) {
		const bounded = recordFor([reset, ...note], limit);
		assert.ok(bounded.length <= limit);
		assert.match(bounded, expected);
		assert.doesNotMatch(bounded, absent);
		assert.match(bounded, /entry owner\]\nOWNER_HEAD[\s\S]*OWNER_TAIL/u);
		assert.match(bounded, pointer);
	}
	const crowded = recordFor(
		[reset, message("correction", { role: "user", content: "Do not deploy yet." }), ...note],
		1_500,
	);
	assert.match(crowded, active);
	assert.match(crowded, /entry owner\]\nOWNER_HEAD[\s\S]*OWNER_TAIL/u);
	assert.doesNotMatch(crowded, checkpoint);

	for (const [label, entries] of [
		["no note", [reset]],
		["only read", [reset, ...read]],
		["written before reset", [...note, reset]],
		["cleared", [reset, ...note, ...write("clear", "task.md", "")]],
	] as const) {
		const kept = recordFor(entries);
		assert.match(kept, checkpoint, label);
		assert.match(kept, /OLD_HEAD[\s\S]*middle omitted[\s\S]*OLD_TAIL/u, label);
		assert.doesNotMatch(kept, active, label);
	}

	const longNote = `${"n".repeat(400)}.md`;
	const named = recordFor([reset, ...read, ...write("long", longNote)]);
	assert.doesNotMatch(named, /older checkpoint|OLD_HEAD|Active note/u);
	assert.match(named, /Referenced note \(read\): task\.md.*entry read-call/u);
	assert.ok(
		named.includes(`Read ${longNote} (notes read or read on its path) before continuing`),
	);
});

await test("secondary notes preserve provenance without directing work away from the primary note", () => {
	const edit = (id: string, path: string) =>
		operation(id, "edit", { path, oldText: "old", newText: "new" }, { content: "Edited" });
	const rollover = {
		type: "compaction",
		id: "automatic",
		summary: AUTO_HANDOFF_PREFIX,
		firstKeptEntryId: null,
		details: posthorseDetails("threshold"),
	};
	const tail = message("tail", { role: "user", content: "Continue." });
	const history = [
		...write("earlier", "own.md"),
		...edit("cross-scope", "/other/.pi/notes/cross.md"),
		rollover,
		...write("secondary", "secondary.md"),
		...write("primary", "primary.md"),
		tail,
	];
	for (const [retained, where] of [
		[[], /compacted at entry secondary-call/u],
		[[tail.id], /compacted before entry tail/u],
	] as const) {
		const handoff = latestNote(history, retained);
		assert.match(handoff, /Active note \(written\): primary\.md.*read this note now/u);
		assert.match(
			handoff,
			/Active note \(written\): secondary\.md.*read only if still relevant/u,
		);
		assert.match(handoff, where);
		assert.match(
			handoff,
			/Earlier note \(written\): own\.md.*entry earlier-call.*read only if still relevant/u,
		);
		assert.match(
			handoff,
			/Earlier note \(written\): \/other\/\.pi\/notes\/cross\.md.*entry cross-scope-call.*read on its path only if still relevant/u,
		);
		assert.match(handoff, /^Read primary\.md .*before continuing/mu);
	}

	const full = write("full", "full.md");
	const partial = edit("partial", `${root}/partial.md`);
	const proof = [
		...full,
		...partial,
		nestedNote("observed", "effect.md", "write"),
		...write("top", "primary.md"),
	];
	const handoff = latestNote(
		proof,
		[...full, ...partial].map(({ id }) => id),
	);
	for (const expected of [
		/primary\.md.*read this note now/u,
		/full\.md.*latest full write.*entry full-call/u,
		/partial\.md.*entry partial-call.*read full note only if still relevant/u,
		/effect\.md.*verified effect at entry observed.*read only if still relevant/u,
	]) {
		assert.match(handoff, expected);
	}
});
