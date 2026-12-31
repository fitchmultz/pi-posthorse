import assert from "node:assert/strict";
import { test } from "node:test";
import { POSTHORSE_SOFT_REMINDER_TEXT, REMINDER_TYPE, isRecord } from "../../src/core-contracts.ts";
import {
	createReminderLookup,
	reminderFilter,
	SUPPRESSED_REMINDER_TYPE,
} from "../../src/reminders.ts";
import { record, requireValue } from "../harness.ts";
import {
	assistant,
	boundary,
	policy,
	rolloverFixture,
	system,
	user,
} from "./rollover-test-helpers.ts";

const fingerprint = { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 };
const reminder = (details = fingerprint) => ({
	role: "custom",
	customType: REMINDER_TYPE,
	content: POSTHORSE_SOFT_REMINDER_TEXT,
	details,
});

await test("stale windows, model limits, and reserves are filtered without changing current messages", async (t) => {
	const f = await rolloverFixture(t);
	const filter = requireValue(f.contextHooks[1]);
	const current = reminder();
	const other = { role: "custom", customType: "intercom_message", content: "keep" };
	const original = [system, other, current];
	const input = [
		system,
		reminder({ ...fingerprint, windowId: "old" }),
		reminder({ ...fingerprint, contextWindow: 50_000 }),
		reminder({ ...fingerprint, reserveTokens: 64_000 }),
		other,
		current,
	];
	assert.deepEqual(record(await filter({ messages: input }, f.context))["messages"], original);
	assert.equal(await filter({ messages: original }, f.context), undefined);
});

await test("reminder-free requests preserve unrelated messages and skip branch lookup", async (t) => {
	const f = await rolloverFixture(t);
	const messages = [
		system,
		{ ...user(1), content: "posthorse-reminder is just text here" },
		{
			role: "custom",
			customType: "intercom_message",
			content: "keep",
		},
	];
	const original = structuredClone(messages);
	t.mock.method(f.manager, "getLeafId", () =>
		assert.fail("reminder-free requests need no journal lookup"),
	);
	assert.equal(await requireValue(f.contextHooks[1])({ messages }, f.context), undefined);
	assert.deepEqual(messages, original);
});

await test("disabling compaction hides an unsent reminder without deleting its journal entry", async (t) => {
	const f = await rolloverFixture(t);
	const context = {
		...f.context,
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 76_000, percent: 76 }),
	};
	const id = f.manager.appendCustomMessageEntry(
		REMINDER_TYPE,
		POSTHORSE_SOFT_REMINDER_TEXT,
		true,
		fingerprint,
	);
	const messages = [system, ...f.manager.buildSessionProjection().messages];
	const filter = requireValue(f.contextHooks[1]);
	assert.equal(await filter({ messages }, context), undefined);
	const disabled = { ...context, getCompactionSettings: () => ({ ...policy, enabled: false }) };
	assert.deepEqual(record(await filter({ messages }, disabled))["messages"], [system]);
	assert.equal(f.manager.getEntry(id)?.type, "custom_message");
	await f.turn(boundary(f), context);
	assert.equal(f.sent.length, 0, "reenabling does not send a second reminder");
});

await test("a failed suppression write does not block filtering; a successful retry survives later replies", async (t) => {
	const f = await rolloverFixture(t);
	f.manager.appendMessage(user(1));
	f.manager.appendMessage(assistant(2));
	const id = f.manager.appendCustomMessageEntry(
		REMINDER_TYPE,
		POSTHORSE_SOFT_REMINDER_TEXT,
		true,
		fingerprint,
	);
	f.manager.appendMessage(user(3));
	const append = t.mock.method(f.runtime, "appendEntry", () => {
		throw new Error("journal unavailable");
	});
	const context = {
		...f.context,
		getCompactionSettings: () => ({ ...policy, reserveTokens: 64_000 }),
	};
	const filter = requireValue(f.contextHooks[1]);
	const project = async () => {
		const messages = [system, ...f.manager.buildSessionProjection().messages];
		return record(await filter({ messages }, context))["messages"];
	};
	const containsReminder = (messages: unknown) => {
		assert.ok(Array.isArray(messages));
		return messages.some(
			(message) => isRecord(message) && message["customType"] === REMINDER_TYPE,
		);
	};
	assert.equal(containsReminder(await project()), false);
	assert.match(
		f.notices[0]?.message ?? "",
		/could not persist suppressed reminders.*journal unavailable/u,
	);
	assert.equal(f.manager.getEntry(id)?.type, "custom_message");

	append.mock.restore();
	assert.equal(containsReminder(await project()), false);
	assert.ok(
		f.manager
			.getBranch()
			.some(
				(entry) => entry.type === "custom" && entry.customType === SUPPRESSED_REMINDER_TYPE,
			),
	);
	f.manager.appendMessage(assistant(4));
	f.manager.appendMessage(user(5));
	assert.equal(containsReminder(await project()), false);
});

