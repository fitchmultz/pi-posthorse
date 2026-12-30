import assert from "node:assert/strict";
import {
	existsSync,
	statSync,
	symlinkSync,
	utimesSync,
	unlinkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import {
	AgentSessionRuntime,
	createAgentSessionFromServices,
	createAgentSessionServices,
	createCodemodeExtension,
	createReadTool,
	SessionManager,
	type AgentSessionServices,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import { ISOLATED_LOADER_FLAGS, record, requireValue, stringValue } from "../harness.ts";
import { isRecord } from "../../src/core-contracts.ts";
import {
	enableBackgroundCodemode,
	forkFixture,
	posthorseBoundaries,
	registerDump,
	resumeFixture,
	textOf,
	type HostFixture,
} from "../host-helpers.ts";
import { createNotesStore } from "../../src/note-store.ts";
import { fileTargets, hostPathMode } from "../../src/core-tool-paths.ts";
import { bindingsOf, scopeDirectory, touchRecords } from "../../src/note-scopes.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { retainSession, runFixtureGit } from "../fixture-files.ts";
import {
	assertStoredNoteLocations,
	fixture,
	nativeCall,
	notesCall,
	reset,
} from "./native-host-helpers.ts";

await test("fork notes start without a missing source note and reference it once restored", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "task.md", content: "parent checkpoint" });
	const source = join(parent.cwd, ".pi", "notes", "task.md");
	unlinkSync(source);
	const child = await forkFixture(t, parent);
	const missing = await nativeCall(child, fauxToolCall("notes", { op: "read", path: "task.md" }));
	assert.equal(missing.isError, true);
	assert.match(textOf(missing), /No note at task\.md/u);
	writeFileSync(source, "restored checkpoint");
	assert.match(
		await notesCall(child, { op: "read", path: "task.md" }),
		/^Read-only live reference:.*\nrestored checkpoint$/u,
	);
	await notesCall(child, { op: "append", path: "task.md", content: "child progress" });
	assert.match(
		await notesCall(child, { op: "read", path: "task.md" }),
		/\/\.forks\/[^/]+\/notes\/task\.md\nrestored checkpoint\nchild progress\n$/u,
	);
	assert.equal(readFileSync(source, "utf8"), "restored checkpoint");
	const temporaryName = ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp";
	const temporary = join(parent.cwd, ".pi", "notes", temporaryName);
	writeFileSync(temporary, "unpublished checkpoint");
	assert.match(
		await notesCall(child, { op: "read", path: temporaryName }),
		/^Read-only live reference:.*\nunpublished checkpoint$/u,
	);
	assert.doesNotMatch(await notesCall(child, { op: "list" }), /98acee24/u);
	assert.doesNotMatch(
		await notesCall(child, { op: "search", query: "checkpoint" }),
		/unpublished checkpoint/u,
	);
	assert.match(
		await notesCall(child, { op: "list", path: temporaryName }),
		/\(no notes in .*\)$/u,
	);
	assert.equal(readFileSync(temporary, "utf8"), "unpublished checkpoint");
});

async function interactiveFork(h: HostFixture, entryId: string) {
	const services: AgentSessionServices = {
		cwd: h.cwd,
		agentDir: h.agentDir,
		modelRuntime: h.modelRuntime,
		settingsManager: h.settingsManager,
		resourceLoader: h.resourceLoader,
		diagnostics: [],
	};
	const runtime = new AgentSessionRuntime(h.session, services, async (target) => {
		const next = await createAgentSessionServices({
			cwd: target.cwd,
			agentDir: target.agentDir,
			modelRuntime: h.modelRuntime,
			settingsManager: h.settingsManager,
			resourceLoaderOptions: {
				...ISOLATED_LOADER_FLAGS,
				extensionFactories: [
					(pi) => {
						pi.registerProvider(h.faux.provider);
					},
					createPosthorse(),
				],
			},
		});
		const result = await createAgentSessionFromServices({
			...target,
			services: next,
			model: h.faux.getModel(),
			noTools: "builtin",
		});
		return { ...result, services: next, diagnostics: next.diagnostics };
	});
	runtime.setRebindSession(async (session) => {
		await session.bindExtensions({
			onError(error) {
				throw new Error(error.error);
			},
		});
	});
	h.cleanup.defer(async () => {
		const forkedManager = runtime.session.sessionManager;
		await runtime.dispose();
		retainSession(dirname(h.sessionManager.getSessionDir()), forkedManager, "interactive-fork");
	});
	assert.equal((await runtime.fork(entryId, { position: "at" })).cancelled, false);
	return {
		...h,
		session: runtime.session,
		sessionManager: runtime.session.sessionManager,
	};
}

await test("fork notes retain deleted-worktree source roots across projects and interactive descendants", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-note-worktrees-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const main = join(root, "main");
	const worktree = join(root, "task");
	runFixtureGit(["init", "-b", "main", main]);
	runFixtureGit(["-C", main, "commit", "--allow-empty", "-m", "fixture"]);
	runFixtureGit(["-C", main, "worktree", "add", "-b", "task", worktree]);
	const parent = await fixture(t, { cwd: worktree });
	await notesCall(parent, { op: "write", path: "task.md", content: "shared checkpoint" });
	const source = requireValue(parent.sessionManager.getSessionFile());
	runFixtureGit(["-C", main, "worktree", "remove", worktree]);
	assert.equal(existsSync(worktree), false);
	const child = await forkFixture(t, parent, {
		cwd: join(root, "other-project"),
		sourceFile: source,
	});
	const inherited = await notesCall(child, { op: "read", path: "task.md" });
	const childPath = requireValue(/^File: ([^\n]+)/u.exec(inherited)?.[1]);
	assert.ok(childPath.startsWith(`${child.cwd}/.pi/notes/.forks/`));
	assert.ok(inherited.endsWith("shared checkpoint"));
	assert.equal(existsSync(worktree), false, "source lookup must not recreate the deleted cwd");
	await notesCall(child, { op: "write", path: "task.md", content: "private checkpoint" });
	const childId = child.sessionManager.getSessionId();
	const grandchild = await interactiveFork(child, requireValue(child.sessionManager.getLeafId()));
	writeFileSync(childPath, "parent advanced after the fork");
	const privateRead = await notesCall(grandchild, { op: "read", path: "task.md" });
	assert.ok(privateRead.endsWith("private checkpoint"));
	assert.ok(privateRead.includes(grandchild.sessionManager.getSessionId()));
	assert.notEqual(grandchild.sessionManager.getSessionId(), childId);
	assert.equal(readFileSync(join(main, ".pi", "notes", "task.md"), "utf8"), "shared checkpoint");
	await notesCall(grandchild, {
		op: "write",
		path: "descendant-only.md",
		content: "cross-project private result",
	});
	const originalProject = await fixture(t, { cwd: main });
	assert.doesNotMatch(
		await notesCall(originalProject, { op: "list" }),
		/descendant-only|other-project/u,
	);
	assert.match(
		await notesCall(originalProject, {
			op: "search",
			query: "cross-project private result",
		}),
		/No notes match/u,
	);
	assert.match(
		await notesCall(grandchild, { op: "search", query: "cross-project private result" }),
		/descendant-only/u,
	);
	const grandchildPath = requireValue(/^File: ([^\n]+)/u.exec(privateRead)?.[1]);
	assert.ok(assertStoredNoteLocations(child.sessionManager, dirname(childPath)).seeds > 0);
	assert.ok(
		assertStoredNoteLocations(grandchild.sessionManager, dirname(grandchildPath)).seeds > 0,
	);
});

