import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	parseSessionEntries,
	shouldCompact,
} from "@earendil-works/pi-coding-agent";
import { budgetFor, fitsActiveWindow, pageCapacity } from "../../src/budget.ts";
import { tokenEstimates } from "../../src/host.ts";
import { retentionCosts } from "../../src/retention-cost.ts";
import { executeFixtureTool } from "../harness.ts";
import { boundary, policy, rolloverFixture } from "./rollover-test-helpers.ts";

await test("the rollover line is the first token where Pi compacts", () => {
	const contextWindow = 335_000;
	const settings = { ...policy, reserveTokens: 64_000 };
	const budget = budgetFor({
		getCompactionSettings: () => settings,
		getContextUsage: () => ({ tokens: null, contextWindow, percent: null }),
		getSystemPrompt: () => "",
	});
	assert.equal(budget?.state, "enabled");
	assert.equal(budget.rolloverAt, 271_001);
	assert.equal(shouldCompact(budget.rolloverAt - 1, contextWindow, settings), false);
	assert.equal(shouldCompact(budget.rolloverAt, contextWindow, settings), true);
});

function project(rows: readonly Record<string, unknown>[]) {
	const journal = rows
		.map((row, index) =>
			JSON.stringify({
				...row,
				parentId: rows[index - 1]?.["id"] ?? null,
				timestamp: "2026-12-25T10:00:00Z",
			}),
		)
		.join("\n");
	return buildSessionProjection(
		parseSessionEntries(journal).filter((entry) => entry.type !== "session"),
	).entries;
}

function assistant(usage: Readonly<Record<string, unknown>>) {
	const reply = fauxAssistantMessage("Done.");
	return {
		...reply,
		provider: "google",
		model: "gemini",
		usage: {
			...reply.usage,
			...usage,
			totalTokens:
				Number(usage["input"] ?? 0) +
				Number(usage["cacheRead"] ?? 0) +
				Number(usage["cacheWrite"] ?? 0),
		},
	};
}

await test("retention costs count system entries and compaction checkpoint messages", () => {
	const entries = project([
		{
			type: "compaction",
			id: "cp",
			summary: "Checkpoint summary ".repeat(20),
			firstKeptEntryId: null,
		},
		{
			type: "message",
			id: "sys",
			message: { role: "system", content: "System guidance ".repeat(20) },
		},
		{ type: "message", id: "user", message: { role: "user", content: "hello" } },
	]);
	const costs = retentionCosts(entries, undefined);
	const byId = (id: string) => costs.find((cost) => cost.entry.sourceEntry.id === id);
	assert.ok((byId("cp")?.content ?? 0) > 0);
	assert.ok((byId("sys")?.content ?? 0) > 0);
});

await test("zero-baseline media uses measured modality instead of unattributed prompt growth", () => {
	const clip = {
		type: "video",
		mimeType: "video/mp4",
		source: { kind: "file", path: "/clip.mp4", size: 1024, mtimeMs: 1 },
	};
	const costsFor = (usage: Readonly<Record<string, unknown>>) =>
		retentionCosts(
			project([
				{ type: "message", id: "video", message: { role: "user", content: [clip] } },
				{ type: "message", id: "reply", message: assistant(usage) },
			]),
			undefined,
		).find((cost) => cost.media)?.content ?? 0;
	if (tokenEstimates.computeEntryTokenWeights === undefined) {
		const unmeasured = costsFor({ input: 500_000, cacheRead: 0, cacheWrite: 0 });
		assert.ok(unmeasured < 10_000);
	}
	const measured = costsFor({
		input: 500_000,
		cacheRead: 0,
		cacheWrite: 0,
		inputTokensByModality: { video: 5_000 },
	});
	assert.equal(measured, 5_000);
});

await test("invalid native budgets leave page capacity bounded when the window is still known", async (t) => {
	const f = await rolloverFixture(t);
	for (const [contextWindow, reserveTokens, knownWindow] of [
		[NaN, 16_384, false],
		[Infinity, 16_384, false],
		[0, 16_384, false],
		[-100, 16_384, false],
		[100_000, NaN, true],
		[100_000, -1, true],
	] as const) {
		const context = {
			...f.context,
			getCompactionSettings: () => ({ ...policy, reserveTokens }),
			getContextUsage: () => ({ tokens: 50_000, contextWindow, percent: 50 }),
		};
		assert.equal(budgetFor(context), undefined);
		const capacity = pageCapacity(context, () => 0);
		if (knownWindow) {
			assert.ok(capacity <= 50_000);
		} else {
			assert.equal(capacity, Infinity);
		}
		await f.turn(boundary(f), context);
		assert.equal(f.sent.length, 0);
	}
});

await test("non-finite usage falls back to fresh capacity without poisoning later notes reads", async (t) => {
	const f = await rolloverFixture(t);
	await executeFixtureTool(
		f.extension,
		"notes",
		{ op: "write", path: "big.md", content: "a".repeat(6_000) },
		f.context,
	);
	for (const tokens of [2_000, NaN, Infinity, 3_000]) {
		const context = {
			...f.context,
			getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: NaN }),
		};
		assert.ok(Number.isFinite(pageCapacity(context, () => 0)));
		assert.equal(fitsActiveWindow(context, 0, 0, "next"), true);
		const result = await executeFixtureTool(
			f.extension,
			"notes",
			{ op: "read", path: "big.md" },
			context,
		);
		assert.equal(result.details?.kind, "note-read");
		assert.equal(result.details.end, 6_000, `usage: ${String(tokens)}`);
	}
});
