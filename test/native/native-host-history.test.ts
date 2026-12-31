import { sdkEntry } from "../pi-loader.ts";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	discoverAndLoadExtensions,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	wrapRegisteredTools,
	type ExtensionContext,
	type ToolInfo,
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
import { record, requireValue } from "../harness.ts";
import { isRecord, MAX_HANDOFF_CHARS, posthorseDetails } from "../../src/core-contracts.ts";
import {
	disposeModelRuntime,
	FIXTURE_PNG,
	hostFixture,
	isolateAgentDir,
	lastToolResult,
	messageEntry,
	rewriteSessionJsonl,
	textOf,
	toolResults,
	toolTurn,
} from "../host-helpers.ts";
import { fixtureResult } from "../results.ts";
import type { HistoryParams } from "../../src/history.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { retainSession, runFixtureGit } from "../fixture-files.ts";
import { fixture, nativeCall, nextCursor, notesCall, reset } from "./native-host-helpers.ts";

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
	const { extensions, errors, runtime } = await discoverAndLoadExtensions(
		[fileURLToPath(new URL("../../index.ts", import.meta.url))],
		cwd,
		join(cwd, "agent"),
	);
	assert.deepEqual(errors, []);
	assert.equal(extensions.length, 1);
	const extension = requireValue(extensions[0]);
	runtime.getSettings = () => ({});
	runtime.getAllTools = () =>
		[...extension.tools.values()].map(({ definition, sourceInfo }) => {
			const info: ToolInfo = {
				name: definition.name,
				description: definition.description,
				parameters: definition.parameters,
				sourceInfo,
				exposure: definition.exposure ?? "direct",
			};
			if (definition.promptGuidelines !== undefined) {
				info.promptGuidelines = definition.promptGuidelines;
			}
			if (definition.reachesTools !== undefined) {
				info.reachesTools = definition.reachesTools;
			}
			if (definition.namespace !== undefined) {
				info.namespace = definition.namespace;
			}
			if (definition.annotations !== undefined) {
				info.annotations = definition.annotations;
			}
			return info;
		});
	runtime.getActiveTools = () => runtime.getAllTools().map((tool) => tool.name);
	const history = requireValue(extension.tools.get("history")).definition;
	return {
		cwd,
		async call(sessionManager: SessionManager, params: HistoryParams) {
			managers?.set(sessionManager.getSessionFile() ?? sessionManager, sessionManager);
			// Isolate extension extraction from the host's separate usage-estimation cost.
			const runner = new ExtensionRunner(extensions, runtime, cwd, sessionManager, models);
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
	const actual: number[][] = [],
		expected: number[][] = [];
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

function countedArchive(cwd: string) {
	const manager = SessionManager.inMemory(cwd);
	const ids: string[] = [];
	let windowId: string | undefined;
	for (let i = 0; i < 4_096; i++) {
		if (i === 2_048) {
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
	manager.appendMessage({ role: "user", content: "HIST_NEEDLE visible.", timestamp: 5_000 });
	for (let i = 0; i < 100; i++) {
		manager.appendMessage({
			role: "user",
			content: "Current unrelated.",
			timestamp: 5_001 + i,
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
	assert.deepEqual(textOf(first).split("\n").slice(0, 10), expected(4_095));
	assert.ok(first.details?.kind === "history-search");
	assert.equal(first.details.skipped, 1);
	assert.equal(first.details.more, true);
	assert.ok(nextCursor(textOf(first)) !== undefined, "the full archive remains pageable");
	assert.ok(accessed.size <= 11, `page plus one lookahead extracted ${accessed.size} records`);
	t.diagnostic(`first-page archived content: ${accessed.size}/4096 entries extracted`);
	const second = await h.call(manager, {
		op: "search",
		query: "HIST_NEEDLE",
		limit: 10,
		cursor: requireValue(nextCursor(textOf(first))),
	});
	assert.deepEqual(textOf(second).split("\n").slice(0, 10), expected(4_085));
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
		{ index: 4_095, window: windowId },
		{ index: 0, window: "initial" },
	]) {
		accessed.clear();
		const id = requireValue(ids[index]);
		const result = await h.call(manager, { op: "read", id });
		assert.ok(textOf(result).includes(`[window ${window}] [${id}]`));
		assert.ok(textOf(result).endsWith(`[user] HIST_NEEDLE old:${index}.`));
		assert.deepEqual([...accessed], [id], "unselected archive content stays untouched");
		t.diagnostic(`known-ID archived content: ${accessed.size}/4096 entries extracted`);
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

await test("all-session history scopes project sessions and their nested subagents", async (t) => {
	let foreignId: string | undefined,
		ownId: string | undefined,
		foreignChildId: string | undefined,
		ownChildId: string | undefined,
		ownFreshChildId: string | undefined;
	const { session, faux, sessionManager } = await fixture(t, {
		seed(manager) {
			const sessionsRoot = dirname(manager.getSessionDir());
			const archive = (
				cwd: string,
				content: string,
				options: {
					readonly dir?: string;
					readonly parentSession?: string;
					readonly sourceBase?: string;
				} = {},
			) => {
				const dir = options.dir ?? manager.getSessionDir();
				mkdirSync(cwd, { recursive: true });
				mkdirSync(dir, { recursive: true });
				const other = SessionManager.create(cwd, dir);
				if (options.parentSession !== undefined) {
					other.newSession({ parentSession: options.parentSession });
				}
				const id = other.appendMessage({ role: "user", content, timestamp: Date.now() });
				other.appendMessage(fauxAssistantMessage("Archive saved."));
				retainSession(dirname(manager.getCwd()), other, "archive");
				const file = requireValue(other.getSessionFile());
				const source = relative(options.sourceBase ?? manager.getSessionDir(), file);
				return {
					id: `${id}@${hash("sha256", source.replaceAll("\\", "/"), "base64url").slice(0, 10)}`,
					file,
					sessionId: other.getSessionId(),
				};
			};
			const foreignCwd = join(manager.getCwd(), "..", "foreign-project");
			const foreign = archive(foreignCwd, "SCOPE_NEEDLE foreign");
			const own = archive(manager.getCwd(), "SCOPE_NEEDLE own");
			const agentRunDir = (ownerId: string, runId: string) =>
				join(sessionsRoot, "agent-runs", ownerId, runId);
			foreignId = foreign.id;
			ownId = own.id;
			foreignChildId = archive(manager.getCwd(), "SCOPE_NEEDLE foreign child", {
				dir: agentRunDir(foreign.sessionId, "run-1"),
				parentSession: foreign.file,
				sourceBase: sessionsRoot,
			}).id;
			ownChildId = archive(foreignCwd, "SCOPE_NEEDLE own child", {
				dir: agentRunDir(own.sessionId, "run-1"),
				parentSession: own.file,
				sourceBase: sessionsRoot,
			}).id;
			ownFreshChildId = archive(foreignCwd, "SCOPE_NEEDLE own fresh child", {
				dir: agentRunDir(own.sessionId, "run-2"),
				sourceBase: sessionsRoot,
			}).id;
		},
	});
	const search = fauxToolCall("history", { op: "search", query: "SCOPE_NEEDLE", all: true });
	const foreignRead = fauxToolCall("history", { op: "read", id: requireValue(foreignId) });
	const foreignChildRead = fauxToolCall("history", {
		op: "read",
		id: requireValue(foreignChildId),
	});
	const ownRead = fauxToolCall("history", { op: "read", id: requireValue(ownId) });
	const ownChildRead = fauxToolCall("history", { op: "read", id: requireValue(ownChildId) });
	const ownFreshChildRead = fauxToolCall("history", {
		op: "read",
		id: requireValue(ownFreshChildId),
	});
	faux.setResponses([
		toolTurn(search, foreignRead, foreignChildRead, ownRead, ownChildRead, ownFreshChildRead),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("Check archived history.");
	const result = (call: ToolCall) => lastToolResult(sessionManager, { toolCallId: call.id });
	assert.match(textOf(result(search)), /\[user\] SCOPE_NEEDLE own/);
	assert.match(textOf(result(search)), /\[user\] SCOPE_NEEDLE own child/);
	assert.match(textOf(result(search)), /\[user\] SCOPE_NEEDLE own fresh child/);
	assert.doesNotMatch(textOf(result(search)), /\[user\] SCOPE_NEEDLE foreign/);
	assert.equal(result(foreignRead).isError, true);
	assert.equal(result(foreignChildRead).isError, true);
	assert.match(textOf(result(ownRead)), /\[user\] SCOPE_NEEDLE own/);
	assert.match(textOf(result(ownChildRead)), /\[user\] SCOPE_NEEDLE own child/);
	assert.match(textOf(result(ownFreshChildRead)), /\[user\] SCOPE_NEEDLE own fresh child/);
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
	let offset = 0,
		imageOffset = 0;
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

for (const kind of ["fork", "agent-run"]) {
	await test(`history keeps the active journal and follows destination peers after change_dir (${kind})`, async (t) => {
		const workspace = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-history-scope-")));
		try {
			const repoA = join(workspace, "repo-a");
			isolateAgentDir(t, join(workspace, "agent"));
			const repoB = join(workspace, "repo-b");
			for (const [cwd, text] of [
				[repoA, "PEER_SCOPE_NEEDLE: launch project"],
				[repoB, "PEER_SCOPE_NEEDLE: destination project"],
			] as const) {
				mkdirSync(join(cwd, "sub"), { recursive: true });
				runFixtureGit(["init", "-q"], { cwd });
				const peer = await fixture(t, {
					cwd,
					manager: (project) => SessionManager.create(project),
				});
				peer.faux.setResponses([fauxAssistantMessage("Peer reply.")]);
				await peer.session.prompt(text);
			}

			const parent = await fixture(t, {
				cwd: repoA,
				manager: (project) => SessionManager.create(project),
			});
			parent.faux.setResponses([fauxAssistantMessage("Parent reply.")]);
			await parent.session.prompt("Start a session in the launch project.");
			const parentDir = parent.sessionManager.getSessionDir();
			let activeCwd = join(repoA, "sub");
			let archivedId = "";
			const archived = "PEER_SCOPE_NEEDLE: abandoned branch";
			const inContext = "PEER_SCOPE_NEEDLE: active branch";
			const parentOnly = "PEER_SCOPE_NEEDLE: parent after fork";
			const fork = await fixture(t, {
				cwd: repoA,
				manager: (cwd) => {
					const dir =
						kind === "fork"
							? parentDir
							: join(dirname(parentDir), "agent-runs", "owner-a", "run-a");
					return SessionManager.forkFrom(
						requireValue(parent.sessionManager.getSessionFile()),
						cwd,
						dir,
					);
				},
				seed(manager) {
					const branchPoint = requireValue(manager.getLeafId());
					archivedId = manager.appendMessage({
						role: "user",
						content: archived,
						timestamp: 1,
					});
					manager.branch(branchPoint);
					manager.appendMessage({ role: "user", content: inContext, timestamp: 2 });
				},
				afterExtension(pi) {
					pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
						if (isRecord(value)) {
							Reflect.set(value, "result", { cwd: activeCwd });
						}
					});
				},
			});
			parent.faux.setResponses([fauxAssistantMessage("Parent reply after the fork.")]);
			await parent.session.prompt(parentOnly);
			for (const [cwd, nextCwd, expected, other] of [
				[repoA, repoB, "launch project", "destination project"],
				[repoB, repoA, "destination project", "launch project"],
			] as const) {
				activeCwd = join(cwd, "sub");
				const result = await nativeCall(
					fork,
					fauxToolCall("history", {
						op: "search",
						query: "PEER_SCOPE_NEEDLE",
						all: true,
					}),
				);
				const output = textOf(result);
				assert.equal(result.isError, false, output);
				assert.ok(output.includes(`PEER_SCOPE_NEEDLE: ${expected}`), output);
				assert.ok(!output.includes(`PEER_SCOPE_NEEDLE: ${other}`), output);
				assert.equal(output.includes(parentOnly), cwd === repoA, output);
				assert.ok(!output.includes(inContext), output);
				assert.ok(output.includes(archived), output);
				assert.match(output, /\[Skipped \d+ matches already in your active context\.\]/u);

				const [qualified] = requireValue(output.match(new RegExp(`${archivedId}@[\\w-]+`)));
				const peer = requireValue(
					output.match(
						/\[([\w-]+@[\w-]+)\] \[user\] PEER_SCOPE_NEEDLE: (?:launch|destination) project/u,
					)?.[1],
				);
				activeCwd = nextCwd;
				for (const id of [archivedId, qualified]) {
					const read = await nativeCall(
						fork,
						fauxToolCall("history", { op: "read", id }),
					);
					assert.equal(read.isError, false, textOf(read));
					assert.ok(textOf(read).includes(archived), textOf(read));
					if (id === qualified) {
						assert.ok(textOf(read).includes(`[${id}]`), textOf(read));
					}
				}
				const excluded = await nativeCall(
					fork,
					fauxToolCall("history", { op: "read", id: peer }),
				);
				assert.equal(excluded.isError, true, textOf(excluded));
				assert.match(textOf(excluded), /No history entry/u);
			}
		} finally {
			// Register workspace deletion after fixture disposal so journals still exist during evidence retention.
			t.after(() => rmSync(workspace, { recursive: true, force: true }));
		}
	});
}

await test("history recovers current-session entries after change_dir is removed", async (t) => {
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-history-missing-cwd-")));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const launch = join(workspace, "launch");
	const selected = join(workspace, "worktree");
	mkdirSync(launch);
	mkdirSync(selected);
	const message = "CURRENT_SESSION_NEEDLE before rollover";
	const unavailable = `Working directory is no longer available: ${selected}`;
	const h = await fixture(t, {
		cwd: launch,
		seed(manager) {
			manager.appendMessage({ role: "user", content: message, timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage("Saved reply."));
			reset(manager, "Carry on.");
		},
		afterExtension(pi) {
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
				if (isRecord(value)) {
					Reflect.set(
						value,
						"result",
						existsSync(selected) ? { cwd: selected } : { error: unavailable },
					);
				}
			});
		},
	});
	const search = (all?: boolean) =>
		nativeCall(
			h,
			fauxToolCall("history", {
				op: "search",
				query: message,
				...(all === undefined ? {} : { all }),
			}),
		);
	const before = await search(true);
	assert.equal(before.isError, false, textOf(before));
	const [qualified, entryId] = requireValue(textOf(before).match(/\b([\w-]+)@[\w-]+/u));
	const id = requireValue(entryId);
	rmSync(selected, { recursive: true });

	await t.test("current-session search succeeds with all false or omitted", async () => {
		for (const all of [false, undefined]) {
			const result = await search(all);
			assert.equal(result.isError, false, textOf(result));
			assert.ok(textOf(result).includes(`[${id}] [user] ${message}`), textOf(result));
		}
	});
	await t.test("current-session read accepts bare and file-qualified IDs", async () => {
		for (const reference of [id, qualified]) {
			const result = await nativeCall(
				h,
				fauxToolCall("history", { op: "read", id: reference }),
			);
			assert.equal(result.isError, false, textOf(result));
			assert.ok(textOf(result).includes(`[${reference}]`), textOf(result));
			assert.ok(textOf(result).includes(`[user] ${message}`), textOf(result));
		}
	});
	await t.test("project-wide search reports the missing working directory", async () => {
		const result = await search(true);
		assert.equal(result.isError, true);
		assert.equal(textOf(result), unavailable);
	});
});

await test("notes and history honor active change_dir execution cwd, fail closed on removed cwd, and skip fork snapshots for readOnly subagents", async (t) => {
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-active-cwd-")));
	try {
		const launchDir = join(workspace, "ecosystem");
		const docsDir = join(launchDir, "docs");
		const repoB = join(workspace, "repo-b");
		const repoBSub = join(repoB, "sub");
		mkdirSync(docsDir, { recursive: true });
		mkdirSync(repoBSub, { recursive: true });
		runFixtureGit(["init", "-q"], { cwd: launchDir });
		runFixtureGit(["init", "-q"], { cwd: repoB });

		isolateAgentDir(t, join(workspace, "agent"));
		const repoBSession = await fixture(t, {
			cwd: repoB,
			manager: (cwd) => SessionManager.create(cwd),
		});
		repoBSession.faux.setResponses([fauxAssistantMessage("Repo B historical answer.")]);
		await repoBSession.session.prompt("REPO_B_HISTORICAL_NEEDLE: destination session content");

		const repoASession = await fixture(t, {
			cwd: launchDir,
			manager: (cwd) => SessionManager.create(cwd),
		});
		repoASession.faux.setResponses([fauxAssistantMessage("Repo A historical answer.")]);
		await repoASession.session.prompt("REPO_A_HISTORICAL_NEEDLE: launch session content");

		let activeReply: { readonly cwd: string; readonly error?: string } | undefined;
		const targetManagers = new Set<unknown>();
		const main = await fixture(t, {
			cwd: launchDir,
			manager: (cwd) => SessionManager.create(cwd),
			afterExtension(pi) {
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
					if (!isRecord(value) || !targetManagers.has(value["sessionManager"])) {
						return;
					}
					if (activeReply !== undefined) {
						Reflect.set(value, "result", activeReply);
					}
				});
			},
		});
		targetManagers.add(main.sessionManager);

		activeReply = { cwd: repoB };
		const writeReceipt = await notesCall(main, {
			op: "write",
			path: "slice.md",
			content: "scoped to repoB",
		});
		const expectedNotePath = join(repoB, ".pi", "notes", "slice.md");
		assert.match(
			writeReceipt,
			new RegExp(expectedNotePath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
		);
		assert.equal(readFileSync(expectedNotePath, "utf8"), "scoped to repoB");
		assert.equal(existsSync(join(launchDir, ".pi", "notes", "slice.md")), false);

		const listOutput = await notesCall(main, { op: "list" });
		assert.match(listOutput, /slice\.md/u);

		assert.notEqual(
			main.sessionManager.getSessionDir(),
			repoBSession.sessionManager.getSessionDir(),
		);
		for (const [cwd, expected, other] of [
			[docsDir, "REPO_A_HISTORICAL_NEEDLE: launch session content", "REPO_B"],
			[repoB, "REPO_B_HISTORICAL_NEEDLE: destination session content", "REPO_A"],
			[repoBSub, "REPO_B_HISTORICAL_NEEDLE: destination session content", "REPO_A"],
		] as const) {
			activeReply = { cwd };
			const search = await nativeCall(
				main,
				fauxToolCall("history", { op: "search", query: "HISTORICAL_NEEDLE", all: true }),
			);
			const output = textOf(search);
			assert.equal(search.isError, false, output);
			assert.ok(output.includes(expected), `${cwd}: ${output}`);
			assert.ok(!output.includes(other), `${cwd}: ${output}`);
			const id = requireValue(output.match(/\b[\w-]+@[\w-]+/u)?.[0]);
			const read = await nativeCall(main, fauxToolCall("history", { op: "read", id }));
			assert.equal(read.isError, false, textOf(read));
			assert.ok(textOf(read).includes(expected), `${cwd}: ${textOf(read)}`);
		}

		// Fail closed when active change_dir directory was removed.
		const deletedDir = join(workspace, "deleted-worktree");
		activeReply = {
			cwd: deletedDir,
			error: `Working directory is no longer available: ${deletedDir}`,
		};
		const failedNotes = await nativeCall(main, fauxToolCall("notes", { op: "list" }));
		assert.equal(failedNotes.isError, true);
		assert.match(textOf(failedNotes), /Working directory is no longer available:/u);

		const failedHistory = await nativeCall(
			main,
			fauxToolCall("history", { op: "search", query: "REPO_B", all: true }),
		);
		assert.equal(failedHistory.isError, true);
		assert.match(textOf(failedHistory), /Working directory is no longer available:/u);

		// A readOnly forked subagent (launch.json with readOnly: true beside its sessionFile) reads parent notes without creating .pi/notes/.forks/*.
		const repoBParent = await fixture(t, { cwd: repoB });
		await notesCall(repoBParent, {
			op: "write",
			path: "shared.md",
			content: "parent note body",
		});
		const readOnlyChild = await hostFixture(t, {
			cwd: repoB,
			manager: (cwd, directory) => {
				const childDir = join(directory, "agent-runs", "owner-1", "run-1");
				mkdirSync(childDir, { recursive: true });
				const manager = SessionManager.forkFrom(
					requireValue(repoBParent.sessionManager.getSessionFile()),
					cwd,
					childDir,
				);
				writeFileSync(
					join(childDir, "launch.json"),
					JSON.stringify({
						version: 1,
						id: "run-1",
						sessionFile: manager.getSessionFile(),
						sessionId: manager.getSessionId(),
						context: "fork",
						readOnly: true,
					}),
				);
				return manager;
			},
		});
		const childListing = await notesCall(readOnlyChild, { op: "list" });
		assert.match(childListing, /shared\.md/u);
		const childRead = await notesCall(readOnlyChild, { op: "read", path: "shared.md" });
		assert.match(childRead, /parent note body/u);
		assert.equal(
			existsSync(join(repoB, ".pi", "notes", ".forks")),
			false,
			"readOnly fork child must not materialize a .pi/notes/.forks copy on disk",
		);
	} finally {
		// Register workspace deletion after fixture disposal so journals still exist during evidence retention.
		t.after(() => rmSync(workspace, { recursive: true, force: true }));
	}
});
