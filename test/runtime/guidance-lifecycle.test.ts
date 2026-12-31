import assert from "node:assert/strict";
import { test } from "node:test";
import {
	activeGuidanceTools,
	createWindowGuidance,
	registerGuidance,
	WINDOW_GUIDANCE_TYPE,
	type GuidanceRegistry,
} from "../../src/guidance.ts";
import { loadFixture, requireValue } from "../harness.ts";
import { host, piStub, session, type Recorded } from "./guidance-test-fixture.ts";

await test("a request after delivery reuses the window's text and writes nothing", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const first = guidance.plan(journal.ctx, host(100_000)).current;
	assert.equal(recorded.length, 1);
	assert.equal(recorded[0]?.type, WINDOW_GUIDANCE_TYPE);
	// The fork's provider-summary request runs the delivery hook mid-compaction, after the
	// request that reached the rollover threshold already delivered this budget's text. It
	// must reuse that text without another journal write.
	const again = guidance.plan(journal.ctx, host(100_000)).current;
	assert.equal(again, first);
	assert.equal(recorded.length, 1);
});

await test("a summary-block compaction carries the epoch a mid-compaction delivery wrote", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budgetA = host(100_000);
	const budgetB = host(200_000);
	const first = guidance.plan(journal.ctx, budgetA).current;
	assert.equal(recorded.length, 1);
	// The model switched budgets mid-compaction: the provider-summary request delivers new text
	// while the boundary is still uncommitted, so the append lands inside the current epoch.
	const switched = guidance.plan(journal.ctx, budgetB).current;
	assert.equal(recorded.length, 2);
	// The compaction commits with a provider summary block, which keeps the previous guidance
	// epoch: the next window must reuse the exact bytes both budgets already saw.
	journal.append({
		type: "compaction",
		id: "c1",
		summary: "record",
		firstKeptEntryId: null,
		providerSummary: { block: { text: "one line" } },
	});
	assert.equal(guidance.plan(journal.ctx, budgetB).current, switched);
	assert.equal(recorded.length, 2);
	assert.equal(guidance.resolve(journal.ctx, budgetA).current, first);
});

await test("a compaction without a summary block starts a fresh epoch that re-delivers", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budget = host(100_000);
	guidance.plan(journal.ctx, budget);
	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	// The rendered text is deterministic, so the bytes may repeat; the fresh epoch carries no
	// saved record and must deliver again by appending a new window-guidance entry.
	const fresh = guidance.plan(journal.ctx, budget).current;
	assert.equal(recorded.length, 2);
	assert.equal(guidance.resolve(journal.ctx, budget).current, fresh);
});

await test("once an assistant reply locks the leading prompt, budget switches become anchored updates", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budget272k = host(272_000);
	const budget500k = host(500_000);

	journal.append({ type: "message", id: "u1", message: { role: "user", content: "first" } });
	const initial = guidance.plan(journal.ctx, budget272k);
	assert.equal(initial.leading, initial.current);
	assert.deepEqual(initial.updates, []);
	assert.equal(recorded.length, 1);

	journal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply 1", stopReason: "stop" },
	});
	journal.append({ type: "message", id: "u2", message: { role: "user", content: "second" } });
	const switched = guidance.plan(journal.ctx, budget500k);
	assert.equal(
		switched.leading,
		initial.leading,
		"leading guidance stays locked to the first reply",
	);
	assert.notEqual(switched.current, initial.leading);
	assert.equal(switched.updates.length, 1);
	assert.equal(switched.updates[0]?.text, switched.current);
	assert.equal(recorded.length, 2);

	journal.append({
		type: "message",
		id: "a2",
		message: { role: "assistant", content: "reply 2", stopReason: "stop" },
	});
	journal.append({ type: "message", id: "u3", message: { role: "user", content: "third" } });
	const stayed = guidance.plan(journal.ctx, budget500k);
	assert.equal(stayed.leading, initial.leading);
	assert.equal(stayed.current, switched.current);
	assert.deepEqual(stayed.updates, switched.updates);
	assert.equal(recorded.length, 2, "staying on the switched budget writes no new entry");

	const returned = guidance.plan(journal.ctx, budget272k);
	assert.equal(returned.leading, initial.leading);
	assert.equal(returned.current, initial.leading, "switching back reuses the saved budget bytes");
	assert.equal(returned.updates.length, 2);
	assert.equal(returned.updates[0]?.text, switched.current);
	assert.equal(returned.updates[1]?.text, initial.leading);
	assert.equal(recorded.length, 3);

	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	journal.append({ type: "message", id: "u4", message: { role: "user", content: "fresh" } });
	const fresh = guidance.plan(journal.ctx, budget500k);
	assert.equal(fresh.leading, fresh.current);
	assert.deepEqual(fresh.updates, []);
	assert.equal(recorded.length, 4);
});

