import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AUTO_HANDOFF_PREFIX,
	BOUNDARY_TYPE,
	EMPTY_HANDOFF,
	posthorseDetails,
} from "../../src/core-contracts.ts";
import { requireValue } from "../harness.ts";
import { commandFixture } from "./new-context-command-fixture.ts";

import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { observeSessionStart } from "../../src/host.ts";

await test("headless commands route unchanged and follow-up notices to info and capacity refusals to error", async (t) => {
	const info: string[] = [];
	const errors: string[] = [];
	t.mock.method(console, "info", (message: string) => {
		info.push(message);
	});
	t.mock.method(console, "error", (message: string) => {
		errors.push(message);
	});
	const f = await commandFixture({ contextWindow: 28_000 });
	await f.run("new-context", "", { hasUI: false });
	await f.run("new-context", "x".repeat(60_000), { hasUI: false });
	await f.run("new-context", "continue", { hasUI: false });
	assert.deepEqual(info, [
		"Context is already fresh.",
		"Context is already fresh; sending your message.",
	]);
	assert.deepEqual(errors, [
		"Too little context capacity for this follow-up message. Shorten the message and retry.",
	]);
	assert.deepEqual(f.notices, []);
	assert.deepEqual(
		f.sent.map(({ message }) => message),
		["continue"],
	);
});

for (const command of ["new-context", "rollover"] as const) {
	await test(`/${command} skips empty, system-only and sole explicit checkpoints`, async () => {
		const f = await commandFixture();
		await f.run(command);
		f.manager.appendMessage({ role: "system", content: "Session instructions.", timestamp: 1 });
		await f.run(command);
		f.seed();
		const sentinel = f.manager.appendCustomEntry(BOUNDARY_TYPE, {});
		f.manager.appendCustomEntry("audit-log", { note: "inert metadata" });
		f.manager.appendCompaction(EMPTY_HANDOFF, sentinel, 100, posthorseDetails("explicit"));
		await f.run(command, "  Start working.  ");
		assert.deepEqual(
			f.notices.map((n) => n.message),
			[
				"Context is already fresh.",
				"Context is already fresh.",
				"Context is already fresh; sending your message.",
			],
		);
		assert.deepEqual(f.compactions, []);
		assert.deepEqual(f.sent, [
			{
				message: "Start working.",
				options: { deliverAs: "followUp", origin: { kind: "unknown" } },
			},
		]);
	});
}

await test("/new-context sends a follow-up in a fresh window with unknown context capacity", async () => {
	const f = await commandFixture();
	await f.run("new-context", "continue", { getContextUsage: () => undefined });
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, [
		{ message: "continue", options: { deliverAs: "followUp", origin: { kind: "unknown" } } },
	]);
});

await test("/rollover skips an unchanged retained tail even after metadata and a system update", async () => {
	const f = await commandFixture({ contextWindow: 30_000 });
	const first = f.seed();
	f.manager.appendMessage({ role: "user", content: "x".repeat(24_000), timestamp: 3 });
	f.manager.appendCompaction(AUTO_HANDOFF_PREFIX, first, 100, posthorseDetails("rollover"));
	f.manager.appendCustomEntry("audit", {});
	f.manager.appendMessage({ role: "system", content: "New policy.", timestamp: 4 });
	await f.run("rollover");
	await f.run("rollover", "continue");
	await f.run("rollover", "x".repeat(28_000));
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, [
		{ message: "continue", options: { deliverAs: "followUp", origin: { kind: "unknown" } } },
	]);
	assert.deepEqual(
		f.notices.map((n) => n.level),
		["info", "info", "error"],
	);
	assert.match(requireValue(f.notices[0]).message, /No new messages/);
});

await test("manual Posthorse commands are unavailable on tool-only hosts before calling compact", async () => {
	const f = await commandFixture();
	f.seed();
	observeSessionStart({ toolHost: true }, f.context);
	for (const command of ["new-context", "rollover"] as const) {
		await f.run(command, "do not send");
	}
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, []);
	assert.deepEqual(
		f.notices.map(({ message }) => message),
		[
			"/new-context is unavailable on tool-only hosts.",
			"/rollover is unavailable on tool-only hosts.",
		],
	);
});

