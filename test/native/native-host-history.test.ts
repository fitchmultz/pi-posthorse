import { sdkEntry } from "../pi-loader.ts";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs, { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import {
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	wrapRegisteredTools,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type FauxResponseFactory,
	type JsonValue,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import { loadFixture, record, requireValue } from "../harness.ts";
import { isRecord, MAX_HANDOFF_CHARS, posthorseDetails } from "../../src/core-contracts.ts";
import {
	disposeModelRuntime,
	FIXTURE_PNG,
	lastToolResult,
	messageEntry,
	posthorseBoundaries,
	rewriteSessionJsonl,
	textOf,
	toolResults,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { fixtureDisplay, fixtureResult } from "../results.ts";
import type { HistoryParams } from "../../src/history.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { retainSession } from "../fixture-files.ts";
import { fixture, nextCursor, reset } from "./native-host-helpers.ts";

async function loadedHistory(t: TestContext) {
	t.diagnostic(`native history SDK: ${sdkEntry}`);
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const { path: cwd } = cleanup.use(mkdtempDisposableSync(join(tmpdir(), "posthorse-history-")));
	const evidence = process.env["PI_COMPAT_EVIDENCE_DIR"];
	const managers =
		evidence !== undefined && evidence !== ""
			? new Map<string | SessionManager, SessionManager>()
			: undefined;
	cleanup.defer(() => {
		Array.from(managers?.values() ?? []).forEach((manager, index) => {
			retainSession(cwd, manager, `history-${index}`);
		});
	});
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
	});
	cleanup.defer(() => disposeModelRuntime(modelRuntime));
	const models = new ModelRegistry(modelRuntime);
	const model = fauxProvider({ models: [{ id: "offline", contextWindow: 400_000 }] }).getModel();
	const { extension, runtime } = await loadFixture(createPosthorse());
	runtime.getSettings = () => ({});
	runtime.getAllTools = () =>
		[...extension.tools.values()].map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			sourceInfo,
			exposure: definition.exposure ?? "direct",
		}));
	runtime.getActiveTools = () => runtime.getAllTools().map((tool) => tool.name);
	const history = requireValue(extension.tools.get("history")).definition;
	return {
		cwd,
		async call(sessionManager: SessionManager, params: HistoryParams) {
			managers?.set(sessionManager.getSessionFile() ?? sessionManager, sessionManager);
			// Isolate extension extraction from the host's separate usage-estimation cost.
			const runner = new ExtensionRunner([extension], runtime, cwd, sessionManager, models);
			const ctx = runner.createToolContext("history-regression", t.signal);
			t.mock.getter(ctx, "model", () => model);
			t.mock.method(ctx, "getContextUsage", () => ({
				tokens: 1_000,
				contextWindow: 400_000,
				percent: 0.25,
			}));
			t.mock.method(ctx, "getSystemPrompt", () => "Offline history regression.");
			// Capture visibility before yielding to a caller that may edit the session.
			const handlers = (extension.handlers.get("turn_start") ?? []).map((handler) =>
				handler({ type: "turn_start", turnIndex: 0, timestamp: 1 }, ctx),
			);
			const [result] = await Promise.all([
				history.execute("history-regression", params, t.signal, undefined, ctx),
				...handlers,
			]);
			return fixtureResult(result);
		},
	};
}

