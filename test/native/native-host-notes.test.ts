import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import {
	AgentSessionRuntime,
	createAgentSessionFromServices,
	createAgentSessionServices,
	createCodemodeExtension,
	SessionManager,
	type AgentSessionServices,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import { fileTargets, hostPathMode } from "../../src/core-tool-paths.ts";
import { touchRecords } from "../../src/note-scopes.ts";
import { ISOLATED_LOADER_FLAGS, record, requireValue, stringValue } from "../harness.ts";
import { retainSession, runFixtureGit } from "../fixture-files.ts";
import { forkFixture, resumeFixture, textOf, type HostFixture } from "../host-helpers.ts";
import {
	assertStoredNoteLocations,
	fixture,
	nativeCall,
	noteDirPath,
	noteFilePath,
	notesCall,
	stubExecutionCwd,
	withTempDir,
	type ExecutionCwdReply,
} from "./native-host-helpers.ts";

function touchedNoteFiles(manager: SessionManager) {
	return touchRecords(manager.getBranch()).flatMap((touch) => touch.files);
}

await test("fork notes reference and adopt a restored source when hard links are denied", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "task.md", content: "parent checkpoint" });
	const source = join(parent.cwd, ".pi", "notes", "task.md");
	unlinkSync(source);
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("hard link denied"), { code: "EACCES" });
	});
	syncBuiltinESMExports();
	t.after(() => {
		links.mock.restore();
		syncBuiltinESMExports();
	});
	const child = await forkFixture(t, parent);
	const missing = await nativeCall(child, fauxToolCall("notes", { op: "read", path: "task.md" }));
	assert.equal(missing.isError, true);
	assert.match(textOf(missing), /No note at task\.md/u);
	writeFileSync(source, "restored checkpoint");
	assert.match(
		await notesCall(child, { op: "read", path: "task.md" }),
		/^Read-only live reference:.*\nrestored checkpoint$/u,
	);
	assert.match(await notesCall(child, { op: "list" }), /task\.md/u);
	await notesCall(child, { op: "append", path: "task.md", content: "child progress" });
	assert.match(
		await notesCall(child, { op: "read", path: "task.md" }),
		/\/\.forks\/[^/]+\/notes\/task\.md\nrestored checkpoint\nchild progress\n$/u,
	);
	assert.match(await notesCall(child, { op: "search", query: "child progress" }), /task\.md/u);
	assert.deepEqual(
		links.mock.calls.map(({ arguments: [, path] }) => basename(String(path))).sort(),
		["manifest.json", "task.md"],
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
	await withTempDir(t, "posthorse-note-worktrees-", async (root) => {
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
		const childPath = noteFilePath(inherited);
		assert.ok(childPath.startsWith(`${child.cwd}/.pi/notes/.forks/`));
		assert.ok(inherited.endsWith("shared checkpoint"));
		assert.equal(
			existsSync(worktree),
			false,
			"source lookup must not recreate the deleted cwd",
		);
		await notesCall(child, { op: "write", path: "task.md", content: "private checkpoint" });
		const childId = child.sessionManager.getSessionId();
		const grandchild = await interactiveFork(
			child,
			requireValue(child.sessionManager.getLeafId()),
		);
		writeFileSync(childPath, "parent advanced after the fork");
		const privateRead = await notesCall(grandchild, { op: "read", path: "task.md" });
		assert.ok(privateRead.endsWith("private checkpoint"));
		assert.ok(privateRead.includes(grandchild.sessionManager.getSessionId()));
		assert.notEqual(grandchild.sessionManager.getSessionId(), childId);
		assert.equal(
			readFileSync(join(main, ".pi", "notes", "task.md"), "utf8"),
			"shared checkpoint",
		);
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
		assert.ok(assertStoredNoteLocations(child.sessionManager, dirname(childPath)).seeds > 0);
		assert.ok(
			assertStoredNoteLocations(grandchild.sessionManager, dirname(noteFilePath(privateRead)))
				.seeds > 0,
		);
	});
});

