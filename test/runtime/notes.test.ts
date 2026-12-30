import { strict as assert } from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import pathModule, { join, relative, sep } from "node:path";
import { test, mock } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createEditTool, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	executeFixtureTool,
	fixturePolicy,
	isCallable,
	loadFixture,
	requireValue,
	record,
	stringValue,
} from "../harness.ts";
import { createPosthorse } from "../../index.ts";
import {
	forkScope,
	bindingsOf,
	isCaseInsensitiveNotesRoot,
	NOTES_BINDING,
	touchRecords,
	type ForkBinding,
} from "../../src/note-scopes.ts";
import { adoptNote, ensureManifest, readManifest, saveAdoption } from "../../src/note-snapshots.ts";
import { SessionNotes } from "../../src/note-store.ts";
import { loadNotesBinding } from "../../src/note-provenance.ts";
import { setup, toolText, run, notesIn } from "../posthorse-helpers.ts";
import { temporaryNotes, forkBindingOf, recordNotesReceipt } from "./notes-test-helpers.ts";

await test("append reads only the final byte, including queued appends to an unterminated note", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-append-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const append = (content: string) => notes(cwd, { op: "append", path: "log", content });
	const path = join(cwd, ".pi", "notes", "log");
	await append("missing");
	assert.equal(readFileSync(path, "utf8"), "missing\n");
	writeFileSync(path, "");
	await append("empty\n");
	assert.equal(readFileSync(path, "utf8"), "empty\n");
	const body = "x".repeat(500 * 1024);
	writeFileSync(path, body);
	const whole = mock.method(fs, "readFileSync");
	const reads = mock.method(fs, "readSync");
	syncBuiltinESMExports();
	try {
		await Promise.all([append("A"), append("B\n")]);
		assert.equal(
			whole.mock.calls.some(({ arguments: args }) => args[0] === path),
			false,
		);
		assert.deepEqual(
			reads.mock.calls.map(({ arguments: args }) => args.slice(3)),
			[
				[1, body.length - 1],
				[1, body.length + 2],
			],
		);
	} finally {
		whole.mock.restore();
		reads.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(readFileSync(path, "utf8"), `${body}\nA\nB\n`);
});

await test("a keyed append keeps its place ahead of a concurrent unkeyed append", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-append-order-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const append = { op: "append", path: "log.md" };
	await Promise.all([
		notes(cwd, { ...append, content: "one", idempotencyKey: "first" }),
		notes(cwd, { ...append, content: "two" }),
	]);
	assert.equal(readFileSync(join(cwd, ".pi", "notes", append.path), "utf8"), "one\ntwo\n");
});

await test("a concurrent clear waits for the first write to a missing note", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-clear-order-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const write = (content: string) => notes(cwd, { op: "write", path: "task.md", content });
	const [, cleared] = await Promise.all([write("private"), write("")]);
	const path = join(cwd, ".pi", "notes", "task.md");
	assert.equal(toolText(cleared), `Wrote ${path}`);
	assert.equal(readFileSync(path, "utf8"), "");
});

await test("notes explains when a path must be relative", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "notes-path-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context, toolDefinitions } = await setup();
	const schema = record(toolDefinitions.find(({ name }) => name === "notes")?.parameters);
	const description = stringValue(record(record(schema["properties"])["path"])["description"]);
	assert.match(description, /write and append require a relative path/iu);
	assert.match(
		description,
		/With scope, use a relative path\. Without scope, read also accepts an absolute path inside this session's notes directory\./u,
	);
	for (const op of ["write", "append"]) {
		await assert.rejects(
			notesIn(tools, context)(cwd, {
				op,
				path: join(cwd, ".pi", "notes", "task.md"),
				content: "x",
			}),
			new RegExp(`notes ${op}.*relative path.*task.md`, "u"),
		);
	}
});

