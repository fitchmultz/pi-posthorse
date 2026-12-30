import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, {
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
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import pathModule, { join, relative } from "node:path";
import { test, mock } from "node:test";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import { notesDir as resolveNotesDir } from "../../src/files.ts";
import {
	forkScope,
	isCaseInsensitiveNotesRoot,
	NOTES_BINDING,
	touchRecords,
} from "../../src/note-scopes.ts";
import {
	adoptNote,
	ensureManifest,
	mapBatch,
	readManifest,
	saveAdoption,
	snapshot,
	withPublicationClaim,
} from "../../src/note-snapshots.ts";
import { SessionNotes } from "../../src/note-store.ts";
import { setup, toolText, run, notesIn } from "../posthorse-helpers.ts";
import { withObservedStats, temporaryNotes, forkBindingOf } from "./notes-test-helpers.ts";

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
				renames.mock.calls
					.map(({ arguments: [, destination] }) => destination)
					.filter(
						(destination) => destination === `${path}.claim` || destination === path,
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

for (const contention of ["claimed", "win32 EPERM", "win32 EACCES", "win32 EBUSY"]) {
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
		const { rename } = fsPromises;
		const platform = requireValue(Object.getOwnPropertyDescriptor(process, "platform"));
		const creates = t.mock.method(
			fsPromises,
			"rename",
			async (...args: Parameters<typeof rename>) => {
				if (args[1] === `${path}.claim`) {
					writeFileSync(path, winner, { flag: "wx" });
					if (contention.startsWith("win32 ")) {
						Object.defineProperty(process, "platform", { value: "win32" });
						throw Object.assign(new Error("destination exists"), {
							code: contention.slice(6),
						});
					}
				}
				await rename(...args);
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

for (const race of ["EACCES", "EBUSY", "ENOENT"]) {
	await test(`manifest cleanup preserves a successor after atomic claim release (${race})`, async (t) => {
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
		const { rename } = fsPromises;
		let blocked = false;
		const cleanup = t.mock.method(
			fsPromises,
			"rename",
			async (...args: Parameters<typeof rename>) => {
				if (args[0] === claim) {
					assert.equal(readdirSync(claim).length, 1);
					if (race !== "ENOENT" && !blocked) {
						blocked = true;
						throw Object.assign(new Error("release contended"), { code: race });
					}
					await rename(...args);
					mkdirSync(claim);
					writeFileSync(successor, "next publisher");
					if (race === "ENOENT") {
						throw Object.assign(new Error("already released"), { code: race });
					}
					return;
				}
				await rename(...args);
			},
		);
		syncBuiltinESMExports();
		try {
			await ensureManifest(binding);
			assert.equal(readFileSync(path, "utf8"), JSON.stringify(binding));
			assert.equal(readFileSync(successor, "utf8"), "next publisher");
		} finally {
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
	const stagingPrefix = join(container, ".posthorse-append-stage-");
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
	const { rename } = fsPromises;
	const creates = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			if (args[1] === claim) {
				writeFileSync(path, winner, { flag: "wx" });
				throw Object.assign(new Error("claim exists"), { code: "EEXIST" });
			}
			await rename(...args);
		},
	);
	const stagingPrefix = join(container, ".posthorse-append-stage-");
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
	const stagingPrefix = join(container, ".posthorse-append-stage-");
	const staged: string[] = [];
	const { writeFile } = fsPromises;
	const writes = t.mock.method(
		fsPromises,
		"writeFile",
		async (...args: Parameters<typeof writeFile>) => {
			await writeFile(...args);
			const [file] = args;
			if (typeof file === "string" && file.startsWith(stagingPrefix)) {
				staged.push(pathModule.dirname(file));
				throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
			}
		},
	);
	syncBuiltinESMExports();
	try {
		await assert.rejects(ensureManifest(binding), { code: "ENOSPC" });
		assert.equal(staged.length, 1);
		assert.equal(existsSync(requireValue(staged[0])), false);
		assert.deepEqual(readdirSync(container), []);
	} finally {
		writes.mock.restore();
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
	const stagingPrefix = join(container, ".posthorse-append-stage-");
	const foreign: string[] = [];
	const collisions = t.mock.method(fsPromises, "mkdtemp", (prefix: string) => {
		assert.equal(prefix, stagingPrefix);
		const directory = `${prefix}foreign`;
		mkdirSync(directory);
		writeFileSync(join(directory, "marker"), "other publisher");
		foreign.push(directory);
		throw Object.assign(new Error("staging exists"), { code: "EEXIST" });
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(ensureManifest(binding), { code: "EEXIST" });
		assert.equal(foreign.length, 1);
		const marker = requireValue(foreign[0]);
		assert.equal(readFileSync(join(marker, "marker"), "utf8"), "other publisher");
		assert.deepEqual(readdirSync(container), [relative(container, marker)]);
	} finally {
		collisions.mock.restore();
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

for (const failure of ["rename", "rm"] as const) {
	await test(`claim cleanup ${failure} preserves successful and failed publication outcomes`, async (t) => {
		const { cwd } = temporaryNotes(t);
		const claim = join(cwd, "publication.update-claim");
		const { rename, rm } = fsPromises;
		const denied = Object.assign(new Error("transient cleanup failure"), { code: "EACCES" });
		let deniedRenames = 0;
		const cleanup =
			failure === "rename"
				? t.mock.method(
						fsPromises,
						"rename",
						async (...args: Parameters<typeof rename>) => {
							if (args[0] === claim && deniedRenames++ < 2) {
								throw denied;
							}
							await rename(...args);
						},
					)
				: t.mock.method(fsPromises, "rm", async (...args: Parameters<typeof rm>) => {
						if (pathModule.dirname(String(args[0])) === cwd) {
							throw denied;
						}
						await rm(...args);
					});
		syncBuiltinESMExports();
		try {
			assert.equal(await withPublicationClaim(claim, async () => {}), true);
			assert.equal(existsSync(claim), false);
			if (failure === "rename") {
				assert.equal(deniedRenames, 3);
			}
			deniedRenames = 0;
			const failed = new Error("original publication failure");
			await assert.rejects(
				withPublicationClaim(claim, async () => {
					throw failed;
				}),
				failed,
			);
		} finally {
			cleanup.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

await test("invalid manifest files warn and a cold selected manifest is statted only once", async (t) => {
	const { cwd, root } = temporaryNotes(t);
	const binding = forkBindingOf(SessionManager.inMemory(cwd), root);
	const scope = join(root, binding.scope);
	const manifest = join(scope, "..", "manifest.json");
	mkdirSync(scope, { recursive: true });
	writeFileSync(join(scope, "private.md"), "checkpoint");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	await ensureManifest(binding);
	let stats = 0;
	await withObservedStats(
		(path) => {
			stats += Number(path === manifest);
		},
		async () => {
			assert.match(toolText(await notes(cwd, { op: "list", scope })), /private\.md/u);
		},
	);
	assert.equal(stats, 1);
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

await test("the same process can publish again after a failed claim release", async (t) => {
	const { cwd } = temporaryNotes(t);
	const claim = join(cwd, "publication.update-claim");
	const target = join(cwd, "published.md");
	const { rename, rmdir } = fsPromises;
	const denied = Object.assign(new Error("claim is in use"), { code: "EACCES" });
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			if (args[0] === claim) {
				throw denied;
			}
			await rename(...args);
		},
	);
	const removals = t.mock.method(
		fsPromises,
		"rmdir",
		async (...args: Parameters<typeof rmdir>) => {
			if (args[0] === claim) {
				throw denied;
			}
			await rmdir(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		assert.equal(
			await withPublicationClaim(claim, async () => writeFileSync(target, "first")),
			true,
		);
		assert.deepEqual(
			readdirSync(claim).map((name) => name.split("-")[0]),
			[String(process.pid)],
		);
	} finally {
		renames.mock.restore();
		removals.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(
		await withPublicationClaim(claim, async () => writeFileSync(target, "second")),
		true,
	);
	assert.equal(readFileSync(target, "utf8"), "second");
	assert.equal(existsSync(claim), false);
});

await test("a live publisher can recover its oldest abandoned claim after 4096 more releases fail", async (t) => {
	const { cwd } = temporaryNotes(t);
	const oldest = join(cwd, "oldest.claim");
	const newerClaims = Array.from({ length: 4096 }, (_, index) => join(cwd, `${index}.claim`));
	const { rename } = fsPromises;
	const denied = Object.assign(new Error("claim release failed"), { code: "EIO" });
	const renames = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			// Fail only release, not installation or takeover, and skip busy retries.
			if (String(args[0]).endsWith(".claim")) {
				throw denied;
			}
			await rename(...args);
		},
	);
	const publish = async () => {};
	syncBuiltinESMExports();
	try {
		await withPublicationClaim(oldest, publish);
		await mapBatch(newerClaims, (claim) => withPublicationClaim(claim, publish));
	} finally {
		renames.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(readdirSync(oldest).length, 1);
	assert.equal(await withPublicationClaim(oldest, publish), true);
	assert.equal(existsSync(oldest), false);
	await mapBatch(newerClaims, async (claim) => {
		assert.equal(await withPublicationClaim(claim, publish), true);
		assert.equal(existsSync(claim), false);
	});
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
