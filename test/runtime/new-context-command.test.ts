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
} from "../../src/core-contracts.ts";
import { observeSessionStart } from "../../src/host.ts";
import { loadFixture, record, requireValue, stringValue } from "../harness.ts";

type Command = "new-context" | "rollover";
const model = fauxProvider({ models: [{ id: "test", contextWindow: 100_000 }] }).getModel();
async function commandFixture(
	options: {
		readonly contextWindow?: number;
		readonly tokens?: number;
		readonly keepRecentTokens?: number;
		readonly enabled?: boolean;
		readonly reserveTokens?: number;
		readonly systemPrompt?: string;
	} = {},
) {
	const manager = SessionManager.inMemory();
	const settings = {
		enabled: options.enabled ?? true,
		reserveTokens: options.reserveTokens ?? 16_384,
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
		getSystemPrompt: () => options.systemPrompt ?? "",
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
		const value = record(result["compaction"]);
		assert.equal("providerSummary" in value, false);
		return {
			summary: stringValue(value["summary"]),
			firstKeptEntryId: stringValue(value["firstKeptEntryId"]),
			tokensBefore: 30_000,
			details: value["details"],
		};
	}
	return {
		manager,
		context,
		runtime,
		sourceInfo: extension.sourceInfo,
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
				Pick<ExtensionCommandContext, "model" | "isIdle" | "getContextUsage" | "hasUI">
			> = {},
		) {
			const command = requireValue(extension.commands.get(name));
			await Reflect.apply(command.handler, undefined, [args, { ...context, ...overrides }]);
		},
	};
}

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

await test("unchanged requests count the provider block but not duplicate tool or guidance declarations", async (t) => {
	const summarized = await commandFixture({ contextWindow: 27_384 });
	const leading = {
		role: "system" as const,
		content: "",
		timestamp: 1,
		providerSummary: {
			provider: "openai",
			api: "openai-responses",
			model: "gpt-5.4",
			block: { text: "b".repeat(48_000) },
		} as const,
	};
	const messageId = summarized.manager.appendMessage(leading);
	const actual = summarized.manager.buildSessionProjection();
	t.mock.method(summarized.manager, "buildSessionProjection", () => ({
		...actual,
		entries: [
			{
				sourceEntry: requireValue(summarized.manager.getEntry(messageId)),
				messages: [leading],
			},
		],
	}));
	await summarized.run("new-context", "do not send");
	assert.deepEqual(summarized.sent, []);
	assert.match(requireValue(summarized.notices[0]).message, /Too little context capacity/u);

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
			const notice = requireValue(f.notices.at(-1)).message;
			assert.match(notice, /did not commit/);
			if (command === "rollover") {
				assert.doesNotMatch(notice, /context reset/);
			}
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
				"The conversation fits within Pi's compaction.keepRecentTokens (20,000 tokens), so nothing earlier can be compacted. Send more messages first or lower compaction.keepRecentTokens.",
				"The conversation fits within Pi's compaction.keepRecentTokens (20,000 tokens), so nothing earlier can be compacted; sending your message.",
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
	assert.equal(record(f.manager.getEntry(value.firstKeptEntryId))["customType"], BOUNDARY_TYPE);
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
		assert.match(notice.message, /Shorten the message/);
		assert.deepEqual(f.sent, []);
	}
	// Without a follow-up, an unsupported prepared reserve reports reserveTokens/larger-context model.
	const noFollowUp = await commandFixture();
	noFollowUp.seed();
	const running = noFollowUp.run("rollover");
	const request = requireValue(noFollowUp.compactions[0]);
	assert.deepEqual(
		await noFollowUp.prepare(request.customInstructions, { reserveTokens: 95_000 }),
		{
			cancel: true,
		},
	);
	requireValue(request.onError)(new Error("Compaction cancelled"));
	await running;
	assert.match(requireValue(noFollowUp.notices[0]).message, /larger-context model/);
});

await test("/new-context re-validates capacity against shrunk compaction settings before committing", async () => {
	// With follow-up: shrinking reserveTokens to 89,500 leaves 10,500 usable, which fits the empty
	// handoff alone but cannot fit a large follow-up.
	const withFollowUp = await commandFixture();
	withFollowUp.seed();
	const runningWith = withFollowUp.run("new-context", "x".repeat(42_000));
	const reqWith = requireValue(withFollowUp.compactions[0]);
	assert.deepEqual(
		await withFollowUp.prepare(reqWith.customInstructions, { reserveTokens: 89_500 }),
		{ cancel: true },
	);
	requireValue(reqWith.onError)(new Error("Compaction cancelled"));
	await runningWith;
	assert.equal(withFollowUp.notices.length, 1);
	assert.equal(withFollowUp.notices[0]?.level, "error");
	assert.match(requireValue(withFollowUp.notices[0]).message, /\/new-context/);
	assert.match(requireValue(withFollowUp.notices[0]).message, /Shorten the message/);
	assert.deepEqual(withFollowUp.sent, []);

	// Without follow-up: a large system prompt plus shrunk reserveTokens leaves zero room for handoff.
	const noFollowUp = await commandFixture({ systemPrompt: "s".repeat(38_000) });
	noFollowUp.seed();
	const runningWithout = noFollowUp.run("new-context");
	const reqWithout = requireValue(noFollowUp.compactions[0]);
	assert.deepEqual(
		await noFollowUp.prepare(reqWithout.customInstructions, { reserveTokens: 89_500 }),
		{ cancel: true },
	);
	requireValue(reqWithout.onError)(new Error("Compaction cancelled"));
	await runningWithout;
	assert.equal(noFollowUp.notices.length, 1);
	assert.equal(noFollowUp.notices[0]?.level, "error");
	assert.match(requireValue(noFollowUp.notices[0]).message, /\/new-context/);
	assert.match(requireValue(noFollowUp.notices[0]).message, /Lower compaction\.reserveTokens/);
	assert.deepEqual(noFollowUp.sent, []);
});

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

