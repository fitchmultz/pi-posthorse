import { strict as assert } from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
	realpathSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { fixtureTempRoot } from "../harness.ts";
import { setup, toolText, notesIn, run } from "../posthorse-helpers.ts";
import { noteMutationTarget } from "../../src/note-scopes.ts";
import { withNoteMutationClaim } from "../../src/note-snapshots.ts";
import {
	temporaryNotes,
	noteRunner,
	observeNotesFs,
	notesTempDirectory,
	appendRequest,
	receiptName,
} from "./notes-test-helpers.ts";
import { hash } from "node:crypto";
import fsPromises from "node:fs/promises";

await test("append reads only the final byte, including queued appends to an unterminated note", async (t) => {
	const cwd = notesTempDirectory(t);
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
	const cwd = notesTempDirectory(t);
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
	const cwd = notesTempDirectory(t);
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const write = (content: string) => notes(cwd, { op: "write", path: "task.md", content });
	const [, cleared] = await Promise.all([write("private"), write("")]);
	const path = join(cwd, ".pi", "notes", "task.md");
	assert.equal(toolText(cleared), `Wrote ${path}`);
	assert.equal(readFileSync(path, "utf8"), "");
	assert.equal(toolText(await notes(cwd, { op: "read", path })), `File: ${path}\n`);
});

await test("note replacement keeps the existing checkpoint on a real file-size failure", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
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
});

await test("appends from concurrent Pi processes never merge records", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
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
});

await test("an aborted append leaves the other publisher's claim intact", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const { notes } = await noteRunner(cwd);
	const scope = { root, scope: "" };
	const { targetHash } = noteMutationTarget(scope, "task.md");
	const claim = join(root, `.posthorse-append-claim-${targetHash}`);
	const target = join(root, "task.md");
	const controller = new AbortController();
	const waiting = Promise.withResolvers<undefined>();
	const { readdir } = fsPromises;
	const listings = t.mock.method(fsPromises, "readdir", (path: string) => {
		if (path === claim) {
			waiting.resolve(undefined);
		}
		return readdir(path);
	});
	observeNotesFs(t, () => listings.mock.restore());
	await withNoteMutationClaim(scope, targetHash, target, async () => {
		const append = notes(appendRequest(), controller.signal);
		await Promise.race([waiting.promise, append]);
		controller.abort();
		await assert.rejects(append, { name: "AbortError" });
		assert.equal(readdirSync(claim).length, 1);
		assert.equal(existsSync(target), false);
	});
	await notes(appendRequest());
	assert.equal(readFileSync(target, "utf8"), "added\n");
	assert.equal(existsSync(claim), false);
});

await test("an aborted append settles before the local mutation queue is released", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const { notes } = await noteRunner(cwd);
	const target = join(root, "task.md");
	writeFileSync(target, "publisher\n");
	const { later } = await withFileMutationQueue(target, async () => {
		const waiting = Promise.withResolvers<undefined>();
		const { realpath } = fsPromises;
		const lookups = t.mock.method(
			fsPromises,
			"realpath",
			async (...args: Parameters<typeof realpath>) => {
				const result = await realpath(...args);
				if (args[0] === target) {
					waiting.resolve(undefined);
				}
				return result;
			},
		);
		observeNotesFs(t, () => lookups.mock.restore());
		const controller = new AbortController();
		const pending = notes(appendRequest(), controller.signal);
		await Promise.race([waiting.promise, pending]);
		controller.abort();
		await assert.rejects(
			Promise.race([pending, setImmediate()]),
			{ name: "AbortError" },
			"cancellation must settle while the publisher still owns the queue",
		);
		assert.equal(readFileSync(target, "utf8"), "publisher\n");
		return { later: notes({ ...appendRequest(), content: "later" }) };
	});
	await later;
	assert.equal(readFileSync(target, "utf8"), "publisher\nlater\n");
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

await test(
	"an append requeues when its alias retargets while the original target is queued",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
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
		observeNotesFs(t, () => {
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

await test(
	"receipt publication refuses a symlink installed after the mutation",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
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
		observeNotesFs(t, () => renames.mock.restore());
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
		const { cwd, root } = temporaryNotes(t);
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
		observeNotesFs(t, () => {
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

await test("a failed keyed note rename and an abort after publishing an intent leave the key reusable", async (t) => {
	const { cwd, root } = temporaryNotes(t);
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
	observeNotesFs(t, () => renames.mock.restore());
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
	const { cwd, root } = temporaryNotes(t);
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
	observeNotesFs(t, () => {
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
	const { cwd, root } = temporaryNotes(t);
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
	observeNotesFs(t, () => renames.mock.restore());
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
	observeNotesFs(t, () => listings.mock.restore());
	await notes({ op: "append", path: "task.md", content: "next" });
	assert.equal(readFileSync(path, "utf8"), "added\nnext\n");
});

await test("keyed clear receipts replay without wiping later writes or directory collisions", async () => {
	using directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	const dir = realpathSync(directory.path);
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
	assert.equal(readdirSync(target).length, 0, "replayed receipt does not write into a directory");
	await assert.rejects(
		notes({ op: "write", path: "replayed.md", content: "new" }),
		/is a directory or other non-regular file/u,
	);
});

await test("a keyed append with a directory I/O error retries the durability barrier before committing", async (t) => {
	const { cwd, root } = temporaryNotes(t);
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
	observeNotesFs(t, () => opens.mock.restore());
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
