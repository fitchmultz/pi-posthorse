import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { buildSessionProjection, SessionManager } from "@earendil-works/pi-coding-agent";
import { MAX_HANDOFF_CHARS, posthorseDetails } from "../../src/contracts.ts";
import { buildAutoHandoff } from "../../src/recovery.ts";

const questions = [{ id: "color", question: "Which color?", options: [], multiSelect: false }];
const answer = {
	id: "request",
	questions,
	answers: [{ id: "color", question: "Which color?", answer: "Blue", wasCustom: true }],
	cancelled: false,
	timedOut: false,
};
function ask(namespace?: string) {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "Build a chart.", timestamp: 1 });
	const call = {
		...fauxToolCall("ask_question", { question: "Which color?", delivery: "steer" }),
		...(namespace === undefined ? {} : { namespace }),
	};
	const callId = manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	const request = manager.appendCustomEntry("fitch-kit-pending-question", {
		id: answer.id,
		sessionId: manager.getSessionId(),
		questions,
	});
	const receipt = manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: "Question pending." }],
		details: {
			id: answer.id,
			questions,
			answers: [],
			pending: true,
			cancelled: false,
			timedOut: false,
		},
	});
	return { manager, callId, request, receipt };
}
function reply(manager: SessionManager, details: unknown) {
	return manager.appendCustomMessageEntry(
		"fitch-kit-question-reply",
		"User answered: Red",
		true,
		details,
	);
}
function recover(manager: SessionManager, retained: string[] = [], registered = true) {
	const entries = manager.getBranch();
	return buildAutoHandoff(entries, buildSessionProjection(entries).entries, MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: registered,
		retainedEntryIds: new Set(retained),
	});
}
function roll(manager: SessionManager, kept: string | null = null) {
	manager.appendCompaction(
		recover(manager, kept === null ? [] : [kept]),
		kept,
		50_000,
		posthorseDetails("threshold"),
	);
}

await test("legacy blocking question text survives rollover, but status notices do not become answers", () => {
	const manager = SessionManager.inMemory();
	const call = fauxToolCall("ask_question", { question: "Which color?" });
	const id = manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	for (const text of [
		"Blue",
		"Question cancelled by owner",
		"User cancelled the question.",
		"Timed out after 5 minutes.",
		"Question pending.",
	]) {
		manager.branch(id);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			isError: false,
			timestamp: 2,
			content: [{ type: "text", text }],
			details: {},
		});
		roll(manager);
		if (text === "Blue") {
			assert.match(recover(manager), /owner answer via ask_question[^\n]+\nBlue/);
		} else {
			assert.doesNotMatch(recover(manager), /owner answer via/);
		}
	}
});

await test("a delayed answer survives an intervening rollover, later coordination and another rollover", () => {
	const { manager } = ask();
	assert.doesNotMatch(recover(manager), /owner answer via/);
	roll(manager);
	manager.appendMessage(fauxAssistantMessage("Working on the axes."));
	const id = reply(manager, answer);
	assert.doesNotMatch(recover(manager, [id]), /Blue|owner answer via/);
	manager.appendCustomMessageEntry("agent-completion", "Axes ready.", true);
	const first = recover(manager);
	assert.match(first, /owner answer via ask_question/);
	assert.match(first, /Which color\?/);
	assert.match(first, /Blue/);
	assert.doesNotMatch(first, /Red/);
	assert.match(first, /Axes ready/);
	roll(manager);
	assert.match(recover(manager), /owner answer via ask_question; carried[^\n]+\n[^\]]*Blue/);
	manager.appendCompaction("Fresh", null, 50_000, posthorseDetails("explicit"));
	assert.doesNotMatch(recover(manager), /Blue|owner answer via/);
});