await test("/rollover locates the active new_context availability and distinguishes invalid settings", async () => {
	const unsupported = await commandFixture({ contextWindow: 8_192 });
	await unsupported.run("rollover");
	assert.doesNotMatch(
		requireValue(unsupported.notices[0]).message,
		/new_context remains available/u,
	);
	const invalid = await commandFixture({ reserveTokens: NaN });
	await invalid.run("rollover");
	assert.match(
		requireValue(invalid.notices[0]).message,
		/invalid compaction settings.*reserveTokens/u,
	);
});

for (const command of ["new-context", "rollover"] as const) {
	await test(`/${command} rejects busy and missing-model requests before changing anything`, async () => {
		const f = await commandFixture();
		const leaf = f.seed();
		await f.run(command, "do not send", { isIdle: () => false });
		await f.run(command, "", { model: undefined });
		assert.deepEqual(f.notices, [
			{
				message: `Wait for the current turn or compaction to finish, then run /${command}.`,
				level: "warning",
			},
			{ message: `Select a model before running /${command}.`, level: "error" },
		]);
		assert.deepEqual(f.compactions, []);
		assert.deepEqual(f.sent, []);
		assert.equal(f.manager.getLeafId(), leaf);
	});
}

for (const [command, error, followUp, message] of [
	[
		"new-context",
		"Already compacted",
		"do not send",
		"No new messages follow the last checkpoint. Your context is unchanged; no message was sent.",
	],
	[
		"new-context",
		"Nothing to compact (session too small)",
		"",
		"Pi found no earlier safe cut to compact. Your context is unchanged.",
	],
	[
		"rollover",
		"Nothing to compact (session too small)",
		"do not send",
		"Pi found no earlier safe cut to compact. Your context is unchanged; no message was sent.",
	],
] as const) {
	await test(`/${command} reports Pi's ${error} refusal`, async () => {
		const f = await commandFixture({ keepRecentTokens: command === "rollover" ? 0 : 1 });
		const kept = f.seed();
		if (error === "Already compacted") {
			f.manager.appendMessage({ role: "user", content: "Tail", timestamp: 3 });
			f.manager.appendCompaction(
				AUTO_HANDOFF_PREFIX,
				kept,
				100,
				posthorseDetails("rollover"),
			);
		}
		const running = f.run(command, followUp);
		requireValue(f.compactions[0]?.onError)(new Error(error));
		await running;
		assert.deepEqual(f.notices, [{ message, level: "warning" }]);
		assert.deepEqual(f.sent, []);
	});
}

for (const command of ["new-context", "rollover"] as const) {
	await test(`/${command} refuses oversized follow-ups before any compaction or send`, async () => {
		const f = await commandFixture({ contextWindow: 30_000 });
		await f.run(command, "x".repeat(60_000));
		f.seed();
		await f.run(command, "x".repeat(60_000));
		f.manager.appendCompaction(
			`${EMPTY_HANDOFF}\n\n${"n".repeat(4_000)}`,
			null,
			100,
			posthorseDetails("explicit"),
		);
		await f.run(command, "x".repeat(48_000));
		assert.deepEqual(f.compactions, []);
		assert.deepEqual(f.sent, []);
		assert.deepEqual(
			f.notices.map((n) => n.level),
			["error", "error", "error"],
		);
	});
}

await test("/rollover rejects insufficient recovery capacity before asking Pi to compact", async () => {
	const small = await commandFixture({ contextWindow: 20_000 });
	small.seed();
	await small.run("rollover", "do not send");
	assert.match(requireValue(small.notices[0]).message, /10,000/);
	assert.deepEqual(small.compactions, []);
	assert.deepEqual(small.sent, []);

	const f = await commandFixture({ contextWindow: 27_384 });
	f.seed();
	await f.run("rollover", "x".repeat(42_000));
	assert.match(requireValue(f.notices[0]).message, /Shorten the message/);
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, []);
});