await test("fork notes snapshot the selected branch without sharing its writable checkpoint", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "task.md", content: "parent checkpoint" });
	const source = requireValue(parent.sessionManager.getSessionFile());
	const parentNote = join(parent.cwd, ".pi", "notes", "task.md");
	utimesSync(parentNote, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
	writeFileSync(join(parent.cwd, ".pi", "notes", "untouched.md"), "not part of the branch");
	const child = await forkFixture(t, parent, { sourceFile: source });
	const initial = await notesCall(child, { op: "read", path: "task.md" });
	const childPath = requireValue(/^File: ([^\n]+)/.exec(initial)?.[1]);
	assert.equal(statSync(childPath).mtimeMs, statSync(parentNote).mtimeMs);
	assert.equal(existsSync(join(dirname(childPath), "untouched.md")), false);
	const listing = await notesCall(parent, { op: "list" });
	assert.equal(listing.split("\n").filter((line) => line.startsWith("task.md ")).length, 1);
	assert.match(listing, /identical copies/);
	assert.doesNotMatch(listing, /manifest\.json|staging/);
	await notesCall(parent, { op: "write", path: "task.md", content: "parent advanced" });
	const inherited = await notesCall(child, { op: "read", path: "task.md" });
	assert.match(inherited, /\/\.forks\/[^/]+\/notes\/task\.md\nparent checkpoint$/);
	assert.ok(inherited.includes(child.sessionManager.getSessionId()));
	const comparison = await notesCall(child, {
		op: "read",
		path: "task.md",
		scope: dirname(parentNote),
	});
	assert.match(comparison, /^Read-only live reference:.*\nparent advanced$/);
	const diverged = await notesCall(parent, { op: "list" });
	assert.equal(diverged.split("\n").filter((line) => line.startsWith("task.md ")).length, 2);
	await notesCall(child, { op: "append", path: "task.md", content: "child progress" });
	assert.match(
		await notesCall(child, { op: "read", path: "task.md" }),
		/parent checkpoint\nchild progress\n$/,
	);
	assert.match(await notesCall(parent, { op: "read", path: "task.md" }), /parent advanced$/);
	const resumed = await resumeFixture(t, child, { fileTools: true });
	assert.match(
		await notesCall(resumed, { op: "read", path: "task.md" }),
		/parent checkpoint\nchild progress\n$/,
	);
	renameSync(source, `${source}.saved`);
	try {
		symlinkSync(source, source);
		for (const op of ["list", "search"] as const) {
			const available = await notesCall(resumed, { op, query: "child progress" });
			assert.match(available, /task\.md/u);
			assert.match(available, /Ancestor note references unavailable: .*ELOOP/u);
		}
		const path = join(resumed.cwd, "project-file.txt");
		const written = await nativeCall(
			resumed,
			fauxToolCall("write", { path, content: "ordinary file" }),
		);
		assert.equal(written.isError, false, textOf(written));
		assert.equal(readFileSync(path, "utf8"), "ordinary file");
	} finally {
		renameSync(`${source}.saved`, source);
	}
});

await test("resumed fork recovers ancestor scope reads after an ENOENT parent journal is restored", async (t) => {
	const grandparent = await fixture(t, { fileTools: true });
	await notesCall(grandparent, { op: "write", path: "seed.md", content: "seed" });
	const grandFile = requireValue(grandparent.sessionManager.getSessionFile());
	const parent = await forkFixture(t, grandparent, {
		cwd: join(dirname(grandparent.cwd), "parent-project"),
		sourceFile: grandFile,
	});
	const parentFile = requireValue(parent.sessionManager.getSessionFile());
	const child = await forkFixture(t, parent, {
		cwd: join(dirname(grandparent.cwd), "child-project"),
		sourceFile: parentFile,
	});
	await notesCall(grandparent, { op: "write", path: "shared.md", content: "grandparent note" });
	const sharedNote = join(grandparent.cwd, ".pi", "notes", "shared.md");
	const readShared = fauxToolCall("read", { path: sharedNote });
	child.sessionManager.appendMessage(
		fauxAssistantMessage([readShared], { stopReason: "toolUse" }),
	);
	child.sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: readShared.id,
		toolName: "read",
		content: [{ type: "text", text: "grandparent note" }],
		isError: false,
		timestamp: 0,
	});

	const resumed = await resumeFixture(t, child, { fileTools: true });
	renameSync(parentFile, `${parentFile}.saved`);
	renameSync(grandFile, `${grandFile}.saved`);
	try {
		// Running an ordinary file tool while parentFile is ENOENT triggers ancestorScopes().
		const ordinaryPath = join(resumed.cwd, "ordinary.txt");
		const written = await nativeCall(
			resumed,
			fauxToolCall("write", { path: ordinaryPath, content: "ordinary" }),
		);
		assert.equal(written.isError, false, textOf(written));
	} finally {
		renameSync(`${parentFile}.saved`, parentFile);
		renameSync(`${grandFile}.saved`, grandFile);
	}

	const listing = await notesCall(resumed, { op: "list" });
	const selectorJson = requireValue(
		/shared\.md \[read-only; read (\{"scope":[^\]]+\})\]/u.exec(listing)?.[1],
	);
	const listedScope = stringValue(record(JSON.parse(selectorJson))["scope"]);
	assert.match(
		await notesCall(resumed, { op: "read", path: "shared.md", scope: listedScope }),
		/grandparent note$/u,
	);
});

