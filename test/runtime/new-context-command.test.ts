import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import {
	SessionManager,
	type CompactOptions,
	type CompactionResult,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import {
	AUTO_HANDOFF_PREFIX,
	BOUNDARY_TYPE,
	EMPTY_HANDOFF,
	RETAINED_MARKER_PREFIX,
	posthorseDetails,
} from "../../src/contracts.ts";
import { loadFixture, record, requireValue, stringValue } from "../harness.ts";

type Command = "new-context" | "rollover";
const model = fauxProvider({ models: [{ id: "test", contextWindow: 100_000 }] }).getModel();
async function commandFixture(
	options: {
		readonly contextWindow?: number;
		readonly tokens?: number;
		readonly keepRecentTokens?: number;
		readonly enabled?: boolean;
	} = {},
) {
	const manager = SessionManager.inMemory();
	const settings = {
		enabled: options.enabled ?? true,
		reserveTokens: 16_384,
		keepRecentTokens: options.keepRecentTokens ?? 1,
	};
	const { extension, runtime } = await loadFixture(createPosthorse(() => settings));
	const sent: { readonly message: unknown; readonly options: unknown }[] = [];
	const notices: { readonly message: string; readonly level: string | undefined }[] = [];
	const compactions: CompactOptions[] = [];
	runtime.sendUserMessage = (message, delivery) => sent.push({ message, options: delivery });
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
	const context = {
		hasUI: true,
		cwd: manager.getCwd(),
		sessionManager: manager,
		model,
		isIdle: () => true,
		getSystemPrompt: () => "",
		getContextUsage: () => ({
			tokens: options.tokens ?? null,
			contextWindow: options.contextWindow ?? model.contextWindow,
			percent: null,
		}),
		compact: (request?: CompactOptions) => compactions.push(requireValue(request)),
		ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
	};
	const hook = requireValue(extension.handlers.get("session_before_compact")?.[0]);
	function prepare(
		customInstructions: string | undefined,
		overrides: Partial<typeof settings> = {},
	): unknown {
		return hook(
			{
				type: "session_before_compact",
				reason: "manual",
				customInstructions,
				signal: new AbortController().signal,
				branchEntries: manager.getBranch(),
				preparation: {
					settings: { ...settings, ...overrides },
					tokensBefore: 30_000,
					firstKeptEntryId: manager.getLeafId(),
					fileOps: {
						read: new Set(["read.ts"]),
						edited: new Set(["edited.ts"]),
						written: new Set(),
					},
				},
			},
			context,
		);
	}
	async function draft(): Promise<CompactionResult> {
		const result = record(await prepare(requireValue(compactions.at(-1)?.customInstructions)));
		const value = record(result.compaction);
		assert.equal("providerSummary" in value, false);
		return {
			summary: stringValue(value.summary),
			firstKeptEntryId: stringValue(value.firstKeptEntryId),
			tokensBefore: 30_000,
			details: value.details,
		};
	}
	return {
		manager,
		sent,
		notices,
		compactions,
		prepare,
		draft,
		seed() {
			manager.appendMessage({ role: "user", content: "Root request", timestamp: 1 });
			return manager.appendMessage(fauxAssistantMessage("Latest reply"));
		},
		complete(value: CompactionResult) {
			manager.appendCompaction(
				value.summary,
				value.firstKeptEntryId,
				value.tokensBefore,
				value.details,
			);
			requireValue(compactions.at(-1)?.onComplete)(value);
		},
		async run(
			name: Command,
			args = "",
			overrides: Partial<
				Pick<ExtensionCommandContext, "model" | "isIdle" | "getContextUsage">
			> = {},
		) {
			const command = requireValue(extension.commands.get(name));
			await Reflect.apply(command.handler, undefined, [args, { ...context, ...overrides }]);
		},
	};
}

for (const command of ["new-context", "rollover"] as const) {
	await test(`/${command} rejects busy and missing-model requests before changing anything`, async () => {
		const f = await commandFixture();
		const leaf = f.seed();
		await f.run(command, "do not send", { isIdle: () => false });
		await f.run(command, "", { model: undefined });
		assert.deepEqual(f.notices, [
			{
				message: `Wait for the current turn to finish, then run /${command}.`,
				level: "warning",
			},
			{ message: `Select a model before running /${command}.`, level: "error" },
		]);
		assert.deepEqual(f.compactions, []);
		assert.deepEqual(f.sent, []);
		assert.equal(f.manager.getLeafId(), leaf);
	});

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
			{ message: "Start working.", options: { deliverAs: "followUp" } },
		]);
	});

	await test(`/${command} blocks both commands until completion and claims only its own token once`, async () => {
		const f = await commandFixture();
		const last = f.seed();
		const running = f.run(command, "  keep working  ");
		const token = requireValue(f.compactions[0]?.customInstructions);
		assert.ok(token.startsWith(`posthorse:${command}:`));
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
		assert.deepEqual(f.sent, [{ message: "keep working", options: { deliverAs: "followUp" } }]);
	});

	await test(`/${command} withholds follow-up if a later handler changes the draft`, async () => {
		const f = await commandFixture();
		for (const change of [
			{ summary: "Foreign summary" },
			{ firstKeptEntryId: "other" },
			{ details: {} },
			{ details: posthorseDetails("other") },
		]) {
			f.seed();
			const running = f.run(command, "do not send");
			const value = await f.draft();
			requireValue(f.compactions.at(-1)?.onComplete)({ ...value, ...change });
			await running;
			assert.match(requireValue(f.notices.at(-1)).message, /did not commit/);
		}
		assert.deepEqual(f.sent, []);
	});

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

