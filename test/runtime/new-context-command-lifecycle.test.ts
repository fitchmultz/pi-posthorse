import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { fauxToolCall, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	AUTO_HANDOFF_PREFIX,
	BOUNDARY_TYPE,
	EMPTY_HANDOFF,
	RETAINED_MARKER_PREFIX,
	posthorseDetails,
} from "../../src/core-contracts.ts";
import { record, requireValue } from "../harness.ts";
import { commandFixture } from "./new-context-command-fixture.ts";

await test("follow-up delivery errors do not misreport an already-committed context reset", async () => {
	const f = await commandFixture();
	f.seed();
	f.runtime.sendUserMessage = () => {
		throw new Error("Already compacted");
	};
	const running = f.run("new-context", "continue");
	f.complete(await f.draft());
	await running;
	assert.deepEqual(f.notices, [
		{
			level: "error",
			message:
				"The context reset succeeded, but Pi could not send your follow-up: Already compacted",
		},
	]);
});

await test("foreign completion and late callbacks preserve a recorded Posthorse draft failure", async () => {
	for (const onErrorFirst of [false, true]) {
		const f = await commandFixture();
		const firstKeptEntryId = f.seed();
		f.runtime.appendEntry = () => {
			throw new Error("Nothing to compact: Posthorse could not write its marker");
		};
		const running = f.run("new-context", "continue");
		const request = requireValue(f.compactions[0]);
		assert.deepEqual(await f.prepare(request.customInstructions), { cancel: true });
		const foreign = () =>
			requireValue(request.onComplete)({
				firstKeptEntryId,
				summary: "not the Posthorse draft",
				tokensBefore: 1,
			});
		const rejected = () => requireValue(request.onError)(new Error("Compaction cancelled"));
		if (onErrorFirst) {
			rejected();
			foreign();
		} else {
			foreign();
			rejected();
		}
		await running;
		assert.deepEqual(f.notices, [
			{
				level: "error",
				message: "Nothing to compact: Posthorse could not write its marker",
			},
		]);
		assert.deepEqual(f.sent, []);
	}
});

for (const command of ["new-context", "rollover"] as const) {
	await test(`/${command} blocks both commands until completion and claims only its own token once`, async () => {
		const f = await commandFixture();
		const last = f.seed();
		const inputOrigin = { kind: "agent" as const, name: "reviewer" };
		const running = f.run(command, "  keep working  ", { inputOrigin });
		const token = requireValue(f.compactions[0]?.customInstructions);
		assert.equal(await f.prepare("normal /compact"), undefined);
		assert.equal(await f.prepare(`${token}x`), undefined);
		const value = await f.draft();
		assert.equal(await f.prepare(token), undefined);
		await f.run("new-context", "reject");
		await f.run("rollover", "reject");
		assert.deepEqual(
			f.notices.map((n) => n.level),
			["warning", "warning"],
		);
		assert.equal(f.compactions.length, 1);
		assert.deepEqual(f.sent, []);
		assert.doesNotMatch(value.summary, /keep working/);
		if (command === "rollover") {
			assert.equal(value.firstKeptEntryId, last);
			assert.ok(value.summary.startsWith(AUTO_HANDOFF_PREFIX));
			assert.ok(value.summary.includes(`${RETAINED_MARKER_PREFIX}${last}`));
			assert.deepEqual(value.details, {
				...posthorseDetails("rollover"),
				readFiles: [resolve("read.ts")],
				modifiedFiles: [resolve("edited.ts")],
			});
		} else {
			assert.equal(value.summary, EMPTY_HANDOFF);
			assert.deepEqual(value.details, posthorseDetails("explicit"));
		}
		f.complete(value);
		await running;
		assert.deepEqual(f.sent, [
			{ message: "keep working", options: { deliverAs: "followUp", origin: inputOrigin } },
		]);
	});

	await test(`/${command} withholds follow-up if a later handler changes the draft`, async () => {
		for (const change of [
			{ summary: "Foreign summary" },
			"different kept entry",
			{ details: {} },
			{ details: posthorseDetails("other") },
		] as const) {
			const f = await commandFixture();
			f.seed();
			const running = f.run(command, "do not send");
			const value = await f.draft();
			f.complete({
				...value,
				...(change === "different kept entry"
					? {
							firstKeptEntryId: requireValue(
								f.manager
									.getBranch()
									.find(({ id }) => id !== value.firstKeptEntryId)?.id,
							),
						}
					: change),
			});
			await running;
			const notice = requireValue(f.notices[0]).message;
			assert.match(notice, /did not commit/);
			if (command === "rollover") {
				assert.doesNotMatch(notice, /context reset/);
			}
			assert.deepEqual(f.sent, []);
		}
	});
}

await test("/new-context preserves earlier note pointers and releases the guard after failure", async () => {
	const f = await commandFixture();
	const call = fauxToolCall("notes", { op: "write", path: "task.md", content: "NOTE_BODY" });
	f.manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	f.manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "notes",
		content: [{ type: "text", text: "Wrote /project/.pi/notes/task.md" }],
		isError: false,
		timestamp: 3,
	});
	f.manager.appendCompaction("An ordinary /compact summary.", null, 100);
	const failed = f.run("new-context", "do not send");
	requireValue(f.compactions[0]?.onError)(new Error("Compaction cancelled"));
	await failed;
	assert.deepEqual(f.notices, [{ message: "Compaction cancelled", level: "error" }]);
	const retry = f.run("new-context");
	const boundary = await f.draft();
	assert.ok(boundary.summary.startsWith(`${EMPTY_HANDOFF}\n\n`));
	assert.match(boundary.summary, /task\.md/);
	assert.doesNotMatch(boundary.summary, /NOTE_BODY|ordinary \/compact/);
	f.complete(boundary);
	await retry;
	assert.deepEqual(f.sent, []);
});

await test("an in-flight command reports concurrency before busy state and never calls /rollover a reset", async () => {
	const f = await commandFixture();
	f.seed();
	const running = f.run("rollover");
	await f.run("new-context", "reject", { isIdle: () => false });
	assert.equal(f.notices.length, 1);
	const notice = requireValue(f.notices[0]);
	assert.equal(notice.level, "warning");
	assert.match(notice.message, /\/new-context or \/rollover request is already in progress/);
	assert.doesNotMatch(notice.message, /context reset/);
	requireValue(f.compactions[0]?.onError)(new Error("Compaction cancelled"));
	await running;
});

await test("/rollover is local with zero retention and automatic compaction disabled", async () => {
	const f = await commandFixture({ contextWindow: 20_000, enabled: false, keepRecentTokens: 0 });
	f.seed();
	const running = f.run("rollover");
	const value = await f.draft();
	assert.equal(record(f.manager.getEntry(value.firstKeptEntryId))["customType"], BOUNDARY_TYPE);
	assert.ok(value.summary.startsWith(AUTO_HANDOFF_PREFIX));
	assert.ok(!value.summary.includes(RETAINED_MARKER_PREFIX));
	f.complete(value);
	await running;
	assert.deepEqual(f.sent, []);
});
