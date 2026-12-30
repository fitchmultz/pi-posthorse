import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO_HANDOFF_PREFIX } from "../../src/core-contracts.ts";
import {
	activeBoundaryIndex,
	chainsAncestry,
	classifyBoundary,
	contextStart,
	contextStartBefore,
	hasProviderSummaryBlock,
	isWindow,
	rapidAutomaticRollover,
	startsFreshGuidanceEpoch,
} from "../../src/boundary.ts";

const automaticSummary = `${AUTO_HANDOFF_PREFIX}\nRecovered inputs.`;
const block = { providerSummary: { block: { text: "one line" } } };

await test("a native compaction is not a Posthorse window but starts a guidance epoch", () => {
	const plain = classifyBoundary({ type: "compaction", id: "c1", summary: "Native summary" });
	assert.deepEqual(plain, {
		kind: "native",
		window: false,
		chainsAncestry: false,
		freshGuidance: true,
	});
	assert.equal(isWindow({ type: "compaction", id: "c1" }), false);
	const blocked = classifyBoundary({
		type: "compaction",
		id: "c2",
		summary: "Native summary",
		...block,
	});
	assert.equal(blocked?.freshGuidance, false);
});

await test("automatic, explicit, and unrecognized Posthorse compactions stay distinct", () => {
	const automatic = classifyBoundary({
		type: "compaction",
		id: "c1",
		summary: automaticSummary,
		details: { posthorse: 1, reason: "threshold" },
	});
	assert.deepEqual(automatic, {
		kind: "automatic",
		window: true,
		chainsAncestry: true,
		freshGuidance: true,
	});
	const unmarked = classifyBoundary({
		type: "compaction",
		id: "c2",
		summary: "Handoff",
		details: { posthorse: 1, reason: "threshold" },
	});
	assert.equal(unmarked?.chainsAncestry, false);
	assert.deepEqual(
		classifyBoundary({
			type: "compaction",
			id: "c3",
			summary: automaticSummary,
			details: { posthorse: 1, reason: "explicit" },
		}),
		{ kind: "explicit", window: true, chainsAncestry: false, freshGuidance: true },
	);
	assert.deepEqual(
		classifyBoundary({
			type: "compaction",
			id: "c4",
			summary: "Future reason",
			details: { posthorse: 1, reason: "schedule" },
		}),
		{ kind: "posthorse", window: true, chainsAncestry: false, freshGuidance: true },
	);
});

await test("manual rollover chains recovery and refreshes guidance without counting as rapid automatic rollover", () => {
	const manual = {
		type: "compaction",
		summary: automaticSummary,
		details: { posthorse: 1, reason: "rollover" },
	};
	assert.deepEqual(classifyBoundary(manual), {
		kind: "rollover",
		window: true,
		chainsAncestry: true,
		freshGuidance: true,
	});
	assert.equal(chainsAncestry({ ...manual, summary: "Foreign handoff" }), false);
	assert.equal(startsFreshGuidanceEpoch({ ...manual, ...block }), false);
	for (const reason of ["threshold", "overflow"]) {
		const automatic = { ...manual, details: { posthorse: 1, reason } };
		assert.equal(rapidAutomaticRollover([automatic]), true);
		assert.equal(rapidAutomaticRollover([automatic, manual]), false);
	}
});

await test("ordinary entries are not boundaries", () => {
	const message = { type: "message", id: "m1" };
	assert.equal(classifyBoundary(message), undefined);
	assert.equal(classifyBoundary(), undefined);
	assert.equal(isWindow(message), false);
	assert.equal(chainsAncestry(), false);
	assert.equal(startsFreshGuidanceEpoch(message), false);
});

await test("the applied boundary is the compaction with a visible tail", () => {
	const message = { type: "message", id: "m1" };
	const empty = { type: "compaction", id: "c1" };
	const applied = { type: "compaction", id: "c2" };
	assert.equal(
		activeBoundaryIndex([
			{ sourceEntry: message, messages: [{ role: "user" }] },
			{ sourceEntry: empty, messages: [] },
			{ sourceEntry: applied, messages: [{ role: "assistant" }] },
		]),
		2,
	);
	assert.equal(activeBoundaryIndex([{ sourceEntry: message, messages: [] }]), -1);
});

