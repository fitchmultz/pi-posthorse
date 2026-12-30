import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { MAX_NOTE_BYTES, type EntryLike } from "../../src/contracts.ts";
import { gitWorktreeRoot, notesDir } from "../../src/files.ts";
import {
	NoteDiscovery,
	noteLabel,
	searchNoteInventory,
	type DiscoveredNote,
} from "../../src/note-discovery.ts";
import { NoteInventory } from "../../src/note-inventory.ts";
import { createReferenceResolver } from "../../src/note-provenance.ts";
import {
	NOTES_BINDING,
	NOTES_TOUCH,
	forkScope,
	isCaseInsensitiveNotesRoot,
	sameScope,
	scopeDirectory,
	type ForkBinding,
} from "../../src/note-scopes.ts";
import { ensureManifest, fileDigest, fileIdentity } from "../../src/note-snapshots.ts";
import { SessionNotes } from "../../src/note-store.ts";
import { runFixtureGit } from "../fixture-files.ts";
import { setTimeout as delay } from "node:timers/promises";
import { sessionEntriesMetadata } from "../../src/host.ts";
import { notesIn, setup, toolText } from "../posthorse-helpers.ts";

function fakeDirent(
	directory: string,
	name: string,
	kind: "file" | "dir" | "symlink" | "unknown",
): fs.Dirent {
	const sample = fs.readdirSync(directory, { withFileTypes: true })[0];
	assert.ok(sample !== undefined, `expected at least one entry in ${directory}`);
	return Object.assign(sample, {
		name,
		parentPath: directory,
		path: directory,
		isFile: () => kind === "file",
		isDirectory: () => kind === "dir",
		isSymbolicLink: () => kind === "symlink",
		isBlockDevice: () => false,
		isCharacterDevice: () => false,
		isFIFO: () => false,
		isSocket: () => false,
	});
}

function makeSessionNotes(
	binding:
		| ForkBinding
		| {
				readonly version: 1;
				readonly kind: "project";
				readonly owner: { readonly id: string; readonly timestamp: string };
				readonly root: string;
				readonly scope: "";
		  },
	manager: SessionManager,
	sourceEntries: readonly EntryLike[] = [],
	sourceFile?: string,
): SessionNotes {
	const pi = {
		appendEntry(customType: string, data?: unknown) {
			manager.appendCustomEntry(customType, data);
		},
	};
	const journalEntries = sessionEntriesMetadata(manager);
	return new SessionNotes(
		pi,
		binding,
		manager,
		{ entries: sourceEntries, bindings: [], file: sourceFile, missing: [] },
		{ entries: journalEntries, bindings: [binding] },
	);
}

await test("R2-089 runtime: notes read accepts the exact absolute scope root directory while write rejects '.'", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-089-rt-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, ".pi", "notes");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);

	await notes(cwd, { op: "write", path: "alpha.md", content: "hello" });
	const byDot = toolText(await notes(cwd, { op: "read", path: "." }));
	const byAbsRoot = toolText(await notes(cwd, { op: "read", path: root }));
	assert.equal(byAbsRoot, byDot);
	assert.match(byAbsRoot, /alpha\.md/u);
	await assert.rejects(
		() => notes(cwd, { op: "write", path: ".", content: "nope" }),
		/Invalid note path/u,
	);
});

await test("R2-091/R2-092: symlinked manifest root does not duplicate own fork scope and NFC/NFD deletes do not resurrect parent notes", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-092-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const realRepo = join(dir, "real");
	const aliasRepo = join(dir, "alias");
	mkdirSync(join(realRepo, ".pi", "notes"), { recursive: true });
	symlinkSync(realRepo, aliasRepo, "dir");

	const realRoot = join(realRepo, ".pi", "notes");
	const aliasRoot = join(aliasRepo, ".pi", "notes");
	const owner = { id: "fork-1", timestamp: "2026-12-29T00:00:00.000Z" };
	const scope = forkScope(owner);
	const realBinding: ForkBinding = {
		version: 1,
		kind: "fork",
		owner,
		root: realRoot,
		scope,
		source: { root: realRoot, scope: "" },
		seeds: [],
		absent: [],
	};
	const aliasBinding: ForkBinding = {
		...realBinding,
		root: aliasRoot,
		source: { root: aliasRoot, scope: "" },
	};
	// Write manifest using the symlinked root while opening SessionNotes at the real root.
	await ensureManifest(aliasBinding);
	mkdirSync(join(realRoot, scope), { recursive: true });
	writeFileSync(join(realRoot, scope, "private.md"), "mine");

	const manager = SessionManager.inMemory(realRepo);
	const session = makeSessionNotes(realBinding, manager);
	const discovery = new NoteDiscovery();
	const listed = await discovery.list(session, { signal: undefined });
	assert.deepEqual(
		listed.files.map((item) => item.address.path),
		["private.md"],
	);
	const onlyFile = listed.files[0];
	assert.ok(onlyFile !== undefined);
	assert.equal(sameScope(onlyFile.address, realBinding), true);
	assert.deepEqual(onlyFile.copies, []);
	const label = noteLabel(onlyFile, session, listed.labeled);
	assert.match(label, /\[current;/u);
	assert.doesNotMatch(label, /identical copies/u);

	// Deleting a note under canonical root prevents resurrection even if binding used alias root.
	writeFileSync(join(realRoot, "café.md"), "parent copy");
	const entries: EntryLike[] = [
		{ type: "custom", id: "b1", customType: NOTES_BINDING, data: aliasBinding },
		{
			type: "custom",
			id: "t1",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner,
				scope: { root: realRoot, scope },
				rootToolCallId: "del-1",
				toolCallId: "del-1",
				files: [{ root: realRoot, scope, path: "café.md", kind: "delete" }],
			},
		},
	];
	const resolver = createReferenceResolver(entries);
	assert.equal(await resolver.resolve(aliasBinding, "café.md"), undefined);
	if (process.platform === "darwin") {
		assert.equal(await resolver.resolve(aliasBinding, "cafe\u0301.md"), undefined);
	}

	// APFS Unicode case folding: deleting Straße.md blocks resurrecting STRASSE.md from parent,
	// deleting σ.md blocks resurrecting final-sigma ς.md, while deleting i.md keeps distinct dotless ı.md.
	if (process.platform === "darwin" && isCaseInsensitiveNotesRoot(realRoot)) {
		writeFileSync(join(realRoot, "Straße.md"), "parent strasse");
		writeFileSync(join(realRoot, "\u03C3.md"), "parent sigma");
		writeFileSync(join(realRoot, "i.md"), "parent ascii i");
		writeFileSync(join(realRoot, "\u0131.md"), "parent dotless i");
		const foldEntries: EntryLike[] = [
			{ type: "custom", id: "bf1", customType: NOTES_BINDING, data: realBinding },
			{
				type: "custom",
				id: "tf1",
				customType: NOTES_TOUCH,
				data: {
					version: 1,
					owner,
					scope: { root: realRoot, scope },
					rootToolCallId: "del-strasse",
					toolCallId: "del-strasse",
					files: [
						{ root: realRoot, scope, path: "Straße.md", kind: "delete" },
						{ root: realRoot, scope, path: "\u03C3.md", kind: "delete" },
						{ root: realRoot, scope, path: "i.md", kind: "delete" },
					],
				},
			},
		];
		const foldResolver = createReferenceResolver(foldEntries);
		assert.equal(await foldResolver.resolve(realBinding, "STRASSE.md"), undefined);
		assert.equal(await foldResolver.resolve(realBinding, "STRAẞE.md"), undefined);
		assert.equal(await foldResolver.resolve(realBinding, "\u03C2.md"), undefined);
		assert.equal(await foldResolver.resolve(realBinding, "\u03A3.md"), undefined);
		assert.equal(await foldResolver.resolve(realBinding, "I.md"), undefined);
		const dotless = await foldResolver.resolve(realBinding, "\u0131.md");
		assert.ok(dotless !== undefined, "deleting i.md must not suppress distinct APFS file ı.md");
	}
});

