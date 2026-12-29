import { strict as assert } from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	type StatOptions,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import pathModule, { join, relative, sep } from "node:path";
import { test, mock } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createEditTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { isCallable, requireValue, record, stringValue } from "../harness.ts";
import { forkScope, NOTES_BINDING } from "../../src/note-scopes.ts";
import { ensureManifest } from "../../src/note-snapshots.ts";
import { setup, toolText, run, notesIn } from "../posthorse-helpers.ts";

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

await test("folder pages and local writes reuse siblings, including their search misses", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-siblings-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, ".pi", "notes");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const list = async (path?: string) => toolText(await notes(cwd, { op: "list", path }));
	const search = async () => toolText(await notes(cwd, { op: "search", query: "found" }));
	for (const name of ["left/a", "left/b", "right/deep/😀", "right/deep/z"]) {
		await notes(cwd, { op: "write", path: name, content: "old" });
		utimesSync(join(root, name), 1, 1);
	}
	const first = await list();
	const folder = [first.split("\n")[0], ...first.split("\n").slice(3)].join("\n");
	assert.match(await search(), /No notes match/u);
	const listing = mock.method(fsPromises, "readdir");
	const reads = mock.method(fsPromises, "readFile");
	syncBuiltinESMExports();
	try {
		assert.equal(await list("right"), folder);
		await notes(cwd, { op: "write", path: "left/a", content: "new" });
		await list();
		await notes(cwd, { op: "append", path: "left/a", content: "found" });
		assert.equal(await search(), "left/a:2: found");
		assert.equal(await list("right"), folder);
		assert.equal(
			listing.mock.calls.some(({ arguments: [path] }) =>
				String(path).startsWith(join(root, "right")),
			),
			false,
		);
		assert.deepEqual(
			reads.mock.calls.map(({ arguments: [path] }) => path),
			[join(root, "left/a")],
		);
	} finally {
		listing.mock.restore();
		reads.mock.restore();
		syncBuiltinESMExports();
	}
	writeFileSync(join(root, "right/deep/z"), "found");
	assert.match(await search(), /right\/deep\/z:1: found/u);
	const cold = await setup();
	for (const offset of [0, 1, folder.indexOf("😀") - folder.indexOf("\n")]) {
		const params = { op: "list", path: "right", offset, limit: 1 };
		assert.deepEqual(
			await notes(cwd, params),
			await notesIn(cold.tools, cold.context)(cwd, params),
		);
	}
});

await test("a malformed fork header rejects note ownership before creating a scope", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-header-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.newSession({ parentSession: join(cwd, "parent.jsonl") });
	const header = requireValue(sessionManager.getHeader());
	t.mock.method(sessionManager, "getHeader", () => ({ ...header, timestamp: "not a date" }));
	const { tools, context } = await setup();
	await assert.rejects(
		run(tools, "notes", { op: "list" }, { ...context, cwd, sessionManager }),
		/invalid session timestamp/iu,
	);
	assert.equal(existsSync(join(cwd, ".pi", "notes", ".forks")), false);
});

await test("concurrent first writes in a fork never read a partial manifest", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-publish-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.newSession({ parentSession: join(cwd, "parent.jsonl") });
	const scope = join(cwd, ".pi", "notes", forkScope(requireValue(sessionManager.getHeader())));
	const { tools, context } = await setup();
	const write = (path: string) =>
		requireValue(tools.get("notes")).execute(
			path,
			{ op: "write", path, content: path },
			undefined,
			{ ...context, cwd, sessionManager },
		);
	// Pause the first exclusive write after creation, before any bytes are visible.
	const { writeFile } = fsPromises;
	const writing = mock.method(
		fsPromises,
		"writeFile",
		async (...args: Parameters<typeof writeFile>) => {
			writing.mock.restore();
			syncBuiltinESMExports();
			const [path, data, options] = args;
			assert.equal(typeof path, "string");
			const handle = await fsPromises.open(stringValue(path), "wx");
			try {
				await write("second");
				await handle.writeFile(data, options);
			} finally {
				await handle.close();
			}
		},
	);
	syncBuiltinESMExports();
	try {
		await write("first");
	} finally {
		writing.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(readdirSync(scope).sort(), ["first", "second"]);
	assert.deepEqual(readdirSync(join(scope, "..")).sort(), ["manifest.json", "notes"]);
});

await test("existing manifests skip the identity probe and a slow probe shares the claim deadline", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-deadline-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: [],
	};
	const path = join(root, scope, "..", "manifest.json");
	mkdirSync(join(root, scope, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(binding));
	// An isolated publisher has no cached identity. Advance its clock at the initial
	// stat and probe instead of measuring subprocess startup or scheduler delay.
	const script = `
		import assert from "node:assert/strict";
		import child from "node:child_process";
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { ensureManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		const binding = JSON.parse(process.argv[1]);
		const path = process.argv[2];
		let now = 0;
		const probes = [];
		Object.defineProperty(process, "platform", { value: "win32" });
		performance.now = () => now;
		const stat = fs.lstat;
		fs.lstat = (file, ...args) => {
			if (file === path) now += 100;
			return stat(file, ...args);
		};
		fs.link = async () => { throw Object.assign(new Error("no links"), {code:"EPERM"}); };
		child.execFile = (file, args, options) => {
			probes.push(options.timeout);
			now += options.timeout;
			throw new Error("probe timed out");
		};
		syncBuiltinESMExports();
		await ensureManifest(binding);
		assert.deepEqual(probes, []);
		await fs.unlink(path);
		await ensureManifest(binding);
		assert.equal(await fs.readFile(path, "utf8"), JSON.stringify(binding));
		assert.deepEqual(probes, [900]);
		await fs.unlink(path);
		await fs.mkdir(path + ".claim");
		await fs.writeFile(path + ".claim/" + process.ppid + "-" + crypto.randomUUID(), "live owner");
		await assert.rejects(ensureManifest(binding), {code:"EBUSY"});
		assert.deepEqual(probes, [900, 900]);
	`;
	await promisify(execFile)(
		process.execPath,
		["--input-type=module", "-e", script, JSON.stringify(binding), path],
		{ timeout: 15000 },
	);
});