await test("native page reads estimate current active schemas only when usage is unknown", async (t) => {
	const h = await fixture(t, {
		systemPrompt: "Offline page regression.",
		extension(pi) {
			pi.registerTool({
				name: "catalog",
				label: "Catalog",
				description: "d".repeat(280_000),
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "unused" }], details: {} };
				},
			});
		},
	});
	const runner = h.session.extensionRunner;
	assert.ok(runner instanceof ExtensionRunner);
	const tools = wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
	const runtime = h.resourceLoader.getExtensions().runtime;
	let usage: ReturnType<ExtensionContext["getContextUsage"]>;
	const declarations =
		"getModelToolDeclarations" in runtime &&
		typeof runtime.getModelToolDeclarations === "function"
			? t.mock.method(runtime, "getModelToolDeclarations", {})
			: undefined;
	const probes = [
		t.mock.method(runtime, "getActiveTools", () => h.session.getActiveToolNames()),
		t.mock.method(runtime, "getAllTools", () => h.session.getAllTools()),
		t.mock.method(h.session, "getContextUsage", () => usage),
		t.mock.method(runtime, "getSettings", () => h.settingsManager.getSettings()),
	];
	const dir = join(h.cwd, ".pi", "notes");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "state.md");
	writeFileSync(file, "saved state");
	const id = h.sessionManager.appendMessage({
		role: "user",
		content: "saved state",
		timestamp: 1,
	});
	const actual: number[][] = [];
	const expected: number[][] = [];
	const call = async (name: string, params: Record<string, JsonValue>) => {
		await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: 1 });
		declarations?.mock.resetCalls();
		for (const probe of probes) {
			probe.mock.resetCalls();
		}
		const result = fixtureResult(
			await requireValue(tools.find((tool) => tool.name === name)).execute("page", params),
		);
		const counts = [
			declarations?.mock.callCount() ?? 0,
			...probes.map((probe) => probe.mock.callCount()),
		];
		const unknown = usage === undefined || usage.tokens === null;
		const registryReads = Number(unknown && declarations === undefined);
		actual.push(counts);
		expected.push([
			Number(unknown && declarations !== undefined),
			registryReads,
			registryReads,
			1,
			Number(usage !== undefined),
		]);
		t.diagnostic(
			`${name} tokens=${String(usage?.tokens)} declarations/active/all/usage/policy=${counts.join("/")}`,
		);
		return result;
	};
	const readPair = async (
		tokens: number | null | undefined,
	): Promise<readonly [ReturnType<typeof fixtureResult>, ReturnType<typeof fixtureResult>]> => {
		usage =
			tokens === undefined
				? undefined
				: {
						tokens,
						contextWindow: 100_000,
						percent: tokens === null ? null : tokens / 1000,
					};
		return [
			await call("notes", { op: "read", path: "state.md" }),
			await call("history", { op: "read", id }),
		];
	};
	h.session.setActiveToolsByName(["notes", "history"]);
	const baseline = await readPair(1_000);
	assert.equal(textOf(baseline[0]), `File: ${file}\nsaved state`);
	assert.equal(
		textOf(baseline[1]),
		`${requireValue(h.sessionManager.getEntry(id)).timestamp} [window initial] [${id}] [chars 0-18 of 18] [user] saved state`,
	);
	for (const tokens of [0, null, undefined]) {
		assert.deepEqual(await readPair(tokens), baseline);
	}
	const body = "n".repeat(50_000);
	writeFileSync(file, body);
	const small = await readPair(null);
	h.session.setActiveToolsByName(["notes", "history", "catalog"]);
	const large = await readPair(null);
	assert.ok(small[0].details?.kind === "note-read");
	assert.ok(large[0].details?.kind === "note-read");
	assert.ok(
		large[0].details.end < small[0].details.end,
		"new active schemas reduce unknown-usage capacity",
	);
	const end = large[0].details.end;
	assert.equal(
		textOf(large[0]),
		`File: ${file}\n${body.slice(0, end)}\n[chars 0-${end} of 50000; continue with offset ${end}]`,
	);
	assert.deepEqual(large[1], baseline[1]);
	h.session.setActiveToolsByName(["notes", "history"]);
	assert.deepEqual(
		await readPair(null),
		small,
		"later loadouts are estimated afresh, not cached",
	);
	assert.equal(h.faux.state.callCount, 0, "registered tool execution needs no provider request");
	assert.deepEqual(actual, expected, "only unknown usage invokes the active-tool estimator");
});

for (const { enabled, reads } of [
	{ enabled: false, reads: 4 },
	{ enabled: true, reads: 4 },
	{ enabled: false, reads: 6 },
]) {
	await test(`public mixed searches/list/reads stay below configured capacity (compaction=${enabled}, reads=${reads})`, async (t) => {
		const h = await fixture(t, {
			enabled,
			seed(manager) {
				for (let index = 0; index < 60; index++) {
					manager.appendMessage({
						role: "user",
						content: `needle ${"h".repeat(500)}`,
						timestamp: index,
					});
				}
				reset(manager, "Historical fixture");
			},
		});
		const dir = join(h.cwd, ".pi", "notes");
		mkdirSync(dir, { recursive: true });
		for (let index = 0; index < 220; index++) {
			writeFileSync(join(dir, `${index}-${"n".repeat(100)}.md`), `needle ${"n".repeat(300)}`);
		}
		writeFileSync(join(dir, "long.md"), "L".repeat(30_000));
		let before: number | null | undefined;
		let after: number | null | undefined;
		let results: Extract<TranscriptMessages[number], { role: "toolResult" }>[] | undefined;
		h.faux.setResponses([
			() => {
				before = h.session.getContextUsage()?.tokens;
				const owner = h.sessionManager
					.getBranch()
					.findLast((entry) => entry.type === "message" && entry.message.role === "user");
				const calls =
					reads === 4
						? [
								fauxToolCall("history", {
									op: "search",
									query: "needle",
									limit: 50,
								}),
								fauxToolCall("notes", { op: "search", query: "needle" }),
								fauxToolCall("notes", { op: "list" }),
								fauxToolCall("notes", { op: "read", path: "long.md" }),
							]
						: Array.from({ length: reads }, (_, index) =>
								index % 2 !== 0
									? fauxToolCall("history", {
											op: "read",
											id: requireValue(owner).id,
											offset: (index % 3) * 20_000,
										})
									: fauxToolCall("notes", { op: "read", path: "long.md" }),
							);
				return toolTurn(...calls);
			},
			(ctx) => {
				after = h.session.getContextUsage()?.tokens;
				results = ctx.messages.filter((message) => message.role === "toolResult");
				return fauxAssistantMessage("done");
			},
		]);
		let promptLength = 300_000;
		if (reads === 4) {
			promptLength = enabled ? 305_000 : 365_000;
		}
		await h.session.prompt("p".repeat(promptLength));
		assert.ok(after !== null && after !== undefined);
		assert.ok(results);
		assert.equal(h.faux.getPendingResponseCount(), 0);
		assert.ok(after < (enabled ? 83_617 : 100_000), JSON.stringify({ before, after, enabled }));
		assert.equal(results.length, reads, "bounded results should not force avoidable rollover");
		assert.ok(
			results.every((result) => !result.isError),
			"siblings past the shared budget get minimum pages, not refusals",
		);
		for (const result of results) {
			const details = lastToolResult(h.sessionManager, {
				toolCallId: result.toolCallId,
			}).details;
			if (
				isRecord(details) &&
				(details["kind"] === "history-read" || details["kind"] === "note-read")
			) {
				const display = fixtureDisplay(details);
				assert.ok(display.kind === "history-read" || display.kind === "note-read");
				assert.ok(
					display.end - display.offset <= 40_000,
					"read payload ceiling excludes its bounded header/continuation",
				);
			} else {
				assert.ok(textOf(result).length <= 40_000);
			}
		}
		if (reads > 4) {
			assert.ok(
				results.some((result) => /continue with offset|and offset/.test(textOf(result))),
				"partial pages retain continuation offsets",
			);
		}
		assert.equal(posthorseBoundaries(h.sessionManager).length, 1);
		t.diagnostic(JSON.stringify({ before, after, enabled, reads }));
	});
}