await test("fork notes keep ownership across tree navigation, adoption, deletion, and resume", async (t) => {
	const parent = await fixture(t, { fileTools: true });
	await notesCall(parent, {
		op: "write",
		path: "selected.md",
		content: "selected checkpoint",
	});
	const forkPoint = requireValue(parent.sessionManager.getLeafId());
	await notesCall(parent, {
		op: "write",
		path: "reference.md",
		content: "original reference",
	});
	await notesCall(parent, { op: "write", path: "append.md", content: "inherited prefix" });
	for (const path of ["write-alias.md", "append-alias.md"]) {
		await notesCall(parent, { op: "write", path, content: "parent alias reference" });
	}
	const otherBranch = requireValue(parent.sessionManager.getLeafId());
	const child = await forkFixture(t, parent, {
		fileTools: true,
		extension: createCodemodeExtension(),
		branch: forkPoint,
	});
	const selected = await notesCall(child, { op: "read", path: "selected.md" });
	const childDirectory = dirname(requireValue(/^File: ([^\n]+)/u.exec(selected)?.[1]));
	assert.equal(existsSync(join(childDirectory, "reference.md")), false);
	assert.equal(existsSync(join(childDirectory, "append.md")), false);
	assert.equal(
		(await child.session.navigateTree(otherBranch, { summarize: false })).cancelled,
		false,
	);
	assert.equal(await notesCall(child, { op: "read", path: "selected.md" }), selected);
	assert.match(
		await notesCall(child, { op: "read", path: "reference.md" }),
		/^Read-only live reference:.*\noriginal reference$/u,
	);
	await notesCall(parent, {
		op: "write",
		path: "reference.md",
		content: "current reference",
	});
	const shared = join(parent.cwd, ".pi", "notes", "reference.md");
	const foreignRead = await nativeCall(child, fauxToolCall("read", { path: shared }));
	assert.equal(foreignRead.isError, false, textOf(foreignRead));
	assert.match(textOf(foreignRead), /current reference/u);
	const edited = await nativeCall(
		child,
		fauxToolCall("edit", {
			path: join(childDirectory, "reference.md"),
			oldText: "current reference",
			newText: "private edit",
		}),
	);
	assert.equal(edited.isError, false, textOf(edited));
	assert.equal(readFileSync(shared, "utf8"), "current reference");
	assert.match(await notesCall(child, { op: "read", path: "reference.md" }), /\nprivate edit$/u);
	child.session.setActiveToolsByName([...child.session.getActiveToolNames(), "codemode"]);
	const batch = fauxToolCall("codemode", {
		code: `await tools.write({ path: ${JSON.stringify(join(childDirectory, "nested.md"))}, content: "nested write" }); await Promise.all(["first", "second"].map(content => tools.notes({op:"append", path:"append.md", content}))); return "appended";`,
	});
	const appended = await nativeCall(child, batch);
	assert.equal(appended.isError, false, textOf(appended));
	const nested = touchRecords(child.sessionManager.getBranch()).filter(
		(touch) => touch.rootToolCallId === batch.id && touch.toolCallId !== batch.id,
	);
	assert.deepEqual(
		nested.flatMap((touch) => touch.files.map((file) => [file.path, file.kind])),
		[
			["nested.md", "write"],
			["append.md", "adopt"],
			["append.md", "write"],
			["append.md", "write"],
		],
	);
	assert.match(readFileSync(join(childDirectory, "append.md"), "utf8"), /^inherited prefix\n/u);
	assert.deepEqual(
		readFileSync(join(childDirectory, "append.md"), "utf8").trimEnd().split("\n").sort(),
		["first", "inherited prefix", "second"],
	);
	assert.match(
		await notesCall(parent, { op: "read", path: "append.md" }),
		/\ninherited prefix$/u,
	);
	const foreignEdit = await nativeCall(
		child,
		fauxToolCall("edit", {
			path: shared,
			oldText: "current reference",
			newText: "project note updated by the fork",
		}),
	);
	assert.equal(foreignEdit.isError, false, textOf(foreignEdit));
	assert.equal(readFileSync(shared, "utf8"), "project note updated by the fork");
	assert.equal(readFileSync(join(childDirectory, "reference.md"), "utf8"), "private edit");
	unlinkSync(join(childDirectory, "reference.md"));
	const deleted = await nativeCall(
		child,
		fauxToolCall("notes", { op: "read", path: "reference.md" }),
	);
	assert.equal(deleted.isError, true);
	assert.match(textOf(deleted), /No note/u);
	for (const op of ["write", "append"] as const) {
		const path = `${op}-alias.md`;
		await notesCall(child, { op, path: `./${path}`, content: "private alias content" });
		unlinkSync(join(childDirectory, path));
		const missing = await nativeCall(child, fauxToolCall("notes", { op: "read", path }));
		assert.equal(missing.isError, true, `${op} must record normalized ownership`);
		assert.match(textOf(missing), /No note/u);
	}
	const stored = assertStoredNoteLocations(child.sessionManager, childDirectory);
	assert.ok(stored.files >= 5, `file-tool and notes-tool touches: ${stored.files}`);
	assert.ok(stored.seeds >= 3, `fork and adoption seeds: ${stored.seeds}`);
	const resumed = await resumeFixture(t, child);
	const stillDeleted = await nativeCall(
		resumed,
		fauxToolCall("notes", { op: "read", path: "reference.md" }),
	);
	assert.equal(stillDeleted.isError, true);
	assert.match(textOf(stillDeleted), /No note/u);
	for (const path of ["write-alias.md", "append-alias.md"]) {
		const missing = await nativeCall(resumed, fauxToolCall("notes", { op: "read", path }));
		assert.equal(missing.isError, true, `resume must preserve ownership of ${path}`);
		assert.match(textOf(missing), /No note/u);
	}
});

await test("fork adoption reports a private copy left by failed source verification", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "selected.md", content: "selected" });
	const forkPoint = requireValue(parent.sessionManager.getLeafId());
	await notesCall(parent, { op: "write", path: "changing.md", content: "original reference" });
	const otherBranch = requireValue(parent.sessionManager.getLeafId());
	const child = await forkFixture(t, parent, { branch: forkPoint });
	const selected = await notesCall(child, { op: "read", path: "selected.md" });
	const directory = dirname(requireValue(/^File: ([^\n]+)/u.exec(selected)?.[1]));
	await child.session.navigateTree(otherBranch, { summarize: false });
	const source = join(parent.cwd, ".pi", "notes", "changing.md");
	const destination = join(directory, "changing.md");
	const stat = fsPromises.stat;
	let changed = false;
	const verification = t.mock.method(
		fsPromises,
		"stat",
		async (...args: Parameters<typeof stat>) => {
			if (!changed && args[0] === source && existsSync(destination)) {
				changed = true;
				writeFileSync(source, "source changed after the copy");
			}
			return stat(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		const result = await nativeCall(
			child,
			fauxToolCall("notes", { op: "append", path: "changing.md", content: "not appended" }),
		);
		assert.equal(result.isError, true);
		assert.match(
			textOf(result),
			/Private copy created.*verification failed.*Read the private copy/u,
		);
		assert.equal(readFileSync(destination, "utf8"), "original reference");
		assert.equal(readFileSync(source, "utf8"), "source changed after the copy");
	} finally {
		verification.mock.restore();
		syncBuiltinESMExports();
	}
	assert.match(
		await notesCall(child, { op: "read", path: "changing.md" }),
		/\noriginal reference$/u,
	);
	unlinkSync(destination);
	const deleted = await nativeCall(
		child,
		fauxToolCall("notes", { op: "read", path: "changing.md" }),
	);
	assert.equal(
		deleted.isError,
		true,
		"deleting a private copy must not restore its source reference",
	);
	assert.match(textOf(deleted), /No note/u);
	await notesCall(child, { op: "append", path: "changing.md", content: "private update" });
	assert.equal(readFileSync(destination, "utf8"), "private update\n");
	assert.equal(readFileSync(source, "utf8"), "source changed after the copy");
});

const noteRecoveryTools: ExtensionFactory = async (pi) => {
	await createCodemodeExtension()(pi);
	registerDump(pi);
};

