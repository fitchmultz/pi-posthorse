import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	forkFixture,
	lastToolResult,
	messageEntry,
	registerDump,
	textOf,
	toolTurn,
} from "../host-helpers.ts";
import { requireValue } from "../harness.ts";
import { boundaries, fixture, overflow } from "./official-host-helpers.ts";

function chartFixture(t: TestContext) {
	return fixture(t, {
		fileExtension: true,
		keepRecentTokens: 0,
		extension(pi) {
			pi.on("resources_discover", ({ cwd }) => {
				const dir = join(cwd, "chart");
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "SKILL.md"),
					`---\nname: chart\ndescription: Draw a chart.\n---\n${"Detail. ".repeat(750)}SKILL_PALETTE`,
				);
				return { skillPaths: [dir] };
			});
		},
	});
}

await test("rollover restores a skill invocation and history keeps the expanded source separate", async (t) => {
	const h = await chartFixture(t);
	h.faux.setResponses([fauxAssistantMessage("Received.")]);
	await h.session.prompt("/skill:chart Use violet.");
	const entry = messageEntry(
		h.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "user"),
	);
	const raw = textOf(entry.message);
	assert.equal(codingAgent.parseSkillBlock(raw)?.userMessage, "Use violet.");
	const offset = "[user] ".length + raw.indexOf("Use violet.");
	const calls = [
		fauxToolCall("history", { op: "search", query: "SKILL_PALETTE" }),
		fauxToolCall("history", { op: "read", id: entry.id }),
		fauxToolCall("history", { op: "search", query: "Use violet.", all: true }),
		fauxToolCall("history", { op: "read", id: entry.id, offset }),
	];
	h.faux.setResponses([overflow(), toolTurn(...calls), fauxAssistantMessage("Recovered.")]);
	await h.session.prompt("Continue.");
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.ok(summary.includes(`entry ${entry.id}]\n/skill:chart Use violet.`));
	assert.doesNotMatch(summary, /SKILL_PALETTE|<skill |Detail\./u);
	const [search, read, args, continued] = calls.map(({ id }) =>
		lastToolResult(h.sessionManager, { toolCallId: id }),
	);
	for (const result of [search, read, args, continued]) {
		assert.equal(result?.isError, false, textOf(result));
	}
	assert.match(textOf(search), /skill source[^\n]+SKILL_PALETTE/u);
	assert.ok(textOf(read).includes(`[skill source; arguments from char ${offset}]`));
	assert.ok(textOf(read).includes(raw));
	assert.match(textOf(args), /\[match in skill arguments\]/u);
	assert.match(textOf(continued), /\[skill arguments\].*\[user\].* Use violet\.$/u);
});