function countedArchive(cwd: string) {
	const manager = SessionManager.inMemory(cwd);
	const ids: string[] = [];
	let windowId: string | undefined;
	for (let i = 0; i < 256; i++) {
		if (i === 128) {
			windowId = reset(manager, "Earlier boundary.");
		}
		ids.push(
			manager.appendMessage({
				role: "user",
				content: `HIST_NEEDLE old:${i}.`,
				timestamp: i,
			}),
		);
	}
	reset(manager, "Current boundary.");
	manager.appendMessage({ role: "user", content: "HIST_NEEDLE visible.", timestamp: 500 });
	for (let i = 0; i < 32; i++) {
		manager.appendMessage({
			role: "user",
			content: "Current unrelated.",
			timestamp: 501 + i,
		});
	}
	const accessed = new Set<string>();
	for (const id of ids) {
		const message = messageEntry(manager.getEntry(id)).message;
		assert.ok("content" in message);
		const content = message.content;
		Object.defineProperty(message, "content", {
			get() {
				accessed.add(id);
				return content;
			},
		});
	}
	return { manager, ids, windowId: requireValue(windowId), accessed };
}

await test("native history searches do not serialize unrelated active tool arguments twice", async (t) => {
	const h = await loadedHistory(t);
	const manager = SessionManager.inMemory(h.cwd);
	const ids = Array.from({ length: 5 }, (_, index) =>
		manager.appendMessage({
			role: "user",
			content: `PROJECTION_NEEDLE old:${index}.`,
			timestamp: index,
		}),
	);
	reset(manager, "Earlier entries archived.");
	for (let index = 0; index < 64; index++) {
		manager.appendMessage(
			toolTurn(
				fauxToolCall("unrelated", {
					historyProjectionProbe: true,
					payload: "x".repeat(65_536),
					index,
				}),
			),
		);
	}
	manager.appendMessage({
		role: "user",
		content: "PROJECTION_NEEDLE visible.",
		timestamp: 100,
	});
	let serialized = 0;
	const stringify = JSON.stringify;
	t.mock.method(JSON, "stringify", (...args: Parameters<typeof stringify>) => {
		const value: unknown = args[0];
		if (isRecord(value) && value["historyProjectionProbe"] === true) {
			serialized++;
		}
		return stringify(...args);
	});
	const first = await h.call(manager, { op: "search", query: "PROJECTION_NEEDLE", limit: 2 });
	assert.deepEqual(
		textOf(first).split("\n").slice(0, 2),
		[4, 3].map(
			(index) =>
				`${requireValue(manager.getEntry(requireValue(ids[index]))).timestamp} [window initial] [${requireValue(ids[index])}] [user] PROJECTION_NEEDLE old:${index}.`,
		),
	);
	assert.ok(first.details?.kind === "history-search");
	assert.equal(first.details.skipped, 1);
	assert.equal(first.details.more, true);
	assert.ok(
		serialized <= 64,
		`first page serialized ${serialized}/64 unrelated argument objects`,
	);
	serialized = 0;
	const second = await h.call(manager, {
		op: "search",
		query: "PROJECTION_NEEDLE",
		limit: 2,
		cursor: requireValue(nextCursor(textOf(first))),
	});
	assert.deepEqual(
		textOf(second).split("\n").slice(0, 2),
		[2, 1].map(
			(index) =>
				`${requireValue(manager.getEntry(requireValue(ids[index]))).timestamp} [window initial] [${requireValue(ids[index])}] [user] PROJECTION_NEEDLE old:${index}.`,
		),
	);
	assert.ok(second.details?.kind === "history-search");
	assert.equal(second.details.skipped, 1);
	assert.ok(
		serialized <= 64,
		`second page serialized ${serialized}/64 unrelated argument objects`,
	);
	serialized = 0;
	const absent = await h.call(manager, { op: "search", query: "NO_MATCH_102" });
	assert.equal(textOf(absent), 'No history matches "NO_MATCH_102".');
	assert.ok(
		serialized <= 64,
		`no-match search serialized ${serialized}/64 unrelated argument objects`,
	);
});

