import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs, {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { unknownArray } from "../../src/core-contracts.ts";
import { createNotesRootResolver } from "../../src/note-store.ts";
import { scanSourceEntries } from "../../src/note-provenance.ts";
import { NOTES_BINDING, forkScope, resolveNoteScopes } from "../../src/note-scopes.ts";
import { createRetainedTailLookup, sameRetainedMessage } from "../../src/retained-tail.ts";
import { shortKey } from "../../src/message-text.ts";
import { scopedSessionFiles } from "../../src/session-files.ts";
import {
	headerReader,
	resolveProjectLayout,
	sessionFiles,
} from "../../src/session-project-scope.ts";
import { deepFreeze, loadFixture, record, requireValue } from "../harness.ts";

await test("only tracking reuses a resolved notes root for repeated calls on the same cwd", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-notesdir-cache-")));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(join(root, ".git"));
	const nested = join(root, "packages", "app", "src");
	mkdirSync(nested, { recursive: true });
	const notesDir = createNotesRootResolver();

	const expected = join(root, ".pi", "notes");
	assert.equal(notesDir(nested), expected);

	const existsSpy = t.mock.method(fs, "existsSync");
	const realpathSpy = t.mock.method(fs, "realpathSync");
	syncBuiltinESMExports();
	try {
		assert.equal(notesDir(nested), expected);
		const markers = existsSpy.mock.calls
			.map(({ arguments: [path] }) => String(path))
			.filter((path) => path.endsWith(".git"));
		assert.ok(markers.includes(join(root, ".git")));
		assert.equal(new Set(markers).size, markers.length, "probe each Git ancestor once");
		existsSpy.mock.resetCalls();
		realpathSpy.mock.resetCalls();
		for (let i = 0; i < 20; i++) {
			assert.equal(notesDir(nested, "tracking"), expected);
		}
		assert.equal(existsSpy.mock.callCount(), 0);
		assert.equal(realpathSpy.mock.callCount(), 0);
	} finally {
		existsSpy.mock.restore();
		realpathSpy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("scope resolution shares missing ancestors but follows a new link on the next lookup", (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-scope-resolution-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, "notes");
	const scopes = [
		{ root, scope: "" },
		{ root, scope: ".forks/a/notes" },
	];
	const native = t.mock.method(fs.realpathSync, "native");
	const first = resolveNoteScopes(scopes);
	const paths = native.mock.calls.map(({ arguments: [path] }) => String(path));
	native.mock.restore();
	assert.equal(requireValue(first[1]).canonicalDirectory, join(root, ".forks/a/notes"));
	assert.ok(paths.includes(root));
	assert.equal(new Set(paths).size, paths.length);
	symlinkSync(cwd, root, "dir");
	assert.equal(
		requireValue(resolveNoteScopes(scopes)[1]).canonicalDirectory,
		join(cwd, ".forks/a/notes"),
	);
});

await test("ordinary file tool calls skip ancestor scans and git walks while still tracking notes and directory aliases", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-guard-fastpath-")));
	t.after(() => {
		rmSync(cwd, { recursive: true, force: true });
	});
	mkdirSync(join(cwd, ".git"));
	mkdirSync(join(cwd, "src"), { recursive: true });
	const srcFile = join(cwd, "src", "index.ts");
	writeFileSync(srcFile, "export const x = 1;\n");
	const notesRoot = join(cwd, ".pi", "notes");
	mkdirSync(notesRoot, { recursive: true });
	const noteFile = join(notesRoot, "task.md");
	writeFileSync(noteFile, "initial note");
	const notesAlias = join(cwd, "notes-alias");
	symlinkSync(notesRoot, notesAlias, "dir");

	const parentFile = join(cwd, "parent.jsonl");
	symlinkSync(parentFile, parentFile);
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const owner = requireValue(manager.getHeader());
	const scope = forkScope(owner);
	manager.appendCustomEntry(NOTES_BINDING, {
		version: 1,
		kind: "fork",
		owner,
		root: notesRoot,
		scope,
		source: { root: notesRoot, scope: "" },
		seeds: [],
		absent: [],
	});

	const { extension, runtime } = await loadFixture(
		createPosthorse(() => ({ enabled: true, reserveTokens: 16_384 })),
	);
	const appended: { readonly type: string; readonly data: unknown }[] = [];
	runtime.appendEntry = (customType, data) => {
		appended.push({ type: customType, data });
		manager.appendCustomEntry(customType, data);
	};
	const ctx = {
		cwd,
		sessionManager: manager,
		getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
	};
	for (const start of requireValue(extension.handlers.get("session_start"))) {
		await start({ type: "session_start" }, ctx);
	}

	const toolCalls = requireValue(extension.handlers.get("tool_call"));
	const toolResults = requireValue(extension.handlers.get("tool_result"));
	const toolEnds = requireValue(extension.handlers.get("tool_execution_end"));

	const realpathNativeSpy = t.mock.method(fs.realpathSync, "native");
	const existsSpy = t.mock.method(fs, "existsSync");
	syncBuiltinESMExports();
	try {
		for (let i = 0; i < 10; i++) {
			const toolCallId = `read-${i}`;
			for (const handler of toolCalls) {
				await handler({ toolName: "read", toolCallId, input: { path: srcFile } }, ctx);
			}
			for (const handler of toolResults) {
				await handler(
					{ toolName: "read", toolCallId, input: { path: srcFile }, isError: false },
					ctx,
				);
			}
			for (const handler of toolEnds) {
				await handler({ toolName: "read", toolCallId }, ctx);
			}
		}
		assert.equal(
			realpathNativeSpy.mock.callCount(),
			10,
			"non-note file reads should only canonicalize the target path once, never scopes or git roots",
		);
		assert.equal(existsSpy.mock.callCount(), 0, "non-note file reads must not walk git roots");
	} finally {
		realpathNativeSpy.mock.restore();
		existsSpy.mock.restore();
		syncBuiltinESMExports();
	}

	// Reading and writing through a directory symlink alias still tracks the note and prepares writes.
	const aliasNote = join(notesAlias, "task.md");
	const forkDir = join(notesRoot, scope);
	const aliasDir = join(cwd, "fork-alias");
	mkdirSync(forkDir, { recursive: true });
	symlinkSync(forkDir, aliasDir, "dir");
	const aliasForkNote = join(aliasDir, "task.md");
	for (const [toolCallId, toolName, path] of [
		["read-note", "read", noteFile],
		["read-alias", "read", aliasNote],
		["write-alias", "write", aliasForkNote],
	] as const) {
		for (const handler of toolCalls) {
			await handler({ toolName, toolCallId, input: { path } }, ctx);
		}
		for (const handler of toolResults) {
			await handler({ toolName, toolCallId, input: { path }, isError: false }, ctx);
		}
		for (const handler of toolEnds) {
			await handler({ toolName, toolCallId }, ctx);
		}
	}
	const touches = appended.filter((entry) => entry.type === "posthorse-note-touch");
	assert.ok(
		touches.some((entry) => JSON.stringify(entry.data).includes('"toolCallId":"read-alias"')),
		"reads through a symlinked notes directory alias must record a note touch",
	);
	assert.ok(
		touches.some((entry) => JSON.stringify(entry.data).includes('"toolCallId":"write-alias"')),
		"writes through a symlinked fork notes directory alias must record a note touch",
	);
});

await test("all three context hooks accept deep-frozen input, copy only edits and reuse unchanged settings and projections", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-turn-cache-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const manager = SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	});
	const projectionSpy = t.mock.fn(manager.buildSessionProjection.bind(manager));
	const sessionManager = {
		getHeader: manager.getHeader.bind(manager),
		getSessionId: manager.getSessionId.bind(manager),
		getLeafId: manager.getLeafId.bind(manager),
		getSessionDir: manager.getSessionDir.bind(manager),
		getSessionFile: manager.getSessionFile.bind(manager),
		getEntries: manager.getEntries.bind(manager),
		getBranch: manager.getBranch.bind(manager),
		getEntry: manager.getEntry.bind(manager),
		buildSessionProjection: projectionSpy,
	};

	const { extension, runtime } = await loadFixture(createPosthorse());
	const inMemorySpy = t.mock.method(SettingsManager, "inMemory");
	runtime.getSettings = () => ({ compaction: { enabled: true, reserveTokens: 24_000 } });
	runtime.getActiveTools = () => ["codemode", "notes", "history"];
	const sourceInfo = requireValue(extension.tools.values().next().value).sourceInfo;
	const allToolsSpy = t.mock.fn(() => [
		{
			name: "codemode",
			description: "codemode",
			parameters: {},
			exposure: "model-only" as const,
			sourceInfo,
		},
		{
			name: "notes",
			description: "notes",
			parameters: {},
			exposure: "direct" as const,
			sourceInfo,
		},
	]);
	runtime.getAllTools = allToolsSpy;
	runtime.appendEntry = (customType, data) => {
		manager.appendCustomEntry(customType, data);
	};
	const ctx = {
		cwd,
		sessionManager,
		getContextUsage: () => ({ tokens: 2000, contextWindow: 200_000, percent: 1 }),
		getSystemPrompt: () => "System prompt",
	};

	const beforeHandlers = requireValue(extension.handlers.get("before_agent_start"));
	const contextHandlers = requireValue(extension.handlers.get("context_with_system"));
	const systemPromptOptions = {
		sections: { codemode: "<codemode>listed</codemode>" },
		hiddenTools: ["notes"],
	};
	for (const handler of beforeHandlers) {
		await handler({ systemPromptOptions }, ctx);
	}
	const messages = deepFreeze([
		{
			role: "system",
			content: "System prompt",
			sections: { codemode: "<codemode>listed</codemode>" },
			toolsAdded: [
				{
					name: "codemode",
					description: "codemode",
					parameters: { properties: { code: { type: "string" } } },
				},
			],
			timestamp: 0,
		},
		{ role: "user", content: [{ type: "text", text: "start" }], timestamp: 1 },
	]);
	allToolsSpy.mock.resetCalls();
	assert.equal(contextHandlers.length, 3);
	const observe = requireValue(contextHandlers[0]);
	const filter = requireValue(contextHandlers[1]);
	const guide = requireValue(contextHandlers[2]);
	assert.equal(await observe({ messages }, ctx), undefined);
	assert.equal(await filter({ messages }, ctx), undefined);
	const updated = requireValue(unknownArray(record(await guide({ messages }, ctx))["messages"]));
	assert.notEqual(updated, messages);
	assert.notEqual(updated[0], messages[0]);
	assert.equal(record(updated[0])["toolsAdded"], messages[0]?.toolsAdded);
	assert.equal(updated[1], messages[1]);
	const sections = record(record(updated[0])["sections"]);
	const stale = {
		role: "custom",
		customType: "posthorse-reminder",
		details: { windowId: "old" },
	};
	const withReminder = deepFreeze([...updated, stale]);
	assert.deepEqual(record(await filter({ messages: withReminder }, ctx))["messages"], updated);
	const mixed = {
		role: "system",
		content: "",
		sections: { ...sections, extra: "keep" },
		timestamp: 2,
	};
	const replay = {
		role: "system",
		content: "",
		sections: { posthorse: sections["posthorse"] },
		timestamp: 3,
	};
	const patches = deepFreeze([...updated, mixed, replay]);
	const pruned = record(await guide({ messages: patches }, ctx))["messages"];
	assert.deepEqual(pruned, [
		...updated,
		{ ...mixed, sections: { codemode: sections["codemode"], extra: "keep" } },
	]);
	assert.ok(Array.isArray(pruned));
	assert.equal(pruned[0], updated[0]);
	assert.notEqual(pruned[2], mixed);
	// First turn may read tools once for initial guidance epoch creation, never in codemodeModelTools.
	assert.equal(
		inMemorySpy.mock.callCount(),
		1,
		"SettingsManager.inMemory should be constructed once for unchanged compaction settings",
	);

	// Running context_with_system again on the same leaf reuses projection, settings, and skips getAllTools.
	const projectionsAfterFirst = projectionSpy.mock.callCount();
	allToolsSpy.mock.resetCalls();
	for (const handler of contextHandlers) {
		assert.equal(await handler({ messages: deepFreeze(updated) }, ctx), undefined);
	}
	assert.equal(
		allToolsSpy.mock.callCount(),
		0,
		"codemodeModelTools must not call getAllTools when codemode section is present",
	);
	assert.equal(projectionSpy.mock.callCount(), projectionsAfterFirst);
	assert.equal(inMemorySpy.mock.callCount(), 1);
});