for (const [name, command, args, reserveTokens, systemPrompt, advice] of [
	[
		"unsupported rollover with follow-up",
		"rollover",
		"x".repeat(42_000),
		95_000,
		"",
		/Shorten the message/u,
	],
	[
		"follow-up no longer fits rollover",
		"rollover",
		"x".repeat(42_000),
		89_000,
		"",
		/Shorten the message/u,
	],
	["unsupported rollover without follow-up", "rollover", "", 95_000, "", /larger-context model/u],
	[
		"follow-up no longer fits reset",
		"new-context",
		"x".repeat(42_000),
		89_500,
		"",
		/Shorten the message/u,
	],
	[
		"system prompt fills the smaller reset window",
		"new-context",
		"",
		89_500,
		"s".repeat(38_000),
		/Lower compaction\.reserveTokens/u,
	],
] as const) {
	await test(`rechecks prepared capacity: ${name}`, async () => {
		const f = await commandFixture({ systemPrompt });
		f.seed();
		const running = f.run(command, args);
		const request = requireValue(f.compactions[0]);
		assert.deepEqual(await f.prepare(request.customInstructions, { reserveTokens }), {
			cancel: true,
		});
		requireValue(request.onError)(new Error("Compaction cancelled"));
		await running;
		assert.equal(f.notices.length, 1);
		const notice = requireValue(f.notices[0]);
		assert.equal(notice.level, "error");
		assert.ok(notice.message.includes(`/${command}`));
		assert.match(notice.message, advice);
		assert.deepEqual(f.sent, []);
	});
}

await test("/rollover reports unknown or zero context capacity before compacting", async () => {
	for (const usage of [undefined, { tokens: 1_000, contextWindow: 0, percent: 0 }]) {
		const f = await commandFixture();
		f.seed();
		await f.run("rollover", "do not send", { getContextUsage: () => usage });
		assert.deepEqual(f.compactions, []);
		assert.deepEqual(f.sent, []);
		assert.deepEqual(f.notices, [
			{ message: "Cannot determine context capacity for /rollover.", level: "error" },
		]);
	}
});

await test("an opaque provider summary reduces capacity in an unchanged window", async () => {
	const f = await commandFixture({ contextWindow: 27_384 });
	// Fitch Pi journals provider summary metadata that Official Pi's SystemMessage type omits.
	const leading = {
		role: "system" as const,
		content: "",
		timestamp: 1,
		providerSummary: {
			provider: "openai",
			api: "openai-responses",
			model: "gpt-5.4",
			block: { text: "b".repeat(48_000) },
		},
	};
	f.manager.appendMessage(leading);
	await f.run("new-context", "do not send");
	assert.deepEqual(f.sent, []);
	assert.match(requireValue(f.notices[0]).message, /Too little context capacity/u);
});