for (const all of [false, true]) {
	await test(`native history normalizes a shared edit target only once (all=${all})`, async (t) => {
		const h = await loadedHistory(t);
		const manager = SessionManager.create(h.cwd, join(h.cwd, "sessions"));
		const id = manager.appendMessage(fauxAssistantMessage("Before edits."));
		let lastArguments: ToolCall["arguments"] | undefined;
		for (let index = 0; index < 8; index++) {
			lastArguments = { value: "MATCH_EDIT_ARGUMENT", payload: "x".repeat(4096) };
			manager.appendContextEdit(id, {
				content: [fauxToolCall("unrelated", lastArguments, { id: "same-call" })],
			});
		}
		let serialized = 0;
		const stringify = JSON.stringify;
		t.mock.method(JSON, "stringify", (...args: Parameters<typeof stringify>) => {
			const value: unknown = args[0];
			if (value === lastArguments) {
				serialized++;
			}
			return stringify(...args);
		});
		const result = await h.call(manager, { op: "search", query: "MATCH_EDIT_ARGUMENT", all });
		assert.match(textOf(result), /No history matches/);
		assert.ok(result.details?.kind === "history-search");
		assert.equal(result.details.skipped, 8);
		assert.ok(
			serialized <= (all ? 1 : 3),
			`the same native projected target was serialized ${serialized} times`,
		);
		t.diagnostic(`shared target serializations: ${serialized}; edits: 8; all: ${all}`);
	});
}

await test("native all-session history keeps invocation-time context visibility across archive I/O", async (t) => {
	const h = await loadedHistory(t);
	const manager = SessionManager.create(h.cwd, join(h.cwd, "sessions"));
	const id = manager.appendMessage({
		role: "user",
		content: "SNAPSHOT_NEEDLE original.",
		timestamp: 1,
	});
	manager.appendMessage(fauxAssistantMessage("Acknowledged."));
	const pending = h.call(manager, { op: "search", query: "SNAPSHOT_NEEDLE", all: true });
	manager.appendContextEdit(id, null);
	const initial = await pending;
	assert.ok(initial.details?.kind === "history-search");
	assert.match(textOf(initial), /No history matches/);
	assert.equal(initial.details.skipped, 1);
	const updated = await h.call(manager, {
		op: "search",
		query: "SNAPSHOT_NEEDLE",
		all: true,
	});
	assert.ok(updated.details?.kind === "history-search");
	assert.match(textOf(updated), /\[user\] SNAPSHOT_NEEDLE original\./);
	assert.equal(updated.details.skipped, 0);
});

await test("native history distinguishes equal text from different senders after journal restore", async (t) => {
	const h = await loadedHistory(t);
	const dir = join(h.cwd, "sessions");
	const manager = SessionManager.create(h.cwd, dir);
	const body = "AUTHORITY_NEEDLE Only inspect the report.";
	const input = { role: "user" as const, content: body, timestamp: 1 };
	const peerInput = { ...input, origin: { kind: "agent" as const, name: "reviewer" } };
	const archived = manager.appendMessage(peerInput);
	const job = manager.appendCustomMessageEntry("background-command-complete", body, true);
	const humanInput = { ...input, origin: { kind: "human" as const } };
	const retained = manager.appendMessage(humanInput);
	manager.appendMessage(fauxAssistantMessage("Understood."));
	manager.appendCompaction("Earlier entries archived.", retained, 100);
	const file = requireValue(manager.getSessionFile());
	// The public SDK cannot write a custom origin yet, but the reader must handle the fork's journal.
	rewriteSessionJsonl(h.cwd, file, (entry) =>
		entry["id"] === job ? { ...entry, origin: { kind: "job", name: "probe" } } : entry,
	);
	const restored = SessionManager.open(file, dir);
	const result = await h.call(restored, { op: "search", query: body, all: true });
	assert.ok(result.details?.kind === "history-search");
	assert.equal(result.details.skipped, 1);
	assert.match(
		textOf(result),
		new RegExp(`\\[${archived}@[^\\]]+\\] \\[agent:reviewer\\] ${body}`),
	);
	assert.match(textOf(result), new RegExp(`\\[${job}@[^\\]]+\\] \\[job:probe\\] ${body}`));
	const read = await h.call(restored, { op: "read", id: archived });
	assert.ok(textOf(read).endsWith(`[agent:reviewer] ${body}`), textOf(read));
	assert.ok(
		textOf(await h.call(restored, { op: "read", id: retained })).endsWith(`[user] ${body}`),
	);
});