await test("/new-context sends a follow-up in a fresh window with unknown context capacity", async () => {
	const f = await commandFixture();
	await f.run("new-context", "continue", { getContextUsage: () => undefined });
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, [{ message: "continue", options: { deliverAs: "followUp" } }]);
});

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
	assert.deepEqual(f.sent, [{ message: "continue", options: { deliverAs: "followUp" } }]);
	assert.deepEqual(
		f.notices.map((n) => n.level),
		["info", "info", "error"],
	);
	assert.match(requireValue(f.notices[0]).message, /No new messages/);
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
		assert.deepEqual(f.sent, [{ message: "continue", options: { deliverAs: "followUp" } }]);
		assert.deepEqual(
			f.notices.slice(0, 2).map((n) => n.message),
			[
				"Context already fits within the retained recent tail.",
				"Context already fits within the retained recent tail; sending your message.",
			],
		);
		assert.equal(f.notices.at(-1)?.level, "error");
	}
});

await test("/rollover is local with zero retention and automatic compaction disabled", async () => {
	const f = await commandFixture({ contextWindow: 20_000, enabled: false, keepRecentTokens: 0 });
	f.seed();
	const running = f.run("rollover");
	const value = await f.draft();
	assert.equal(record(f.manager.getEntry(value.firstKeptEntryId)).customType, BOUNDARY_TYPE);
	assert.ok(value.summary.startsWith(AUTO_HANDOFF_PREFIX));
	assert.ok(!value.summary.includes(RETAINED_MARKER_PREFIX));
	f.complete(value);
	await running;
	assert.deepEqual(f.sent, []);
});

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

await test("/rollover reports how to recover when the prepared window no longer fits", async () => {
	for (const reserveTokens of [95_000, 89_000]) {
		const f = await commandFixture();
		f.seed();
		const running = f.run("rollover", "x".repeat(42_000));
		const request = requireValue(f.compactions[0]);
		assert.deepEqual(await f.prepare(request.customInstructions, { reserveTokens }), {
			cancel: true,
		});
		requireValue(request.onError)(new Error("Compaction cancelled"));
		await running;
		assert.equal(f.notices.length, 1);
		const notice = requireValue(f.notices[0]);
		assert.equal(notice.level, "error");
		assert.match(notice.message, /\/rollover/);
		assert.match(notice.message, /Shorten|larger-context model/);
		assert.deepEqual(f.sent, []);
	}
});