await test("sameRetainedMessage avoids JSON.stringify on large text messages and lookup caches same leaf", (t) => {
	const largeText = "x".repeat(50_000);
	const journal = {
		role: "user",
		timestamp: 100,
		content: [{ type: "text", text: largeText }],
	};
	const event = structuredClone(journal);
	const stringifySpy = t.mock.method(JSON, "stringify");
	try {
		assert.equal(sameRetainedMessage(journal, event), true);
		assert.equal(
			sameRetainedMessage(journal, {
				...event,
				content: [{ type: "text", text: "different" }],
			}),
			false,
		);
		assert.equal(
			stringifySpy.mock.callCount(),
			0,
			"plain message equality should not invoke JSON.stringify",
		);
	} finally {
		stringifySpy.mock.restore();
	}

	const kept = { type: "message", id: "m1", parentId: null, message: journal };
	const compaction = { type: "compaction", id: "c1", parentId: "m1", firstKeptEntryId: "m1" };
	const branch = [kept, compaction];
	let projectionCalls = 0;
	const ctx = {
		sessionManager: {
			getSessionId: () => "s1",
			getSessionFile: () => "/tmp/s1.jsonl",
			getLeafId: () => "c1",
			getEntry: (id: string) => branch.find((entry) => entry.id === id),
			getBranch: () => branch,
			buildSessionProjection: () => {
				projectionCalls += 1;
				return {
					entries: [{ sourceEntry: kept, messages: [journal] }],
					messages: [journal],
				};
			},
		},
	};
	const summary = { role: "compactionSummary", summary: "record" };
	const interleaved = { role: "system", content: "interleaved" };
	const trailingUser = { role: "user", content: "next" };
	const lookup = createRetainedTailLookup();
	assert.equal(
		lookup.find([summary, event, interleaved, trailingUser], 0, ctx, {
			stale: () => false,
			staleKey: "none",
		}),
		2,
	);
	assert.equal(
		lookup.find([summary, interleaved, event, trailingUser], 0, ctx, {
			stale: () => false,
			staleKey: "none",
		}),
		3,
		"reordered middle messages on the same leaf must recompute the retained-tail boundary",
	);
	assert.equal(projectionCalls, 1);
});

