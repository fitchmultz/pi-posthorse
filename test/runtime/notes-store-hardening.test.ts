import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import {
	bindingsOf,
	forkScope,
	NOTES_BINDING,
	touchRecords,
	type ForkBinding,
} from "../../src/note-scopes.ts";
import {
	adoptNote,
	ensureManifest,
	readManifest,
	saveAdoption,
	snapshot,
	withNoteMutationClaim,
	withPublicationClaim,
} from "../../src/note-snapshots.ts";
import { createNotesStore, SessionNotes } from "../../src/note-store.ts";
import { executeFixtureTool, fixturePolicy, loadFixture, requireValue } from "../harness.ts";
import { run, setup, toolText } from "../posthorse-helpers.ts";

function workspace(t: TestContext) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-storage-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	return { cwd, root };
}
function forkBinding(manager: SessionManager, root: string): ForkBinding {
	const { id, timestamp } = requireValue(manager.getHeader());
	const owner = { id, timestamp };
	return {
		version: 1,
		kind: "fork",
		root,
		scope: forkScope(owner),
		owner,
		source: { root, scope: "" },
		seeds: [],
		absent: [],
	};
}
async function noteRunner(cwd: string, sessionManager = SessionManager.inMemory(cwd)) {
	const { context, tools, handlers } = await setup();
	const ctx = { ...context, cwd, sessionManager };
	return {
		notes: (params: Readonly<Record<string, unknown>>, signal?: AbortSignal) =>
			run(tools, "notes", params, ctx, signal),
		handlers,
		ctx,
	};
}
function observe(t: TestContext, restore: () => void): void {
	syncBuiltinESMExports();
	t.after(() => {
		restore();
		syncBuiltinESMExports();
	});
}
function appendRequest(path = "task.md", idempotencyKey = "retry") {
	return { op: "append", path, content: "added", idempotencyKey };
}
function receiptName(key: string): string {
	return `.posthorse-append-receipt-${hash("sha256", key)}.json`;
}

await test(
	"reserved metadata segments are rejected for reads, appends, and missing project clears",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const { notes } = await noteRunner(cwd);
		const metadata = ".posthorse-append-claim-example";
		mkdirSync(join(root, metadata));
		writeFileSync(join(root, metadata, "poison"), "owner");
		symlinkSync(metadata, join(root, "alias"));
		for (const path of [`${metadata}/poison`, "alias/poison"]) {
			await assert.rejects(notes({ op: "read", path }), /reserved/u);
			await assert.rejects(notes({ op: "append", path, content: "no" }), /reserved/u);
		}
		await assert.rejects(
			notes({ op: "write", path: `${metadata}/missing`, content: "" }),
			/reserved/u,
		);
		assert.equal(readFileSync(join(root, metadata, "poison"), "utf8"), "owner");
	},
);

await test(
	"receipt publication refuses a symlink installed after the mutation",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const { notes } = await noteRunner(cwd);
		const receipt = join(root, receiptName("retry"));
		const foreign = join(cwd, "foreign");
		writeFileSync(foreign, "do not touch");
		const { rename } = fsPromises;
		const renames = t.mock.method(
			fsPromises,
			"rename",
			async (...args: Parameters<typeof rename>) => {
				await rename(...args);
				if (args[1] === join(root, "task.md")) {
					symlinkSync(foreign, receipt);
				}
			},
		);
		observe(t, () => renames.mock.restore());
		await assert.rejects(notes(appendRequest()), /symbolic link.*receipt/u);
		assert.equal(readFileSync(foreign, "utf8"), "do not touch");
		unlinkSync(receipt);
		await notes(appendRequest());
		assert.equal(readFileSync(join(root, "task.md"), "utf8"), "added\n");
	},
);

await test(
	"metadata FIFOs are rejected without opening, and invalid JSON names its receipt",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const { notes } = await noteRunner(cwd);
		const receipt = join(root, receiptName("retry"));
		execFileSync("mkfifo", [receipt], { timeout: 5_000 });
		const { open, readFile } = fsPromises;
		const failure = new Error("a FIFO must never be opened");
		const opens = t.mock.method(fsPromises, "open", (...args: Parameters<typeof open>) => {
			assert.notEqual(args[0], receipt, failure.message);
			return open(...args);
		});
		const reads = t.mock.method(
			fsPromises,
			"readFile",
			(...args: Parameters<typeof readFile>) => {
				assert.notEqual(args[0], receipt, failure.message);
				return readFile(...args);
			},
		);
		observe(t, () => {
			opens.mock.restore();
			reads.mock.restore();
		});
		await assert.rejects(notes(appendRequest()), /non-regular file.*receipt/u);
		opens.mock.restore();
		reads.mock.restore();
		syncBuiltinESMExports();
		unlinkSync(receipt);
		writeFileSync(receipt, "{broken");
		await assert.rejects(notes(appendRequest()), {
			message: `Invalid Posthorse append metadata at ${receipt}. Restore the metadata before retrying.`,
		});
	},
);

