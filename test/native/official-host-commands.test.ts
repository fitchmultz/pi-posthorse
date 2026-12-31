import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { registerDump, reopenedMessages, textOf, toolTurn } from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import {
	AUTO_HANDOFF_PREFIX,
	BOUNDARY_TYPE,
	EMPTY_HANDOFF,
	RETAINED_MARKER_PREFIX,
	posthorseDetails,
} from "../../src/core-contracts.ts";
import {
	afterNextRun,
	boundaries,
	evidenceListener,
	fixture,
	seedResettableTail,
} from "./official-host-helpers.ts";

await test("/new-context resets without starting a run and points to notes from earlier windows", async (t) => {
	const evidence = evidenceListener();
	const h = await fixture(t, { keepRecentTokens: 1, extension: evidence.extension });
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "task.md", content: "PRIVATE_NOTE_BODY" }),
		),
		fauxAssistantMessage("Saved the task note."),
	]);
	await h.session.prompt("Save the task note.");
	h.sessionManager.appendCompaction(
		"Earlier explicit handoff.",
		null,
		100,
		posthorseDetails("explicit"),
	);
	seedResettableTail(h.sessionManager);
	const callsBefore = h.faux.state.callCount;
	await h.session.prompt("/new-context");
	assert.equal(evidence.requests.length, 0);

	const reset = requireValue(boundaries(h).at(-1));
	assert.equal(boundaries(h).length, 2);
	assert.deepEqual(reset.details, posthorseDetails("explicit"));
	assert.ok(reset.summary.startsWith(`${EMPTY_HANDOFF}\n\n`));
	assert.match(reset.summary, /task\.md/);
	assert.doesNotMatch(reset.summary, /PRIVATE_NOTE_BODY|Earlier explicit handoff/);
	assert.equal(reset.usage, undefined);
	if (reset.firstKeptEntryId !== reset.id) {
		assert.equal(
			record(h.sessionManager.getEntry(reset.firstKeptEntryId))["customType"],
			BOUNDARY_TYPE,
		);
	}
	assert.deepEqual(
		h.sessionManager.buildSessionProjection().messages.map((message) => message.role),
		["system", "compactionSummary"],
	);
	assert.equal(h.faux.state.callCount, callsBefore);
	assert.equal(h.session.isIdle, true);
});

await test("/new-context sends optional text once, as a user message after resetting", async (t) => {
	const nextRun = afterNextRun();
	const h = await fixture(t, {
		keepRecentTokens: 1,
		seed: seedResettableTail,
		extension: nextRun.extension,
	});
	const requestText: string[] = [];
	h.faux.setResponses([
		(ctx) => {
			requestText.push(...ctx.messages.map(textOf));
			return fauxAssistantMessage("Continued.");
		},
	]);
	await h.session.prompt("/new-context   continue finishing task  ");
	await nextRun.settled;

	const reset = requireValue(boundaries(h)[0]);
	assert.equal(reset.summary, EMPTY_HANDOFF);
	assert.equal(reset.usage, undefined);
	assert.equal(requestText.at(-1), "continue finishing task");
	assert.ok(requestText.some((text) => text.includes(EMPTY_HANDOFF)));
	assert.ok(!requestText.some((text) => /Earlier user input|Most recent user input/.test(text)));
	const branch = h.sessionManager.getBranch();
	const tail = branch.slice(branch.indexOf(reset) + 1);
	const users = tail.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "user" ? [textOf(entry.message)] : [],
	);
	assert.deepEqual(users, ["continue finishing task"]);
	assert.equal(h.faux.state.callCount, 1, "only the continuation called the model");
});

await test("/new-context queues its follow-up when a compaction_end listener starts another run", async (t) => {
	const nextRun = afterNextRun();
	const h = await fixture(t, {
		keepRecentTokens: 1,
		seed: seedResettableTail,
		extension: nextRun.extension,
	});
	let queuedPrompt: Promise<void> | undefined;
	h.session.subscribe((event) => {
		if (event.type === "compaction_end" && event.result && queuedPrompt === undefined) {
			queuedPrompt = h.session.prompt("Queued prompt from compaction_end");
		}
	});
	h.faux.setResponses([
		fauxAssistantMessage("Handled queued prompt."),
		fauxAssistantMessage("Handled follow-up."),
	]);
	await h.session.prompt("/new-context my follow-up message");
	await nextRun.settled;
	await queuedPrompt;
	const users = h.sessionManager
		.buildSessionProjection()
		.messages.filter((message) => message.role === "user")
		.map(textOf);
	assert.deepEqual(users, ["Queued prompt from compaction_end", "my follow-up message"]);
	assert.equal(h.faux.state.callCount, 2);
});