await test("fork notes recover metadata-only nested writes through edited receipts and compaction", async (t) => {
	const h = await fixture(t, { extension: noteRecoveryTools, contextWindow: 128_000 });
	h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
	// The native per-call argument record omits bodies over 8 KiB.
	const call = fauxToolCall("codemode", {
		code: 'await tools.notes({op:"write", path:"metadata-only.md", content:"saved checkpoint ".repeat(1024)}); return "Saved";',
	});
	const result = await nativeCall(h, call);
	assert.equal(result.isError, false, textOf(result));
	const nested = requireValue(result.nestedCalls?.calls.find((entry) => entry.name === "notes"));
	assert.equal(nested.status, "ok");
	assert.equal(nested.arguments, undefined);
	assert.equal(
		readFileSync(join(h.cwd, ".pi", "notes", "metadata-only.md"), "utf8"),
		"saved checkpoint ".repeat(1024),
	);
	const receipt = requireValue(
		h.sessionManager
			.getBranch()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolCallId === call.id,
			),
	);
	h.sessionManager.appendContextEdit(receipt.id, {
		content: [{ type: "text", text: "Edited receipt without note content." }],
	});
	await nativeCall(h, fauxToolCall("dump", {}));
	const recovery = requireValue(posthorseBoundaries(h.sessionManager).at(-1)).summary;
	assert.match(recovery, /metadata-only\.md.*full content is not retained.*read this note now/u);
	assert.doesNotMatch(recovery, /latest full write is in the retained tail/u);
	const child = await forkFixture(t, h);
	const copy = await notesCall(child, { op: "read", path: "metadata-only.md" });
	assert.match(copy, /File: .*\/\.forks\//u);
	assert.ok(copy.endsWith("saved checkpoint ".repeat(1024)));
	h.sessionManager.appendContextEdit(receipt.id, null);
	const excluded = await forkFixture(t, h);
	const listing = await notesCall(excluded, { op: "list" });
	const directory = requireValue(/^Notes directory: ([^\n]+)/u.exec(listing)?.[1]);
	assert.equal(
		existsSync(join(directory, "metadata-only.md")),
		false,
		"an explicitly deleted causal receipt cannot seed a fork",
	);
});

await test("recovery clears a file-tool note written through a dot-segment alias", async (t) => {
	const h = await fixture(t, {
		fileTools: true,
		extension: noteRecoveryTools,
		contextWindow: 128_000,
	});
	const path = `${join(h.cwd, ".pi", "notes")}/./task.md`;
	const written = await nativeCall(h, fauxToolCall("write", { path, content: "checkpoint" }));
	assert.equal(written.isError, false, textOf(written));
	await notesCall(h, { op: "write", path: "task.md", content: "" });
	assert.equal(readFileSync(path, "utf8"), "");
	assert.equal(
		sessionNotesEvidence(
			h.sessionManager.getBranch(),
			h.sessionManager.getEntries(),
			h.sessionManager.buildSessionProjection().entries,
			{ retained: new Set(), span: undefined },
		).section(10_000),
		undefined,
		"a cleared note must not survive through a file-tool alias",
	);
	await nativeCall(h, fauxToolCall("dump", {}));
	const recovery = requireValue(posthorseBoundaries(h.sessionManager).at(-1)).summary;
	assert.doesNotMatch(recovery, /Active note \(written\): [^\n]*task\.md/u);
});

await test("fork recovery names a note it wrote in another scope by its path", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "task.md", content: "parent checkpoint" });
	const child = await forkFixture(t, parent, {
		fileTools: true,
		extension: noteRecoveryTools,
		contextWindow: 128_000,
	});
	// The fork owns a private task.md, so notes read task.md would not reach the project's note.
	assert.match(await notesCall(child, { op: "read", path: "task.md" }), /File: .*\/\.forks\//u);
	const shared = join(parent.cwd, ".pi", "notes", "task.md");
	const edited = await nativeCall(
		child,
		fauxToolCall("edit", {
			path: shared,
			oldText: "parent checkpoint",
			newText: "fork progress",
		}),
	);
	assert.equal(edited.isError, false, textOf(edited));
	await nativeCall(child, fauxToolCall("dump", {}));
	const recovery = requireValue(posthorseBoundaries(child.sessionManager).at(-1)).summary;
	const named = requireValue(
		/^Read (\S+) \(read on its path\) before continuing/mu.exec(recovery)?.[1],
	);
	assert.equal(realpathSync(named), realpathSync(shared));
	// Only the newest written note gets the closing instruction, so each line must name a readable target.
	await notesCall(child, { op: "write", path: "own.md", content: "fork checkpoint" });
	await nativeCall(child, fauxToolCall("dump", {}));
	const boundaries = posthorseBoundaries(child.sessionManager);
	assert.equal(boundaries.length, 2);
	const listed = requireValue(
		/^- Earlier note \(written\): (\S+) \[compacted in an earlier window at entry \S+; not in window — read on its path only if still relevant\]$/mu.exec(
			requireValue(boundaries.at(-1)).summary,
		)?.[1],
	);
	assert.equal(realpathSync(listed), realpathSync(shared));
});

await test("notes read accepts an absolute path only inside this session's own notes directory", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "sub/task.md", content: "project checkpoint" });
	const projectNotes = join(parent.cwd, ".pi", "notes");
	const aliasRoot = join(dirname(parent.cwd), "notes-alias");
	symlinkSync(projectNotes, aliasRoot, "dir");

	const expected = await notesCall(parent, { op: "read", path: "sub/task.md" });
	assert.equal(
		await notesCall(parent, { op: "read", path: join(projectNotes, "sub", "task.md") }),
		expected,
	);
	assert.equal(
		await notesCall(parent, {
			op: "read",
			path: join(aliasRoot, "sub", "task.md"),
			scope: "",
		}),
		expected,
	);
	assert.match(
		await notesCall(parent, { op: "read", path: join(projectNotes, "sub") }),
		/sub\/task\.md/u,
	);

	const missing = await nativeCall(
		parent,
		fauxToolCall("notes", { op: "read", path: join(projectNotes, "sub", "missing.md") }),
	);
	assert.equal(missing.isError, true);
	assert.match(textOf(missing), /No note at sub\/missing\.md\./u);

	const outsideFile = join(dirname(parent.cwd), "outside.md");
	writeFileSync(outsideFile, "outside");
	const managedFile = join(projectNotes, ".forks", "other", "notes", "secret.md");
	mkdirSync(dirname(managedFile), { recursive: true });
	writeFileSync(managedFile, "managed");
	symlinkSync(managedFile, join(projectNotes, "escape.md"));
	const escaped = await nativeCall(
		parent,
		fauxToolCall("notes", { op: "read", path: join(projectNotes, "escape.md") }),
	);
	assert.equal(escaped.isError, true);
	assert.match(textOf(escaped), /leaves its scope through a filesystem alias/u);
	unlinkSync(join(projectNotes, "escape.md"));
	rmSync(join(projectNotes, ".forks", "other"), { recursive: true, force: true });

	for (const rejected of [
		outsideFile,
		projectNotes,
		`${projectNotes}/`,
		join(projectNotes, "..", "outside.md"),
		`${projectNotes}/sub/../task.md`,
		join(projectNotes, ".forks", "other", "notes", "task.md"),
	]) {
		const result = await nativeCall(
			parent,
			fauxToolCall("notes", { op: "read", path: rejected }),
		);
		assert.equal(result.isError, true, rejected);
		assert.match(textOf(result), /Invalid note path/u);
	}
	const withScope = await nativeCall(
		parent,
		fauxToolCall("notes", {
			op: "read",
			scope: projectNotes,
			path: join(projectNotes, "sub", "task.md"),
		}),
	);
	assert.equal(withScope.isError, true);
	assert.match(textOf(withScope), /use a relative path/u);

	for (const op of ["write", "append"] as const) {
		const writeAttempt = await nativeCall(
			parent,
			fauxToolCall("notes", {
				op,
				path: join(projectNotes, "sub", "task.md"),
				content: "mutated",
			}),
		);
		assert.equal(writeAttempt.isError, true, op);
		assert.match(textOf(writeAttempt), /use a relative path/u);
	}

	assertStoredNoteLocations(parent.sessionManager);
	const recordedReads = parent.sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom" &&
			entry.customType === "posthorse-note-touch" &&
			"data" in entry &&
			Array.isArray(record(entry.data)["files"])
				? record(entry.data)["files"]
				: [],
		)
		.map(record)
		.filter((file) => file["kind"] === "read")
		.map((file) => file["path"]);
	assert.deepEqual(recordedReads, ["sub/task.md", "sub/task.md", "sub/task.md"]);

	const child = await forkFixture(t, parent);
	await notesCall(parent, { op: "write", path: "inherited/later.md", content: "later note" });
	assert.match(
		await notesCall(child, { op: "read", path: "inherited" }),
		/inherited\/later\.md/u,
	);
	await notesCall(child, { op: "write", path: "sub/task.md", content: "fork checkpoint" });
	const forkListing = await notesCall(child, { op: "list" });
	const forkNotes = requireValue(/^Notes directory: ([^\n]+)/u.exec(forkListing)?.[1]);
	assert.match(
		await notesCall(child, { op: "read", path: join(forkNotes, "sub", "task.md") }),
		/fork checkpoint$/u,
	);
	symlinkSync(outsideFile, join(forkNotes, "escape.md"));
	const forkEscaped = await nativeCall(
		child,
		fauxToolCall("notes", { op: "read", path: join(forkNotes, "escape.md") }),
	);
	assert.equal(forkEscaped.isError, true);
	assert.match(textOf(forkEscaped), /leaves its scope through a filesystem alias/u);
	unlinkSync(join(forkNotes, "escape.md"));
	const parentPathInFork = await nativeCall(
		child,
		fauxToolCall("notes", { op: "read", path: join(projectNotes, "sub", "task.md") }),
	);
	assert.equal(parentPathInFork.isError, true);
	assert.match(textOf(parentPathInFork), /use a relative path/u);
	assertStoredNoteLocations(child.sessionManager, forkNotes);
});

