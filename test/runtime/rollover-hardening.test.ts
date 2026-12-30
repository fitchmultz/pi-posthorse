import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus, estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import { buildGuidance, fitsActiveWindow, pageCapacity } from "../../src/budget.ts";
import type { PolicyContext } from "../../src/contracts.ts";
import {
	BOUNDARY_TYPE,
	AUTO_HANDOFF_PREFIX,
	REMINDER_TYPE,
	RESET_DEFERRED_TYPE,
	RETAINED_MARKER_PREFIX,
	RETAINED_TAIL_TYPE,
	posthorseDetails,
	unknownArray,
} from "../../src/core-contracts.ts";
import { wrapGuidanceSection } from "../../src/guidance-placement.ts";
import { RECOVERY_EVIDENCE_EVENT, observeSessionStart } from "../../src/host.ts";
import {
	createReminderLookup,
	reminderFilter,
	SUPPRESSED_REMINDER_TYPE,
} from "../../src/reminders.ts";
import {
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	record,
	requireValue,
} from "../harness.ts";
import { setup } from "../posthorse-helpers.ts";

const policy = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 };
const system = { role: "system", content: "prompt", sections: {}, timestamp: 0 } as const;
const user = (timestamp: number) =>
	({ role: "user", content: `request ${timestamp}`, timestamp }) as const;
const assistant = (timestamp: number) => ({
	...fauxAssistantMessage(`reply ${timestamp}`),
	timestamp,
});

async function fixture() {
	const { context: base } = await setup();
	const events = createEventBus();
	const { extension, runtime } = await loadFixture((pi) =>
		createPosthorse(fixturePolicy)({ ...pi, events }),
	);
	const manager = SessionManager.inMemory();
	const notices: unknown[] = [];
	const sent: unknown[] = [];
	const context = {
		...base,
		hasUI: true,
		sessionManager: manager,
		ui: { notify: (message: string) => notices.push(message) },
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 85_000, percent: 85 }),
	};
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.sendMessage = (message) => {
		sent.push(message);
	};
	runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const prepare = requireValue(extension.handlers.get("session_before_compact")?.[0]);
	const turn = requireValue(extension.handlers.get("turn_end")?.[0]);
	const contextHooks = requireValue(extension.handlers.get("context_with_system"));
	return {
		events,
		extension,
		runtime,
		manager,
		context,
		notices,
		sent,
		prepare,
		turn,
		contextHooks,
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
function boundary(f: Fixture) {
	return {
		outcome: "completed",
		message: assistant(9),
		toolResults: [],
		entries: [],
		continue: true,
		context: {
			contextEntries: f.manager.buildSessionProjection().entries,
			pendingMessages: [],
		},
	};
}
function prepareEvent(f: Fixture) {
	return {
		reason: "threshold",
		signal: new AbortController().signal,
		branchEntries: f.manager.getBranch(),
		preparation: { settings: policy, tokensBefore: 85_000 },
	};
}
function seedFresh(f: Fixture) {
	f.manager.appendMessage(user(1));
	const marker = f.manager.appendCustomEntry(BOUNDARY_TYPE, {});
	f.manager.appendCompaction("Recovery", marker, 85_000, posthorseDetails("threshold"));
	f.manager.appendMessage(assistant(4));
}

await test("a preceding compaction draft or error outcome prevents a checkpoint reminder", async () => {
	const f = await fixture();
	const ctx = {
		...f.context,
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 80_000, percent: 80 }),
	};
	const event = boundary(f);
	for (const changed of [
		{
			...event,
			entries: [{ type: "compaction", summary: "already drafted", firstKeptEntryId: null }],
		},
		{ ...event, outcome: "error" },
	]) {
		assert.equal(await f.turn(changed, ctx), undefined);
		assert.deepEqual(f.sent, []);
	}
	await f.turn(event, ctx);
	assert.equal(f.sent.length, 1);
});

await test("abort during fallback recovery discards a valid draft and silences a concurrent error", async () => {
	const f = await fixture();
	seedFresh(f);
	const event = boundary(f);
	assert.ok(
		Array.isArray(record(await f.turn(event, f.context))["entries"]),
		"its fresh window can draft rollover",
	);
	const controller = new AbortController();
	let observed = false;
	const unsubscribe = f.events.on(RECOVERY_EVIDENCE_EVENT, () => {
		observed = true;
		controller.abort();
	});
	assert.equal(await f.turn(event, { ...f.context, signal: controller.signal }), undefined);
	assert.equal(observed, true);
	unsubscribe();
	const failing = new AbortController();
	f.runtime.getActiveTools = () => {
		failing.abort();
		throw new Error("recovery unavailable after abort");
	};
	assert.equal(await f.turn(event, { ...f.context, signal: failing.signal }), undefined);
	assert.deepEqual(f.notices, []);
	assert.deepEqual(f.sent, []);
});

