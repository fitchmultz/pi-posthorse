import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs, {
	appendFileSync,
	mkdirSync,
	mkdtempDisposableSync,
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
