import assert from "node:assert/strict";
import fs, {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { EntryLike, ProjectedEntry } from "../../src/contracts.ts";
import { scopeRecoveryTouches, sessionNoteTouches } from "../../src/note-evidence.ts";
import {
	createReferenceResolver,
	loadNotesBinding,
	scanSourceEntries,
	sourceEntries,
} from "../../src/note-provenance.ts";
import {
	NOTES_BINDING,
	NOTES_TOUCH,
	NoteAliasEscape,
	addressOfResolved,
	forkScope,
	inside,
	isCaseInsensitiveNotesRoot,
	matchNoteDirectory,
	noteMutationTarget,
	noteOwnershipKey,
	notePath,
	noteRelative,
	parseBinding,
	resolveNoteScopes,
	scopeDirectory,
	scopeNoteRelative,
	touchRecords,
	type ForkBinding,
	type NoteBinding,
	type NoteTouchRecord,
} from "../../src/note-scopes.ts";
import type { NoteTouch } from "../../src/recovery-note-touches.ts";

function fakeStat(
	originalStatSync: typeof fs.statSync,
	dev: number,
	ino: number,
	directory: boolean,
): fs.Stats {
	const sample = originalStatSync(tmpdir());
	return Object.assign(sample, {
		dev,
		ino,
		mode: directory ? 0o040755 : 0o100644,
	});
}

function makeEvidence(entries: readonly EntryLike[], projected?: readonly ProjectedEntry[]) {
	return {
		branch: entries,
		allEntries: entries,
		projected:
			projected ??
			entries.map((sourceEntry) => ({
				sourceEntry,
				messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
			})),
		retained: new Set<string>(),
	};
}

await test("R2-087: probeCaseInsensitive stops at mount boundaries and probes inside the mountpoint", (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX mount-boundary probe");
		return;
	}
	const { statSync, readdirSync } = fs;
	for (const mountCaseInsensitive of [false, true]) {
		const mount = `/Volumes/PosthorseMount_${mountCaseInsensitive ? "ci" : "cs"}_${process.pid}`;
		const probeRoot = `${mount}/notes`;
		const statMock = t.mock.method(
			fs,
			"statSync",
			(target: fs.PathLike, options?: fs.StatOptions) => {
				const text = String(target);
				if (text === probeRoot) {
					return;
				}
				if (text === mount) {
					return fakeStat(statSync, 2, 200, true);
				}
				if (text === "/Volumes") {
					// Parent volume is case-insensitive on a different device.
					return fakeStat(statSync, 1, 100, true);
				}
				if (text.toLowerCase() === mount.toLowerCase()) {
					// Would falsely report true if probeCaseInsensitive crossed into /Volumes.
					return fakeStat(statSync, 2, 200, true);
				}
				if (text === `${mount}/Alpha.md`) {
					return fakeStat(statSync, 2, 201, false);
				}
				if (text === `${mount}/aLPHA.MD`) {
					return mountCaseInsensitive ? fakeStat(statSync, 2, 201, false) : undefined;
				}
				return statSync(target, options);
			},
		);
		const readdirMock = t.mock.method(fs, "readdirSync", (target: fs.PathLike) => {
			if (String(target) === mount) {
				return ["Alpha.md"];
			}
			return readdirSync(target);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(isCaseInsensitiveNotesRoot(probeRoot), mountCaseInsensitive);
		} finally {
			statMock.mock.restore();
			readdirMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// Empty mountpoint is inconclusive and must NOT be permanently cached as false.
	const emptyMount = `/Volumes/PosthorseEmptyMount_${process.pid}`;
	const emptyProbeRoot = `${emptyMount}/notes`;
	let populated = false;
	const emptyStatMock = t.mock.method(
		fs,
		"statSync",
		(target: fs.PathLike, options?: fs.StatOptions) => {
			const text = String(target);
			if (text === emptyProbeRoot) {
				return;
			}
			if (text === emptyMount) {
				return fakeStat(statSync, 3, 300, true);
			}
			if (text === "/Volumes") {
				return fakeStat(statSync, 1, 100, true);
			}
			if (
				populated &&
				(text === `${emptyMount}/Alpha.md` || text === `${emptyMount}/aLPHA.MD`)
			) {
				return fakeStat(statSync, 3, 301, false);
			}
			return statSync(target, options);
		},
	);
	const emptyReaddirMock = t.mock.method(fs, "readdirSync", (target: fs.PathLike) => {
		if (String(target) === emptyMount) {
			return populated ? ["Alpha.md"] : [];
		}
		return readdirSync(target);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(isCaseInsensitiveNotesRoot(emptyProbeRoot), false);
		populated = true;
		assert.equal(isCaseInsensitiveNotesRoot(emptyProbeRoot), true);
	} finally {
		emptyStatMock.mock.restore();
		emptyReaddirMock.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("R2-088: inside(), notePath, and addressOfResolved block case-variant .FORKS paths on case-insensitive roots", (t) => {
	assert.equal(inside("/repo/.pi/notes/.forks", "/repo/.pi/notes/.FORKS/x", true), true);
	assert.equal(inside("/repo/.pi/notes/.forks", "/repo/.pi/notes/.FORKS/x", false), false);

	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-088-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const project = { root, scope: "" };
	const resolved = resolveNoteScopes([project]);
	if (isCaseInsensitiveNotesRoot(root)) {
		symlinkSync(".", join(root, "self"), "dir");
		assert.throws(() => notePath(project, "self/.FORKS/victim/notes/pwn.md"), NoteAliasEscape);
		assert.equal(
			addressOfResolved(join(root, ".FORKS", "victim", "notes", "a.md"), resolved),
			undefined,
		);
	}
});

await test("R2-089: Win32 trailing-dot/space and NTFS ADS .forks aliases are rejected, and scopeNoteRelative resolves exact scope root", (t) => {
	for (const alias of [
		".forks./victim/notes/pwn.md",
		".forks /victim/notes/pwn.md",
		".FORKS.. /victim/notes/pwn.md",
		".forks:stream",
		".FORKS :stream",
	]) {
		assert.throws(() => noteRelative(alias, "win32"), /managed \.forks/u, alias);
		assert.equal(
			matchNoteDirectory(`C:\\repo\\.pi\\notes\\${alias}`, ["C:\\repo\\.pi\\notes"], "win32"),
			undefined,
			alias,
		);
	}
	assert.equal(noteRelative(".forks./ok.md", "linux", false), ".forks./ok.md");

	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-089-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const project = { root, scope: "" };
	assert.equal(scopeNoteRelative(project, scopeDirectory(project)), ".");
	assert.equal(notePath(project, "."), scopeDirectory(project));
	assert.throws(() => noteMutationTarget(project, "."), /Invalid note path/u);
});

await test("R2-090: validScope rejects dot/staging fork segments, accepts Windows roots on POSIX, and validNoteName enforces root case rules", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-090-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const owner = { id: "fork-owner", timestamp: "2026-12-29T00:00:00.000Z" };
	const validForkScope = forkScope(owner);

	for (const badScope of [
		".forks/../notes",
		".forks/./notes",
		".forks//notes",
		".forks/.staging-abc/notes",
	]) {
		const binding: ForkBinding = {
			version: 1,
			kind: "fork",
			owner,
			root,
			scope: validForkScope,
			source: { root, scope: badScope },
			seeds: [],
			absent: [],
		};
		assert.equal(parseBinding(binding), undefined, `parseBinding should reject ${badScope}`);
		const touchEntry: EntryLike = {
			type: "custom",
			id: "t1",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner,
				scope: { root, scope: badScope },
				rootToolCallId: "c1",
				toolCallId: "c1",
				files: [{ root, scope: badScope, path: "a.md", kind: "write" }],
			},
		};
		assert.deepEqual(touchRecords([touchEntry]), [], `touchRecords should reject ${badScope}`);
	}

	// Archived Windows roots must remain valid on POSIX hosts.
	const winRoot = "C:\\Users\\proweb\\repo\\.pi\\notes";
	const uncRoot = "\\\\server\\share\\notes";
	for (const archivedRoot of [winRoot, uncRoot]) {
		const parsed = parseBinding({
			version: 1,
			kind: "project",
			owner,
			root: archivedRoot,
			scope: "",
		});
		assert.ok(parsed !== undefined, `expected validScope to accept ${archivedRoot}`);
		const winTouch: EntryLike = {
			type: "custom",
			id: "wt1",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner,
				scope: { root: archivedRoot, scope: "" },
				rootToolCallId: "c1",
				toolCallId: "c1",
				files: [{ root: archivedRoot, scope: "", path: "task.md", kind: "write" }],
			},
		};
		assert.equal(touchRecords([winTouch]).length, 1);
		// Windows roots must reject .FORKS/ and .forks./ even when parsed on POSIX.
		const badWinTouch: EntryLike = {
			type: "custom",
			id: "wt2",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner,
				scope: { root: archivedRoot, scope: "" },
				rootToolCallId: "c1",
				toolCallId: "c1",
				files: [
					{ root: archivedRoot, scope: "", path: ".FORKS/x/notes/a.md", kind: "write" },
				],
			},
		};
		assert.deepEqual(touchRecords([badWinTouch]), []);
	}

	if (isCaseInsensitiveNotesRoot(root)) {
		const badSeedBinding: ForkBinding = {
			version: 1,
			kind: "fork",
			owner,
			root,
			scope: validForkScope,
			source: { root, scope: "" },
			seeds: [],
			absent: [".FoRkS/victim/notes/a.md"],
		};
		assert.equal(parseBinding(badSeedBinding), undefined);
		const badTouch: EntryLike = {
			type: "custom",
			id: "t-case",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner,
				scope: { root, scope: "" },
				rootToolCallId: "c1",
				toolCallId: "c1",
				files: [{ root, scope: "", path: ".FoRkS/x", kind: "write" }],
			},
		};
		assert.deepEqual(touchRecords([badTouch]), []);
	}

	// Archived binding/touch whose old root became a symlink loop (ELOOP) must not abort replay.
	if (process.platform !== "win32") {
		const loopRoot = join(dir, "archived-loop-root");
		symlinkSync("archived-loop-root", loopRoot);
		const archivedBinding = parseBinding({
			version: 1,
			kind: "fork",
			owner,
			root: loopRoot,
			scope: validForkScope,
			source: { root: loopRoot, scope: "" },
			seeds: [],
			absent: ["task.md"],
		});
		assert.ok(archivedBinding !== undefined);
		const archivedTouch: EntryLike = {
			type: "custom",
			id: "t-loop",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner,
				scope: { root: loopRoot, scope: "" },
				rootToolCallId: "c-loop",
				toolCallId: "c-loop",
				files: [{ root: loopRoot, scope: "", path: "task.md", kind: "write" }],
			},
		};
		assert.equal(touchRecords([archivedTouch]).length, 1);
	}
});

await test("R2-091: matchNoteDirectory handles double slashes, normalized lengths, UNC case folding; noteOwnershipKey normalizes NFC on darwin", () => {
	assert.equal(
		matchNoteDirectory("/repo/.pi/notes//.forks/a/notes/t.md", ["/repo/.pi/notes"]),
		undefined,
	);
	assert.deepEqual(matchNoteDirectory("/repo/.pi/notes//t.md", ["/repo/.pi/notes"]), {
		directory: "/repo/.pi/notes",
		path: "t.md",
	});
	assert.deepEqual(
		matchNoteDirectory("/repo/.pi/notes/a/t.md", ["/repo/.pi/notes///", "/repo/.pi/notes/a"]),
		{ directory: "/repo/.pi/notes/a", path: "t.md" },
	);
	assert.deepEqual(
		matchNoteDirectory("//SERVER/SHARE/Notes/t.md", ["//server/share/notes"], "linux"),
		{ directory: "//server/share/notes", path: "t.md" },
	);
	assert.deepEqual(
		matchNoteDirectory("/Repo/.pi/Notes/Task.md", ["/repo/.pi/notes"], "darwin", true),
		{ directory: "/repo/.pi/notes", path: "Task.md" },
	);
	// Length-changing Unicode case folding and NFC/NFD normalization must slice at component boundaries.
	assert.deepEqual(matchNoteDirectory("/STRASSE/sub/a.md", ["/Straße"], "darwin", true), {
		directory: "/Straße",
		path: "sub/a.md",
	});
	assert.deepEqual(matchNoteDirectory("/Straße/sub/a.md", ["/STRASSE"], "darwin", true), {
		directory: "/STRASSE",
		path: "sub/a.md",
	});
	assert.deepEqual(
		matchNoteDirectory("/cafe\u0301/.pi/notes/t.md", ["/café/.pi/notes"], "darwin", false),
		{ directory: "/café/.pi/notes", path: "t.md" },
	);
	assert.equal(
		matchNoteDirectory("/\u0131/.pi/notes/t.md", ["/i/.pi/notes"], "darwin", true),
		undefined,
	);

	// Unicode NFC/NFD folding on darwin, exact preservation on case-sensitive Linux.
	assert.equal(
		noteOwnershipKey("café.md", true, "darwin"),
		noteOwnershipKey("cafe\u0301.md", true, "darwin"),
	);
	assert.equal(
		noteOwnershipKey("café.md", false, "darwin"),
		noteOwnershipKey("cafe\u0301.md", false, "darwin"),
	);
	assert.notEqual(
		noteOwnershipKey("café.md", false, "linux"),
		noteOwnershipKey("cafe\u0301.md", false, "linux"),
	);

	// APFS Unicode case folding: Straße.md <-> STRASSE.md <-> STRAẞE.md,
	// Greek σ.md <-> ς.md <-> Σ.md, while keeping Turkish dotless ı.md (\u0131) distinct from ASCII i.md.
	assert.equal(
		noteOwnershipKey("Straße.md", true, "darwin"),
		noteOwnershipKey("STRASSE.md", true, "darwin"),
	);
	assert.equal(
		noteOwnershipKey("Straße.md", true, "darwin"),
		noteOwnershipKey("STRAẞE.md", true, "darwin"),
	);
	assert.equal(
		noteOwnershipKey("\u03C3.md", true, "darwin"),
		noteOwnershipKey("\u03C2.md", true, "darwin"),
	);
	assert.equal(
		noteOwnershipKey("\u03C3.md", true, "darwin"),
		noteOwnershipKey("\u03A3.md", true, "darwin"),
	);
	assert.notEqual(
		noteOwnershipKey("i.md", true, "darwin"),
		noteOwnershipKey("\u0131.md", true, "darwin"),
	);
	assert.notEqual(
		noteOwnershipKey("Straße.md", false, "linux"),
		noteOwnershipKey("STRASSE.md", false, "linux"),
	);
	assert.notEqual(
		noteOwnershipKey("\u03C3.md", false, "linux"),
		noteOwnershipKey("\u03C2.md", false, "linux"),
	);
});

await test("R2-099: includedJournalHead does not skip note bindings when data contains nested customType before top-level customType", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-099-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sessionFile = join(dir, "ancestor.jsonl");
	const root = join(dir, ".pi", "notes");
	const header = {
		type: "session",
		id: "anc-1",
		timestamp: "2026-12-29T00:00:00.000Z",
		cwd: dir,
	};
	// Place `"data"` with a nested `"customType":"other"` BEFORE top-level `"customType"`.
	const reorderedBinding = {
		type: "custom",
		id: "b1",
		data: {
			customType: "other",
			version: 1,
			kind: "project",
			owner: { id: "anc-1", timestamp: "2026-12-29T00:00:00.000Z" },
			root,
			scope: "",
		},
		customType: NOTES_BINDING,
	};
	const unrelated = {
		type: "custom",
		id: "u1",
		customType: "unrelated-extension",
		data: { customType: NOTES_BINDING },
	};
	writeFileSync(
		sessionFile,
		`${JSON.stringify(header)}\n${JSON.stringify(reorderedBinding)}\n${JSON.stringify(unrelated)}\n`,
	);
	const entries = await sourceEntries(sessionFile);
	assert.deepEqual(
		entries.map((entry) => entry.id),
		["anc-1", "b1"],
	);
});