for (const mapping of ["symlink", "commondir"]) {
	await test(`notes writes follow an immediate ${mapping} replacement`, async (t) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "notes-repoint-")));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "checkout");
		const marker = join(cwd, ".git");
		mkdirSync(marker, { recursive: true });
		mkdirSync(join(cwd, ".pi"));
		function pointAt(name: string) {
			const checkout = join(root, name);
			const directory = join(checkout, ".pi", "notes");
			mkdirSync(directory, { recursive: true });
			const pending = join(root, "pending");
			if (mapping === "symlink") {
				symlinkSync(directory, pending, "dir");
				renameSync(pending, join(cwd, ".pi", "notes"));
			} else {
				mkdirSync(join(checkout, ".git"));
				writeFileSync(pending, join(checkout, ".git"));
				renameSync(pending, join(marker, "commondir"));
			}
			return join(directory, "task.md");
		}
		const first = pointAt("first");
		const h = await fixture(t, { cwd });
		const write = (content: string) => notesCall(h, { op: "write", path: "task.md", content });
		await write("before");
		const second = pointAt("second");
		await write("after");
		assert.equal(readFileSync(first, "utf8"), "before");
		assert.equal(readFileSync(second, "utf8"), "after");
	});
}

await test("rollover immediately after a project switch points at the recorded absolute note", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "notes-destination-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const a = join(root, "a");
	const b = join(root, "b");
	const c = join(root, "c");
	for (const project of [a, b, c]) {
		mkdirSync(join(project, ".pi", "notes"), { recursive: true });
		writeFileSync(join(project, ".pi", "notes", "task.md"), project);
	}
	let cwd = a;
	const h = await fixture(t, {
		cwd: a,
		keepRecentTokens: 0,
		extension(pi) {
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (query) => {
				assert.ok(isRecord(query));
				Reflect.set(query, "result", { cwd });
			});
		},
	});
	for (const destination of [b, c]) {
		const source = cwd;
		await notesCall(h, { op: "write", path: "task.md", content: source });
		if (destination === c) {
			cwd = a;
			await notesCall(h, { op: "list" });
		}
		const before = posthorseBoundaries(h.sessionManager).length;
		cwd = destination;
		h.faux.setResponses([fauxAssistantMessage("Ready."), fauxAssistantMessage("Done.")]);
		await h.session.prompt("p".repeat(345_000));
		assert.equal(posthorseBoundaries(h.sessionManager).length, before + 1);
		const boundary = requireValue(posthorseBoundaries(h.sessionManager).at(-1));
		assert.ok(
			boundary.summary.includes(
				`Read ${join(source, ".pi", "notes", "task.md")} (read on its path)`,
			),
			boundary.summary.slice(0, 1000),
		);
		assert.doesNotMatch(boundary.summary, /Read task\.md \(notes read/u);
	}
});

await test("native read ranges follow validated arguments and preserve JSON selections", async (t) => {
	const h = await fixture(t, { fileTools: true });
	writeFileSync(
		join(h.cwd, "lines.json"),
		JSON.stringify(
			Array.from({ length: 40 }, (_, i) => i),
			null,
			2,
		),
	);
	const json = "json" in createReadTool(h.cwd).parameters.properties;
	const variants = [
		{ offset: 20, limit: 2 },
		{ offset: "20", limit: "2" },
		{ offset: 20, limit: 2, json: null },
		...(json ? [{ offset: 20, limit: 2, json: {} }] : []),
	];
	for (const args of variants) {
		const call = fauxToolCall("read", { path: "lines.json", ...args });
		const receipt = await nativeCall(h, call);
		assert.equal(receipt.isError, false, textOf(receipt));
		const branch = h.sessionManager.getBranch();
		const start = branch.findLastIndex(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some(
					(part) => part.type === "toolCall" && part.id === call.id,
				),
		);
		assert.ok(start >= 0);
		const entries = branch.slice(start);
		const result = buildAutoRecovery(
			entries,
			h.sessionManager
				.buildSessionProjection()
				.entries.filter(({ sourceEntry }) =>
					entries.some(({ id }) => id === sourceEntry.id),
				),
			12_000,
			{ cwd: h.cwd, ownerQuestionRegistered: false },
		);
		assert.match(
			result.handoff,
			"json" in args && args.json !== null
				? /lines\.json \(read\)/u
				: /lines\.json \(read L20-21\)/u,
		);
	}
});

