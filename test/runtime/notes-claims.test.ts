import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import pathModule, { join, relative } from "node:path";
import { test, mock } from "node:test";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import { forkScope } from "../../src/note-scopes.ts";
import {
	ensureManifest,
	mapBatch,
	withPublicationClaim,
	withNoteMutationClaim,
} from "../../src/note-snapshots.ts";
import {
	forkBindingOf,
	notesTempDirectory,
	observeNotesFs,
	temporaryNotes,
} from "./notes-test-helpers.ts";

await test("without hard links an unmarked legacy claim fails closed and a dead marked claim recovers", async (t) => {
	const root = notesTempDirectory(t);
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

for (const contention of ["claimed", "win32 EACCES"]) {
	await test(`a fallback publisher rechecks for a winner after a claim race (${contention})`, async (t) => {
		const root = notesTempDirectory(t);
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

for (const race of ["EBUSY", "ENOENT"]) {
	await test(`manifest cleanup preserves a successor after atomic claim release (${race})`, async (t) => {
		const root = notesTempDirectory(t);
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

await test("without hard links a slow live publisher retains its claim through publication", async (t) => {
	const root = notesTempDirectory(t);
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
		import { join } from "node:path";
		import { ensureManifest } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		const [marker] = await fs.readdir(process.argv[2]);
		const ownerPath = join(process.argv[2], marker);
		const lstat = fs.lstat;
		let identityProbes = 0;
		fs.lstat = (...args) => {
			if (args[0] === ownerPath) identityProbes++;
			return lstat(...args);
		};
		fs.link = async () => { throw Object.assign(new Error("no links"), { code: "ENOTSUP" }); };
		syncBuiltinESMExports();
		try {
			await ensureManifest({ ...JSON.parse(process.argv[1]), absent: ["second"] });
			console.log("published");
		} catch (error) {
			if (error.code !== "EBUSY" || !error.message.includes("Timed out")) throw error;
			if (process.platform === "darwin" && (identityProbes === 0 || identityProbes > 2)) {
				throw new Error("Repeated subprocess identity probes: " + identityProbes);
			}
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
				["--input-type=module", "-e", script, JSON.stringify(binding), `${path}.claim`],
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

for (const foreign of [false, true]) {
	await test(
		`aborting a ${foreign ? "foreign" : "cold local"} identity lookup stops its subprocess`,
		{ skip: process.platform !== "darwin" },
		async (t) => {
			const { cwd } = temporaryNotes(t);
			const binding = forkBindingOf(SessionManager.inMemory(cwd), cwd, null);
			const manifest = join(cwd, binding.scope, "..", "manifest.json");
			const claim = foreign ? `${manifest}.claim` : join(cwd, "append.claim");
			const script = `
				import assert from "node:assert/strict";
				import childProcess from "node:child_process";
				import { randomUUID } from "node:crypto";
				import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
				import fs from "node:fs/promises";
				import { syncBuiltinESMExports } from "node:module";
				import { dirname, join } from "node:path";
				import { promisify } from "node:util";
				import { ensureManifest, withMutationClaim } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
				const claim = process.argv[1];
				const foreign = process.argv[2] === "true";
				const manifest = process.argv[3];
				const binding = JSON.parse(process.argv[4]);
				const winner = JSON.stringify({ ...binding, absent: ["winner"] });
				const marker = join(claim, process.ppid + "-" + randomUUID());
				if (foreign) {
					mkdirSync(dirname(claim), { recursive: true });
					await withMutationClaim(claim + ".warm", async () => {});
					mkdirSync(claim);
					writeFileSync(marker, "previous process");
					fs.link = async () => { throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" }); };
				}
				const launched = Promise.withResolvers();
				const exec = promisify(childProcess.execFile);
				childProcess.execFile = Object.assign(() => {}, {
					[promisify.custom]: (file, args, options) => {
						assert.equal(file, "ps");
						assert.equal(args[1], String(foreign ? process.ppid : process.pid));
						const probe = exec(process.execPath, ["-e", "setTimeout(() => console.log('start'), 400)"], options);
						const exited = new Promise((resolve) => probe.child.once("exit", (...result) => resolve(result)));
						probe.child.once("spawn", () => launched.resolve({ exited }));
						return probe;
					},
				});
				const controller = new AbortController();
				const reason = new Error("cancel waiting");
				const { stat } = fs;
				let readCanceledWinner = false;
				fs.stat = (...args) => {
					if (args[0] === manifest && controller.signal.aborted) readCanceledWinner = true;
					return stat(...args);
				};
				syncBuiltinESMExports();
				const waiting = foreign
					? ensureManifest(binding, undefined, controller.signal)
					: withMutationClaim(claim, () => assert.fail("published"), undefined, controller.signal);
				const { exited } = await Promise.race([launched.promise, waiting]);
				if (foreign) writeFileSync(manifest, winner, { flag: "wx" });
				controller.abort(reason);
				await assert.rejects(waiting, reason);
				const [exitCode, exitSignal] = await exited;
				assert.equal(exitCode, null);
				assert.ok(exitSignal === "SIGTERM" || exitSignal === "SIGKILL");
				if (foreign) {
					assert.equal(readCanceledWinner, false);
					assert.equal(readFileSync(marker, "utf8"), "previous process");
					assert.equal(readFileSync(manifest, "utf8"), winner);
					assert.deepEqual((await fs.readdir(dirname(manifest))).sort(), ["manifest.json", "manifest.json.claim"]);
				}
				else assert.equal(existsSync(claim), false);
			`;
			await promisify(execFile)(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					script,
					claim,
					String(foreign),
					manifest,
					JSON.stringify(binding),
				],
				{ timeout: 15_000 },
			);
		},
	);
}

await test("an aborted fallback manifest releases the claim it installed without accepting the winner", async (t) => {
	const root = notesTempDirectory(t);
	const binding = forkBindingOf(SessionManager.inMemory(root), root, null);
	const manifest = join(root, binding.scope, "..", "manifest.json");
	const claim = `${manifest}.claim`;
	const winner = JSON.stringify({ ...binding, absent: ["winner"] });
	const controller = new AbortController();
	const reason = new Error("cancel after claim installation");
	const links = t.mock.method(fsPromises, "link", () => {
		throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
	});
	const { rename } = fsPromises;
	const moves = t.mock.method(
		fsPromises,
		"rename",
		async (...args: Parameters<typeof rename>) => {
			await rename(...args);
			if (args[1] === claim) {
				writeFileSync(manifest, winner, { flag: "wx" });
				controller.abort(reason);
			}
		},
	);
	observeNotesFs(t, () => {
		links.mock.restore();
		moves.mock.restore();
	});
	await assert.rejects(ensureManifest(binding, undefined, controller.signal), reason);
	assert.equal(readFileSync(manifest, "utf8"), winner);
	assert.deepEqual(readdirSync(pathModule.dirname(manifest)), ["manifest.json"]);
});

for (const takeover of [false, true]) {
	await test(
		`a cold proc publisher records its identity after the deadline on ${takeover ? "takeover" : "installation"}`,
		{ skip: process.platform !== "linux" && process.platform !== "android" },
		async (t) => {
			const { cwd } = temporaryNotes(t);
			const claim = join(cwd, "append.claim");
			if (takeover) {
				const prior = promisify(execFile)(process.execPath, ["-e", "process.exit(0)"]);
				const pid = requireValue(prior.child.pid);
				await prior;
				assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
				mkdirSync(claim);
				writeFileSync(join(claim, `${pid}-${randomUUID()}-unknown`), "previous contents");
			}
			const script = `
				import assert from "node:assert/strict";
				import { hash } from "node:crypto";
				import fs from "node:fs/promises";
				import { syncBuiltinESMExports } from "node:module";
				import { join } from "node:path";
				import { withMutationClaim } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
				const [claim, takeover] = process.argv.slice(1);
				const stat = await fs.readFile("/proc/self/stat", "utf8");
				const expected = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\\s+/u)[19];
				assert.match(expected, /^\\d+$/u);
				const now = performance.now.bind(performance);
				let advance = 0;
				performance.now = () => now() + advance;
				const { lstat } = fs;
				fs.lstat = (...args) => {
					if (args[0] === claim) advance = 1001;
					return lstat(...args);
				};
				syncBuiltinESMExports();
				await withMutationClaim(claim, async () => {
					const [marker] = await fs.readdir(claim);
					if (takeover === "true") assert.ok(marker.endsWith("-" + hash("sha256", expected)));
					else assert.equal(await fs.readFile(join(claim, marker), "utf8"), expected);
				});
			`;
			await promisify(execFile)(
				process.execPath,
				["--input-type=module", "-e", script, claim, String(takeover)],
				{ timeout: 15_000 },
			);
			assert.equal(existsSync(claim), false);
		},
	);
}

await test("a waiter outlasts the original deadline when the claim passes to a new publisher", async (t) => {
	const { cwd } = temporaryNotes(t);
	const claim = join(cwd, "append.claim");
	const note = join(cwd, "note.md");
	const hold = (record: string) => {
		const entered = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const complete = withPublicationClaim(claim, async () => {
			entered.resolve(undefined);
			await release.promise;
			appendFileSync(note, record);
		});
		return { entered: Promise.race([entered.promise, complete]), release, complete };
	};
	const first = hold("first\n");
	let second: ReturnType<typeof hold> | undefined;
	let advance = 0;
	let probes = 0;
	const { readdir } = fsPromises;
	const listings = t.mock.method(fsPromises, "readdir", async (path: string) => {
		if (path === claim) {
			switch (++probes) {
				case 2:
					first.release.resolve(undefined);
					await first.complete;
					second = hold("second\n");
					await second.entered;
					// The original deadline expires after the claim changes hands.
					advance = 1_000;
					break;
				case 3: {
					const publisher = requireValue(second);
					publisher.release.resolve(undefined);
					await publisher.complete;
					break;
				}
			}
		}
		return readdir(path);
	});
	observeNotesFs(t, () => listings.mock.restore());
	try {
		await first.entered;
		const now = performance.now.bind(performance);
		t.mock.method(performance, "now", () => now() + advance);
		assert.equal(
			await withPublicationClaim(claim, async () => appendFileSync(note, "waiter\n")),
			true,
		);
		assert.equal(readFileSync(note, "utf8"), "first\nsecond\nwaiter\n");
		assert.equal(existsSync(claim), false);
	} finally {
		first.release.resolve(undefined);
		second?.release.resolve(undefined);
		await Promise.allSettled([first.complete, second?.complete]);
	}
});

for (const handoff of [false, true]) {
	await test(`a final claim check follows ${handoff ? "a competing installation" : "a vanished marker"}`, async (t) => {
		const { cwd } = temporaryNotes(t);
		const claim = join(cwd, "append.claim");
		const entered = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const first = withPublicationClaim(claim, async () => {
			entered.resolve(undefined);
			await release.promise;
		});
		await Promise.race([entered.promise, first]);
		const now = performance.now.bind(performance);
		let advance = 0;
		let listings = 0;
		const { lstat, readdir, rename } = fsPromises;
		const successor = `${process.pid}-${randomUUID()}`;
		const marker = readFileSync(join(claim, requireValue(readdirSync(claim)[0])), "utf8");
		let installed = false;
		let observedSuccessor = false;
		let stats = 0;
		const claimStats = t.mock.method(
			fsPromises,
			"lstat",
			async (...args: Parameters<typeof lstat>) => {
				if (handoff && args[0] === claim && ++stats === 2) {
					release.resolve(undefined);
					await first;
				}
				if (handoff && args[0] === join(claim, successor)) {
					// The final check has now recognized the handoff and started a fresh budget.
					await rename(claim, `${claim}.released`);
					advance += 1_000;
				}
				return lstat(...args);
			},
		);
		const reads = t.mock.method(fsPromises, "readdir", async (path: string) => {
			if (path !== claim) {
				return readdir(path);
			}
			const list = await readdir(path);
			if (++listings === 2 && !handoff) {
				release.resolve(undefined);
				await first;
				advance = 1_000;
			}
			if (list[0] === successor) {
				observedSuccessor = true;
			}
			return list;
		});
		const moves = t.mock.method(
			fsPromises,
			"rename",
			async (...args: Parameters<typeof rename>) => {
				if (handoff && args[1] === claim && !installed) {
					installed = true;
					advance = 1_000;
					mkdirSync(claim);
					writeFileSync(join(claim, successor), marker);
				}
				await rename(...args);
			},
		);
		observeNotesFs(t, () => {
			claimStats.mock.restore();
			reads.mock.restore();
			moves.mock.restore();
		});
		t.mock.method(performance, "now", () => now() + advance);
		try {
			await withPublicationClaim(claim, async () => {
				if (handoff) {
					assert.equal(observedSuccessor, true);
				}
			});
			assert.equal(existsSync(claim), false);
		} finally {
			release.resolve(undefined);
			await first;
		}
	});
}

await test("staging cleanup failure cannot strand an installed manifest claim", async (t) => {
	const root = notesTempDirectory(t);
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
	const root = notesTempDirectory(t);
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
	const root = notesTempDirectory(t);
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
	const root = notesTempDirectory(t);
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

await test(
	"releasing a retargeted scope leaves the new scope's claim untouched",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd, root } = temporaryNotes(t);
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

await test(
	"an occupied claim path fails as not a directory without touching its data",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { cwd } = temporaryNotes(t);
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

await test("Windows claim contention can interrupt marker reads and atomic takeover without stranding the claim", async (t) => {
	const { cwd } = temporaryNotes(t);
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
	observeNotesFs(t, () => {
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
