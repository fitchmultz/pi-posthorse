import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	parseSessionEntries,
	shouldCompact,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetFor, fitsActiveWindow, pageCapacity } from "../../src/budget.ts";
import { tokenEstimates } from "../../src/host.ts";
import { retentionCosts } from "../../src/retention-cost.ts";
import { run, setup, turnEnd } from "../posthorse-helpers.ts";

const WINDOW = 335_000;
const scenarios = [
	{ reserve: 64_000, usable: 271_000, line: 271_001 },
	{ reserve: 32_000, usable: 303_000, line: 303_001 },
	{ reserve: 24_000, usable: 311_000, line: 311_001 },
] as const;

for (const scenario of scenarios) {
	await test(`reserve scenario ${scenario.reserve} agrees with the native threshold`, () => {
		const settings = {
			enabled: true,
			reserveTokens: scenario.reserve,
			keepRecentTokens: 20_000,
		};
		const budget = budgetFor({
			getCompactionSettings: () => settings,
			getContextUsage: () => ({ tokens: null, contextWindow: WINDOW, percent: null }),
			getSystemPrompt: () => "Synthetic reserve arithmetic",
		});
		assert.equal(budget?.state, "enabled");
		assert.equal(budget.usable, scenario.usable);
		assert.equal(budget.rolloverAt, scenario.line);
		assert.equal(shouldCompact(scenario.usable, WINDOW, settings), false);
		assert.equal(shouldCompact(scenario.line, WINDOW, settings), true);
	});
}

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

await test("non-finite or non-positive budgets degrade cleanly across budgetFor, pageCapacity, and reminders", async () => {
	const cases = [
		{ contextWindow: NaN, reserveTokens: 16_384 },
		{ contextWindow: Infinity, reserveTokens: 16_384 },
		{ contextWindow: -Infinity, reserveTokens: 16_384 },
		{ contextWindow: 0, reserveTokens: 16_384 },
		{ contextWindow: -100, reserveTokens: 16_384 },
		{ contextWindow: 100_000, reserveTokens: NaN },
		{ contextWindow: 100_000, reserveTokens: Infinity },
		{ contextWindow: 100_000, reserveTokens: -1 },
	];
	const { handlers, messages, context } = await setup();
	for (const { contextWindow, reserveTokens } of cases) {
		const policy = {
			getCompactionSettings: () => ({ enabled: true, reserveTokens }),
			getContextUsage: () => ({ tokens: 50_000, contextWindow, percent: 50 }),
			getSystemPrompt: () => "Synthetic policy",
		};
		assert.equal(budgetFor(policy), undefined);
		const capacity = pageCapacity(policy, () => 0);
		if (Number.isFinite(contextWindow) && contextWindow > 0) {
			assert.ok(
				Number.isFinite(capacity) && capacity <= contextWindow - 50_000,
				`expected pageCapacity bounded by contextWindow - tokens, got ${capacity}`,
			);
		} else {
			assert.equal(capacity, Infinity);
		}
		turnEnd(handlers, {
			...context,
			getCompactionSettings: policy.getCompactionSettings,
			getContextUsage: policy.getContextUsage,
		});
		assert.equal(messages.length, 0);
	}

	// Non-finite usage.tokens must fall back to fresh-window capacity rather than returning NaN
	// or poisoning subsequent PageReservations reads through policySnapshot.
	for (const tokens of [NaN, Infinity, -Infinity]) {
		const rawPolicy = {
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
			getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: NaN }),
			getSystemPrompt: () => "Synthetic policy",
		};
		assert.ok(Number.isFinite(pageCapacity(rawPolicy, () => 0)));
		assert.equal(fitsActiveWindow(rawPolicy, 0, 0, "next"), true);
	}

	const dir = mkdtempSync(join(tmpdir(), "posthorse-nonfinite-pages-"));
	try {
		const { tools, context: base } = await setup();
		const noteCtx = { ...base, cwd: dir };
		await run(
			tools,
			"notes",
			{ op: "write", path: "big.md", content: "a".repeat(6_000) },
			noteCtx,
		);
		for (const tokens of [2_000, NaN, 3_000]) {
			const res = await run(
				tools,
				"notes",
				{ op: "read", path: "big.md" },
				{
					...noteCtx,
					getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: 2 }),
				},
			);
			assert.equal(res.details?.kind, "note-read");
			assert.equal(
				res.details.end,
				6_000,
				`expected full 6,000-char read for tokens=${String(tokens)}`,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