for (const all of [false, true]) {
	await test(`native history visibility follows edits, branches and session replacements (all=${all})`, async (t) => {
		const h = await loadedHistory(t);
		const dir = join(h.cwd, "sessions");
		const manager = SessionManager.create(h.cwd, dir);
		const original = "EDIT_NEEDLE original.";
		const id = manager.appendMessage({ role: "user", content: original, timestamp: 1 });
		manager.appendMessage(fauxAssistantMessage("Acknowledged."));
		const call = (selected = manager) =>
			h.call(selected, { op: "search", query: original, all });
		assert.match(textOf(await call()), /No history matches/);
		manager.appendContextEdit(id, { content: "Replacement only." });
		assert.match(textOf(await call()), /\[user\] EDIT_NEEDLE original\./);
		const editedLeaf = requireValue(manager.getLeafId());
		manager.appendContextEdit(id, { content: original });
		assert.match(textOf(await call()), /No history matches/);
		manager.appendContextEdit(id, null);
		assert.match(textOf(await call()), /\[user\] EDIT_NEEDLE original\./);
		manager.branch(id);
		manager.appendMessage(fauxAssistantMessage("Other branch."));
		assert.match(textOf(await call()), /No history matches/);
		manager.branch(editedLeaf);
		assert.match(textOf(await call()), /\[user\] EDIT_NEEDLE original\./);
		manager.appendCompaction("Native compact with retained tail.", id, 100);
		assert.match(textOf(await call()), /\[user\] EDIT_NEEDLE original\./);
		manager.appendContextEdit(id, { content: original });
		assert.match(textOf(await call()), /No history matches/);
		reset(manager, "Posthorse rollover.");
		assert.match(textOf(await call()), /\[user\] EDIT_NEEDLE original\./);
		const file = requireValue(manager.getSessionFile());
		assert.ok(file !== "");
		assert.match(
			textOf(await call(SessionManager.open(file, dir))),
			/\[user\] EDIT_NEEDLE original\./,
		);
		rewriteSessionJsonl(h.cwd, file, (entry) =>
			entry["id"] === id
				? {
						...entry,
						message: {
							...record(entry["message"]),
							content: "Rewritten synthetic entry.",
						},
					}
				: entry,
		);
		assert.doesNotMatch(
			textOf(await call(SessionManager.open(file, dir))),
			new RegExp(`\\[${id}(?:@[^\\]]+)?\\]`),
		);
		const other = SessionManager.create(h.cwd, join(h.cwd, "replacement"));
		other.appendMessage({ role: "user", content: original, timestamp: 1 });
		other.appendMessage(fauxAssistantMessage("Different session."));
		const replacement = await call(other);
		assert.ok(replacement.details?.kind === "history-search");
		assert.match(textOf(replacement), /No history matches/);
		assert.equal(replacement.details.skipped, 1);
	});
}

await test("native loaded history extracts only early page hits and lookahead from a large archive", async (t) => {
	const h = await loadedHistory(t);
	const { manager, ids, windowId, accessed } = countedArchive(h.cwd);
	const first = await h.call(manager, { op: "search", query: "HIST_NEEDLE", limit: 10 });
	const expected = (from: number) =>
		Array.from({ length: 10 }, (_, offset) => {
			const index = from - offset;
			const id = requireValue(ids[index]);
			return `${requireValue(manager.getEntry(id)).timestamp} [window ${windowId}] [${id}] [user] HIST_NEEDLE old:${index}.`;
		});
	assert.deepEqual(textOf(first).split("\n").slice(0, 10), expected(255));
	assert.ok(first.details?.kind === "history-search");
	assert.equal(first.details.skipped, 1);
	assert.equal(first.details.more, true);
	assert.ok(nextCursor(textOf(first)) !== undefined, "the full archive remains pageable");
	assert.ok(accessed.size <= 11, `page plus one lookahead extracted ${accessed.size} records`);
	t.diagnostic(`first-page archived content: ${accessed.size}/256 entries extracted`);
	const second = await h.call(manager, {
		op: "search",
		query: "HIST_NEEDLE",
		limit: 10,
		cursor: requireValue(nextCursor(textOf(first))),
	});
	assert.deepEqual(textOf(second).split("\n").slice(0, 10), expected(245));
	const oldest = await h.call(manager, { op: "search", query: "old:0." });
	assert.match(textOf(oldest), new RegExp(`\\[window initial\\] \\[${requireValue(ids[0])}\\]`));
	assert.match(textOf(oldest), /\[user\] HIST_NEEDLE old:0\./);
});