await test("note replacement keeps the existing checkpoint on a real file-size failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-write-failure-"));
	try {
		const notesDir = join(dir, ".pi", "notes");
		mkdirSync(notesDir, { recursive: true });
		const path = join(notesDir, "durable.md");
		writeFileSync(path, "original checkpoint");
		const code = `import assert from "node:assert/strict";
import posthorse from ${JSON.stringify(new URL("../../index.ts", import.meta.url).href)};
import { createEventBus, SessionManager } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
const sessionManager = SessionManager.inMemory(process.cwd());
let notes;
posthorse({ on() {}, registerCommand() {}, events: createEventBus(), appendEntry: (type, data) => sessionManager.appendCustomEntry(type, data), registerMessageRenderer() {}, registerTool(tool) { if (tool.name === "notes") notes = tool; } });
process.on("SIGXFSZ", () => { /* Publication surfaces EFBIG through the awaited rejection. */ });
await assert.rejects(notes.execute("fault", { op: "write", path: "durable.md", content: "N".repeat(8192) }, new AbortController().signal, undefined, { cwd: process.cwd(), sessionManager }), { code: "EFBIG" });`;
		execFileSync(
			"/bin/bash",
			[
				"-c",
				'ulimit -f 2; exec "$@"',
				"note-publication",
				process.execPath,
				"--input-type=module",
				"-e",
				code,
			],
			{
				cwd: dir,
				env: {
					PATH: process.env["PATH"],
					HOME: dir,
					TMPDIR: dir,
					PI_CODING_AGENT_DIR: join(dir, "agent"),
					PI_OFFLINE: "1",
					NODE_DISABLE_COMPILE_CACHE: "1",
					NODE_OPTIONS: process.env["NODE_OPTIONS"],
					PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
				},
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		assert.equal(readFileSync(path, "utf8"), "original checkpoint");
		assert.deepEqual(readdirSync(notesDir), ["durable.md"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes resolve the repository root from nested directories, worktrees, and plain folders", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-root-test-")));
	try {
		const repo = join(dir, "repo");
		const main = join(dir, "main");
		const worktree = join(dir, "wt");
		const plain = join(dir, "plain", "sub");
		mkdirSync(join(repo, ".git"), { recursive: true });
		mkdirSync(join(repo, "packages", "app"), { recursive: true });
		mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
		writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
		mkdirSync(join(worktree, "packages", "app"), { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
		mkdirSync(plain, { recursive: true });
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		const write = (cwd: string) => notes(cwd, { op: "write", path: "state.md", content: cwd });

		await write(join(repo, "packages", "app"));
		assert.equal(
			readFileSync(join(repo, ".pi", "notes", "state.md"), "utf8"),
			join(repo, "packages", "app"),
		);
		assert.equal(existsSync(join(repo, "packages", "app", ".pi")), false);
		await write(worktree);
		assert.equal(readFileSync(join(main, ".pi", "notes", "state.md"), "utf8"), worktree);
		const notePath = join(main, ".pi", "notes", "state.md");
		const listing = toolText(await notes(worktree, { op: "list" }));
		assert.ok(listing.startsWith(`Notes directory: ${join(main, ".pi", "notes")}\n`));
		assert.match(
			requireValue(listing.split("\n")[1]),
			/^state\.md  \d+B  \d{4}-\d\d-\d\dT\d\d:\d\dZ$/,
		);
		const read = toolText(await notes(worktree, { op: "read", path: "state.md" }));
		const editPath = requireValue(read.split("\n")[0]).replace(/^File: /, "");
		assert.equal(editPath, notePath);
		await createEditTool(worktree).execute("edit-note", {
			path: editPath,
			edits: [{ oldText: worktree, newText: "Updated continuation." }],
		});
		assert.equal(
			readFileSync(notePath, "utf8"),
			"Updated continuation.",
			"the returned absolute path edits the shared note, not a worktree-local copy",
		);
		writeFileSync(join(worktree, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
		await write(join(worktree, "packages", "app"));
		assert.equal(
			readFileSync(join(main, ".pi", "notes", "state.md"), "utf8"),
			join(worktree, "packages", "app"),
		);
		assert.equal(existsSync(join(worktree, ".pi")), false);
		await write(plain);
		assert.equal(readFileSync(join(plain, ".pi", "notes", "state.md"), "utf8"), plain);

		// A copied or orphaned worktree must still be able to keep local notes.
		const orphan = join(dir, "orphan");
		mkdirSync(join(orphan, "nested"), { recursive: true });
		writeFileSync(join(orphan, ".git"), "gitdir: ../missing/.git/worktrees/orphan\n");
		await write(join(orphan, "nested"));
		assert.equal(
			readFileSync(join(orphan, ".pi", "notes", "state.md"), "utf8"),
			join(orphan, "nested"),
		);
		assert.equal(
			toolText(await notes(orphan, { op: "read", path: "state.md" })),
			`File: ${join(orphan, ".pi", "notes", "state.md")}\n${join(orphan, "nested")}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes for Pi package checkouts move to the agent directory and survive pi update", async () => {
	// A linked agent directory must retain the same package storage owner.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-package-notes-")));
	const agentDir = join(dir, "agent");
	const previous = process.env["PI_CODING_AGENT_DIR"];
	process.env["PI_CODING_AGENT_DIR"] = agentDir;
	try {
		mkdirSync(join(dir, "physical-agent"));
		symlinkSync(join(dir, "physical-agent"), agentDir, "junction");
		const git = (cwd: string, ...args: readonly string[]) =>
			execFileSync("git", args, { cwd, stdio: "ignore" });
		const owner = join(agentDir, "git", "github.com", "acme");
		const checkout = join(owner, "tool");
		const local = join(checkout, ".pi", "notes");
		mkdirSync(join(checkout, "src"), { recursive: true });
		git(checkout, "init", "-q");
		mkdirSync(join(local, "task"), { recursive: true });
		writeFileSync(join(local, "task", "state.md"), "Saved before the move.");
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		const moved = join(realpathSync(agentDir), "notes", "github.com", "acme", "tool");

		const listing = toolText(await notes(join(checkout, "src"), { op: "list" }));
		assert.ok(listing.startsWith(`Notes directory: ${moved}\ntask/state.md  `), listing);
		await notes(checkout, {
			op: "append",
			path: "task/state.md",
			content: "Appended after.",
		});
		assert.equal(existsSync(local), false);
		// pi update resets a git package to its new commit and deletes everything Git does not track.
		git(checkout, "clean", "-fdx", "-q");
		assert.equal(existsSync(join(checkout, ".pi")), false);
		assert.equal(
			toolText(await notes(checkout, { op: "read", path: "task/state.md" })),
			`File: ${join(moved, "task", "state.md")}\nSaved before the move.\nAppended after.\n`,
		);

		// Pi cleans only the checkouts, so a folder holding several packages keeps its own notes.
		await notes(realpathSync(owner), {
			op: "write",
			path: "fleet.md",
			content: "Owner folder.",
		});
		assert.equal(
			readFileSync(join(owner, ".pi", "notes", "fleet.md"), "utf8"),
			"Owner folder.",
		);
	} finally {
		if (previous === undefined) {
			delete process.env["PI_CODING_AGENT_DIR"];
		} else {
			process.env["PI_CODING_AGENT_DIR"] = previous;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("generic Git URL prefix packages cannot disclose or overwrite each other's notes", async () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-package-prefix-")));
	try {
		// Exercise the installed official parser rather than assuming Git-host namespace rules.
		const imported: unknown = await import(
			new URL("./utils/git.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
		);
		const parser = record(imported)["parseGitUrl"];
		assert.ok(isCallable(parser));
		const source = (url: string) => record(parser(url));
		const first = source("https://git.example.com/acme/tool.git");
		const second = source("https://git.example.com/acme/tool/notes.git");
		assert.equal(first["host"], "git.example.com");
		assert.equal(first["path"], "acme/tool");
		assert.equal(second["host"], first["host"]);
		assert.equal(second["path"], "acme/tool/notes");
		const outer = join(
			project,
			".pi",
			"git",
			stringValue(first["host"]),
			stringValue(first["path"]),
		);
		const inner = join(
			project,
			".pi",
			"git",
			stringValue(second["host"]),
			stringValue(second["path"]),
		);
		mkdirSync(inner, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: outer });
		execFileSync("git", ["init", "-q"], { cwd: inner });
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		await notes(outer, { op: "write", path: "outer.md", content: "outer checkpoint" });
		await notes(inner, {
			op: "write",
			path: "inner.md",
			content: "private inner checkpoint",
		});
		assert.doesNotMatch(toolText(await notes(outer, { op: "list" })), /inner\.md/);
		assert.doesNotMatch(
			toolText(await notes(outer, { op: "search", query: "checkpoint" })),
			/private inner/,
		);
		assert.doesNotMatch(toolText(await notes(inner, { op: "list" })), /outer\.md/);
		await notes(outer, {
			op: "write",
			path: "notes/inner.md",
			content: "outer-owned file",
		});
		assert.match(
			toolText(await notes(inner, { op: "read", path: "inner.md" })),
			/private inner checkpoint$/,
		);
		assert.match(
			toolText(await notes(outer, { op: "read", path: "notes/inner.md" })),
			/outer-owned file$/,
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("core note guards retry a rejected host path probe and cache its success", async (t) => {
	const { handlers, context } = await setup();
	const call = requireValue(handlers.get("tool_call"));
	const resolve = pathModule.resolve.bind(pathModule);
	let fail = true;
	let attempts = 0;
	const paths = t.mock.method(pathModule, "resolve", (...args: string[]) => {
		if (args.includes("@a\u00a0b")) {
			attempts++;
			if (fail) {
				throw new Error("temporary path failure");
			}
		}
		return resolve(...args);
	});
	syncBuiltinESMExports();
	const read = async (id: string) =>
		call({ toolName: "read", toolCallId: id, input: { path: "task.md" } }, context);
	try {
		const first = read("first");
		const concurrent = read("concurrent");
		await Promise.all([
			assert.rejects(first, /temporary path failure/),
			assert.rejects(concurrent, /temporary path failure/),
		]);
		const failed = attempts;
		assert.equal(failed, 1);
		fail = false;
		await read("second");
		const completed = attempts;
		assert.ok(completed > failed);
		await read("third");
		assert.equal(attempts, completed);
	} finally {
		paths.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("bash and codemode start without consulting the notes session", async () => {
	const { handlers, context } = await setup();
	const header = mock.method(context.sessionManager, "getHeader");
	const call = requireValue(handlers.get("tool_call"));
	for (const toolName of ["bash", "codemode"]) {
		await call({ toolName, toolCallId: toolName, input: {} }, context);
	}
	assert.equal(header.mock.callCount(), 0);
});

await test("batch edits using tilde paths adopt inherited fork notes", async (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-tilde-notes-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const originalHome = process.env[homeVar];
	process.env[homeVar] = home;
	t.after(() => {
		if (originalHome === undefined) {
			delete process.env[homeVar];
		} else {
			process.env[homeVar] = originalHome;
		}
	});
	const cwd = join(home, "project");
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const parentFile = join(cwd, "parent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const owner = requireValue(manager.getHeader());
	const scope = forkScope(owner);
	manager.appendCustomEntry(NOTES_BINDING, {
		version: 1,
		kind: "fork",
		owner,
		root,
		scope,
		source: { root, scope: "" },
		seeds: [],
		absent: [],
	});
	const { handlers, tools, context: base } = await setup();
	const context = { ...base, cwd, sessionManager: manager };
	const call = requireValue(handlers.get("tool_call"));
	for (const toolName of ["replace_text", "write_files", "apply_patch"]) {
		const name = `${toolName}.md`;
		const source = join(root, name);
		const target = join(root, scope, name);
		const path = `~/${relative(home, target).split(sep).join("/")}`;
		writeFileSync(source, "inherited");
		const read = await run(tools, "notes", { op: "read", path: name }, context);
		assert.match(toolText(read), /^Read-only live reference:/u);
		assert.equal(existsSync(target), false);
		const input =
			toolName === "apply_patch"
				? {
						input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-inherited\n+edited\n*** End Patch`,
					}
				: {
						files: [
							toolName === "replace_text"
								? { path, edits: [{ oldText: "inherited", newText: "edited" }] }
								: { path, mode: "replace", content: "edited" },
						],
					};
		await call({ toolName, toolCallId: toolName, input }, context);
		assert.equal(readFileSync(target, "utf8"), "inherited", toolName);
		assert.equal(readFileSync(source, "utf8"), "inherited", toolName);
	}
});

for (const reason of ["fork", "resume"] as const) {
	await test(`${reason} startup reads journal metadata and parses each binding once`, async (t) => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-binding-")));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const root = join(cwd, "previous", ".pi", "notes");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "task.md"), "saved notes root");
		const manager = SessionManager.inMemory(cwd);
		const owner = requireValue(manager.getHeader());
		const binding = {
			version: 1,
			kind: "project",
			owner: reason === "fork" ? { id: "parent", timestamp: owner.timestamp } : owner,
			root,
			scope: "",
		};
		const id = manager.appendCustomEntry(NOTES_BINDING, binding);
		const readBinding = t.mock.fn(() => binding);
		type ReadOptions = { readonly images: "defer" };
		const readEntries: (options?: ReadOptions) => ReturnType<SessionManager["getEntries"]> =
			manager.getEntries.bind(manager);
		const getEntries = t.mock.method(manager, "getEntries", (options?: ReadOptions) => {
			if (options === undefined) {
				return readEntries();
			}
			const entries = readEntries(options);
			const index = entries.findIndex((entry) => entry.id === id);
			const entry = entries[index];
			assert.equal(entry?.type, "custom");
			entries[index] = {
				...entry,
				get data() {
					return readBinding();
				},
			};
			return entries;
		});
		const { handlers, tools, context } = await setup();
		const ctx = { ...context, cwd, sessionManager: manager };
		await requireValue(handlers.get("session_start"))({ reason }, ctx);
		// Only Posthorse's deferred read counts, not the host's own projection reads.
		assert.deepEqual(
			getEntries.mock.calls.map((call) => call.arguments).filter((args) => args.length > 0),
			[[{ images: "defer" }]],
		);
		assert.equal(readBinding.mock.callCount(), 1);
		if (reason === "resume") {
			assert.match(
				toolText(await run(tools, "notes", { op: "read", path: "task.md" }, ctx)),
				/saved notes root/u,
			);
		} else {
			await run(
				tools,
				"notes",
				{ op: "write", path: "task.md", content: "private copy" },
				ctx,
			);
			assert.equal(
				readFileSync(join(cwd, ".pi", "notes", forkScope(owner), "task.md"), "utf8").trim(),
				"private copy",
			);
		}
	});
}

await test("resuming a fork defers ancestor reads and still discovers recorded cross-project notes", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-resumed-notes-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { handlers, tools, context: base } = await setup();
	const parentFile = join(cwd, "parent.jsonl");
	const grandFile = join(cwd, "grandparent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const owner = requireValue(manager.getHeader());
	const parent = { id: "parent", timestamp: owner.timestamp };
	const grand = { id: "grandparent", timestamp: owner.timestamp };
	const grandRoot = join(cwd, "ancestor-store");
	const parentScope = { root: join(cwd, "parent-store"), scope: forkScope(parent) };
	const fork = { version: 1, kind: "fork", seeds: [], absent: [] };
	manager.appendCustomEntry(NOTES_BINDING, {
		...fork,
		owner,
		root: join(cwd, ".pi", "notes"),
		scope: forkScope(owner),
		source: parentScope,
	});
	const context = { ...base, cwd, sessionManager: manager };
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, context);
	// Opening this path would fail with ELOOP, even for root.
	symlinkSync(parentFile, parentFile);
	await requireValue(handlers.get("session_start"))({}, context);
	unlinkSync(parentFile);

	const bindingLine = (data: unknown) =>
		JSON.stringify({ type: "custom", customType: NOTES_BINDING, data });
	writeFileSync(
		parentFile,
		[
			JSON.stringify({ type: "session", ...parent, parentSession: grandFile }),
			bindingLine({
				...fork,
				owner: parent,
				...parentScope,
				source: { root: grandRoot, scope: "" },
			}),
		].join("\n"),
	);
	writeFileSync(
		grandFile,
		bindingLine({ version: 1, kind: "project", owner: grand, root: grandRoot, scope: "" }),
	);
	mkdirSync(grandRoot);
	const path = join(grandRoot, "ancestor.md");
	writeFileSync(path, "grandparent checkpoint");
	const call = fauxToolCall("read", { path });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: "grandparent checkpoint" }],
		isError: false,
		timestamp: 0,
	});
	assert.match(toolText(await notes({ op: "list" })), /ancestor\.md/u);
	assert.match(
		toolText(await notes({ op: "read", path: "ancestor.md" })),
		/grandparent checkpoint$/u,
	);
	const scoped = { op: "read", path: "ancestor.md", scope: grandRoot };
	assert.match(toolText(await notes(scoped)), /grandparent checkpoint$/u);
	unlinkSync(parentFile);
	symlinkSync(parentFile, parentFile);
	assert.match(toolText(await notes(scoped)), /grandparent checkpoint$/u);
});