await test("reply provenance requires this branch's visible unnamespaced call, receipt and live request", () => {
	const { manager, callId, request, receipt } = ask();
	const foreign = ask("survey");
	reply(foreign.manager, answer);
	assert.doesNotMatch(recover(foreign.manager), /owner answer via/);
	for (const details of [
		{ id: answer.id },
		{ ...answer, id: "different" },
		{ ...answer, cancelled: true },
		{ ...answer, timedOut: true },
		{ ...answer, answers: [] },
		{ ...answer, answers: [{ answer: " " }] },
	]) {
		manager.branch(receipt);
		reply(manager, details);
		const text = recover(manager);
		assert.doesNotMatch(text, /owner answer via/);
		assert.match(text, /not direct owner input/);
	}
	manager.branch(request);
	reply(manager, answer);
	assert.doesNotMatch(recover(manager), /owner answer via/);
	manager.branch(receipt);
	const id = reply(manager, answer);
	assert.match(recover(manager), /Owner answer: Blue/);
	assert.doesNotMatch(recover(manager, [], false), /owner answer via/);
	manager.appendContextEdit(callId, null);
	assert.doesNotMatch(recover(manager), /owner answer via/);
	roll(manager);
	assert.doesNotMatch(recover(manager), /owner answer via/);
	manager.branch(id);
	manager.appendContextEdit(id, { content: "Replaced." });
	assert.doesNotMatch(recover(manager), /Blue|Red/);
	manager.appendContextEdit(id, null);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue|Red/);
	manager.branch(receipt);
	roll(manager);
	manager.appendContextEdit(receipt, null);
	reply(manager, answer);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue/);
});

await test("a cancellation closes the request and neither a duplicate nor an old display string becomes an answer", () => {
	const { manager } = ask();
	const cancelled = reply(manager, { ...answer, cancelled: true });
	reply(manager, answer);
	manager.appendContextEdit(cancelled, null);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue/);
	roll(manager);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue|Red/);
});

await test("deferred answers use structured free text or selections without requiring redundant question metadata", () => {
	const { manager, receipt } = ask();
	reply(manager, { id: answer.id, answers: [{ answer: "Cyan", selectedOptions: [] }] });
	assert.match(recover(manager), /Owner answer: Cyan/);
	manager.branch(receipt);
	reply(manager, { id: answer.id, answers: [{ selectedOptions: ["Blue, green", "Slate"] }] });
	assert.match(recover(manager), /Owner answer: \["Blue, green","Slate"\]/);
});

await test("an explicit reset separates an old pending request from later reply IDs", () => {
	const { manager } = ask();
	roll(manager);
	manager.appendCompaction("Fresh", null, 50_000, posthorseDetails("explicit"));
	reply(manager, answer);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue/);
	roll(manager);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue/);
});

await test("owner reply links to preceding assistant context even across a tail cut, never to hidden prose", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "Build a chart.", timestamp: 1 });
	const prompt = manager.appendMessage(fauxAssistantMessage("Switch to a log axis?"));
	const replyId = manager.appendMessage({ role: "user", content: "Do that.", timestamp: 2 });
	const link = new RegExp(`assistant context[^\\n]*${prompt}`, "iu");
	assert.match(recover(manager), link);
	assert.doesNotMatch(recover(manager), /Switch to/);
	assert.doesNotMatch(recover(manager, [prompt, replyId]), link);
	assert.match(recover(manager, [replyId]), link);
	roll(manager, replyId);
	assert.match(recover(manager), link);
	const edit = manager.appendContextEdit(prompt, { content: "Updated proposal." });
	assert.doesNotMatch(recover(manager), link);
	assert.match(recover(manager), new RegExp(`assistant context[^\\n]*${edit}`, "iu"));
	manager.appendContextEdit(prompt, null);
	assert.doesNotMatch(recover(manager), /assistant context/iu);
});

await test("adjacent context never takes room from the mission or directives and never crosses a reset", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({
		role: "user",
		content: `Keep the axes. ${"a".repeat(3000)}`,
		timestamp: 1,
	});
	const id = manager.appendMessage(fauxAssistantMessage("Change the legend?"));
	manager.appendMessage({ role: "user", content: "Only the legend.", timestamp: 2 });
	const entries = manager.getBranch();
	const tightHandoff = (branch: typeof entries) =>
		buildAutoHandoff(branch, buildSessionProjection(branch).entries, 2_000, {
			ownerQuestionRegistered: false,
		});
	const tight = tightHandoff(entries);
	assert.ok(tight.length <= 2_000);
	assert.equal(
		tight.split("\n\nAssistant context only")[0],
		tightHandoff(entries.filter((entry) => entry.id !== id)),
	);
	assert.match(tight, /middle omitted/);
	assert.match(tight, /Keep the axes\./);
	assert.match(tight, /Only the legend\./);
	manager.branch(id);
	manager.appendCompaction("Fresh", null, 50_000, posthorseDetails("explicit"));
	manager.appendMessage({ role: "user", content: "Continue.", timestamp: 3 });
	assert.doesNotMatch(recover(manager), /assistant context|legend|Keep the axes/iu);
});