await test("a resumed session recovers the original absolute note before the first store access", async (t) => {
	const original = await fixture(t);
	await notesCall(original, { op: "write", path: "task.md", content: "Project A" });
	const resumed = await resumeFixture(t, original, { posthorse: false });
	const destination = join(dirname(original.cwd), "project-b");
	const notes = join(destination, ".pi", "notes");
	mkdirSync(notes, { recursive: true });
	writeFileSync(join(notes, "task.md"), "Project B");
	const store = createNotesStore({
		appendEntry: () => assert.fail("Recovery must not initialize a binding"),
		events: {
			emit(name, query) {
				assert.equal(name, "pi-change-working-dir:resolve-execution-cwd");
				assert.ok(isRecord(query));
				Reflect.set(query, "result", { cwd: destination });
			},
		},
	});
	const recovery = recoverNotes(resumed, store);
	const path = join(original.cwd, ".pi", "notes", "task.md");
	assert.equal(recovery.primaryNotePath, path);
	assert.ok(recovery.handoff.includes(`Read ${path} (read on its path)`), recovery.handoff);
	assert.doesNotMatch(recovery.handoff, /Read task\.md|notes read/u);
});

function recoverNotes(h: HostFixture, store: ReturnType<typeof createNotesStore>) {
	const manager = h.sessionManager;
	return buildAutoRecovery(
		manager.getBranch(),
		manager.buildSessionProjection().entries,
		12_000,
		{
			ownerQuestionRegistered: false,
			notes: store.recovery(h.session.extensionRunner.createContext()),
		},
	);
}

async function forkWithCheckpoint(t: TestContext, initialize = true) {
	const parent = await fixture(t, {
		seed(manager) {
			reset(manager, "Preserve the earlier checkpoint.");
		},
	});
	await notesCall(parent, { op: "write", path: "task.md", content: "parent progress" });
	const child = await forkFixture(t, parent, { posthorse: initialize });
	return { child, shared: join(parent.cwd, ".pi", "notes", "task.md") };
}

function assertInheritedReference(recovery: ReturnType<typeof recoverNotes>, shared: string) {
	assert.ok(
		recovery.handoff.includes(`Referenced note (read): ${shared} (another notes scope)`),
		recovery.handoff,
	);
	assert.ok(!recovery.handoff.includes(`Read ${shared} (`), recovery.handoff);
	assert.equal(recovery.primaryNotePath, undefined);
	assert.doesNotMatch(recovery.handoff, /Active note \(written\)|Read task\.md/u);
	assert.match(recovery.handoff, /Preserve the earlier checkpoint\./u);
}

for (const privateWrite of [false, true]) {
	await test(`resumed fork scopes notes before any store access (private write=${privateWrite})`, async (t) => {
		const { child, shared } = await forkWithCheckpoint(t);
		const binding = requireValue(bindingsOf(child.sessionManager.getEntries()).at(-1));
		assert.equal(binding.kind, "fork");
		const privatePath = join(scopeDirectory(binding), "task.md");
		assert.equal(readFileSync(privatePath, "utf8"), "parent progress");
		if (privateWrite) {
			await notesCall(child, { op: "write", path: "task.md", content: "private progress" });
		}
		const resumed = await resumeFixture(t, child, { posthorse: false });
		const store = createNotesStore({
			appendEntry: () => assert.fail("Recovery cannot initialize a fork"),
		});
		const recovery = recoverNotes(resumed, store);
		if (!privateWrite) {
			assertInheritedReference(recovery, shared);
			return;
		}
		assert.equal(recovery.primaryNotePath, privatePath);
		assert.ok(
			recovery.handoff.includes(`Active note (written): task.md (${privatePath})`),
			recovery.handoff,
		);
		assert.match(recovery.handoff, /Read task\.md \(notes read or read on its path\)/u);
		assert.ok(
			recovery.handoff.includes(`Referenced note (read): ${shared} (another notes scope)`),
		);
		assert.doesNotMatch(recovery.handoff, /Preserve the earlier checkpoint\./u);
	});
}

for (const target of ["uninitialized", "unavailable", "initialized"]) {
	await test(`fork recovery keeps inherited notes read-only with an ${target} destination`, async (t) => {
		const { child, shared } = await forkWithCheckpoint(t);
		const destination = join(dirname(child.cwd), "project-b");
		mkdirSync(join(destination, ".pi", "notes"), { recursive: true });
		writeFileSync(join(destination, ".pi", "notes", "task.md"), "unrelated");
		let reply: { cwd: string; error?: string } = { cwd: child.cwd };
		const store = createNotesStore({
			appendEntry: (type, data) => child.sessionManager.appendCustomEntry(type, data),
			events: {
				emit(_name, query) {
					assert.ok(isRecord(query));
					Reflect.set(query, "result", reply);
				},
			},
		});
		const ctx = child.session.extensionRunner.createContext();
		await store.get(ctx);
		reply =
			target === "unavailable"
				? { cwd: destination, error: "Worktree removed" }
				: { cwd: destination };
		if (target === "initialized") {
			await store.get(ctx);
		}
		const before = child.sessionManager.getEntries().length;
		assertInheritedReference(recoverNotes(child, store), shared);
		assert.equal(child.sessionManager.getEntries().length, before);
		if (target !== "initialized") {
			assert.equal(existsSync(join(destination, ".pi", "notes", ".forks")), false);
		}
	});
}

await test("a fork with only parent lineage does not claim a shared note or create a snapshot", async (t) => {
	const { child, shared } = await forkWithCheckpoint(t, false);
	const store = createNotesStore({
		appendEntry: () => assert.fail("Recovery cannot initialize a fork"),
	});
	assertInheritedReference(recoverNotes(child, store), shared);
	assert.equal(existsSync(join(dirname(shared), ".forks")), false);
});

await test("multi-root fork recovery keeps private writes at their recorded root across resume", async (t) => {
	const { child, shared } = await forkWithCheckpoint(t);
	await notesCall(child, { op: "write", path: "task.md", content: "private progress" });
	const manager = child.sessionManager;
	const binding = requireValue(bindingsOf(manager.getEntries()).at(-1));
	const privatePath = join(scopeDirectory(binding), "task.md");
	const destination = join(dirname(child.cwd), "project-b");
	mkdirSync(destination);
	const store = createNotesStore({
		appendEntry: (type, data) => manager.appendCustomEntry(type, data),
		events: {
			emit(_name, query) {
				assert.ok(isRecord(query));
				Reflect.set(query, "result", { cwd: destination });
			},
		},
	});
	const ctx = child.session.extensionRunner.createContext();
	for (const initialized of [false, true]) {
		if (initialized) {
			await store.get(ctx);
		}
		const away = recoverNotes(child, store);
		assert.equal(away.primaryNotePath, privatePath);
		assert.ok(away.handoff.includes(`Read ${privatePath} (read on its path)`), away.handoff);
		assert.ok(away.handoff.includes(`Referenced note (read): ${shared} (another notes scope)`));
	}
	const resumed = await resumeFixture(t, child, { posthorse: false });
	const fresh = createNotesStore({
		appendEntry: () => assert.fail("Recovery cannot initialize a fork"),
	});
	const home = recoverNotes(resumed, fresh);
	assert.equal(home.primaryNotePath, privatePath);
	assert.match(home.handoff, /Read task\.md \(notes read or read on its path\)/u);
});

