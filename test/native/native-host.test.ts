import { sdkEntry } from "../pi-loader.ts";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs, {
	existsSync,
	statSync,
	symlinkSync,
	utimesSync,
	unlinkSync,
	mkdirSync,
	mkdtempDisposableSync,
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
import { fileURLToPath } from "node:url";
import {
	AgentSessionRuntime,
	createAgentSessionFromServices,
	createAgentSessionServices,
	createCodemodeExtension,
	createReadTool,
	createToolSearchExtension,
	discoverAndLoadExtensions,
	estimateTokens,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	wrapRegisteredTools,
	type AgentSessionServices,
	type BeforeAgentStartEvent,
	type ContextWithSystemEvent,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import * as PiAi from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	InMemoryCredentialStore,
	renderSystemMessageUpdate,
	resolveTranscript,
	type AssistantMessage,
	type FauxResponseFactory,
	type FauxResponseStep,
	type JsonValue,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import { ISOLATED_LOADER_FLAGS, record, requireValue, stringValue } from "../harness.ts";
import { freshPayloadChars, policySnapshot } from "../../src/budget.ts";
import { isRecord, MAX_HANDOFF_CHARS, posthorseDetails } from "../../src/contracts.ts";
import {
	disposeModelRuntime,
	enableBackgroundCodemode,
	FIXTURE_PNG,
	forkFixture,
	hostFixture,
	isolateAgentDir,
	isolateNativeEnvironment,
	lastToolResult,
	messageEntry,
	posthorseBoundaries,
	registerDump,
	reminderEntries,
	reopenedMessages,
	requireForkCapability,
	resumeFixture,
	rewriteSessionJsonl,
	textOf,
	toolResults,
	toolTurn,
	type HostFixture,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { fixtureDisplay, fixtureResult } from "../results.ts";
import type { HistoryParams } from "../../src/history.ts";
import type { NotesParams } from "../../src/notes.ts";
import { createNotesStore } from "../../src/note-store.ts";
import { fileTargets, hostPathMode } from "../../src/core-tool-paths.ts";
import { bindingsOf, scopeDirectory, touchRecords } from "../../src/note-scopes.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { retainSession, runFixtureGit } from "../fixture-files.ts";

const environment = isolateNativeEnvironment();
// Serial top-level tests can outlive a root test hook. Unwind before the base fixture environment.
process.prependOnceListener("exit", () => environment.dispose());

const fixture = hostFixture;
const nextCursor = (text: string) =>
	text.match(
		/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
	)?.[1];

function reset(manager: SessionManager, handoff: string) {
	return manager.appendCompaction(handoff, null, 100, { posthorse: 1 });
}

async function nativeCall(h: HostFixture, call: ToolCall): Promise<ToolResultMessage> {
	h.faux.setResponses([toolTurn(call), fauxAssistantMessage("Note operation complete.")]);
	await h.session.prompt("Use the requested notes operation.");
	return lastToolResult(h.sessionManager, { toolCallId: call.id });
}
async function notesCall(h: HostFixture, params: NotesParams): Promise<string> {
	const result = await nativeCall(h, fauxToolCall("notes", params));
	assert.equal(result.isError, false, textOf(result));
	return textOf(result);
}
/**
 * Reads what a session stored on disk. Every note record it wrote names a notes location by
 * root, scope and path, and never holds the binding that owns that location.
 */
function assertStoredNoteLocations(
	manager: SessionManager,
	notesDirectory?: string,
): { readonly files: number; readonly seeds: number } {
	const own = readFileSync(requireValue(manager.getSessionFile()), "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => record(JSON.parse(line)))
		.filter(
			(entry) =>
				entry.type === "custom" &&
				isRecord(entry.data) &&
				isRecord(entry.data.owner) &&
				entry.data.owner.id === manager.getSessionId(),
		);
	const stored = (type: string) =>
		own.filter((entry) => entry.customType === type).map((entry) => record(entry.data));
	const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
	const files = stored("posthorse-note-touch").flatMap((touch) => list(touch.files));
	const bindings = stored("posthorse-notes-scope");
	if (notesDirectory !== undefined) {
		bindings.push(
			record(
				JSON.parse(readFileSync(join(dirname(notesDirectory), "manifest.json"), "utf8")),
			),
		);
	}
	const seeds = [
		...bindings.flatMap((binding) => list(binding.seeds)),
		...files.flatMap((file) => (file.seed === undefined ? [] : [record(file.seed)])),
	];
	for (const file of files) {
		const { seed: _seed, ...location } = file;
		assert.deepEqual(Object.keys(location).sort(), ["kind", "path", "root", "scope"]);
	}
	for (const seed of seeds) {
		assert.deepEqual(Object.keys(record(seed.source)).sort(), ["path", "root", "scope"]);
		assert.deepEqual(Object.keys(record(seed.lineage)).sort(), ["path", "root", "scope"]);
	}
	return { files: files.length, seeds: seeds.length };
}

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
	const listedScope = stringValue(record(JSON.parse(selectorJson)).scope);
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
			Array.isArray(record(entry.data).files)
				? record(entry.data).files
				: [],
		)
		.map(record)
		.filter((file) => file.kind === "read")
		.map((file) => file.path);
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

await test("shutdown before tool_execution_end preserves a pending new_context", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			pi.on("tool_result", async (event) => {
				if (event.toolName === "new_context") {
					await h.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
				}
			});
		},
	});
	const handoff = "Resume at the final receipt.";
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff })),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Save the handoff.");
	assert.deepEqual(
		posthorseBoundaries(h.sessionManager).map((entry) => entry.summary),
		[handoff],
	);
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

for (const earlyRequest of [true, false]) {
	await test(`background composition binds a reset only to its active foreground call (early=${earlyRequest})`, async (t) => {
		const started = Promise.withResolvers<null>();
		const released = Promise.withResolvers<null>();
		const requested = Promise.withResolvers<boolean>();
		t.after(() => released.resolve(null));
		const h = await fixture(t, {
			enabled: false,
			async extension(pi) {
				await createCodemodeExtension()(pi);
				pi.registerTool({
					name: "hold",
					label: "Hold",
					description: "Wait for the foreground reset in this lifecycle test.",
					parameters: { type: "object", properties: {} },
					async execute() {
						started.resolve(null);
						await released.promise;
						return { content: [{ type: "text", text: "Released." }], details: {} };
					},
				});
				pi.on("tool_result", async (event) => {
					if (event.toolName === "codemode") {
						await started.promise;
					}
				});
			},
			afterExtension(pi) {
				pi.on("tool_execution_end", (event) => {
					if (event.toolName === "new_context" && event.parentToolCallId !== undefined) {
						requested.resolve(event.isError);
					}
				});
			},
		});
		if (!enableBackgroundCodemode(t, h)) {
			return;
		}
		const launch = await nativeCall(
			h,
			fauxToolCall("codemode", {
				code: [
					'// @options: {"background": true}',
					...(earlyRequest
						? ['await tools.new_context({handoff:"EARLY_REQUEST"});']
						: []),
					"await tools.hold({});",
					...(!earlyRequest
						? ['await tools.new_context({handoff:"LATE_REQUEST"});']
						: []),
				].join("\n"),
			}),
		);
		assert.equal(launch.isError, false);
		await started.promise;
		assert.equal(posthorseBoundaries(h.sessionManager).length, earlyRequest ? 1 : 0);
		const direct = await nativeCall(h, fauxToolCall("new_context", { handoff: "FOREGROUND" }));
		assert.equal(direct.isError, false);
		assert.equal(posthorseBoundaries(h.sessionManager).length, earlyRequest ? 2 : 1);
		assert.equal(
			requireValue(posthorseBoundaries(h.sessionManager).at(-1)).summary,
			"FOREGROUND",
		);
		released.resolve(null);
		assert.equal(await requested.promise, !earlyRequest);
		await h.session.waitForIdle();
		assert.equal(posthorseBoundaries(h.sessionManager).length, earlyRequest ? 2 : 1);
	});
}