await test("R2-100: scanSourceEntries deduplicates symlink cycles, parentBinding preserves grandparent provenance, and project scopes skip ../manifest.json", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-100-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	// (a) Symlinked self-cycle in parentSession is scanned once.
	const cycleFile = join(dir, "a.jsonl");
	const cycleLink = join(dir, "link.jsonl");
	symlinkSync(cycleFile, cycleLink);
	const ownerA = { id: "cycle-1", timestamp: "2026-12-29T00:00:00.000Z" };
	const bindingA: NoteBinding = {
		version: 1,
		kind: "project",
		owner: ownerA,
		root: join(dir, ".pi", "notes"),
		scope: "",
	};
	writeFileSync(
		cycleFile,
		`${JSON.stringify({ type: "session", ...ownerA, parentSession: cycleLink })}\n${JSON.stringify({ type: "custom", id: "b1", customType: NOTES_BINDING, data: bindingA })}\n`,
	);
	const scan = await scanSourceEntries(cycleFile);
	assert.deepEqual(
		scan.entries.map((entry) => entry.id),
		["cycle-1", "b1"],
	);

	// (b) Grandparent -> parent (no binding) -> child preserves grandparent provenance.
	const gpFile = join(dir, "grandparent.jsonl");
	const pFile = join(dir, "parent.jsonl");
	const gpOwner = { id: "gp-1", timestamp: "2026-12-29T00:00:01.000Z" };
	const pOwner = { id: "p-1", timestamp: "2026-12-29T00:00:02.000Z" };
	const root = join(dir, "repo", ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const gpBinding: NoteBinding = {
		version: 1,
		kind: "project",
		owner: gpOwner,
		root,
		scope: "",
	};
	writeFileSync(
		gpFile,
		`${JSON.stringify({ type: "session", ...gpOwner })}\n${JSON.stringify({ type: "custom", id: "gp-b", customType: NOTES_BINDING, data: gpBinding })}\n`,
	);
	writeFileSync(
		pFile,
		`${JSON.stringify({ type: "session", ...pOwner, parentSession: gpFile })}\n`,
	);
	const childManager = SessionManager.inMemory(join(dir, "repo"));
	const childHeader = childManager.getHeader();
	assert.ok(childHeader !== null);
	childHeader.parentSession = pFile;
	const loaded = await loadNotesBinding(childManager, root, { entries: [], bindings: [] });
	assert.equal(loaded.binding.kind, "fork");
	assert.deepEqual(loaded.binding.source, { root, scope: "" });

	// (c) Project scope miss must not probe <root>/../manifest.json even if unreadable/directory.
	const badManifest = join(dirname(root), "manifest.json");
	mkdirSync(badManifest);
	if (process.platform !== "win32") {
		chmodSync(badManifest, 0o000);
	}
	try {
		const resolver = createReferenceResolver([]);
		assert.equal(await resolver.resolve({ root, scope: "" }, "missing.md"), undefined);
	} finally {
		if (process.platform !== "win32") {
			chmodSync(badManifest, 0o755);
		}
	}

	// (d) Indexed per-owner touch replay stays linear O(B + R) across all 20 distinct bindings.
	const manyBindings: ForkBinding[] = [];
	const instrumentedRecords: NoteTouchRecord[] = [];
	let ownerReads = 0;
	for (let i = 0; i < 20; i++) {
		const own = {
			id: `o-${i}`,
			timestamp: `2026-12-29T00:00:${String(i).padStart(2, "0")}.000Z`,
		};
		const b: ForkBinding = {
			version: 1,
			kind: "fork",
			owner: own,
			root,
			scope: forkScope(own),
			source: { root, scope: "" },
			seeds: [],
			absent: [],
		};
		manyBindings.push(b);
		for (let j = 0; j < 10; j++) {
			const rec: NoteTouchRecord = {
				version: 1,
				get owner() {
					ownerReads++;
					return own;
				},
				scope: { root, scope: b.scope },
				rootToolCallId: `c-${i}-${j}`,
				toolCallId: `c-${i}-${j}`,
				files: [{ root, scope: b.scope, path: `n-${j}.md`, kind: "delete" }],
			};
			instrumentedRecords.push(rec);
		}
	}
	const linearResolver = createReferenceResolver([], {
		bindings: manyBindings,
		records: instrumentedRecords,
	});
	writeFileSync(join(root, "n-9.md"), "parent copy");
	for (const binding of manyBindings) {
		assert.equal(await linearResolver.resolve(binding, "n-9.md"), undefined);
	}
	// 200 records indexed once + 200 sameOwner checks = 400 reads; O(B * R) would be >= 4000.
	assert.ok(
		ownerReads <= 600,
		`expected linear owner replay (<=600 owner reads across 20x200), got ${ownerReads}`,
	);
});