await test("a short in-flight identity probe cannot degrade a concurrent fork or its own retry", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-concurrent-identity-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: [],
	};
	const script = `
		import assert from "node:assert/strict";
		import child from "node:child_process";
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { join } from "node:path";
		import { promisify } from "node:util";
		import { ensureManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		const first = JSON.parse(process.argv[1]);
		const second = {...first, root:join(first.root, "second")};
		const path = b => join(b.root, b.scope, "..", "manifest.json");
		const started = Promise.withResolvers();
		const resume = Promise.withResolvers();
		const probes = [];
		const identities = [];
		let now = 0;
		Object.defineProperty(process, "platform", { value: "win32" });
		performance.now = () => now;
		const { lstat, mkdir, rename } = fs;
		fs.lstat = async (file, ...args) => {
			// Both probes request 900 ms, but the second deadline is 100 ms later.
			if (file === path(first) || file === path(second)) now += 100;
			try {
				return await lstat(file, ...args);
			} finally {
				// Let the second caller request its identity before completing the first.
				if (file === path(second)) setImmediate(resume.resolve);
			}
		};
		fs.link = async () => { throw Object.assign(new Error("no links"), {code:"EPERM"}); };
		let raced = false;
		fs.mkdir = async (file, ...args) => {
			if (file === path(first) + ".claim" && !raced) {
				raced = true;
				throw Object.assign(new Error("another writer"), {code:"EEXIST"});
			}
			return mkdir(file, ...args);
		};
		fs.rename = async (from,to) => {
			if (to.startsWith(path(first)+".claim") || to.startsWith(path(second)+".claim")) {
				identities.push(await fs.readFile(from,"utf8"));
			}
			return rename(from,to);
		};
		child.execFile = Object.assign(() => {}, { [promisify.custom]: async (file,args,options) => {
			probes.push(options.timeout);
			if (probes.length === 1) {
				started.resolve();
				await resume.promise;
				throw new Error("probe failed");
			}
			return {stdout:"verified"};
		}});
		syncBuiltinESMExports();
		const pending = ensureManifest(first);
		await started.promise;
		await Promise.all([pending,ensureManifest(second)]);
		assert.deepEqual(probes,[900,900]);
		assert.deepEqual(identities,["verified","verified"]);
	`;
	await promisify(execFile)(
		process.execPath,
		["--input-type=module", "-e", script, JSON.stringify(binding)],
		{ timeout: 15000 },
	);
});

await test("an earlier fork stops waiting without cancelling a later fork's identity probe", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-shared-deadline-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: [],
	};
	const script = `
		import assert from "node:assert/strict";
		import child from "node:child_process";
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { join } from "node:path";
		import { promisify } from "node:util";
		import { ensureManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		const first = JSON.parse(process.argv[1]);
		const second = {...first, root:join(first.root, "second")};
		const path = b => join(b.root,b.scope,"..","manifest.json");
		const waiting=Promise.withResolvers(), started=Promise.withResolvers(), finish=Promise.withResolvers();
		let now=0, probes=0;
		const identities=[];
		Object.defineProperty(process, "platform", { value: "win32" });
		performance.now=()=>now;
		const { lstat,rename }=fs;
		fs.lstat=async(file,...args)=>{
			if (file===path(first)) {
				waiting.resolve();
				await started.promise;
				now=990;
			}
			return lstat(file,...args);
		};
		fs.link=async()=>{throw Object.assign(new Error("no links"),{code:"EPERM"});};
		fs.rename=async(from,to)=>{
			if (to.startsWith(path(first)+".claim") || to.startsWith(path(second)+".claim")) {
				identities.push(await fs.readFile(from,"utf8"));
			}
			return rename(from,to);
		};
		child.execFile=Object.assign(()=>{}, { [promisify.custom]:async()=>{
			probes++;
			started.resolve();
			await finish.promise;
			return {stdout:"later"};
		}});
		syncBuiltinESMExports();
		const early=ensureManifest(first);
		await waiting.promise;
		now=900;
		const late=ensureManifest(second);
		await early;
		assert.deepEqual(identities,[""]);
		finish.resolve();
		await late;
		assert.deepEqual(identities,["","later"]);
		assert.equal(probes,1);
	`;
	await promisify(execFile)(
		process.execPath,
		["--input-type=module", "-e", script, JSON.stringify(binding)],
		{ timeout: 15000 },
	);
});

