import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { MessageLike } from "../../src/core-contracts.ts";
import {
	RECOVERY_EVIDENCE_EVENT,
	recoveryEvidenceCollector,
	type EventHost,
} from "../../src/host.ts";
import { isCallable, record } from "../harness.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";

function entry(id: string, message: MessageLike) {
	return { type: "message", id, message };
}

const directive = "Keep the report private until I approve it.";
const prefix = "\n\nExtension evidence (non-authoritative, possibly stale; verify live state):\n";
const entries = [
	entry("write-call", {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "write",
				name: "notes",
				arguments: { op: "write", path: "task.md", content: "Review the draft." },
			},
		],
	}),
	entry("receipt", {
		role: "toolResult",
		toolName: "notes",
		toolCallId: "write",
		isError: false,
		content: "Wrote /workspace/.pi/notes/task.md",
	}),
	entry("question", { role: "assistant", stopReason: "stop", content: "May I publish?" }),
	entry("owner", { role: "user", content: directive }),
];
const projected = entries.map((sourceEntry) => ({ sourceEntry, messages: [sourceEntry.message] }));
const options = {
	ownerQuestionRegistered: false,
	// Fill the working-set reserve so the baseline can also serve as an exact-fit budget.
	fileOps: { read: Array.from({ length: 50 }, (_, i) => `/workspace/file-${i}.ts`) },
};
const maxChars = 4_000;

const ctx = { cwd: "/workspace", sessionManager: { getSessionId: () => "session" } };
function listener(receive: (add: (section: unknown) => void) => void, cwd?: string) {
	const requests: Record<string, unknown>[] = [];
	const events: EventHost = {
		emit(event, data) {
			const request = record(data);
			if (event === "pi-change-working-dir:resolve-execution-cwd") {
				request["result"] = { cwd };
			} else if (event === RECOVERY_EVIDENCE_EVENT) {
				requests.push(request);
				const { addSection } = request;
				assert.ok(isCallable(addSection));
				receive(addSection);
			}
		},
	};
	return { requests, collectEvidence: recoveryEvidenceCollector(events, ctx) };
}
await test("zero listeners, invalid responses and a failing event leave recovery byte-for-byte unchanged", () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	const none = recoveryEvidenceCollector(createEventBus(), ctx);
	const invalid = listener((add) => {
		for (const value of ["", " \n ", null, 3, {}, "x".repeat(1_201)]) {
			add(value);
		}
	});
	const broken = listener((add) => {
		add("partial");
		throw new Error("broken listener");
	});
	for (const collectEvidence of [none, invalid.collectEvidence, broken.collectEvidence]) {
		assert.deepEqual(
			buildAutoRecovery(entries, projected, maxChars, { ...options, collectEvidence }),
			baseline,
		);
	}
	assert.equal(broken.requests.length, 1);
	assert.equal(invalid.requests.length, 1);
});

await test("only whole synchronous sections fit, once each in listener order, including their separators", async () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	const { requests, collectEvidence } = listener((add) => {
		add(" \n first ");
		add("first");
		add("x".repeat(1_194));
		add("z".repeat(1_193));
		add("overflow");
		queueMicrotask(() => add("late"));
	}, "/execution");
	const { handoff } = buildAutoRecovery(entries, projected, maxChars, {
		...options,
		collectEvidence,
	});
	await Promise.resolve();
	assert.equal(handoff, baseline.handoff + prefix + "first\n\n" + "z".repeat(1_193));
	assert.equal(requests.length, 1);
	assert.ok(Object.isFrozen(requests[0]));
	assert.deepEqual(requests[0], {
		version: 1,
		sessionId: "session",
		cwd: "/execution",
		maxChars: 1200,
		branchLeafId: "owner",
		chainStartId: "write-call",
		addSection: requests[0]?.["addSection"],
	});
});