await test("R2-101: seedCandidates prefers parent's newer seed over grandparent's older seed at equal rank", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-101-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	const gpOwner = { id: "gp", timestamp: "2026-12-29T00:00:01.000Z" };
	const pOwner = { id: "p", timestamp: "2026-12-29T00:00:02.000Z" };
	const gpScope = forkScope(gpOwner);
	const pScope = forkScope(pOwner);
	mkdirSync(join(root, pScope), { recursive: true });
	writeFileSync(join(root, pScope, "task.md"), "parent updated content");

	const lineageOld = { root, scope: "", path: "task.md" };
	const lineageNew = { root, scope: gpScope, path: "task.md" };
	const identity = { size: 22, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1 };
	const gpBinding: ForkBinding = {
		version: 1,
		kind: "fork",
		owner: gpOwner,
		root,
		scope: gpScope,
		source: { root, scope: "" },
		seeds: [
			{
				path: "task.md",
				source: lineageOld,
				lineage: lineageOld,
				digest: "old-digest",
				identity,
				anchors: ["e1"],
			},
		],
		absent: [],
	};
	const pBinding: ForkBinding = {
		version: 1,
		kind: "fork",
		owner: pOwner,
		root,
		scope: pScope,
		source: { root, scope: gpScope },
		seeds: [
			{
				path: "task.md",
				source: { root, scope: gpScope, path: "task.md" },
				lineage: lineageNew,
				digest: "new-digest",
				identity,
				anchors: ["e1"],
			},
		],
		absent: [],
	};
	const childManager = SessionManager.inMemory(dir);
	const anchorId = childManager.appendMessage({
		role: "user",
		content: "keep anchor visible",
		timestamp: Date.now(),
	});
	// Patch seed anchors to match the visible message id in childManager.
	const gpSeed = gpBinding.seeds[0];
	const pSeed = pBinding.seeds[0];
	assert.ok(gpSeed !== undefined && pSeed !== undefined);
	const gpWithAnchor: ForkBinding = {
		...gpBinding,
		seeds: [{ ...gpSeed, anchors: [anchorId] }],
	};
	const pWithAnchor: ForkBinding = {
		...pBinding,
		seeds: [{ ...pSeed, anchors: [anchorId] }],
	};
	const journalEntries: EntryLike[] = [
		{ type: "custom", id: "b-gp", customType: NOTES_BINDING, data: gpWithAnchor },
		{ type: "custom", id: "b-p", customType: NOTES_BINDING, data: pWithAnchor },
	];
	const loaded = await loadNotesBinding(childManager, root, {
		entries: journalEntries,
		bindings: [gpWithAnchor, pWithAnchor],
	});
	assert.equal(loaded.binding.kind, "fork");
	const seed = loaded.binding.seeds.find((item) => item.path === "task.md");
	assert.ok(seed !== undefined, "expected task.md seed on grandchild fork");
	assert.deepEqual(seed.source, { root, scope: pScope, path: "task.md" });
	assert.deepEqual(seed.lineage, lineageNew);
});