await test("history finds a clipped nested answer before and after rollover and reads its recovery ID", async (t) => {
	const h = await loadedHistory(t);
	const manager = SessionManager.create(h.cwd, join(h.cwd, "sessions"));
	const call = fauxToolCall("codemode", {});
	manager.appendMessage(toolTurn(call));
	const answer = `${"x".repeat(5_000)} HOLD_RELEASE ${"y".repeat(5_000)}`;
	const question = "Publish now?";
	const data = {
		parentToolCallId: call.id,
		toolCallId: `${call.id}/1`,
		details: { answers: [{ question, answer, wasCustom: true }] },
	};
	const type = "fitch-kit-nested-question";
	const receipt = manager.appendCustomEntry(type, data);
	const hidden = { answers: [{ answer: "NOT_AN_ANSWER" }] };
	manager.appendCustomEntry("unrelated", { ...data, details: hidden });
	manager.appendCustomEntry(type, {
		...data,
		details: { ...hidden, pending: true, id: "later" },
	});
	manager.appendCustomEntry(type, { ...data, details: { ...hidden, cancelled: true } });
	const { handoff } = buildAutoRecovery(
		manager.getBranch(),
		manager.buildSessionProjection().entries,
		MAX_HANDOFF_CHARS,
		{ ownerQuestionRegistered: true },
	);
	const id = requireValue(
		handoff.match(/owner answer via ask_question[^\n]+entry ([^\]]+)\]/u)?.[1],
	);
	assert.equal(id, receipt);
	assert.doesNotMatch(handoff, /HOLD_RELEASE/u);
	const search = async (query: string, all = false) =>
		textOf(await h.call(manager, { op: "search", query, all }));
	const before = await search("HOLD_RELEASE");
	manager.appendCompaction(handoff, null, 50_000, posthorseDetails("threshold"));
	const full = `Owner answer: ${answer}\nQuestion (context only): ${question}`;
	assert.ok(textOf(await h.call(manager, { op: "read", id })).endsWith(full));
	assert.ok(before.includes(`[${id}]`));
	assert.ok((await search("HOLD_RELEASE")).includes(`[${id}]`));
	const archive = await search("HOLD_RELEASE", true);
	const qualified = requireValue(archive.match(/\[([^\]]+@[^\]]+)\]/u)?.[1]);
	assert.ok(qualified.startsWith(`${id}@`));
	assert.ok(textOf(await h.call(manager, { op: "read", id: qualified })).endsWith(full));
	for (const all of [false, true]) {
		assert.match(await search("NOT_AN_ANSWER", all), /No history matches/u);
	}
});

await test("native loaded history reads only the selected content and preserves abandoned-branch locators", async (t) => {
	const h = await loadedHistory(t);
	const { manager, ids, windowId, accessed } = countedArchive(h.cwd);
	for (const { index, window } of [
		{ index: 255, window: windowId },
		{ index: 0, window: "initial" },
	]) {
		accessed.clear();
		const id = requireValue(ids[index]);
		const result = await h.call(manager, { op: "read", id });
		assert.ok(textOf(result).includes(`[window ${window}] [${id}]`));
		assert.ok(textOf(result).endsWith(`[user] HIST_NEEDLE old:${index}.`));
		assert.deepEqual([...accessed], [id], "unselected archive content stays untouched");
		t.diagnostic(`known-ID archived content: ${accessed.size}/256 entries extracted`);
	}
	const persisted = SessionManager.create(h.cwd, join(h.cwd, "sessions"));
	const root = persisted.appendMessage({ role: "user", content: "Root.", timestamp: 1 });
	const abandonedWindow = reset(persisted, "Abandoned boundary.");
	for (let i = 0; i < 64; i++) {
		const call = fauxToolCall("archive_probe", { archivePayload: "unselected", index: i });
		persisted.appendMessage(toolTurn(call));
		persisted.appendMessage({
			role: "toolResult",
			toolName: "archive_probe",
			toolCallId: call.id,
			content: [{ type: "text", text: "Saved result." }],
			isError: false,
			timestamp: 2,
		});
	}
	const abandoned = persisted.appendMessage({
		role: "user",
		content: "ABANDONED_NEEDLE original.",
		timestamp: 2,
	});
	persisted.branch(root);
	persisted.appendMessage({ role: "user", content: "Chosen alternative.", timestamp: 3 });
	reset(persisted, "Chosen boundary.");
	const branch = await h.call(persisted, { op: "search", query: "ABANDONED_NEEDLE" });
	assert.match(textOf(branch), /No history matches/);
	const source = relative(persisted.getSessionDir(), requireValue(persisted.getSessionFile()));
	const qualified = `${abandoned}@${hash("sha256", source.replaceAll("\\", "/"), "base64url").slice(0, 10)}`;
	let unselectedArguments = 0;
	const stringify = JSON.stringify;
	const serialization = t.mock.method(
		JSON,
		"stringify",
		(...args: Parameters<typeof stringify>) => {
			const value: unknown = args[0];
			if (isRecord(value) && value["archivePayload"] === "unselected") {
				unselectedArguments++;
			}
			return stringify(...args);
		},
	);
	const read = await h.call(persisted, { op: "read", id: abandoned });
	const qualifiedRead = await h.call(persisted, { op: "read", id: qualified });
	serialization.mock.restore();
	for (const result of [read, qualifiedRead]) {
		assert.ok(textOf(result).includes(`[window ${abandonedWindow}] [${qualified}]`));
		assert.ok(textOf(result).endsWith("[user] ABANDONED_NEEDLE original."));
	}
	assert.equal(unselectedArguments, 0, "archived ID reads must not extract unrelated arguments");
	t.diagnostic(
		`bare/qualified archived-ID unrelated argument serializations: ${unselectedArguments}`,
	);
	const all = await h.call(persisted, { op: "search", query: "ABANDONED_NEEDLE", all: true });
	assert.ok(textOf(all).includes(`[window ${abandonedWindow}] [${qualified}]`));
});

