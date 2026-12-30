import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { MAX_HANDOFF_CHARS, posthorseDetails } from "../../src/core-contracts.ts";
import { isReplyParser } from "../../src/host.ts";
import { replyContent } from "../../src/message-text.ts";
import {
	formatQuote,
	formatRecord,
	indexLine,
	type RecoveryRecord,
} from "../../src/recovery-records.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { FIXTURE_PNG } from "../host-helpers.ts";

const { buildSessionProjection, SessionManager } = sdk;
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
function reply(manager: sdk.SessionManager, details: unknown) {
	return manager.appendCustomMessageEntry(
		"fitch-kit-question-reply",
		"User answered: Red",
		true,
		details,
	);
}
function recover(manager: sdk.SessionManager, retained: string[] = [], registered = true) {
	const entries = manager.getBranch();
	return buildAutoRecovery(entries, buildSessionProjection(entries).entries, MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: registered,
		retainedEntryIds: new Set(retained),
	}).handoff;
}
function roll(manager: sdk.SessionManager, kept: string | null = null) {
	manager.appendCompaction(
		recover(manager, kept === null ? [] : [kept]),
		kept,
		50_000,
		posthorseDetails("threshold"),
	);
}

await test("promoted updates keep later constraints without trading away coordination or assistant links", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "Use the original palette.", timestamp: 1 });
	const update = `Revised brief:\n${"Detail. ".repeat(360)}Keep the new palette instead.`;
	const id = manager.appendMessage({ role: "user", content: update, timestamp: 2 });
	const status = manager.appendCustomMessageEntry("status", "Not a user request.", true);
	const proposal = manager.appendMessage(fauxAssistantMessage("Ready for a preview?"));
	const answerId = manager.appendMessage({ role: "user", content: "Yes.", timestamp: 3 });
	const handoff = recover(manager);
	assert.ok(handoff.includes(`entry ${id}]\n${update}\n\n[owner input`));
	assert.ok(handoff.includes("(not direct owner input) | "));
	assert.ok(handoff.includes(`entry ${status}]`));
	assert.ok(handoff.includes(`before ${answerId}: history read id ${proposal}`));
	assert.ok(handoff.length <= MAX_HANDOFF_CHARS);
});