await test("R2-093: invalidate clears stale ancestor listings, generation guard blocks stale readdir, and equal-mtime ties are deterministic", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-093-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const scope = { root, scope: "" };
	const constantRootStat = fs.statSync(root);

	// (a) Single-file under() followed by invalidate() still clears empty ancestor listing.
	const inventory = new NoteInventory();
	const { stat, readdir } = fsPromises;
	const statMock = t.mock.method(fsPromises, "stat", async (target: fs.PathLike) => {
		if (String(target) === root) {
			return constantRootStat;
		}
		return stat(target);
	});
	syncBuiltinESMExports();
	try {
		assert.deepEqual(
			await inventory.under(scope, undefined, { signal: undefined, notice: () => {} }),
			[],
		);
		writeFileSync(join(root, "a.md"), "fresh");
		const single = await inventory.under(scope, "a.md", {
			signal: undefined,
			notice: () => {},
		});
		assert.equal(single.length, 1);
		inventory.invalidate(scope, "a.md", false);
		const listed = await inventory.under(scope, undefined, {
			signal: undefined,
			notice: () => {},
		});
		assert.deepEqual(
			listed.map((file) => basename(file.path)),
			["a.md"],
		);
	} finally {
		statMock.mock.restore();
		syncBuiltinESMExports();
	}

	// (b) Concurrent invalidate() during paused readdir prevents stale readdir output from sticking.
	const dirB = join(dir, "gen-root");
	mkdirSync(dirB, { recursive: true });
	const scopeB = { root: dirB, scope: "" };
	const constantBStat = fs.statSync(dirB);
	const invB = new NoteInventory();
	let releaseReaddir!: () => void;
	const paused = new Promise<void>((resolve) => {
		releaseReaddir = resolve;
	});
	let pausedOnce = false;
	const statMockB = t.mock.method(fsPromises, "stat", async (target: fs.PathLike) => {
		if (String(target) === dirB) {
			return constantBStat;
		}
		return stat(target);
	});
	const readdirMockB = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof readdir>) => {
			if (String(args[0]) === dirB && !pausedOnce) {
				pausedOnce = true;
				await paused;
				return [];
			}
			return readdir(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		const inFlight = invB.under(scopeB, undefined, { signal: undefined, notice: () => {} });
		await delay(10);
		writeFileSync(join(dirB, "new.md"), "created concurrently");
		invB.invalidate(scopeB, "new.md", false);
		releaseReaddir();
		await inFlight;
		const after = await invB.under(scopeB, undefined, { signal: undefined, notice: () => {} });
		assert.deepEqual(
			after.map((file) => basename(file.path)),
			["new.md"],
		);
	} finally {
		statMockB.mock.restore();
		readdirMockB.mock.restore();
		syncBuiltinESMExports();
	}

	// (c) Deterministic tie-breaking independent of readdir order.
	const dirC = join(dir, "ties");
	mkdirSync(dirC, { recursive: true });
	for (const name of ["z.md", "a.md", "m.md"]) {
		const file = join(dirC, name);
		writeFileSync(file, name);
		utimesSync(file, 100, 100);
	}
	const scopeC = { root: dirC, scope: "" };
	const orderings = [
		["z.md", "m.md", "a.md"],
		["a.md", "m.md", "z.md"],
	];
	const results: string[][] = [];
	for (const order of orderings) {
		const invC = new NoteInventory();
		const rdMock = t.mock.method(fsPromises, "readdir", async () =>
			order.map((name) => fakeDirent(dirC, name, "file")),
		);
		syncBuiltinESMExports();
		try {
			const files = await invC.under(scopeC, undefined, {
				signal: undefined,
				notice: () => {},
			});
			results.push(files.map((file) => basename(file.path)));
		} finally {
			rdMock.mock.restore();
			syncBuiltinESMExports();
		}
	}
	assert.deepEqual(results[0], ["a.md", "m.md", "z.md"]);
	assert.deepEqual(results[1], results[0]);
});

