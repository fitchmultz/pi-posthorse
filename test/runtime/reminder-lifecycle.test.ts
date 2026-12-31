import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { PolicyContext } from "../../src/contracts.ts";
import {
	SUPPRESSED_REMINDER_TYPE,
	createReminderLookup,
	persistSuppressedReminders,
	reminderFilter,
	type ContextMessage,
} from "../../src/reminders.ts";
import { requireValue } from "../harness.ts";

const type = "posthorse-reminder";
const fingerprint = { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 };
const user = { role: "user" };
function reminder(details: unknown): ContextMessage {
	return { role: "custom", customType: type, details };
}
function host(enabled = true, usage = true): PolicyContext {
	return {
		getCompactionSettings: () => ({ enabled, reserveTokens: 16_384 }),
		getContextUsage: () =>
			usage ? { tokens: 10_000, contextWindow: 100_000, percent: 10 } : undefined,
		getSystemPrompt: () => "Reminder policy",
	};
}

await test("reminder filtering leaves ordinary messages and the current budget's reminder intact", () => {
	const ctx = { sessionManager: SessionManager.inMemory() };
	const reminders = createReminderLookup();
	const current = reminder(fingerprint);
	const previous = reminder({ ...fingerprint, windowId: "older-window" });
	const filter = reminderFilter([user, current, previous], ctx, host(), reminders);
	assert.equal(filter.removable(user, 0), false);
	assert.equal(filter.removable(current, 1), false);
	assert.equal(filter.removable(previous, 2), true);
});

for (const [name, policy, details] of [
	["changed model budget", host(), { ...fingerprint, contextWindow: 272_000 }],
	["disabled compaction", host(false), fingerprint],
	["disabled compaction without usage", host(false, false), fingerprint],
] as const) {
	await test(`only unsent current-window reminders are removable after ${name}`, () => {
		const ctx = { sessionManager: SessionManager.inMemory() };
		const marker = reminder(details);
		const messages = [user, marker, { role: "assistant" }, marker, user];
		const { removable } = reminderFilter(messages, ctx, policy, createReminderLookup());
		assert.equal(removable(marker, 1), false);
		assert.equal(removable(marker, 3), true);
	});
}

for (const [name, providerSummary, removable] of [
	["no summary", undefined, true],
	["reason-only metadata", { reason: "unsupported" }, true],
	["null block", { block: null }, true],
	[
		"provider summary block",
		{ provider: "faux", api: "faux", model: "faux-1", block: { text: "one line" } },
		false,
	],
] as const) {
	await test(`ended-window reminder removal with ${name}`, () => {
		const ctx = { sessionManager: SessionManager.inMemory() };
		const previous = reminder({ ...fingerprint, windowId: "older-window" });
		const messages = [
			{ role: "system", providerSummary },
			previous,
			{ role: "assistant" },
			{ role: "compactionSummary" },
			user,
		];
		assert.equal(
			reminderFilter(messages, ctx, host(), createReminderLookup()).removable(previous, 1),
			removable,
		);
	});
}

await test("a suppressed reminder stays hidden after replies and re-enabling but not on a sibling branch", () => {
	const manager = SessionManager.inMemory();
	const ctx = { sessionManager: manager };
	const reminders = createReminderLookup();
	const appendUser = (content: string, timestamp: number) =>
		manager.appendMessage({ role: "user", content, timestamp });
	appendUser("First", 1);
	manager.appendCustomMessageEntry(type, "Already sent", true, fingerprint);
	manager.appendMessage(fauxAssistantMessage("First reply"));
	const trailing = manager.appendCustomMessageEntry(type, "Unsent", true, fingerprint);
	appendUser("Second", 2);
	function check(enabled: boolean) {
		const messages = manager.buildSessionProjection().messages;
		const filter = reminderFilter(messages, ctx, host(enabled), reminders);
		const markers = messages.flatMap((message, index) =>
			message.role === "custom" && message.customType === type
				? [filter.removable(message, index)]
				: [],
		);
		return { markers, ids: filter.newlySuppressedIds };
	}
	const first = check(false);
	assert.deepEqual(first, { markers: [false, true], ids: [trailing] });
	persistSuppressedReminders({ appendEntry: manager.appendCustomEntry.bind(manager) }, first.ids);
	assert.equal(manager.getEntry(requireValue(manager.getLeafId()))?.type, "custom");

	for (const [enabled, timestamp] of [
		[false, 3],
		[true, 4],
	] as const) {
		manager.appendMessage(fauxAssistantMessage("Next reply"));
		appendUser("Continue", timestamp);
		assert.deepEqual(check(enabled), { markers: [false, true], ids: [] });
	}

	manager.branch(trailing);
	manager.appendMessage(fauxAssistantMessage("Sibling reply"));
	assert.deepEqual(check(false), { markers: [false, false], ids: [] });
});

await test("a new compaction boundary drops the previous window's cached reminder and suppression", () => {
	const manager = SessionManager.inMemory();
	const reminders = createReminderLookup();
	const ctx = { sessionManager: manager };
	const id = manager.appendCustomMessageEntry(type, "Checkpoint", true, fingerprint);
	manager.appendCustomEntry(SUPPRESSED_REMINDER_TYPE, { version: 1, entryIds: [id] });
	const before = reminders.read(ctx);
	assert.equal(before.windowId, "initial");
	assert.deepEqual(
		before.reminders.map((entry) => entry.id),
		[id],
	);
	assert.deepEqual(before.suppressedIds, new Set([id]));

	const window = manager.appendCompaction("Fresh window", null, 100, {
		posthorse: 1,
		reason: "explicit",
	});
	manager.appendMessage({ role: "user", content: "after boundary", timestamp: 2 });
	assert.deepEqual(reminders.read(ctx), {
		windowId: window,
		reminders: [],
		suppressedIds: new Set(),
	});
});