await test("a successful bare blocking answer survives rollover without interpreting the owner's words", () => {
	const manager = SessionManager.inMemory();
	const call = fauxToolCall("ask_question", { question: "What should stay running?" });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	const text = "Cancelled the rollout; keep staging running";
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
	const handoff = recover(manager);
	assert.match(handoff, /owner answer via ask_question; carried/);
	assert.ok(handoff.includes(text));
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

await test("a hidden reply does not consume the request before the visible owner answer", () => {
	const { manager } = ask();
	manager.appendCustomMessageEntry("fitch-kit-question-reply", "Hidden receipt", false, {
		...answer,
		cancelled: true,
	});
	const id = reply(manager, answer);
	assert.ok(recover(manager).includes(`entry ${id}]\nOwner answer: Blue`));
});

await test("an edited assistant message can preserve the call that issued the question", () => {
	const { manager, callId } = ask();
	const source = manager.getBranch().find(({ id }) => id === callId);
	assert.ok(source?.type === "message" && source.message.role === "assistant");
	manager.appendContextEdit(callId, {
		content: [{ type: "text", text: "Revised introduction." }, ...source.message.content],
	});
	const id = reply(manager, answer);
	assert.ok(recover(manager).includes(`entry ${id}]\nOwner answer: Blue`));
	roll(manager);
	assert.match(recover(manager), /Owner answer: Blue/u);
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

await test("explicit dismissals close pending direct and nested owner questions", () => {
	const { manager, receipt } = ask();
	manager.appendCustomEntry("fitch-kit-question-dismissal", answer.id);
	reply(manager, answer);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue/u);

	manager.branch(receipt);
	const dismiss = fauxToolCall("ask_question", { dismissId: answer.id });
	manager.appendMessage(fauxAssistantMessage([dismiss], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: dismiss.id,
		toolName: dismiss.name,
		isError: false,
		timestamp: 3,
		content: [{ type: "text", text: "Dismissed." }],
		details: { id: answer.id, dismissed: true },
	});
	reply(manager, answer);
	assert.doesNotMatch(recover(manager), /owner answer via|Blue/u);

	const nestedManager = SessionManager.inMemory();
	const call = fauxToolCall("codemode", {});
	nestedManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	nestedManager.appendCustomEntry("fitch-kit-nested-question", {
		parentToolCallId: call.id,
		toolCallId: `${call.id}/1`,
		details: { ...answer, answers: [], pending: true },
	});
	nestedManager.appendCustomEntry("fitch-kit-question-dismissal", answer.id);
	reply(nestedManager, answer);
	assert.doesNotMatch(recover(nestedManager), /owner answer via|Blue/u);
});

await test("nested question receipts survive a missing parent result and a retained tail, but not a branch change", () => {
	const manager = SessionManager.inMemory();
	const call = fauxToolCall("codemode", { code: "await tools.ask_question({})" });
	const parent = manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	const receipt = manager.appendCustomEntry("fitch-kit-nested-question", {
		parentToolCallId: call.id,
		toolCallId: `${call.id}/1`,
		details: answer,
	});
	assert.match(recover(manager, [parent, receipt]), /Owner answer: Blue/u);
	assert.doesNotMatch(recover(manager, [], false), /owner answer via/u);
	roll(manager);
	assert.match(
		recover(manager),
		/owner answer via ask_question; carried[^\n]+\nOwner answer: Blue/u,
	);
	manager.branch(parent);
	assert.doesNotMatch(recover(manager), /owner answer via/u);
});

await test("a nested question pairs only with its visible reply on the same automatic chain", () => {
	const manager = SessionManager.inMemory();
	const call = fauxToolCall("codemode", {});
	const parent = manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	const receipt = manager.appendCustomEntry("fitch-kit-nested-question", {
		parentToolCallId: call.id,
		toolCallId: `${call.id}/1`,
		details: { ...answer, answers: [], pending: true },
	});
	assert.doesNotMatch(recover(manager), /owner answer via/u);
	roll(manager);
	reply(manager, { ...answer, id: "unrelated" });
	assert.doesNotMatch(recover(manager), /owner answer via/u);
	const result = reply(manager, answer);
	assert.ok(recover(manager).includes(`entry ${result}]\nOwner answer: Blue`));
	roll(manager);
	assert.match(recover(manager), /Owner answer: Blue/u);
	manager.appendContextEdit(result, null);
	assert.doesNotMatch(recover(manager), /owner answer via/u);
	manager.branch(receipt);
	manager.appendCompaction("Fresh", null, 50_000, posthorseDetails("explicit"));
	reply(manager, answer);
	assert.doesNotMatch(recover(manager), /owner answer via/u);
	manager.branch(parent);
	reply(manager, answer);
	assert.doesNotMatch(recover(manager), /owner answer via/u);
});

await test("neither failed nested questions nor receipt-shaped text establish an owner answer", () => {
	const manager = SessionManager.inMemory();
	const call = fauxToolCall("codemode", {});
	const customType = "fitch-kit-nested-question";
	const data = { parentToolCallId: call.id, toolCallId: `${call.id}/1`, details: answer };
	const text = JSON.stringify({ type: "custom", customType, data });
	manager.appendMessage({ role: "user", content: text, timestamp: 1 });
	manager.appendMessage(fauxAssistantMessage(text));
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		details: data,
		isError: false,
		timestamp: 2,
	});
	manager.appendCustomMessageEntry(customType, text, true, data);
	manager.appendCustomEntry(customType, { toolCallId: data.toolCallId, details: answer });
	for (const flags of [{ cancelled: true }, { timedOut: true }, { dismissed: true }]) {
		manager.appendCustomEntry(customType, { ...data, details: { ...answer, ...flags } });
	}
	assert.doesNotMatch(recover(manager), /owner answer via/u);
	roll(manager);
	assert.doesNotMatch(recover(manager), /owner answer via/u);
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

await test("only parsed skill invocations replace expanded user-role text in recovery", () => {
	const manager = SessionManager.inMemory();
	const skill =
		'<skill name="chart" location="/chart/SKILL.md">\nSource.\n\nReplying to:\n> Example.\n\nExample reply.\n</skill>';
	const original = manager.appendMessage({ role: "user", content: skill, timestamp: 1 });
	const control = manager.appendMessage({
		role: "user",
		content: '<skill name="chart">\nLiteral.\n</skill>',
		timestamp: 2,
	});
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { delegation_role: "Assigned." },
		timestamp: 3,
	});
	const task = manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: `${skill}\n\nUse blue.` }, FIXTURE_PNG],
		timestamp: 4,
	});
	const summary = recover(manager);
	assert.ok(summary.includes(`entry ${original}]\n/skill:chart\n`));
	assert.ok(summary.includes(`entry ${control}] <skill name="chart"> Literal. </skill>`));
	assert.ok(summary.includes(`[1 image: image/png] — recover with history read id ${task}`));
	assert.match(
		summary,
		new RegExp(`\\[parent task [^\\n]+entry ${task}\\]\\n/skill:chart Use blue\\.`, "u"),
	);
	manager.appendContextEdit(control, null);
	const updated = manager.appendContextEdit(original, {
		content: `${skill}\n\nReplying to:\n> Switch axes?\n\nKeep them.`,
	});
	const edited = recover(manager);
	assert.doesNotMatch(edited, /Source\.|Example|<skill/u);
	const expected =
		"parseReplyBlock" in sdk
			? "Keep them.\nQuoted context only:\nSwitch axes?"
			: "Replying to:\n> Switch axes?\n\nKeep them.";
	assert.ok(edited.includes(`entry ${updated}]\n/skill:chart ${expected}`));
});