await test("switching the notes store evicts initializing and ready sessions", async (t) => {
	const h = await fixture(t, { posthorse: false });
	const current = h.session.extensionRunner.createContext();
	const other = { ...current, sessionManager: SessionManager.inMemory(h.cwd) };
	// Keep these bindings memory-only so a lookup cannot restore an evicted one from disk.
	const appended: string[] = [];
	const store = createNotesStore({
		appendEntry: (type) => {
			appended.push(type);
		},
	});
	const pending = store.get(current);
	await store.get(other);
	await pending;
	const currentId = current.sessionManager.getSessionId();
	const otherId = other.sessionManager.getSessionId();
	assert.notEqual(currentId, otherId);
	assert.equal(store.recovery(other).binding?.owner.id, otherId);
	assert.equal(store.recovery(current).binding, undefined);
	assert.equal(appended.length, 1);
	await store.get(current);
	assert.equal(store.recovery(current).binding?.owner.id, currentId);
	assert.equal(store.recovery(other).binding, undefined);
	assert.equal(appended.length, 2);
});

await test("notes keep captured file effects when shutdown precedes the final receipt", async (t) => {
	async function shutdown(): Promise<void> {
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	}
	const h = await fixture(t, {
		fileTools: true,
		extension(pi) {
			pi.on("tool_result", async (event) => {
				if (event.toolName === "write") {
					await shutdown();
				}
			});
		},
	});
	const path = join(h.cwd, ".pi", "notes", "final.md");
	const result = await nativeCall(
		h,
		fauxToolCall("write", { path, content: "final checkpoint" }),
	);
	assert.equal(result.isError, false, textOf(result));
	assert.equal(readFileSync(path, "utf8"), "final checkpoint");
	const touched = h.sessionManager
		.getBranch()
		.some(
			(entry) =>
				entry.type === "custom" &&
				entry.customType === "posthorse-note-touch" &&
				JSON.stringify(entry.data).includes("final.md"),
		);
	assert.equal(touched, true, "shutdown must not discard the final file receipt's capture");
});

await test("fork notes associate late cancelled background effects with their launch branch", async (t) => {
	const started = Promise.withResolvers<null>();
	const release = Promise.withResolvers<null>();
	const recorded = Promise.withResolvers<null>();
	t.after(() => release.resolve(null));
	let signal: AbortSignal | undefined;
	const h = await fixture(t, {
		fileTools: true,
		contextWindow: 128_000,
		async extension(pi) {
			await noteRecoveryTools(pi);
			pi.on("tool_result", async (event, ctx) => {
				if (event.toolName !== "write") {
					return;
				}
				signal = ctx.signal;
				started.resolve(null);
				await release.promise;
			});
		},
		afterExtension(pi) {
			pi.on("tool_result", (event) => {
				if (event.toolName === "write") {
					recorded.resolve(null);
				}
			});
		},
	});
	if (!enableBackgroundCodemode(t, h)) {
		return;
	}
	h.faux.setResponses([fauxAssistantMessage("Seed branch.")]);
	await h.session.prompt("Start the task.");
	const branchPoint = requireValue(h.sessionManager.getLeafId());
	const path = join(h.cwd, ".pi", "notes", "late.md");
	const call = fauxToolCall("codemode", {
		code:
			'// @options: {"background": true}\n' +
			`await tools.write({path: ${JSON.stringify(path)}, content: "late checkpoint"}); return "done";`,
	});
	const receipt = await nativeCall(h, call);
	assert.equal(receipt.isError, false, textOf(receipt));
	await started.promise;
	assert.equal(readFileSync(path, "utf8"), "late checkpoint");
	const launchBranch = requireValue(h.sessionManager.getLeafId());
	assert.equal(
		(await h.session.navigateTree(branchPoint, { summarize: false })).cancelled,
		false,
	);
	assert.equal(signal?.aborted, true);
	release.resolve(null);
	await recorded.promise;
	assert.equal(
		h.sessionManager
			.getEntries()
			.some(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "codemode-background",
			),
		false,
	);
	await nativeCall(h, fauxToolCall("dump", {}));
	assert.doesNotMatch(
		requireValue(posthorseBoundaries(h.sessionManager).at(-1)).summary,
		/late\.md/u,
	);
	assert.equal(
		(await h.session.navigateTree(launchBranch, { summarize: false })).cancelled,
		false,
	);
	await nativeCall(h, fauxToolCall("dump", {}));
	const recovery = requireValue(posthorseBoundaries(h.sessionManager).at(-1)).summary;
	assert.match(recovery, /late\.md.*full content is not retained.*read this note now/u);
	const launchReceipt = requireValue(
		h.sessionManager
			.getBranch()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolCallId === call.id,
			),
	);
	h.sessionManager.appendContextEdit(launchReceipt.id, null);
	await nativeCall(h, fauxToolCall("dump", {}));
	assert.doesNotMatch(
		requireValue(posthorseBoundaries(h.sessionManager).at(-1)).summary,
		/late\.md/u,
	);
});

function noteTouchEntries(manager: SessionManager): Array<Record<string, unknown>> {
	return manager.getBranch().flatMap((entry) => {
		if (
			entry.type !== "custom" ||
			entry.customType !== "posthorse-note-touch" ||
			!("data" in entry)
		) {
			return [];
		}
		const files = record(entry.data)["files"];
		return Array.isArray(files) ? files.map(record) : [];
	});
}

await test("native file paths, journal targets and private adoptions agree with the loaded Pi", async (t) => {
	const parent = await fixture(t, { fileTools: true });
	const raw = "@.pi/notes/new\u00a0file.md";
	const write = fauxToolCall("write", { path: raw, content: "written" });
	const written = await nativeCall(parent, write);
	assert.equal(written.isError, false, textOf(written));
	// Let Pi's actual write decide which spelling the journal and private copies must follow.
	const literal = existsSync(join(parent.cwd, raw));
	const target = join(parent.cwd, literal ? raw : ".pi/notes/new file.md");
	assert.equal(readFileSync(target, "utf8"), "written");
	assert.equal(await hostPathMode(parent.cwd), literal ? "literal" : "legacy");
	unlinkSync(target);
	assert.deepEqual(
		noteTouchEntries(parent.sessionManager).map((file) => file["path"]),
		literal ? [] : ["new file.md"],
	);
	assert.equal(
		fileTargets(parent.sessionManager.getBranch()).get(write.id),
		literal ? target : undefined,
	);

	await notesCall(parent, { op: "write", path: "initial.md", content: "initial" });
	const child = await forkFixture(t, parent, { fileTools: true });
	const listing = await notesCall(child, { op: "list" });
	const directory = requireValue(/^Notes directory: ([^\n]+)/u.exec(listing)?.[1]);
	const exact = "parent\u3000plan.md";
	const plain = "parent plan.md";
	for (const path of [exact, plain, "only alternate.md"]) {
		await notesCall(parent, { op: "write", path, content: "source" });
	}
	for (const [requested, expected] of [
		[exact, literal ? exact : plain],
		["only\u00a0alternate.md", "only alternate.md"],
	] as const) {
		const path = join(directory, requested);
		const edit = await nativeCall(
			child,
			fauxToolCall("edit", { path, oldText: "source", newText: "private" }),
		);
		assert.equal(edit.isError, false, textOf(edit));
		assert.equal(readFileSync(join(directory, expected), "utf8"), "private");
		assert.equal(readFileSync(join(parent.cwd, ".pi", "notes", expected), "utf8"), "source");
		const read = await nativeCall(child, fauxToolCall("read", { path }));
		assert.equal(textOf(read), "private");
		assert.deepEqual(
			noteTouchEntries(child.sessionManager)
				.slice(-3)
				.map((file) => [file["path"], file["kind"]]),
			[
				[expected, "adopt"],
				[expected, "write"],
				[expected, "read"],
			],
		);
	}
	assert.equal(existsSync(join(directory, literal ? plain : exact)), false);
	await notesCall(parent, { op: "write", path: "later.md", content: "source" });
	const privatePath = join(directory, "later.md");
	const prefixed = `@${relative(child.cwd, privatePath)}`;
	const outside = join(child.cwd, prefixed);
	mkdirSync(dirname(outside), { recursive: true });
	writeFileSync(outside, "source");
	const edit = await nativeCall(
		child,
		fauxToolCall("edit", { path: prefixed, oldText: "source", newText: "edited" }),
	);
	assert.equal(edit.isError, false, textOf(edit));
	assert.equal(readFileSync(outside, "utf8"), literal ? "edited" : "source");
	assert.equal(existsSync(privatePath), !literal);
	assert.deepEqual(
		noteTouchEntries(child.sessionManager)
			.filter((file) => file["path"] === "later.md")
			.map((file) => file["kind"]),
		literal ? [] : ["adopt", "write"],
	);
});