await test("R2-094: DT_UNKNOWN escaping aliases, symlinks into hidden dirs, and async realpath races are safely blocked", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-094-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	const owner = { id: "f-094", timestamp: "2026-12-29T00:00:00.000Z" };
	const scope = { root, scope: forkScope(owner) };
	const scopeDir = scopeDirectory(scope);
	mkdirSync(scopeDir, { recursive: true });

	// (a) Hidden reserved directories targeted via visible symlinks (direct and nested subdir).
	const hiddenSub = join(scopeDir, ".posthorse-append-hidden", "sub");
	mkdirSync(hiddenSub, { recursive: true });
	writeFileSync(join(hiddenSub, "secret.md"), "hidden");
	symlinkSync(join(scopeDir, ".posthorse-append-hidden"), join(scopeDir, "alias-dir"), "dir");
	symlinkSync(hiddenSub, join(scopeDir, "alias-sub"), "dir");
	symlinkSync(join(hiddenSub, "secret.md"), join(scopeDir, "alias-file.md"));
	writeFileSync(join(scopeDir, "visible.md"), "ok");

	const inv = new NoteInventory();
	const notices: string[] = [];
	const files = await inv.under(scope, undefined, {
		signal: undefined,
		notice: (msg) => notices.push(msg),
	});
	assert.deepEqual(
		files.map((file) => basename(file.path)),
		["visible.md"],
	);
	assert.deepEqual(
		await inv.under(scope, "alias-dir", { signal: undefined, notice: () => {} }),
		[],
	);
	assert.deepEqual(
		await inv.under(scope, "alias-sub", { signal: undefined, notice: () => {} }),
		[],
	);
	assert.deepEqual(
		await inv.under(scope, "alias-file.md", { signal: undefined, notice: () => {} }),
		[],
	);

	// (b) DT_UNKNOWN dirent escaping a private fork scope is caught and reported.
	const outside = join(dir, "outside.md");
	writeFileSync(outside, "secret outside");
	symlinkSync(outside, join(scopeDir, "escape.md"));
	const rdMock = t.mock.method(fsPromises, "readdir", async () => [
		fakeDirent(scopeDir, "escape.md", "unknown"),
		fakeDirent(scopeDir, "visible.md", "unknown"),
	]);
	syncBuiltinESMExports();
	try {
		const invUnknown = new NoteInventory();
		const unknownNotices: string[] = [];
		const unknownFiles = await invUnknown.under(scope, undefined, {
			signal: undefined,
			notice: (msg) => unknownNotices.push(msg),
		});
		assert.deepEqual(
			unknownFiles.map((file) => basename(file.path)),
			["visible.md"],
		);
		assert.ok(unknownNotices.some((msg) => msg.includes("alias outside private notes scope")));
	} finally {
		rdMock.mock.restore();
		syncBuiltinESMExports();
	}

	// (c) Single-file under() and visibleAlias handle ENOENT and ELOOP during realpath without throwing.
	const raceFile = join(scopeDir, "race.md");
	symlinkSync(join(scopeDir, "visible.md"), raceFile);
	const { realpath } = fsPromises;
	for (const code of ["ENOENT", "ELOOP"]) {
		const rpMock = t.mock.method(fsPromises, "realpath", async (target: fs.PathLike) => {
			if (String(target) === raceFile) {
				throw Object.assign(new Error(code), { code });
			}
			return realpath(target);
		});
		syncBuiltinESMExports();
		try {
			const raceInv = new NoteInventory();
			assert.deepEqual(
				await raceInv.under(scope, "race.md", { signal: undefined, notice: () => {} }),
				[],
			);
			const walkFiles = await raceInv.under(scope, undefined, {
				signal: undefined,
				notice: () => {},
			});
			assert.deepEqual(
				walkFiles.map((file) => basename(file.path)),
				["visible.md"],
			);
		} finally {
			rpMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// (d) Single-file under() re-runs allowedTarget after async realpath (swapped file -> escaping symlink).
	const swapFile = join(scopeDir, "swap.md");
	writeFileSync(swapFile, "initially regular");
	const swapNotices: string[] = [];
	const swapRpMock = t.mock.method(fsPromises, "realpath", async (target: fs.PathLike) => {
		if (String(target) === swapFile) {
			return outside;
		}
		return realpath(target);
	});
	syncBuiltinESMExports();
	try {
		const swapInv = new NoteInventory();
		assert.deepEqual(
			await swapInv.under(scope, "swap.md", {
				signal: undefined,
				notice: (msg) => swapNotices.push(msg),
			}),
			[],
		);
		assert.ok(swapNotices.some((msg) => msg.includes("alias outside private notes scope")));
	} finally {
		swapRpMock.mock.restore();
		syncBuiltinESMExports();
	}

	// (e) Ancestor directory above notes root named `.posthorse-append-*` does NOT hide valid notes
	// or healthy external symlinks, while a symlink into an external `.posthorse-append-*` directory IS rejected.
	const parentHiddenRoot = join(dir, ".posthorse-append-workspace", "repo", ".pi", "notes");
	const externalVisibleDir = join(dir, ".posthorse-append-workspace", "external");
	const externalHiddenDir = join(externalVisibleDir, ".posthorse-append-hidden", "nested");
	mkdirSync(parentHiddenRoot, { recursive: true });
	mkdirSync(externalHiddenDir, { recursive: true });
	writeFileSync(join(parentHiddenRoot, "ok.md"), "visible despite ancestor name");
	writeFileSync(join(externalVisibleDir, "shared.md"), "visible external target");
	writeFileSync(join(externalHiddenDir, "secret.md"), "hidden external target");
	symlinkSync(join(externalVisibleDir, "shared.md"), join(parentHiddenRoot, "good-link.md"));
	symlinkSync(join(externalHiddenDir, "secret.md"), join(parentHiddenRoot, "bad-link.md"));
	const ancestorInv = new NoteInventory();
	const ancestorFiles = await ancestorInv.under(
		{ root: parentHiddenRoot, scope: "" },
		undefined,
		{ signal: undefined, notice: () => {} },
	);
	assert.deepEqual(ancestorFiles.map((file) => basename(file.path)).toSorted(), [
		"good-link.md",
		"ok.md",
	]);
	const ancestorSingle = await ancestorInv.under({ root: parentHiddenRoot, scope: "" }, "ok.md", {
		signal: undefined,
		notice: () => {},
	});
	assert.deepEqual(
		ancestorSingle.map((file) => basename(file.path)),
		["ok.md"],
	);
	assert.deepEqual(
		await ancestorInv.under({ root: parentHiddenRoot, scope: "" }, "bad-link.md", {
			signal: undefined,
			notice: () => {},
		}),
		[],
	);
	unlinkSync(join(parentHiddenRoot, "good-link.md"));
	unlinkSync(join(parentHiddenRoot, "bad-link.md"));

	// (f) Vanished DT_UNKNOWN entry during withFileTypes falls back to plain readdir + per-entry lstat.
	const { readdir } = fsPromises;
	let threwOnce = false;
	const fallbackRdMock = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof readdir>) => {
			if (String(args[0]) === parentHiddenRoot) {
				if (!threwOnce) {
					threwOnce = true;
					throw Object.assign(new Error("transient vanished dirent"), { code: "ENOENT" });
				}
				return ["vanished.md", "ok.md"];
			}
			return readdir(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		const fallbackInv = new NoteInventory();
		const fallbackFiles = await fallbackInv.under(
			{ root: parentHiddenRoot, scope: "" },
			undefined,
			{ signal: undefined, notice: () => {} },
		);
		assert.deepEqual(
			fallbackFiles.map((file) => basename(file.path)),
			["ok.md"],
		);
	} finally {
		fallbackRdMock.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("R2-095: projectScopes isolates unreadable/looping .forks, deleted forks, and broken manifest roots", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-095-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "own.md"), "healthy");
	const owner = { id: "proj-1", timestamp: "2026-12-29T00:00:00.000Z" };
	const binding = { version: 1, kind: "project", owner, root, scope: "" } as const;
	const manager = SessionManager.inMemory(dir);
	const session = makeSessionNotes(binding, manager);
	const discovery = new NoteDiscovery();

	// (a) Preexisting self-looping .forks symlink does not abort SessionNotes construction, filtered list, or read.
	const forks = join(root, ".forks");
	symlinkSync(".forks", forks);
	mkdirSync(join(root, "sub"), { recursive: true });
	writeFileSync(join(root, "sub", "nested.md"), "healthy nested");
	const sessionWithLoop = makeSessionNotes(binding, manager);
	const loopList = await discovery.list(sessionWithLoop, { signal: undefined });
	assert.deepEqual(loopList.files.map((item) => item.address.path).toSorted(), [
		"own.md",
		"sub/nested.md",
	]);
	assert.ok(loopList.notices.some((msg) => msg.includes("Cross-session notes unavailable")));
	const filteredLoopList = await discovery.list(sessionWithLoop, {
		path: "sub",
		signal: undefined,
	});
	assert.deepEqual(
		filteredLoopList.files.map((item) => item.address.path),
		["sub/nested.md"],
	);
	const accessedOwn = await sessionWithLoop.access("own.md");
	assert.equal(accessedOwn.kind, "own");
	rmSync(join(root, "sub"), { recursive: true, force: true });
	unlinkSync(forks);

	// (b) Fork deleted between readdir and readManifest produces no unmanaged notice.
	const transientFork = join(forks, "transient");
	mkdirSync(join(transientFork, "notes"), { recursive: true });
	const { readdir } = fsPromises;
	const rdMock = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof readdir>) => {
			const res = await readdir(...args);
			if (String(args[0]) === forks && existsSync(transientFork)) {
				rmSync(transientFork, { recursive: true, force: true });
			}
			return res;
		},
	);
	syncBuiltinESMExports();
	try {
		const cleanList = await discovery.list(session, { signal: undefined });
		assert.deepEqual(cleanList.notices, []);
	} finally {
		rdMock.mock.restore();
		syncBuiltinESMExports();
	}

	// (c) Broken manifest.root (symlink loop) emits notice for that entry without aborting project list.
	const badLoop = join(dir, "loop-root");
	symlinkSync("loop-root", badLoop);
	const badForkOwner = { id: "bad-fork", timestamp: "2026-12-29T00:00:01.000Z" };
	const badForkScope = forkScope(badForkOwner);
	const badManifestDir = join(root, dirname(badForkScope));
	mkdirSync(join(root, badForkScope), { recursive: true });
	writeFileSync(
		join(badManifestDir, "manifest.json"),
		JSON.stringify({
			version: 1,
			kind: "fork",
			owner: badForkOwner,
			root: badLoop,
			scope: badForkScope,
			source: null,
			seeds: [],
			absent: [],
		}),
	);
	const isolatedList = await discovery.list(session, { signal: undefined });
	assert.deepEqual(
		isolatedList.files.map((item) => item.address.path),
		["own.md"],
	);
	assert.ok(isolatedList.notices.some((msg) => msg.includes("Not indexed:")));
	rmSync(badManifestDir, { recursive: true, force: true });

	// (d) Vanished DT_UNKNOWN child inside .forks during readdir(withFileTypes) preserves healthy sibling forks.
	const healthyForkOwner = { id: "healthy-fork", timestamp: "2026-12-29T00:00:02.000Z" };
	const healthyForkScope = forkScope(healthyForkOwner);
	const healthyForkName = basename(dirname(healthyForkScope));
	const healthyManifestDir = join(root, dirname(healthyForkScope));
	mkdirSync(join(root, healthyForkScope), { recursive: true });
	writeFileSync(join(root, healthyForkScope, "sibling.md"), "healthy sibling fork note");
	writeFileSync(
		join(healthyManifestDir, "manifest.json"),
		JSON.stringify({
			version: 1,
			kind: "fork",
			owner: healthyForkOwner,
			root,
			scope: healthyForkScope,
			source: { root, scope: "" },
			seeds: [],
			absent: [],
		}),
	);
	let forksThrewOnce = false;
	const forksRdMock = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof readdir>) => {
			if (String(args[0]) === forks) {
				if (!forksThrewOnce) {
					forksThrewOnce = true;
					throw Object.assign(new Error("vanished fork child"), { code: "ENOENT" });
				}
				return ["vanished-fork", healthyForkName];
			}
			return readdir(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		const recoveredList = await discovery.list(session, { signal: undefined });
		assert.deepEqual(recoveredList.files.map((item) => item.address.path).toSorted(), [
			"own.md",
			"sibling.md",
		]);
	} finally {
		forksRdMock.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("R2-096: duplicate comparison drops vanished ENOENT copies silently, keeps digest-less entries, and hashes lineage groups in parallel", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-096-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	const owner = { id: "fork-096", timestamp: "2026-12-29T00:00:00.000Z" };
	const scope = forkScope(owner);
	const forkDir = join(root, scope);
	mkdirSync(forkDir, { recursive: true });

	// Create 8 same-lineage two-copy groups whose digests must be recomputed (mismatched seed identity).
	const seeds = [];
	const staleIdentity = { size: 999, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1 };
	for (let i = 0; i < 8; i++) {
		const name = `g${i}.md`;
		const body = `same content ${i}`;
		writeFileSync(join(root, name), body);
		writeFileSync(join(forkDir, name), body);
		seeds.push({
			path: name,
			source: { root, scope: "", path: name },
			lineage: { root, scope: "", path: name },
			digest: "stale",
			identity: staleIdentity,
			anchors: [],
		});
	}
	const binding: ForkBinding = {
		version: 1,
		kind: "fork",
		owner,
		root,
		scope,
		source: { root, scope: "" },
		seeds,
		absent: [],
	};
	await ensureManifest(binding);
	const manager = SessionManager.inMemory(dir);
	const session = makeSessionNotes(binding, manager);
	const discovery = new NoteDiscovery();

	// (a) Measure concurrency across the 8 groups (16 files) — must exceed 2 in flight!
	let active = 0;
	let peak = 0;
	const { createReadStream } = fs;
	const streamMock = t.mock.method(
		fs,
		"createReadStream",
		(target: fs.PathLike, options?: Parameters<typeof createReadStream>[1]) => {
			active++;
			peak = Math.max(peak, active);
			const stream = createReadStream(target, options);
			const finish = () => {
				active--;
			};
			stream.once("close", finish);
			return stream;
		},
	);
	syncBuiltinESMExports();
	try {
		const listed = await discovery.list(session, { signal: undefined });
		assert.equal(listed.files.length, 8);
		assert.equal(listed.notices.length, 0);
		assert.ok(peak > 2, `expected parallel lineage hashing (>2 concurrent), got peak=${peak}`);
		assert.ok(listed.files.every((item) => item.copies.length === 1));
	} finally {
		streamMock.mock.restore();
		syncBuiltinESMExports();
	}

	// (b) Vanished ENOENT copy during digest is omitted silently without a bogus notice.
	const vanishedParent = join(root, "g0.md");
	const discovery2 = new NoteDiscovery();
	const streamMock2 = t.mock.method(
		fs,
		"createReadStream",
		(target: fs.PathLike, options?: Parameters<typeof createReadStream>[1]) => {
			if (String(target) === vanishedParent && existsSync(vanishedParent)) {
				unlinkSync(vanishedParent);
			}
			return createReadStream(target, options);
		},
	);
	syncBuiltinESMExports();
	try {
		const listed = await discovery2.list(session, { signal: undefined });
		assert.equal(
			listed.notices.some((msg) => msg.includes("Duplicate comparison unavailable")),
			false,
		);
		const g0 = listed.files.find((item) => item.address.path === "g0.md");
		assert.ok(g0 !== undefined);
		assert.deepEqual(g0.copies, []);
	} finally {
		streamMock2.mock.restore();
		syncBuiltinESMExports();
	}

	// (c) Failed revision/digest emits notice instead of aborting, and keeps copies separate.
	writeFileSync(vanishedParent, "same content 0");
	const discovery3 = new NoteDiscovery();
	const revMock = t.mock.method(session, "revision", () => {
		throw Object.assign(new Error("loop in revision"), { code: "ELOOP" });
	});
	try {
		const listed = await discovery3.list(session, { signal: undefined });
		assert.equal(listed.files.length, 16);
		assert.ok(listed.notices.some((msg) => msg.includes("Duplicate comparison unavailable")));
	} finally {
		revMock.mock.restore();
	}
});

await test("R2-097: searchNoteInventory handles concurrent EISDIR/ELOOP and fstat skips files grown past MAX_NOTE_BYTES", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-097-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const owner = { id: "s-097", timestamp: "2026-12-29T00:00:00.000Z" };
	const binding = { version: 1, kind: "project", owner, root, scope: "" } as const;
	const manager = SessionManager.inMemory(dir);
	const session = makeSessionNotes(binding, manager);

	const replaced = join(root, "replaced.md");
	const loopFile = join(root, "loop.md");
	const grownBeforeStat = join(root, "grown.md");
	const grownAfterStat = join(root, "post-stat-grown.md");
	const healthy = join(root, "healthy.md");
	writeFileSync(replaced, "needle");
	writeFileSync(loopFile, "needle");
	writeFileSync(grownBeforeStat, "small");
	writeFileSync(grownAfterStat, "small");
	writeFileSync(healthy, "needle in healthy");

	const mkDiscovered = (filePath: string, name: string): DiscoveredNote => {
		const address = { root, scope: "", path: name };
		return {
			...fileIdentity(fs.statSync(filePath)),
			path: filePath,
			address,
			lineage: address,
			seed: undefined,
			copies: [],
		};
	};
	const files = [
		mkDiscovered(replaced, "replaced.md"),
		mkDiscovered(loopFile, "loop.md"),
		mkDiscovered(grownBeforeStat, "grown.md"),
		mkDiscovered(grownAfterStat, "post-stat-grown.md"),
		mkDiscovered(healthy, "healthy.md"),
	];

	// Mutate disk state AFTER inventory snapshot: directory replacement, real ELOOP symlink, and pre-fstat growth.
	unlinkSync(replaced);
	mkdirSync(replaced);
	unlinkSync(loopFile);
	symlinkSync("loop.md", loopFile);
	writeFileSync(grownBeforeStat, "x".repeat(MAX_NOTE_BYTES + 16));

	// Simulate post-fstat growth to 3 MiB and prove handle.read caps bytes at MAX_NOTE_BYTES + 1.
	let postStatBytesRead = 0;
	const { open } = fsPromises;
	const openMock = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (String(args[0]) === grownAfterStat) {
			const origStat = handle.stat.bind(handle);
			const origRead = handle.read.bind(handle);
			t.mock.method(handle, "stat", async (...statArgs: Parameters<typeof origStat>) => {
				const info = await origStat(...statArgs);
				// Grow the file past MAX_NOTE_BYTES *after* fstat already returned small size!
				writeFileSync(grownAfterStat, "z".repeat(MAX_NOTE_BYTES + 2 * 1024 * 1024));
				return info;
			});
			t.mock.method(handle, "read", async (...readArgs: Parameters<typeof origRead>) => {
				const res = await origRead(...readArgs);
				postStatBytesRead += res.bytesRead;
				return res;
			});
		}
		return handle;
	});
	syncBuiltinESMExports();
	try {
		const hits = await searchNoteInventory(
			session,
			{ files, notices: [], labeled: false },
			"needle",
			{ offset: 0, maxRows: 20 },
			undefined,
		);
		assert.deepEqual(hits.rows, ["healthy.md:1: needle in healthy"]);
		assert.equal(hits.skipped, 2);
		assert.ok(
			postStatBytesRead <= MAX_NOTE_BYTES + 1,
			`expected bounded post-fstat read <= ${MAX_NOTE_BYTES + 1}, got ${postStatBytesRead}`,
		);
	} finally {
		openMock.mock.restore();
		syncBuiltinESMExports();
	}

	// Post-inventory binding: search reads open the validated resolved target with O_NOFOLLOW and verify (dev, ino).
	const outsideSecret = join(dir, "outside-secret.md");
	writeFileSync(outsideSecret, "needle in external secret");
	const forkOwner = { id: "fork-097", timestamp: "2026-12-29T00:00:01.000Z" };
	const forkScopePath = forkScope(forkOwner);
	const forkDir = join(root, forkScopePath);
	mkdirSync(forkDir, { recursive: true });
	const directSwapped = join(forkDir, "swapped-to-symlink.md");
	const inodeReplaced = join(forkDir, "replaced-inode.md");
	const insideTarget = join(forkDir, "inside-target.md");
	const validAlias = join(forkDir, "valid-alias.md");
	writeFileSync(directSwapped, "initial benign");
	writeFileSync(inodeReplaced, "initial benign");
	writeFileSync(insideTarget, "needle in validated inside target");
	symlinkSync(insideTarget, validAlias);
	const forkBinding: ForkBinding = {
		version: 1,
		kind: "fork",
		owner: forkOwner,
		root,
		scope: forkScopePath,
		source: null,
		seeds: [],
		absent: [],
	};
	const forkSession = makeSessionNotes(forkBinding, manager);
	const discovery = new NoteDiscovery();
	const snapshot = await discovery.list(forkSession, {
		scope: forkDir,
		signal: undefined,
	});
	// Swap direct file -> escaping symlink, replace another file with a strictly distinct inode, and retarget validAlias -> outsideSecret.
	unlinkSync(directSwapped);
	symlinkSync(outsideSecret, directSwapped);
	const replacementSibling = join(forkDir, ".posthorse-replacement.tmp");
	writeFileSync(replacementSibling, "needle in swapped inode");
	fs.renameSync(replacementSibling, inodeReplaced);
	unlinkSync(validAlias);
	symlinkSync(outsideSecret, validAlias);

	const boundHits = await searchNoteInventory(
		forkSession,
		snapshot,
		"needle",
		{ offset: 0, maxRows: 20 },
		undefined,
	);
	assert.deepEqual(boundHits.rows.toSorted(), [
		"inside-target.md:1: needle in validated inside target",
		"valid-alias.md:1: needle in validated inside target",
	]);
});