await test("scanSourceEntries filters non-note custom entries and caches unchanged parent files", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-provenance-cache-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const parentFile = join(dir, "parent.jsonl");
	const binding = {
		version: 1,
		kind: "project",
		owner: { id: "p1", timestamp: "2026-12-01T00:00:00.000Z" },
		root: join(dir, ".pi", "notes"),
		scope: "",
	};
	const lines = [
		JSON.stringify({
			type: "session",
			id: "p1",
			timestamp: "2026-12-01T00:00:00.000Z",
			cwd: dir,
		}),
		JSON.stringify({ type: "custom", customType: NOTES_BINDING, data: binding }),
		...Array.from({ length: 50 }, (_, index) =>
			JSON.stringify({
				type: "custom",
				customType: "posthorse-window-guidance",
				data: { version: 1, index },
			}),
		),
	];
	writeFileSync(parentFile, `${lines.join("\n")}\n`);

	const first = await scanSourceEntries(parentFile);
	assert.equal(first.entries.length, 2);
	assert.equal(first.entries[0]?.type, "session");
	assert.equal(first.entries[1]?.customType, NOTES_BINDING);

	const second = await scanSourceEntries(parentFile);
	assert.equal(second.entries.length, 2);
	assert.equal(second.entries[0], first.entries[0]);
	assert.equal(second.entries[1], first.entries[1]);

	// Appending to the file invalidates the stat-keyed cache.
	writeFileSync(
		parentFile,
		`${lines.join("\n")}\n${JSON.stringify({
			type: "custom",
			customType: NOTES_BINDING,
			data: { ...binding, root: join(dir, ".pi", "notes-v2") },
		})}\n`,
	);
	const third = await scanSourceEntries(parentFile);
	assert.equal(third.entries.length, 3);
	assert.notEqual(third.entries[0], first.entries[0]);
});

