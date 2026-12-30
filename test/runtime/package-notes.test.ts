import { strict as assert } from "node:assert";
import { hash } from "node:crypto";
import fs, {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempDisposableSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as sdk from "@earendil-works/pi-coding-agent";
import { isPublicationTemporaryName, notesDir } from "../../src/files.ts";
import { gitFixtureEnv, runFixtureGit } from "../fixture-files.ts";
import { isolateAgentDir, requireForkCapability } from "../host-helpers.ts";

function projectStore(project: string, identity = "github.com/acme/tool"): string {
	return join(project, ".pi", "package-notes", hash("sha256", identity, "hex"), "notes");
}
function git(cwd: string, ...args: readonly string[]): void {
	runFixtureGit(args, { cwd });
}
function packageCheckout(project: string): string {
	const checkout = join(project, ".pi", "git", "github.com", "acme", "tool");
	mkdirSync(join(checkout, "src"), { recursive: true });
	git(checkout, "init", "-q");
	writeFileSync(join(checkout, "tracked.txt"), "package source");
	git(checkout, "add", "tracked.txt");
	git(
		checkout,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-qm",
		"initial",
	);
	return checkout;
}
function writeCheckoutNote(checkout: string, content: string): string {
	const local = join(checkout, ".pi", "notes");
	mkdirSync(join(local, "task"), { recursive: true });
	writeFileSync(join(local, "task", "state.md"), content);
	return local;
}
function updateCheckout(checkout: string): void {
	// Model the changed-commit cleanup contract of official Pi 1.9.0 and later.
	git(checkout, "reset", "--hard", "HEAD");
	git(checkout, "clean", "-fdx");
}

function selectGeneration(project: string): string {
	const parent = join(project, ".pi", "git", "github.com", "acme");
	mkdirSync(parent, { recursive: true });
	const generation = mkdtempSync(join(parent, ".pi-git-"));
	mkdirSync(`${generation}.state`);
	writeFileSync(join(`${generation}.state`, "owner"), "tool");
	symlinkSync(basename(generation), join(parent, "tool"), "dir");
	return packageCheckout(project);
}

for (const scope of ["global", "project"]) {
	await test(`${scope} package notes follow the install across Git generations`, (t) => {
		if (
			!requireForkCapability(
				t,
				typeof Reflect.get(sdk, "resolveGitPackagePath") === "function",
				"resolveGitPackagePath",
			)
		) {
			return;
		}
		const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-generation-")));
		t.after(() => rmSync(project, { recursive: true, force: true }));
		const agent = join(project, scope === "global" ? ".pi" : "agent");
		isolateAgentDir(t, agent);
		const moved =
			scope === "global"
				? join(agent, "notes", "github.com", "acme", "tool")
				: projectStore(project);
		const live = selectGeneration(project);
		const pinned = realpathSync(live);
		const previous =
			scope === "global"
				? join(dirname(moved), basename(pinned))
				: projectStore(project, `github.com/acme/${basename(pinned)}`);
		mkdirSync(previous, { recursive: true });
		writeFileSync(join(previous, "earlier.md"), "before upgrade");
		writeFileSync(join(previous, "conflict.md"), "pinned version");
		mkdirSync(moved, { recursive: true });
		writeFileSync(join(moved, "conflict.md"), "stable version");
		assert.equal(notesDir(live), moved);
		assert.equal(readFileSync(join(moved, "earlier.md"), "utf8"), "before upgrade");
		assert.equal(readFileSync(join(moved, "conflict.md"), "utf8"), "stable version");
		assert.deepEqual(readdirSync(previous), ["conflict.md"]);
		assert.equal(readFileSync(join(previous, "conflict.md"), "utf8"), "pinned version");

		const worktree = join(project, "worktree");
		git(pinned, "worktree", "add", "--detach", worktree);
		const local = writeCheckoutNote(pinned, "pinned");
		fs.unlinkSync(live);
		selectGeneration(project);
		const current = writeCheckoutNote(live, "current");

		assert.equal(notesDir(worktree), moved);
		assert.equal(existsSync(local), false);
		assert.equal(readFileSync(join(moved, "task", "state.md"), "utf8"), "pinned");
		assert.equal(readFileSync(join(current, "task", "state.md"), "utf8"), "current");
		assert.equal(notesDir(join(pinned, "src")), moved);
		assert.equal(notesDir(realpathSync(live)), moved);
		assert.equal(notesDir(live), moved);

		const nested = realpathSync(selectGeneration(live));
		assert.equal(
			notesDir(nested),
			scope === "global"
				? join(moved, ".pi", "git", "github.com", "acme", "tool")
				: projectStore(project, "github.com/acme/tool/.pi/git/github.com/acme/tool"),
		);
	});
}

await test("project package notes survive official Pi's clean, unchanged, and interrupted updates", async (t) => {
	if (typeof Reflect.get(sdk, "resolveGitPackagePath") === "function") {
		t.skip("Fitch Pi uses Git generations, covered by the generation survival tests");
		return;
	}
	using root = mkdtempDisposableSync(join(tmpdir(), "posthorse-project-package-"));
	const project = realpathSync(root.path);
	const previousEnv = process.env;
	process.env = { ...gitFixtureEnv(), GIT_ALLOW_PROTOCOL: "file", PI_OFFLINE: "0" };
	t.after(() => {
		process.env = previousEnv;
	});
	const checkout = packageCheckout(project);
	const upstream = join(project, "upstream");
	git(project, "clone", checkout, upstream);
	git(upstream, "checkout", "-b", "fixture-update");
	git(checkout, "remote", "add", "origin", pathToFileURL(upstream).href);
	const source = "git:https://github.com/acme/tool@fixture-update";
	const agentDir = join(project, "agent");
	const packages = new sdk.DefaultPackageManager({
		cwd: project,
		agentDir,
		settingsManager: sdk.SettingsManager.inMemory(),
		commandOutput: "capture",
	});
	assert.equal(packages.addSourceToSettings(source, { local: true }), true);
	assert.equal(packages.getInstalledPath(source, "project"), checkout);

	const local = writeCheckoutNote(checkout, "before migration");
	const moved = projectStore(project);
	assert.equal(notesDir(join(checkout, "src")), moved);
	assert.equal(existsSync(local), false);
	const tracked = join(checkout, "tracked.txt");
	const untracked = join(checkout, "leftover.txt");
	const marker = join(dirname(checkout), `.${basename(checkout)}.pi-update-incomplete`);
	const assertNotesSurvived = (): void => {
		assert.equal(existsSync(local), false);
		assert.equal(notesDir(checkout), moved);
		assert.equal(readFileSync(join(moved, "task", "state.md"), "utf8"), "before migration");
	};

	writeFileSync(tracked, "local edit");
	writeFileSync(untracked, "untracked");
	await packages.update(source);
	assert.equal(readFileSync(tracked, "utf8"), "local edit");
	assert.equal(readFileSync(untracked, "utf8"), "untracked");
	assertNotesSurvived();

	writeFileSync(join(upstream, "tracked.txt"), "updated package source");
	git(upstream, "commit", "-qam", "update");
	await packages.update(source);
	assert.equal(readFileSync(tracked, "utf8"), "updated package source");
	assert.equal(existsSync(untracked), false);
	assert.equal(existsSync(marker), false);
	assertNotesSurvived();

	// The reset already reached the new commit, but the interrupted clean left the marker.
	writeFileSync(marker, "");
	writeFileSync(untracked, "left over from interrupted cleanup");
	await packages.update(source);
	assert.equal(existsSync(untracked), false);
	assert.equal(existsSync(marker), false);
	assertNotesSurvived();
});

await test("fresh project package notes are isolated by project, including symlinked project paths", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-isolation-")));
	try {
		const first = join(dir, "first");
		const second = join(dir, "second");
		const firstCheckout = packageCheckout(first);
		const secondCheckout = packageCheckout(second);
		symlinkSync(first, join(dir, "alias"), "dir");
		const moved = notesDir(firstCheckout);
		assert.equal(moved, projectStore(first));
		assert.equal(
			notesDir(join(dir, "alias", ".pi", "git", "github.com", "acme", "tool", "src")),
			moved,
		);
		assert.notEqual(notesDir(secondCheckout), moved);
		mkdirSync(moved, { recursive: true });
		writeFileSync(join(moved, "fresh.md"), "new notes");
		updateCheckout(firstCheckout);
		assert.equal(readFileSync(join(notesDir(firstCheckout), "fresh.md"), "utf8"), "new notes");
		assert.equal(existsSync(join(notesDir(secondCheckout), "fresh.md")), false);
		assert.equal(existsSync(join(firstCheckout, ".pi")), false);
		assert.equal(notesDir(first), join(first, ".pi", "notes"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes written back into the checkout merge into the existing package store", () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-merge-")));
	try {
		const checkout = packageCheckout(project);
		const local = writeCheckoutNote(checkout, "canonical");
		const moved = notesDir(checkout);
		mkdirSync(join(local, "task", "extra"), { recursive: true });
		writeFileSync(join(local, "task", "late.md"), "older session");
		writeFileSync(join(local, "task", "extra", "nested.md"), "nested");

		assert.equal(notesDir(checkout), moved);
		assert.equal(existsSync(local), false);
		updateCheckout(checkout);
		assert.equal(readFileSync(join(moved, "task", "state.md"), "utf8"), "canonical");
		assert.equal(readFileSync(join(moved, "task", "late.md"), "utf8"), "older session");
		assert.equal(readFileSync(join(moved, "task", "extra", "nested.md"), "utf8"), "nested");
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

for (const linkFailure of [undefined, "EPERM", "ENOTSUP"]) {
	await test(`linked checkout merges across volumes with ${linkFailure ?? "hard links"} at the destination`, (t) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-volume-")));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const project = join(dir, "project");
		const external = join(dir, "external");
		mkdirSync(external);
		mkdirSync(join(project, ".pi"), { recursive: true });
		symlinkSync(external, join(project, ".pi", "git"), "dir");
		const checkout = packageCheckout(project);
		const local = writeCheckoutNote(checkout, "checkout contents");
		writeFileSync(join(local, "late.md"), "late arrival");
		mkdirSync(join(local, "task", "extra"));
		writeFileSync(join(local, "task", "extra", "nested.md"), "nested");
		const moved = projectStore(project);
		mkdirSync(join(moved, "task"), { recursive: true });
		writeFileSync(join(moved, "task", "state.md"), "canonical");

		// Only operations crossing the simulated volume boundary fail with EXDEV.
		const { linkSync, renameSync } = fs;
		const crossVolume = (source: string, target: string): void => {
			if (source.startsWith(external) && target.startsWith(moved)) {
				throw Object.assign(new Error("cross-volume"), { code: "EXDEV" });
			}
		};
		t.mock.method(fs, "renameSync", (source: string, target: string) => {
			crossVolume(source, target);
			renameSync(source, target);
		});
		t.mock.method(fs, "linkSync", (source: string, target: string) => {
			crossVolume(source, target);
			assert.equal(dirname(source), dirname(target));
			assert.ok(isPublicationTemporaryName(basename(source)));
			if (linkFailure !== undefined) {
				throw Object.assign(new Error("no hard links"), { code: linkFailure });
			}
			linkSync(source, target);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			assert.equal(readFileSync(join(moved, "task", "state.md"), "utf8"), "canonical");
			assert.equal(readFileSync(join(moved, "late.md"), "utf8"), "late arrival");
			assert.equal(readFileSync(join(moved, "task", "extra", "nested.md"), "utf8"), "nested");
			assert.deepEqual(readdirSync(local, { recursive: true }), [
				"task",
				join("task", "state.md"),
			]);
			assert.equal(
				readFileSync(join(local, "task", "state.md"), "utf8"),
				"checkout contents",
			);
			assert.equal(
				readdirSync(moved, { encoding: "utf8", recursive: true }).some((name) =>
					name.endsWith(".tmp"),
				),
				false,
			);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});
}

for (const change of ["replace after link", "replace after copy", "edit after copy"]) {
	await test(`package note cleanup keeps a newer checkout note: ${change}`, (t) => {
		const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-race-")));
		t.after(() => rmSync(project, { recursive: true, force: true }));
		const checkout = packageCheckout(project);
		const local = writeCheckoutNote(checkout, "old");
		const source = join(local, "task", "state.md");
		fs.utimesSync(source, 50, 50);
		const moved = projectStore(project);
		mkdirSync(join(moved, "task"), { recursive: true });
		const target = join(moved, "task", "state.md");

		const { linkSync } = fs;
		t.mock.method(fs, "linkSync", (from: string, to: string) => {
			if (from === source && change !== "replace after link") {
				throw Object.assign(new Error("cross-volume"), { code: "EXDEV" });
			}
			linkSync(from, to);
			assert.equal(to, target);
			if (change === "edit after copy") {
				// Same inode and size, with a deterministic change in modification time.
				writeFileSync(source, "new");
				fs.utimesSync(source, 100, 100);
			} else {
				const replacement = join(local, "replacement.md");
				writeFileSync(replacement, "new");
				fs.utimesSync(replacement, 50, 50);
				fs.renameSync(replacement, source);
			}
		});
		syncBuiltinESMExports();
		try {
			assert.equal(notesDir(checkout), moved);
			assert.equal(readFileSync(target, "utf8"), "old");
			assert.equal(readFileSync(source, "utf8"), "new");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});
}

await test("a package note collision leaves both versions untouched and still merges siblings", () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-collision-")));
	try {
		const checkout = packageCheckout(project);
		const moved = projectStore(project);
		mkdirSync(join(moved, "task"), { recursive: true });
		writeFileSync(join(moved, "task", "state.md"), "canonical");
		const local = writeCheckoutNote(checkout, "checkout contents");
		writeFileSync(join(local, "task", "sibling.md"), "late arrival");
		assert.equal(notesDir(checkout), moved);
		assert.equal(readFileSync(join(moved, "task", "state.md"), "utf8"), "canonical");
		assert.equal(readFileSync(join(local, "task", "state.md"), "utf8"), "checkout contents");
		assert.equal(readFileSync(join(moved, "task", "sibling.md"), "utf8"), "late arrival");
		assert.equal(existsSync(join(local, "task", "sibling.md")), false);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("package storage detection leaves containers and similarly named ordinary repositories alone", () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-boundary-")));
	try {
		packageCheckout(project);
		const owner = join(project, ".pi", "git", "github.com", "acme");
		assert.equal(notesDir(owner), join(owner, ".pi", "notes"));
		const ordinary = join(project, ".pi", "git-other", "github.com", "acme", "tool");
		mkdirSync(ordinary, { recursive: true });
		git(ordinary, "init", "-q");
		assert.equal(notesDir(ordinary), join(ordinary, ".pi", "notes"));
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("linked project-package worktrees share relocated notes outside the outermost package tree", () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-worktree-")));
	try {
		const checkout = packageCheckout(project);
		const worktree = join(project, "worktree");
		git(checkout, "worktree", "add", "--detach", worktree);
		assert.equal(notesDir(worktree), notesDir(checkout));
		const nested = packageCheckout(checkout);
		const local = writeCheckoutNote(nested, "nested package notes");
		const moved = projectStore(project, "github.com/acme/tool/.pi/git/github.com/acme/tool");
		assert.equal(notesDir(nested), moved);
		assert.equal(existsSync(local), false);
		updateCheckout(nested);
		assert.equal(readFileSync(join(moved, "task", "state.md"), "utf8"), "nested package notes");
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("selecting an occupied destination never replaces real note contents", () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-blocked-")));
	try {
		const checkout = packageCheckout(project);
		const local = writeCheckoutNote(checkout, "still local");
		const moved = projectStore(project);
		mkdirSync(dirname(moved), { recursive: true });
		writeFileSync(moved, "not a directory");
		assert.equal(notesDir(checkout), moved);
		assert.equal(readFileSync(join(local, "task", "state.md"), "utf8"), "still local");
		assert.equal(readFileSync(moved, "utf8"), "not a directory");
		assert.equal(lstatSync(local).isDirectory(), true);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

for (const [segment, parts] of [
	["container", []],
	["host", ["github.com"]],
	["repository", ["github.com", "acme", "tool"]],
] as const) {
	await test(`project package notes survive cleanup through a symlinked ${segment}`, () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-linked-")));
		try {
			const project = join(dir, "project");
			const external = join(dir, "external");
			const container = join(project, ".pi", "git");
			const link = join(container, ...parts);
			mkdirSync(external, { recursive: true });
			mkdirSync(join(link, ".."), { recursive: true });
			symlinkSync(external, link, "dir");
			const checkout = packageCheckout(project);
			const local = writeCheckoutNote(checkout, "linked package notes");
			const moved = projectStore(project);
			assert.equal(notesDir(join(checkout, "src")), moved);
			assert.equal(existsSync(local), false);
			updateCheckout(checkout);
			assert.equal(
				readFileSync(join(moved, "task", "state.md"), "utf8"),
				"linked package notes",
			);
			assert.equal(notesDir(checkout), moved);
			const worktree = join(dir, "worktree");
			git(checkout, "worktree", "add", "--detach", worktree);
			assert.equal(notesDir(worktree), join(realpathSync(checkout), ".pi", "notes"));
			// A physical path has no backlink from which to discover the project-level symlink.
			assert.equal(
				notesDir(realpathSync(checkout)),
				join(realpathSync(checkout), ".pi", "notes"),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

await test("project packages with separate Git metadata keep shared notes in that metadata directory", () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-package-separate-git-")));
	try {
		const checkout = packageCheckout(project);
		const metadata = join(project, "metadata");
		git(checkout, "init", `--separate-git-dir=${metadata}`);
		const moved = join(metadata, ".pi", "notes");
		assert.equal(notesDir(checkout), moved);
		mkdirSync(moved, { recursive: true });
		writeFileSync(join(moved, "state.md"), "external metadata notes");
		updateCheckout(checkout);
		assert.equal(
			readFileSync(join(notesDir(checkout), "state.md"), "utf8"),
			"external metadata notes",
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

for (const segment of ["container", "repository"]) {
	await test(`global package ${segment} symlink coverage remains explicit`, () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-global-linked-")));
		const previous = process.env["PI_CODING_AGENT_DIR"];
		const agent = join(dir, "agent");
		process.env["PI_CODING_AGENT_DIR"] = agent;
		try {
			const external = join(dir, "external");
			const checkout = join(agent, "git", "github.com", "acme", "tool");
			const link = segment === "container" ? join(agent, "git") : checkout;
			mkdirSync(external, { recursive: true });
			mkdirSync(join(link, ".."), { recursive: true });
			symlinkSync(external, link, "dir");
			mkdirSync(checkout, { recursive: true });
			git(checkout, "init", "-q");
			const expected =
				segment === "container"
					? join(agent, "notes", "github.com", "acme", "tool")
					: join(external, ".pi", "notes");
			assert.equal(notesDir(checkout), expected);
		} finally {
			if (previous === undefined) {
				delete process.env["PI_CODING_AGENT_DIR"];
			} else {
				process.env["PI_CODING_AGENT_DIR"] = previous;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

for (const linked of [false, true]) {
	await test(`global-nested notes preserve the existing store with checkout link=${linked}`, () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-global-nested-")));
		const previousAgent = process.env["PI_CODING_AGENT_DIR"];
		const agent = join(dir, "agent");
		process.env["PI_CODING_AGENT_DIR"] = agent;
		try {
			const outer = join(agent, "git", "github.com", "acme", "outer");
			const checkout = packageCheckout(outer);
			const previous = join(
				agent,
				"notes",
				"github.com",
				"acme",
				"outer",
				".pi",
				"git",
				"github.com",
				"acme",
				"tool",
			);
			mkdirSync(previous, { recursive: true });
			writeFileSync(join(previous, "state.md"), "existing global descendant notes");
			const local = join(checkout, ".pi", "notes");
			if (linked) {
				mkdirSync(join(checkout, ".pi"), { recursive: true });
				symlinkSync(previous, local, "dir");
			}
			assert.equal(notesDir(checkout), previous);
			assert.equal(
				readFileSync(join(notesDir(checkout), "state.md"), "utf8"),
				"existing global descendant notes",
			);
			updateCheckout(checkout);
			assert.equal(notesDir(checkout), previous);
			assert.equal(
				readFileSync(join(notesDir(checkout), "state.md"), "utf8"),
				"existing global descendant notes",
			);
			assert.equal(existsSync(join(agent, "package-notes")), false);
		} finally {
			if (previousAgent === undefined) {
				delete process.env["PI_CODING_AGENT_DIR"];
			} else {
				process.env["PI_CODING_AGENT_DIR"] = previousAgent;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
