import { strict as assert } from "node:assert";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import pathModule, { join, relative, sep, dirname } from "node:path";
import { test, mock } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	requireValue,
	setFixtureEnv,
} from "../harness.ts";
import { createPosthorse } from "../../index.ts";
import { forkScope, bindingsOf, NOTES_BINDING, touchRecords } from "../../src/note-scopes.ts";
import { ensureManifest } from "../../src/note-snapshots.ts";
import { createNotesStore } from "../../src/note-store.ts";
import { setup, toolText, run } from "../posthorse-helpers.ts";
import {
	temporaryNotes,
	forkBindingOf,
	noteRunner,
	notesTempDirectory,
} from "./notes-test-helpers.ts";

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
	const home = notesTempDirectory(t);
	using env = new DisposableStack();
	setFixtureEnv(env, process.platform === "win32" ? "USERPROFILE" : "HOME", home);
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

await test("a repeatedly used nested parent retains its original root across bounded call churn", () => {
	const store = createNotesStore({
		appendEntry() {
			/* No journal changes for call tracking. */
		},
	});
	store.startCall("root", undefined);
	store.startCall("parent", "root");
	for (let i = 0; i < 1_042; i++) {
		assert.equal(store.startCall(`child-${i}`, "parent").rootId, "root");
	}
});

await test(
	"a cold core-tool session binds to the current symlinked notes root",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const old = join(cwd, "old");
		const current = join(cwd, "current");
		rmSync(root, { recursive: true });
		mkdirSync(old);
		mkdirSync(current);
		symlinkSync(old, root);
		const { ctx } = await noteRunner(cwd);
		const { runtime, extension } = await loadFixture(createPosthorse(fixturePolicy));
		let sessionManager = SessionManager.inMemory(cwd);
		runtime.appendEntry = (type, data) => {
			sessionManager.appendCustomEntry(type, data);
		};
		const call = requireValue(extension.handlers.get("tool_call")?.[0]);
		const track = () =>
			call(
				{
					type: "tool_call",
					toolCallId: "tracking",
					toolName: "read",
					input: { path: "task.md" },
				},
				{ ...ctx, sessionManager },
			);
		await track();
		assert.deepEqual(
			bindingsOf(sessionManager.getEntries()).map((binding) => binding.root),
			[old],
		);
		unlinkSync(root);
		symlinkSync(current, root);
		sessionManager = SessionManager.inMemory(cwd);
		await track();
		assert.deepEqual(
			bindingsOf(sessionManager.getEntries()).map((binding) => binding.root),
			[current],
		);
	},
);

await test("first-touch core edits discover a lazy ancestor global package notes scope", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const parent = join(cwd, "parent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parent });
	const binding = forkBindingOf(manager, root);
	manager.appendCustomEntry(NOTES_BINDING, binding);
	const packageRoot = join(cwd, "user", ".pi", "agent", "notes", "github.com", "package");
	mkdirSync(packageRoot, { recursive: true });
	const path = join(packageRoot, "task.md");
	writeFileSync(path, "old");
	writeFileSync(
		parent,
		JSON.stringify({
			type: "custom",
			customType: NOTES_BINDING,
			data: {
				version: 1,
				kind: "project",
				owner: { id: "parent", timestamp: binding.owner.timestamp },
				root: packageRoot,
				scope: "",
			},
		}) + "\n",
	);
	const { ctx } = await noteRunner(cwd, manager);
	const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
	runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const event = {
		type: "tool_call" as const,
		toolCallId: "edit",
		toolName: "edit",
		input: { path, oldText: "old", newText: "new" },
	};
	await requireValue(extension.handlers.get("tool_call")?.[0])(event, ctx);
	writeFileSync(path, "new");
	await requireValue(extension.handlers.get("tool_result")?.[0])(
		{ ...event, type: "tool_result", isError: false, content: [], details: {} },
		ctx,
	);
	assert.deepEqual(
		touchRecords(manager.getEntries()).flatMap(({ files }) => files),
		[{ root: packageRoot, scope: "", path: "task.md", kind: "write" }],
	);
});

await test("preparing a missing edit leaves no fork manifest, and invalid paths leave core hooks alone", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const manager = SessionManager.inMemory(cwd);
	const binding = forkBindingOf(manager, root);
	manager.appendCustomEntry(NOTES_BINDING, binding);
	const { handlers, ctx } = await noteRunner(cwd, manager);
	const call = requireValue(handlers.get("tool_call"));
	const result = requireValue(handlers.get("tool_result"));
	const loop = join(root, "loop");
	if (process.platform !== "win32") {
		symlinkSync(loop, loop);
	}
	for (const path of [join(root, binding.scope, "missing.md"), `${loop}\0`, loop]) {
		const event = {
			toolCallId: path,
			toolName: "edit",
			input: { path, oldText: "old", newText: "new" },
		};
		await call(event, ctx);
		await result({ ...event, isError: false, details: {} }, ctx);
	}
	assert.equal(existsSync(dirname(join(root, binding.scope))), false);
});