await test("fileKey lookups and agent-run owner resolution avoid scanning unrelated sibling project dirs", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-sibling-skip-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionsRoot = join(root, "sessions");
	const projectCwd = join(root, "work", "my-app");
	const encoded = `--${projectCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
	const projectDir = join(sessionsRoot, encoded);
	const unrelatedDir = join(sessionsRoot, "--unrelated-other-project--");
	const runDir = join(sessionsRoot, "agent-runs", "owner-1", "run-1");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(unrelatedDir, { recursive: true });
	mkdirSync(runDir, { recursive: true });

	const ownerFile = join(projectDir, "2026-01-01T00-00-00-000Z_owner-1.jsonl");
	const unrelatedFile = join(unrelatedDir, "2026-01-02T00-00-00-000Z_other.jsonl");
	const childFile = join(runDir, "2026-01-03T00-00-00-000Z_child-1.jsonl");
	writeFileSync(
		ownerFile,
		`${JSON.stringify({ type: "session", version: 3, id: "owner-1", cwd: projectCwd })}\n`,
	);
	writeFileSync(
		unrelatedFile,
		`${JSON.stringify({ type: "session", version: 3, id: "other-1", cwd: "/other" })}\n`,
	);
	writeFileSync(
		childFile,
		`${JSON.stringify({ type: "session", version: 3, id: "child-1", cwd: projectCwd })}\n`,
	);

	// 1. Agent-run layout resolution finds owner-1 inside encoded(projectCwd) without reading unrelatedDir.
	const readFiles: string[] = [];
	const baseReader = headerReader();
	const trackingReader = async (file: string) => {
		readFiles.push(file);
		return baseReader(file);
	};
	const layout = await resolveProjectLayout(
		{ dir: runDir, cwd: projectCwd, currentFile: childFile },
		trackingReader,
	);
	assert.equal(layout.projectDir, projectDir);
	assert.equal(
		readFiles.some((file) => file.startsWith(unrelatedDir)),
		false,
		"agent-run owner resolution must not read headers from unrelated sibling project dirs",
	);

	// 2. Scoped lookup by fileKey matching a base project file does not touch unrelated sibling dirs.
	const key = shortKey("2026-01-01T00-00-00-000Z_owner-1.jsonl");
	const found: string[] = [];
	for await (const item of scopedSessionFiles({
		dir: projectDir,
		cwd: projectCwd,
		currentFile: ownerFile,
		fileKey: key,
	})) {
		found.push(item.file);
	}
	assert.deepEqual(found, [ownerFile]);
});

await test("distinct run owners share sibling listings and header traversal during base fork discovery", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-owner-share-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionsRoot = join(root, "sessions");
	const projectCwd = join(root, "work", "my-app");
	const encoded = `--${projectCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
	const projectDir = join(sessionsRoot, encoded);
	const siblingDirA = join(sessionsRoot, "--sibling-owner-a--");
	const siblingDirB = join(sessionsRoot, "--sibling-owner-b--");
	const agentRunsDir = join(sessionsRoot, "agent-runs");
	const writeSession = (file: string, header: Record<string, unknown>) => {
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(
			file,
			`${JSON.stringify({
				type: "session",
				version: 3,
				timestamp: "2026-01-01T00:00:00Z",
				...header,
			})}\n`,
		);
	};
	const mainFile = join(projectDir, "2026-01-01T00-00-00-000Z_main.jsonl");
	writeSession(mainFile, { id: "main", cwd: projectCwd });
	const ownerAFile = join(siblingDirA, "2026-01-01T00-00-00-000Z_owner-a.jsonl");
	const ownerBFile = join(siblingDirB, "2026-01-01T00-00-00-000Z_owner-b.jsonl");
	writeSession(ownerAFile, { id: "owner-a", cwd: projectCwd });
	writeSession(ownerBFile, { id: "owner-b", cwd: projectCwd });
	const runAFile = join(agentRunsDir, "owner-a", "run-1", "2026-01-01T00-00-00-000Z_run-a.jsonl");
	const runBFile = join(agentRunsDir, "owner-b", "run-1", "2026-01-01T00-00-00-000Z_run-b.jsonl");
	writeSession(runAFile, { id: "run-a", cwd: projectCwd });
	writeSession(runBFile, { id: "run-b", cwd: projectCwd });
	const forkAFile = join(projectDir, "2026-01-02T00-00-00-000Z_fork-a.jsonl");
	const forkBFile = join(projectDir, "2026-01-03T00-00-00-000Z_fork-b.jsonl");
	writeSession(forkAFile, { id: "fork-a", cwd: projectCwd, parentSession: runAFile });
	writeSession(forkBFile, { id: "fork-b", cwd: projectCwd, parentSession: runBFile });

	const listingPaths = new Set([sessionsRoot, siblingDirA, siblingDirB]);
	const statSpy = t.mock.method(fsPromises, "stat");
	syncBuiltinESMExports();
	try {
		const found: string[] = [];
		for await (const item of scopedSessionFiles({
			dir: projectDir,
			cwd: projectCwd,
			currentFile: mainFile,
			currentSessionId: "main",
		})) {
			found.push(item.source);
		}
		assert.ok(found.includes("2026-01-02T00-00-00-000Z_fork-a.jsonl"));
		assert.ok(found.includes("2026-01-03T00-00-00-000Z_fork-b.jsonl"));
		for (const dir of listingPaths) {
			assert.equal(
				statSpy.mock.calls.filter(({ arguments: [path] }) => String(path) === dir).length,
				1,
				`list ${dir} once across owner lookups`,
			);
		}
	} finally {
		statSpy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("sessionFiles and agent-run discovery bound concurrent readdir fan-out", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-dir-batch-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionsRoot = join(root, "sessions");
	const projectDir = join(sessionsRoot, "project");
	const agentRunsDir = join(sessionsRoot, "agent-runs");
	mkdirSync(projectDir, { recursive: true });
	for (let i = 0; i < 40; i++) {
		const nested = join(projectDir, `nested-${i}`);
		mkdirSync(nested, { recursive: true });
		writeFileSync(
			join(nested, `s-${i}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id: `owner-${i}`, cwd: root })}\n`,
		);
		const run = join(agentRunsDir, `owner-${i}`, "run-1");
		mkdirSync(run, { recursive: true });
		writeFileSync(
			join(run, `r-${i}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id: `run-${i}`, cwd: root })}\n`,
		);
	}

	let active = 0;
	let peak = 0;
	const realReaddir = fsPromises.readdir.bind(fsPromises);
	const spy = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof fsPromises.readdir>) => {
			active++;
			peak = Math.max(peak, active);
			try {
				await delay(2);
				return await realReaddir(...args);
			} finally {
				active--;
			}
		},
	);
	syncBuiltinESMExports();
	try {
		const discovered = await sessionFiles(projectDir);
		assert.equal(discovered.length, 40);
		assert.ok(peak <= 16, `sessionFiles peak readdir concurrency was ${peak} (> 16)`);

		peak = 0;
		const scoped: string[] = [];
		for await (const item of scopedSessionFiles({ dir: projectDir, cwd: root })) {
			scoped.push(item.file);
		}
		assert.equal(scoped.length, 80);
		assert.ok(peak <= 16, `scopedSessionFiles peak readdir concurrency was ${peak} (> 16)`);
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});