await test("unchanged follow-ups distinguish checkpoint metadata from later system messages and media", async () => {
	// A real leading system checkpoint with a large project section and tools must not be
	// double-counted against getSystemPrompt() + toolTokens after appendCompaction().
	const projectSection = "p".repeat(28_000);
	const compactedHead = await commandFixture({
		contextWindow: 30_000,
		systemPrompt: `Base prompt\n\n${projectSection}`,
	});
	compactedHead.manager.appendMessage({
		role: "system",
		content: "Base prompt",
		sections: { project: projectSection },
		toolsAdded: [
			{
				name: "read",
				description: "d".repeat(1_000),
				parameters: { type: "object" },
			},
		],
		timestamp: 1,
	});
	compactedHead.manager.appendMessage({ role: "user", content: "earlier", timestamp: 2 });
	compactedHead.manager.appendCompaction(EMPTY_HANDOFF, null, 100, posthorseDetails("explicit"));
	await compactedHead.run("new-context", "continue");
	assert.deepEqual(compactedHead.sent, [
		{ message: "continue", options: { deliverAs: "followUp", origin: { kind: "unknown" } } },
	]);

	// A genuine mid-window system update after the leading checkpoint still counts toward active usage.
	const midWindowSystem = await commandFixture({ contextWindow: 30_000, systemPrompt: "Base" });
	midWindowSystem.manager.appendMessage({ role: "system", content: "Base", timestamp: 1 });
	midWindowSystem.manager.appendCompaction(
		EMPTY_HANDOFF,
		null,
		100,
		posthorseDetails("explicit"),
	);
	midWindowSystem.manager.appendMessage({
		role: "system",
		content: "s".repeat(52_000),
		timestamp: 2,
	});
	await midWindowSystem.run("new-context", "follow up");
	assert.deepEqual(midWindowSystem.sent, []);
	assert.equal(midWindowSystem.notices.at(-1)?.level, "error");

	// Non-image media in an unchanged window counts toward active window usage.
	const mediaHeavy = await commandFixture({ contextWindow: 30_000, keepRecentTokens: 20_000 });
	const append: unknown = Reflect.get(mediaHeavy.manager, "appendMessage");
	assert.ok(typeof append === "function");
	Reflect.apply(append, mediaHeavy.manager, [
		{
			role: "user",
			content: Array.from({ length: 10 }, () => ({
				type: "audio",
				data: "QUJD",
				mimeType: "audio/wav",
			})),
			timestamp: 1,
		},
	]);
	await mediaHeavy.run("rollover", "x".repeat(4_000));
	assert.deepEqual(mediaHeavy.sent, []);
	assert.equal(mediaHeavy.notices.at(-1)?.level, "error");
});

await test("replayed tool and guidance declarations do not double-charge an unchanged window", async () => {
	const updated = await commandFixture({ contextWindow: 27_384, keepRecentTokens: 20_000 });
	const tool = { name: "test", description: "d".repeat(22_000), parameters: {} };
	updated.runtime.getActiveTools = () => [tool.name];
	updated.runtime.getAllTools = () => [
		{ ...tool, exposure: "direct", sourceInfo: updated.sourceInfo },
	];
	updated.seed();
	updated.manager.appendMessage({
		role: "system",
		content: "",
		timestamp: 3,
		toolsAdded: [tool],
		sections: { posthorse: "p".repeat(30_000) },
	});
	await updated.run("rollover", "continue");
	assert.deepEqual(updated.compactions, []);
	assert.deepEqual(
		updated.sent.map(({ message }) => message),
		["continue"],
	);
});

await test("/rollover counts both projected and reported active usage when the window fits the tail", async () => {
	for (const options of [{}, { tokens: 9_000 }]) {
		const f = await commandFixture({
			...options,
			contextWindow: 30_000,
			keepRecentTokens: 20_000,
		});
		f.manager.appendMessage({
			role: "user",
			content: "x".repeat(options.tokens === undefined ? 32_000 : 100),
			timestamp: 1,
		});
		f.manager.appendMessage(fauxAssistantMessage("Done"));
		await f.run("rollover");
		await f.run("rollover", "continue");
		await f.run("rollover", "x".repeat(20_000));
		assert.deepEqual(f.compactions, []);
		assert.deepEqual(f.sent, [
			{
				message: "continue",
				options: { deliverAs: "followUp", origin: { kind: "unknown" } },
			},
		]);
		assert.deepEqual(
			f.notices.slice(0, 2).map((n) => n.message),
			[
				"The conversation fits within Pi's compaction.keepRecentTokens (20,000 tokens), so nothing earlier can be compacted. Send more messages first or lower compaction.keepRecentTokens.",
				"The conversation fits within Pi's compaction.keepRecentTokens (20,000 tokens), so nothing earlier can be compacted; sending your message.",
			],
		);
		assert.equal(f.notices.at(-1)?.level, "error");
	}
});