await test("budget switches without an intervening message collapse at the same anchor", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budgetA = host(100_000);
	const budgetB = host(272_000);
	const budgetC = host(500_000);

	journal.append({ type: "message", id: "u1", message: { role: "user", content: "first" } });
	const initial = guidance.plan(journal.ctx, budgetA);
	journal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply 1", stopReason: "stop" },
	});
	journal.append({ type: "message", id: "u2", message: { role: "user", content: "second" } });
	const firstSwitch = guidance.plan(journal.ctx, budgetB);
	assert.equal(firstSwitch.updates.length, 1);

	const secondSwitch = guidance.plan(journal.ctx, budgetC);
	assert.equal(secondSwitch.leading, initial.leading);
	assert.equal(secondSwitch.updates.length, 1);
	assert.equal(secondSwitch.updates[0]?.text, secondSwitch.current);

	const reverted = guidance.plan(journal.ctx, budgetA);
	assert.equal(reverted.leading, initial.leading);
	assert.deepEqual(reverted.updates, []);
});

await test("deferred rollover tools stay visible when guidance reloads from the journal", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const deferredRegistry: GuidanceRegistry = {
		...piStub(recorded, journal),
		getActiveTools: () => ["notes", "history", "tool_search", "codemode"],
		getAllTools: () => [
			{ name: "notes", exposure: "direct" },
			{ name: "history", exposure: "direct" },
			{ name: "tool_search", exposure: "model-only" },
			{ name: "codemode", exposure: "model-only" },
			{ name: "new_context", exposure: "deferred" },
			{ name: "get_context_remaining", exposure: "deferred" },
		],
	};
	const detected = activeGuidanceTools(deferredRegistry);
	assert.deepEqual(detected, {
		newContext: "deferred",
		getContextRemaining: "deferred",
	});

	const guidance = createWindowGuidance(deferredRegistry);
	const budget = host(335_000);
	const delivered = guidance.plan(journal.ctx, budget).current;
	assert.match(delivered, /new_context \(deferred\) is an optional clean reset\./u);
	assert.match(delivered, /call get_context_remaining \(deferred\)\./u);
	assert.equal(recorded.length, 1);

	const resumed = createWindowGuidance(deferredRegistry);
	assert.equal(
		resumed.resolve(journal.ctx, budget).current,
		delivered,
		"v2 deferred-tool guidance records reload byte-identically",
	);
});

await test("leading is side-effect-free and reflects a fresh epoch's updated guidance", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const first = guidance.plan(journal.ctx, host(100_000)).current;
	assert.equal(recorded.length, 1);
	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	const before = recorded.length;
	const fresh = guidance.leading(journal.ctx, host(200_000));
	assert.equal(recorded.length, before, "leading must not append a guidance record");
	assert.notEqual(fresh, first);
	assert.match(fresh, /rollover line is 183,617 tokens used/u);
	assert.equal(guidance.leading(journal.ctx, host(200_000)), fresh);
	assert.equal(recorded.length, before);
	const planned = guidance.plan(journal.ctx, host(200_000));
	assert.equal(planned.leading, fresh);
	assert.equal(recorded.length, before + 1);
});