await test("R2-098: #references folds folder filters on APFS, normalizes './' and './.', and readReference preserves ancestor fork lineage", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-098-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const rootA = join(dir, "repo-a", ".pi", "notes");
	const rootB = join(dir, "repo-b", ".pi", "notes");
	mkdirSync(join(rootA, "topic"), { recursive: true });
	mkdirSync(rootB, { recursive: true });

	const parentOwner = { id: "parent-098", timestamp: "2026-12-29T00:00:00.000Z" };
	const parentForkScope = forkScope(parentOwner);
	const parentForkDir = join(rootA, parentForkScope);
	mkdirSync(join(parentForkDir, "topic"), { recursive: true });
	const body = "shared ancestor lineage";
	const lineageAddress = { root: rootA, scope: "", path: "topic/a.md" };
	writeFileSync(join(rootA, "topic", "a.md"), body);
	writeFileSync(join(parentForkDir, "topic", "a.md"), body);
	const digest = await fileDigest(join(parentForkDir, "topic", "a.md"));
	const parentBinding: ForkBinding = {
		version: 1,
		kind: "fork",
		owner: parentOwner,
		root: rootA,
		scope: parentForkScope,
		source: { root: rootA, scope: "" },
		seeds: [
			{
				path: "topic/a.md",
				source: lineageAddress,
				lineage: lineageAddress,
				digest,
				identity: fileIdentity(fs.statSync(join(parentForkDir, "topic", "a.md"))),
				anchors: [],
			},
		],
		absent: [],
	};
	await ensureManifest(parentBinding);

	const parentSessionFile = join(dir, "parent.jsonl");
	writeFileSync(
		parentSessionFile,
		`${JSON.stringify({ type: "session", ...parentOwner })}\n${JSON.stringify({ type: "custom", id: "pb", customType: NOTES_BINDING, data: parentBinding })}\n`,
	);

	// Child fork in rootB has a local copy with the same lineage and a read touch on topic/a.md.
	const childOwner = { id: "child-098", timestamp: "2026-12-29T00:00:01.000Z" };
	const childScope = forkScope(childOwner);
	const childBinding: ForkBinding = {
		version: 1,
		kind: "fork",
		owner: childOwner,
		root: rootB,
		scope: childScope,
		source: { root: rootA, scope: parentForkScope },
		seeds: [],
		absent: [],
	};
	const childManager = SessionManager.inMemory(join(dir, "repo-b"));
	childManager.appendCustomEntry(NOTES_BINDING, childBinding);
	childManager.appendMessage({
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "r1",
				name: "notes",
				arguments: { op: "read", path: "topic/a.md" },
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	childManager.appendCustomEntry(NOTES_TOUCH, {
		version: 1,
		owner: childOwner,
		scope: { root: rootB, scope: childScope },
		rootToolCallId: "r1",
		toolCallId: "r1",
		files: [{ root: rootA, scope: parentForkScope, path: "topic/a.md", kind: "read" }],
	});
	childManager.appendMessage({
		role: "toolResult",
		toolCallId: "r1",
		toolName: "notes",
		content: [
			{
				type: "text",
				text: `Read-only live reference: notes read {"scope":"${parentForkDir}","path":"topic/a.md"}\n${body}`,
			},
		],
		isError: false,
		timestamp: Date.now(),
	});

	const session = makeSessionNotes(childBinding, childManager, [], parentSessionFile);
	const discovery = new NoteDiscovery();

	// "./" and "./." normalize to root instead of throwing.
	for (const rootFolder of ["./", "./."]) {
		const listed = await discovery.list(session, { path: rootFolder, signal: undefined });
		assert.deepEqual(
			listed.files.map((item) => item.address.path),
			["topic/a.md"],
		);
		// readReference preserved ancestor fork manifest seed & lineage!
		assert.deepEqual(listed.files[0]?.lineage, lineageAddress);
	}

	// Case-insensitive folder filter on APFS finds "topic/a.md" when filtering by "Topic".
	if (isCaseInsensitiveNotesRoot(rootB)) {
		const filtered = await discovery.list(session, { path: "Topic", signal: undefined });
		assert.deepEqual(
			filtered.files.map((item) => item.address.path),
			["topic/a.md"],
		);
	}
});

await test("R2-103: outer lexical repo does not shadow inner symlinked repo, gitdir loops fall back cleanly, and .PI/git case-folds on APFS", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-103-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	// (a) Outer repo + symlink to inner repo subdir resolves to inner repo.
	const outer = join(dir, "outer");
	const inner = join(dir, "inner");
	mkdirSync(join(inner, "subdir"), { recursive: true });
	mkdirSync(outer, { recursive: true });
	runFixtureGit(["init", "-q"], { cwd: outer });
	runFixtureGit(["init", "-q"], { cwd: inner });
	const link = join(outer, "link");
	symlinkSync(join(inner, "subdir"), link, "dir");
	assert.equal(gitWorktreeRoot(link), inner);
	assert.equal(notesDir(link), join(inner, ".pi", "notes"));

	// (b) Gitdir symlink loop falls back to local checkout notes without throwing.
	const loopRepo = join(dir, "loop-repo");
	mkdirSync(loopRepo, { recursive: true });
	symlinkSync("loop", join(loopRepo, "loop"));
	writeFileSync(join(loopRepo, ".git"), "gitdir: loop\n");
	assert.equal(notesDir(loopRepo), join(loopRepo, ".pi", "notes"));

	// (c) Case-variant .PI/git and mixed-case repo share one package-notes store on case-insensitive FS.
	if (isCaseInsensitiveNotesRoot(dir)) {
		const project = join(dir, "pkg-project");
		const checkout = join(project, ".pi", "git", "github.com", "Acme", "Tool");
		mkdirSync(checkout, { recursive: true });
		runFixtureGit(["init", "-q"], { cwd: checkout });
		const upperCwd = join(project, ".PI", "git", "github.com", "Acme", "Tool");
		const lowerCwd = join(project, ".pi", "git", "github.com", "acme", "tool");
		const expected = join(
			project,
			".pi",
			"package-notes",
			hash("sha256", "github.com/acme/tool", "hex"),
			"notes",
		);
		// Pre-populate legacy mixed-case store and open via lowercase alias FIRST!
		const legacyMixed = join(
			project,
			".pi",
			"package-notes",
			hash("sha256", "github.com/Acme/Tool", "hex"),
			"notes",
		);
		mkdirSync(legacyMixed, { recursive: true });
		writeFileSync(join(legacyMixed, "legacy.md"), "preserved from mixed-case store");
		assert.equal(notesDir(lowerCwd), expected);
		assert.equal(
			readFileSync(join(expected, "legacy.md"), "utf8"),
			"preserved from mixed-case store",
		);
		assert.equal(notesDir(upperCwd), expected);

		// APFS Unicode case folding: Straße/STRASSE and Greek σ/ς resolve to the same package-notes store hash.
		if (process.platform === "darwin") {
			const unicodeCheckout = join(project, ".pi", "git", "github.com", "acme", "Straße");
			mkdirSync(unicodeCheckout, { recursive: true });
			runFixtureGit(["init", "-q"], { cwd: unicodeCheckout });
			const upperUnicodeCwd = join(project, ".pi", "git", "github.com", "acme", "STRASSE");
			const expectedUnicode = join(
				project,
				".pi",
				"package-notes",
				hash("sha256", "github.com/acme/strasse", "hex"),
				"notes",
			);
			assert.equal(notesDir(unicodeCheckout), expectedUnicode);
			assert.equal(notesDir(upperUnicodeCwd), expectedUnicode);

			const sigmaCheckout = join(project, ".pi", "git", "github.com", "acme", "\u03C3");
			mkdirSync(sigmaCheckout, { recursive: true });
			runFixtureGit(["init", "-q"], { cwd: sigmaCheckout });
			const finalSigmaCwd = join(project, ".pi", "git", "github.com", "acme", "\u03C2");
			const expectedSigma = join(
				project,
				".pi",
				"package-notes",
				hash("sha256", "github.com/acme/\u03C3", "hex"),
				"notes",
			);
			assert.equal(notesDir(sigmaCheckout), expectedSigma);
			assert.equal(notesDir(finalSigmaCwd), expectedSigma);
		}
	}
});