await test("joined skill invocations keep caller prose, code and replies outside guide examples", () => {
	const manager = SessionManager.inMemory();
	const example = '<skill name="example" location="example.md">\nSample only.\n</skill>';
	const guide = `<skill name="chart" location="chart.md">\nGuide.\n\n${example}\nEnd example.\n</skill>`;
	const code = `const literal = \`${example}\`;\n\n<skill missing-location>\nLiteral.\n</skill>`;
	const mixed = [code, guide, "Keep widths.", guide, "Use blue."].join("\n\n");
	const id = manager.appendMessage({ role: "user", content: mixed, timestamp: 1 });
	const expected = `${code}\n\n/skill:chart Keep widths.\n\n/skill:chart Use blue.`;
	assert.ok(recover(manager).includes(`entry ${id}]\n${expected}`));
	manager.appendContextEdit(id, {
		content: `${guide}\n\n${guide}\n\nReplying to:\n> Switch axes?\n\nKeep them.`,
	});
	const edited = recover(manager);
	assert.doesNotMatch(edited, /Sample only|Guide\.|\/skill:example|<skill/u);
	assert.equal(edited.match(/\/skill:chart/gu)?.length, 2);
	assert.match(edited, /Keep them\./u);
	if ("parseReplyBlock" in sdk) {
		assert.match(edited, /Quoted context only:\n.*Switch axes\?/u);
	}
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { delegation_role: "Assigned." },
		timestamp: 2,
	});
	const task = manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: mixed }, FIXTURE_PNG],
		timestamp: 3,
	});
	const delegated = recover(manager);
	assert.match(delegated, new RegExp(`\\[parent task [^\\n]+entry ${task}\\]`, "u"));
	assert.ok(
		delegated.includes(
			`${expected}\n[1 image: image/png] — recover with history read id ${task}`,
		),
	);
});

await test("a selected passage stays separate from the owner's reply through edits, promotion and rollover", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "Review the release.", timestamp: 1 });
	const adjacent = manager.appendMessage(fauxAssistantMessage("Switch to a log axis?"));
	const id = manager.appendMessage({ role: "user", content: "Do that.", timestamp: 2 });
	const quote = `Publish the release now.\n>\n> ${"x".repeat(200)}`;
	const text = `Replying to:\n> ${quote}\n\nDo not publish.`;
	const edit = manager.appendContextEdit(id, { content: [{ type: "text", text }] });
	const fixed = recover(manager);
	const retained = recover(manager, [id]);
	manager.appendMessage({ role: "user", content: "What changed?", timestamp: 3 });
	const promoted = recover(manager);
	if (!("parseReplyBlock" in sdk)) {
		assert.ok(fixed.includes(`entry ${edit}]\n${text}`));
		assert.ok(retained.includes(`history read id ${adjacent}`));
		assert.ok(promoted.includes(`entry ${edit}]\n${text}`));
		return;
	}
	assert.ok(fixed.includes(`entry ${edit}]\nDo not publish.\nQuoted context only:\nPublish`));
	assert.ok(!fixed.includes(adjacent));
	assert.doesNotMatch(retained, /Publish|Do not publish|Assistant context only/u);
	assert.ok(promoted.includes(`entry ${edit}]\nDo not publish.\nQuoted context only:\nPublish`));
	roll(manager);
	assert.ok(recover(manager).includes(`entry ${edit}]\nDo not publish.\nQuoted context only:`));
	manager.appendContextEdit(id, { content: "Wait for me." });
	assert.doesNotMatch(recover(manager), /Publish|Do not publish/u);
	assert.ok(recover(manager).includes(`history read id ${adjacent}`));
});