await test("R2-102: receiptKey isolates codemode-background, projectedNotes filters idless omissions, and touchKey/scopeRecoveryTouches handle APFS & symlinks", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-r2-102-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const owner = { id: "o1", timestamp: "2026-12-29T00:00:00.000Z" };
	const scope = { root, scope: "" };

	// (a) Unrelated custom_message with runId does not collide with toolResult receipt.
	const collisionEntries: EntryLike[] = [
		{
			type: "custom",
			id: "t1",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner,
				scope,
				rootToolCallId: "c1",
				toolCallId: "c1",
				files: [{ ...scope, path: "task.md", kind: "write" }],
			} satisfies NoteTouchRecord,
		},
		{
			type: "message",
			id: "res-c1",
			message: { role: "toolResult", toolName: "notes", toolCallId: "c1", content: "ok" },
		},
		{
			type: "custom_message",
			id: "other-msg",
			customType: "unrelated-plugin",
			details: { runId: "c1" },
		},
		{ type: "context_edit", id: "ce1", targetId: "other-msg", replacement: null },
	];
	const collisionTouches = sessionNoteTouches(makeEvidence(collisionEntries)).touches;
	assert.deepEqual(
		collisionTouches.map((item) => item.notePath),
		["task.md"],
	);

	// (b) Omitted projected entries without `id` are filtered out cleanly.
	const idlessCall: EntryLike = {
		type: "message",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-hidden",
					name: "notes",
					arguments: { op: "write", path: "hidden.md", content: "secret" },
				},
			],
		},
	};
	const idlessResult: EntryLike = {
		type: "message",
		message: {
			role: "toolResult",
			toolName: "notes",
			toolCallId: "call-hidden",
			content: `Wrote ${join(root, "hidden.md")}`,
		},
	};
	const visibleCall: EntryLike = {
		type: "message",
		id: "vis-call",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-vis",
					name: "notes",
					arguments: { op: "write", path: "shown.md", content: "visible" },
				},
			],
		},
	};
	const visibleResult: EntryLike = {
		type: "message",
		id: "vis-res",
		message: {
			role: "toolResult",
			toolName: "notes",
			toolCallId: "call-vis",
			content: `Wrote ${join(root, "shown.md")}`,
		},
	};
	const idlessEntries = [idlessCall, idlessResult, visibleCall, visibleResult];
	assert.ok(visibleCall.message !== undefined && visibleResult.message !== undefined);
	const idlessProjected: ProjectedEntry[] = [
		{ sourceEntry: idlessCall, messages: [] },
		{ sourceEntry: idlessResult, messages: [] },
		{ sourceEntry: visibleCall, messages: [visibleCall.message] },
		{ sourceEntry: visibleResult, messages: [visibleResult.message] },
	];
	const idlessResultSet = sessionNoteTouches(makeEvidence(idlessEntries, idlessProjected));
	assert.deepEqual(
		idlessResultSet.touches.map((item) => item.notePath),
		["shown.md"],
	);
	assert.equal(idlessResultSet.visibleIds.has(""), false);

	// (c) Symlinked fork dir and APFS case variants in scopeRecoveryTouches & touchKey.
	const aliasDir = join(dir, "alias-root");
	symlinkSync(join(dir, ".pi"), aliasDir, "dir");
	const forkDir = join(root, ".forks", "f1", "notes");
	mkdirSync(forkDir, { recursive: true });
	const aliasForkFile = join(aliasDir, "notes", ".forks", "f1", "notes", "own.md");
	const recovery = {
		entries: [],
		bindings: [],
		destination: root,
		binding: undefined,
		fork: { owner, directories: [forkDir] },
	};
	const ownTouch: NoteTouch = {
		notePath: "own.md",
		absPath: aliasForkFile,
		kind: "full-write",
		entryId: "e1",
		inRetained: false,
	};
	const scopedOwn = scopeRecoveryTouches([ownTouch], recovery);
	assert.equal(scopedOwn.length, 1);
	const firstOwn = scopedOwn[0];
	assert.ok(firstOwn !== undefined);
	assert.equal(firstOwn.kind, "full-write");
	assert.equal(firstOwn.referenceScope, undefined);

	if (isCaseInsensitiveNotesRoot(root)) {
		// Parent touch with case-variant path strips back to `<root>`, not `<root>/Plans`.
		const parentTouch: NoteTouch = {
			notePath: "plans/task.md",
			absPath: join(root, "Plans", "Task.md"),
			kind: "full-write",
			entryId: "e2",
			inRetained: false,
		};
		const scopedParent = scopeRecoveryTouches([parentTouch], recovery);
		assert.equal(scopedParent.length, 1);
		const firstParent = scopedParent[0];
		assert.ok(firstParent !== undefined);
		assert.equal(firstParent.kind, "read");
		assert.equal(firstParent.referenceScope, root.replaceAll("\\", "/"));

		// Same-call case-variant recorded writes collapse to the latest touch on APFS.
		const caseEntries: EntryLike[] = [
			{
				type: "custom",
				id: "ct1",
				customType: NOTES_TOUCH,
				data: {
					version: 1,
					owner,
					scope,
					rootToolCallId: "c-case",
					toolCallId: "c-case",
					files: [
						{ ...scope, path: "Task.md", kind: "adopt" },
						{ ...scope, path: "task.md", kind: "write" },
					],
				} satisfies NoteTouchRecord,
			},
			{
				type: "message",
				id: "res-case",
				message: {
					role: "toolResult",
					toolName: "notes",
					toolCallId: "c-case",
					content: `Wrote ${join(aliasDir, "notes", "Task.md")}`,
				},
			},
		];
		const deduped = sessionNoteTouches(makeEvidence(caseEntries)).touches;
		assert.equal(deduped.length, 1);
		const onlyDeduped = deduped[0];
		assert.ok(onlyDeduped !== undefined);
		assert.equal(onlyDeduped.kind, "full-write");
		assert.deepEqual(onlyDeduped.owner, owner);
	}
});