await test("a failed first turn leaves leading guidance free to follow a model switch", () => {
	for (const stopReason of ["aborted", "error"]) {
		const journal = session();
		const recorded: Recorded[] = [];
		const guidance = createWindowGuidance(piStub(recorded, journal));
		guidance.plan(journal.ctx, host(100_000));
		journal.append({
			type: "message",
			id: "failed",
			message: { role: "assistant", stopReason },
		});
		const switched = host(200_000);
		const preview = guidance.leading(journal.ctx, switched);
		assert.equal(recorded.length, 1);
		const planned = guidance.plan(journal.ctx, switched);
		assert.match(planned.leading, /capacity: 200,000 tokens/u);
		assert.equal(preview, planned.leading);
		assert.deepEqual(planned.updates, []);
	}
});

await test("system-less requests never journal guidance and failed appends retry cleanly", async () => {
	const journal = session();
	const recorded: Recorded[] = [];
	let failAppend = true;
	const registry: GuidanceRegistry = {
		...piStub(recorded, journal),
		appendEntry(type, data) {
			if (failAppend) {
				throw new Error("disk full");
			}
			recorded.push({ type, data });
			journal.append({
				type: "custom",
				id: `e${journal.entries.length + 1}`,
				customType: type,
				data,
			});
		},
	};
	const guidance = createWindowGuidance(registry);
	const { extension } = await loadFixture((pi) => {
		registerGuidance(pi, () => host(100_000), guidance);
	});
	const contextHandler = requireValue(extension.handlers.get("context_with_system")?.[0]);

	// A request without a system message must return before plan() runs or appends.
	assert.equal(
		await contextHandler(
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			journal.ctx,
		),
		undefined,
	);
	assert.equal(recorded.length, 0);

	// A throwing append must leave memory unpoisoned so the next request retries and persists.
	assert.throws(() => guidance.plan(journal.ctx, host(100_000)), /disk full/u);
	assert.equal(recorded.length, 0);
	failAppend = false;
	const retried = guidance.plan(journal.ctx, host(100_000));
	assert.equal(recorded.length, 1);
	assert.equal(recorded[0]?.type, WINDOW_GUIDANCE_TYPE);
	assert.match(retried.current, /Configured context capacity: 100,000 tokens/u);
});

await test("a fresh guidance window previews default tools before the host activates them", () => {
	const journal = session();
	let toolsActive = false;
	const guidance = createWindowGuidance({
		...piStub([], journal),
		getActiveTools: () => (toolsActive ? ["new_context", "get_context_remaining"] : []),
		getAllTools: () => [{ name: "new_context" }, { name: "get_context_remaining" }],
	});
	const policy = host(100_000);
	assert.doesNotMatch(guidance.plan(journal.ctx, policy).current, /new_context/u);
	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	const preview = guidance.resolve(journal.ctx, policy);
	toolsActive = true;
	assert.match(preview.current, /new_context is an optional clean reset/u);
	const delivered = guidance.plan(journal.ctx, policy);
	assert.match(delivered.current, /call get_context_remaining/u);
	assert.equal(delivered.current, preview.current);
});

await test("empty branch_summary entries do not defeat pending guidance deduplication", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budgetA = host(100_000);
	const budgetB = host(200_000);
	const budgetC = host(300_000);

	const initial = guidance.plan(journal.ctx, budgetA);
	journal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply", stopReason: "stop" },
	});
	const switchB = guidance.plan(journal.ctx, budgetB);
	assert.equal(switchB.updates.length, 1);

	// Empty branch_summary produces no message in Pi's projection, so update C replaces B.
	journal.append({ type: "branch_summary", id: "bs-empty", summary: "" });
	const switchC = guidance.plan(journal.ctx, budgetC);
	assert.equal(switchC.leading, initial.leading);
	assert.equal(switchC.updates.length, 1);
	assert.equal(switchC.updates[0]?.text, switchC.current);

	// Non-empty branch_summary DOES produce a message, so a subsequent switch appends.
	journal.append({ type: "branch_summary", id: "bs-real", summary: "Summary of branch" });
	const backToB = guidance.plan(journal.ctx, budgetB);
	assert.equal(backToB.updates.length, 2);
	assert.equal(backToB.updates[0]?.text, switchC.current);
	assert.equal(backToB.updates[1]?.text, switchB.current);
});