await test("the active window starts after its boundary or at its retained tail", () => {
	const entries = [
		{ type: "message", id: "m1" },
		{ type: "message", id: "m2" },
		{ type: "compaction", id: "c1", firstKeptEntryId: "m2" },
		{ type: "message", id: "m3" },
	];
	assert.deepEqual(contextStart(entries), { start: 1, boundary: entries[2] });
	assert.equal(contextStart([{ type: "message", id: "m1" }]).start, 0);
	const reset = [
		{ type: "message", id: "m1" },
		{ type: "compaction", id: "c2", firstKeptEntryId: null },
	];
	assert.deepEqual(contextStart(reset), { start: 2, boundary: reset[1] });
});

await test("malformed firstKeptEntryId pointing at itself or later entries cannot skip post-boundary entries", () => {
	for (const firstKeptEntryId of ["c1", "m3"]) {
		const entries = [
			{ type: "message", id: "m1" },
			{ type: "compaction", id: "c1", firstKeptEntryId },
			{ type: "message", id: "m2" },
			{ type: "message", id: "m3" },
		];
		const indexById = new Map(entries.map((entry, index) => [entry.id, index]));
		assert.deepEqual(contextStart(entries), { start: 2, boundary: entries[1] });
		assert.deepEqual(contextStartBefore(entries, entries.length, indexById), {
			start: 2,
			boundaryIndex: 1,
			boundary: entries[1],
		});
	}
	assert.equal(hasProviderSummaryBlock({ block: { text: "ok" } }), true);
	for (const invalid of [undefined, null, {}, { block: null }, { block: "text" }]) {
		assert.equal(hasProviderSummaryBlock(invalid), false);
	}
});

await test("rapidAutomaticRollover counts only completed visible assistant turns", () => {
	const automatic = {
		type: "compaction",
		id: "c1",
		summary: automaticSummary,
		details: { posthorse: 1, reason: "threshold" },
	};
	const failedTurns = (stopReason: "error" | "aborted") =>
		Array.from({ length: 20 }, (_, index) => ({
			type: "message",
			id: `${stopReason}-${index}`,
			message: { role: "assistant", stopReason },
		}));
	assert.equal(rapidAutomaticRollover([automatic, ...failedTurns("error")]), true);
	assert.equal(rapidAutomaticRollover([automatic, ...failedTurns("aborted")]), true);

	const excludedTurns = Array.from({ length: 20 }, (_, index) => ({
		type: "message",
		id: `excluded-${index}`,
		message: { role: "assistant", stopReason: "stop", excludeFromContext: true },
	}));
	assert.equal(rapidAutomaticRollover([automatic, ...excludedTurns]), true);

	const completedTurns = Array.from({ length: 20 }, (_, index) => ({
		type: "message",
		id: `a-${index}`,
		message: { role: "assistant", stopReason: "stop" },
	}));
	assert.equal(rapidAutomaticRollover([automatic, ...completedTurns]), false);

	// Omitting one or more assistant entries via context_edit drops the visible count below 20.
	const omissions = completedTurns.map((entry, index) => ({
		type: "context_edit",
		id: `omit-${index}`,
		targetId: entry.id,
		replacement: null,
	}));
	assert.equal(rapidAutomaticRollover([automatic, ...completedTurns, ...omissions]), true);

	// A later context_edit replacement supersedes an earlier omission for the same target.
	const restorations = completedTurns.map((entry, index) => ({
		type: "context_edit",
		id: `restore-${index}`,
		targetId: entry.id,
		replacement: { content: "restored" },
	}));
	assert.equal(
		rapidAutomaticRollover([automatic, ...completedTurns, ...omissions, ...restorations]),
		false,
	);
});