await test("invalid tool calls never bind a writable fork or create a private directory", async (t) => {
	const { cwd, root } = workspace(t);
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: join(cwd, "parent.jsonl") });
	const { ctx } = await noteRunner(cwd, manager);
	const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
	runtime.appendEntry = (type, data) => {
		manager.appendCustomEntry(type, data);
	};
	const notes = (params: Readonly<Record<string, unknown>>) =>
		executeFixtureTool(extension, "notes", params, ctx);
	for (const [params, failure] of [
		[{ op: "write", path: "task", content: "attempt", scope: root }, /scope is only valid/u],
		[{ op: "append", content: "attempt" }, /requires "path"/u],
		[{ op: "write", path: "task" }, /"content" is required/u],
		[{ op: "append", path: "task" }, /"content" is required/u],
	] as const) {
		await assert.rejects(notes(params), failure);
	}
	assert.deepEqual(bindingsOf(manager.getEntries()), []);
	assert.equal(existsSync(join(root, ".forks")), false);
	await notes({ op: "write", path: "task", content: "valid" });
	assert.equal(bindingsOf(manager.getEntries()).length, 1);
});

await test("a failed keyed note rename and an abort after publishing an intent leave the key reusable", async (t) => {
	const { cwd, root } = workspace(t);
	const { notes } = await noteRunner(cwd);
	const path = join(root, "task.md");
	const controller = new AbortController();
	writeFileSync(path, "original");
	let code: string | undefined = "ENOSPC";
	const { rename } = fsPromises;
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			if (args[1] === path && code !== undefined) {
				throw Object.assign(new Error("injected note rename failure"), { code });
			}
			await rename(...args);
			if (code === undefined && String(args[1]).includes(".posthorse-append-intent-")) {
				controller.abort();
			}
		},
	);
	observe(t, () => renames.mock.restore());
	for (const failure of ["ENOSPC", "EPERM", "EACCES", "EISDIR", "ENOTDIR", "EFBIG", "EIO"]) {
		code = failure;
		await assert.rejects(
			notes(appendRequest()),
			(error: unknown) =>
				error instanceof Error &&
				(Reflect.get(error, "code") === failure ||
					(error.cause instanceof Error && Reflect.get(error.cause, "code") === failure)),
		);
		assert.deepEqual(readdirSync(root), ["task.md"]);
	}
	code = undefined;
	await assert.rejects(notes(appendRequest(), controller.signal), { name: "AbortError" });
	assert.deepEqual(readdirSync(root), ["task.md"]);
	assert.equal(readFileSync(path, "utf8"), "original");
	await notes(appendRequest());
	assert.equal(readFileSync(path, "utf8"), "original\nadded\n");
});

await test("a keyed append stages streamed bytes and syncs note and metadata before publication", async (t) => {
	const { cwd, root } = workspace(t);
	const { notes } = await noteRunner(cwd);
	const path = join(root, "task.md");
	const body = "😀".repeat(600_000);
	writeFileSync(path, body);
	const { open, readFile, rename, unlink } = fsPromises;
	const synced = new Set<unknown>();
	const events: string[] = [];
	const opens = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		const sync = handle.sync.bind(handle);
		handle.sync = async () => {
			await sync();
			synced.add(args[0]);
			if (args[0] === root) {
				events.push("directory");
			}
		};
		return handle;
	});
	const reads = t.mock.method(fsPromises, "readFile", (...args: Parameters<typeof readFile>) => {
		assert.notEqual(args[0], path, "the note must not be buffered");
		return readFile(...args);
	});
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			const [src, dest] = args;
			const operation =
				dest === path ? "note" : /-(intent|receipt)-/u.exec(String(dest))?.[1];
			if (operation !== undefined) {
				assert.ok(synced.has(src), `${operation} must be synced before rename`);
				events.push(operation);
			}
			await rename(...args);
		},
	);
	const unlinks = t.mock.method(
		fsPromises,
		"unlink",
		async (...args: Parameters<typeof unlink>) => {
			if (String(args[0]).includes("-intent-")) {
				events.push("unlink");
			}
			await unlink(...args);
		},
	);
	observe(t, () => {
		for (const method of [opens, reads, renames, unlinks]) {
			method.mock.restore();
		}
	});
	await notes(appendRequest());
	assert.deepEqual(events, [
		"intent",
		"directory",
		"note",
		"directory",
		"receipt",
		"directory",
		"unlink",
	]);
	assert.equal(readFileSync(path, "utf8"), `${body}\nadded\n`);
});

