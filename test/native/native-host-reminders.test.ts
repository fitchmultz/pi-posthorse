import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type AssistantMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { POSTHORSE_SOFT_REMINDER_TEXT } from "../../src/core-contracts.ts";
import { requireValue } from "../harness.ts";
import {
	reminderEntries,
	resumeFixture,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { fixture, reset } from "./native-host-helpers.ts";

for (const mixed of [false, true]) {
	await test(`terminating tool batch in the reminder band settles natively (mixed=${mixed})`, async (t) => {
		const h = await fixture(t, {
			extension(pi) {
				for (const name of ["finish", "work"]) {
					pi.registerTool({
						name,
						label: name,
						description: name,
						parameters: { type: "object", properties: {} },
						async execute() {
							return {
								content: [{ type: "text", text: "ok" }],
								details: {},
								terminate: name === "finish",
							};
						},
					});
				}
			},
		});
		let requests = 0;
		h.faux.setResponses([
			() => {
				requests++;
				return toolTurn(
					fauxToolCall("finish", {}),
					fauxToolCall(mixed ? "work" : "finish", {}),
				);
			},
			() => {
				requests++;
				return fauxAssistantMessage("Continued.");
			},
		]);
		await h.session.prompt("p".repeat(305_000));
		assert.equal(requests, mixed ? 2 : 1);
		assert.equal(reminderEntries(h.sessionManager).length, mixed ? 1 : 0);
		assert.equal(h.session.isStreaming, false);
	});
}

const settlementCases: readonly {
	readonly continuation: "none" | "steer" | "followUp" | "boundary";
	readonly stopReason: AssistantMessage["stopReason"];
}[] = [
	{ continuation: "none", stopReason: "stop" },
	{ continuation: "none", stopReason: "length" },
	{ continuation: "steer", stopReason: "stop" },
	{ continuation: "followUp", stopReason: "stop" },
	{ continuation: "boundary", stopReason: "stop" },
];

for (const { continuation, stopReason } of settlementCases) {
	await test(`public answer in the reminder band preserves native settlement (continuation=${continuation}, stopReason=${stopReason})`, async (t) => {
		const h = await fixture(t, {
			extension(pi) {
				if (continuation === "steer" || continuation === "followUp") {
					pi.on("turn_end", (event) => {
						if (textOf(event.message) === "Final report.") {
							pi.sendUserMessage("Continue the requested work.", {
								deliverAs: continuation,
							});
						}
					});
				} else if (continuation === "boundary") {
					pi.on("turn_end", (event) => {
						if (textOf(event.message) !== "Final report.") {
							return;
						}
						return {
							entries: [
								...event.entries,
								{
									type: "custom_message",
									customType: "continue-work",
									content: "Continue the requested work.",
									display: false,
								},
							],
							continue: true,
						};
					});
				}
			},
		});
		const requests: TranscriptMessages[] = [];
		const capture =
			(text: string, options?: { readonly stopReason: AssistantMessage["stopReason"] }) =>
			(ctx: TranscriptContext) => {
				requests.push(ctx.messages);
				return fauxAssistantMessage(text, options);
			};
		h.faux.setResponses([
			capture("Final report.", { stopReason }),
			capture("Continued report."),
			capture("Checkpoint received."),
		]);
		await h.session.prompt("p".repeat(305_000));
		const reminders = () => reminderEntries(h.sessionManager);
		if (continuation !== "none") {
			assert.equal(reminders().length, 1);
			assert.equal(textOf(reminders()[0]), POSTHORSE_SOFT_REMINDER_TEXT);
			assert.match(JSON.stringify(requests.slice(1)), /Routine task-note update\./);
			assert.doesNotMatch(
				JSON.stringify(requests.slice(1)),
				/Stop normal work|Then call new_context|[\d,]+ tokens remain/,
			);
			assert.equal(
				requireValue(h.session.messages.findLast((message) => message.role === "assistant"))
					.stopReason,
				"stop",
			);
			return;
		}
		assert.equal(reminders().length, 0);
		if (stopReason === "length") {
			assert.equal(requests.length, 2, "native truncation recovery still retries once");
			assert.equal(
				textOf(h.session.messages.findLast((message) => message.role === "assistant")),
				"Continued report.",
			);
			return;
		}
		assert.equal(requests.length, 1, "a checkpoint must not wake a finished agent");
		assert.equal(
			textOf(h.session.messages.findLast((message) => message.role === "assistant")),
			"Final report.",
		);
		const usage = h.session.getContextUsage();
		assert.ok(usage?.tokens !== null && usage?.tokens !== undefined);
		assert.ok(
			usage.tokens >= 75_255 && usage.tokens < 83_617,
			"the final answer is inside the reminder band",
		);
		h.faux.setResponses([
			toolTurn(fauxToolCall("get_context_remaining", {})),
			capture("Working turn completed."),
		]);
		await h.session.prompt("Continue working.");
		assert.equal(reminders().length, 1, "a skipped final answer does not consume the reminder");
		assert.match(JSON.stringify(requests.at(-1)), /Routine task-note update\./);
		h.faux.setResponses([
			toolTurn(fauxToolCall("get_context_remaining", {})),
			fauxAssistantMessage("Another working turn completed."),
		]);
		await h.session.prompt("Continue working again.");
		assert.equal(reminders().length, 1, "the reminder is still once per window");
	});
}

await test("disabling compaction preserves already-sent reminders", async (t) => {
	const h = await fixture(t);
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Checkpoint reminder received");
		},
	]);
	await h.session.prompt("p".repeat(305_000));
	const reminders = () => reminderEntries(h.sessionManager);
	assert.equal(reminders().length, 1);
	const original = structuredClone(reminders()[0]);
	h.settingsManager.applyOverrides({ compaction: { enabled: false } });
	h.faux.setResponses([
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Done");
		},
	]);
	await h.session.prompt("Continue without automatic rollover");
	assert.equal(requests.length, 3);
	const withReminder = requireValue(requests[1]);
	const afterDisable = requireValue(requests[2]);
	assert.deepEqual(
		afterDisable.slice(0, withReminder.length),
		withReminder,
		"disabling compaction must not delete an already-sent reminder or mutate the leading prompt",
	);
	assert.match(getCurrentSystemPrompt(afterDisable), /Pi compaction is disabled/);
	assert.deepEqual(reminders(), [original]);
});

