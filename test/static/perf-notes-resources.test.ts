import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs, {
	mkdirSync,
	mkdtempDisposableSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { createNotesRootResolver } from "../../src/note-store.ts";
import { scanSourceEntries } from "../../src/note-provenance.ts";
import { NOTES_BINDING, NOTES_TOUCH, forkScope, resolveNoteScopes } from "../../src/note-scopes.ts";
import { loadFixture, record, requireValue } from "../harness.ts";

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