await test("rollover restores each expanded command after Pi joins queued prompts", async (t) => {
	const h = await chartFixture(t);
	await h.session.steer("/skill:chart");
	await h.session.followUp("/skill:chart Use violet.");
	const { steering, followUp } = h.session.clearQueue();
	const joined = [...steering, ...followUp].join("\n\n");
	h.faux.setResponses([
		fauxAssistantMessage("Received."),
		overflow(),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt(joined);
	await h.session.prompt(`Keep the title.\n\n${requireValue(followUp[0])}`);
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.doesNotMatch(summary, /SKILL_PALETTE|<skill |Detail\./u);
	assert.ok(summary.includes("/skill:chart\n\n/skill:chart Use violet."));
	assert.ok(summary.includes("Keep the title.\n\n/skill:chart Use violet."));
});

await test("rollover distinguishes inherited owner requests, delegated work and direct input after delegation", async (t) => {
	const parent = await fixture(t);
	parent.faux.setResponses([fauxAssistantMessage("Received.")]);
	await parent.session.prompt("Original request.");
	let delegated = true;
	const h = await forkFixture(t, parent, {
		fileExtension: true,
		keepRecentTokens: 0,
		afterExtension(pi) {
			pi.on("before_agent_start", (event) => {
				if (delegated) {
					const { sections } = event.systemPromptOptions;
					sections["delegation_role"] = "A parent agent assigned this work.";
				}
			});
		},
	});
	h.faux.setResponses([
		fauxAssistantMessage("Starting."),
		fauxAssistantMessage("Finishing."),
		fauxAssistantMessage("Done."),
		overflow(),
		fauxAssistantMessage("Recovered."),
	]);
	const fromParent = { expandPromptTemplates: true, origin: { kind: "parent" as const } };
	await h.session.prompt("Initial assignment.", fromParent);
	await h.session.prompt("Follow-up assignment.", fromParent);
	delegated = false;
	await h.session.prompt("Direct follow-up.");
	await h.session.prompt("Trigger recovery.");
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.match(summary, /\[owner input [^\n]+\]\nOriginal request\./);
	assert.match(summary, /\[parent task [^\n]+\] Initial assignment\./);
	assert.match(summary, /\[parent task [^\n]+\] Follow-up assignment\./);
	assert.match(summary, /\[owner input [^\n]+\]\s+Direct follow-up\./);
});

for (const start of ["explicit", "automatic", "replaced owner", "omitted owner"]) {
	await test(`automatic chains preserve durable intent (${start})`, async (t) => {
		let editId: string | undefined;
		const h = await fixture(t, {
			extension(pi) {
				registerDump(pi, { size: start === "explicit" ? 350_000 : [600_000, 350_000] });
				pi.on("turn_end", (event) => {
					if (
						(start === "replaced owner" || start === "omitted owner") &&
						boundaries(h).length === 1 &&
						event.toolResults.some((result) => result.toolName === "dump")
					) {
						const owner = h.sessionManager
							.getBranch()
							.find(
								(entry) =>
									entry.type === "message" && entry.message.role === "user",
							);
						editId = h.sessionManager.appendContextEdit(
							requireValue(owner).id,
							start === "omitted owner"
								? null
								: { content: "REPLACED_OWNER_INTENT: no bash." },
						);
					}
				});
			},
		});
		h.faux.setResponses([
			toolTurn(
				start === "explicit"
					? fauxToolCall("new_context", {
							handoff: "EXPLICIT_APPROVED_HANDOFF: continue without bash.",
						})
					: fauxToolCall("dump", {}),
			),
			toolTurn(fauxToolCall("dump", {})),
			...(start === "explicit" ? [toolTurn(fauxToolCall("dump", {}))] : []),
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("ORIGINAL_OWNER_INTENT: inspect without bash.");
		const records = boundaries(h);
		const last = requireValue(records.at(-1)).summary;
		assert.equal(records.length, start === "explicit" ? 3 : 2);
		assert.equal(h.faux.state.callCount, start === "explicit" ? 4 : 3);
		assert.ok(last.length <= 20_000);
		assert.match(last, /Earlier automatic records skipped/);
		assert.ok(last.includes(requireValue(records.at(-2)).id));
		assert.doesNotMatch(last, /Prior automatic recovery text is not nested/);
		if (start === "explicit") {
			assert.match(last, /EXPLICIT_APPROVED_HANDOFF: continue without bash/);
			assert.ok(last.includes(requireValue(records[0]).id));
			assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT/);
		} else if (start === "omitted owner") {
			assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT|carried from an earlier window/);
		} else {
			const owner = h.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "user");
			assert.match(last, /Selected tasks and coordination inputs \(chronological\):/);
			assert.match(
				last,
				/owner input; carried from an earlier window, possibly already handled; not current progress/,
			);
			assert.ok(last.includes(requireValue(owner).timestamp));
			if (start === "replaced owner") {
				assert.match(last, /REPLACED_OWNER_INTENT: no bash/);
				assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT/);
				assert.ok(last.includes(`entry ${requireValue(editId)}`));
			} else {
				assert.match(last, /ORIGINAL_OWNER_INTENT: inspect without bash/);
				assert.ok(last.includes(`entry ${requireValue(owner).id}`));
			}
		}
		const firstDump = h.sessionManager
			.getBranch()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "dump",
			);
		assert.ok(
			!last.includes(requireValue(firstDump).id),
			"older automatic tool evidence is never nested",
		);
	});
}

await test("a short owner follow-up keeps the original request in the next automatic record", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			registerDump(pi, { size: [600_000, 350_000] });
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Stopped before the work was done."),
	]);
	await h.session.prompt("ORIGINAL_OWNER_INTENT: inspect without bash.");
	assert.equal(boundaries(h).length, 2);
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("Done.")]);
	await h.session.prompt("Continue.");
	const records = boundaries(h);
	assert.equal(records.length, 3);
	const last = requireValue(records.at(-1)).summary;
	assert.match(
		last,
		/owner input; carried from an earlier window, possibly already handled; not current progress/,
	);
	assert.match(last, /ORIGINAL_OWNER_INTENT: inspect without bash/);
});
