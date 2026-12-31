import { strict as assert } from "node:assert";
import fs, {
	mkdirSync,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import pathModule, { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue, record, stringValue } from "../harness.ts";
import {
	forkScope,
	NOTES_BINDING,
	bindingsOf,
	isCaseInsensitiveNotesRoot,
	touchRecords,
	type ForkBinding,
} from "../../src/note-scopes.ts";
import { setup, toolText, run, notesIn } from "../posthorse-helpers.ts";
import {
	temporaryNotes,
	noteRunner,
	appendRequest,
	privateSession,
	notesTempDirectory,
	forkBindingOf,
	recordNotesReceipt,
} from "./notes-test-helpers.ts";
import { adoptNote, readManifest, saveAdoption } from "../../src/note-snapshots.ts";
import { SessionNotes } from "../../src/note-store.ts";
import { loadNotesBinding } from "../../src/note-provenance.ts";

for (const reason of ["fork", "resume"] as const) {
	await test(`${reason} starts with the correct notes ownership`, async (t) => {
		const cwd = notesTempDirectory(t);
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
		manager.appendCustomEntry(NOTES_BINDING, binding);
		const { handlers, tools, context } = await setup();
		const ctx = { ...context, cwd, sessionManager: manager };
		await requireValue(handlers.get("session_start"))({ reason }, ctx);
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

await test("resuming a fork recovers ancestor scope lookups after missing parent and grandparent journals are restored", async (t) => {
	const cwd = notesTempDirectory(t);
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
	// At startup the parent is unreadable. A later read can retry after ENOENT.
	if (process.platform !== "win32") {
		symlinkSync(parentFile, parentFile);
	}
	await requireValue(handlers.get("session_start"))({}, context);
	if (process.platform !== "win32") {
		unlinkSync(parentFile);
	}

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
	assert.match(
		toolText(await notes({ op: "read", path: "ancestor.md" })),
		/grandparent checkpoint$/u,
	);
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
	assert.match(
		toolText(await notes({ op: "read", path: "ancestor.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);
});

await test("a newly forked session recovers grandparent scope lookups once a missing grandparent journal is restored", async (t) => {
	const cwd = notesTempDirectory(t);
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

await test(
	"a broken ancestor journal does not prevent fresh private notes, but cancellation does",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const parent = join(cwd, "parent.jsonl");
		symlinkSync(parent, parent);
		const manager = SessionManager.inMemory(cwd);
		manager.newSession({ parentSession: parent });
		const session = privateSession(root, manager, parent);
		assert.equal((await session.access("fresh.md")).kind, "own");
		await assert.rejects(session.access("fresh.md", { signal: AbortSignal.abort() }), {
			name: "AbortError",
		});
		manager.appendCustomEntry(NOTES_BINDING, session.binding);
		const { notes } = await noteRunner(cwd, manager);
		await notes(appendRequest("fresh.md"));
		assert.equal(readFileSync(join(session.directory, "fresh.md"), "utf8"), "added\n");
	},
);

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

await test(
	"a dangling private alias owns its note and cannot expose the parent copy",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const manager = SessionManager.inMemory(cwd);
		const binding = forkBindingOf(manager, root);
		manager.appendCustomEntry(NOTES_BINDING, binding);
		const directory = join(root, binding.scope);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(root, "task.md"), "parent");
		symlinkSync("target.md", join(directory, "task.md"));
		const { notes } = await noteRunner(cwd, manager);
		await assert.rejects(notes({ op: "read", path: "task.md" }), /No note at task/u);
		await notes(appendRequest());
		assert.equal(readFileSync(join(directory, "target.md"), "utf8"), "added\n");
		assert.equal(readFileSync(join(root, "task.md"), "utf8"), "parent");
	},
);

await test(
	"cross-scope records bump physical revisions without claiming unrelated parent paths",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const manager = SessionManager.inMemory(cwd);
		const session = privateSession(root, manager);
		const parent = join(root, "shared.md");
		writeFileSync(parent, "parent");
		const call = { id: "call", rootId: "call" };
		session.record([{ root, scope: "", path: "shared.md", kind: "write" }], call);
		assert.equal(session.revision(parent), 1);
		assert.equal((await session.access("shared.md")).kind, "inherited");
		mkdirSync(session.directory, { recursive: true });
		const target = join(session.directory, "target.md");
		const alias = join(session.directory, "alias.md");
		writeFileSync(target, "private");
		symlinkSync("target.md", alias);
		session.record(
			[{ root, scope: session.binding.scope, path: "alias.md", kind: "write" }],
			call,
		);
		assert.equal(session.revision(target), 1);
		unlinkSync(alias);
		symlinkSync(alias, alias);
		assert.equal(session.revision(alias), 0);
	},
);

await test("records change fork ownership and file revisions only after a successful journal append", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const manager = SessionManager.inMemory(cwd);
	const binding = forkBindingOf(manager, root);
	const path = "task.md";
	writeFileSync(join(root, path), "parent");
	const failure = new Error("journal unavailable");
	let reject = true;
	const session = new SessionNotes(
		{
			appendEntry(type, data) {
				if (reject) {
					throw failure;
				}
				manager.appendCustomEntry(type, data);
			},
		},
		binding,
		manager,
		{ entries: [], bindings: [], file: undefined, missing: [] },
		{ entries: [], bindings: [] },
	);
	const files = [{ root, scope: binding.scope, path, kind: "delete" }] as const;
	const call = { id: "touch", rootId: "touch" };
	assert.throws(() => session.record(files, call), failure);
	assert.equal((await session.access(path)).kind, "inherited");
	assert.equal(session.revision(join(root, binding.scope, path)), 0);
	reject = false;
	session.record(files, call);
	assert.equal((await session.access(path)).kind, "own");
	assert.equal(session.revision(join(root, binding.scope, path)), 1);

	if (process.platform !== "win32") {
		const alias = join(root, binding.scope, "escape.md");
		mkdirSync(pathModule.dirname(alias), { recursive: true });
		symlinkSync(join(root, path), alias);
		session.record([{ ...files[0], path: "escape.md" }], call);
		assert.equal(touchRecords(manager.getEntries()).at(-1)?.files[0]?.path, "escape.md");
		assert.equal(session.revision(join(root, path)), 0);
	}
});