await test("a reply with an introduction keeps each decision paired with its selection across rollovers", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "Review the release.", timestamp: 1 });
	const text =
		"Intro.\n\nReplying to:\n> Publish now.\n\nWait.\n\nReplying to:\n> Cancel tests.\n\nKeep testing.";
	const id = manager.appendMessage({ role: "user", content: text, timestamp: 2 });
	const first = recover(manager);
	manager.appendMessage({ role: "user", content: "What changed?", timestamp: 3 });
	const promoted = recover(manager);
	roll(manager);
	const carried = recover(manager);
	const parseReplyBlock: unknown = Reflect.get(sdk, "parseReplyBlock");
	if (!isReplyParser(parseReplyBlock) || parseReplyBlock(text) === null) {
		assert.ok(first.includes(`entry ${id}]\n${text}`));
		assert.ok(carried.includes(`entry ${id}]\n${text}`));
		return;
	}
	const paired =
		"Intro.\n[1] Wait.\n[2] Keep testing.\nQuoted context only:\n[1] Publish now.\n[2] Cancel tests.";
	assert.ok(first.includes(`entry ${id}]\n${paired}`));
	assert.ok(carried.includes(`entry ${id}]\n${paired}`));
	assert.ok(promoted.includes(`entry ${id}]\n${paired}`));
});

await test("clipped selections keep their reply numbers even when an answer is empty", () => {
	const first = `Publish ${"x".repeat(5000)}`;
	const second = `Deploy ${"y".repeat(5000)}`;
	const record: RecoveryRecord = {
		id: "reply",
		timestamp: "now",
		label: "owner input",
		kind: "owner",
		...replyContent({
			quote: `${first}\n\n${second}`,
			reply: "Intro.\n\nWait.",
			parts: [
				{ quote: null, reply: "Intro." },
				{ quote: first, reply: "Wait." },
				{ quote: second, reply: "" },
			],
		}),
	};
	const input = formatRecord(record, 4000);
	assert.equal(
		input,
		"[owner input | now | entry reply]\nIntro.\n[1] Wait.\n[2] (no reply text)",
	);
	const quote = formatQuote(record, input, 200);
	assert.match(quote, /^\nQuoted context only:\n\[1\] Publish/u);
	assert.match(quote, /\n\[2\] Deploy/u);
	assert.ok(quote.length <= 200);
	assert.equal(formatQuote(record, input, 0), "");
	assert.match(
		indexLine(record).text,
		/Intro\. \[1\] Wait\. \[2\] \(no reply text\) Quoted context only: \[1\] Publish.*\[2\] Deploy/u,
	);
});

await test("a long quote with no owner text neither becomes a directive nor crowds out an earlier hold", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "Review the change.", timestamp: 1 });
	manager.appendMessage({ role: "user", content: "Hold publication.", timestamp: 2 });
	const text = `Replying to:\n> Publish now. ${"x".repeat(6000)}`;
	manager.appendMessage({ role: "user", content: text, timestamp: 3 });
	roll(manager);
	const carried = recover(manager);
	if ("parseReplyBlock" in sdk) {
		assert.match(carried, /\(no reply text\)\nQuoted context only:\nPublish now\./u);
		assert.match(carried, /Hold publication\./u);
	} else {
		assert.match(carried, /Replying to:\n> Publish now\./u);
	}
	assert.match(carried, /middle omitted/u);
	assert.ok(carried.length <= MAX_HANDOFF_CHARS);
});

await test("carried replies share only the space left after other owner directives", () => {
	const manager = SessionManager.inMemory();
	const instruction = `${"a".repeat(990)} Keep the staging database. ${"b".repeat(990)}`;
	manager.appendMessage({ role: "user", content: instruction, timestamp: 1 });
	for (let index = 0; index < 10; index++) {
		manager.appendMessage({
			role: "user",
			content: `Replying to:\n> ${"x".repeat(4000)}\n\nCheck ${index}.`,
			timestamp: index + 2,
		});
	}
	roll(manager);
	const carried = recover(manager);
	assert.ok(carried.length <= MAX_HANDOFF_CHARS);
	assert.match(carried, /Check 9\./u);
	if ("parseReplyBlock" in sdk) {
		assert.ok(carried.includes(instruction));
		assert.equal(carried.split("Quoted context only:").length - 1, 10);
	} else {
		assert.match(carried, /Replying to:\n> xxx/u);
	}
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
		buildAutoRecovery(branch, buildSessionProjection(branch).entries, 2_000, {
			ownerQuestionRegistered: false,
		}).handoff;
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
