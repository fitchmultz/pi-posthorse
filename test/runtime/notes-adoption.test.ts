import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
	statSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import pathModule, { join } from "node:path";
import { test, mock } from "node:test";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import { notesDir as resolveNotesDir } from "../../src/files.ts";
import {
	forkScope,
	isCaseInsensitiveNotesRoot,
	noteMutationTarget,
	NOTES_BINDING,
} from "../../src/note-scopes.ts";
import {
	adoptNote,
	ensureManifest,
	readManifest,
	saveAdoption,
	snapshot,
	withNoteMutationClaim,
} from "../../src/note-snapshots.ts";
import { setup, toolText, run } from "../posthorse-helpers.ts";
import {
	temporaryNotes,
	forkBindingOf,
	noteRunner,
	observeNotesFs,
	appendRequest,
	notesTempDirectory,
} from "./notes-test-helpers.ts";

await test("fork appends preserve the parent and refresh adopted copy groups", async (t) => {
	const cwd = notesTempDirectory(t);
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "task"), "parent");
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.newSession({ parentSession: join(cwd, "parent.jsonl") });
	const owner = requireValue(sessionManager.getHeader());
	const scope = forkScope(owner);
	sessionManager.appendCustomEntry(NOTES_BINDING, {
		version: 1,
		kind: "fork",
		owner,
		root,
		scope,
		source: { root, scope: "" },
		seeds: [],
		absent: [],
	});
	const { tools, context } = await setup();
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, { ...context, cwd, sessionManager });
	const list = async () => toolText(await notes({ op: "list" }));
	const write = (content: string) => notes({ op: "write", path: "task", content });
	const manifest = join(root, scope, "..", "manifest.json");
	await list();
	await notes({ op: "append", path: "task", content: "child" });
	assert.equal(readFileSync(join(root, scope, "task"), "utf8"), "parent\nchild\n");
	assert.equal(readFileSync(join(root, "task"), "utf8"), "parent");
	await write("parent");
	assert.match(await list(), /task \[current; read .+; identical copies:/u);
	// Moving the directory away and back preserves the file's inode and timestamps.
	const parked = join(cwd, "parked");
	renameSync(join(root, scope), parked);
	assert.doesNotMatch(await list(), /identical copies/u);
	renameSync(parked, join(root, scope));
	assert.match(await list(), /identical copies/u);
	await write("edited");
	assert.doesNotMatch(await list(), /identical copies/u);
	writeFileSync(join(root, "task"), "edited");
	const failed = mock.method(fs, "createReadStream", () => {
		throw new Error("transient read failure");
	});
	syncBuiltinESMExports();
	try {
		assert.match(await list(), /Duplicate comparison unavailable.+transient read failure/u);
	} finally {
		failed.mock.restore();
		syncBuiltinESMExports();
	}
	assert.match(await list(), /task \[current; read .+; identical copies:/u);
	const alias = join(root, scope, "alias");
	const outside = join(cwd, "redirect");
	symlinkSync(join(root, scope, "task"), outside);
	symlinkSync(outside, alias);
	assert.match(await list(), /alias \[current/u);
	unlinkSync(outside);
	symlinkSync(join(root, "task"), outside);
	assert.match(await list(), /Not indexed: alias outside private notes scope/u);
	unlinkSync(outside);
	symlinkSync(join(root, scope, "task"), outside);
	assert.doesNotMatch(await list(), /Not indexed/u);
	writeFileSync(manifest, "{}");
	await assert.rejects(write("blocked"), /Preserving unexpected notes manifest/u);
});

await test("concurrent inherited edits claim one physical target before copying through aliases", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const sessionManager = SessionManager.inMemory(cwd);
	const binding = forkBindingOf(sessionManager, root);
	sessionManager.appendCustomEntry(NOTES_BINDING, binding);
	writeFileSync(join(root, "Task.md"), "borrowed");
	const alias = join(cwd, "alias");
	symlinkSync(root, alias, "junction");
	const { handlers, context: base } = await setup();
	const context = { ...base, cwd, sessionManager };
	const call = requireValue(handlers.get("tool_call"));
	const directory = join(root, binding.scope);
	const inside = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const { open } = fsPromises;
	const copies = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		if (args[0] === join(root, "Task.md")) {
			inside.resolve(undefined);
			await release.promise;
		}
		return open(...args);
	});
	syncBuiltinESMExports();
	const edit = async (path: string) =>
		call(
			{
				toolName: "edit",
				toolCallId: path,
				input: { path, oldText: "borrowed", newText: "edited" },
			},
			context,
		);
	const first = edit(join(directory, "Task.md"));
	let second: Promise<unknown> | undefined;
	try {
		await Promise.race([inside.promise, first]);
		const hasClaim = readdirSync(directory).some((name) =>
			name.startsWith(".posthorse-append-claim-"),
		);
		const spelling = isCaseInsensitiveNotesRoot(root) ? "task.md" : "Task.md";
		second = edit(join(alias, binding.scope, spelling));
		release.resolve(undefined);
		await Promise.all([first, second]);
		assert.ok(hasClaim, "the adoption is inside the physical mutation claim");
		assert.equal(
			copies.mock.calls.filter(({ arguments: [file] }) => file === join(root, "Task.md"))
				.length,
			1,
		);
		assert.equal(readFileSync(join(directory, "Task.md"), "utf8"), "borrowed");
	} finally {
		release.resolve(undefined);
		await Promise.allSettled([first, second]);
		copies.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("aborted inherited edits stop waiting but finish accounting for a published private copy", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const sessionManager = SessionManager.inMemory(cwd);
	const binding = forkBindingOf(sessionManager, root);
	sessionManager.appendCustomEntry(NOTES_BINDING, binding);
	const path = "task.md";
	const source = join(root, path);
	const directory = join(root, binding.scope);
	const target = join(directory, path);
	const { targetHash } = noteMutationTarget(binding, path);
	const claim = join(directory, `.posthorse-append-claim-${targetHash}`);
	writeFileSync(source, "inherited");
	const { handlers, context } = await setup();
	const call = requireValue(handlers.get("tool_call"));
	const edit = async (id: string, signal: AbortSignal) => {
		const ctx = { ...context, cwd, sessionManager, signal };
		await call(
			{
				toolName: "edit",
				toolCallId: id,
				input: { path: target, oldText: "inherited", newText: "edited" },
			},
			ctx,
		);
	};
	const waiting = Promise.withResolvers<undefined>();
	const afterPublish = new AbortController();
	const { readdir, stat } = fsPromises;
	const listings = t.mock.method(fsPromises, "readdir", (file: string) => {
		if (file === claim) {
			waiting.resolve(undefined);
		}
		return readdir(file);
	});
	const stats = t.mock.method(fsPromises, "stat", async (...args: Parameters<typeof stat>) => {
		const info = await stat(...args);
		if (args[0] === target) {
			afterPublish.abort();
		}
		return info;
	});
	observeNotesFs(t, () => {
		listings.mock.restore();
		stats.mock.restore();
	});
	await withNoteMutationClaim(binding, targetHash, target, async () => {
		const controller = new AbortController();
		const pending = edit("waiting", controller.signal);
		await Promise.race([waiting.promise, pending]);
		controller.abort();
		await assert.rejects(pending, { name: "AbortError" });
		assert.equal(readdirSync(claim).length, 1);
		assert.equal(existsSync(target), false);
	});
	await edit("publishing", afterPublish.signal);
	assert.equal(afterPublish.signal.aborted, true);
	assert.equal(readFileSync(target, "utf8"), "inherited");
	assert.equal(readFileSync(source, "utf8"), "inherited");
	assert.equal((await readManifest(directory))?.seeds[0]?.digest, hash("sha256", "inherited"));
	assert.equal(existsSync(claim), false);
});

