import { strict as assert } from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
	realpathSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import pathModule, { join, dirname } from "node:path";
import { test, mock } from "node:test";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import { forkScope } from "../../src/note-scopes.ts";
import {
	adoptNote,
	ensureManifest,
	readManifest,
	saveAdoption,
	snapshot,
} from "../../src/note-snapshots.ts";
import { setup, toolText, run, notesIn } from "../posthorse-helpers.ts";
import {
	temporaryNotes,
	forkBindingOf,
	observeNotesFs,
	notesTempDirectory,
} from "./notes-test-helpers.ts";

await test("a malformed fork header rejects note ownership before creating a scope", async (t) => {
	const cwd = notesTempDirectory(t);
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: join(cwd, "parent.jsonl") });
	const journal = join(cwd, "fork.jsonl");
	writeFileSync(
		journal,
		JSON.stringify({ ...requireValue(manager.getHeader()), timestamp: "not a date" }) + "\n",
	);
	const sessionManager = SessionManager.open(journal);
	const { tools, context } = await setup();
	await assert.rejects(
		run(tools, "notes", { op: "list" }, { ...context, cwd, sessionManager }),
		/invalid session timestamp/iu,
	);
	assert.equal(existsSync(join(cwd, ".pi", "notes", ".forks")), false);
});

await test("concurrent first writes in a fork never read a partial manifest", async (t) => {
	const cwd = notesTempDirectory(t);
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
	const { open } = fsPromises;
	const writing = mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (pathModule.dirname(String(args[0])) === pathModule.dirname(scope) && args[1] === "wx") {
			writing.mock.restore();
			syncBuiltinESMExports();
			const stage = handle.writeFile.bind(handle);
			handle.writeFile = async (...input) => {
				await write("second");
				await stage(...input);
			};
		}
		return handle;
	});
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

await test("fork manifests publish atomically when hard links are denied", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root, null);
	const scope = join(root, binding.scope);
	const container = join(scope, "..");
	const path = join(container, "manifest.json");
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("hard link denied"), { code: "EACCES" });
	});
	const writes = t.mock.method(fsPromises, "writeFile");
	const copies = t.mock.method(fsPromises, "copyFile");
	const renames = t.mock.method(fsPromises, "rename");
	observeNotesFs(t, () => {
		renames.mock.restore();
		copies.mock.restore();
		writes.mock.restore();
		links.mock.restore();
	});

	const publish = (name: string) => ensureManifest({ ...binding, absent: [name] });
	await Promise.all([publish("one"), publish("two")]);
	const first = readFileSync(path, "utf8");
	await publish("three");
	assert.equal(readFileSync(path, "utf8"), first);
	const { absent } = requireValue(await readManifest(scope));
	assert.equal(absent.length, 1);
	assert.ok(absent[0] === "one" || absent[0] === "two");
	assert.deepEqual(readdirSync(container), ["manifest.json"]);
	assert.ok(!writes.mock.calls.some(({ arguments: [target] }) => target === path));
	assert.ok(!copies.mock.calls.some(({ arguments: [, target] }) => target === path));
	assert.ok(renames.mock.calls.some(({ arguments: [, target] }) => target === path));
});

await test(
	"a denied manifest link does not hide a real directory permission error",
	{ skip: process.platform === "win32" || process.getuid?.() === 0 },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
		const container = dirname(join(root, binding.scope));
		const links = t.mock.method(fsPromises, "link", () => {
			chmodSync(container, 0o500);
			throw Object.assign(new Error("hard link denied"), { code: "EACCES" });
		});
		observeNotesFs(t, () => links.mock.restore());
		try {
			await assert.rejects(ensureManifest(binding), { code: "EACCES", syscall: "mkdtemp" });
			assert.equal(existsSync(join(container, "manifest.json")), false);
		} finally {
			chmodSync(container, 0o700);
		}
	},
);

await test("fork manifest publication preserves the first process's data", async (t) => {
	const root = notesTempDirectory(t);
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

await test("invalid manifest files warn without revealing private notes", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
	const scope = join(root, binding.scope);
	const manifest = join(scope, "..", "manifest.json");
	mkdirSync(scope, { recursive: true });
	writeFileSync(join(scope, "private.md"), "checkpoint");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	await ensureManifest(binding);
	assert.match(toolText(await notes(cwd, { op: "list", scope })), /private\.md/u);
	unlinkSync(manifest);
	mkdirSync(manifest);
	assert.match(toolText(await notes(cwd, { op: "list" })), /unmanaged or incomplete notes data/u);
	rmSync(manifest, { recursive: true });
	if (process.platform !== "win32") {
		symlinkSync("manifest.json", manifest);
		assert.match(
			toolText(await notes(cwd, { op: "search", query: "checkpoint" })),
			/unmanaged or incomplete notes data/u,
		);
	}
});

await test(
	"non-file snapshot sources and manifests do not get opened or create copy directories",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
		const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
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
		observeNotesFs(t, () => reads.mock.restore());
		assert.equal(await readManifest(join(root, binding.scope)), undefined);
	},
);

await test("snapshot copies, first manifests, and adoption updates sync their staged data", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const initial = forkBindingOf(SessionManager.inMemory(cwd), root);
	const fork = forkBindingOf(SessionManager.inMemory(cwd), root);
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
	observeNotesFs(t, () => {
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

await test("existing manifests skip the identity probe and a slow probe shares the claim deadline", async (t) => {
	const root = notesTempDirectory(t);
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
	const root = notesTempDirectory(t);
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
		const { lstat, rename } = fs;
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
		fs.rename = async (from,to) => {
			if (to === path(first) + ".claim" && !raced) {
				raced = true;
				throw Object.assign(new Error("another writer"), {code:"EEXIST"});
			}
			if (to === path(first)+".claim" || to === path(second)+".claim") {
				identities.push(await fs.readFile(join(from,(await fs.readdir(from))[0]),"utf8"));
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
	const root = notesTempDirectory(t);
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
			if (to === path(first)+".claim" || to === path(second)+".claim") {
				identities.push(await fs.readFile(join(from,(await fs.readdir(from))[0]),"utf8"));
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

await test("a recycled live PID with a different start time cannot retain a manifest claim", async (t) => {
	const root = notesTempDirectory(t);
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

for (const window of ["readdir", "marker rename"] as const) {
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
		const { readdir, rename } = fsPromises;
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
		const renames = t.mock.method(
			fsPromises,
			"rename",
			async (...args: Parameters<typeof rename>) =>
				window === "marker rename" && args[0] === marker
					? race(() => rename(...args))
					: rename(...args),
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
			renames.mock.restore();
			links.mock.restore();
			syncBuiltinESMExports();
			if (peer.stdin?.writable === true) {
				peer.kill();
			}
			await publishing;
		}
	});
}