await test("note guards resolve relative paths against active change_dir execution cwd, fall back to ctx.cwd, and surface removed-cwd errors", async (t) => {
	const repo = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-cwd-notes-")));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	runFixtureGit(["init", "-q"], { cwd: repo });
	const startupCwd = join(repo, "packages", "app");
	mkdirSync(startupCwd, { recursive: true });

	const parent = await fixture(t, { cwd: startupCwd });
	await notesCall(parent, { op: "write", path: "initial.md", content: "parent initial" });

	let activeReply: { readonly cwd: string; readonly error?: string } | undefined;
	const childSessionManagers = new Set<unknown>();
	let observedRequests = 0;
	const child = await forkFixture(t, parent, {
		afterExtension(pi) {
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
				if (!isRecord(value) || !("sessionManager" in value)) {
					return;
				}
				assert.equal("sessionFile" in value, false);
				assert.equal(value["cwd"], startupCwd);
				if (!childSessionManagers.has(value["sessionManager"])) {
					return;
				}
				observedRequests++;
				if (activeReply !== undefined) {
					Reflect.set(value, "result", activeReply);
				}
			});
			pi.registerTool({
				name: "replace_text",
				label: "Replace text",
				description: "Test editor resolving relative paths against active execution cwd.",
				parameters: {
					type: "object",
					properties: {
						files: {
							type: "array",
							items: {
								type: "object",
								properties: {
									path: { type: "string" },
									oldText: { type: "string" },
									newText: { type: "string" },
								},
								required: ["path", "oldText", "newText"],
							},
						},
					},
					required: ["files"],
				},
				async execute(_id, rawParams, _signal, _onUpdate, ctx) {
					const baseCwd = activeReply?.cwd ?? ctx.cwd;
					const params = record(rawParams);
					const items = Array.isArray(params["files"]) ? params["files"].map(record) : [];
					const modifiedFiles: string[] = [];
					for (const item of items) {
						const inputPath = stringValue(item["path"]);
						const target = inputPath.startsWith("/")
							? inputPath
							: join(baseCwd, inputPath);
						const before = readFileSync(target, "utf8");
						const next = before.replace(
							stringValue(item["oldText"]),
							stringValue(item["newText"]),
						);
						writeFileSync(target, next);
						modifiedFiles.push(target);
					}
					return {
						content: [{ type: "text", text: "Replaced text." }],
						details: { modifiedFiles, files: [] },
					};
				},
			});
		},
	});
	childSessionManagers.add(child.sessionManager);
	child.session.setActiveToolsByName([...child.session.getActiveToolNames(), "replace_text"]);

	await notesCall(child, { op: "write", path: "seed.md", content: "initial seed" });
	const forkListing = await notesCall(child, { op: "list" });
	const forkNotes = requireValue(/^Notes directory: ([^\n]+)/u.exec(forkListing)?.[1]);
	// Parent writes a new note after child's fork snapshot so it is unmaterialized ("inherited") in child.
	await notesCall(parent, { op: "write", path: "plan.md", content: "parent plan" });
	assert.equal(existsSync(join(forkNotes, "plan.md")), false);

	// 1. Without a directory-owner reply, relative paths fall back to startup ctx.cwd.
	const fallbackResult = await nativeCall(
		child,
		fauxToolCall("replace_text", {
			files: [
				{
					path: relative(startupCwd, join(forkNotes, "seed.md")),
					oldText: "initial seed",
					newText: "fallback seed",
				},
			],
		}),
	);
	assert.equal(fallbackResult.isError, false, textOf(fallbackResult));
	assert.equal(readFileSync(join(forkNotes, "seed.md"), "utf8"), "fallback seed");
	assert.ok(observedRequests >= 1);

	// 2. With active change_dir set to repo root, relative paths adopt & record against repo root, not stale startupCwd.
	activeReply = { cwd: repo };
	const adoptAndEdit = await nativeCall(
		child,
		fauxToolCall("replace_text", {
			files: [
				{
					path: relative(repo, join(forkNotes, "plan.md")),
					oldText: "parent plan",
					newText: "fork plan",
				},
			],
		}),
	);
	assert.equal(adoptAndEdit.isError, false, textOf(adoptAndEdit));
	assert.equal(readFileSync(join(forkNotes, "plan.md"), "utf8"), "fork plan");
	assert.equal(readFileSync(join(repo, ".pi", "notes", "plan.md"), "utf8"), "parent plan");
	const planTouches = noteTouchEntries(child.sessionManager)
		.filter((file) => file["path"] === "plan.md")
		.map((file) => file["kind"]);
	assert.deepEqual(planTouches, ["adopt", "write"]);

	// 3. When the active change_dir directory was removed, resolving relative paths surfaces result.error.
	const removedCwd = join(repo, "deleted-worktree");
	const removedError = `Working directory is no longer available: ${removedCwd}`;
	activeReply = { cwd: removedCwd, error: removedError };
	const touchCountBeforeError = noteTouchEntries(child.sessionManager).length;
	const failedRelative = await nativeCall(
		child,
		fauxToolCall("replace_text", {
			files: [
				{
					path: relative(repo, join(forkNotes, "plan.md")),
					oldText: "fork plan",
					newText: "should not write",
				},
			],
		}),
	);
	assert.equal(failedRelative.isError, true);
	assert.match(textOf(failedRelative), /Working directory is no longer available:/u);
	assert.equal(readFileSync(join(forkNotes, "plan.md"), "utf8"), "fork plan");
	assert.equal(noteTouchEntries(child.sessionManager).length, touchCountBeforeError);

	// Already-absolute note paths do not depend on resolving relative paths against the removed cwd.
	const absoluteEdit = await nativeCall(
		child,
		fauxToolCall("replace_text", {
			files: [
				{
					path: join(forkNotes, "plan.md"),
					oldText: "fork plan",
					newText: "absolute fork plan",
				},
			],
		}),
	);
	assert.equal(absoluteEdit.isError, false, textOf(absoluteEdit));
	assert.equal(readFileSync(join(forkNotes, "plan.md"), "utf8"), "absolute fork plan");
});
