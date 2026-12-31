import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	createCodemodeExtension,
	SessionManager,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { isRecord } from "../../src/core-contracts.ts";
import { bindingsOf, scopeDirectory } from "../../src/note-scopes.ts";
import { createNotesStore } from "../../src/note-store.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { requireValue } from "../harness.ts";
import {
	enableBackgroundCodemode,
	forkFixture,
	posthorseBoundaries,
	registerDump,
	resumeFixture,
	textOf,
	type HostFixture,
} from "../host-helpers.ts";
import {
	fixture,
	nativeCall,
	noteDirPath,
	notesCall,
	reset,
	stubExecutionCwd,
	withTempDir,
	type ExecutionCwdReply,
} from "./native-host-helpers.ts";

const noteRecoveryTools: ExtensionFactory = async (pi) => {
	await createCodemodeExtension()(pi);
	registerDump(pi);
};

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
	const directory = noteDirPath(await notesCall(excluded, { op: "list" }));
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

await test("rollover immediately after a project switch points at the recorded absolute note", async (t) => {
	await withTempDir(t, "notes-destination-", async (root) => {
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
				stubExecutionCwd(pi, () => ({ cwd }));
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

await test("resumed fork scopes inherited notes read-only before any store access", async (t) => {
	const { child, shared } = await forkWithCheckpoint(t);
	const binding = requireValue(bindingsOf(child.sessionManager.getEntries()).at(-1));
	assert.equal(binding.kind, "fork");
	const privatePath = join(scopeDirectory(binding), "task.md");
	assert.equal(readFileSync(privatePath, "utf8"), "parent progress");
	const resumed = await resumeFixture(t, child, { posthorse: false });
	const store = createNotesStore({
		appendEntry: () => assert.fail("Recovery cannot initialize a fork"),
	});
	assertInheritedReference(recoverNotes(resumed, store), shared);
});

await test("fork recovery keeps inherited notes read-only across uninitialized, unavailable, and initialized destinations", async (t) => {
	const { child, shared } = await forkWithCheckpoint(t);
	const destination = join(dirname(child.cwd), "project-b");
	mkdirSync(join(destination, ".pi", "notes"), { recursive: true });
	writeFileSync(join(destination, ".pi", "notes", "task.md"), "unrelated");
	let reply: ExecutionCwdReply = { cwd: child.cwd };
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
	for (const target of ["uninitialized", "unavailable", "initialized"] as const) {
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
	}
});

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
	assert.ok(
		home.handoff.includes(`Active note (written): task.md (${privatePath})`),
		home.handoff,
	);
	assert.match(home.handoff, /Read task\.md \(notes read or read on its path\)/u);
	assert.ok(home.handoff.includes(`Referenced note (read): ${shared} (another notes scope)`));
	assert.doesNotMatch(home.handoff, /Preserve the earlier checkpoint\./u);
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
	const h = await fixture(t, {
		fileTools: true,
		extension(pi) {
			pi.on("tool_result", async (event) => {
				if (event.toolName === "write") {
					await h.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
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