await test("concurrent processes merge adoption seeds and replace case aliases on insensitive roots", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
	const script = `
		import { saveAdoption } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		const binding = JSON.parse(process.argv[1]);
		for (let i = 0; i < 4; i++) {
			const path = process.argv[2] + i + ".md";
			const address = { root: binding.root, scope: "", path };
			await saveAdoption(binding, { path, source: address, lineage: address, digest: "", identity: { size: 0, mtimeMs: 0, ctimeMs: 0, ino: 0, dev: 0 }, anchors: [] });
		}
	`;
	const prefixes = ["a", "b", "c", "d"];
	const results = await Promise.allSettled(
		prefixes.map((prefix) =>
			promisify(execFile)(
				process.execPath,
				["--input-type=module", "-e", script, JSON.stringify(binding), prefix],
				{ timeout: 15_000 },
			),
		),
	);
	for (const result of results) {
		assert.equal(
			result.status,
			"fulfilled",
			result.status === "rejected" ? String(result.reason) : undefined,
		);
	}
	const directory = join(root, binding.scope);
	const manifest = requireValue(await readManifest(directory));
	const expected = prefixes.flatMap((prefix) =>
		Array.from({ length: 4 }, (_, i) => `${prefix}${i}.md`),
	);
	assert.deepEqual(manifest.seeds.map(({ path }) => path).sort(), expected);
	if (isCaseInsensitiveNotesRoot(root)) {
		const first = requireValue(manifest.seeds[0]);
		const renamed = first.path.toUpperCase();
		await saveAdoption(binding, { ...first, path: renamed });
		const seeds = requireValue(await readManifest(directory)).seeds.map(({ path }) => path);
		assert.equal(seeds.length, expected.length);
		assert.ok(seeds.includes(renamed));
	}
});