for (const code of ["EPERM", "ENOTSUP", "EXDEV"]) {
	await test(`fork manifests publish one complete file when links return ${code}`, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "posthorse-no-links-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const owner = requireValue(SessionManager.inMemory(root).getHeader());
		const scope = forkScope(owner);
		const container = join(root, scope, "..");
		const path = join(container, "manifest.json");
		const links = mock.method(fsPromises, "link", () => {
			throw Object.assign(new Error("no links"), { code });
		});
		const writes = mock.method(fsPromises, "writeFile");
		const renames = mock.method(fsPromises, "rename");
		const copies = mock.method(fsPromises, "copyFile");
		syncBuiltinESMExports();
		try {
			const publish = (name: string) =>
				ensureManifest({
					version: 1,
					kind: "fork",
					owner,
					root,
					scope,
					source: null,
					seeds: [],
					absent: [name],
				});
			await Promise.all([publish("one"), publish("two")]);
			const first = readFileSync(path, "utf8");
			await publish("three");
			assert.equal(readFileSync(path, "utf8"), first);
			assert.deepEqual(readdirSync(container), ["manifest.json"]);
			assert.equal(
				writes.mock.calls.some(({ arguments: [file] }) => file === path),
				false,
			);
			assert.deepEqual(
				renames.mock.calls.map(({ arguments: [, destination] }) =>
					String(destination).startsWith(`${path}.claim${sep}`)
						? `${path}.claim`
						: destination,
				),
				[`${path}.claim`, path],
			);
			assert.equal(copies.mock.callCount(), 0);
		} finally {
			links.mock.restore();
			writes.mock.restore();
			renames.mock.restore();
			copies.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

await test("fork manifest publication preserves the first process's data", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-fork-race-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const container = join(root, scope, "..");
	const binding = { version: 1, kind: "fork", owner, scope, root, source: null, seeds: [] };
	const script = `
			import { ensureManifest, readManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
			const binding = JSON.parse(process.argv[1]);
			await ensureManifest(binding);
			const winner = await readManifest(process.argv[2]);
			console.log(winner.absent[0]);
		`;
	const results = await Promise.allSettled(
		["first", "second"].map((name) =>
			promisify(execFile)(process.execPath, [
				"--input-type=module",
				"-e",
				script,
				JSON.stringify({ ...binding, absent: [name] }),
				join(root, scope),
			]),
		),
	);
	const published = results.map((result) => {
		if (result.status === "rejected") {
			assert.fail(String(result.reason));
		}
		return result.value.stdout.trim();
	});
	assert.equal(published[0], published[1]);
	assert.ok(["first", "second"].includes(requireValue(published[0])));
	assert.deepEqual(readdirSync(container), ["manifest.json"]);
});

await test("without hard links an unmarked legacy claim fails closed and a dead marked claim recovers", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-abandoned-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const container = join(root, scope, "..");
	const manifest = join(container, "manifest.json");
	const claim = `${manifest}.claim`;
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: [],
	} as const;
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	syncBuiltinESMExports();
	try {
		mkdirSync(claim, { recursive: true });
		utimesSync(claim, 1, 1);
		await assert.rejects(ensureManifest(binding), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal((error as NodeJS.ErrnoException).code, "EBUSY");
			assert.match(error.message, /no owner metadata/);
			assert.ok(error.message.includes(claim));
			assert.match(error.message, /remove/);
			return true;
		});
		assert.equal(existsSync(manifest), false);
		assert.deepEqual(readdirSync(claim), []);
		rmSync(claim, { recursive: true });
		await ensureManifest(binding);
		assert.equal(readFileSync(manifest, "utf8"), JSON.stringify(binding));
		unlinkSync(manifest);
		// Missing identity is never evidence of PID reuse, even after a long pause.
		mkdirSync(claim);
		const unknown = join(claim, `${process.pid}-${randomUUID()}`);
		writeFileSync(unknown, "");
		await assert.rejects(ensureManifest(binding), { code: "EBUSY" });
		utimesSync(unknown, 1, 1);
		await assert.rejects(ensureManifest(binding), { code: "EBUSY" });
		assert.ok(existsSync(unknown));
		rmSync(claim, { recursive: true });
		// Exit with the actual fallback claim held, without running its finally block.
		const crash = `
			import fs from "node:fs/promises";
			import { syncBuiltinESMExports } from "node:module";
			import { ensureManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
			fs.link = async () => { throw Object.assign(new Error("no links"), {code:"ENOTSUP"}); };
			const rename = fs.rename;
			fs.rename = (from, to) => {
				if (to === process.argv[2]) process.exit(0);
				return rename(from, to);
			};
			syncBuiltinESMExports();
			await ensureManifest(JSON.parse(process.argv[1]));
			process.exitCode = 1;
		`;
		await promisify(execFile)(process.execPath, [
			"--input-type=module",
			"-e",
			crash,
			JSON.stringify(binding),
			manifest,
		]);
		assert.ok(existsSync(claim));
		await ensureManifest(binding);
		assert.equal(readFileSync(manifest, "utf8"), JSON.stringify(binding));
		assert.equal(existsSync(claim), false);
	} finally {
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

for (const contention of ["claimed", "win32 EPERM"]) {
	await test(`a fallback publisher rechecks for a winner after a claim race (${contention})`, async (t) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-exclusive-")));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const owner = requireValue(SessionManager.inMemory(root).getHeader());
		const scope = forkScope(owner);
		const path = join(root, scope, "..", "manifest.json");
		const binding = {
			version: 1,
			kind: "fork",
			owner,
			scope,
			root,
			source: null,
			seeds: [],
			absent: ["first"],
		} as const;
		const winner = JSON.stringify({ ...binding, absent: ["second"] });
		const links = t.mock.method(fsPromises, "link", () => {
			throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
		});
		const { mkdir } = fsPromises;
		const platform = requireValue(Object.getOwnPropertyDescriptor(process, "platform"));
		const creates = t.mock.method(
			fsPromises,
			"mkdir",
			async (...args: Parameters<typeof mkdir>) => {
				if (args[0] === `${path}.claim`) {
					writeFileSync(path, winner, { flag: "wx" });
					if (contention === "win32 EPERM") {
						Object.defineProperty(process, "platform", { value: "win32" });
						throw Object.assign(new Error("destination exists"), { code: "EPERM" });
					}
				}
				await mkdir(...args);
			},
		);
		syncBuiltinESMExports();
		try {
			await ensureManifest(binding);
			assert.equal(readFileSync(path, "utf8"), winner);
		} finally {
			Object.defineProperty(process, "platform", platform);
			creates.mock.restore();
			links.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

for (const race of ["ENOTEMPTY", "EEXIST", "ENOENT"]) {
	await test(`manifest cleanup preserves a successor after marker removal (${race})`, async (t) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-release-")));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const owner = requireValue(SessionManager.inMemory(root).getHeader());
		const scope = forkScope(owner);
		const path = join(root, scope, "..", "manifest.json");
		const claim = `${path}.claim`;
		const successor = join(claim, `${process.pid}-${randomUUID()}`);
		const binding = {
			version: 1,
			kind: "fork",
			owner,
			scope,
			root,
			source: null,
			seeds: [],
			absent: [],
		} as const;
		const links = t.mock.method(fsPromises, "link", () => {
			throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
		});
		const { rmdir, unlink } = fsPromises;
		const markers = t.mock.method(
			fsPromises,
			"unlink",
			async (file: Parameters<typeof unlink>[0]) => {
				if (race === "ENOENT" && typeof file === "string" && file.startsWith(claim + sep)) {
					unlinkSync(file);
				}
				await unlink(file);
			},
		);
		const cleanup = t.mock.method(
			fsPromises,
			"rmdir",
			async (...args: Parameters<typeof rmdir>) => {
				if (args[0] === claim) {
					assert.deepEqual(readdirSync(claim), []);
					writeFileSync(successor, "next publisher");
					if (race === "EEXIST") {
						throw Object.assign(new Error("successor exists"), { code: "EEXIST" });
					}
				}
				await rmdir(...args);
			},
		);
		syncBuiltinESMExports();
		try {
			await ensureManifest(binding);
			assert.equal(readFileSync(path, "utf8"), JSON.stringify(binding));
			assert.equal(readFileSync(successor, "utf8"), "next publisher");
		} finally {
			markers.mock.restore();
			cleanup.mock.restore();
			links.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

await test("a recycled live PID with a different start time cannot retain a manifest claim", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-recycled-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const path = join(root, scope, "..", "manifest.json");
	const claim = `${path}.claim`;
	mkdirSync(claim, { recursive: true });
	writeFileSync(join(claim, `${process.pid}-${randomUUID()}`), "earlier-process-start");
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	syncBuiltinESMExports();
	try {
		await ensureManifest({
			version: 1,
			kind: "fork",
			owner,
			scope,
			root,
			source: null,
			seeds: [],
			absent: [],
		});
		assert.ok(existsSync(path));
		assert.equal(existsSync(claim), false);
	} finally {
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

for (const window of ["readdir", "unlink", "mkdir"] as const) {
	await test(`losing the stale claim ${window} race accepts the in-flight winner's manifest`, async (t) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-recovery-race-")));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const owner = requireValue(SessionManager.inMemory(root).getHeader());
		const scope = forkScope(owner);
		const container = join(root, scope, "..");
		const path = join(container, "manifest.json");
		const claim = `${path}.claim`;
		const marker = join(claim, `${process.pid}-${randomUUID()}`);
		mkdirSync(claim, { recursive: true });
		writeFileSync(marker, "earlier-process-start");
		const binding = {
			version: 1,
			kind: "fork",
			owner,
			scope,
			root,
			source: null,
			seeds: [],
			absent: ["first"],
		} as const;
		const winner = { ...binding, absent: ["second"] };
		const script = `
		import { once } from "node:events";
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { ensureManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		fs.link = async () => { throw Object.assign(new Error("no links"), { code: "ENOTSUP" }); };
		const rename = fs.rename;
		fs.rename = async (from, to) => {
			if (to === process.argv[2]) {
				const resume = once(process.stdin, "data");
				console.log("claimed");
				await resume;
			}
			return rename(from, to);
		};
		syncBuiltinESMExports();
		const start = once(process.stdin, "data");
		console.log("ready");
		await start;
		await ensureManifest(JSON.parse(process.argv[1]));
	`;
		const links = t.mock.method(fsPromises, "link", () => {
			throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
		});
		const { mkdir, readdir, unlink } = fsPromises;
		// Start the peer before the bounded claim wait; SDK loading is not contention.
		const publishing = promisify(execFile)(
			process.execPath,
			["--input-type=module", "-e", script, JSON.stringify(winner), path],
			{ timeout: 15000 },
		);
		const peer = publishing.child;
		const signal = () => Promise.race([once(requireValue(peer.stdout), "data"), publishing]);
		let started = false;
		const race = async <T>(attempt: () => Promise<T>) => {
			if (started) {
				return attempt();
			}
			started = true;
			try {
				const claimed = signal();
				requireValue(peer.stdin).write("start");
				await claimed;
				assert.equal(existsSync(path), false);
				assert.ok(existsSync(claim));
				const result = await attempt();
				assert.equal(window, "readdir", "The in-flight publisher already owns the claim");
				return result;
			} finally {
				peer.stdin?.end("publish");
			}
		};
		const listings = t.mock.method(fsPromises, "readdir", async (file: string) =>
			window === "readdir" && file === claim ? race(() => readdir(file)) : readdir(file),
		);
		const unlinks = t.mock.method(
			fsPromises,
			"unlink",
			async (file: Parameters<typeof unlink>[0]) =>
				window === "unlink" && file === marker ? race(() => unlink(file)) : unlink(file),
		);
		const mkdirs = t.mock.method(
			fsPromises,
			"mkdir",
			async (...args: Parameters<typeof mkdir>) =>
				window === "mkdir" && args[0] === claim
					? race(() => mkdir(...args))
					: mkdir(...args),
		);
		syncBuiltinESMExports();
		try {
			await signal();
			await ensureManifest(binding);
			assert.ok(started);
			await publishing;
			assert.equal(readFileSync(path, "utf8"), JSON.stringify(winner));
			assert.deepEqual(readdirSync(container), ["manifest.json"]);
		} finally {
			listings.mock.restore();
			unlinks.mock.restore();
			mkdirs.mock.restore();
			links.mock.restore();
			syncBuiltinESMExports();
			if (peer.stdin?.writable === true) {
				peer.kill();
			}
			await publishing;
		}
	});
}

await test("without hard links a slow live publisher retains its claim through publication", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-claim-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const container = join(root, scope, "..");
	const path = join(container, "manifest.json");
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: ["first"],
	} as const;
	const script = `
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { ensureManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		fs.link = async () => { throw Object.assign(new Error("no links"), { code: "ENOTSUP" }); };
		syncBuiltinESMExports();
		try {
			await ensureManifest({ ...JSON.parse(process.argv[1]), absent: ["second"] });
			console.log("published");
		} catch (error) {
			if (error.code !== "EBUSY" || !error.message.includes("Timed out")) throw error;
			console.log("contended");
		}
	`;
	const links = mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	const { rename } = fsPromises;
	const renames = mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			if (args[1] !== path) {
				return rename(...args);
			}
			utimesSync(`${path}.claim`, 1, 1);
			const { stdout } = await promisify(execFile)(
				process.execPath,
				["--input-type=module", "-e", script, JSON.stringify(binding)],
				{ timeout: 15000 },
			);
			assert.equal(stdout.trim(), "contended");
			assert.equal(existsSync(path), false);
			assert.ok(existsSync(`${path}.claim`));
			return rename(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		await ensureManifest(binding);
		assert.equal(
			renames.mock.calls.filter(({ arguments: args }) => args[1] === path).length,
			1,
		);
		assert.equal(readFileSync(path, "utf8"), JSON.stringify(binding));
		assert.deepEqual(readdirSync(container), ["manifest.json"]);
	} finally {
		links.mock.restore();
		renames.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("staging cleanup failure cannot strand an installed manifest claim", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-claim-cleanup-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const container = join(root, scope, "..");
	const path = join(container, "manifest.json");
	const claim = `${path}.claim`;
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: [],
	} as const;
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	const stagingPrefix = join(container, ".staging-");
	const busy = (target: Parameters<typeof rm>[0]) => {
		if (typeof target === "string" && target.startsWith(stagingPrefix)) {
			throw Object.assign(new Error("staging busy"), { code: "EBUSY" });
		}
	};
	const { rm, unlink } = fsPromises;
	const removals = t.mock.method(fsPromises, "rm", async (...args: Parameters<typeof rm>) => {
		busy(args[0]);
		await rm(...args);
	});
	const unlinks = t.mock.method(
		fsPromises,
		"unlink",
		async (...args: Parameters<typeof unlink>) => {
			busy(args[0]);
			await unlink(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		await ensureManifest(binding);
		assert.equal(readFileSync(path, "utf8"), JSON.stringify(binding));
		assert.equal(existsSync(claim), false);
		assert.deepEqual(readdirSync(container), ["manifest.json"]);
	} finally {
		removals.mock.restore();
		unlinks.mock.restore();
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("staging cleanup failure on claim contention preserves the competing manifest", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-claim-contention-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const container = join(root, scope, "..");
	const path = join(container, "manifest.json");
	const claim = `${path}.claim`;
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: ["first"],
	} as const;
	const winner = JSON.stringify({ ...binding, absent: ["second"] });
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	const { mkdir } = fsPromises;
	const creates = t.mock.method(
		fsPromises,
		"mkdir",
		async (...args: Parameters<typeof mkdir>) => {
			if (args[0] === claim) {
				writeFileSync(path, winner, { flag: "wx" });
				throw Object.assign(new Error("claim exists"), { code: "EEXIST" });
			}
			await mkdir(...args);
		},
	);
	const stagingPrefix = join(container, ".staging-");
	const busy = (target: Parameters<typeof rm>[0]) => {
		if (typeof target === "string" && target.startsWith(stagingPrefix)) {
			throw Object.assign(new Error("staging busy"), { code: "EBUSY" });
		}
	};
	const { rm, unlink } = fsPromises;
	const removals = t.mock.method(fsPromises, "rm", async (...args: Parameters<typeof rm>) => {
		busy(args[0]);
		await rm(...args);
	});
	const unlinks = t.mock.method(
		fsPromises,
		"unlink",
		async (...args: Parameters<typeof unlink>) => {
			busy(args[0]);
			await unlink(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		await ensureManifest(binding);
		assert.equal(readFileSync(path, "utf8"), winner);
		assert.equal(existsSync(claim), false);
	} finally {
		creates.mock.restore();
		removals.mock.restore();
		unlinks.mock.restore();
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("manifest claim staging write failure removes the created marker", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-claim-staging-write-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const container = join(root, scope, "..");
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: [],
	} as const;
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	const stagingPrefix = join(container, ".staging-");
	const staged: string[] = [];
	const { open } = fsPromises;
	const opens = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		const [file, flags] = args;
		if (typeof file === "string" && file.startsWith(stagingPrefix) && flags === "wx") {
			staged.push(file);
			const write = handle.writeFile.bind(handle);
			handle.writeFile = async (data, options) => {
				await write(data, options);
				throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
			};
		}
		return handle;
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(ensureManifest(binding), { code: "ENOSPC" });
		assert.equal(staged.length, 1);
		assert.equal(existsSync(requireValue(staged[0])), false);
		assert.deepEqual(readdirSync(container), []);
	} finally {
		opens.mock.restore();
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("manifest claim staging collision preserves another writer's marker", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-claim-staging-collision-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owner = requireValue(SessionManager.inMemory(root).getHeader());
	const scope = forkScope(owner);
	const container = join(root, scope, "..");
	const binding = {
		version: 1,
		kind: "fork",
		owner,
		scope,
		root,
		source: null,
		seeds: [],
		absent: [],
	} as const;
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
	});
	const stagingPrefix = join(container, ".staging-");
	const foreign: string[] = [];
	const { open } = fsPromises;
	const opens = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const [file, flags] = args;
		if (typeof file === "string" && file.startsWith(stagingPrefix) && flags === "wx") {
			writeFileSync(file, "other publisher");
			foreign.push(file);
			throw Object.assign(new Error("staging exists"), { code: "EEXIST" });
		}
		return open(...args);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(ensureManifest(binding), { code: "EEXIST" });
		assert.equal(foreign.length, 1);
		const marker = requireValue(foreign[0]);
		assert.equal(readFileSync(marker, "utf8"), "other publisher");
		assert.deepEqual(readdirSync(container), [relative(container, marker)]);
	} finally {
		opens.mock.restore();
		links.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("fork appends reuse validated manifests and refresh adopted copy groups", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-adopt-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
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
	const streams = mock.method(fs, "createReadStream");
	syncBuiltinESMExports();
	try {
		assert.match(await list(), /identical copies/u);
		assert.ok(
			streams.mock.calls.some(({ arguments: [path] }) => path === join(root, scope, "task")),
		);
	} finally {
		streams.mock.restore();
		syncBuiltinESMExports();
	}
	const search = async () => toolText(await notes({ op: "search", query: "updated" }));
	assert.match(await search(), /No notes match/u);
	const reads = mock.method(fsPromises, "readFile");
	syncBuiltinESMExports();
	try {
		await notes({ op: "append", path: "log", content: "first" });
		assert.match(await search(), /No notes match/u);
		assert.deepEqual(
			reads.mock.calls
				.map(({ arguments: [path] }) => path)
				.filter((path) => typeof path === "string" && path.startsWith(root)),
			[join(root, scope, "log")],
		);
		await write("edited");
		assert.doesNotMatch(await list(), /identical copies/u);
		assert.equal(
			reads.mock.calls.some(({ arguments: [path] }) => path === manifest),
			false,
		);
	} finally {
		reads.mock.restore();
		syncBuiltinESMExports();
	}
	writeFileSync(join(root, "task"), "edited");
	const failed = mock.method(fs, "createReadStream", () => {
		throw new Error("transient read failure");
	});
	syncBuiltinESMExports();
	try {
		assert.match(await list(), /Duplicate comparison unavailable.+transient read failure/u);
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

await test("long ASCII queries find matching lines without exceeding regex limits", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-long-query-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const query = "a".repeat(50_000);
	await notes(cwd, { op: "write", path: "long", content: `first\n${query.toUpperCase()}` });
	assert.match(toolText(await notes(cwd, { op: "search", query })), /^long:2: A+/u);
});

await test("notes search reports truncation even past the last pageable match", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-search-limit-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	await notes(cwd, {
		op: "write",
		path: "log.md",
		content: `hit ${"x".repeat(95)}\n`.repeat(10_000),
	});
	const search = (offset: number) => notes(cwd, { op: "search", query: "hit", offset });
	const page = await search(999_800);
	assert.ok(page.details?.kind === "notes-search" && page.details.page);
	assert.equal(page.details.truncated, true);
	assert.equal(page.details.page.end, page.details.page.total);
	assert.match(toolText(page), /Search truncated at offset 1,000,000; refine the query/u);
	const pastEnd = toolText(await search(page.details.page.end));
	assert.match(pastEnd, /Search truncated at offset 1,000,000; refine the query/u);
	assert.doesNotMatch(pastEnd, /no more entries/u);
});

await test("dense ASCII partial matches use native search for misses and hits", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-dense-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const query = `b${"a".repeat(31)}`;
	const search = async () => toolText(await notes(cwd, { op: "search", query }));
	const body = "A".repeat(524_288);
	await notes(cwd, { op: "write", path: "dense", content: body });
	const prototype: unknown = Buffer.prototype;
	assert.ok(prototype instanceof Uint8Array);
	const decode = mock.method(prototype, "toString");
	try {
		assert.equal(await search(), `No notes match "${query}".`);
		assert.ok(
			decode.mock.calls.some(
				(call) => Buffer.isBuffer(call.this) && call.this.length === body.length,
			),
		);
	} finally {
		decode.mock.restore();
	}
	await notes(cwd, { op: "append", path: "dense", content: query.toUpperCase() });
	assert.equal(await search(), `dense:2: ${query.toUpperCase()}`);
});

await test("ASCII notes decode once; Unicode folds, binary sampling and size limits stay exact", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-ascii-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const ascii = `-${"A".repeat(511_999)}`;
	const hit = "ABc-XyZ\nK\ni";
	const files = [
		["miss", ascii],
		["mixed", "aBc-XYz\nİ\nK\nſ"],
		["ascii", hit],
		["binary", `${" ".repeat(7999)}\0abc-xyz`],
		["later", `${" ".repeat(8000)}\0\nAbC-XyZ`],
		["limit", `${" ".repeat(1024 * 1024 - 2)}\nK`],
		["over", `${" ".repeat(1024 * 1024)}K`],
	] as const;
	for (const [index, [name, content]] of files.entries()) {
		writeFileSync(join(root, name), content);
		utimesSync(join(root, name), index + 1, index + 1);
	}
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const search = async (query: string) => toolText(await notes(cwd, { op: "search", query }));
	const header = "[Not searched: 1 note over 1 MiB.]\n";
	const prototype: unknown = Buffer.prototype;
	assert.ok(prototype instanceof Uint8Array);
	const decode = mock.method(prototype, "toString");
	try {
		assert.equal(
			await search("ABC-xyz"),
			`${header}later:2: AbC-XyZ\nascii:1: ABc-XyZ\nmixed:1: aBc-XYz`,
		);
		for (const size of [ascii.length, hit.length]) {
			assert.deepEqual(
				decode.mock.calls
					.filter((call) => Buffer.isBuffer(call.this) && call.this.length === size)
					.map((call) => call.arguments),
				[["latin1"]],
			);
		}
	} finally {
		decode.mock.restore();
	}
	assert.equal(await search("["), `${header}No notes match "[".`);
	assert.equal(await search("i"), `${header}ascii:3: i\nmixed:2: İ`);
	assert.equal(await search("k"), `${header}limit:2: K\nascii:2: K\nmixed:3: K`);
	assert.equal(await search("İ"), `${header}mixed:2: İ`);
	assert.equal(await search("K"), await search("k"));
	assert.doesNotMatch(await search("s"), /mixed:/u);
	assert.equal(await search("ſ"), `${header}mixed:4: ſ`);
});

await test("cached notes listings stay live across nested changes, appends and alias retargets", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-live-notes-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	const nested = join(root, "nested");
	const file = join(nested, "one.md");
	mkdirSync(nested, { recursive: true });
	writeFileSync(file, "old");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const list = async () => toolText(await notes(dir, { op: "list" }));
	const first = await list();
	assert.match(first, /one\.md  3B/u);
	const listing = mock.method(fsPromises, "readdir");
	syncBuiltinESMExports();
	try {
		assert.equal(await list(), first);
		assert.equal(
			listing.mock.calls.some(({ arguments: args }) => args[0] === nested),
			false,
		);
	} finally {
		listing.mock.restore();
		syncBuiltinESMExports();
	}
	const search = async () => toolText(await notes(dir, { op: "search", query: "match" }));
	assert.doesNotMatch(await search(), /one\.md/u);
	appendFileSync(file, " match");
	assert.match(await list(), /one\.md  9B/u);
	assert.match(await search(), /one\.md:1: old match/u);
	await notes(dir, { op: "append", path: "nested/one.md", content: "more" });
	assert.match(await list(), /one\.md  15B/u);
	await notes(dir, { op: "write", path: "nested/two.md", content: "new" });
	assert.match(await list(), /two\.md  3B/u);
	rmSync(file);
	assert.doesNotMatch(await list(), /one\.md/u);
	const alias = join(root, "alias.md");
	symlinkSync(join(nested, "two.md"), alias);
	assert.match(await list(), /alias\.md  3B/u);
	unlinkSync(alias);
	const outside = join(dir, "outside.md");
	symlinkSync(outside, alias);
	assert.doesNotMatch(await list(), /alias\.md/u);
	writeFileSync(outside, "restored");
	assert.match(await list(), /alias\.md  8B/u);
});

await test("notes explains when a path must be relative", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "notes-path-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context, toolDefinitions } = await setup();
	const schema = record(toolDefinitions.find(({ name }) => name === "notes")?.parameters);
	const description = stringValue(record(record(schema.properties).path).description);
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
					PATH: process.env.PATH,
					HOME: dir,
					TMPDIR: dir,
					PI_CODING_AGENT_DIR: join(dir, "agent"),
					PI_OFFLINE: "1",
					NODE_DISABLE_COMPILE_CACHE: "1",
					NODE_OPTIONS: process.env.NODE_OPTIONS,
					PI_PACKAGE_DIR: process.env.PI_PACKAGE_DIR,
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
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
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
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previous;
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
		const parser = record(imported).parseGitUrl;
		assert.ok(isCallable(parser));
		const source = (url: string) => record(parser(url));
		const first = source("https://git.example.com/acme/tool.git");
		const second = source("https://git.example.com/acme/tool/notes.git");
		assert.equal(first.host, "git.example.com");
		assert.equal(first.path, "acme/tool");
		assert.equal(second.host, first.host);
		assert.equal(second.path, "acme/tool/notes");
		const outer = join(project, ".pi", "git", stringValue(first.host), stringValue(first.path));
		const inner = join(
			project,
			".pi",
			"git",
			stringValue(second.host),
			stringValue(second.path),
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

await test("nested project-package notes do not leak through outer package list or search", async () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-nested-package-")));
	try {
		const outer = join(join(project, ".pi"), "git", "github.com", "acme", "outer");
		const inner = join(outer, ".pi", "git", "github.com", "acme", "inner");
		mkdirSync(inner, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: outer });
		execFileSync("git", ["init", "-q"], { cwd: inner });
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		await notes(outer, { op: "write", path: "outer.md", content: "outer checkpoint" });
		await notes(inner, { op: "write", path: "inner.md", content: "inner checkpoint" });
		const outerList = toolText(await notes(outer, { op: "list" }));
		assert.match(outerList, /outer\.md/);
		assert.doesNotMatch(outerList, /inner\.md/);
		assert.doesNotMatch(
			toolText(await notes(outer, { op: "search", query: "checkpoint" })),
			/inner checkpoint/,
		);
		assert.match(
			toolText(await notes(inner, { op: "search", query: "checkpoint" })),
			/inner checkpoint/,
		);
		assert.doesNotMatch(toolText(await notes(inner, { op: "list" })), /outer\.md/);
		// An outer note named like the nested checkout's path remains only an outer note.
		await notes(outer, {
			op: "write",
			path: ".pi/git/github.com/acme/inner/notes/inner.md",
			content: "not the inner note",
		});
		assert.match(
			toolText(await notes(inner, { op: "read", path: "inner.md" })),
			/inner checkpoint$/,
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("notes list and search follow aliases while skipping cycles and missing targets", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-note-cycles-")));
	try {
		const notesDir = join(dir, ".pi", "notes");
		mkdirSync(join(notesDir, "nested"), { recursive: true });
		writeFileSync(join(notesDir, "nested", "state.md"), "checkpoint");
		symlinkSync("nested", join(notesDir, "alias"), "dir");
		symlinkSync("..", join(notesDir, "nested", "back"), "dir");
		symlinkSync("deleted.md", join(notesDir, "missing.md"));
		symlinkSync("deleted-directory", join(notesDir, "missing-directory"), "dir");
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd: dir });

		assert.equal(
			toolText(await notes({ op: "list" })).split("\n")[0],
			`Notes directory: ${notesDir}`,
		);
		assert.match(
			toolText(await notes({ op: "list" }))
				.split("\n")
				.slice(1)
				.join("\n"),
			/^alias\/state\.md  10B  \S+\nnested\/state\.md  10B  \S+$/,
		);
		assert.equal(
			toolText(await notes({ op: "search", query: "checkpoint" })),
			"alias/state.md:1: checkpoint\nnested/state.md:1: checkpoint",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Runs `during` while each completed `fs.promises.stat` also reports its path to `observe`. */
async function withObservedStats<T>(
	observe: (path: string) => void,
	during: () => Promise<T>,
): Promise<T> {
	const { stat } = fsPromises;
	const observed = mock.method(
		fsPromises,
		"stat",
		async (path: string, options?: Readonly<StatOptions>) => {
			const info = await stat(path, options);
			observe(path);
			return info;
		},
	);
	syncBuiltinESMExports();
	try {
		return await during();
	} finally {
		observed.mock.restore();
		syncBuiltinESMExports();
	}
}

for (const change of ["remove file", "remove folder", "replace folder with file"]) {
	await test(`notes search keeps sibling hits after stat: ${change}`, async (t) => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-search-")));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const root = join(cwd, ".pi", "notes");
		const target = join(root, "gone");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "kept"), "needle");
		if (change === "remove file") {
			writeFileSync(target, "needle");
		} else {
			mkdirSync(target);
		}
		const { tools, context } = await setup();
		const result = await withObservedStats(
			(path) => {
				if (path === target) {
					rmSync(target, { recursive: true });
					if (change === "replace folder with file") {
						writeFileSync(target, "replacement");
					}
				}
			},
			() => run(tools, "notes", { op: "search", query: "needle" }, { ...context, cwd }),
		);
		assert.equal(toolText(result), "kept:1: needle");
	});
}

await test("notes list and search skip entries removed while an earlier folder is walked", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-cleanup-")));
	try {
		const root = join(dir, ".pi", "notes");
		mkdirSync(join(root, "a-many"), { recursive: true });
		writeFileSync(join(root, "a-many", "first.md"), "needle in a-many");
		const { tools, context } = await setup();
		// Another session's cleanup removes later entries once the walk is inside a-many.
		const cleanupDuring = async (params: Readonly<Record<string, unknown>>) => {
			mkdirSync(join(root, "z-doomed"), { recursive: true });
			writeFileSync(join(root, "z-doomed", "note.md"), "needle in a removed folder");
			writeFileSync(join(root, "z-doomed.md"), "needle in a removed note");
			let removed = false;
			const result = await withObservedStats(
				(path) => {
					if (path === join(root, "a-many", "first.md") && !removed) {
						rmSync(join(root, "z-doomed"), { recursive: true });
						rmSync(join(root, "z-doomed.md"));
						removed = true;
					}
				},
				async () => run(tools, "notes", params, { ...context, cwd: dir }),
			);
			assert.equal(removed, true, "the cleanup ran during the walk");
			return toolText(result);
		};
		assert.match(
			await cleanupDuring({ op: "list" }),
			/^Notes directory: .+\na-many\/first\.md {2}16B {2}\S+$/,
		);
		assert.equal(
			await cleanupDuring({ op: "search", query: "needle" }),
			"a-many/first.md:1: needle in a-many",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes list, folder reads and search let Pi keep running and stop when cancelled mid-walk", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-walk-")));
	try {
		const root = join(dir, ".pi", "notes", "project");
		for (let topic = 0; topic < 20; topic++) {
			mkdirSync(join(root, `topic-${topic}`), { recursive: true });
			for (let note = 0; note < 50; note++) {
				writeFileSync(join(root, `topic-${topic}`, `note-${note}.md`), "checkpoint");
			}
		}
		const { tools, context } = await setup();
		const execute = (params: Readonly<Record<string, unknown>>, signal: AbortSignal) =>
			run(tools, "notes", params, { ...context, cwd: dir }, signal);
		const exercise = async (params: Readonly<Record<string, unknown>>) => {
			let turned = false;
			setImmediate(() => {
				turned = true;
			});
			const result = toolText(await execute(params, new AbortController().signal));
			assert.equal(turned, true, `${JSON.stringify(params)} let Pi run other work meanwhile`);
			return result;
		};
		const cancelMidWalk = async (params: Readonly<Record<string, unknown>>) => {
			const controller = new AbortController();
			await withObservedStats(
				(path) => {
					if (path.endsWith("note-0.md")) {
						controller.abort();
					}
				},
				async () =>
					assert.rejects(execute(params, controller.signal), { name: "AbortError" }),
			);
		};
		const listed = /^project\/topic-\d+\/note-\d+\.md {2}10B /m;
		assert.match(await exercise({ op: "list" }), listed);
		assert.match(await exercise({ op: "read", path: "project" }), listed);
		assert.match(
			await exercise({ op: "search", query: "checkpoint" }),
			/^project\/topic-\d+\/note-\d+\.md:1: checkpoint$/m,
		);

		// A walk that continues after the abort reaches this loop and fails with ELOOP instead.
		symlinkSync("zz-loop", join(root, "zz-loop"));
		await cancelMidWalk({ op: "list" });
		await cancelMidWalk({ op: "read", path: "project" });
		await cancelMidWalk({ op: "search", query: "checkpoint" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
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
	const listedScope = stringValue(record(JSON.parse(selectorJson)).scope);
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
	const listedScope = stringValue(record(JSON.parse(selectorJson)).scope);
	assert.match(
		toolText(await notes({ op: "read", path: "ancestor.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);
});

await test("notes list newest first with sizes, read folders as listings, and search only text notes", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-listing-")));
	try {
		const root = join(dir, ".pi", "notes");
		mkdirSync(join(root, "task"), { recursive: true });
		const files: Array<[string, string | Buffer, number]> = [
			["old.md", "needle old", 1_000],
			[
				"task/fixture.sqlite",
				Buffer.concat([
					Buffer.from("SQLite format 3\0"),
					Buffer.from("needle inside binary"),
				]),
				2_000,
			],
			["task/current.md", "needle current", 3_000],
		];
		for (const [path, content, time] of files) {
			writeFileSync(join(root, path), content);
			utimesSync(join(root, path), new Date(time), new Date(time));
		}
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd: dir });
		assert.equal(
			toolText(await notes({ op: "list" })),
			[
				`Notes directory: ${root}`,
				"task/current.md  14B  1970-01-01T00:00Z",
				"task/fixture.sqlite  36B  1970-01-01T00:00Z",
				"old.md  10B  1970-01-01T00:00Z",
			].join("\n"),
		);
		const folder = toolText(await notes({ op: "list", path: "task" }));
		assert.match(
			folder.split("\n").slice(1).join("\n"),
			/^task\/current\.md .+\ntask\/fixture\.sqlite .+$/,
		);
		assert.equal(
			toolText(await notes({ op: "read", path: "task" })),
			folder,
			"reading a folder lists it instead of failing",
		);
		assert.equal(
			toolText(await notes({ op: "search", query: "needle" })),
			"task/current.md:1: needle current\nold.md:1: needle old",
		);
		await assert.rejects(
			notes({ op: "read", path: "task/fixture.sqlite" }),
			/binary file \(36B\); notes read returns text only/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Evidence trees in .pi/notes once held tens of gigabytes. Search read every file and kept every
// match before paging, so a broad query exhausted Pi's memory.
await test("notes search stops reading at the requested page, skips notes over 1 MiB and still pages every match", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-bounded-search-"));
	const root = join(dir, ".pi", "notes");
	const oldest = join(root, "oldest.md");
	try {
		mkdirSync(root, { recursive: true });
		const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000);
		writeFileSync(join(root, "huge.log"), `needle in a log\n${"l".repeat(1024 * 1024)}`);
		utimesSync(join(root, "huge.log"), at(1000), at(1000));
		const rows = Array.from({ length: 300 }, (_, index) => {
			const name = `note-${String(index).padStart(3, "0")}.md`;
			const line = `needle ${index} ${"n".repeat(150)}`;
			writeFileSync(join(root, name), `${line}\n`);
			utimesSync(join(root, name), at(900 - index), at(900 - index));
			return `${name}:1: ${line}`;
		});
		writeFileSync(oldest, "the needle in the oldest note");
		utimesSync(oldest, at(0), at(0));
		const expected = [...rows, "oldest.md:1: the needle in the oldest note"].join("\n");
		const header = "[Not searched: 1 note over 1 MiB.]\n";
		const { tools, handlers, context: base } = await setup();
		const context = { ...base, cwd: dir };
		const search = (query: string, offset: number, limit?: number) => {
			requireValue(handlers.get("turn_start"))({}, context);
			return run(
				tools,
				"notes",
				{ op: "search", query, offset, ...(limit === undefined ? {} : { limit }) },
				context,
			);
		};

		// Root reads mode-000 files, so only an unprivileged run shows that a full scan fails here.
		if (process.getuid?.() !== 0) {
			chmodSync(oldest, 0o000);
			await assert.rejects(
				search("oldest", 0),
				/EACCES/,
				"a full scan reaches the oldest note",
			);
		}
		const single = await search("needle 1", 0, 1);
		assert.ok(toolText(single).includes("note-001.md"));
		const first = await search("needle", 0);
		const display = first.details;
		assert.ok(display?.kind === "notes-search" && display.page);
		assert.equal(display.more, true);
		const { end } = display.page;
		assert.equal(
			toolText(first),
			`${header}${expected.slice(0, end)}\n[chars 0-${end}; more matches follow; continue with offset ${end}]`,
		);
		await assert.rejects(search("needle", 1_000_000), /search for something more specific/);
		chmodSync(oldest, 0o644);

		let offset = 0;
		let recovered = "";
		for (let page = 0; page < 100; page++) {
			const result = await search("needle", offset);
			const text = toolText(result);
			assert.ok(result.details?.kind === "notes-search" && result.details.page);
			assert.ok(text.startsWith(header), "every page says which notes were not searched");
			const { end: pageEnd, total } = result.details.page;
			recovered += text.slice(header.length, header.length + pageEnd - offset);
			if (result.details.more !== true && pageEnd === total) {
				break;
			}
			offset = pageEnd;
		}
		assert.equal(recovered, expected, "paging recovers every match from every searched note");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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

await test("long notes page fully, empty writes clear, appends stay separated, and search centers on the match", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-ops-test-")));
	try {
		const { tools, context: base } = await setup();
		const context = { ...base, cwd: dir };
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, context);
		const header = `File: ${join(dir, ".pi", "notes", "big.md")}\n`;
		const pageChars = 40_000 - header.length;
		// The emoji straddles the 64 KiB read boundary; offsets count UTF-16 code units.
		const body = `${"é".repeat(32_767)}😀${"c".repeat(52_231)}`;
		await notes({ op: "write", path: "big.md", content: body });
		const first = toolText(await notes({ op: "read", path: "big.md" }));
		assert.equal(
			first,
			`${header}${body.slice(0, pageChars)}\n[chars 0-${pageChars} of 85000; continue with offset ${pageChars}]`,
		);
		const second = toolText(await notes({ op: "read", path: "big.md", offset: pageChars }));
		assert.equal(
			second,
			`${header}${body.slice(pageChars, pageChars * 2)}\n[chars ${pageChars}-${pageChars * 2} of 85000; continue with offset ${pageChars * 2}]`,
		);
		const third = toolText(await notes({ op: "read", path: "big.md", offset: pageChars * 2 }));
		assert.equal(third, header + body.slice(pageChars * 2));
		assert.equal(
			toolText(await notes({ op: "read", path: "big.md", offset: 85_000 })),
			"Offset 85000 is past the end of big.md (85000 chars). Restart with offset 0.",
		);
		const controller = new AbortController();
		const pending = run(
			tools,
			"notes",
			{ op: "read", path: "big.md" },
			context,
			controller.signal,
		);
		setImmediate(() => controller.abort());
		await assert.rejects(pending, { name: "AbortError" });

		await notes({ op: "write", path: "big.md", content: "" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "big.md"), "utf8"), "");
		assert.equal(toolText(await notes({ op: "read", path: "big.md" })), header);
		await assert.rejects(
			notes({ op: "write", path: "big.md" }),
			/"content" is required for op "write"/,
		);

		for (const op of ["write", "append"]) {
			await assert.rejects(notes({ op, content: "text" }), {
				message: `notes ${op} requires "path" relative to the notes directory (for example: {"op":"${op}","path":"task.md","content":"..."})`,
			});
		}

		await notes({ op: "append", path: "log.md", content: "A" });
		await notes({ op: "append", path: "log.md", content: "B\n" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "log.md"), "utf8"), "A\nB\n");
		await notes({ op: "write", path: "log.md", content: "X" });
		await notes({ op: "append", path: "log.md", content: "Y" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "log.md"), "utf8"), "X\nY\n");
		await assert.rejects(
			notes({ op: "append", path: "log.md", content: "" }),
			/"content" is required/,
		);

		await notes({
			op: "write",
			path: "search.md",
			content: `${" ".repeat(100)}${"x".repeat(250)} needle-here ${"y".repeat(100)}\n   ${"İ".repeat(100)} needle-here ${"y".repeat(100)}`,
		});
		const hits = toolText(await notes({ op: "search", query: "NEEDLE-here" }));
		assert.match(
			hits,
			/^search\.md:1: …x{49} needle-here y{100}\nsearch\.md:2: …İ{49} needle-here y{100}$/u,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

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
		await Promise.all(
			["A", "B"].map((letter) =>
				execFileAsync(process.execPath, ["--input-type=module", "-e", script, dir, letter]),
			),
		);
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