await test("flagged and inferred summary prefixes are left intact", async (t) => {
	const f = await rolloverFixture(t);
	f.manager.appendMessage(user(1));
	f.manager.appendMessage(assistant(2));
	f.manager.appendCustomMessageEntry(REMINDER_TYPE, "stale reminder", true, {
		...fingerprint,
		reserveTokens: 99,
	});
	f.manager.appendMessage(user(4));
	const messages = [system, ...f.manager.buildSessionProjection().messages];
	const filter = requireValue(f.contextHooks[1]);
	const append = t.mock.method(f.runtime, "appendEntry");
	for (const metadata of [{ truncated: true }, { scope: "prefix" }]) {
		assert.equal(await filter({ ...metadata, messages }, f.context), undefined);
	}
	f.manager.appendMessage(assistant(5));
	assert.equal(await filter({ messages }, f.context), undefined);
	assert.equal(append.mock.callCount(), 0);
});

await test("journal suppression matches the unsent copy despite duplicate text and non-JSON details", async (t) => {
	const f = await rolloverFixture(t);
	const stale = { ...fingerprint, reserveTokens: 99 };
	f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, stale);
	f.manager.appendMessage(assistant(2));
	const suppressed = f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, stale);
	f.manager.appendCustomEntry(SUPPRESSED_REMINDER_TYPE, { version: 1, entryIds: [suppressed] });
	f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, stale);
	const last = f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, stale);
	const tail = {
		...reminder(stale),
		content: [{ type: "text", text: "same" }],
		details: { ...stale, unserializable: 1n },
	};
	const messages = [system, assistant(2), tail];
	const result = reminderFilter(messages, f.context, f.context, createReminderLookup());
	assert.equal(result.removable(tail, 2), true);
	assert.deepEqual(result.newlySuppressedIds, [last]);

	f.runtime.appendEntry = () => {
		throw new Error("journal unavailable");
	};
	const context = {
		...f.context,
		ui: {
			notify: () => {
				throw new Error("UI closed");
			},
		},
	};
	const filtered = record(await requireValue(f.contextHooks[1])({ messages }, context));
	assert.deepEqual(filtered["messages"], messages.slice(0, 2));
});

await test("reminder lookups respect native kept ranges and certify only the current leaf", async (t) => {
	const f = await rolloverFixture(t);
	const { manager } = f;
	const archived = 43_000;
	for (let i = 0; i < archived; i++) {
		manager.appendCustomEntry("old", {});
	}
	const context = {
		...f.context,
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 76_000, percent: 76 }),
	};
	const event = boundary(f);
	t.mock.method(manager, "getBranch", () =>
		assert.fail("reminder lookups must not copy history"),
	);
	const getEntry = t.mock.method(manager, "getEntry");
	const check = async (expectedReads: number) => {
		getEntry.mock.resetCalls();
		await f.turn(event, context);
		assert.equal(getEntry.mock.callCount(), expectedReads);
	};
	await check(archived);
	assert.deepEqual(record(f.sent.pop())["details"], fingerprint);
	await check(1);
	f.sent.length = 0;

	const windowId = manager.appendCompaction("carry on", null, 100, { posthorse: 1 });
	const current = { ...fingerprint, windowId };
	const kept = manager.appendCustomMessageEntry(REMINDER_TYPE, "Checkpoint now", true, current);
	manager.appendMessage(user(1));
	manager.appendCompaction("native summary", kept, 100);
	await check(4);
	assert.equal(f.sent.length, 0, "native compaction kept the reminder");
	await check(1);
	manager.appendCustomEntry("new", {});
	await check(2);
	assert.equal(f.sent.length, 0);

	const removed = manager.appendCompaction("removed reminder", null, 100);
	await f.turn(event, context);
	assert.deepEqual(record(f.sent.pop())["details"], current);
	manager.branch(kept);
	await f.turn(event, context);
	assert.equal(f.sent.length, 0);
	manager.branch(removed);
	await f.turn(event, context);
	assert.deepEqual(record(f.sent.pop())["details"], current);
});

for (const boundaryKind of ["explicit", "native"] as const) {
	await test(`tail-less ${boundaryKind} compaction never walks the earlier archive`, async (t) => {
		const f = await rolloverFixture(t);
		const old = f.manager.appendCustomEntry("older window", {});
		const windowId = f.manager.appendCompaction("clean reset", null, 100, {
			posthorse: 1,
			reason: "explicit",
		});
		if (boundaryKind === "native") {
			f.manager.appendMessage(user(1));
			f.manager.appendMessage(user(2));
			f.manager.appendCompaction("native summary", null, 100);
		}
		const event = boundary(f);
		const getEntry = f.manager.getEntry.bind(f.manager);
		t.mock.method(f.manager, "getEntry", (id: string) => {
			assert.notEqual(id, old, "the Posthorse boundary ends the scan");
			return getEntry(id);
		});
		await f.turn(event, {
			...f.context,
			getContextUsage: () => ({ contextWindow: 100_000, tokens: 76_000, percent: 76 }),
		});
		assert.deepEqual(record(f.sent.pop())["details"], { ...fingerprint, windowId });
	});
}