await test("prepareRollover delegates disabled events and reads deferred branch metadata", async (t) => {
	const f = await fixture();
	f.manager.appendMessage(user(1));
	const event = prepareEvent(f);
	assert.equal(
		await f.prepare(
			{
				...event,
				preparation: { ...event.preparation, settings: { ...policy, enabled: false } },
			},
			f.context,
		),
		undefined,
	);
	const readBranch = t.mock.method(f.manager, "getBranch");
	const result = await f.prepare(
		{
			...event,
			get branchEntries(): never {
				throw new Error("must use deferred journal metadata");
			},
		},
		f.context,
	);
	assert.notEqual(record(result)["compaction"], undefined);
	assert.ok(
		readBranch.mock.calls.some(({ arguments: args }) => {
			const options = Array.from<unknown>(args)[1];
			return options !== undefined && record(options)["images"] === "defer";
		}),
	);
});

await test("a missing boundary leaf after append cancels compaction even when diagnostics throw", async (t) => {
	for (const leaf of [null, ""]) {
		const f = await fixture();
		f.manager.appendMessage(user(1));
		const append = t.mock.method(f.runtime, "appendEntry", () => {});
		t.mock.method(f.manager, "getLeafId", () => leaf);
		const event = prepareEvent(f);
		assert.deepEqual(await f.prepare(event, f.context), { cancel: true });
		assert.deepEqual(append.mock.calls[0]?.arguments, [BOUNDARY_TYPE, {}]);
		assert.match(String(f.notices[0]), /did not persist the context boundary/u);
		assert.deepEqual(
			await f.prepare(event, {
				...f.context,
				ui: {
					notify: () => {
						throw new Error("UI closed");
					},
				},
			}),
			{ cancel: true },
		);
		assert.deepEqual(
			await f.prepare(event, {
				...f.context,
				get hasUI(): never {
					throw new Error("UI state closed");
				},
			}),
			{ cancel: true },
		);
		assert.equal(
			f.manager.getBranch().some((entry) => entry.type === "compaction"),
			false,
		);
	}
});

await test("automatic compaction cancels on a branch read failure even with a usable event snapshot", async (t) => {
	const f = await fixture();
	f.manager.appendMessage(user(1));
	const event = prepareEvent(f);
	const projected = f.manager.buildSessionProjection();
	t.mock.method(f.manager, "buildSessionProjection", () => projected);
	t.mock.method(f.manager, "getBranch", () => {
		throw new Error("journal branch unavailable");
	});
	const append = t.mock.method(f.runtime, "appendEntry");
	let fallbackReads = 0;
	const result = await f.prepare(
		{
			...event,
			get branchEntries() {
				fallbackReads++;
				return event.branchEntries;
			},
		},
		f.context,
	);
	assert.deepEqual(result, { cancel: true });
	assert.equal(fallbackReads, 0);
	assert.equal(append.mock.callCount(), 0);
	assert.deepEqual(f.notices, [
		"Posthorse automatic rollover cancelled: journal branch unavailable",
	]);
});

await test("automatic compaction uses the event snapshot when there is no branch accessor", async () => {
	const f = await fixture();
	f.manager.appendMessage(user(1));
	const event = prepareEvent(f);
	Object.defineProperty(f.manager, "getBranch", { value: undefined });
	assert.notEqual(record(await f.prepare(event, f.context))["compaction"], undefined);
});

await test("new_context rejects a request after an independent foreground tool failed", async () => {
	const f = await fixture();
	const ctx = { ...f.context, getSystemPrompt: () => "s".repeat(420_000) };
	await assert.rejects(
		executeFixtureTool(f.extension, "new_context", { handoff: "too large" }, ctx, { id: "a" }),
		/limit 0/u,
	);
	await assert.rejects(
		executeFixtureTool(f.extension, "new_context", {}, ctx, { id: "b" }),
		/cancelled the new_context request/u,
	);
});

await test("explicit reset deferral preserves continuation and avoids disabled-reserve advice", async () => {
	const f = await fixture();
	const ctx = { ...f.context, getCompactionSettings: () => ({ ...policy, enabled: false }) };
	await executeFixtureTool(f.extension, "new_context", { handoff: "continue" }, ctx, {
		id: "reset",
	});
	const event = { ...boundary(f), toolResults: [{ toolCallId: "reset", isError: false }] };
	const result = record(
		await f.turn(event, { ...ctx, getSystemPrompt: () => "s".repeat(420_000) }),
	);
	assert.equal(result["continue"], true);
	const [entry] = requireValue(unknownArray(result["entries"]));
	assert.equal(record(entry)["customType"], RESET_DEFERRED_TYPE);
	assert.doesNotMatch(String(record(entry)["content"]), /reserveTokens/u);
});