await test("native archive reads use the loaded SDK for large journal images", async (t) => {
	const h = await loadedHistory(t);
	const dir = join(h.cwd, "custom-sessions");
	const peer = SessionManager.create(h.cwd, dir);
	const bytes = Buffer.concat([Buffer.from(FIXTURE_PNG.data, "base64"), Buffer.alloc(40_000)]);
	const image = { ...FIXTURE_PNG, data: bytes.toString("base64") };
	const id = peer.appendMessage({ role: "user", content: [image], timestamp: 1 });
	peer.appendMessage(fauxAssistantMessage("Acknowledged."));
	const file = requireValue(peer.getSessionFile());
	const replacement = peer.appendContextEdit(id, {
		content: [{ ...image, data: Buffer.concat([bytes, Buffer.of(1)]).toString("base64") }],
	});
	const journal = readFileSync(file, "utf8");
	const opened = t.mock.method(fs, "openSync");
	syncBuiltinESMExports();
	try {
		const current = textOf(await h.call(peer, { op: "search", query: "image/png", all: true }));
		assert.ok(current.includes(`[${id}@`), current);
		assert.ok(!current.includes(`[${replacement}@`), current);
		const blobReads = opened.mock.calls.filter(({ arguments: [path] }) =>
			String(path).includes("/blobs/"),
		);
		assert.equal(blobReads.length, 0, blobReads.map(({ stack }) => stack.stack).join("\n"));
	} finally {
		opened.mock.restore();
		syncBuiltinESMExports();
	}
	const manager = SessionManager.create(h.cwd, dir);
	const found = textOf(await h.call(manager, { op: "search", query: "image/png", all: true }));
	const qualified = requireValue(found.match(new RegExp(`\\[(${id}@[^\\]]+)\\]`, "u"))?.[1]);
	const result = await h.call(manager, { op: "read", id: qualified });
	const sdk: unknown = await import("@earendil-works/pi-coding-agent");
	if (
		journal.includes('"blobRef"') &&
		!(isRecord(sdk) && typeof sdk["readJournalImageBlob"] === "function")
	) {
		assert.match(textOf(result), /Attachment 1 unavailable/u);
		assert.equal(result.content.length, 1);
	} else {
		assert.deepEqual(result.content.slice(1), [image]);
	}
	assert.equal(readFileSync(file, "utf8"), journal);
});

await test("history recovers every image across pages and fresh contexts", async (t) => {
	const images = Array.from({ length: 13 }, () => ({ ...FIXTURE_PNG }));
	let id: string | undefined;
	const { session, faux, sessionManager } = await fixture(t, {
		contextWindow: 32_000,
		seed(manager) {
			id = manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "Screenshots to recover" }, ...images],
				timestamp: Date.now(),
			});
			reset(manager, "Recover the earlier screenshots.");
		},
	});
	let offset = 0;
	let imageOffset = 0;
	const recovered = [];
	for (let page = 0; page < images.length; page++) {
		faux.setResponses([
			toolTurn(
				fauxToolCall("history", { op: "read", id: requireValue(id), offset, imageOffset }),
			),
			toolTurn(fauxToolCall("new_context", { handoff: "Continue recovering screenshots." })),
			fauxAssistantMessage("Page recovered."),
		]);
		await session.prompt("Recover the next page, then start a fresh context.");
		const result = lastToolResult(sessionManager, "history");
		assert.equal(result.isError, false, textOf(result));
		const returned = result.content.filter((part) => part.type === "image");
		assert.ok(
			returned.length > 0 && returned.length < images.length,
			"bounded pages must make image progress",
		);
		recovered.push(...returned);
		const next = textOf(result).match(/and offset (\d+) and imageOffset (\d+)\./);
		if (!next) {
			break;
		}
		offset = Number(next[1]);
		imageOffset = Number(next[2]);
		assert.equal(imageOffset, recovered.length);
		assert.ok(offset > 0, "image-only pages retain the completed text offset");
	}
	assert.deepEqual(recovered, images);
});