await test("snapshot publication accepts a same-owner winner after a denied rename", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
	const scope = join(root, binding.scope);
	const container = pathModule.dirname(scope);
	const address = { root, scope: "", path: "task.md" };
	writeFileSync(join(root, address.path), "parent");
	const winner = { ...binding, absent: ["already-deleted.md"] };
	const { rename } = fsPromises;
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			if (args[1] === container) {
				mkdirSync(scope, { recursive: true });
				writeFileSync(join(container, "manifest.json"), JSON.stringify(winner));
				throw Object.assign(new Error("winner published first"), { code: "EACCES" });
			}
			await rename(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		assert.deepEqual(
			await snapshot(binding, [
				{ path: address.path, source: address, lineage: address, anchors: [] },
			]),
			winner,
		);
		assert.deepEqual(readdirSync(pathModule.dirname(container)), [
			pathModule.basename(container),
		]);
	} finally {
		renames.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("failed exclusive copies leave neither truncated private notes nor checkout shadows", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
	const address = { root, scope: "", path: "task.md" };
	const target = join(root, binding.scope, address.path);
	writeFileSync(join(root, address.path), "parent");
	const failure = Object.assign(new Error("injected short copy"), { code: "EIO" });
	const { open } = fsPromises;
	const copies = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (
			pathModule.dirname(String(args[0])) === pathModule.dirname(target) &&
			args[1] === "wx"
		) {
			const write = handle.writeFile.bind(handle);
			handle.writeFile = async () => {
				await write("partial");
				throw failure;
			};
		}
		return handle;
	});
	syncBuiltinESMExports();
	try {
		assert.deepEqual(
			await adoptNote(binding, {
				path: address.path,
				source: address,
				lineage: address,
				anchors: [],
			}),
			{ kind: "failed", error: failure },
		);
		assert.equal(existsSync(target), false);
	} finally {
		copies.mock.restore();
		syncBuiltinESMExports();
	}

	const checkout = join(cwd, ".pi", "git", "example", "tool");
	const local = join(checkout, ".pi", "notes", "task.md");
	const moved = join(
		cwd,
		".pi",
		"package-notes",
		hash("sha256", "example/tool", "hex"),
		"notes",
		"task.md",
	);
	mkdirSync(join(checkout, ".git"), { recursive: true });
	mkdirSync(pathModule.dirname(local), { recursive: true });
	mkdirSync(pathModule.dirname(moved), { recursive: true });
	writeFileSync(local, "original");
	const links = t.mock.method(fs, "linkSync", () => {
		throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
	});
	const write = fs.writeFileSync;
	const migrations = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
		if (typeof args[0] === "number") {
			write(args[0], "partial");
			throw failure;
		}
		write(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => resolveNotesDir(checkout, join(cwd, "agent")), failure);
		assert.equal(existsSync(moved), false);
		assert.equal(readFileSync(local, "utf8"), "original");
	} finally {
		migrations.mock.restore();
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("a vanished copy source cannot unlink an already published private or checkout note", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
	const address = { root, scope: "", path: "task.md" };
	const source = join(root, address.path);
	const target = join(root, binding.scope, address.path);
	mkdirSync(pathModule.dirname(target), { recursive: true });
	writeFileSync(source, "parent");
	writeFileSync(target, "private checkpoint");
	const { open } = fsPromises;
	const copies = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		if (args[0] === source) {
			unlinkSync(source);
		}
		return open(...args);
	});
	syncBuiltinESMExports();
	try {
		const result = await adoptNote(binding, {
			path: address.path,
			source: address,
			lineage: address,
			anchors: [],
		});
		assert.equal(result.kind, "failed");
		assert.match(result.error.message, /ENOENT/u);
		assert.equal(readFileSync(target, "utf8"), "private checkpoint");
	} finally {
		copies.mock.restore();
		syncBuiltinESMExports();
	}

	const checkout = join(cwd, ".pi", "git", "example", "tool");
	const local = join(checkout, ".pi", "notes", "task.md");
	const moved = join(
		cwd,
		".pi",
		"package-notes",
		hash("sha256", "example/tool", "hex"),
		"notes",
		"task.md",
	);
	mkdirSync(join(checkout, ".git"), { recursive: true });
	mkdirSync(pathModule.dirname(local), { recursive: true });
	mkdirSync(pathModule.dirname(moved), { recursive: true });
	writeFileSync(local, "old checkout note");
	writeFileSync(moved, "live checkpoint");
	const links = t.mock.method(fs, "linkSync", (staged: string) => {
		if (staged !== local) {
			unlinkSync(staged);
		}
		throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
	});
	syncBuiltinESMExports();
	try {
		assert.equal(resolveNotesDir(checkout, join(cwd, "agent")), pathModule.dirname(moved));
		assert.equal(links.mock.callCount(), 2);
		assert.equal(readFileSync(moved, "utf8"), "live checkpoint");
		assert.equal(readFileSync(local, "utf8"), "old checkout note");
	} finally {
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

await test(
	"no-link adoption uses exclusive creation and syncs the complete owner-writable copy",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const manager = SessionManager.inMemory(cwd);
		const binding = forkBindingOf(manager, root);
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
		observeNotesFs(t, () => {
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

await test("fallback adoption never overwrites a concurrent writer and cleans up its own failed copy", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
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
	observeNotesFs(t, () => {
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
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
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
	observeNotesFs(t, () => {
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
