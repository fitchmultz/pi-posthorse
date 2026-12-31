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

await test("persisted compactions distinguish native, automatic, manual rollover, and reset windows", () => {
	for (const [reason, kind, window, ancestry] of [
		[undefined, "native", false, false],
		["threshold", "automatic", true, true],
		["overflow", "automatic", true, true],
		["rollover", "rollover", true, true],
		["explicit", "explicit", true, false],
		["schedule", "posthorse", true, false],
	] as const) {
		const entry = {
			type: "compaction",
			summary: automaticSummary,
			details: reason === undefined ? undefined : { posthorse: 1, reason },
		};
		assert.deepEqual(
			classifyBoundary(entry),
			{
				kind,
				window,
				chainsAncestry: ancestry,
				freshGuidance: true,
			},
			kind,
		);
		assert.equal(chainsAncestry({ ...entry, summary: "Foreign handoff" }), false);
		assert.equal(startsFreshGuidanceEpoch({ ...entry, providerSummary: { block: {} } }), false);
	}
	const message = { type: "message" };
	assert.equal(classifyBoundary(message), undefined);
	assert.equal(isWindow(message), false);
	assert.equal(chainsAncestry(), false);
	assert.equal(startsFreshGuidanceEpoch(message), false);
});

await test("only an object provider block carries forward the guidance epoch", () => {
	assert.equal(hasProviderSummaryBlock({ block: { text: "summary" } }), true);
	for (const invalid of [undefined, null, {}, { block: null }, { block: "text" }]) {
		assert.equal(hasProviderSummaryBlock(invalid), false);
	}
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
});

await test("rapid automatic rollover counts only completed visible assistant turns since the latest compaction", () => {
	const automatic = {
		type: "compaction",
		summary: automaticSummary,
		details: { posthorse: 1, reason: "threshold" },
	};
	const completed = Array.from({ length: 20 }, (_, index) => ({
		type: "message",
		id: `assistant-${index}`,
		message: { role: "assistant", stopReason: "stop" },
	}));
	const [first] = completed;
	assert.ok(first);
	for (const message of [
		{ role: "assistant", stopReason: "error" },
		{ role: "assistant", stopReason: "aborted" },
		{ ...first.message, excludeFromContext: true },
	]) {
		assert.equal(
			rapidAutomaticRollover([automatic, { ...first, message }, ...completed.slice(1)]),
			true,
		);
	}
	const branch = [automatic, ...completed];
	const omit = { type: "context_edit", targetId: first.id, replacement: null };
	assert.equal(rapidAutomaticRollover(branch), false);
	assert.equal(rapidAutomaticRollover([...branch, omit]), true);
	assert.equal(
		rapidAutomaticRollover([
			...branch,
			omit,
			{ ...omit, replacement: { content: "restored" } },
		]),
		false,
	);
	assert.equal(
		rapidAutomaticRollover([
			automatic,
			{ ...automatic, details: { posthorse: 1, reason: "rollover" } },
		]),
		false,
	);
});