await test("R2-104: checkout migration handles Windows EPERM/EACCES, DT_UNKNOWN dirents, restored-mtime edits, and torn copies", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-104-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const makePkg = (name: string) => {
		const project = join(dir, name);
		const checkout = join(project, ".pi", "git", "github.com", "acme", "tool");
		mkdirSync(checkout, { recursive: true });
		runFixtureGit(["init", "-q"], { cwd: checkout });
		const local = join(checkout, ".pi", "notes");
		mkdirSync(join(local, "sub"), { recursive: true });
		const moved = join(
			project,
			".pi",
			"package-notes",
			hash("sha256", "github.com/acme/tool", "hex"),
			"notes",
		);
		return { checkout, local, moved };
	};

	// (a) Same-size edit with restored mtime is NOT unlinked (ctimeNs catches it).
	{
		const { checkout, local, moved } = makePkg("ctime-guard");
		const source = join(local, "sub", "state.md");
		writeFileSync(source, "old");
		utimesSync(source, 50, 50);
		mkdirSync(join(moved, "sub"), { recursive: true });
		const { linkSync } = fs;
		const linkMock = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (String(from) === source) {
				throw Object.assign(new Error("cross-volume"), { code: "EXDEV" });
			}
			linkSync(from, to);
			// Same-size overwrite followed by restoring original mtime!
			writeFileSync(source, "new");
			utimesSync(source, 50, 50);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			assert.equal(readFileSync(join(moved, "sub", "state.md"), "utf8"), "old");
			assert.equal(readFileSync(source, "utf8"), "new");
		} finally {
			linkMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// (b) Source altered during copyFileSync is NOT published to destination.
	{
		const { checkout, local, moved } = makePkg("torn-copy");
		const source = join(local, "sub", "state.md");
		writeFileSync(source, "old-content");
		mkdirSync(join(moved, "sub"), { recursive: true });
		const { linkSync, copyFileSync } = fs;
		const linkMock = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (String(from) === source) {
				throw Object.assign(new Error("cross-volume"), { code: "EXDEV" });
			}
			linkSync(from, to);
		});
		const copyMock = t.mock.method(fs, "copyFileSync", (from: fs.PathLike, to: fs.PathLike) => {
			copyFileSync(from, to);
			if (String(from) === source) {
				writeFileSync(source, "modified-mid-copy");
			}
		});
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			assert.equal(existsSync(join(moved, "sub", "state.md")), false);
			assert.equal(readFileSync(source, "utf8"), "modified-mid-copy");
		} finally {
			linkMock.mock.restore();
			copyMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// (c) DT_UNKNOWN dirents in mergeCheckoutNotes still migrate files and subdirectories.
	{
		const { checkout, local, moved } = makePkg("dt-unknown");
		writeFileSync(join(local, "sub", "nested.md"), "nested-body");
		writeFileSync(join(local, "top.md"), "top-body");
		mkdirSync(moved, { recursive: true });
		const localDirents = [
			fakeDirent(local, "sub", "unknown"),
			fakeDirent(local, "top.md", "unknown"),
		];
		const subDirents = [fakeDirent(join(local, "sub"), "nested.md", "unknown")];
		const { readdirSync } = fs;
		const rdMock = t.mock.method(
			fs,
			"readdirSync",
			(...args: Parameters<typeof readdirSync>) => {
				const text = String(args[0]);
				if (text === local) {
					return localDirents;
				}
				if (text === join(local, "sub")) {
					return subDirents;
				}
				return readdirSync(...args);
			},
		);
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			assert.equal(readFileSync(join(moved, "top.md"), "utf8"), "top-body");
			assert.equal(readFileSync(join(moved, "sub", "nested.md"), "utf8"), "nested-body");
		} finally {
			rdMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// (d) Windows EPERM on renameSync merges into concurrently-created destination directory.
	{
		const { checkout, local, moved } = makePkg("win-eperm");
		writeFileSync(join(local, "sub", "race.md"), "from-local");
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(originalPlatform !== undefined);
		const { renameSync } = fs;
		const rnMock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (String(from) === local && String(to) === moved) {
				mkdirSync(moved, { recursive: true });
				throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			}
			renameSync(from, to);
		});
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			assert.equal(readFileSync(join(moved, "sub", "race.md"), "utf8"), "from-local");
		} finally {
			Object.defineProperty(process, "platform", originalPlatform);
			rnMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// (e) No-hard-link fallback uses exclusive wx creation and NEVER overwrites a concurrent writer's newer note.
	{
		const { checkout, local, moved } = makePkg("exclusive-no-link");
		writeFileSync(join(local, "sub", "race.md"), "older-checkout-copy");
		mkdirSync(join(moved, "sub"), { recursive: true });
		const targetFile = join(moved, "sub", "race.md");
		const linkMock = t.mock.method(fs, "linkSync", () => {
			throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
		});
		const { openSync } = fs;
		const openMock = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
			if (String(args[0]) === targetFile && args[1] === "wx") {
				// Simulate a concurrent writer creating a newer note right before wx open!
				writeFileSync(targetFile, "concurrent-newer-note");
			}
			return openSync(...args);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			// Concurrent writer's newer note MUST survive untouched (EEXIST), and checkout copy stays un-unlinked.
			assert.equal(readFileSync(targetFile, "utf8"), "concurrent-newer-note");
			assert.equal(
				readFileSync(join(local, "sub", "race.md"), "utf8"),
				"older-checkout-copy",
			);
		} finally {
			linkMock.mock.restore();
			openMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// (f) mergeCheckoutNotes recovers healthy siblings when readdirSync(withFileTypes) fails on a vanished entry.
	{
		const { checkout, local, moved } = makePkg("vanished-dirent");
		writeFileSync(join(local, "healthy.md"), "survived");
		mkdirSync(moved, { recursive: true });
		const { readdirSync } = fs;
		let threwSyncOnce = false;
		const rdMock = t.mock.method(
			fs,
			"readdirSync",
			(...args: Parameters<typeof readdirSync>) => {
				if (String(args[0]) === local) {
					if (!threwSyncOnce) {
						threwSyncOnce = true;
						throw Object.assign(new Error("vanished entry"), { code: "ENOENT" });
					}
					return ["vanished.md", "healthy.md"];
				}
				return readdirSync(...args);
			},
		);
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			assert.equal(readFileSync(join(moved, "healthy.md"), "utf8"), "survived");
		} finally {
			rdMock.mock.restore();
			syncBuiltinESMExports();
		}
	}
});