await test("resuming a fork recovers ancestor scope lookups after missing parent and grandparent journals are restored", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-restored-ancestor-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { handlers, tools, context: base } = await setup();
	const parentFile = join(cwd, "parent.jsonl");
	const grandFile = join(cwd, "grandparent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const owner = requireValue(manager.getHeader());
	const parent = { id: "parent", timestamp: owner.timestamp };
	const grand = { id: "grandparent", timestamp: owner.timestamp };
	const grandRoot = join(cwd, "ancestor-store");
	const parentScope = { root: join(cwd, "parent-store"), scope: forkScope(parent) };
	const fork = { version: 1, kind: "fork", seeds: [], absent: [] };
	manager.appendCustomEntry(NOTES_BINDING, {
		...fork,
		owner,
		root: join(cwd, ".pi", "notes"),
		scope: forkScope(owner),
		source: parentScope,
	});
	const context = { ...base, cwd, sessionManager: manager };
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, context);
	await requireValue(handlers.get("session_start"))({}, context);

	// Look up an ancestor scope while parent.jsonl is missing (ENOENT).
	await assert.rejects(
		() => notes({ op: "read", path: "ancestor.md", scope: grandRoot }),
		/Unknown notes scope/u,
	);

	// Restore parent.jsonl first (without grandparent.jsonl), then restore grandparent.jsonl.
	const bindingLine = (data: unknown) =>
		JSON.stringify({ type: "custom", customType: NOTES_BINDING, data });
	writeFileSync(
		parentFile,
		[
			JSON.stringify({ type: "session", ...parent, parentSession: grandFile }),
			bindingLine({
				...fork,
				owner: parent,
				...parentScope,
				source: { root: grandRoot, scope: "" },
			}),
		].join("\n"),
	);
	await assert.rejects(
		() => notes({ op: "read", path: "missing-scope", scope: join(cwd, "unlisted-store") }),
		/Unknown notes scope/u,
	);
	writeFileSync(
		grandFile,
		bindingLine({ version: 1, kind: "project", owner: grand, root: grandRoot, scope: "" }),
	);
	mkdirSync(grandRoot);
	const path = join(grandRoot, "ancestor.md");
	writeFileSync(path, "grandparent checkpoint");
	const call = fauxToolCall("read", { path });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: "grandparent checkpoint" }],
		isError: false,
		timestamp: 0,
	});
	const listing = toolText(await notes({ op: "list" }));
	const selectorJson = requireValue(
		/ancestor\.md \[read-only; read (\{"scope":[^\]]+\})\]/u.exec(listing)?.[1],
	);
	const listedScope = stringValue(record(JSON.parse(selectorJson))["scope"]);
	assert.match(
		toolText(await notes({ op: "read", path: "ancestor.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);

	// Normal hits reuse the populated ancestor cache without re-scanning parentFile.
	unlinkSync(parentFile);
	symlinkSync(parentFile, parentFile);
	assert.match(
		toolText(await notes({ op: "read", path: "ancestor.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);
});

await test("a newly forked session recovers grandparent scope lookups once a missing grandparent journal is restored", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-new-fork-grand-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { handlers, tools, context: base } = await setup();
	const parentFile = join(cwd, "parent.jsonl");
	const grandFile = join(cwd, "grandparent.jsonl");
	const greatGrandRoot = join(cwd, "ancestor-store");
	const parent = { id: "parent", timestamp: "2026-12-01T00:00:00.000Z" };
	const grand = { id: "grandparent", timestamp: "2026-12-01T00:00:00.000Z" };
	const parentScope = { root: join(cwd, "parent-store"), scope: forkScope(parent) };
	const grandScope = { root: join(cwd, "grand-store"), scope: forkScope(grand) };
	const bindingLine = (data: unknown) =>
		JSON.stringify({ type: "custom", customType: NOTES_BINDING, data });
	const fork = { version: 1, kind: "fork", seeds: [], absent: [] };
	writeFileSync(
		parentFile,
		[
			JSON.stringify({ type: "session", ...parent, parentSession: grandFile }),
			bindingLine({
				...fork,
				owner: parent,
				...parentScope,
				source: grandScope,
			}),
		].join("\n"),
	);
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const context = { ...base, cwd, sessionManager: manager };
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, context);
	await requireValue(handlers.get("session_start"))({}, context);
	await assert.rejects(
		() => notes({ op: "read", path: "ancestor.md", scope: greatGrandRoot }),
		/Unknown notes scope/u,
	);

	writeFileSync(
		grandFile,
		bindingLine({
			...fork,
			owner: grand,
			...grandScope,
			source: { root: greatGrandRoot, scope: "" },
		}),
	);
	mkdirSync(greatGrandRoot);
	const path = join(greatGrandRoot, "ancestor.md");
	writeFileSync(path, "grandparent checkpoint");
	const call = fauxToolCall("read", { path });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: "grandparent checkpoint" }],
		isError: false,
		timestamp: 0,
	});
	const listing = toolText(await notes({ op: "list" }));
	const selectorJson = requireValue(
		/ancestor\.md \[read-only; read (\{"scope":[^\]]+\})\]/u.exec(listing)?.[1],
	);
	const listedScope = stringValue(record(JSON.parse(selectorJson))["scope"]);
	assert.match(
		toolText(await notes({ op: "read", path: "ancestor.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);
});

for (const marker of ["file", "directory symlink"]) {
	await test(`separate Git directories share notes in the common Git directory (${marker})`, async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-separate-git-")));
		try {
			const main = join(dir, "main");
			const gitdir = join(dir, "git-storage");
			const worktree = join(dir, "worktree");
			const git = (...args: readonly string[]) =>
				execFileSync("git", args, { stdio: "pipe" });
			git("init", "--separate-git-dir", gitdir, main);
			if (marker === "directory symlink") {
				unlinkSync(join(main, ".git"));
				symlinkSync(gitdir, join(main, ".git"), "dir");
			}
			git(
				"-C",
				main,
				"-c",
				"user.name=Posthorse test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgSign=false",
				"commit",
				"--allow-empty",
				"-m",
				"fixture",
			);
			git("-C", main, "worktree", "add", "--detach", worktree);
			const { tools, context } = await setup();
			const notes = notesIn(tools, context);
			const header = `File: ${join(gitdir, ".pi", "notes", "shared.md")}\n`;
			await notes(main, { op: "write", path: "shared.md", content: "original state" });
			assert.equal(
				toolText(await notes(worktree, { op: "read", path: "shared.md" })),
				header + "original state",
			);
			const append = toolText(
				await notes(worktree, {
					op: "append",
					path: "shared.md",
					content: "worktree update",
				}),
			);
			assert.ok(append.includes(join(gitdir, ".pi", "notes", "shared.md")));
			assert.equal(
				toolText(await notes(main, { op: "read", path: "shared.md" })),
				header + "original state\nworktree update\n",
			);
			assert.equal(
				existsSync(join(main, ".pi")),
				false,
				"notes live in the common Git directory",
			);
			assert.equal(
				existsSync(join(worktree, ".pi")),
				false,
				"writes do not create a worktree-local copy",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

await test("appends from concurrent Pi processes never merge records", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-concurrent-append-"));
	try {
		// Each child loads the real extension and appends 200 records to one shared note as fast as it can.
		const script = `
			await import(${JSON.stringify(new URL("../pi-loader.ts", import.meta.url).href)});
			const { default: posthorse } = await import(${JSON.stringify(new URL("../../index.ts", import.meta.url).href)});
			const { createEventBus, SessionManager } = await import(${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))});
			const sessionManager = SessionManager.inMemory(process.argv[1]);
			const tools = new Map();
			posthorse({ on() {}, registerCommand() {}, events: createEventBus(), appendEntry: (type, data) => sessionManager.appendCustomEntry(type, data), registerTool: (tool) => tools.set(tool.name, tool), registerMessageRenderer() {}, sendMessage() {} });
			const [cwd, letter] = process.argv.slice(1);
			const context = { cwd, sessionManager, getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }), getContextUsage: () => undefined };
			for (let i = 0; i < 200; i++) {
				await tools.get("notes").execute("id", { op: "append", path: "shared.md", content: letter.repeat(300) }, undefined, undefined, context);
			}
		`;
		const execFileAsync = promisify(execFile);
		const writes = await Promise.allSettled(
			["A", "B"].map((letter) =>
				execFileAsync(
					process.execPath,
					["--input-type=module", "-e", script, dir, letter],
					// Bound a stuck child without counting SDK startup and loaded CI
					// scheduling against the contention limit exercised by the append loop.
					{ timeout: 60_000 },
				),
			),
		);
		for (const write of writes) {
			if (write.status === "rejected") {
				assert.fail(String(write.reason));
			}
		}
		const lines = readFileSync(join(dir, ".pi", "notes", "shared.md"), "utf8").split("\n");
		assert.equal(lines.pop(), "", "file ends with a newline");
		// A torn read of an in-flight append may add a blank separator line; records themselves never merge.
		const records = lines.filter(Boolean);
		assert.equal(records.length, 400);
		assert.ok(
			records.every((line) => line === "A".repeat(300) || line === "B".repeat(300)),
			"every record is intact",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("keyed clear receipts replay without wiping later writes or directory collisions", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-idempotency-")));
	try {
		const { tools, context: base } = await setup();
		const context = { ...base, cwd: dir };
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, context);
		const root = join(dir, ".pi", "notes");
		assert.equal(
			toolText(await notes({ op: "write", path: "missing.md", content: "" })),
			"No note at missing.md; nothing to clear.",
		);
		assert.equal(existsSync(join(root, "missing.md")), false);
		const clear = { op: "write", path: "cleared.md", content: "", idempotencyKey: "clear-key" };
		assert.equal(toolText(await notes(clear)), "No note at cleared.md; nothing to clear.");
		await notes({ op: "write", path: "cleared.md", content: "later" });
		assert.equal(toolText(await notes(clear)), "No note at cleared.md; nothing to clear.");
		assert.equal(readFileSync(join(root, "cleared.md"), "utf8"), "later");
		const write = {
			op: "write",
			path: "replayed.md",
			content: "first",
			idempotencyKey: "write-key",
		};
		const receipt = toolText(await notes(write));
		const target = join(root, "replayed.md");
		unlinkSync(target);
		mkdirSync(target);
		assert.equal(toolText(await notes(write)), receipt);
		assert.equal(existsSync(join(target, "nested")), false);
		assert.equal(
			readdirSync(target).length,
			0,
			"replayed receipt does not write into a directory",
		);
		await assert.rejects(
			notes({ op: "write", path: "replayed.md", content: "new" }),
			/is a directory or other non-regular file/u,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("malformed and non-local file URLs do not throw from core tool hooks", async (t) => {
	const { cwd } = temporaryNotes(t);
	const { handlers, context: base } = await setup();
	const context = { ...base, cwd, sessionManager: SessionManager.inMemory(cwd) };
	const call = requireValue(handlers.get("tool_call"));
	const result = requireValue(handlers.get("tool_result"));
	for (const path of ["file:///%ZZ", "file://remote/etc/hosts"]) {
		for (const toolName of ["read", "write", "edit"]) {
			const input = { path, content: "note", oldText: "old", newText: "new" };
			const event = { toolName, toolCallId: `${toolName}${path}`, input };
			assert.equal(await call(event, context), undefined);
			await result({ ...event, isError: true }, context);
		}
	}
	assert.deepEqual(touchRecords(context.sessionManager.getEntries()), []);
});

await test("a batch skips orphan scopes and records sibling-fork touches through a symlinked root", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const alias = join(cwd, "notes-alias");
	symlinkSync(root, alias, "junction");
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.appendCustomEntry(NOTES_BINDING, {
		version: 1,
		kind: "project",
		owner: requireValue(sessionManager.getHeader()),
		root: alias,
		scope: "",
	});
	const sibling = forkBindingOf(SessionManager.inMemory(cwd), alias);
	await ensureManifest(sibling);
	const siblingFile = join(root, sibling.scope, "sibling.md");
	const orphan = join(root, ".forks", "orphan", "notes", "missing.md");
	const own = join(root, "own.md");
	const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.appendEntry = (type, data) => {
		sessionManager.appendCustomEntry(type, data);
	};
	const context = {
		cwd,
		sessionManager,
		getContextUsage: () => undefined,
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
	};
	const list = async () => {
		const { content } = await executeFixtureTool(
			extension,
			"notes",
			{ op: "list", scope: join(root, sibling.scope) },
			context,
		);
		return content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
	};
	assert.match(await list(), /no notes yet/u);
	for (const path of [orphan, siblingFile, own]) {
		mkdirSync(pathModule.dirname(path), { recursive: true });
	}
	const event = {
		toolName: "write_files",
		toolCallId: "mixed-scopes",
		input: {
			files: [orphan, siblingFile, own].map((path) => ({
				path,
				content: "new",
				mode: "create",
			})),
		},
	};
	for (const handler of requireValue(extension.handlers.get("tool_call"))) {
		await handler(event, context);
	}
	for (const path of [orphan, siblingFile, own]) {
		writeFileSync(path, "new");
	}
	for (const handler of requireValue(extension.handlers.get("tool_result"))) {
		await handler(
			{
				...event,
				isError: false,
				details: {
					modifiedFiles: [orphan, siblingFile, own],
					files: [orphan, siblingFile, own].map((path) => ({
						path,
						operation: "create",
						status: "applied",
						bytesAfter: 3,
					})),
				},
			},
			context,
		);
	}
	assert.deepEqual(
		touchRecords(sessionManager.getEntries()).flatMap(({ files }) =>
			files.map(({ scope, path }) => [scope, path]),
		),
		[
			[sibling.scope, "sibling.md"],
			["", "own.md"],
		],
	);
	assert.match(await list(), /sibling\.md/u);
});

await test("a foreign note with the same relative path cannot undo the parent project's tombstone", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const foreign = join(cwd, "foreign-notes");
	mkdirSync(foreign);
	writeFileSync(join(foreign, "task.md"), "foreign task");
	const sessionManager = SessionManager.inMemory(cwd);
	const owner = { id: "parent", timestamp: requireValue(sessionManager.getHeader()).timestamp };
	for (const directory of [root, foreign]) {
		sessionManager.appendCustomEntry(NOTES_BINDING, {
			version: 1,
			kind: "project",
			owner,
			root: directory,
			scope: "",
		});
	}
	const scope = { root, scope: "" };
	recordNotesReceipt(sessionManager, scope, [{ ...scope, path: "task.md", kind: "delete" }]);
	recordNotesReceipt(sessionManager, { root: foreign, scope: "" }, [
		{ root: foreign, scope: "", path: "task.md", kind: "write" },
	]);
	const entries = sessionManager.getEntries();
	const { binding } = await loadNotesBinding(sessionManager, root, {
		entries,
		bindings: bindingsOf(entries),
	});
	assert.ok(binding.kind === "fork");
	assert.deepEqual(binding.absent, ["task.md"]);
});

await test("adopting a parent's private copy preserves the original lineage across generations", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const path = "shared.md";
	const original = { root, scope: "", path };
	writeFileSync(join(root, path), "checkpoint");
	const firstManager = SessionManager.inMemory(cwd);
	const first = forkBindingOf(firstManager, root);
	const secondManager = SessionManager.inMemory(cwd);
	const second = forkBindingOf(secondManager, root, first);
	const makeSession = (binding: ForkBinding, manager: SessionManager) =>
		new SessionNotes(
			{ appendEntry: manager.appendCustomEntry.bind(manager) },
			binding,
			manager,
			{ entries: [], bindings: [], file: undefined, missing: [] },
			{ entries: [], bindings: [] },
		);
	const call = { id: "adopt", rootId: "adopt" };
	await makeSession(first, firstManager).adopt(path, call);
	await makeSession(second, secondManager).adopt(path, call);
	assert.deepEqual(
		requireValue(await readManifest(join(root, second.scope))).seeds[0]?.lineage,
		original,
	);
	secondManager.appendCustomEntry(NOTES_BINDING, second);
	const { tools, context } = await setup();
	const list = toolText(
		await run(
			tools,
			"notes",
			{ op: "list" },
			{ ...context, cwd, sessionManager: secondManager },
		),
	);
	assert.equal(list.match(/^shared\.md \[/gmu)?.length, 1);
	assert.match(list, /identical copies:/u);
});

await test("listing touched inherited notes reads the session journal once for the whole reference batch", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const parent = join(cwd, "external-notes");
	const folder = "topic";
	mkdirSync(join(parent, folder), { recursive: true });
	const sessionManager = SessionManager.inMemory(cwd);
	const source = { root: parent, scope: "" };
	const binding = forkBindingOf(sessionManager, root, source);
	sessionManager.appendCustomEntry(NOTES_BINDING, binding);
	const paths = Array.from({ length: 24 }, (_, index) => `${folder}/task-${index}.md`);
	for (const path of paths) {
		writeFileSync(join(parent, path), "inherited");
	}
	recordNotesReceipt(
		sessionManager,
		source,
		paths.map((path) => ({ ...source, path, kind: "read" })),
	);
	const { tools, context } = await setup();
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, { ...context, cwd, sessionManager });
	// Warm the store without reading the journal for any inherited reference.
	await notes({ op: "list", scope: root });
	type ReadOptions = { readonly images: "defer" };
	const readEntries: (options?: ReadOptions) => ReturnType<SessionManager["getEntries"]> =
		sessionManager.getEntries.bind(sessionManager);
	const entries = t.mock.method(sessionManager, "getEntries", (options?: ReadOptions) =>
		options === undefined ? readEntries() : readEntries(options),
	);
	for (const [params, expected] of [
		[{ op: "list" }, 1],
		[{ op: "read", path: folder }, 1],
	] as const) {
		entries.mock.resetCalls();
		const result = toolText(await notes(params));
		assert.equal(result.match(/^topic\/task-\d+\.md /gmu)?.length, paths.length);
		assert.equal(
			entries.mock.calls.filter(({ arguments: [options] }) => options !== undefined).length,
			expected,
		);
	}
});

await test("case-insensitive scopes reserve all spellings of .forks", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	if (!isCaseInsensitiveNotesRoot(root)) {
		t.skip("requires a case-insensitive notes filesystem");
		return;
	}
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	for (const op of ["read", "write", "append", "list"]) {
		await assert.rejects(
			notes(cwd, { op, path: ".FoRkS/unmanaged/notes/task.md", content: "blocked" }),
			/managed \.forks/u,
		);
	}
	assert.deepEqual(readdirSync(root), []);
});

await test(
	"writing and appending through dangling aliases creates their physical parent directories",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		for (const op of ["write", "append"]) {
			const path = `${op}.md`;
			const dest = `${op}-subdir/new.md`;
			const alias = join(root, path);
			symlinkSync(dest, alias);
			await notes(cwd, { op, path, content: op });
			assert.equal(fs.readlinkSync(alias), dest);
			assert.equal(readFileSync(join(root, dest), "utf8").trimEnd(), op);
		}
	},
);

await test("folder reads preserve untouched files in external ancestry and all same-root scopes", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const parentRoot = join(cwd, "external-notes");
	const folder = "topic";
	mkdirSync(join(parentRoot, folder), { recursive: true });
	writeFileSync(join(parentRoot, folder, "untouched.md"), "external reference");
	const externalManager = SessionManager.inMemory(cwd);
	const external = forkBindingOf(externalManager, root, { root: parentRoot, scope: "" });
	externalManager.appendCustomEntry(NOTES_BINDING, external);
	const { tools, context } = await setup();
	const notes = (manager: SessionManager, params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, { ...context, cwd, sessionManager: manager });
	assert.doesNotMatch(toolText(await notes(externalManager, { op: "list" })), /untouched\.md/u);
	assert.match(
		toolText(await notes(externalManager, { op: "read", path: folder })),
		/topic\/untouched\.md/u,
	);

	const localManager = SessionManager.inMemory(cwd);
	const local = forkBindingOf(localManager, root);
	localManager.appendCustomEntry(NOTES_BINDING, local);
	mkdirSync(join(root, folder));
	writeFileSync(join(root, folder, "project.md"), "main");
	await notes(localManager, { op: "write", path: `${folder}/private.md`, content: "private" });
	const listed = toolText(await notes(localManager, { op: "read", path: folder }));
	assert.match(listed, /topic\/private\.md/u);
	assert.match(listed, /topic\/project\.md/u);
});

await test("a grandchild fork keeps reads and anchored seeds from its external lineage only", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const manager = SessionManager.inMemory(cwd);
	const grandRoot = join(cwd, "grand-notes");
	const grand = forkBindingOf(SessionManager.inMemory(cwd), grandRoot);
	const foreign = { root: join(cwd, "foreign-notes"), scope: "" };
	const parent = forkBindingOf(SessionManager.inMemory(cwd), root, grand);
	const readPath = "observed.md";
	const seedPath = "anchored.md";
	const unrelated = "unrelated.md";
	const grandDirectory = join(grandRoot, grand.scope);
	mkdirSync(grandDirectory, { recursive: true });
	mkdirSync(foreign.root);
	for (const file of [readPath, seedPath, unrelated]) {
		writeFileSync(join(grandDirectory, file), `grandparent ${file}`);
	}
	for (const file of [readPath, unrelated]) {
		writeFileSync(join(foreign.root, file), `unrelated ${file}`);
	}
	const anchor = recordNotesReceipt(manager, grand, [
		{ root: grand.root, scope: grand.scope, path: readPath, kind: "read" },
	]);
	recordNotesReceipt(
		manager,
		foreign,
		[readPath, unrelated].map((path) => ({
			root: foreign.root,
			scope: "",
			path,
			kind: "read",
		})),
	);
	const origin = { root: grandRoot, scope: "", path: seedPath };
	const { size, mtimeMs, ctimeMs, ino, dev } = fs.statSync(join(grandDirectory, seedPath));
	manager.appendCustomEntry(NOTES_BINDING, {
		...grand,
		seeds: [
			{
				path: seedPath,
				source: origin,
				lineage: origin,
				digest: "",
				identity: { size, mtimeMs, ctimeMs, ino, dev },
				anchors: [anchor],
			},
		],
	});
	manager.appendCustomEntry(NOTES_BINDING, parent);
	manager.appendCustomEntry(NOTES_BINDING, {
		...foreign,
		version: 1,
		kind: "project",
		owner: { id: "foreign", timestamp: grand.owner.timestamp },
	});
	const entries = manager.getEntries();
	const { binding } = await loadNotesBinding(manager, root, {
		entries,
		bindings: bindingsOf(entries),
	});
	assert.ok(binding.kind === "fork");
	assert.deepEqual(
		new Map(binding.seeds.map(({ path, source }) => [path, source.root])),
		new Map([
			[seedPath, grandRoot],
			[readPath, grandRoot],
		]),
	);
	assert.equal(binding.seeds.find(({ path }) => path === seedPath)?.lineage.scope, "");
	assert.equal(
		readFileSync(join(root, binding.scope, readPath), "utf8"),
		`grandparent ${readPath}`,
	);
	assert.equal(existsSync(join(root, binding.scope, unrelated)), false);
});

await test("identical copies collapse when lineage uses a symlinked root and a filesystem case alias", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const manager = SessionManager.inMemory(cwd);
	const binding = forkBindingOf(manager, root);
	const alias = join(cwd, "notes-alias");
	const path = "task.md";
	const address = { root, scope: "", path };
	symlinkSync(root, alias, "junction");
	writeFileSync(join(root, path), "checkpoint");
	const adopted = await adoptNote(binding, {
		path,
		source: address,
		lineage: address,
		anchors: [],
	});
	assert.ok(adopted.kind === "verified");
	const spelling = isCaseInsensitiveNotesRoot(root) ? "TASK.md" : path;
	await saveAdoption(binding, {
		...adopted.seed,
		lineage: { root: alias, scope: "", path: spelling },
	});
	const list = async () => {
		const { tools, context } = await setup();
		return toolText(await notesIn(tools, context)(cwd, { op: "list" }));
	};
	const collapsed = await list();
	assert.equal(collapsed.match(/^task\.md \[/gmu)?.length, 1);
	assert.match(collapsed, /identical copies:/u);
	if (process.platform !== "win32") {
		unlinkSync(alias);
		symlinkSync(alias, alias);
		const separate = await list();
		assert.equal(separate.match(/^task\.md \[/gmu)?.length, 2);
		assert.doesNotMatch(separate, /identical copies:/u);
	}
});
