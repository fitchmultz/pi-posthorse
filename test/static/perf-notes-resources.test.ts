import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs, {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { StatCache } from "../../src/bounded-cache.ts";
import { createNotesRootResolver } from "../../src/note-store.ts";
import { readSessionHeaderEntry } from "../../src/note-journal-source.ts";
import { createReferenceResolver, scanSourceEntries } from "../../src/note-provenance.ts";
import {
	NOTES_BINDING,
	NOTES_TOUCH,
	forkScope,
	resolveNoteScopes,
	type ForkBinding,
} from "../../src/note-scopes.ts";
import { executeFixtureTool, loadFixture, record, requireValue } from "../harness.ts";

await test("only tracking reuses a resolved notes root for repeated calls on the same cwd", (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-notesdir-cache-"));
	const root = realpathSync(temp.path);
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
		assert.equal(notesDir(nested, "tracking"), expected);
		assert.equal(existsSpy.mock.callCount(), 0);
		assert.equal(realpathSpy.mock.callCount(), 0);
	} finally {
		existsSpy.mock.restore();
		realpathSpy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("scope resolution shares missing ancestors but follows a new link on the next lookup", (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-scope-resolution-"));
	const cwd = realpathSync(temp.path);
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
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-guard-fastpath-"));
	const cwd = realpathSync(temp.path);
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
	const runFileTool = async (toolCallId: string, toolName: string, path: string) => {
		const event = { toolName, toolCallId, input: { path } };
		for (const handler of toolCalls) {
			await handler(event, ctx);
		}
		for (const handler of toolResults) {
			await handler({ ...event, isError: false }, ctx);
		}
		for (const handler of toolEnds) {
			await handler(event, ctx);
		}
	};

	const realpathNativeSpy = t.mock.method(fs.realpathSync, "native");
	const existsSpy = t.mock.method(fs, "existsSync");
	syncBuiltinESMExports();
	try {
		await runFileTool("source-read", "read", srcFile);
		assert.equal(
			realpathNativeSpy.mock.callCount(),
			1,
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
	await runFileTool("read-alias", "read", aliasNote);
	await runFileTool("write-alias", "write", aliasForkNote);
	assert.deepEqual(
		appended
			.filter((entry) => entry.type === NOTES_TOUCH)
			.map((entry) => record(entry.data)["toolCallId"]),
		["read-alias", "write-alias"],
	);
});

await test("scanSourceEntries filters non-note custom entries and caches unchanged parent files", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-provenance-cache-"));
	const dir = realpathSync(temp.path);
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

	const open = t.mock.method(fsPromises, "open");
	syncBuiltinESMExports();
	try {
		assert.deepEqual(await scanSourceEntries(parentFile), first);
		assert.equal(
			open.mock.calls.some(({ arguments: [path] }) => path === parentFile),
			false,
		);
	} finally {
		open.mock.restore();
		syncBuiltinESMExports();
	}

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
	assert.deepEqual(third.entries[2]?.data, { ...binding, root: join(dir, ".pi", "notes-v2") });
});

await test("scanSourceEntries invalidates cache on in-place size-growing rewrites and truncations", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-provenance-rewrite-"));
	const dir = realpathSync(temp.path);
	const parentFile = join(dir, "parent.jsonl");
	const session = JSON.stringify({
		type: "session",
		id: "p1",
		timestamp: "2026-12-01T00:00:00.000Z",
		cwd: dir,
	});
	const binding = {
		version: 1,
		kind: "project",
		owner: { id: "p1", timestamp: "2026-12-01T00:00:00.000Z" },
		root: join(dir, ".pi", "notes-v1"),
		scope: "",
	};
	writeFileSync(
		parentFile,
		`${[session, JSON.stringify({ type: "custom", customType: NOTES_BINDING, data: binding })].join("\n")}\n`,
	);
	const initialStat = statSync(parentFile);
	const first = await scanSourceEntries(parentFile);
	assert.equal(first.entries.length, 2);
	assert.deepEqual(first.entries[1]?.data, binding);

	// Rewrite in-place with the same inode and a strictly larger size, mutating the earlier prefix.
	const rewrittenBinding = { ...binding, root: join(dir, ".pi", "notes-rewritten") };
	const padding = JSON.stringify({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: "2026-12-01T00:00:01.000Z",
		message: { role: "user", content: "x".repeat(256), timestamp: 1 },
	});
	writeFileSync(
		parentFile,
		`${[
			session,
			JSON.stringify({ type: "custom", customType: NOTES_BINDING, data: rewrittenBinding }),
			padding,
		].join("\n")}\n`,
	);
	const rewrittenStat = statSync(parentFile);
	assert.equal(rewrittenStat.ino, initialStat.ino);
	assert.ok(rewrittenStat.size > initialStat.size);
	const afterRewrite = await scanSourceEntries(parentFile);
	assert.equal(afterRewrite.entries.length, 2);
	assert.deepEqual(afterRewrite.entries[1]?.data, rewrittenBinding);

	// Truncate in-place back to the session header only.
	writeFileSync(parentFile, `${session}\n`);
	const truncatedStat = statSync(parentFile);
	assert.ok(truncatedStat.size < initialStat.size);
	const afterTruncate = await scanSourceEntries(parentFile);
	assert.equal(afterTruncate.entries.length, 1);
	assert.equal(afterTruncate.entries[0]?.type, "session");
});

await test("scanSourceEntries does not cache a mid-read mutated journal snapshot", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-provenance-midread-"));
	const dir = realpathSync(temp.path);
	const parentFile = join(dir, "parent.jsonl");
	const session = JSON.stringify({
		type: "session",
		id: "p1",
		timestamp: "2026-12-01T00:00:00.000Z",
		cwd: dir,
	});
	const binding = {
		version: 1,
		kind: "project",
		owner: { id: "p1", timestamp: "2026-12-01T00:00:00.000Z" },
		root: join(dir, ".pi", "notes"),
		scope: "",
	};
	writeFileSync(parentFile, `${session}\n`);

	const originalOpen = fsPromises.open;
	let mutated = false;
	const openSpy = t.mock.method(
		fsPromises,
		"open",
		async (...args: Parameters<typeof fsPromises.open>) => {
			const handle = await originalOpen(...args);
			if (!mutated && String(args[0]) === parentFile) {
				mutated = true;
				appendFileSync(
					parentFile,
					`${JSON.stringify({ type: "custom", customType: NOTES_BINDING, data: binding })}\n`,
				);
			}
			return handle;
		},
	);
	syncBuiltinESMExports();
	try {
		// First scan observes a concurrent append between initial stat and completion, so it skips caching.
		await scanSourceEntries(parentFile);
		const callsAfterFirst = openSpy.mock.calls.filter(
			({ arguments: [path] }) => String(path) === parentFile,
		).length;
		assert.equal(callsAfterFirst, 1);

		// Second scan must re-open rather than serving the uncached mid-read snapshot.
		const second = await scanSourceEntries(parentFile);
		const callsAfterSecond = openSpy.mock.calls.filter(
			({ arguments: [path] }) => String(path) === parentFile,
		).length;
		assert.equal(callsAfterSecond, 2);
		assert.equal(second.entries.length, 2);
		assert.deepEqual(second.entries[1]?.data, binding);
	} finally {
		openSpy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("createReferenceResolver retries lazy entry loading after a transient rejection", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-resolver-retry-"));
	const root = join(realpathSync(temp.path), ".pi", "notes");
	const owner = { id: "m1", timestamp: "2026-12-01T00:00:00.000Z" };
	const grandScope = { root, scope: "" };
	const middleScope = { root, scope: forkScope(owner) };
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "grand.md"), "grandparent note");

	let calls = 0;
	const resolver = createReferenceResolver([], {
		loadEntries: () => {
			calls += 1;
			if (calls === 1) {
				return Promise.reject(
					Object.assign(new Error("transient abort"), { name: "AbortError" }),
				);
			}
			return Promise.resolve([
				{
					type: "custom",
					customType: NOTES_BINDING,
					data: {
						version: 1,
						kind: "fork",
						owner,
						root,
						scope: middleScope.scope,
						source: grandScope,
						seeds: [],
						absent: [],
					},
				},
			]);
		},
	});
	await assert.rejects(() => resolver.resolve(middleScope, "grand.md"), /transient abort/u);
	assert.equal(calls, 1);
	assert.deepEqual(await resolver.resolve(middleScope, "grand.md"), {
		root,
		scope: "",
		path: "grand.md",
	});
	assert.equal(calls, 2);
});

await test("createReferenceResolver indexes manifest ownership once and enriches in place for journal checks", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-resolver-index-"));
	const root = join(realpathSync(temp.path), ".pi", "notes");
	const owner = { id: "m1", timestamp: "2026-12-01T00:00:00.000Z" };
	const grandScope = { root, scope: "" };
	const middleScope = { root, scope: forkScope(owner) };
	const middleDir = join(root, middleScope.scope);
	mkdirSync(middleDir, { recursive: true });
	writeFileSync(join(root, "grand-live.md"), "live grandparent note");
	writeFileSync(join(root, "grand-tombstoned.md"), "tombstoned grandparent note");

	const seedCount = 50;
	const rawSeeds = Array.from({ length: seedCount }, (_, index) => ({
		path: `notes/item-${index}.md`,
		source: { root, scope: "", path: `notes/item-${index}.md` },
		lineage: { root, scope: "", path: `notes/item-${index}.md` },
		digest: "a".repeat(64),
		identity: { size: 1, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1 },
		anchors: ["a1"],
	}));
	let seedReads = 0;
	const trackedSeeds = new Proxy(rawSeeds, {
		get(target, prop, receiver): unknown {
			if (typeof prop === "string" && /^\d+$/u.test(prop)) {
				seedReads += 1;
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	const manifest: ForkBinding = {
		version: 1,
		kind: "fork",
		owner,
		root,
		scope: middleScope.scope,
		source: grandScope,
		seeds: trackedSeeds,
		absent: [],
	};
	const manifestPath = join(dirname(middleDir), "manifest.json");
	writeFileSync(manifestPath, JSON.stringify({ ...manifest, seeds: rawSeeds }));
	const manifests = new StatCache<ForkBinding>(8);
	manifests.set(middleDir, statSync(manifestPath), manifest);

	let journalLoads = 0;
	const resolver = createReferenceResolver([], {
		manifests,
		loadEntries: () => {
			journalLoads += 1;
			return Promise.resolve([
				{
					type: "custom",
					customType: NOTES_TOUCH,
					data: {
						version: 1,
						owner,
						scope: middleScope,
						rootToolCallId: "t1",
						toolCallId: "t1",
						files: [{ ...middleScope, path: "grand-tombstoned.md", kind: "write" }],
					},
				},
			]);
		},
	});

	for (let index = 0; index < 20; index += 1) {
		assert.equal(await resolver.resolve(middleScope, `notes/item-${index}.md`), undefined);
	}
	assert.equal(journalLoads, 0, "manifest-owned misses must not load journal entries");
	assert.equal(seedReads, seedCount, "manifest seeds must be indexed once across all misses");

	assert.deepEqual(await resolver.resolve(middleScope, "grand-live.md"), {
		root,
		scope: "",
		path: "grand-live.md",
	});
	assert.equal(await resolver.resolve(middleScope, "grand-tombstoned.md"), undefined);
	assert.equal(
		journalLoads,
		1,
		"journal entries load once when a miss reaches the parent source",
	);
	assert.equal(
		seedReads,
		seedCount,
		"journal enrichment must reuse the manifest ownership set without re-scanning seeds",
	);
});

await test("fork lookups skip recurring parent journal scans as the parent appends while preserving grandchild tombstones", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-fork-append-scans-"));
	const base = realpathSync(temp.path);
	const projectA = join(base, "project-a");
	const projectB = join(base, "project-b");
	const sessionsDir = join(base, "sessions");
	mkdirSync(projectA, { recursive: true });
	mkdirSync(projectB, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });

	const createSession = async (cwd: string, manager: SessionManager) => {
		const { extension, runtime } = await loadFixture(
			createPosthorse(() => ({ enabled: true, reserveTokens: 16_384 })),
		);
		runtime.appendEntry = (customType, data) => {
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
		return {
			manager,
			notes: async (params: Readonly<Record<string, string>>): Promise<string> => {
				const call = fauxToolCall("notes", { ...params });
				manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
				const result = await executeFixtureTool(extension, "notes", params, ctx, {
					id: call.id,
				});
				const text = result.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("\n");
				manager.appendMessage({
					role: "toolResult",
					toolCallId: call.id,
					toolName: "notes",
					content: [{ type: "text", text }],
					isError: false,
					timestamp: 0,
				});
				return text;
			},
		};
	};

	const parent = await createSession(projectA, SessionManager.create(projectA, sessionsDir));
	parent.manager.appendMessage({ role: "user", content: "start parent", timestamp: 1 });
	await parent.notes({ op: "write", path: "shared.md", content: "parent shared" });
	writeFileSync(join(projectA, ".pi", "notes", "ephemeral.md"), "grandparent copy");
	const parentFile = requireValue(parent.manager.getSessionFile());

	// Direct same-project fork, readOnly forked subagent, cross-project fork, and same-project grandchild.
	const direct = await createSession(
		projectA,
		SessionManager.forkFrom(parentFile, projectA, join(sessionsDir, "direct")),
	);
	const readOnlyDir = join(sessionsDir, "agent-runs", "owner-1", "run-1");
	mkdirSync(readOnlyDir, { recursive: true });
	const readOnlyManager = SessionManager.forkFrom(parentFile, projectA, readOnlyDir);
	writeFileSync(
		join(readOnlyDir, "launch.json"),
		JSON.stringify({
			version: 1,
			id: "run-1",
			sessionFile: readOnlyManager.getSessionFile(),
			sessionId: readOnlyManager.getSessionId(),
			context: "fork",
			readOnly: true,
		}),
	);
	const readOnlyChild = await createSession(projectA, readOnlyManager);
	const crossProject = await createSession(
		projectB,
		SessionManager.forkFrom(parentFile, projectB, join(sessionsDir, "cross")),
	);
	const middle = await createSession(
		projectA,
		SessionManager.forkFrom(parentFile, projectA, join(sessionsDir, "middle")),
	);
	middle.manager.appendMessage({ role: "user", content: "start middle", timestamp: 2 });
	await middle.notes({ op: "write", path: "middle.md", content: "middle note" });
	const middleFile = requireValue(middle.manager.getSessionFile());
	const grandchild = await createSession(
		projectA,
		SessionManager.forkFrom(middleFile, projectA, join(sessionsDir, "grandchild")),
	);

	// Warm initial session binding before measuring recurring lookups while parents append.
	assert.match(await direct.notes({ op: "read", path: "shared.md" }), /parent shared/u);
	assert.match(await readOnlyChild.notes({ op: "read", path: "shared.md" }), /parent shared/u);
	assert.match(await crossProject.notes({ op: "read", path: "shared.md" }), /parent shared/u);
	assert.match(await grandchild.notes({ op: "read", path: "middle.md" }), /middle note/u);

	const trackedOpen = t.mock.method(fsPromises, "open");
	const opensOf = (file: string): number =>
		trackedOpen.mock.calls.filter(({ arguments: [path] }) => String(path) === file).length;
	syncBuiltinESMExports();
	try {
		const appendTurn = (manager: SessionManager, text: string, timestamp: number) => {
			manager.appendMessage({ role: "user", content: text, timestamp });
		};

		// Active parent appends before every lookup across direct, readOnly, and cross-project forks.
		appendTurn(parent.manager, "turn 1", 10);
		await parent.notes({ op: "write", path: "later.md", content: "active parent note" });
		assert.match(await direct.notes({ op: "read", path: "later.md" }), /active parent note/u);
		appendTurn(parent.manager, "turn 2", 11);
		assert.match(await direct.notes({ op: "list" }), /later\.md/u);
		appendTurn(parent.manager, "turn 3", 12);
		assert.match(
			await direct.notes({ op: "search", query: "active parent note" }),
			/later\.md/u,
		);
		appendTurn(parent.manager, "turn 4", 13);
		assert.match(
			await readOnlyChild.notes({ op: "read", path: "later.md" }),
			/active parent note/u,
		);
		appendTurn(parent.manager, "turn 5", 14);
		assert.match(await readOnlyChild.notes({ op: "list" }), /later\.md/u);
		appendTurn(parent.manager, "turn 6", 15);
		assert.match(
			await crossProject.notes({ op: "read", path: "later.md" }),
			/active parent note/u,
		);
		appendTurn(parent.manager, "turn 7", 16);
		assert.match(await crossProject.notes({ op: "list" }), /shared\.md/u);
		appendTurn(parent.manager, "turn 8", 17);
		await direct.notes({ op: "append", path: "shared.md", content: "child edit" });
		assert.match(
			await direct.notes({ op: "read", path: "shared.md" }),
			/parent shared\nchild edit\n$/u,
		);
		assert.match(await parent.notes({ op: "read", path: "shared.md" }), /parent shared$/u);
		assert.equal(
			opensOf(parentFile),
			0,
			"direct, readOnly, and cross-project lookups must not rescan parent.jsonl",
		);

		// Active intermediate fork appends before grandchild reads, lists, and searches.
		appendTurn(middle.manager, "middle turn 1", 20);
		assert.match(await grandchild.notes({ op: "read", path: "middle.md" }), /middle note/u);
		appendTurn(middle.manager, "middle turn 2", 21);
		assert.match(await grandchild.notes({ op: "list" }), /middle\.md/u);
		appendTurn(middle.manager, "middle turn 3", 22);
		assert.match(await grandchild.notes({ op: "search", query: "middle note" }), /middle\.md/u);
		assert.equal(
			opensOf(middleFile),
			0,
			"same-project grandchild reads of parent notes and list/search must not rescan middle.jsonl",
		);

		// When active middle writes and removes an untouched grandparent note (journal NOTES_TOUCH only),
		// grandchild must consult middle.jsonl and respect the tombstone instead of falling through.
		const wroteEphemeral = await middle.notes({
			op: "write",
			path: "ephemeral.md",
			content: "middle override",
		});
		const middleEphemeral = requireValue(/^Wrote (.+)$/mu.exec(wroteEphemeral)?.[1]);
		unlinkSync(middleEphemeral);
		await assert.rejects(
			() => grandchild.notes({ op: "read", path: "ephemeral.md" }),
			/No note at ephemeral\.md/u,
		);
		assert.ok(
			opensOf(middleFile) > 0,
			"grandchild must consult middle.jsonl to honor active parent tombstones",
		);

		// Relocating middle's .forks/<id> container behind a symlink excludes it from projectScopes;
		// list and search must still recover touched notes from that symlinked container via #references.
		const wroteSymlinked = await middle.notes({
			op: "write",
			path: "symlinked-note.md",
			content: "behind symlinked fork container",
		});
		const middleSymlinkedFile = requireValue(/^Wrote (.+)$/mu.exec(wroteSymlinked)?.[1]);
		assert.match(
			await grandchild.notes({ op: "read", path: "symlinked-note.md" }),
			/behind symlinked fork container/u,
		);
		const middleContainer = dirname(dirname(middleSymlinkedFile));
		const relocatedContainer = join(base, "relocated-middle-fork");
		renameSync(middleContainer, relocatedContainer);
		symlinkSync(relocatedContainer, middleContainer, "dir");
		assert.match(await grandchild.notes({ op: "list" }), /symlinked-note\.md/u);
		assert.match(
			await grandchild.notes({ op: "search", query: "behind symlinked fork container" }),
			/symlinked-note\.md/u,
		);
	} finally {
		trackedOpen.mock.restore();
		syncBuiltinESMExports();
	}
});

async function createPerfNotesSession(cwd: string, manager: SessionManager) {
	const { extension, runtime } = await loadFixture(
		createPosthorse(() => ({ enabled: true, reserveTokens: 16_384 })),
	);
	runtime.appendEntry = (customType, data) => {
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
	return {
		manager,
		notes: async (params: Readonly<Record<string, string>>): Promise<string> => {
			const call = fauxToolCall("notes", { ...params });
			manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
			const result = await executeFixtureTool(extension, "notes", params, ctx, {
				id: call.id,
			});
			const text = result.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			manager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: "notes",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: 0,
			});
			return text;
		},
	};
}

type TrackedIo = { opens: number; readBytes: number; streamBytes: number };
function trackJournalIo(targets: readonly string[]) {
	const originalOpen = fsPromises.open;
	const stats = new Map<string, TrackedIo>(
		targets.map((target) => [target, { opens: 0, readBytes: 0, streamBytes: 0 }]),
	);
	const wrappedOpen: typeof fsPromises.open = async (path, ...rest) => {
		const key = String(path);
		const handle = await originalOpen(path, ...rest);
		const entry = stats.get(key);
		if (entry === undefined) {
			return handle;
		}
		entry.opens += 1;
		const originalRead = handle.read.bind(handle);
		const countedRead = async (...args: Parameters<typeof handle.read>) => {
			const result = await originalRead(...args);
			entry.readBytes += result.bytesRead;
			return result;
		};
		Object.defineProperty(handle, "read", { value: countedRead, configurable: true });
		const originalStream = handle.createReadStream.bind(handle);
		Object.defineProperty(handle, "createReadStream", {
			configurable: true,
			value: (...args: Parameters<typeof handle.createReadStream>) => {
				const stream = originalStream(...args);
				stream.on("data", (chunk: string | Buffer) => {
					entry.streamBytes += Buffer.isBuffer(chunk)
						? chunk.length
						: Buffer.byteLength(chunk);
				});
				return stream;
			},
		});
		return handle;
	};
	fsPromises.open = wrappedOpen;
	syncBuiltinESMExports();
	return {
		io: (target: string): TrackedIo => requireValue(stats.get(target)),
		reset: (): void => {
			for (const entry of stats.values()) {
				entry.opens = 0;
				entry.readBytes = 0;
				entry.streamBytes = 0;
			}
		},
		restore: (): void => {
			fsPromises.open = originalOpen;
			syncBuiltinESMExports();
		},
	};
}

await test("grandchild lookups avoid full rescans for pre-fork and post-fork tombstones, stop at project scopes, and honor in-place growing rewrites", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-grandchild-ancestry-"));
	const base = realpathSync(temp.path);
	const projectA = join(base, "project-a");
	const projectB = join(base, "project-b");
	const sessions = join(base, "sessions");
	for (const dir of [projectA, projectB, sessions]) {
		mkdirSync(dir, { recursive: true });
	}

	const root = await createPerfNotesSession(projectA, SessionManager.create(projectA, sessions));
	root.manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	await root.notes({ op: "write", path: "shared.md", content: "root shared" });
	writeFileSync(join(projectA, ".pi", "notes", "prefork-tombstone.md"), "root prefork");
	writeFileSync(join(projectA, ".pi", "notes", "postfork-tombstone.md"), "root postfork");
	const rootFile = requireValue(root.manager.getSessionFile());

	const middle = await createPerfNotesSession(
		projectA,
		SessionManager.forkFrom(rootFile, projectA, join(sessions, "middle")),
	);
	middle.manager.appendMessage({ role: "user", content: "middle", timestamp: 2 });
	const wrotePre = await middle.notes({
		op: "write",
		path: "prefork-tombstone.md",
		content: "middle prefork",
	});
	unlinkSync(requireValue(/^Wrote (.+)$/mu.exec(wrotePre)?.[1]));
	const middleFile = requireValue(middle.manager.getSessionFile());

	const grandchild = await createPerfNotesSession(
		projectA,
		SessionManager.forkFrom(middleFile, projectA, join(sessions, "grandchild")),
	);

	// Post-fork tombstone in middle and post-fork untouched note in root.
	const wrotePost = await middle.notes({
		op: "write",
		path: "postfork-tombstone.md",
		content: "middle postfork",
	});
	unlinkSync(requireValue(/^Wrote (.+)$/mu.exec(wrotePost)?.[1]));
	await root.notes({ op: "write", path: "postfork-root.md", content: "root postfork live" });
	// Warm the post-fork tombstone witness once.
	await assert.rejects(
		() => grandchild.notes({ op: "read", path: "postfork-tombstone.md" }),
		/No note at postfork-tombstone\.md/u,
	);

	// Cross-project grandchild: root(A) -> midB(B) -> gcB(B).
	const midB = await createPerfNotesSession(
		projectB,
		SessionManager.forkFrom(rootFile, projectB, join(sessions, "mid-b")),
	);
	await midB.notes({ op: "write", path: "mid-b.md", content: "mid-b body" });
	const midBFile = requireValue(midB.manager.getSessionFile());
	const gcB = await createPerfNotesSession(
		projectB,
		SessionManager.forkFrom(midBFile, projectB, join(sessions, "gc-b")),
	);
	await gcB.notes({ op: "list" });

	const tracked = trackJournalIo([rootFile, middleFile, midBFile]);
	try {
		const padding = "x".repeat(64_000);
		// Pre-fork tombstone is already in grandchild's own journal: zero opens while middle grows.
		for (let index = 0; index < 4; index += 1) {
			middle.manager.appendMessage({
				role: "user",
				content: `prefork-turn-${index} ${padding}`,
				timestamp: 100 + index,
			});
			await assert.rejects(
				() => grandchild.notes({ op: "read", path: "prefork-tombstone.md" }),
				/No note at prefork-tombstone\.md/u,
			);
		}
		assert.equal(tracked.io(middleFile).opens, 0);
		assert.equal(tracked.io(rootFile).opens, 0);

		// Post-fork tombstone on a growing middle journal live-verifies the witness line in O(1) bytes,
		// and a repeat read while unchanged reuses that verified stat with zero opens.
		tracked.reset();
		for (let index = 0; index < 4; index += 1) {
			middle.manager.appendMessage({
				role: "user",
				content: `postfork-turn-${index} ${padding}`,
				timestamp: 200 + index,
			});
			await assert.rejects(
				() => grandchild.notes({ op: "read", path: "postfork-tombstone.md" }),
				/No note at postfork-tombstone\.md/u,
			);
		}
		assert.equal(tracked.io(rootFile).opens, 0);
		assert.equal(tracked.io(middleFile).streamBytes, 0);
		assert.ok(
			tracked.io(middleFile).readBytes > 0 && tracked.io(middleFile).readBytes < 16_384,
			`expected O(1) witness reads, got ${tracked.io(middleFile).readBytes} bytes`,
		);
		tracked.reset();
		await assert.rejects(
			() => grandchild.notes({ op: "read", path: "postfork-tombstone.md" }),
			/No note at postfork-tombstone\.md/u,
		);
		assert.equal(tracked.io(middleFile).opens, 0);

		// Falsifying control (never assume growth == append): an in-place larger rewrite removing
		// the post-fork tombstone line must invalidate the witness and reveal root's note again.
		const beforeInode = statSync(middleFile).ino;
		const beforeSize = statSync(middleFile).size;
		const keptLines = readFileSync(middleFile, "utf8")
			.split("\n")
			.filter((line) => !line.includes("postfork-tombstone.md"));
		const rewrittenRemovingTombstone = `${keptLines.join("\n")}\n${JSON.stringify({
			type: "message",
			id: "rw-pad-1",
			parentId: null,
			timestamp: "2026-12-01T00:00:00.000Z",
			message: { role: "user", content: "y".repeat(beforeSize + 8_192), timestamp: 300 },
		})}\n`;
		writeFileSync(middleFile, rewrittenRemovingTombstone);
		assert.equal(statSync(middleFile).ino, beforeInode);
		assert.ok(statSync(middleFile).size > beforeSize);
		assert.match(
			await grandchild.notes({ op: "read", path: "postfork-tombstone.md" }),
			/root postfork$/u,
		);

		// Post-fork untouched root note stops before root.jsonl (never scans project root journal),
		// and an in-place larger rewrite inserting a tombstone near the top of middle.jsonl is honored.
		tracked.reset();
		assert.match(
			await grandchild.notes({ op: "read", path: "postfork-root.md" }),
			/root postfork live$/u,
		);
		assert.equal(tracked.io(rootFile).opens, 0);
		const middleHeader = requireValue(middle.manager.getHeader());
		const middleScope = {
			root: join(projectA, ".pi", "notes"),
			scope: forkScope({ id: middleHeader.id, timestamp: middleHeader.timestamp }),
		};
		const currentLines = readFileSync(middleFile, "utf8").trimEnd().split("\n");
		const insertedTouch = JSON.stringify({
			type: "custom",
			id: "rw-touch-1",
			parentId: null,
			timestamp: "2026-12-01T00:00:01.000Z",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner: { id: middleHeader.id, timestamp: middleHeader.timestamp },
				scope: middleScope,
				rootToolCallId: "rw-call-1",
				toolCallId: "rw-call-1",
				files: [{ ...middleScope, path: "postfork-root.md", kind: "delete" }],
			},
		});
		const sizeBeforeInsert = statSync(middleFile).size;
		writeFileSync(
			middleFile,
			`${[currentLines[0], insertedTouch, ...currentLines.slice(1)].join("\n")}\n`,
		);
		assert.ok(statSync(middleFile).size > sizeBeforeInsert);
		await assert.rejects(
			() => grandchild.notes({ op: "read", path: "postfork-root.md" }),
			/No note at postfork-root\.md/u,
		);

		// Cross-project grandchild list and search skip both root.jsonl and midB.jsonl as they grow.
		tracked.reset();
		for (let index = 0; index < 3; index += 1) {
			root.manager.appendMessage({
				role: "user",
				content: `root-grow-${index} ${padding}`,
				timestamp: 400 + index,
			});
			midB.manager.appendMessage({
				role: "user",
				content: `midb-grow-${index} ${padding}`,
				timestamp: 500 + index,
			});
			assert.match(await gcB.notes({ op: "list" }), /mid-b\.md/u);
			assert.match(await gcB.notes({ op: "search", query: "mid-b body" }), /mid-b\.md/u);
		}
		assert.equal(tracked.io(rootFile).opens, 0);
		assert.equal(tracked.io(midBFile).opens, 0);
	} finally {
		tracked.restore();
	}
});

await test("cold-start forks skip scanning copied parent prefixes while honoring post-fork intermediate tombstones", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-cold-start-fork-"));
	const base = realpathSync(temp.path);
	const project = join(base, "project");
	const sessions = join(base, "sessions");
	mkdirSync(project, { recursive: true });
	mkdirSync(sessions, { recursive: true });

	const parent = await createPerfNotesSession(project, SessionManager.create(project, sessions));
	await parent.notes({ op: "write", path: "keep.md", content: "parent keep" });
	await parent.notes({ op: "write", path: "cleared.md", content: "to clear" });
	await parent.notes({ op: "write", path: "cleared.md", content: "" });
	unlinkSync(join(project, ".pi", "notes", "cleared.md"));
	const largeTurn = "p".repeat(32_000);
	for (let index = 0; index < 20; index += 1) {
		parent.manager.appendMessage({
			role: "user",
			content: `parent-turn-${index} ${largeTurn}`,
			timestamp: 10 + index,
		});
	}
	const parentFile = requireValue(parent.manager.getSessionFile());
	assert.ok(statSync(parentFile).size > 500_000);

	// Append a fresh message right before each fork so journal metadata caches are cold.
	const tracked = trackJournalIo([parentFile]);
	try {
		parent.manager.appendMessage({ role: "user", content: "before rw fork", timestamp: 100 });
		const rwDir = join(sessions, "rw-child");
		const rwChild = await createPerfNotesSession(
			project,
			SessionManager.forkFrom(parentFile, project, rwDir),
		);
		assert.ok(
			tracked.io(parentFile).streamBytes <= 8_192,
			`expected O(1) header stream, got ${tracked.io(parentFile).streamBytes} bytes`,
		);
		assert.match(await rwChild.notes({ op: "read", path: "keep.md" }), /parent keep$/u);
		await assert.rejects(
			() => rwChild.notes({ op: "read", path: "cleared.md" }),
			/No note at cleared\.md/u,
		);

		tracked.reset();
		parent.manager.appendMessage({ role: "user", content: "before ro fork", timestamp: 101 });
		const roDir = join(sessions, "ro-child");
		mkdirSync(roDir, { recursive: true });
		const roManager = SessionManager.forkFrom(parentFile, project, roDir);
		writeFileSync(
			join(roDir, "launch.json"),
			JSON.stringify({
				version: 1,
				id: "ro-run",
				sessionFile: roManager.getSessionFile(),
				sessionId: roManager.getSessionId(),
				context: "fork",
				readOnly: true,
			}),
		);
		const roChild = await createPerfNotesSession(project, roManager);
		assert.ok(
			tracked.io(parentFile).streamBytes <= 8_192,
			`expected O(1) header stream, got ${tracked.io(parentFile).streamBytes} bytes`,
		);
		assert.match(await roChild.notes({ op: "read", path: "keep.md" }), /parent keep$/u);
		// Even if parent recreates cleared.md later, both children preserved absent: ["cleared.md"].
		await parent.notes({ op: "write", path: "cleared.md", content: "recreated by parent" });
		await assert.rejects(
			() => rwChild.notes({ op: "read", path: "cleared.md" }),
			/No note at cleared\.md/u,
		);
		await assert.rejects(
			() => roChild.notes({ op: "read", path: "cleared.md" }),
			/No note at cleared\.md/u,
		);
	} finally {
		tracked.restore();
	}

	// Control: if an intermediate fork tombstones a touched note after forkFrom but before
	// grandchild session_start, lazy resolution must consult middle.jsonl and not copy root's file.
	writeFileSync(join(project, ".pi", "notes", "race.md"), "root race note");
	const middle = await createPerfNotesSession(
		project,
		SessionManager.forkFrom(parentFile, project, join(sessions, "middle-race")),
	);
	assert.match(await middle.notes({ op: "read", path: "race.md" }), /root race note$/u);
	const middleFile = requireValue(middle.manager.getSessionFile());
	const grandchildManager = SessionManager.forkFrom(
		middleFile,
		project,
		join(sessions, "gc-race"),
	);
	const wroteRace = await middle.notes({
		op: "write",
		path: "race.md",
		content: "middle temporary",
	});
	unlinkSync(requireValue(/^Wrote (.+)$/mu.exec(wroteRace)?.[1]));
	const grandchild = await createPerfNotesSession(project, grandchildManager);
	await assert.rejects(
		() => grandchild.notes({ op: "read", path: "race.md" }),
		/No note at race\.md/u,
	);

	// Control: session header reading via sessionLines handles real headers larger than 1 MiB.
	const hugeHeaderPath = join(sessions, "huge-header.jsonl");
	const longCwd = `/tmp/${"a".repeat(1_200_000)}`;
	writeFileSync(
		hugeHeaderPath,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: "huge-header",
			timestamp: "2026-12-01T00:00:00.000Z",
			cwd: longCwd,
		})}\n${JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-01T00:00:01.000Z",
			message: { role: "user", content: "tail", timestamp: 1 },
		})}\n`,
	);
	const hugeHeader = await readSessionHeaderEntry(hugeHeaderPath);
	assert.equal(hugeHeader.found, true);
	const hugeHeaderEntry = requireValue(hugeHeader.entry);
	assert.equal(hugeHeaderEntry.id, "huge-header");
	assert.equal(hugeHeaderEntry.cwd, longCwd);
});

await test("deeper post-fork tombstone witness avoids streaming nearer growing journals while honoring nearer writes", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-deep-tombstone-"));
	const base = realpathSync(temp.path);
	const project = join(base, "project");
	const sessions = join(base, "sessions");
	mkdirSync(project, { recursive: true });
	mkdirSync(sessions, { recursive: true });

	const root = await createPerfNotesSession(project, SessionManager.create(project, sessions));
	await root.notes({ op: "write", path: "root-keep.md", content: "root keep" });
	writeFileSync(join(project, ".pi", "notes", "x.md"), "root x");
	const rootFile = requireValue(root.manager.getSessionFile());

	const mid1 = await createPerfNotesSession(
		project,
		SessionManager.forkFrom(rootFile, project, join(sessions, "mid1")),
	);
	await mid1.notes({ op: "write", path: "mid1-keep.md", content: "mid1 keep" });
	const mid1File = requireValue(mid1.manager.getSessionFile());

	const mid2 = await createPerfNotesSession(
		project,
		SessionManager.forkFrom(mid1File, project, join(sessions, "mid2")),
	);
	await mid2.notes({ op: "write", path: "mid2-keep.md", content: "mid2 keep" });
	const mid2File = requireValue(mid2.manager.getSessionFile());

	const gc = await createPerfNotesSession(
		project,
		SessionManager.forkFrom(mid2File, project, join(sessions, "gc")),
	);

	// Post-fork tombstone for x.md in mid1 (after gc forked), warmed once.
	const wroteMid1 = await mid1.notes({ op: "write", path: "x.md", content: "mid1 temp" });
	unlinkSync(requireValue(/^Wrote (.+)$/mu.exec(wroteMid1)?.[1]));
	await assert.rejects(() => gc.notes({ op: "read", path: "x.md" }), /No note at x\.md/u);

	const tracked = trackJournalIo([rootFile, mid1File, mid2File]);
	try {
		const padding = "m".repeat(64_000);
		for (let index = 0; index < 3; index += 1) {
			mid2.manager.appendMessage({
				role: "user",
				content: `mid2-turn-${index} ${padding}`,
				timestamp: 200 + index,
			});
			await assert.rejects(() => gc.notes({ op: "read", path: "x.md" }), /No note at x\.md/u);
		}
		assert.equal(tracked.io(rootFile).opens, 0);
		assert.equal(tracked.io(mid1File).opens, 0);
		assert.ok(
			tracked.io(mid2File).streamBytes <= 3 * 8_192,
			`expected O(1) header checks on mid2, got ${tracked.io(mid2File).streamBytes} streamBytes`,
		);
	} finally {
		tracked.restore();
	}

	// Never skip an intervening file/adoption/replacement in mid2.
	await mid2.notes({ op: "write", path: "x.md", content: "mid2 recreated" });
	assert.match(await gc.notes({ op: "read", path: "x.md" }), /mid2 recreated$/u);
});

await test("unreadable intermediate manifest preserves per-reference notices and own private notes on list and search", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) {
		t.skip("requires non-root POSIX file mode enforcement");
		return;
	}
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-unreadable-manifest-"));
	const base = realpathSync(temp.path);
	const projectA = join(base, "project-a");
	const projectB = join(base, "project-b");
	const sessions = join(base, "sessions");
	for (const dir of [projectA, projectB, sessions]) {
		mkdirSync(dir, { recursive: true });
	}

	const root = await createPerfNotesSession(projectA, SessionManager.create(projectA, sessions));
	await root.notes({ op: "write", path: "root-note.md", content: "root body" });
	const rootFile = requireValue(root.manager.getSessionFile());

	const middle = await createPerfNotesSession(
		projectA,
		SessionManager.forkFrom(rootFile, projectA, join(sessions, "middle")),
	);
	const wroteMid = await middle.notes({
		op: "write",
		path: "mid-private.md",
		content: "middle secret",
	});
	const midNotePath = requireValue(/^Wrote (.+)$/mu.exec(wroteMid)?.[1]);
	const midManifestPath = join(dirname(dirname(midNotePath)), "manifest.json");
	const middleFile = requireValue(middle.manager.getSessionFile());

	const child = await createPerfNotesSession(
		projectB,
		SessionManager.forkFrom(middleFile, projectB, join(sessions, "child")),
	);
	await child.notes({ op: "write", path: "child-own.md", content: "child private body" });
	// Create a post-fork note in root and read it from child so child's references depend on
	// resolving through middle's manifest without having copied root-later.md locally.
	await root.notes({ op: "write", path: "root-later.md", content: "root later body" });
	assert.match(await child.notes({ op: "read", path: "root-later.md" }), /root later body$/u);

	// Also verify an unmaterialized read-only child referencing middle's private note.
	const roDir = join(sessions, "child-ro");
	mkdirSync(roDir, { recursive: true });
	const roManager = SessionManager.forkFrom(middleFile, projectB, roDir);
	writeFileSync(
		join(roDir, "launch.json"),
		JSON.stringify({
			version: 1,
			id: "ro-unreadable",
			sessionFile: roManager.getSessionFile(),
			sessionId: roManager.getSessionId(),
			context: "fork",
			readOnly: true,
		}),
	);
	const roChild = await createPerfNotesSession(projectB, roManager);

	chmodSync(midManifestPath, 0o000);
	try {
		const listed = await child.notes({ op: "list" });
		assert.match(listed, /child-own\.md/u);
		assert.match(listed, /unavailable ancestor note reference/u);

		const searched = await child.notes({ op: "search", query: "child private body" });
		assert.match(searched, /child-own\.md/u);
		assert.match(searched, /unavailable ancestor note reference/u);

		const roListed = await roChild.notes({ op: "list" });
		assert.match(roListed, /mid-private\.md/u);
	} finally {
		chmodSync(midManifestPath, 0o644);
	}
});

await test("notes list and search avoid manifest and inventory thrashing below and above cache capacity while staying live", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-many-forks-"));
	const base = realpathSync(temp.path);
	const project = join(base, "project");
	const sessions = join(base, "sessions");
	mkdirSync(project, { recursive: true });
	mkdirSync(sessions, { recursive: true });

	const root = await createPerfNotesSession(project, SessionManager.create(project, sessions));
	await root.notes({ op: "write", path: "root.md", content: "root content" });
	const rootFile = requireValue(root.manager.getSessionFile());
	const notesRoot = join(project, ".pi", "notes");

	const createPublishedForks = (start: number, end: number) => {
		for (let index = start; index < end; index += 1) {
			const owner = {
				id: `fork-${String(index).padStart(3, "0")}`,
				timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString(),
			};
			const scope = forkScope(owner);
			const scopeDir = join(notesRoot, scope);
			mkdirSync(scopeDir, { recursive: true });
			const manifest: ForkBinding = {
				version: 1,
				kind: "fork",
				owner,
				root: notesRoot,
				scope,
				source: { root: notesRoot, scope: "" },
				seeds: [],
				absent: [],
			};
			writeFileSync(join(dirname(scopeDir), "manifest.json"), JSON.stringify(manifest));
			writeFileSync(join(scopeDir, `fork-${index}.md`), `body-${index}`);
		}
	};

	// Phase 1: 70 forks (> 64 baseline, within resident window) hit 100%.
	createPublishedForks(0, 69);
	const liveFork = await createPerfNotesSession(
		project,
		SessionManager.forkFrom(rootFile, project, join(sessions, "fork-live")),
	);
	await liveFork.notes({ op: "write", path: "fork-69.md", content: "body-69" });

	assert.match(await root.notes({ op: "list" }), /fork-69\.md/u);
	assert.match(await root.notes({ op: "search", query: "no-hit-sentinel" }), /No notes match/u);

	const openSpy = t.mock.method(fsPromises, "open");
	const readdirSpy = t.mock.method(fsPromises, "readdir");
	syncBuiltinESMExports();
	try {
		assert.match(await root.notes({ op: "list" }), /fork-69\.md/u);
		const manifestOpens = openSpy.mock.calls.filter(({ arguments: [path] }) =>
			String(path).endsWith("manifest.json"),
		).length;
		assert.equal(manifestOpens, 0, "warm list across 70 forks must not thrash manifests");
		assert.equal(
			readdirSpy.mock.calls.length,
			1,
			"warm list across 70 forks must only scan .forks once and reuse scope inventories",
		);

		openSpy.mock.resetCalls();
		readdirSpy.mock.resetCalls();
		assert.match(
			await root.notes({ op: "search", query: "no-hit-sentinel" }),
			/No notes match/u,
		);
		assert.equal(
			openSpy.mock.calls.length,
			0,
			"repeated search across 70 forks must reuse cached manifests, inventories, and search misses",
		);
		assert.equal(readdirSpy.mock.calls.length, 1);
	} finally {
		openSpy.mock.restore();
		readdirSpy.mock.restore();
		syncBuiltinESMExports();
	}

	// Phase 2: 150 forks (> 128 capacity) on a fresh session must NOT hit a cyclic LRU thrash
	// cliff; the 119 newest resident forks stay cached while only the 31 oldest tail forks miss,
	// and a direct scope lookup uses the reserved headroom without evicting the resident front.
	createPublishedForks(69, 149);
	const freshRoot = await createPerfNotesSession(
		project,
		SessionManager.create(project, join(sessions, "fresh-root")),
	);
	assert.match(await freshRoot.notes({ op: "list" }), /fork-148\.md/u);
	assert.match(
		await freshRoot.notes({ op: "search", query: "no-hit-sentinel-2" }),
		/No notes match/u,
	);

	const openOverCap = t.mock.method(fsPromises, "open");
	const readdirOverCap = t.mock.method(fsPromises, "readdir");
	syncBuiltinESMExports();
	try {
		assert.match(await freshRoot.notes({ op: "list" }), /fork-148\.md/u);
		const manifestOpens = openOverCap.mock.calls.filter(({ arguments: [path] }) =>
			String(path).endsWith("manifest.json"),
		).length;
		assert.equal(
			manifestOpens,
			31,
			`expected only 31 overflow tail manifest opens out of 150 forks, got ${manifestOpens}`,
		);
		assert.equal(
			readdirOverCap.mock.calls.length,
			32,
			`expected 1 .forks scan + 31 overflow tail readdirs, got ${readdirOverCap.mock.calls.length}`,
		);

		openOverCap.mock.resetCalls();
		readdirOverCap.mock.resetCalls();
		assert.match(
			await freshRoot.notes({ op: "search", query: "no-hit-sentinel-2" }),
			/No notes match/u,
		);
		const searchManifestOpens = openOverCap.mock.calls.filter(({ arguments: [path] }) =>
			String(path).endsWith("manifest.json"),
		).length;
		assert.equal(searchManifestOpens, 31);
		assert.equal(readdirOverCap.mock.calls.length, 32);

		// Direct lookup of an oldest tail fork lands in headroom without evicting resident front.
		const tailOwner = {
			id: "fork-000",
			timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, 0)).toISOString(),
		};
		const tailScopeDir = join(notesRoot, forkScope(tailOwner));
		assert.match(await freshRoot.notes({ op: "list", scope: tailScopeDir }), /fork-0\.md/u);
		openOverCap.mock.resetCalls();
		readdirOverCap.mock.resetCalls();
		assert.match(await freshRoot.notes({ op: "list" }), /fork-148\.md/u);
		const afterHeadroomOpens = openOverCap.mock.calls.filter(({ arguments: [path] }) =>
			String(path).endsWith("manifest.json"),
		).length;
		assert.equal(afterHeadroomOpens, 30);
		assert.equal(readdirOverCap.mock.calls.length, 31);
	} finally {
		openOverCap.mock.restore();
		readdirOverCap.mock.restore();
		syncBuiltinESMExports();
	}

	// Live mutation control: editing both a resident fork note and an uncached tail note is live.
	await liveFork.notes({
		op: "write",
		path: "fork-69.md",
		content: "fresh-live-marker",
	});
	assert.match(
		await freshRoot.notes({ op: "search", query: "fresh-live-marker" }),
		/fork-69\.md/u,
	);
	const tailOwner = {
		id: "fork-000",
		timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, 0)).toISOString(),
	};
	writeFileSync(join(notesRoot, forkScope(tailOwner), "fork-0.md"), "fresh-tail-marker");
	assert.match(
		await freshRoot.notes({ op: "search", query: "fresh-tail-marker" }),
		/fork-0\.md/u,
	);
});

await test("createBranchedSession after sibling-branch adoption preserves project lineage and collapses identical copies", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-sibling-branch-adoption-"));
	const base = realpathSync(temp.path);
	const project = join(base, "project");
	const sessions = join(base, "sessions");
	mkdirSync(project, { recursive: true });
	mkdirSync(sessions, { recursive: true });

	const root = await createPerfNotesSession(project, SessionManager.create(project, sessions));
	await root.notes({ op: "write", path: "root-init.md", content: "init" });
	// Untouched project note: parent does NOT snapshot it at fork time, only adopts it on Branch A.
	writeFileSync(join(project, ".pi", "notes", "shared.md"), "project shared body");
	const rootFile = requireValue(root.manager.getSessionFile());

	// Parent fork initializes and records a branch anchor before adopting shared.md on Branch A.
	const parentManager = SessionManager.forkFrom(rootFile, project, join(sessions, "parent"));
	const parent = await createPerfNotesSession(project, parentManager);
	const beforeAdoptionLeaf = parent.manager.appendMessage({
		role: "user",
		content: "before adoption branch point",
		timestamp: 10,
	});
	// Branch A: adopt shared.md via append (edits private copy, records adoption seed on Branch A).
	const appended = await parent.notes({
		op: "append",
		path: "shared.md",
		content: "branch-a edit",
	});
	const parentSharedPath = requireValue(/^Appended to (.+)$/mu.exec(appended)?.[1]);

	// Return to the earlier branch (before Branch A's adoption), read the private copy, and branch.
	parent.manager.branch(beforeAdoptionLeaf);
	assert.match(await parent.notes({ op: "read", path: "shared.md" }), /branch-a edit/u);
	const branchBLeaf = requireValue(parent.manager.getLeafId());
	const branchedFile = requireValue(parent.manager.createBranchedSession(branchBLeaf));

	// Keep the project note byte-identical to parent's adopted copy so identical copies collapse
	// only when child preserves the original project lineage.
	writeFileSync(join(project, ".pi", "notes", "shared.md"), readFileSync(parentSharedPath));

	const child = await createPerfNotesSession(project, SessionManager.open(branchedFile));
	const listed = await child.notes({ op: "list" });
	const sharedLines = listed.split("\n").filter((line) => line.startsWith("shared.md "));
	assert.equal(
		sharedLines.length,
		1,
		`expected identical copies to collapse into one group, got:\n${listed}`,
	);
});

await test("cross-project parent directory without search permission does not abort child list or search", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) {
		t.skip("requires non-root POSIX file mode enforcement");
		return;
	}
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-parent-dir-eacces-"));
	const base = realpathSync(temp.path);
	const projectA = join(base, "project-a");
	const projectB = join(base, "project-b");
	const sessions = join(base, "sessions");
	for (const dir of [projectA, projectB, sessions]) {
		mkdirSync(dir, { recursive: true });
	}

	const root = await createPerfNotesSession(projectA, SessionManager.create(projectA, sessions));
	await root.notes({ op: "write", path: "root.md", content: "root body" });
	const rootFile = requireValue(root.manager.getSessionFile());

	const parent = await createPerfNotesSession(
		projectA,
		SessionManager.forkFrom(rootFile, projectA, join(sessions, "parent")),
	);
	await parent.notes({ op: "write", path: "parent.md", content: "parent body" });
	const parentFile = requireValue(parent.manager.getSessionFile());

	const child = await createPerfNotesSession(
		projectB,
		SessionManager.forkFrom(parentFile, projectB, join(sessions, "child")),
	);
	await child.notes({ op: "write", path: "child-own.md", content: "child secret body" });

	chmodSync(projectA, 0o000);
	try {
		assert.match(
			await child.notes({ op: "read", path: "child-own.md" }),
			/child secret body$/u,
		);
		assert.match(await child.notes({ op: "list" }), /child-own\.md/u);
		assert.match(
			await child.notes({ op: "search", query: "child secret body" }),
			/child-own\.md/u,
		);
	} finally {
		chmodSync(projectA, 0o755);
	}
});

await test("delayed parent initialization preserves grandparent adoption lineage when bindings duplicate", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-dup-binding-lineage-"));
	const base = realpathSync(temp.path);
	const project = join(base, "project");
	const sessions = join(base, "sessions");
	mkdirSync(project, { recursive: true });
	mkdirSync(sessions, { recursive: true });

	const root = await createPerfNotesSession(project, SessionManager.create(project, sessions));
	await root.notes({ op: "write", path: "shared.md", content: "root shared" });
	const rootFile = requireValue(root.manager.getSessionFile());

	// Grandparent G forks from root and adopts shared.md.
	const grandparent = await createPerfNotesSession(
		project,
		SessionManager.forkFrom(rootFile, project, join(sessions, "grandparent")),
	);
	const grandparentAppended = await grandparent.notes({
		op: "append",
		path: "shared.md",
		content: "grandparent edit",
	});
	const grandparentSharedPath = requireValue(
		/^Appended to (.+)$/mu.exec(grandparentAppended)?.[1],
	);
	const grandparentFile = requireValue(grandparent.manager.getSessionFile());

	// P and C both fork before P initializes (so C's copied prefix has G's binding, not P's).
	const parentManager = SessionManager.forkFrom(
		grandparentFile,
		project,
		join(sessions, "parent"),
	);
	const parentFile = requireValue(parentManager.getSessionFile());
	const childManager = SessionManager.forkFrom(parentFile, project, join(sessions, "child"));

	// Keep project copy byte-identical to G's adopted copy so collapsing proves lineage == root.
	writeFileSync(join(project, ".pi", "notes", "shared.md"), readFileSync(grandparentSharedPath));

	// P initializes first, then C initializes (scanning P.jsonl duplicates G's binding).
	await createPerfNotesSession(project, parentManager);
	const child = await createPerfNotesSession(project, childManager);
	const listed = await child.notes({ op: "list" });
	const sharedLines = listed.split("\n").filter((line) => line.startsWith("shared.md "));
	assert.equal(
		sharedLines.length,
		1,
		`expected identical copies to collapse into one group, got:\n${listed}`,
	);
});