await test("unchanged command follow-ups count projected system updates and non-image media and reuse projection cache", async (t) => {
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
		{ message: "continue", options: { deliverAs: "followUp" } },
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

	// Repeated command preflight on the same leaf reuses the leaf-certified projection cache.
	const cached = await commandFixture();
	const build = t.mock.method(cached.manager, "buildSessionProjection");
	await cached.run("new-context");
	await cached.run("rollover");
	assert.equal(build.mock.callCount(), 1);
});

await test("/new-context leaves short-window and compaction-leaf refusals to Pi without sending", async () => {
	const boundary = await commandFixture({ contextWindow: 30_000, keepRecentTokens: 20_000 });
	const first = boundary.seed();
	boundary.manager.appendMessage({ role: "user", content: "x".repeat(24_000), timestamp: 3 });
	boundary.manager.appendCompaction(
		AUTO_HANDOFF_PREFIX,
		first,
		100,
		posthorseDetails("rollover"),
	);
	const runningBoundary = boundary.run("new-context", "do not send");
	assert.equal(boundary.compactions.length, 1);
	requireValue(boundary.compactions[0]?.onError)(new Error("Already compacted"));
	await runningBoundary;
	assert.equal(boundary.notices.length, 1);
	assert.equal(requireValue(boundary.notices[0]).level, "warning");
	assert.match(
		requireValue(boundary.notices[0]).message,
		/No new messages follow the last checkpoint\. Your context is unchanged; no message was sent\./,
	);
	assert.deepEqual(boundary.sent, []);

	const fits = await commandFixture({ contextWindow: 100_000, keepRecentTokens: 20_000 });
	fits.seed();
	const runningFits = fits.run("new-context", "do not send");
	assert.equal(fits.compactions.length, 1);
	requireValue(fits.compactions[0]?.onError)(new Error("Nothing to compact (session too small)"));
	await runningFits;
	assert.equal(fits.notices.length, 1);
	assert.equal(requireValue(fits.notices[0]).level, "warning");
	assert.equal(
		requireValue(fits.notices[0]).message,
		"Pi found no earlier safe cut to compact. Your context is unchanged; no message was sent.",
	);
	assert.deepEqual(fits.sent, []);
});

await test("command refusals distinguish an existing checkpoint from a missing safe cut", async () => {
	for (const command of ["new-context", "rollover"] as const) {
		const already = await commandFixture();
		already.seed();
		const runningAlready = already.run(command, "do not send");
		requireValue(already.compactions[0]?.onError)(new Error("Already compacted"));
		await runningAlready;
		assert.equal(already.notices.length, 1);
		const alreadyNotice = requireValue(already.notices[0]);
		assert.equal(alreadyNotice.level, "warning");
		assert.match(alreadyNotice.message, /No new messages follow the last checkpoint/);
		assert.match(alreadyNotice.message, /Your context is unchanged; no message was sent\./);
		assert.doesNotMatch(alreadyNotice.message, /short window/);
		assert.deepEqual(already.sent, []);

		const nothing = await commandFixture();
		nothing.seed();
		const runningNothing = nothing.run(command);
		requireValue(nothing.compactions[0]?.onError)(
			new Error("Nothing to compact (session too small)"),
		);
		await runningNothing;
		assert.equal(nothing.notices.length, 1);
		const nothingNotice = requireValue(nothing.notices[0]);
		assert.equal(nothingNotice.level, "warning");
		assert.equal(
			nothingNotice.message,
			"Pi found no earlier safe cut to compact. Your context is unchanged.",
		);

		const zero = await commandFixture({ keepRecentTokens: 0 });
		zero.seed();
		const runningZero = zero.run(command, "do not send");
		requireValue(zero.compactions[0]?.onError)(
			new Error("Nothing to compact (session too small)"),
		);
		await runningZero;
		assert.equal(
			zero.notices[0]?.message,
			"Pi found no earlier safe cut to compact. Your context is unchanged; no message was sent.",
		);
		assert.deepEqual(zero.sent, []);
	}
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