await test("asynchronous additions are ignored even with room; an invalid execution directory falls back to the session", async () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	let late = false;
	const { requests, collectEvidence } = listener((add) => {
		queueMicrotask(() => {
			add("late");
			late = true;
		});
	}, "relative");
	const recovery = buildAutoRecovery(entries, projected, maxChars, {
		...options,
		collectEvidence,
	});
	await Promise.resolve();
	assert.equal(late, true);
	assert.equal(requests[0]?.["cwd"], ctx.cwd);
	assert.deepEqual(recovery, baseline);
});

await test("branch metadata uses the current chain after a reset, including nullable leaves", () => {
	const { requests, collectEvidence } = listener((add) => add("extra"));
	const reset = {
		type: "compaction",
		id: "reset",
		details: { posthorse: 1, reason: "explicit" },
		summary: "Fresh.",
	};
	const rollover = {
		type: "compaction",
		id: "auto",
		details: { posthorse: 1, reason: "threshold" },
		summary: "Automatic context rollover recovery record.",
	};
	buildAutoRecovery([], [], maxChars, { ...options, collectEvidence });
	buildAutoRecovery([...entries, reset], [], maxChars, { ...options, collectEvidence });
	buildAutoRecovery(
		[reset, ...entries, rollover, entry("newest", { role: "user", content: "Continue." })],
		[],
		maxChars,
		{ ...options, collectEvidence },
	);
	assert.deepEqual(
		requests.map(({ chainStartId, branchLeafId }) => [chainStartId, branchLeafId]),
		[
			[null, null],
			[null, "reset"],
			["write-call", "newest"],
		],
	);
});

await test("the header and evidence use only slack after notes, working set and history links", () => {
	const baseline = buildAutoRecovery(entries, projected, maxChars, options);
	assert.ok(baseline.handoff.includes(directive));
	assert.equal(baseline.primaryNotePath, "/workspace/.pi/notes/task.md");
	assert.match(baseline.handoff, /Working set \([\s\S]+history read id question$/u);
	const limit = baseline.handoff.length;
	const { requests, collectEvidence } = listener((add) => {
		add("x".repeat(101));
		add("y".repeat(100));
	});
	for (const extra of [0, prefix.length]) {
		assert.deepEqual(
			buildAutoRecovery(entries, projected, limit + extra, { ...options, collectEvidence }),
			baseline,
		);
	}
	assert.equal(requests.length, 0);
	const { handoff } = buildAutoRecovery(entries, projected, limit + prefix.length + 100, {
		...options,
		collectEvidence,
	});
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.["maxChars"], 100);
	assert.equal(handoff, baseline.handoff + prefix + "y".repeat(100));
});

await test("an owner request can use the whole record before optional extension evidence", () => {
	const sourceEntry = entry("owner", {
		role: "user",
		content: `Review ${"the draft ".repeat(200)}but do not publish.`,
	});
	const { requests, collectEvidence } = listener((add) => add("extra"));
	const { handoff } = buildAutoRecovery(
		[sourceEntry],
		[{ sourceEntry, messages: [sourceEntry.message] }],
		1_000,
		{
			ownerQuestionRegistered: false,
			collectEvidence,
		},
	);
	assert.equal(handoff.length, 1_000);
	assert.match(handoff, /entry owner\]\nReview [\s\S]+but do not publish\.$/u);
	assert.equal(requests.length, 0);
});

await test("expanding index previews get every remaining character before extension evidence", () => {
	const branch = [
		entry("initial", { role: "user", content: "Review the draft." }),
		entry("middle", { role: "user", content: `Check ${"x".repeat(6_000)} references.` }),
		...entries,
	];
	const projection = branch.map((sourceEntry) => ({
		sourceEntry,
		messages: [sourceEntry.message],
	}));
	const baseline = buildAutoRecovery(branch, projection, maxChars, options);
	assert.match(baseline.handoff, /entry middle\] Check x{120,}/u);
	assert.equal(baseline.handoff.length, maxChars);
	const { requests, collectEvidence } = listener((add) => add("extra"));
	assert.deepEqual(
		buildAutoRecovery(branch, projection, maxChars, { ...options, collectEvidence }),
		baseline,
	);
	assert.equal(requests.length, 0);
});