for (const nativeCompact of [false, true]) {
	await test(`public history search skips entries still in the active context (nativeCompact=${nativeCompact})`, async (t) => {
		const h = await fixture(t, {
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: "IN_CONTEXT_NEEDLE before rollover",
					timestamp: 1,
				});
				manager.appendMessage(fauxAssistantMessage("ok"));
				if (!nativeCompact) {
					reset(manager, "carry on");
				}
				const kept = manager.appendMessage({
					role: "user",
					content: "IN_CONTEXT_NEEDLE after rollover",
					timestamp: 2,
				});
				manager.appendMessage(fauxAssistantMessage("ok"));
				if (nativeCompact) {
					manager.appendCompaction("Earlier work summarized", kept, 100);
				}
			},
		});
		h.faux.setResponses([
			toolTurn(
				fauxToolCall("history", { op: "search", query: "in_context_needle" }),
				fauxToolCall("history", {
					op: "search",
					query: "in_context_needle",
					all: true,
				}),
			),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Look back.");
		const results = toolResults(h.sessionManager, "history").map(textOf);
		assert.equal(results.length, 2);
		for (const text of results) {
			assert.match(text, /\[user\] IN_CONTEXT_NEEDLE before rollover/);
			assert.doesNotMatch(text, /IN_CONTEXT_NEEDLE after rollover/);
			assert.match(text, /\[Skipped \d+ match(es)? already in your active context\.\]/);
		}
	});
}

for (const all of [false, true]) {
	await test(`public search cursors finish despite appended lookup echoes (all=${all})`, async (t) => {
		const h = await fixture(t, {
			seed(manager) {
				for (let index = 0; index < 9; index++) {
					manager.appendMessage({
						role: "user",
						content: `CURSOR-NEEDLE original ${index}`,
						timestamp: index,
					});
				}
				manager.appendMessage({
					role: "toolResult",
					toolName: "notes",
					toolCallId: "prior",
					content: [{ type: "text", text: "CURSOR-NEEDLE prior recovery echo" }],
					isError: false,
					timestamp: 10,
				});
				// Earlier-window entries are what search recovers; this window's lookup echoes stay in context.
				reset(manager, "Paging fixture");
			},
		});
		const originals = h.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "message" && entry.message.role === "user")
			.map((entry) => entry.id)
			.reverse();
		const priorEcho = requireValue(
			h.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).id;
		const returned: string[] = [];
		let complete = false;
		const call = (cursor?: string) =>
			toolTurn(
				fauxToolCall("history", {
					op: "search",
					query: "CURSOR-NEEDLE",
					limit: 2,
					all,
					...(cursor !== undefined && cursor !== "" ? { cursor } : {}),
				}),
			);
		h.faux.setResponses([
			call(),
			...Array.from({ length: 30 }, (): FauxResponseFactory => (ctx) => {
				const result = ctx.messages.at(-1);
				assert.ok(result?.role === "toolResult");
				assert.equal(result.toolName, "history");
				assert.ok(!result.isError, textOf(result));
				const text = textOf(result);
				// Excerpts can contain previous result headers. Native display spans delimit actual hits.
				const message = lastToolResult(h.sessionManager, {
					toolCallId: result.toolCallId,
				});
				const details = fixtureResult(message).details;
				assert.ok(details?.kind === "history-search");
				let start = 0;
				for (const span of details.entries) {
					const header = text.slice(start, start + span.headerLength);
					const id = header.match(/\[window [^\]]+\] \[([^\]]+)\] /)?.[1];
					assert.ok(id !== undefined && id !== "", header);
					returned.push(id);
					start += span.length + 1;
				}
				assert.equal(start - 1, text.length - requireValue(details.footerLength));
				const cursor = nextCursor(text);
				if (cursor !== undefined && cursor !== "") {
					return call(cursor);
				}
				complete = true;
				return fauxAssistantMessage("Finished paging");
			}),
		]);
		await h.session.prompt("Recover earlier source entries");
		assert.equal(complete, true);
		const nativeIds = returned.map((id) => requireValue(id.split("@")[0]));
		assert.deepEqual(
			nativeIds.slice(0, originals.length),
			originals,
			"original entries keep order and appear exactly once",
		);
		assert.ok(
			returned.every((id) => id.includes("@") === all),
			"all-session references identify their source file",
		);
		assert.equal(
			new Set(returned).size,
			returned.length,
			"lookup echoes cannot repeat previously returned entries",
		);
		assert.ok(
			returned.length > originals.length,
			"the earlier window's recovery echo remains searchable",
		);
		assert.ok(
			nativeIds.includes(priorEcho),
			"the original recovery echo remains retrievable too",
		);
		t.diagnostic(
			JSON.stringify({ all, originals: originals.length, returned: returned.length }),
		);
	});
}
