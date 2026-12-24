import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageLike } from "../../src/contracts.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";

function entry(id: string, message: MessageLike) {
	return { type: "message", id, message };
}

const directive = "Keep the report private until I approve it.";
const digest = "Working digest (non-authoritative): verify the draft.";
const entries = [
	entry("write-call", {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "write",
				name: "notes",
				arguments: { op: "write", path: "task.md", content: "Review the draft." },
			},
		],
	}),
	entry("receipt", {
		role: "toolResult",
		toolName: "notes",
		toolCallId: "write",
		isError: false,
		content: "Wrote /workspace/.pi/notes/task.md",
	}),
	entry("question", { role: "assistant", stopReason: "stop", content: "May I publish?" }),
	entry("owner", { role: "user", content: directive }),
];
const projected = entries.map((sourceEntry) => ({ sourceEntry, messages: [sourceEntry.message] }));
const options = {
	ownerQuestionRegistered: false,
	// Fill the working-set reserve so the baseline can also serve as an exact-fit budget.
	fileOps: { read: Array.from({ length: 50 }, (_, i) => `/workspace/file-${i}.ts`) },
};
const maxChars = 4_000;

await test("absent and empty working digests leave recovery byte-for-byte unchanged", () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	for (const value of [undefined, "", " \n "]) {
		const recovery = buildAutoRecovery(entries, projected, maxChars, {
			...options,
			workingDigest: () => value,
		});
		assert.deepEqual(recovery, baseline);
	}
});

await test("the working digest gets only the slack after owner inputs, files and history", () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	assert.ok(baseline.handoff.includes(directive));
	assert.match(baseline.handoff, /Working set \([\s\S]+history read id question$/u);
	const { handoff } = buildAutoRecovery(entries, projected, maxChars, {
		...options,
		workingDigest(limit) {
			assert.equal(limit, maxChars - baseline.handoff.length - 2);
			return `\n${digest.padEnd(limit, ".")}\n`;
		},
	});
	assert.ok(handoff.startsWith(`${baseline.handoff}\n\n${digest}`));
	assert.equal(handoff.length, maxChars);
});

await test("an exact fit preserves the owner input and note without requesting a digest", () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	const limit = baseline.handoff.length;
	const recovery = buildAutoRecovery(entries, projected, limit, {
		...options,
		workingDigest: () => assert.fail("no slack remains"),
	});
	assert.equal(recovery.primaryNotePath, "/workspace/.pi/notes/task.md");
	assert.ok(recovery.handoff.includes(directive));
	assert.deepEqual(recovery, baseline);
	assert.equal(recovery.handoff.length, limit);
});

await test("an oversized working digest is discarded without changing recovery", () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	const recovery = buildAutoRecovery(entries, projected, maxChars, {
		...options,
		workingDigest: (limit) => "x".repeat(limit + 1),
	});
	assert.deepEqual(recovery, baseline);
	assert.ok(recovery.handoff.length <= maxChars);
});

await test("a working digest never shortens growing index previews", () => {
	const branch = [
		entry("initial", { role: "user", content: "Review the draft." }),
		entry("middle", { role: "user", content: `Check ${"x".repeat(6_000)} references.` }),
		...entries,
	];
	const projection = branch.map((sourceEntry) => ({
		sourceEntry,
		messages: [sourceEntry.message],
	}));
	const baseline = buildAutoRecovery(branch, projection, maxChars, options);
	assert.match(baseline.handoff, /entry middle\] Check x{120,}/u);
	assert.equal(baseline.handoff.length, maxChars);
	const recovery = buildAutoRecovery(branch, projection, maxChars, {
		...options,
		workingDigest: () => assert.fail("the index preview gets all remaining space"),
	});
	assert.deepEqual(recovery, baseline);

	const room = 10_000;
	const full = buildAutoRecovery(branch, projection, room, options);
	const { handoff } = buildAutoRecovery(branch, projection, room, {
		...options,
		workingDigest(limit) {
			assert.equal(limit, room - full.handoff.length - 2);
			return digest;
		},
	});
	assert.equal(handoff, `${full.handoff}\n\n${digest}`);
	assert.ok(handoff.length <= room);
});