await test("recovery ignores intents removed after readdir and settles an already published note", async (t) => {
	const { cwd, root } = workspace(t);
	const { notes } = await noteRunner(cwd);
	const path = join(root, "task.md");
	const receipt = join(root, receiptName("retry"));
	const { rename, readdir } = fsPromises;
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			if (args[1] === receipt) {
				throw new Error("interrupted before receipt");
			}
			await rename(...args);
		},
	);
	observe(t, () => renames.mock.restore());
	await assert.rejects(notes(appendRequest()), /interrupted before receipt/u);
	assert.equal(readFileSync(path, "utf8"), "added\n");
	renames.mock.restore();
	syncBuiltinESMExports();
	await notes(appendRequest());
	assert.equal(readFileSync(path, "utf8"), "added\n");
	const intent = `.posthorse-append-intent-${hash("sha256", "task.md").slice(0, 16)}-missing.json`;
	const listings = t.mock.method(fsPromises, "readdir", async (directory: string) => {
		const entries = await readdir(directory);
		return directory === root ? [...entries, intent] : entries;
	});
	observe(t, () => listings.mock.restore());
	await notes({ op: "append", path: "task.md", content: "next" });
	assert.equal(readFileSync(path, "utf8"), "added\nnext\n");
});

await test(
	"an append requeues when its alias retargets while the original target is queued",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const { notes } = await noteRunner(cwd);
		const first = join(root, "first");
		const second = join(root, "second");
		const alias = join(root, "alias");
		writeFileSync(first, "first");
		writeFileSync(second, "second");
		symlinkSync(first, alias);
		const holding = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const blocker = withFileMutationQueue(first, async () => {
			holding.resolve(undefined);
			await release.promise;
		});
		await holding.promise;
		const resolved = Promise.withResolvers<undefined>();
		const { lstatSync, appendFileSync } = fs;
		const probes = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstatSync>) => {
			if (args[0] === first) {
				resolved.resolve(undefined);
			}
			return lstatSync(...args);
		});
		const appends = t.mock.method(
			fs,
			"appendFileSync",
			(...args: Parameters<typeof appendFileSync>) => {
				const expected = `.posthorse-append-claim-${hash("sha256", "second").slice(0, 16)}`;
				assert.ok(
					existsSync(join(root, expected)),
					"append must hold the retargeted note's claim",
				);
				appendFileSync(...args);
			},
		);
		observe(t, () => {
			probes.mock.restore();
			appends.mock.restore();
		});
		const appending = notes({ op: "append", path: "alias", content: "added" });
		try {
			await Promise.race([resolved.promise, appending]);
			unlinkSync(alias);
			symlinkSync(second, alias);
		} finally {
			release.resolve(undefined);
			await blocker;
		}
		await appending;
		assert.equal(readFileSync(first, "utf8"), "first");
		assert.equal(readFileSync(second, "utf8"), "second\nadded\n");
	},
);

await test("list and search cap oversized row requests at 100", async (t) => {
	const { cwd, root } = workspace(t);
	const { notes } = await noteRunner(cwd);
	for (let i = 0; i < 105; i++) {
		writeFileSync(join(root, `page-${i}.md`), "needle");
	}
	for (const params of [
		{ op: "list", limit: 105 },
		{ op: "search", query: "needle", limit: 105 },
	]) {
		const text = toolText(await notes(params));
		assert.equal((text.match(/page-\d+\.md/gu) ?? []).length, 100);
	}
});