for (const inline of [false, true]) {
	await test(
		inline
			? "/rollover [message] calls the model only for the follow-up"
			: "bare /rollover stays idle and a repeated command reuses the same boundary",
		async (t) => {
			const nextRun = afterNextRun();
			const h = await fixture(t, {
				keepRecentTokens: 1,
				seed: seedResettableTail,
				extension: nextRun.extension,
				enabled: inline,
			});
			const request: string[] = [];
			h.faux.setResponses([
				(ctx) => {
					request.push(
						...ctx.messages.filter((message) => message.role !== "system").map(textOf),
					);
					return fauxAssistantMessage("Continued.");
				},
			]);
			if (!inline) {
				await h.session.prompt("/rollover");
				assert.equal(h.faux.state.callCount, 0);
				assert.equal(h.session.isIdle, true);
				assert.equal(boundaries(h).length, 1);
			}
			await h.session.prompt("/rollover   continue debugging  ");
			await nextRun.settled;
			assert.equal(h.faux.state.callCount, 1);
			assert.equal(boundaries(h).length, 1);
			const boundary = requireValue(boundaries(h)[0]);
			assert.deepEqual(boundary.details, posthorseDetails("rollover"));
			assert.ok(boundary.summary.startsWith(AUTO_HANDOFF_PREFIX));
			assert.ok(boundary.summary.includes(RETAINED_MARKER_PREFIX));
			assert.equal(boundary.usage, undefined);
			assert.equal(Reflect.get(boundary, "providerSummary"), undefined);
			assert.equal(request.at(-3), "Most recent user input.");
			assert.ok(requireValue(request.at(-2)).includes(boundary.summary));
			assert.equal(request.at(-1), "continue debugging");
		},
	);
}

await test("outstanding child reports survive /rollover and both automatic paths without replay", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 0,
		seed(manager) {
			seedResettableTail(manager);
			const owner = manager.getSessionId();
			const report = manager.appendCustomMessageEntry(
				"agent-completion",
				`CHILD_BODY ${"a".repeat(32_768)}`,
				true,
				{
					reportVersion: 1,
					owner,
					id: "child-123",
					name: "Check release",
					completed: true,
					result: { status: "completed" },
				},
			);
			manager.appendCustomEntry("agent-results-handled", { owner, ids: ["child-123"] });
			manager.branch(report);
			manager.appendMessage({
				role: "user",
				content: "Use the original branch.",
				timestamp: 3,
			});
		},
		extension(pi) {
			registerDump(pi, { size: [600_000, 350_000] });
		},
	});
	await h.session.prompt("/rollover");
	assert.equal(h.faux.state.callCount, 0);
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Inspect two outputs.");
	assert.equal(h.faux.state.callCount, 3);
	assert.deepEqual(
		boundaries(h).map((entry) => record(entry.details)["reason"]),
		["rollover", "threshold", "threshold"],
	);
	for (const { summary } of boundaries(h)) {
		assert.match(summary, /child-123.*completed.*Check release/u);
		assert.doesNotMatch(summary, /CHILD_BODY/u);
	}
	assert.deepEqual(
		reopenedMessages(h.sessionManager),
		JSON.parse(JSON.stringify(h.sessionManager.buildSessionContext().messages)),
	);
	h.sessionManager.appendCustomEntry("agent-results-handled", {
		owner: h.sessionManager.getSessionId(),
		ids: ["child-123"],
	});
	seedResettableTail(h.sessionManager);
	await h.session.prompt("/rollover");
	assert.equal(h.faux.state.callCount, 3);
	assert.doesNotMatch(requireValue(boundaries(h)[3]).summary, /child-123|CHILD_BODY/u);
});

await test("/rollover with keepRecentTokens zero commits only the local recovery record", async (t) => {
	const evidence = evidenceListener();
	const h = await fixture(t, {
		keepRecentTokens: 0,
		seed: seedResettableTail,
		extension: evidence.extension,
	});
	await h.session.prompt("/rollover");
	assert.equal(evidence.requests.length, 0);
	assert.equal(h.faux.state.callCount, 0);
	const boundary = requireValue(boundaries(h)[0]);
	assert.ok(boundary.summary.startsWith(AUTO_HANDOFF_PREFIX));
	assert.ok(!boundary.summary.includes(RETAINED_MARKER_PREFIX));
	assert.equal(
		record(h.sessionManager.getEntry(boundary.firstKeptEntryId))["customType"],
		BOUNDARY_TYPE,
	);
	assert.deepEqual(
		h.sessionManager
			.buildSessionProjection()
			.messages.filter((message) => message.role !== "system")
			.map((message) => message.role),
		["compactionSummary"],
	);
});

await test("/new-context in a fresh official-host window skips compaction and can still send text", async (t) => {
	const nextRun = afterNextRun();
	const notices: unknown[] = [];
	t.mock.method(console, "info", (message: unknown) => notices.push(message));
	const h = await fixture(t, {
		keepRecentTokens: 1,
		seed: seedResettableTail,
		extension: nextRun.extension,
	});
	await h.session.prompt("/new-context");
	const checkpoint = requireValue(boundaries(h)[0]);
	await h.session.prompt("/new-context");
	assert.equal(h.sessionManager.getLeafId(), checkpoint.id);
	assert.equal(h.faux.state.callCount, 0);

	h.faux.setResponses([fauxAssistantMessage("Continued.")]);
	await h.session.prompt("/new-context follow up");
	await nextRun.settled;
	assert.deepEqual(boundaries(h), [checkpoint]);
	assert.deepEqual(notices, [
		"Context is already fresh.",
		"Context is already fresh; sending your message.",
	]);
	assert.equal(h.faux.state.callCount, 1);
	assert.deepEqual(
		h.sessionManager
			.buildSessionProjection()
			.messages.filter((message) => message.role === "user")
			.map(textOf),
		["follow up"],
	);
});