async function loadedHistory(t: TestContext) {
	t.diagnostic(`native history SDK: ${sdkEntry}`);
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const { path: cwd } = cleanup.use(mkdtempDisposableSync(join(tmpdir(), "posthorse-history-")));
	const evidence = process.env.PI_COMPAT_EVIDENCE_DIR;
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
		for (const probe of probes) {
			probe.mock.resetCalls();
		}
		const result = fixtureResult(
			await requireValue(tools.find((tool) => tool.name === name)).execute("page", params),
		);
		const counts = probes.map((probe) => probe.mock.callCount());
		const unknown = usage === undefined || usage.tokens === null;
		actual.push(counts);
		expected.push([Number(unknown), Number(unknown), 1, Number(usage !== undefined)]);
		t.diagnostic(
			`${name} tokens=${String(usage?.tokens)} active/all/usage/policy=${counts.join("/")}`,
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
		if (isRecord(value) && value.historyProjectionProbe === true) {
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
			entry.id === id
				? {
						...entry,
						message: {
							...record(entry.message),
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
			if (isRecord(value) && value.archivePayload === "unselected") {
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
		!(isRecord(sdk) && typeof sdk.readJournalImageBlob === "function")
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

for (const { callEdit, callNamespace } of [
	{ callEdit: "visible", callNamespace: "survey" },
	{ callEdit: "omitted", callNamespace: "survey" },
	{ callEdit: "replaced", callNamespace: "survey" },
	{ callEdit: "no call namespace" },
]) {
	await test(`automatic rollover keeps namespaced ask_question as evidence, not owner input (${callEdit} call)`, async (t) => {
		const { session, faux, sessionManager } = await fixture(t, {
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: "Earlier survey setup",
					timestamp: Date.now(),
				});
				manager.appendMessage(fauxAssistantMessage("Ready to inspect only."));
			},
			extension(pi) {
				if (callEdit === "omitted" || callEdit === "replaced") {
					pi.on("turn_end", (event, ctx) => {
						if (
							!event.toolResults.some((result) => result.toolName === "ask_question")
						) {
							return;
						}
						assert.ok(ctx.sessionManager instanceof SessionManager);
						ctx.sessionManager.appendContextEdit(
							event.messageEntryId,
							callEdit === "omitted"
								? null
								: {
										content: [{ type: "text", text: "Edited assistant call." }],
									},
						);
					});
				}
				pi.registerTool({
					name: "ask_question",
					namespace: { name: "survey" },
					label: "Survey",
					description: "Query an external survey",
					parameters: { type: "object", properties: {} },
					async execute() {
						return {
							content: [{ type: "text", text: "SURVEY_OUTPUT: deployment approved" }],
							details: {
								questions: [{ id: "q", question: "Deploy?" }],
								answers: [{ id: "q", question: "Deploy?", answer: "Yes" }],
								cancelled: false,
								timedOut: false,
							},
						};
					},
				});
				registerDump(pi);
			},
		});
		let nextRequest: string | undefined;
		faux.setResponses([
			toolTurn(
				{
					...fauxToolCall("ask_question", {}),
					...(callNamespace !== undefined && callNamespace !== ""
						? { namespace: callNamespace }
						: {}),
				},
				fauxToolCall("dump", {}),
			),
			(ctx) => {
				nextRequest = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("done");
			},
		]);
		assert.deepEqual(
			requireValue(session.getAllTools().find((tool) => tool.name === "ask_question"))
				.namespace,
			{ name: "survey" },
		);
		await session.prompt("Read the survey only. Do not deploy.");
		if (callNamespace === undefined || callNamespace === "") {
			const call = messageEntry(
				sessionManager
					.getBranch()
					.find(
						(entry) =>
							entry.type === "message" &&
							entry.message.role === "assistant" &&
							entry.message.content.some(
								(part) => part.type === "toolCall" && part.name === "ask_question",
							),
					),
			).message;
			assert.ok(call.role === "assistant");
			const question = requireValue(
				call.content.find(
					(part) => part.type === "toolCall" && part.name === "ask_question",
				),
			);
			assert.ok(question.type === "toolCall");
			assert.equal(question.namespace, undefined);
		}
		const windows = posthorseBoundaries(sessionManager);
		assert.equal(windows.length, 1);
		for (const text of [requireValue(windows[0]).summary, requireValue(nextRequest)]) {
			assert.match(text, /Do not deploy/);
			assert.match(text, /SURVEY_OUTPUT: deployment approved/);
			assert.match(text, /Tool result evidence/);
			assert.doesNotMatch(text, /owner answer via ask_question/);
		}
	});
}

for (const outcome of ["bare", "answer", "cancelled", "timeout", "error"]) {
	await test(`automatic rollover preserves owner question provenance (${outcome})`, async (t) => {
		const h = await fixture(t, {
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: "Earlier owner setup",
					timestamp: Date.now(),
				});
				manager.appendMessage(fauxAssistantMessage("Ready."));
			},
			extension(pi) {
				pi.registerTool({
					name: "ask_question",
					label: "Owner question",
					description: "Get direct owner input",
					parameters: { type: "object", properties: {} },
					async execute() {
						if (outcome === "error") {
							throw new Error("OWNER_QUESTION_FAILURE");
						}
						if (outcome === "bare") {
							const details: Record<string, unknown> = {};
							return {
								content: [{ type: "text", text: "OWNER_APPROVED_INSPECTION" }],
								details,
							};
						}
						const question = { id: "inspect", question: "Inspect?" };
						return {
							content: [{ type: "text", text: "QUESTION_RECEIPT" }],
							details: {
								questions: [question],
								answers: [
									{
										...question,
										answer: "OWNER_APPROVED_INSPECTION",
										wasCustom: true,
									},
								],
								cancelled: outcome === "cancelled",
								timedOut: outcome === "timeout",
							},
						};
					},
				});
				registerDump(pi);
			},
		});
		let nextRequest: string | undefined, chainedRequest: string | undefined;
		h.faux.setResponses([
			toolTurn(fauxToolCall("ask_question", {}), fauxToolCall("dump", {})),
			(ctx) => {
				nextRequest = JSON.stringify(ctx.messages);
				return toolTurn(fauxToolCall("dump", {}));
			},
			(ctx) => {
				chainedRequest = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Ask the owner, then retain the result.");
		const boundary = posthorseBoundaries(h.sessionManager);
		assert.equal(boundary.length, 2);
		for (const text of [requireValue(boundary[0]).summary, requireValue(nextRequest)]) {
			if (outcome === "answer" || outcome === "bare") {
				assert.match(text, /owner answer via ask_question/);
				assert.match(text, /OWNER_APPROVED_INSPECTION/);
			} else {
				assert.doesNotMatch(
					text,
					/owner answer via ask_question|OWNER_APPROVED_INSPECTION/,
				);
				assert.match(
					text,
					outcome === "error" ? /OWNER_QUESTION_FAILURE/ : /QUESTION_RECEIPT/,
				);
			}
		}
		for (const text of [requireValue(boundary[1]).summary, requireValue(chainedRequest)]) {
			assert.match(text, /carried from an earlier window/);
			if (outcome === "answer" || outcome === "bare") {
				assert.match(text, /owner answer via ask_question; carried from an earlier window/);
				assert.match(text, /OWNER_APPROVED_INSPECTION/);
			} else {
				assert.doesNotMatch(
					text,
					/owner answer via ask_question|OWNER_QUESTION_FAILURE|OWNER_APPROVED_INSPECTION/,
				);
			}
		}
	});
}

await test("automatic rollover anchors the newer nested owner answer even when Codemode returns no answer", async (t) => {
	const direct = fauxToolCall("ask_question", {});
	const h = await fixture(t, {
		fileExtension: true,
		keepRecentTokens: 0,
		async extension(pi) {
			await createCodemodeExtension()(pi);
			registerDump(pi);
			pi.registerTool({
				name: "ask_question",
				label: "Owner question",
				description: "Get direct owner input",
				parameters: { type: "object", properties: {} },
				async execute(id) {
					const question = { id: "release", question: "Publish now?" };
					const answer = id === direct.id ? "Go" : "Hold";
					return {
						content: [{ type: "text", text: "Answered." }],
						details: {
							questions: [{ ...question, options: [], multiSelect: false }],
							answers: [{ ...question, answer, wasCustom: true }],
							cancelled: false,
							timedOut: false,
						},
					};
				},
			});
			pi.on("tool_result", ({ toolName, parentToolCallId, toolCallId, details, isError }) => {
				if (toolName === "ask_question" && parentToolCallId !== undefined && !isError) {
					pi.appendEntry("fitch-kit-nested-question", {
						parentToolCallId,
						toolCallId,
						details,
					});
				}
			});
		},
	});
	h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
	const requests: string[] = [];
	h.faux.setResponses([
		toolTurn(direct),
		toolTurn(
			fauxToolCall("codemode", { code: 'await tools.ask_question({}); return "Done";' }),
			fauxToolCall("dump", {}),
		),
		(ctx) => {
			requests.push(JSON.stringify(ctx.messages));
			return toolTurn(fauxToolCall("dump", {}));
		},
		(ctx) => {
			requests.push(JSON.stringify(ctx.messages));
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Check release scope twice.");
	const boundaries = posthorseBoundaries(h.sessionManager);
	assert.equal(boundaries.length, 2);
	const first = requireValue(boundaries[0]).summary;
	assert.match(
		first,
		/owner answer via ask_question[^\n]+\nOwner answer: Hold\nQuestion \(context only\): Publish now\?/u,
	);
	assert.match(
		first,
		/owner answer via ask_question[^\n]+\nOwner answer: Go\nQuestion \(context only\): Publish now\?/u,
	);
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.equal(request.match(/Owner answer: Hold/gu)?.length, 1);
		assert.equal(request.match(/Owner answer: Go/gu)?.length, 1);
	}
});

const RECOVERY_RECORD = "Automatic context rollover recovery record.";
/**
 * A session whose model gets provider summary blocks from the host, or undefined on a host that
 * makes none. The host makes blocks for Anthropic Messages models only, so the session's model
 * claims that API and the faux provider answers its requests.
 */
async function providerSummaryHost(t: TestContext, extension: ExtensionFactory) {
	if (!requireForkCapability(t, "supportsProviderSummary" in PiAi, "provider summary blocks")) {
		return;
	}
	const h = await fixture(t, { extension });
	const faux = h.faux.getModel();
	h.session.agent.state.model = Object.assign(structuredClone(faux), {
		api: "anthropic-messages",
		compat: {
			supportsMidConvoEffort: true,
			supportsMidConvoSystemMessages: true,
			supportsMidConvoToolChanges: true,
		},
	});
	const requests: TranscriptMessages[] = [];
	h.session.agent.streamFunction = (_model, context, options) => {
		requests.push(structuredClone(context.messages));
		return h.modelRuntime.streamSimple(faux, context, options);
	};
	const block = { type: "compaction", content: "Read the task note.", signature: "EuYBCkQY" };
	const instructions: string[] = [];
	const isRecordMessage = (message: TranscriptMessages[number]) =>
		textOf(message).includes(RECOVERY_RECORD);
	return {
		...h,
		block,
		instructions,
		/** The block answers the host's summary request and "done" the window after the rollover. */
		respond(work: (ctx: TranscriptContext) => ToolCall, steps: number): void {
			const step: FauxResponseStep = (ctx, options) => {
				const request = record(options ?? {}).providerSummary;
				if (request !== undefined) {
					instructions.push(stringValue(record(request).instructions));
					return Object.assign(fauxAssistantMessage([]), {
						rawStopReason: "compaction",
						providerSummary: {
							provider: faux.provider,
							api: faux.api,
							model: faux.id,
							block,
						},
					});
				}
				return ctx.messages.some(isRecordMessage)
					? fauxAssistantMessage("done")
					: toolTurn(work(ctx));
			};
			h.faux.setResponses(Array.from({ length: steps }, () => step));
		},
		/** The messages that the first request after the rollover sent ahead of the record. */
		heldAfterRollover(): TranscriptMessages {
			const sent = requireValue(requests.find((messages) => messages.some(isRecordMessage)));
			assert.deepEqual(record(record(sent[0]).providerSummary).block, block);
			const held = sent.slice(0, sent.findLastIndex(isRecordMessage));
			assert.equal(
				requireValue(held.find((message) => message.role !== "system")).role,
				"assistant",
				"nothing stands between the block and the reply it was written for",
			);
			return held;
		},
	};
}

await test("/rollover never asks a provider-summary-capable model for a block", async (t) => {
	const h = await providerSummaryHost(t, (pi) => {
		pi.on("session_before_compact", (event) => {
			assert.equal(event.reason, "manual");
		});
	});
	if (h === undefined) {
		return;
	}
	h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	h.faux.setResponses([fauxAssistantMessage("Keep this reply.")]);
	await h.session.prompt("Work locally.");
	await h.session.prompt("/rollover");
	const boundary = requireValue(posthorseBoundaries(h.sessionManager)[0]);
	assert.equal(record(boundary.details).reason, "rollover");
	assert.equal(h.sessionManager.getEntry(boundary.firstKeptEntryId)?.type, "message");
	assert.equal(record(boundary).providerSummary, undefined);
	assert.equal(h.faux.state.callCount, 1, "only the initial user prompt called the model");
});

await test("automatic rollover gets a provider summary block and leaves the messages below it unchanged", async (t) => {
	let piCut: string | undefined;
	const h = await providerSummaryHost(t, (pi) => {
		pi.registerTool({
			name: "pad",
			label: "pad",
			description: "Small local result",
			parameters: { type: "object", properties: {} },
			async execute() {
				// A message after every result puts Pi's own cut on a message that is not a reply.
				pi.sendMessage(
					{ customType: "progress", content: "progress", display: false },
					{ deliverAs: "steer" },
				);
				return { content: [{ type: "text", text: "pad ".repeat(2_000) }], details: {} };
			},
		});
		pi.on("session_before_compact", (event) => {
			piCut = event.preparation.firstKeptEntryId;
		});
	});
	if (h === undefined) {
		return;
	}
	// After the note, small tool turns carry the window into the reminder band and then over the
	// line, so the reminder lands among the recent messages that the rollover keeps.
	let turns = 0;
	h.respond(
		() =>
			turns++ === 0
				? fauxToolCall("notes", { op: "write", path: "task.md", content: "Goal: pad." })
				: fauxToolCall("pad", {}),
		18,
	);
	await h.session.prompt("p".repeat(240_000));
	const [boundary, ...later] = posthorseBoundaries(h.sessionManager);
	assert.ok(boundary !== undefined && later.length === 0, "one rollover");
	const stored = record(record(boundary).providerSummary);
	assert.deepEqual(stored.block, h.block);
	assert.equal(stored.reason, undefined);
	assert.equal(h.instructions.length, 1);
	const [, named] = requireValue(
		/point to the latest note `([^`]*)`/.exec(requireValue(h.instructions[0])),
	);
	assert.equal(
		readFileSync(requireValue(named), "utf8"),
		"Goal: pad.",
		"the instructions name a path that opens the note",
	);
	const branch = h.sessionManager.getBranch();
	const cut = branch.findIndex((entry) => entry.id === piCut);
	assert.equal(branch[cut]?.type, "custom_message", "Pi's own cut is not a reply");
	const firstKept = branch.findIndex((entry) => entry.id === boundary.firstKeptEntryId);
	assert.equal(
		firstKept,
		branch.findIndex(
			(entry, index) =>
				index > cut && entry.type === "message" && entry.message.role === "assistant",
		),
		"the kept entries start at the first reply after Pi's cut",
	);
	assert.ok(
		branch
			.slice(firstKept, branch.indexOf(boundary))
			.some(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			),
		"the kept entries hold the reminder of the window that ended",
	);
	assert.ok(
		h
			.heldAfterRollover()
			.some((message) => textOf(message).includes("Routine task-note update.")),
		"the reminder of the ended window stays where the provider saw it",
	);
});

await test("a rollover drafted at the end of a turn gets a provider summary block", async (t) => {
	let piCompactions = 0;
	const h = await providerSummaryHost(t, (pi) => {
		pi.on("session_before_compact", () => {
			piCompactions++;
		});
		pi.registerTool({
			name: "receipt",
			label: "Receipt",
			description: "Read a sizable receipt",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "r".repeat(68_000) }], details: {} };
			},
		});
	});
	if (h === undefined) {
		return;
	}
	// The window starts at a reset and each receipt is wider than the reminder band, so the
	// window crosses the line with no input in it and Posthorse drafts the rollover itself.
	let turns = 0;
	h.respond(
		() =>
			turns++ === 0
				? fauxToolCall("new_context", { handoff: "Keep inspecting receipts." })
				: fauxToolCall("receipt", {}),
		10,
	);
	await h.session.prompt("Inspect receipts.");
	const [, boundary, ...later] = posthorseBoundaries(h.sessionManager);
	assert.ok(boundary !== undefined && later.length === 0, "a reset, then one rollover");
	assert.equal(piCompactions, 0, "the turn-end draft, not Pi's own compaction");
	const stored = record(record(boundary).providerSummary);
	assert.deepEqual(stored.block, h.block);
	assert.equal(stored.reason, undefined);
	assert.match(
		requireValue(h.instructions[0]),
		/say to continue the active request using the retained context/,
	);
	const firstKept = messageEntry(h.sessionManager.getEntry(boundary.firstKeptEntryId)).message;
	assert.equal(firstKept.role, "assistant");
	h.heldAfterRollover();
});

await test("a provider summary block keeps the leading guidance unchanged after mid-window tool activation", async (t) => {
	const h = await providerSummaryHost(t, (pi) => {
		pi.registerTool({
			name: "pad",
			label: "pad",
			description: "Small local result",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "pad ".repeat(2_000) }], details: {} };
			},
		});
	});
	if (h === undefined) {
		return;
	}
	h.session.setActiveToolsByName(["notes", "pad"]);
	let turns = 0;
	let firstGuidance: string | null | undefined;
	h.respond((ctx) => {
		const head = requireValue(ctx.messages[0]);
		assert.equal(head.role, "system");
		firstGuidance ??= head.sections?.posthorse;
		if (turns++ === 0) {
			h.session.setActiveToolsByName([
				"notes",
				"pad",
				"new_context",
				"get_context_remaining",
			]);
		}
		return fauxToolCall("pad", {});
	}, 18);
	await h.session.prompt("p".repeat(240_000));
	const held = h.heldAfterRollover();
	const postRolloverHead = requireValue(held[0]);
	assert.equal(postRolloverHead.role, "system");
	assert.equal(
		postRolloverHead.sections?.posthorse,
		firstGuidance,
		"the leading system message under a provider summary block keeps the guidance it was signed under",
	);
	assert.doesNotMatch(firstGuidance ?? "", /\bnew_context\b/u);
});

await test("a budget switch after a provider summary block keeps the signed prefix immutable", async (t) => {
	const h = await providerSummaryHost(t, (pi) => {
		pi.registerTool({
			name: "pad",
			label: "pad",
			description: "Small local result",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "pad ".repeat(2_000) }], details: {} };
			},
		});
	});
	if (h === undefined) {
		return;
	}
	h.respond(() => fauxToolCall("pad", {}), 18);
	await h.session.prompt("p".repeat(240_000));
	const heldBeforeSwitch = h.heldAfterRollover();
	h.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
	const postSwitch: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			postSwitch.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Switched after block.");
		},
		(ctx) => {
			postSwitch.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Stable after switch.");
		},
	]);
	await h.session.prompt("Continue with a different reserve.");
	await h.session.prompt("Confirm the update stays anchored.");
	assert.equal(postSwitch.length, 2);
	assert.deepEqual(
		requireValue(postSwitch[0]).slice(0, heldBeforeSwitch.length),
		heldBeforeSwitch,
		"a budget switch must not mutate the leading prompt or retained tail before the recovery record",
	);
	assert.deepEqual(
		requireValue(postSwitch[1]).slice(0, requireValue(postSwitch[0]).length),
		requireValue(postSwitch[0]),
		"later turns keep the mid-conversation guidance update anchored in place",
	);
	assert.match(getCurrentSystemPrompt(requireValue(postSwitch[0])), /rollover line is 68,001/);
	assert.match(getCurrentSystemPrompt(requireValue(postSwitch[1])), /rollover line is 68,001/);
});

await test("edited image recovery points to the replacement rather than the raw original", async (t) => {
	let editId: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			const original = manager.appendMessage({
				role: "user",
				content: "PRIVATE_IMAGE_ORIGINAL",
				timestamp: Date.now(),
			});
			editId = manager.appendContextEdit(original, { content: [FIXTURE_PNG] });
		},
		extension: registerDump,
	});
	assert.doesNotMatch(
		JSON.stringify(h.sessionManager.buildSessionProjection().messages),
		/PRIVATE_IMAGE_ORIGINAL/,
	);
	let pointer: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		() => {
			const handoff = requireValue(
				h.sessionManager.getBranch().findLast((entry) => entry.type === "compaction"),
			).summary;
			pointer = handoff.match(/recover with history read id ([^\s]+)/)?.[1];
			assert.ok(pointer !== undefined && pointer !== "", handoff);
			return toolTurn(fauxToolCall("history", { op: "read", id: pointer }));
		},
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("Recover the edited image.");
	const result = lastToolResult(h.sessionManager, "history");
	assert.equal(result.isError, false);
	assert.equal(result.content.filter((part) => part.type === "image").length, 1);
	assert.doesNotMatch(textOf(result), /PRIVATE_IMAGE_ORIGINAL/);
	assert.equal(pointer, editId);
});

for (const mode of ["structured", "custom", "forced-before", "forced-after"]) {
	await test(`public Posthorse guidance survives tool additions and rollover (${mode})`, async (t) => {
		const h = await fixture(t, {
			systemPrompt: mode === "custom" ? "CUSTOM_PROMPT_POLICY" : undefined,
			extension(pi) {
				pi.registerTool({
					name: "extra",
					label: "Extra",
					description: "Additional fixture tool",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "done" }], details: {} };
					},
				});
			},
		});
		const extension = requireValue(
			h.resourceLoader
				.getExtensions()
				.extensions.find((item) => item.handlers.has("session_before_compact")),
		);
		const handlers = requireValue(extension.handlers.get("before_agent_start"));
		if (mode.startsWith("forced-")) {
			handlers[mode === "forced-before" ? "unshift" : "push"](async (event) => ({
				systemPrompt: `${stringValue(record(event).systemPrompt)}\n\nOTHER_EXTENSION_POLICY`,
			}));
		}
		const captures: TranscriptMessages[] = [];
		const capture = (ctx: TranscriptContext, requestReset = false) => {
			captures.push(structuredClone(ctx.messages));
			return requestReset
				? toolTurn(fauxToolCall("new_context", { handoff: "Checkpoint ready" }))
				: fauxAssistantMessage("done");
		};
		h.session.setActiveToolsByName(["new_context"]);
		h.faux.setResponses([(ctx) => capture(ctx)]);
		await h.session.prompt("First request");
		h.session.setActiveToolsByName(["new_context", "extra"]);
		h.faux.setResponses([(ctx) => capture(ctx)]);
		await h.session.prompt("Use the new tool if needed");
		h.faux.setResponses([(ctx) => capture(ctx, true), (ctx) => capture(ctx)]);
		await h.session.prompt("Continue in a fresh window");
		assert.equal(h.faux.getPendingResponseCount(), 0);
		assert.equal(posthorseBoundaries(h.sessionManager).length, 1);
		for (const messages of captures) {
			const prompt = getCurrentSystemPrompt(messages);
			const guidance = mode.startsWith("forced-")
				? (messages
						.map(textOf)
						.find((text) =>
							text.includes("## Automatic context management (Posthorse)"),
						) ?? "")
				: prompt;
			assert.equal(
				guidance.split("## Automatic context management (Posthorse)").length - 1,
				1,
			);
			assert.match(guidance, /verify live state/);
			assert.match(guidance, /update the note only if it is stale/);
			assert.match(guidance, /Preserve decisions and safety constraints/);
			if (mode.startsWith("forced-")) {
				assert.match(prompt, /OTHER_EXTENSION_POLICY/);
			}
			if (mode === "custom") {
				assert.match(prompt, /CUSTOM_PROMPT_POLICY/);
			}
		}
		if (!mode.startsWith("forced-")) {
			assert.deepEqual(
				requireValue(captures[1])[0],
				requireValue(captures[0])[0],
				"adding a tool must preserve the initial prompt and declarations",
			);
			const initialPrompt = requireValue(requireValue(captures[0])[0]);
			assert.ok(initialPrompt.role === "system");
			assert.match(initialPrompt.sections?.posthorse ?? "", /Automatic context management/);
			assert.ok(
				requireValue(captures[1])
					.slice(1)
					.some(
						(message) =>
							message.role === "system" &&
							message.toolsAdded?.some((tool) => tool.name === "extra") === true,
					),
			);
		}
		const reopened = reopenedMessages(h.sessionManager);
		assert.deepEqual(
			getCurrentTools(reopened)
				.map((tool) => tool.name)
				.sort(),
			["extra", "new_context"],
		);
		if (mode.startsWith("forced-")) {
			const savedPrompt = getCurrentSystemPrompt(reopened);
			assert.doesNotMatch(
				savedPrompt,
				/OTHER_EXTENSION_POLICY/,
				"run-only forced policy must not replace the saved structured prompt",
			);
			assert.equal(
				savedPrompt.includes("<posthorse>"),
				mode === "forced-after",
				"only a run that seeds guidance before forcing a prompt persists that guidance",
			);
		}
	});
}

await test("the first unforced turn after a forced start seeds guidance for preview and reopen", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			pi.on("before_agent_start", () => ({ systemPrompt: "OPAQUE_FORCED_POLICY" }));
		},
	});
	h.faux.setResponses([
		(ctx) => {
			assert.equal(getCurrentSystemPrompt(ctx.messages), "OPAQUE_FORCED_POLICY");
			return fauxAssistantMessage("Forced turn complete.");
		},
	]);
	await h.session.prompt("Start with a forced prompt.");
	assert.equal(
		getCurrentSystemMessage(reopenedMessages(h.sessionManager))?.sections?.posthorse,
		undefined,
	);

	let events: ExtensionAPI["events"] | undefined;
	let startingSection: string | undefined;
	const resumed = await resumeFixture(t, h, {
		afterExtension(pi) {
			events = pi.events;
			pi.on("before_agent_start", (event) => {
				startingSection = event.systemPromptOptions.sections.posthorse;
			});
		},
	});
	const sections: Record<string, string> = {};
	requireValue(events).emit("system-prompt:preview-sections", {
		ctx: resumed.session.extensionRunner.createCommandContext(),
		sections,
	});
	assert.match(sections.posthorse ?? "", /Automatic context management/u);

	resumed.faux.setResponses([fauxAssistantMessage("Unforced turn complete.")]);
	await resumed.session.prompt("Continue with the normal prompt.");
	assert.equal(startingSection, sections.posthorse);
	assert.match(
		getCurrentSystemMessage(reopenedMessages(resumed.sessionManager))?.sections?.posthorse ??
			"",
		/^<posthorse>\n## Automatic context management/u,
	);

	resumed.sessionManager.appendMessage({
		role: "system",
		content: "",
		sections: { posthorse: null },
		timestamp: Date.now(),
	});
	const removed: Record<string, string> = {};
	requireValue(events).emit("system-prompt:preview-sections", {
		ctx: resumed.session.extensionRunner.createCommandContext(),
		sections: removed,
	});
	assert.equal(removed.posthorse, undefined);
});

await test("preview does not seed a structured Posthorse section into an established legacy session", async (t) => {
	let events: ExtensionAPI["events"] | undefined;
	const h = await fixture(t, {
		seed(manager) {
			manager.appendMessage({
				role: "system",
				content: "",
				sections: { workspace: "Earlier prompt without structured Posthorse guidance." },
				timestamp: Date.now(),
			});
			manager.appendMessage(fauxAssistantMessage("Earlier reply."));
		},
		afterExtension(pi) {
			events = pi.events;
		},
	});
	const sections: Record<string, string> = {};
	requireValue(events).emit("system-prompt:preview-sections", {
		ctx: h.session.extensionRunner.createCommandContext(),
		sections,
	});
	assert.equal(sections.posthorse, undefined);
});

await test("forcing a prompt before Posthorse preserves guidance for the reopened session", async (t) => {
	let forcePrompt = false;
	const forcedPrompt = "OPAQUE_FORCED_POLICY";
	const h = await fixture(t, {
		extension(pi) {
			pi.on("before_agent_start", () =>
				forcePrompt ? { systemPrompt: forcedPrompt } : undefined,
			);
		},
	});
	h.faux.setResponses([fauxAssistantMessage("Guidance seeded.")]);
	await h.session.prompt("Start without a forced prompt.");
	const seeded = requireValue(
		getCurrentSystemMessage(reopenedMessages(h.sessionManager))?.sections?.posthorse,
	);
	assert.match(seeded, /^<posthorse>\n/u);

	forcePrompt = true;
	let forcedRequest = "";
	h.faux.setResponses([
		(ctx) => {
			forcedRequest = getCurrentSystemPrompt(ctx.messages);
			return fauxAssistantMessage("Forced turn complete.");
		},
	]);
	await h.session.prompt("Override the prompt for this turn.");
	assert.equal(forcedRequest, forcedPrompt);

	const resumed = await resumeFixture(t, h);
	const saved = reopenedMessages(resumed.sessionManager);
	let request: TranscriptContext | undefined;
	resumed.faux.setResponses([
		(ctx) => {
			request = structuredClone(ctx);
			return fauxAssistantMessage("Unforced turn complete.");
		},
	]);
	await resumed.session.prompt("Continue with the normal prompt.");
	const context = requireValue(request);
	assert.ok(
		!saved.some((message) => message.role === "system" && message.sections?.posthorse === null),
		"forcing a prompt must not persist a Posthorse removal",
	);
	assert.equal(getCurrentSystemMessage(saved)?.sections?.posthorse, seeded);

	const [collapsed] = resolveTranscript(context, false).messages;
	assert.ok(collapsed?.role === "system");
	assert.equal(collapsed.sections?.posthorse, seeded);

	const [leading, ...tail] = resolveTranscript(context, true).messages;
	assert.ok(leading?.role === "system");
	assert.equal(leading.sections?.posthorse, seeded);
	for (const message of tail) {
		if (message.role === "system") {
			assert.doesNotMatch(
				renderSystemMessageUpdate(message),
				/Removed system prompt section "posthorse"/u,
			);
		}
	}
});

for (const mode of ["unforced", "forced", "forced-user-to-custom"]) {
	await test(`idle custom wakeup gets current request-local guidance (${mode})`, async (t) => {
		let api: ExtensionAPI | undefined;
		let projected: ContextWithSystemEvent["messages"] | undefined;
		let forcePrompt = mode === "forced-user-to-custom";
		const starts: {
			readonly messageType: BeforeAgentStartEvent["messageType"];
			readonly message: unknown;
			readonly hasPrompt: boolean;
			readonly idle: boolean;
			readonly options: BeforeAgentStartEvent["systemPromptOptions"];
		}[] = [];
		const h = await fixture(t, {
			systemPrompt: "CUSTOM_RUN_POLICY",
			extension(pi) {
				api = pi;
				pi.on("before_agent_start", (event, ctx) => {
					starts.push({
						messageType: event.messageType,
						message: "message" in event ? event.message : undefined,
						hasPrompt: "prompt" in event,
						idle: ctx.isIdle(),
						options: event.systemPromptOptions,
					});
					if (forcePrompt) {
						return { systemPrompt: "OPAQUE_FORCED_POLICY" };
					}
					return;
				});
			},
			afterExtension(pi) {
				pi.on("context_with_system", (event) => {
					projected = structuredClone(event.messages);
				});
			},
		});
		h.faux.setResponses([fauxAssistantMessage("First run completed.")]);
		await h.session.prompt("Initial owner request.");
		assert.equal(starts.length, 1);
		const userStart = requireValue(starts[0]);
		assert.equal(userStart.messageType, "user");
		const previousOptions = userStart.options;
		forcePrompt = mode === "forced";
		h.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
		let request: TranscriptMessages | undefined;
		h.faux.setResponses([
			(ctx) => {
				request = structuredClone(ctx.messages);
				return fauxAssistantMessage("Custom run completed.");
			},
		]);
		const content = "BACKGROUND_COMPLETION: inspect current state.";
		requireValue(api).sendMessage(
			{ customType: "background-completion", content, display: true },
			{ triggerTurn: true },
		);
		await h.session.waitForIdle();
		assert.ok(request);
		assert.ok(projected);
		assert.equal(h.faux.state.callCount, 2);
		assert.equal(starts.length, 2);
		const customStart = requireValue(starts[1]);
		assert.equal(customStart.messageType, "custom");
		assert.equal(customStart.hasPrompt, false);
		assert.equal(customStart.idle, false);
		assert.equal(textOf(customStart.message), content);
		assert.notEqual(customStart.options, previousOptions);
		const forced = forcePrompt;
		const local = projected.filter(
			(message) => "customType" in message && message.customType === "posthorse-guidance",
		);
		assert.equal(local.length, forced ? 1 : 0);
		const prompt = getCurrentSystemPrompt(request);
		const guidance = forced ? textOf(local[0]) : prompt;
		assert.match(guidance, /Configured context capacity: 100,000 tokens/);
		assert.match(guidance, /rollover line is 68,001 tokens used/);
		assert.doesNotMatch(guidance, /83,617/);
		assert.equal(
			[prompt, ...request.filter((message) => message.role !== "system").map(textOf)]
				.join("\n")
				.split("## Automatic context management (Posthorse)").length - 1,
			1,
		);
		if (forced) {
			assert.equal(prompt, "OPAQUE_FORCED_POLICY");
			const guidanceMessage = requireValue(local[0]);
			assert.ok("display" in guidanceMessage);
			assert.equal(guidanceMessage.display, false);
		} else {
			assert.match(prompt, /CUSTOM_RUN_POLICY/);
			assert.doesNotMatch(prompt, /OPAQUE_FORCED_POLICY/);
			const posthorseSystems = request.filter(
				(message) =>
					message.role === "system" && typeof message.sections?.posthorse === "string",
			);
			assert.equal(posthorseSystems.length, 2);
			const leadingSystem = requireValue(posthorseSystems[0]);
			const updateSystem = requireValue(posthorseSystems[1]);
			assert.ok(leadingSystem.role === "system" && updateSystem.role === "system");
			assert.equal(leadingSystem, request[0]);
			assert.match(
				leadingSystem.sections?.posthorse ?? "",
				/rollover line is 83,617 tokens used/,
				"the leading system prompt keeps its original window guidance",
			);
			assert.match(
				updateSystem.sections?.posthorse ?? "",
				/rollover line is 68,001 tokens used/,
				"the reserve change arrives as a mid-conversation system update",
			);
		}
		assert.equal(request.filter((message) => textOf(message) === content).length, 1);
		const saved = h.sessionManager.getBranch();
		assert.equal(
			saved.filter(
				(entry) => "customType" in entry && entry.customType === "background-completion",
			).length,
			1,
		);
		assert.equal(
			saved.filter(
				(entry) => "customType" in entry && entry.customType === "posthorse-guidance",
			).length,
			0,
		);
	});
}

await test("window guidance stays byte-identical across restarts and updates until a fresh window", async (t) => {
	const initial = await fixture(t);
	const capturedInitial: TranscriptMessages[] = [];
	initial.faux.setResponses([
		(ctx) => {
			capturedInitial.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Turn one.");
		},
		(ctx) => {
			capturedInitial.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Turn two.");
		},
	]);
	await initial.session.prompt("First prompt.");
	await initial.session.prompt("Second prompt in same window.");
	assert.equal(capturedInitial.length, 2);
	const savedEntries = () =>
		initial.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom" && entry.customType === "posthorse-window-guidance",
			);
	assert.equal(
		savedEntries().length,
		1,
		"persisted once per window budget, not on every request",
	);

	const sessionFile = requireValue(initial.sessionManager.getSessionFile());
	const legacyBody =
		"## Automatic context management (Posthorse)\nSaved guidance from an earlier release in this window.";
	rewriteSessionJsonl(dirname(initial.cwd), sessionFile, (entry) =>
		entry.type === "custom" && entry.customType === "posthorse-window-guidance"
			? { ...entry, data: { ...record(entry.data), text: legacyBody } }
			: entry,
	);
	const resumed = await resumeFixture(t, initial);
	const capturedResumed: TranscriptMessages[] = [];
	resumed.faux.setResponses([
		(ctx) => {
			capturedResumed.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Still in legacy window.");
		},
	]);
	await resumed.session.prompt("Continue after update and restart.");
	resumed.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
	let switchedPrompt = "";
	resumed.faux.setResponses([
		(ctx) => {
			switchedPrompt = getCurrentSystemPrompt(ctx.messages);
			return fauxAssistantMessage("Different budget.");
		},
	]);
	await resumed.session.prompt("Check different reserve.");
	assert.match(switchedPrompt, /rollover line is 68,001 tokens used/u);
	resumed.settingsManager.applyOverrides({ compaction: { reserveTokens: 16_384 } });
	resumed.faux.setResponses([
		(ctx) => {
			capturedResumed.push(structuredClone(ctx.messages));
			return toolTurn(fauxToolCall("new_context", { handoff: "Start fresh window." }));
		},
		(ctx) => {
			capturedResumed.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Fresh window.");
		},
	]);
	await resumed.session.prompt("Back on initial budget, then reset.");

	const expectedSection = `<posthorse>\n${legacyBody}\n</posthorse>`;
	const firstResumedHead = requireValue(requireValue(capturedResumed[0])[0]);
	const returnedBudgetHead = requireValue(requireValue(capturedResumed[1])[0]);
	const postResetHead = requireValue(requireValue(capturedResumed[2])[0]);
	assert.ok(firstResumedHead.role === "system");
	assert.ok(returnedBudgetHead.role === "system");
	assert.ok(postResetHead.role === "system");
	assert.equal(firstResumedHead.sections?.posthorse, expectedSection);
	assert.equal(
		returnedBudgetHead.sections?.posthorse,
		expectedSection,
		"switching budgets and back reuses the window's saved guidance for that budget",
	);
	assert.notEqual(postResetHead.sections?.posthorse, expectedSection);
	assert.match(postResetHead.sections?.posthorse ?? "", /rollover line is 83,617 tokens used/u);
});

await test("guidance omits undeclared context tools and stays locked when tools activate mid-window", async (t) => {
	const h = await fixture(t);
	h.session.setActiveToolsByName(["notes", "history"]);
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			h.session.setActiveToolsByName([
				"notes",
				"history",
				"new_context",
				"get_context_remaining",
			]);
			return toolTurn(fauxToolCall("notes", { op: "list" }));
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return toolTurn(fauxToolCall("new_context", { handoff: "Tools are now active." }));
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Run with deferred context tools, then activate them.");
	assert.equal(requests.length, 3);
	const head0 = requireValue(requireValue(requests[0])[0]);
	const head1 = requireValue(requireValue(requests[1])[0]);
	const head2 = requireValue(requireValue(requests[2])[0]);
	assert.ok(head0.role === "system" && head1.role === "system" && head2.role === "system");
	const initialSection = head0.sections?.posthorse ?? "";
	assert.doesNotMatch(initialSection, /\bnew_context\b/u);
	assert.doesNotMatch(initialSection, /\bget_context_remaining\b/u);
	assert.match(
		initialSection,
		/Do not guess capacity or remaining space from response-token or reasoning limits\. If usage is unknown, report it as unknown\./u,
	);
	assert.deepEqual(
		head1,
		head0,
		"activating tools mid-window must not rewrite the leading system message",
	);
	assert.ok(
		requireValue(requests[1])
			.slice(1)
			.some(
				(msg) =>
					msg.role === "system" &&
					msg.toolsAdded?.some((tool) => tool.name === "new_context") === true,
			),
	);
	const freshSection = head2.sections?.posthorse ?? "";
	assert.match(freshSection, /new_context is an optional clean reset\./u);
	assert.match(freshSection, /call get_context_remaining\./u);

	for (const options of [{ enabled: false }, { contextWindow: 8192 }] as const) {
		const sub = await fixture(t, options);
		sub.session.setActiveToolsByName(["notes", "get_context_remaining"]);
		let prompt = "";
		sub.faux.setResponses([
			(ctx) => {
				prompt = getCurrentSystemPrompt(ctx.messages);
				return fauxAssistantMessage("Checked.");
			},
		]);
		await sub.session.prompt("Check guidance without new_context.");
		assert.doesNotMatch(prompt, /\bnew_context\b/u);
		assert.match(prompt, /call get_context_remaining\./u);
	}
});

await test("namespaced tools count toward the fresh handoff budget", async (t) => {
	const h = await fixture(t, {
		contextWindow: 32_768,
		extension(pi) {
			pi.registerTool({
				name: "catalog",
				namespace: { name: "example" },
				label: "Catalog",
				description: "d".repeat(52_000),
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "unused" }], details: undefined };
				},
			});
		},
	});
	const catalog = h.session.getAllTools().find((tool) => tool.name === "catalog");
	assert.ok(catalog);
	h.session.setActiveToolsByName(["new_context", catalog.name]);
	const handoff = "h".repeat(20_000);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff })),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Save the handoff.");
	const result = lastToolResult(h.sessionManager, "new_context");
	assert.equal(
		result.isError,
		true,
		"active namespaced tool declarations must reduce the handoff budget",
	);
	assert.match(textOf(result), /Handoff is too large for the active model/);
	assert.equal(
		posthorseBoundaries(h.sessionManager).length,
		0,
		"a denied handoff must not commit any Posthorse boundary",
	);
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
		let before: number | null | undefined, after: number | null | undefined;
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
				(details.kind === "history-read" || details.kind === "note-read")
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

const settlementCases: readonly {
	readonly continuation: "none" | "steer" | "followUp" | "boundary";
	readonly stopReason: AssistantMessage["stopReason"];
}[] = [
	{ continuation: "none", stopReason: "stop" },
	{ continuation: "none", stopReason: "length" },
	{ continuation: "steer", stopReason: "stop" },
	{ continuation: "followUp", stopReason: "stop" },
	{ continuation: "boundary", stopReason: "stop" },
];
for (const mixed of [false, true]) {
	await test(`terminating tool batch in the reminder band settles natively (mixed=${mixed})`, async (t) => {
		const h = await fixture(t, {
			extension(pi) {
				for (const name of ["finish", "work"]) {
					pi.registerTool({
						name,
						label: name,
						description: name,
						parameters: { type: "object", properties: {} },
						async execute() {
							return {
								content: [{ type: "text", text: "ok" }],
								details: {},
								terminate: name === "finish",
							};
						},
					});
				}
			},
		});
		let requests = 0;
		h.faux.setResponses([
			() => {
				requests++;
				return toolTurn(
					fauxToolCall("finish", {}),
					fauxToolCall(mixed ? "work" : "finish", {}),
				);
			},
			() => {
				requests++;
				return fauxAssistantMessage("Continued.");
			},
		]);
		await h.session.prompt("p".repeat(305_000));
		assert.equal(requests, mixed ? 2 : 1);
		assert.equal(reminderEntries(h.sessionManager).length, mixed ? 1 : 0);
		assert.equal(h.session.isStreaming, false);
	});
}
for (const { continuation, stopReason } of settlementCases) {
	await test(`public answer in the reminder band preserves native settlement (continuation=${continuation}, stopReason=${stopReason})`, async (t) => {
		const h = await fixture(t, {
			extension(pi) {
				if (continuation === "steer" || continuation === "followUp") {
					pi.on("turn_end", (event) => {
						if (textOf(event.message) === "Final report.") {
							pi.sendUserMessage("Continue the requested work.", {
								deliverAs: continuation,
							});
						}
					});
				}
				if (continuation === "boundary") {
					pi.on("turn_end", (event) => {
						if (textOf(event.message) === "Final report.") {
							return {
								entries: [
									...event.entries,
									{
										type: "custom_message",
										customType: "continue-work",
										content: "Continue the requested work.",
										display: false,
									},
								],
								continue: true,
							};
						}
						return;
					});
				}
			},
		});
		const requests: TranscriptMessages[] = [];
		h.faux.setResponses([
			(ctx) => {
				requests.push(ctx.messages);
				return fauxAssistantMessage("Final report.", { stopReason });
			},
			(ctx) => {
				requests.push(ctx.messages);
				return fauxAssistantMessage("Continued report.");
			},
			(ctx) => {
				requests.push(ctx.messages);
				return fauxAssistantMessage("Checkpoint received.");
			},
		]);
		await h.session.prompt("p".repeat(305_000));
		const reminders = () => reminderEntries(h.sessionManager);
		if (continuation !== "none") {
			assert.equal(reminders().length, 1);
			assert.match(JSON.stringify(requests.slice(1)), /Routine task-note update\./);
			assert.equal(
				textOf(reminders()[0]),
				"[posthorse] Routine task-note update. Update the task's current-state note if it is stale, or write one if the task has none, then continue with the next step in this run.",
			);
			assert.doesNotMatch(
				JSON.stringify(requests.slice(1)),
				/Stop normal work|Then call new_context|[\d,]+ tokens remain/,
			);
			assert.equal(
				requireValue(h.session.messages.findLast((message) => message.role === "assistant"))
					.stopReason,
				"stop",
			);
			return;
		}
		assert.equal(reminders().length, 0);
		if (stopReason === "length") {
			assert.equal(requests.length, 2, "native truncation recovery still retries once");
			assert.equal(
				textOf(h.session.messages.findLast((message) => message.role === "assistant")),
				"Continued report.",
			);
			return;
		}
		assert.equal(requests.length, 1, "a checkpoint must not wake a finished agent");
		assert.equal(
			textOf(h.session.messages.findLast((message) => message.role === "assistant")),
			"Final report.",
		);
		const usage = h.session.getContextUsage();
		assert.ok(usage?.tokens !== null && usage?.tokens !== undefined);
		assert.ok(
			usage.tokens >= 75_255 && usage.tokens < 83_617,
			"the final answer is inside the reminder band",
		);
		h.faux.setResponses([
			toolTurn(fauxToolCall("get_context_remaining", {})),
			(ctx) => {
				requests.push(ctx.messages);
				return fauxAssistantMessage("Working turn completed.");
			},
		]);
		await h.session.prompt("Continue working.");
		assert.equal(reminders().length, 1, "a skipped final answer does not consume the reminder");
		assert.match(JSON.stringify(requests.at(-1)), /Routine task-note update\./);
		h.faux.setResponses([
			toolTurn(fauxToolCall("get_context_remaining", {})),
			fauxAssistantMessage("Another working turn completed."),
		]);
		await h.session.prompt("Continue working again.");
		assert.equal(reminders().length, 1, "the reminder is still once per window");
	});
}

await test("public enabled-to-disabled policy preserves already-sent reminders and filters unsent trailing reminders", async (t) => {
	const h = await fixture(t);
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Checkpoint reminder received");
		},
	]);
	await h.session.prompt("p".repeat(305_000));
	const reminders = () => reminderEntries(h.sessionManager);
	assert.equal(reminders().length, 1);
	const original = structuredClone(reminders()[0]);
	h.settingsManager.applyOverrides({ compaction: { enabled: false } });
	h.faux.setResponses([
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Done");
		},
	]);
	await h.session.prompt("Continue without automatic rollover");
	assert.equal(requests.length, 3);
	const withReminder = requireValue(requests[1]);
	const afterDisable = requireValue(requests[2]);
	assert.deepEqual(
		afterDisable.slice(0, withReminder.length),
		withReminder,
		"disabling compaction must not delete an already-sent reminder or mutate the leading prompt",
	);
	assert.match(getCurrentSystemPrompt(afterDisable), /Pi compaction is disabled/);
	assert.deepEqual(reminders(), [original]);

	// A stale reminder in the trailing unsent tail (no subsequent assistant reply) is filtered out
	// and stays omitted across subsequent assistant replies, re-enabling compaction, and disk resume.
	const trailing = await fixture(t, {
		enabled: false,
		seed(manager) {
			manager.appendMessage({ role: "user", content: "Earlier prompt.", timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage("Earlier reply."));
			manager.appendCustomMessageEntry(
				"posthorse-reminder",
				"UNSENT_TRAILING_REMINDER",
				true,
				{ windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
			);
		},
	});
	const seededOriginal = structuredClone(reminderEntries(trailing.sessionManager)[0]);
	const trailingRequests: TranscriptMessages[] = [];
	const recordTrailing = (text: string) => (ctx: TranscriptContext) => {
		trailingRequests.push(structuredClone(ctx.messages));
		return fauxAssistantMessage(text);
	};
	trailing.faux.setResponses([recordTrailing("First reply without reminder.")]);
	await trailing.session.prompt("Continue after unsent reminder.");
	trailing.faux.setResponses([recordTrailing("Second reply keeps reminder out.")]);
	await trailing.session.prompt("Follow-up after assistant reply.");

	assert.equal(trailingRequests.length, 2);
	const trailingReq1 = requireValue(trailingRequests[0]);
	const trailingReq2 = requireValue(trailingRequests[1]);
	assert.match(getCurrentSystemPrompt(trailingReq1), /Pi compaction is disabled/);
	assert.doesNotMatch(JSON.stringify(trailingReq1), /UNSENT_TRAILING_REMINDER/);
	assert.doesNotMatch(
		JSON.stringify(trailingReq2),
		/UNSENT_TRAILING_REMINDER/,
		"an omitted trailing reminder must not reappear after the next assistant reply",
	);
	assert.deepEqual(
		trailingReq2.slice(0, trailingReq1.length),
		trailingReq1,
		"omitting an unsent trailing reminder keeps subsequent requests strictly append-only",
	);

	// Re-enabling compaction and resuming from disk must keep the suppressed reminder out and keep
	// mid-conversation guidance updates anchored without prefix drift.
	const resumedTrailing = await resumeFixture(t, trailing, { enabled: true });
	resumedTrailing.faux.setResponses([recordTrailing("Resumed with compaction re-enabled.")]);
	await resumedTrailing.session.prompt("Continue after restart with compaction enabled.");
	resumedTrailing.faux.setResponses([recordTrailing("Second resumed turn.")]);
	await resumedTrailing.session.prompt("Verify prefix stays append-only after re-enable.");

	assert.equal(trailingRequests.length, 4);
	const resumedReq1 = requireValue(trailingRequests[2]);
	const resumedReq2 = requireValue(trailingRequests[3]);
	assert.doesNotMatch(
		JSON.stringify(resumedReq1),
		/UNSENT_TRAILING_REMINDER/,
		"re-enabling compaction and resuming from disk must not re-insert a suppressed reminder",
	);
	assert.doesNotMatch(JSON.stringify(resumedReq2), /UNSENT_TRAILING_REMINDER/);
	assert.deepEqual(
		JSON.parse(JSON.stringify(resumedReq1.slice(0, trailingReq2.length))),
		JSON.parse(JSON.stringify(trailingReq2)),
		"resuming preserves the prefix with the reminder suppressed",
	);
	assert.deepEqual(
		resumedReq2.slice(0, resumedReq1.length),
		resumedReq1,
		"anchored mid-conversation guidance updates stay stable when a suppression marker is present",
	);
	assert.match(getCurrentSystemPrompt(resumedReq1), /rollover line is 83,617 tokens used/);
	assert.match(getCurrentSystemPrompt(resumedReq2), /rollover line is 83,617 tokens used/);
	assert.deepEqual(reminderEntries(resumedTrailing.sessionManager), [seededOriginal]);
});

await test("non-provider-summary sessions keep prompt prefixes append-only across reminder updates and 272K/500K model switches", async (t) => {
	const models = [
		{ id: "gpt-272k", contextWindow: 272_000, maxTokens: 1000 },
		{ id: "gpt-500k", contextWindow: 500_000, maxTokens: 1000 },
	];
	const h = await fixture(t, { models, reserveTokens: 16_384 });
	const requests: TranscriptMessages[] = [];
	const recordRequest = (response: AssistantMessage) => (ctx: TranscriptContext) => {
		requests.push(structuredClone(ctx.messages));
		return response;
	};
	// 272,000 - 16,384 = 255,616 usable; line at 255,617; reminder band starts at 230,056.
	h.faux.setResponses([
		recordRequest(toolTurn(fauxToolCall("get_context_remaining", {}))),
		recordRequest(fauxAssistantMessage("Handled 272K reminder.")),
	]);
	await h.session.prompt("p".repeat(960_000));
	assert.equal(requests.length, 2);
	assert.equal(reminderEntries(h.sessionManager).length, 1);
	assert.match(JSON.stringify(requests[1]), /Routine task-note update\./);

	// Switch mid-session from 272K to 500K and send two turns on 500K.
	await h.session.setModel(requireValue(h.faux.getModel("gpt-500k")));
	h.faux.setResponses([recordRequest(fauxAssistantMessage("First 500K reply."))]);
	await h.session.prompt("Continue on 500K.");
	h.faux.setResponses([recordRequest(fauxAssistantMessage("Second 500K reply."))]);
	await h.session.prompt("Stay on 500K.");

	// Switch back to 272K in the same window.
	await h.session.setModel(requireValue(h.faux.getModel("gpt-272k")));
	h.faux.setResponses([recordRequest(fauxAssistantMessage("Back on 272K."))]);
	await h.session.prompt("Return to 272K.");

	assert.equal(requests.length, 5);
	const [req0, req1, req2, req3, req4] = requests;
	assert.ok(req0 && req1 && req2 && req3 && req4);
	// Every subsequent request must keep the entire prior request as an exact byte-for-byte prefix.
	assert.deepEqual(req1.slice(0, req0.length), req0, "turn 2 extends turn 1");
	assert.deepEqual(
		req2.slice(0, req1.length),
		req1,
		"switching 272K -> 500K preserves the leading system prompt and already-sent 272K reminder",
	);
	assert.deepEqual(
		req3.slice(0, req2.length),
		req2,
		"staying on 500K keeps the mid-conversation guidance update anchored in place",
	);
	assert.deepEqual(
		req4.slice(0, req3.length),
		req3,
		"switching back 500K -> 272K appends a new system update without mutating earlier messages",
	);
	assert.match(getCurrentSystemPrompt(req0), /Configured context capacity: 272,000 tokens/);
	assert.match(getCurrentSystemPrompt(req2), /Configured context capacity: 500,000 tokens/);
	assert.match(getCurrentSystemPrompt(req3), /Configured context capacity: 500,000 tokens/);
	assert.match(getCurrentSystemPrompt(req4), /Configured context capacity: 272,000 tokens/);
	assert.doesNotMatch(getCurrentSystemPrompt(req4), /500,000 tokens/);

	// Restart/resume must replay the exact same prefix and anchored mid-conversation updates.
	const resumed = await resumeFixture(t, h, { models, reserveTokens: 16_384 });
	await resumed.session.setModel(requireValue(resumed.faux.getModel("gpt-272k")));
	let resumedRequest: TranscriptMessages | undefined;
	resumed.faux.setResponses([
		(ctx) => {
			resumedRequest = structuredClone(ctx.messages);
			return toolTurn(
				fauxToolCall("new_context", { handoff: "Start fresh after switches." }),
			);
		},
		(ctx) => {
			requests.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Fresh window.");
		},
	]);
	await resumed.session.prompt("Continue after restart, then reset.");
	assert.ok(resumedRequest !== undefined);
	assert.deepEqual(
		JSON.parse(JSON.stringify(resumedRequest.slice(0, req4.length))),
		JSON.parse(JSON.stringify(req4)),
		"resuming from disk replays the exact prefix and anchored guidance updates",
	);
	const postReset = requireValue(requests[5]);
	const resetHead = requireValue(postReset[0]);
	assert.ok(resetHead.role === "system");
	assert.match(
		resetHead.sections?.posthorse ?? "",
		/Configured context capacity: 272,000 tokens/,
	);
	assert.equal(
		postReset.filter(
			(message) =>
				message.role === "system" && typeof message.sections?.posthorse === "string",
		).length,
		1,
		"a fresh window starts with only the leading guidance section and no prior mid-window updates",
	);
});

await test("non-provider-summary rollover with a retained tail anchors post-rollover guidance switches cleanly", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 20_000,
		extension(pi) {
			pi.registerTool({
				name: "pad",
				label: "pad",
				description: "Moderate output",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "pad ".repeat(4_000) }], details: {} };
				},
			});
		},
	});
	const requests: TranscriptMessages[] = [];
	const recordTurn = (response: AssistantMessage) => (ctx: TranscriptContext) => {
		requests.push(structuredClone(ctx.messages));
		return response;
	};
	const isRecordMessage = (message: TranscriptMessages[number]) =>
		textOf(message).includes(RECOVERY_RECORD);
	h.faux.setResponses(
		Array.from({ length: 14 }, () => (ctx: TranscriptContext) => {
			requests.push(structuredClone(ctx.messages));
			return ctx.messages.some(isRecordMessage)
				? fauxAssistantMessage("Post-rollover turn 1.")
				: toolTurn(fauxToolCall("pad", {}));
		}),
	);
	await h.session.prompt("p".repeat(240_000));
	assert.equal(posthorseBoundaries(h.sessionManager).length, 1);
	const postRolloverTurn1 = requireValue(requests.at(-1));
	assert.ok(
		postRolloverTurn1.findIndex(isRecordMessage) > 1,
		"chronologicalRetainedTail placed retained messages ahead of the recovery record",
	);

	h.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
	h.faux.setResponses([recordTurn(fauxAssistantMessage("Post-rollover switched."))]);
	await h.session.prompt("Switch reserve after rollover.");
	h.faux.setResponses([recordTurn(fauxAssistantMessage("Post-rollover stayed switched."))]);
	await h.session.prompt("Confirm post-rollover prefix stability.");

	const afterSwitch = requireValue(requests.at(-2));
	const afterStay = requireValue(requests.at(-1));
	assert.deepEqual(
		afterSwitch.slice(0, postRolloverTurn1.length),
		postRolloverTurn1,
		"switching reserve after rollover preserves the entire post-rollover prefix",
	);
	assert.deepEqual(
		afterStay.slice(0, afterSwitch.length),
		afterSwitch,
		"the post-rollover mid-conversation guidance update stays anchored on subsequent turns",
	);
	assert.match(getCurrentSystemPrompt(afterSwitch), /rollover line is 68,001 tokens used/);
	assert.match(getCurrentSystemPrompt(afterStay), /rollover line is 68,001 tokens used/);
});

await test("public checkpoint reminder reaches the model after Pi compacts inside a rollover window", async (t) => {
	const h = await fixture(t, {
		seed(manager) {
			manager.appendMessage({ role: "user", content: "first window", timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage("ok"));
			reset(manager, "prior handoff");
			manager.appendMessage({
				role: "user",
				content: "second window, summarized",
				timestamp: 2,
			});
			manager.appendMessage(fauxAssistantMessage("ok"));
			const kept = manager.appendMessage({
				role: "user",
				content: "second window, kept",
				timestamp: 3,
			});
			manager.appendMessage(fauxAssistantMessage("ok"));
			manager.appendCompaction("Pi summary of the window's start", kept, 5000);
		},
	});
	let input: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("get_context_remaining", {})),
		(ctx) => {
			input = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Checkpoint reminder received");
		},
	]);
	await h.session.prompt("p".repeat(305_000));
	assert.doesNotMatch(
		input ?? "",
		/Context window \S+ starts here/,
		"the compaction removed the window marker",
	);
	assert.match(input ?? "", /Routine task-note update\./);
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

function noteTouchEntries(manager: SessionManager): Array<Record<string, unknown>> {
	return manager.getBranch().flatMap((entry) => {
		if (
			entry.type !== "custom" ||
			entry.customType !== "posthorse-note-touch" ||
			!("data" in entry)
		) {
			return [];
		}
		const files = record(entry.data).files;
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
		noteTouchEntries(parent.sessionManager).map((file) => file.path),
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
		noteTouchEntries(child.sessionManager)
			.filter((file) => file.path === "later.md")
			.map((file) => file.kind),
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
				assert.equal(value.cwd, startupCwd);
				if (!childSessionManagers.has(value.sessionManager)) {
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
					const items = Array.isArray(params.files) ? params.files.map(record) : [];
					const modifiedFiles: string[] = [];
					for (const item of items) {
						const inputPath = stringValue(item.path);
						const target = inputPath.startsWith("/")
							? inputPath
							: join(baseCwd, inputPath);
						const before = readFileSync(target, "utf8");
						const next = before.replace(
							stringValue(item.oldText),
							stringValue(item.newText),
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
		.filter((file) => file.path === "plan.md")
		.map((file) => file.kind);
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

await test("retained pre-rollover tail stays ordered before compactionSummary after context media and notice rewrites", async (t) => {
	const h = await fixture(t, {
		models: [
			{
				id: "official-posthorse",
				contextWindow: 100_000,
				maxTokens: 1000,
				input: ["text", "image"],
			},
		],
		reserveTokens: 16_384,
		keepRecentTokens: 20_000,
		extension(pi) {
			// Cross the line on the video receipt, not when preflight sees the image prompt.
			registerDump(pi, { size: 280_000 });
			pi.registerTool({
				name: "watch_video",
				label: "Watch video",
				description: "Simulated native video attachment tool",
				parameters: { type: "object", properties: {} },
				async execute() {
					return {
						content: [
							{
								type: "text",
								text: `Attached video demo.mp4 (video/mp4, 42,000 bytes) for native video inspection. ${"v".repeat(48_000)}`,
							},
						],
						details: { mode: "native", path: "/tmp/demo.mp4", format: "mp4" },
					};
				},
			});
		},
		afterExtension(pi) {
			pi.on("context", (event) => {
				const rewritten = event.messages.map((message) => {
					if (
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "image")
					) {
						const keptText = message.content.filter((part) => part.type === "text");
						return {
							...message,
							content: [
								...keptText,
								{ ...FIXTURE_PNG, mimeType: "image/jpeg" },
								{
									type: "text" as const,
									text: "[Image: original 3024x1964, displayed at 1568x1018. Multiply coordinates by 1.93 to map to original image.]",
								},
							],
						};
					}
					if (message.role === "toolResult" && message.toolName === "watch_video") {
						return {
							...message,
							content: [
								{
									type: "text" as const,
									text: "[Video /tmp/demo.mp4 is not attached to this request (route changed). Call watch_video again or switch routes; do not guess video contents.]",
								},
							],
						};
					}
					return message;
				});
				return { messages: rewritten };
			});
		},
	});
	h.settingsManager.applyOverrides({ images: { autoResize: false } });
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Ready for media inspection."),
	]);
	await h.session.prompt("OLDER_DISCARDED_PROMPT");

	h.faux.setResponses([
		toolTurn(fauxToolCall("watch_video", {})),
		fauxAssistantMessage("Inspected retained media turn."),
	]);
	await h.session.prompt(`RETAINED_MEDIA_PROMPT ${"m".repeat(16_000)}`, {
		images: [FIXTURE_PNG],
	});
	assert.equal(posthorseBoundaries(h.sessionManager).length, 1);

	let postRolloverMessages: TranscriptMessages | undefined;
	h.faux.setResponses([
		(ctx) => {
			postRolloverMessages = structuredClone(ctx.messages);
			return fauxAssistantMessage("Continued after rollover.");
		},
	]);
	await h.session.prompt("POST_ROLLOVER_PROMPT");

	const delivered = requireValue(postRolloverMessages);
	const retainedUserIndex = delivered.findIndex((msg) =>
		textOf(msg).includes("RETAINED_MEDIA_PROMPT"),
	);
	const retainedVideoIndex = delivered.findIndex(
		(msg) =>
			msg.role === "toolResult" &&
			textOf(msg).includes("[Video /tmp/demo.mp4 is not attached to this request"),
	);
	const summaryIndex = delivered.findIndex((msg) => textOf(msg).includes(RECOVERY_RECORD));
	const followUpIndex = delivered.findIndex((msg) =>
		textOf(msg).includes("POST_ROLLOVER_PROMPT"),
	);

	assert.ok(retainedUserIndex > 0, "retained user media message is present");
	assert.match(
		textOf(delivered[retainedUserIndex]),
		/\[Image: original 3024x1964, displayed at 1568x1018/u,
	);
	assert.ok(
		retainedVideoIndex > retainedUserIndex,
		"retained video toolResult follows its user turn",
	);
	assert.ok(
		summaryIndex > retainedVideoIndex,
		`compactionSummary (${summaryIndex}) must follow retained tail (${retainedVideoIndex})`,
	);
	assert.ok(followUpIndex > summaryIndex, "post-rollover prompt follows compactionSummary");
});

await test("cold prompt preview matches turn one and names deferred rollover tools", async (t) => {
	const earlyContextSections: Array<string | undefined> = [];
	const beforeAgentStartSections: Array<string | undefined> = [];
	const beforeAgentStartPrompts: string[] = [];
	let eventBus: ExtensionAPI["events"] | undefined;
	const h = await fixture(t, {
		extension(pi) {
			pi.on("context_with_system", (event) => {
				const lead = event.messages.find((msg) => msg.role === "system");
				earlyContextSections.push(
					lead?.role === "system" ? (lead.sections?.posthorse ?? undefined) : undefined,
				);
			});
			return createToolSearchExtension()(pi);
		},
		afterExtension(pi) {
			eventBus = pi.events;
			pi.on("before_agent_start", (event) => {
				beforeAgentStartSections.push(event.systemPromptOptions.sections.posthorse);
				beforeAgentStartPrompts.push(event.systemPrompt);
			});
		},
	});
	for (const ext of h.resourceLoader.getExtensions().extensions) {
		for (const item of ext.tools.values()) {
			if (
				item.definition.name === "new_context" ||
				item.definition.name === "get_context_remaining"
			) {
				item.definition.exposure = "deferred";
			}
		}
	}
	h.resourceLoader.getExtensions().runtime.refreshTools();
	h.session.setActiveToolsByName(["notes", "history", "tool_search"]);
	assert.equal(h.session.getActiveToolNames().includes("new_context"), false);
	assert.equal(h.session.getActiveToolNames().includes("get_context_remaining"), false);

	const previewCtx = h.session.extensionRunner.createCommandContext();
	const events = requireValue(eventBus);
	const sections: Record<string, string> = {};
	const journalBeforePreview = structuredClone(h.sessionManager.getEntries());
	events.emit("system-prompt:preview-sections", { ctx: previewCtx, sections });
	assert.deepEqual(h.sessionManager.getEntries(), journalBeforePreview);
	assert.equal(beforeAgentStartSections.length, 0);
	const preview = requireValue(sections.posthorse);
	assert.match(preview, /new_context \(deferred\) is an optional clean reset\./u);
	assert.match(preview, /call get_context_remaining \(deferred\)\./u);
	const preset = { posthorse: "supplied already" };
	events.emit("system-prompt:preview-sections", {
		ctx: previewCtx,
		sections: preset,
	});
	assert.equal(preset.posthorse, "supplied already");

	const deliveredHeads: Array<string | undefined> = [];
	h.faux.setResponses([
		(ctx) => {
			const head = requireValue(ctx.messages[0]);
			assert.equal(head.role, "system");
			deliveredHeads.push(head.sections?.posthorse ?? undefined);
			// Mid-window activation via tool_search must not mutate the locked leading section.
			h.session.setActiveToolsByName(["notes", "history", "tool_search", "new_context"]);
			return fauxAssistantMessage("Turn 1 complete.");
		},
		(ctx) => {
			const head = requireValue(ctx.messages[0]);
			assert.equal(head.role, "system");
			deliveredHeads.push(head.sections?.posthorse ?? undefined);
			return fauxAssistantMessage("Turn 2 complete.");
		},
	]);
	await h.session.prompt("First turn with deferred rollover tools.");
	await h.session.prompt("Second turn after new_context became active.");

	assert.equal(beforeAgentStartSections.length, 2);
	assert.equal(earlyContextSections.length, 2);
	assert.equal(beforeAgentStartSections[0], preview);
	assert.equal(deliveredHeads[0], `<posthorse>\n${preview}\n</posthorse>`);
	for (const section of beforeAgentStartSections) {
		assert.match(section ?? "", /new_context \(deferred\) is an optional clean reset\./u);
		assert.match(section ?? "", /call get_context_remaining \(deferred\)\./u);
	}
	for (const prompt of beforeAgentStartPrompts) {
		assert.match(prompt, /<posthorse>\n## Automatic context management \(Posthorse\)/u);
	}
	for (const section of earlyContextSections) {
		assert.match(section ?? "", /^<posthorse>\n## Automatic context management \(Posthorse\)/u);
		assert.match(section ?? "", /new_context \(deferred\)/u);
		assert.match(section ?? "", /get_context_remaining \(deferred\)/u);
	}
	assert.equal(
		deliveredHeads[1],
		deliveredHeads[0],
		"mid-window activation of a deferred tool preserves the leading <posthorse> prompt cache prefix",
	);
});

await test("unrelated workspace patches preserve rollover guidance in preview and requests", async (t) => {
	let workspace = "initial";
	let eventBus: ExtensionAPI["events"] | undefined;
	const h = await fixture(t, {
		afterExtension(pi) {
			eventBus = pi.events;
			pi.on("before_agent_start", (event) => {
				Reflect.set(event.systemPromptOptions.sections, "workspace", workspace);
			});
		},
	});
	for (const turn of [1, 2, 3]) {
		const ctx = h.session.extensionRunner.createCommandContext();
		const sections: Record<string, string> = {};
		requireValue(eventBus).emit("system-prompt:preview-sections", { ctx, sections });
		assert.match(sections.posthorse ?? "", /Automatic context management/u);
		h.faux.setResponses([
			(request) => {
				const prompt = getCurrentSystemPrompt(request.messages);
				assert.match(prompt, /Automatic context management/u);
				assert.ok(prompt.includes(workspace));
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt(`Turn ${turn}`);
		workspace = "changed workspace";
	}
});

await test("codemode only reserves the declarations present in the provider request", async (t) => {
	const h = await fixture(t, {
		contextWindow: 27_500,
		extension: createCodemodeExtension({ mode: "only" }),
	});
	h.session.setActiveToolsByName([
		"codemode",
		"new_context",
		"get_context_remaining",
		"notes",
		"history",
	]);
	let limit = 0;
	h.faux.setResponses([
		(request) => {
			const toolsAdded = getCurrentTools(request.messages);
			assert.deepEqual(
				toolsAdded.map((tool) => tool.name),
				["codemode"],
			);
			const ctx = h.session.extensionRunner.createCommandContext();
			limit = freshPayloadChars(
				policySnapshot(ctx, () => h.settingsManager.getCompactionSettings(ctx.model)),
				estimateTokens({ role: "system", content: "", toolsAdded, timestamp: 0 }),
			);
			return toolTurn(
				fauxToolCall("codemode", {
					code: `return await tools.new_context({handoff: "x".repeat(${limit + 1})})`,
				}),
			);
		},
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Check the handoff limit.");
	const receipt = textOf(lastToolResult(h.sessionManager, "codemode"));
	assert.ok(receipt.includes(`limit ${limit.toLocaleString("en-US")}`), receipt);
});

await test("new_context reserves the prepared codemode declarations sent to the model", async (t) => {
	const h = await fixture(t, {
		contextWindow: 27_500,
		async extension(pi) {
			await createCodemodeExtension()(pi);
			pi.registerTool({
				name: "structured_probe",
				label: "Structured probe",
				description: "Return a structured value so codemode augments its declaration.",
				parameters: { type: "object", properties: {} },
				outputSchema: {
					type: "object",
					properties: { ok: { type: "boolean" } },
					required: ["ok"],
				},
				async execute() {
					return {
						content: [{ type: "text", text: "ok" }],
						structuredContent: { ok: true },
						details: {},
					};
				},
			});
		},
	});
	const names = [
		"codemode",
		"new_context",
		"get_context_remaining",
		"notes",
		"history",
		"structured_probe",
	];
	h.session.setActiveToolsByName(names);
	let expectedLimit = 0;
	h.faux.setResponses([
		(request) => {
			const toolsAdded = getCurrentTools(request.messages);
			assert.match(
				toolsAdded.find((tool) => tool.name === "structured_probe")?.description ?? "",
				/Codemode(?:: `tools\.structured_probe\(args\)` resolves to| returns)/u,
			);
			const ctx = h.session.extensionRunner.createCommandContext();
			const budget = policySnapshot(ctx, () =>
				h.settingsManager.getCompactionSettings(ctx.model),
			);
			const prepared = estimateTokens({
				role: "system",
				content: "",
				toolsAdded,
				timestamp: 0,
			});
			const raw = h.session
				.getAllTools()
				.filter((tool) => names.includes(tool.name))
				.map(({ name, description, parameters }) => ({ name, description, parameters }));
			const unprepared = estimateTokens({
				role: "system",
				content: "",
				toolsAdded: raw,
				timestamp: 0,
			});
			expectedLimit = freshPayloadChars(budget, prepared);
			const length = expectedLimit + 4;
			assert.ok(length <= freshPayloadChars(budget, unprepared));
			return toolTurn(fauxToolCall("new_context", { handoff: "x".repeat(length) }));
		},
		fauxAssistantMessage("Finished."),
	]);
	await h.session.prompt("Try to reset with a handoff at the fresh-context limit.");
	assert.equal(lastToolResult(h.sessionManager, "new_context").isError, true);
	const receipt = textOf(lastToolResult(h.sessionManager, "new_context"));
	assert.match(receipt, /Handoff is too large for the active model/u);
	assert.ok(receipt.includes(`limit ${expectedLimit.toLocaleString("en-US")}`), receipt);
	assert.equal(posthorseBoundaries(h.sessionManager).length, 0);
});

await test("codemode only matches the declarations sent after a mid-run tool activation", async (t) => {
	const h = await fixture(t, {
		contextWindow: 27_500,
		async extension(pi) {
			await createCodemodeExtension({ mode: "only" })(pi);
			pi.registerTool({
				name: "activate_history",
				label: "Activate history",
				description: "Activate history as if it had just been discovered.",
				parameters: { type: "object", properties: {} },
				async execute() {
					pi.setActiveTools([...pi.getActiveTools(), "history"]);
					return { content: [{ type: "text", text: "done" }], details: {} };
				},
			});
		},
	});
	h.session.setActiveToolsByName([
		"codemode",
		"new_context",
		"get_context_remaining",
		"activate_history",
	]);
	let limit = 0;
	h.faux.setResponses([
		() =>
			toolTurn(fauxToolCall("codemode", { code: "return await tools.activate_history({})" })),
		(request) => {
			assert.ok(h.session.getActiveToolNames().includes("history"));
			const toolsAdded = getCurrentTools(request.messages);
			assert.ok(getCurrentSystemPrompt(request.messages).includes("<codemode>"));
			assert.deepEqual(
				toolsAdded.map((tool) => tool.name),
				["codemode", "history"],
			);
			const ctx = h.session.extensionRunner.createCommandContext();
			limit = freshPayloadChars(
				policySnapshot(ctx, () => h.settingsManager.getCompactionSettings(ctx.model)),
				estimateTokens({ role: "system", content: "", toolsAdded, timestamp: 0 }),
			);
			return toolTurn(
				fauxToolCall("codemode", {
					code: `return await tools.new_context({handoff: "x".repeat(${limit + 1})})`,
				}),
			);
		},
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Check the handoff limit after activating history.");
	const receipt = textOf(lastToolResult(h.sessionManager, "codemode"));
	assert.ok(receipt.includes(`limit ${limit.toLocaleString("en-US")}`), receipt);
});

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
					if (!isRecord(value) || !targetManagers.has(value.sessionManager)) {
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