await test("fork notes snapshot the selected branch without sharing its writable checkpoint", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "task.md", content: "parent checkpoint" });
	const source = requireValue(parent.sessionManager.getSessionFile());
	const parentNote = join(parent.cwd, ".pi", "notes", "task.md");
	utimesSync(parentNote, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
	writeFileSync(join(parent.cwd, ".pi", "notes", "untouched.md"), "not part of the branch");
	const child = await forkFixture(t, parent, { sourceFile: source });
	const childPath = noteFilePath(await notesCall(child, { op: "read", path: "task.md" }));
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
			assert.doesNotMatch(available, /Ancestor note references unavailable/u);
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

await test("readOnly forked subagents read parent notes without materializing a .forks snapshot", async (t) => {
	const parent = await fixture(t);
	await notesCall(parent, { op: "write", path: "shared.md", content: "parent note body" });
	const readOnlyChild = await fixture(t, {
		cwd: parent.cwd,
		manager: (cwd, directory) => {
			const childDir = join(directory, "agent-runs", "owner-1", "run-1");
			mkdirSync(childDir, { recursive: true });
			const manager = SessionManager.forkFrom(
				requireValue(parent.sessionManager.getSessionFile()),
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
	assert.match(await notesCall(readOnlyChild, { op: "list" }), /shared\.md/u);
	assert.match(
		await notesCall(readOnlyChild, { op: "read", path: "shared.md" }),
		/parent note body/u,
	);
	assert.equal(
		existsSync(join(parent.cwd, ".pi", "notes", ".forks")),
		false,
		"readOnly fork child must not materialize a .pi/notes/.forks copy on disk",
	);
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

	await notesCall(resumed, { op: "write", path: "local.md", content: "child local note" });
	renameSync(parentFile, `${parentFile}.saved`);
	try {
		symlinkSync(parentFile, parentFile);
		for (const op of ["list", "search"] as const) {
			const available = await notesCall(resumed, { op, query: "child local note" });
			assert.match(available, /local\.md/u);
			assert.match(available, /Ancestor note references unavailable: .*ELOOP/u);
		}
	} finally {
		renameSync(`${parentFile}.saved`, parentFile);
	}
});

await test("fork notes keep ownership across tree navigation, adoption, deletion, and resume", async (t) => {
	const parent = await fixture(t, { fileTools: true });
	await notesCall(parent, { op: "write", path: "selected.md", content: "selected checkpoint" });
	const forkPoint = requireValue(parent.sessionManager.getLeafId());
	await notesCall(parent, { op: "write", path: "reference.md", content: "original reference" });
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
	const childDirectory = dirname(noteFilePath(selected));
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
	await notesCall(parent, { op: "write", path: "reference.md", content: "current reference" });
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
	for (const path of ["reference.md", "write-alias.md", "append-alias.md"]) {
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
	const directory = dirname(
		noteFilePath(await notesCall(child, { op: "read", path: "selected.md" })),
	);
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
	assert.deepEqual(
		touchedNoteFiles(parent.sessionManager)
			.filter((file) => file.kind === "read")
			.map((file) => file.path),
		["sub/task.md", "sub/task.md", "sub/task.md"],
	);

	const child = await forkFixture(t, parent);
	await notesCall(parent, { op: "write", path: "inherited/later.md", content: "later note" });
	assert.match(
		await notesCall(child, { op: "read", path: "inherited" }),
		/inherited\/later\.md/u,
	);
	await notesCall(child, { op: "write", path: "sub/task.md", content: "fork checkpoint" });
	const forkNotes = noteDirPath(await notesCall(child, { op: "list" }));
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

for (const mapping of ["symlink", "commondir"] as const) {
	await test(`notes writes follow an immediate ${mapping} replacement`, async (t) => {
		await withTempDir(t, "notes-repoint-", async (root) => {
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
			const write = (content: string) =>
				notesCall(h, { op: "write", path: "task.md", content });
			await write("before");
			const second = pointAt("second");
			await write("after");
			assert.equal(readFileSync(first, "utf8"), "before");
			assert.equal(readFileSync(second, "utf8"), "after");
		});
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
		touchedNoteFiles(parent.sessionManager).map((file) => file.path),
		literal ? [] : ["new file.md"],
	);
	assert.equal(
		fileTargets(parent.sessionManager.getBranch()).get(write.id),
		literal ? target : undefined,
	);

	await notesCall(parent, { op: "write", path: "initial.md", content: "initial" });
	const child = await forkFixture(t, parent, { fileTools: true });
	const directory = noteDirPath(await notesCall(child, { op: "list" }));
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
			touchedNoteFiles(child.sessionManager)
				.slice(-3)
				.map((file) => [file.path, file.kind]),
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
		touchedNoteFiles(child.sessionManager)
			.filter((file) => file.path === "later.md")
			.map((file) => file.kind),
		literal ? [] : ["adopt", "write"],
	);
});

await test("note guards resolve relative paths against active change_dir execution cwd, fall back to ctx.cwd, and surface removed-cwd errors", async (t) => {
	await withTempDir(t, "posthorse-cwd-notes-", async (repo) => {
		runFixtureGit(["init", "-q"], { cwd: repo });
		const startupCwd = join(repo, "packages", "app");
		mkdirSync(startupCwd, { recursive: true });
		const parent = await fixture(t, { cwd: startupCwd });
		await notesCall(parent, { op: "write", path: "initial.md", content: "parent initial" });

		let activeReply: ExecutionCwdReply | undefined;
		const childSessionManagers = new Set<unknown>();
		let observedRequests = 0;
		const child = await forkFixture(t, parent, {
			afterExtension(pi) {
				stubExecutionCwd(pi, (query) => {
					if (!("sessionManager" in query)) {
						return;
					}
					assert.equal("sessionFile" in query, false);
					assert.equal(query["cwd"], startupCwd);
					if (!childSessionManagers.has(query["sessionManager"])) {
						return;
					}
					observedRequests++;
					return activeReply;
				});
				pi.registerTool({
					name: "replace_text",
					label: "Replace text",
					description:
						"Test editor resolving relative paths against active execution cwd.",
					parameters: {
						type: "object",
						properties: { files: { type: "array" } },
						required: ["files"],
					},
					async execute(_id, rawParams, _signal, _onUpdate, ctx) {
						const baseCwd = activeReply?.cwd ?? ctx.cwd;
						const params = record(rawParams);
						const items = Array.isArray(params["files"])
							? params["files"].map(record)
							: [];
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
		const forkNotes = noteDirPath(await notesCall(child, { op: "list" }));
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

		// 2. With active change_dir set to repo root, relative paths adopt & record against repo root.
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
		assert.deepEqual(
			touchedNoteFiles(child.sessionManager)
				.filter((file) => file.path === "plan.md")
				.map((file) => file.kind),
			["adopt", "write"],
		);

		// 3. When the active change_dir directory was removed, resolving relative paths surfaces result.error.
		const removedCwd = join(repo, "deleted-worktree");
		activeReply = {
			cwd: removedCwd,
			error: `Working directory is no longer available: ${removedCwd}`,
		};
		const touchCountBeforeError = touchedNoteFiles(child.sessionManager).length;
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
		assert.equal(touchedNoteFiles(child.sessionManager).length, touchCountBeforeError);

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
});