await test(
	"releasing a retargeted scope leaves the new scope's claim untouched",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const original = join(cwd, "original");
		const current = join(cwd, "current");
		const name = ".posthorse-append-claim-target";
		rmSync(root, { recursive: true });
		mkdirSync(original);
		mkdirSync(current);
		symlinkSync(original, root);
		await withNoteMutationClaim({ root, scope: "" }, "target", "note", () => {
			assert.equal(readdirSync(join(original, name)).length, 1);
			unlinkSync(root);
			symlinkSync(current, root);
			writeFileSync(join(current, name), "new scope");
			return Promise.resolve();
		});
		assert.equal(existsSync(join(original, name)), false);
		assert.equal(readFileSync(join(current, name), "utf8"), "new scope");
	},
);

function privateSession(root: string, manager: SessionManager, parent?: string) {
	const binding = forkBinding(manager, root);
	return new SessionNotes(
		{
			appendEntry(type, data) {
				manager.appendCustomEntry(type, data);
			},
		},
		binding,
		manager,
		{ entries: [], bindings: [], file: parent, missing: [] },
		{ entries: [], bindings: [] },
	);
}

await test(
	"a dangling private alias owns its note and cannot expose the parent copy",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const manager = SessionManager.inMemory(cwd);
		const binding = forkBinding(manager, root);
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
	"a broken ancestor journal does not prevent fresh private notes, but cancellation does",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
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

await test(
	"cross-scope records bump physical revisions without claiming unrelated parent paths",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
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
		const { cwd, root } = workspace(t);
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
	const { cwd, root } = workspace(t);
	const parent = join(cwd, "parent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parent });
	const binding = forkBinding(manager, root);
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

await test(
	"an occupied claim path fails as not a directory without touching its data",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd } = workspace(t);
		const target = join(cwd, "target");
		const claim = join(cwd, "target.claim");
		for (const symlink of [false, true]) {
			if (symlink) {
				mkdirSync(target);
				symlinkSync(target, claim);
			} else {
				writeFileSync(claim, "foreign");
			}
			await assert.rejects(
				withPublicationClaim(claim, () => Promise.reject(new Error("should not publish"))),
				{ code: "EBUSY", message: /not a directory/u },
			);
			unlinkSync(claim);
		}
	},
);

await test(
	"non-file snapshot sources and manifests do not get opened or create copy directories",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const binding = forkBinding(SessionManager.inMemory(cwd), root);
		const path = "not-a-note";
		const source = { root, scope: "", path };
		const manifest = join(dirname(join(root, binding.scope)), "manifest.json");
		mkdirSync(join(root, path));
		assert.equal(
			(await adoptNote(binding, { path, source, lineage: source, anchors: [] })).kind,
			"failed",
		);
		assert.equal(existsSync(join(root, binding.scope)), false);
		mkdirSync(dirname(manifest), { recursive: true });
		execFileSync("mkfifo", [manifest], { timeout: 5_000 });
		const { readFile } = fsPromises;
		const reads = t.mock.method(
			fsPromises,
			"readFile",
			(...args: Parameters<typeof readFile>) => {
				assert.notEqual(args[0], manifest);
				return readFile(...args);
			},
		);
		observe(t, () => reads.mock.restore());
		assert.equal(await readManifest(join(root, binding.scope)), undefined);
	},
);

await test(
	"no-link adoption uses exclusive creation and syncs the complete owner-writable copy",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = workspace(t);
		const manager = SessionManager.inMemory(cwd);
		const binding = forkBinding(manager, root);
		manager.appendCustomEntry(NOTES_BINDING, binding);
		const source = join(root, "task.md");
		const target = join(root, binding.scope, "task.md");
		writeFileSync(source, "parent", { mode: 0o444 });
		await ensureManifest(binding);
		const links = t.mock.method(fsPromises, "link", () => {
			throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
		});
		const { open } = fsPromises;
		let adoption = false;
		const opens = t.mock.method(
			fsPromises,
			"open",
			async (...args: Parameters<typeof open>) => {
				const handle = await open(...args);
				if (args[0] === target && !adoption) {
					assert.equal(args[1], "wx");
					const sync = handle.sync.bind(handle);
					handle.sync = async () => {
						assert.equal(readFileSync(target, "utf8"), "parent");
						assert.notEqual(statSync(target).mode & 0o200, 0);
						await sync();
						adoption = true;
					};
				}
				return handle;
			},
		);
		observe(t, () => {
			links.mock.restore();
			opens.mock.restore();
		});
		const { notes } = await noteRunner(cwd, manager);
		await notes(appendRequest());
		assert.equal(adoption, true);
		assert.equal(readFileSync(target, "utf8"), "parent\nadded\n");
		assert.equal(readFileSync(source, "utf8"), "parent");
		assert.equal(statSync(source).mode & 0o222, 0);
	},
);