await test("unsent trailing reminders stay suppressed across replies, re-enable, and disk resume", async (t) => {
	const trailing = await fixture(t, {
		enabled: false,
		seed(manager) {
			manager.appendMessage({ role: "user", content: "Earlier prompt.", timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage("Earlier reply."));
			manager.appendCustomMessageEntry(
				"posthorse-reminder",
				"UNSENT_TRAILING_REMINDER",
				true,
				{ windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
			);
		},
	});
	const seededOriginal = structuredClone(reminderEntries(trailing.sessionManager)[0]);
	const requests: TranscriptMessages[] = [];
	const recordTurn = (text: string) => (ctx: TranscriptContext) => {
		requests.push(structuredClone(ctx.messages));
		return fauxAssistantMessage(text);
	};
	trailing.faux.setResponses([recordTurn("First reply without reminder.")]);
	await trailing.session.prompt("Continue after unsent reminder.");
	trailing.faux.setResponses([recordTurn("Second reply keeps reminder out.")]);
	await trailing.session.prompt("Follow-up after assistant reply.");

	assert.equal(requests.length, 2);
	const [req1, req2] = requests;
	assert.ok(req1 && req2);
	assert.match(getCurrentSystemPrompt(req1), /Pi compaction is disabled/);
	assert.doesNotMatch(JSON.stringify(req1), /UNSENT_TRAILING_REMINDER/);
	assert.doesNotMatch(
		JSON.stringify(req2),
		/UNSENT_TRAILING_REMINDER/,
		"an omitted trailing reminder must not reappear after the next assistant reply",
	);
	assert.deepEqual(
		req2.slice(0, req1.length),
		req1,
		"omitting an unsent trailing reminder keeps subsequent requests strictly append-only",
	);

	const resumed = await resumeFixture(t, trailing, { enabled: true });
	resumed.faux.setResponses([recordTurn("Resumed with compaction re-enabled.")]);
	await resumed.session.prompt("Continue after restart with compaction enabled.");
	resumed.faux.setResponses([recordTurn("Second resumed turn.")]);
	await resumed.session.prompt("Verify prefix stays append-only after re-enable.");

	assert.equal(requests.length, 4);
	const [, , resumedReq1, resumedReq2] = requests;
	assert.ok(resumedReq1 && resumedReq2);
	assert.doesNotMatch(
		JSON.stringify(resumedReq1),
		/UNSENT_TRAILING_REMINDER/,
		"re-enabling compaction and resuming from disk must not re-insert a suppressed reminder",
	);
	assert.doesNotMatch(JSON.stringify(resumedReq2), /UNSENT_TRAILING_REMINDER/);
	assert.deepEqual(
		JSON.parse(JSON.stringify(resumedReq1.slice(0, req2.length))),
		JSON.parse(JSON.stringify(req2)),
		"resuming preserves the prefix with the reminder suppressed",
	);
	assert.deepEqual(
		resumedReq2.slice(0, resumedReq1.length),
		resumedReq1,
		"anchored mid-conversation guidance updates stay stable when a suppression marker is present",
	);
	assert.match(getCurrentSystemPrompt(resumedReq1), /rollover line is 83,617 tokens used/);
	assert.match(getCurrentSystemPrompt(resumedReq2), /rollover line is 83,617 tokens used/);
	assert.deepEqual(reminderEntries(resumed.sessionManager), [seededOriginal]);
});

await test("public checkpoint reminder reaches the model after Pi compacts inside a rollover window", async (t) => {
	const h = await fixture(t, {
		seed(manager) {
			manager.appendMessage({ role: "user", content: "first window", timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage("ok"));
			reset(manager, "prior handoff");
			manager.appendMessage({
				role: "user",
				content: "second window, summarized",
				timestamp: 2,
			});
			manager.appendMessage(fauxAssistantMessage("ok"));
			const kept = manager.appendMessage({
				role: "user",
				content: "second window, kept",
				timestamp: 3,
			});
			manager.appendMessage(fauxAssistantMessage("ok"));
			manager.appendCompaction("Pi summary of the window's start", kept, 5000);
		},
	});
	let input: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("get_context_remaining", {})),
		(ctx) => {
			input = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Checkpoint reminder received");
		},
	]);
	await h.session.prompt("p".repeat(305_000));
	assert.doesNotMatch(
		input ?? "",
		/Context window \S+ starts here/,
		"the compaction removed the window marker",
	);
	assert.match(input ?? "", /Routine task-note update\./);
});