await test("reminder projection leaves flagged and legacy summary prefixes intact", async () => {
	const f = await fixture();
	f.manager.appendMessage(user(1));
	f.manager.appendMessage(assistant(2));
	f.manager.appendCustomMessageEntry(REMINDER_TYPE, "stale reminder", true, {
		windowId: "initial",
		contextWindow: 100_000,
		reserveTokens: 99,
	});
	f.manager.appendMessage(user(4));
	const prefix = [system, ...f.manager.buildSessionProjection().messages];
	f.manager.appendMessage(assistant(5));
	const filter = requireValue(f.contextHooks[1]);
	for (const event of [{ truncated: true }, { scope: "prefix" }, {}]) {
		assert.equal(await filter({ ...event, messages: prefix }, f.context), undefined);
	}
	assert.equal(
		f.manager
			.getBranch()
			.some(
				(entry) => entry.type === "custom" && entry.customType === SUPPRESSED_REMINDER_TYPE,
			),
		false,
	);
});

await test("journal duplicate matching ignores sent, suppressed and dropped copies, normalizes content, and cannot throw on non-JSON details", async () => {
	const f = await fixture();
	const seen = { reserveTokens: 99, contextWindow: 100_000, windowId: "initial" };
	const first = f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, seen);
	f.manager.appendMessage(assistant(2));
	const suppressed = f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, seen);
	f.manager.appendCustomEntry(SUPPRESSED_REMINDER_TYPE, { version: 1, entryIds: [suppressed] });
	const dropped = f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, seen);
	const last = f.manager.appendCustomMessageEntry(REMINDER_TYPE, "same", true, seen);
	const details = {
		windowId: "initial",
		contextWindow: 100_000,
		reserveTokens: 99,
		unserializable: 1n,
	};
	const tail = {
		role: "custom",
		customType: REMINDER_TYPE,
		content: [{ type: "text", text: "same" }],
		details,
	};
	const messages = [system, assistant(2), tail];
	const host: PolicyContext = f.context;
	const result = reminderFilter(messages, f.context, host, createReminderLookup());
	assert.equal(result.removable(tail, 2), true);
	assert.deepEqual(result.newlySuppressedIds, [last]);
	assert.notEqual(last, first);
	assert.notEqual(last, dropped);
	f.runtime.appendEntry = () => {
		throw new Error("journal unavailable");
	};
	const filter = requireValue(f.contextHooks[1]);
	const filtered = record(
		await filter(
			{ messages },
			{
				...f.context,
				ui: {
					notify: () => {
						throw new Error("UI closed");
					},
				},
			},
		),
	);
	assert.deepEqual(filtered["messages"], messages.slice(0, 2));
});

await test("retained Responses reasoning is stripped after a prepended notice without losing redaction or adding a dangling marker", async () => {
	for (const visible of [false, true]) {
		const f = await fixture();
		f.manager.appendMessage(user(1));
		const kept = f.manager.appendMessage({
			...assistant(2),
			api: "openai-responses",
			content: [
				{
					type: "thinking",
					thinking: visible ? "reasoning" : "",
					thinkingSignature: "rs_old",
					redacted: true,
				},
			],
		});
		f.manager.appendCompaction(
			`${AUTO_HANDOFF_PREFIX}\n${RETAINED_MARKER_PREFIX}${kept}.`,
			kept,
			85_000,
			posthorseDetails("threshold"),
		);
		f.manager.appendMessage(user(3));
		const banner = {
			role: "custom",
			customType: "banner",
			content: "earlier handler",
			timestamp: 0,
		};
		const { messages } = f.manager.buildSessionProjection();
		const result = record(
			await requireValue(f.contextHooks[1])(
				{ messages: [system, banner, ...messages] },
				f.context,
			),
		);
		const replayed = requireValue(unknownArray(result["messages"])).map(record);
		assert.equal(replayed[1]?.["customType"], "banner");
		assert.equal(
			replayed.some((message) => message["customType"] === RETAINED_TAIL_TYPE),
			visible,
		);
		assert.deepEqual(
			replayed.find((message) => message["role"] === "assistant")?.["content"],
			visible ? [{ type: "thinking", thinking: "reasoning", redacted: true }] : undefined,
		);
	}
});