await test("preparing a missing edit leaves no fork manifest, and invalid paths leave core hooks alone", async (t) => {
	const { cwd, root } = workspace(t);
	const manager = SessionManager.inMemory(cwd);
	const binding = forkBinding(manager, root);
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

await test("fallback adoption never overwrites a concurrent writer and cleans up its own failed copy", async (t) => {
	const { cwd, root } = workspace(t);
	const binding = forkBinding(SessionManager.inMemory(cwd), root);
	const source = { root, scope: "", path: "task.md" };
	const target = join(root, binding.scope, source.path);
	writeFileSync(join(root, source.path), "inherited");
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	let competing = true;
	const { open, rename } = fsPromises;
	const createWinner = () => writeFileSync(target, "concurrent edit", { flag: "wx" });
	const opens = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		if (args[0] === target && competing) {
			createWinner();
		}
		const handle = await open(...args);
		if (args[0] === target) {
			handle.sync = () =>
				Promise.reject(Object.assign(new Error("copy I/O failure"), { code: "EIO" }));
		}
		return handle;
	});
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			if (args[1] === target && competing) {
				createWinner();
			}
			await rename(...args);
		},
	);
	observe(t, () => {
		links.mock.restore();
		opens.mock.restore();
		renames.mock.restore();
	});
	const note = { path: source.path, source, lineage: source, anchors: [] };
	const lostRace = await adoptNote(binding, note);
	assert.equal(lostRace.kind, "failed");
	assert.match(lostRace.error.message, /EEXIST/u);
	assert.equal(readFileSync(target, "utf8"), "concurrent edit");
	unlinkSync(target);
	competing = false;
	const failed = await adoptNote(binding, note);
	assert.equal(failed.kind, "failed");
	assert.match(failed.error.message, /copy I\/O failure/u);
	assert.equal(existsSync(target), false);
});

await test("fallback adoption reports a synced private copy left by a close failure", async (t) => {
	const { cwd, root } = workspace(t);
	const binding = forkBinding(SessionManager.inMemory(cwd), root);
	const source = { root, scope: "", path: "task.md" };
	const target = join(root, binding.scope, source.path);
	writeFileSync(join(root, source.path), "inherited");
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	const failure = Object.assign(new Error("close I/O failure"), { code: "EIO" });
	const { open } = fsPromises;
	const opens = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (args[0] === target && args[1] === "wx") {
			const sync = handle.sync.bind(handle);
			const close = handle.close.bind(handle);
			let synced = false;
			handle.sync = async () => {
				await sync();
				synced = true;
			};
			handle.close = async () => {
				await close();
				assert.ok(synced, "the destination was synced before close");
				throw failure;
			};
		}
		return handle;
	});
	observe(t, () => {
		links.mock.restore();
		opens.mock.restore();
	});
	const result = await adoptNote(binding, {
		path: source.path,
		source,
		lineage: source,
		anchors: [],
	});
	assert.equal(result.kind, "unverified");
	assert.equal(result.error, failure);
	assert.equal(readFileSync(target, "utf8"), "inherited");
});

await test("a keyed append with a directory I/O error retries the durability barrier before committing", async (t) => {
	const { cwd, root } = workspace(t);
	const { notes } = await noteRunner(cwd);
	const directory = join(root, "nested");
	mkdirSync(directory);
	const target = join(directory, "task.md");
	writeFileSync(target, "original");
	const { open } = fsPromises;
	let syncs = 0;
	const opens = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (args[0] === directory) {
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				if (++syncs <= 2) {
					throw Object.assign(new Error("directory I/O failure"), { code: "EIO" });
				}
				await sync();
			};
		}
		return handle;
	});
	observe(t, () => opens.mock.restore());
	const request = appendRequest("nested/task.md");
	for (let i = 0; i < 2; i++) {
		await assert.rejects(notes(request), { code: "EIO" });
		assert.equal(readFileSync(target, "utf8"), "original\nadded\n");
		assert.ok(readdirSync(root).some((name) => name.startsWith(".posthorse-append-intent-")));
		assert.equal(existsSync(join(root, receiptName("retry"))), false);
	}
	await notes(request);
	assert.equal(syncs, 3);
	assert.equal(readFileSync(target, "utf8"), "original\nadded\n");
	assert.equal(existsSync(join(root, receiptName("retry"))), true);
});

await test("snapshot copies, first manifests, and adoption updates sync their staged data", async (t) => {
	const { cwd, root } = workspace(t);
	const initial = forkBinding(SessionManager.inMemory(cwd), root);
	const fork = forkBinding(SessionManager.inMemory(cwd), root);
	const source = { root, scope: "", path: "task.md" };
	writeFileSync(join(root, source.path), "parent");
	const { open, link, rename, writeFile } = fsPromises;
	const synced = new Set<unknown>();
	const durableManifests = new Set<unknown>();
	const opens = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		const sync = handle.sync.bind(handle);
		handle.sync = async () => {
			await sync();
			synced.add(args[0]);
		};
		return handle;
	});
	const links = t.mock.method(fsPromises, "link", async (...args: Parameters<typeof link>) => {
		assert.ok(synced.has(args[0]));
		await link(...args);
	});
	const writes = t.mock.method(
		fsPromises,
		"writeFile",
		async (...args: Parameters<typeof writeFile>) => {
			const [file, , options] = args;
			await writeFile(...args);
			if (typeof options === "object" && options?.flush === true) {
				durableManifests.add(file);
			}
		},
	);
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			const [from, to] = args;
			if (to === dirname(join(root, initial.scope))) {
				assert.ok(durableManifests.has(join(String(from), "manifest.json")));
			}
			if (to === join(dirname(join(root, fork.scope)), "manifest.json")) {
				assert.ok(synced.has(from));
			}
			await rename(...args);
		},
	);
	observe(t, () => {
		for (const method of [opens, links, writes, renames]) {
			method.mock.restore();
		}
	});
	const note = { path: source.path, source, lineage: source, anchors: [] };
	const copied = await snapshot(initial, [note]);
	await ensureManifest(fork);
	await saveAdoption(fork, requireValue(copied.seeds[0]));
	assert.equal(links.mock.callCount(), 2);
	assert.equal(
		(await readManifest(join(root, fork.scope)))?.seeds[0]?.digest,
		hash("sha256", "parent"),
	);
});

await test("Windows claim contention can interrupt marker reads and atomic takeover without stranding the claim", async (t) => {
	const { cwd } = workspace(t);
	const claim = join(cwd, "publish.claim");
	await withPublicationClaim(claim, async () => {
		/* Warm this process's publisher identity. */
	});
	mkdirSync(claim);
	const marker = `${process.pid}-12345678-abcd-1234-abcd-123456789abc`;
	writeFileSync(join(claim, marker), "previous-process");
	const platform = requireValue(Object.getOwnPropertyDescriptor(process, "platform"));
	Object.defineProperty(process, "platform", { value: "win32" });
	t.after(() => {
		Object.defineProperty(process, "platform", platform);
	});
	const { readdir, lstat, rename } = fsPromises;
	const retries: string[] = [];
	const failOnce = (code: string) => {
		assert.deepEqual(readdirSync(claim), [marker]);
		if (!retries.includes(code)) {
			retries.push(code);
			throw Object.assign(new Error("transient sharing contention"), { code });
		}
	};
	const listings = t.mock.method(fsPromises, "readdir", (path: string) => {
		if (path === claim) {
			failOnce("EPERM");
		}
		return readdir(path);
	});
	const stats = t.mock.method(fsPromises, "lstat", (...args: Parameters<typeof lstat>) => {
		if (args[0] === join(claim, marker)) {
			failOnce("EACCES");
		}
		return lstat(...args);
	});
	const renames = t.mock.method(fsPromises, "rename", (...args: Parameters<typeof rename>) => {
		if (args[0] === join(claim, marker)) {
			failOnce("EBUSY");
		}
		return rename(...args);
	});
	observe(t, () => {
		for (const method of [listings, stats, renames]) {
			method.mock.restore();
		}
	});
	await withPublicationClaim(claim, async () => {
		assert.equal(readdirSync(claim).length, 1);
		assert.notEqual(readdirSync(claim)[0], marker);
	});
	assert.deepEqual(retries, ["EPERM", "EACCES", "EBUSY"]);
	assert.equal(existsSync(claim), false);
});