await test("guidance parsing ignores unclosed fences and recognizes inline spans, repeated sections and a final newline", () => {
	const base: PolicyContext = {
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 80_000, percent: 80 }),
		getCompactionSettings: () => policy,
		getSystemPrompt: () => "",
	};
	const guidance = wrapGuidanceSection(buildGuidance(base));
	const tokens = estimateTokens({ ...system, content: guidance });
	const line = 100_000 - policy.reserveTokens + 1;
	const capacity = (prompt: string) =>
		pageCapacity({ ...base, getSystemPrompt: () => prompt }, () => 0);
	const tools = "<tools>\n- read\n</tools>";
	for (const prompt of [
		`\`\`\`literal\`\`\` example\n\n${guidance}\n\n\`\`\`\nexample\n\`\`\``,
		`${tools}\n\n${guidance}\n\n${tools}`,
		`${tools}\n\n${guidance}\n\n<addendum>\nQuoted close:\n</tools>\n\nDone.\n</addendum>`,
		`${guidance}\n`,
	]) {
		assert.equal(capacity(prompt), line - 80_000);
	}
	assert.equal(capacity(`Prompt\n\n\`\`\`markdown\n\n${guidance}`), line - 80_000 - tokens);
});

await test("capacity evaluation snapshots the prompt once and distinguishes negative usage, unknown capacity and invalid reserve", async () => {
	const f = await fixture();
	let promptReads = 0;
	const context = {
		...f.context,
		getContextUsage: () => ({ contextWindow: 100_000, tokens: -500, percent: -0.5 }),
		getSystemPrompt: () => {
			promptReads++;
			return system.content;
		},
	};
	const report = await executeFixtureTool(f.extension, "get_context_remaining", {}, context);
	assert.match(
		report.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
		/not known until the next model response/u,
	);
	promptReads = 0;
	const host: PolicyContext = context;
	assert.equal(fitsActiveWindow(host, 0, 0, "continue"), true);
	assert.equal(promptReads, 1);
	const invalid = buildGuidance({
		...host,
		getCompactionSettings: () => ({ ...policy, reserveTokens: NaN }),
	});
	assert.match(invalid, /compaction settings are invalid/u);
	assert.match(invalid, /Configured context capacity: 100,000 tokens/u);
	assert.match(
		buildGuidance({ ...host, getContextUsage: () => undefined }),
		/Configured context capacity is unknown/u,
	);
});

await test("partial, projected-prefix, settled, and tool-only contexts cannot replace prepared tool costs", async () => {
	const f = await fixture();
	f.runtime.getActiveTools = () => ["codemode", "extra"];
	const start = requireValue(f.extension.handlers.get("before_agent_start")?.[0]);
	const prepare = requireValue(f.contextHooks[0]);
	const tool = { name: "codemode", description: "d".repeat(400_000), parameters: {} };
	const cheap = { ...system, toolsAdded: [{ ...tool, description: "cheap" }] };
	const expensive = { ...system, toolsAdded: [tool] };
	const reset = async () => {
		for (const handler of requireValue(f.extension.handlers.get("turn_start"))) {
			await handler({}, f.context);
		}
		return executeFixtureTool(f.extension, "new_context", { handoff: "continue" }, f.context);
	};
	await start({ systemPromptOptions: { hiddenTools: ["extra"] } }, f.context);
	await prepare({ messages: [expensive] }, f.context);
	await assert.rejects(reset(), /limit 0/u);
	for (const event of [
		{ truncated: true, messages: [cheap] },
		{ scope: "prefix", messages: [cheap] },
		{ messages: [user(1)] },
	]) {
		await prepare(event, f.context);
		await assert.rejects(reset(), /limit 0/u);
	}
	await start(
		{ systemPromptOptions: { sections: { codemode: "instructions" }, hiddenTools: [] } },
		f.context,
	);
	await prepare({ messages: [cheap] }, f.context);
	await assert.rejects(reset(), /limit 0/u);

	const toolHost = { ...f.context, sessionManager: SessionManager.inMemory() };
	observeSessionStart({ toolHost: true }, toolHost);
	await start({ systemPromptOptions: { hiddenTools: ["extra"] } }, f.context);
	await prepare({ messages: [cheap] }, toolHost);
	await assert.rejects(reset(), /limit 0/u);

	for (const handler of requireValue(f.extension.handlers.get("agent_settled"))) {
		await handler({}, f.context);
	}
	await prepare({ messages: [cheap] }, f.context);
	await assert.rejects(reset(), /limit 0/u);

	await start({ systemPromptOptions: { hiddenTools: ["extra"] } }, f.context);
	await prepare({ messages: [cheap] }, f.context);
	await assert.doesNotReject(reset());
});
