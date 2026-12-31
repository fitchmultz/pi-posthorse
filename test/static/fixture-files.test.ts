import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempDisposableSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitFixtureEnv, retainFile, retainSession, runFixtureGit } from "../fixture-files.ts";
import { setFixtureEnv } from "../harness.ts";

function evidenceFixture(t: TestContext) {
	using cleanup = new DisposableStack();
	const dir = cleanup.use(mkdtempDisposableSync(join(tmpdir(), "posthorse-evidence-"))).path;
	const evidence = join(dir, "evidence");
	setFixtureEnv(cleanup, "PI_COMPAT_EVIDENCE_DIR", evidence);
	const lifetime = cleanup.move();
	t.after(() => lifetime.dispose());
	return {
		evidence,
		project(name: string) {
			const root = join(dir, name, "project");
			mkdirSync(root, { recursive: true });
			return root;
		},
	};
}

await test("evidence copies isolate roots with the same basename and never overwrite earlier phases", (t) => {
	const fixture = evidenceFixture(t);
	for (const name of ["a", "b"]) {
		const project = fixture.project(name);
		const file = join(project, "journal.jsonl");
		writeFileSync(file, name);
		retainFile(project, file, "rewrite");
		writeFileSync(file, `${name}-updated`);
		retainFile(project, file, "rewrite");
	}
	const copies = readdirSync(fixture.evidence).map((directory) => {
		const root = join(fixture.evidence, directory);
		return [
			readFileSync(join(root, "rewrite-journal.jsonl"), "utf8"),
			readFileSync(join(root, "rewrite-2-journal.jsonl"), "utf8"),
		] as const;
	});
	assert.deepEqual(
		copies.toSorted(([left], [right]) => left.localeCompare(right)),
		[
			["a", "a-updated"],
			["b", "b-updated"],
		],
	);
});

await test("session evidence copies a written journal and distinguishes memory-only and pending snapshots", (t) => {
	const fixture = evidenceFixture(t);
	const root = fixture.project("session");
	const journal = join(root, "session.jsonl");
	const missing = join(root, "not-written-yet.jsonl");
	writeFileSync(journal, '{"version":1}\n');
	const header = { id: "session" };
	const entries = [{ id: "entry" }];
	for (const [phase, file] of [
		["on-disk", journal],
		["in-memory", undefined],
		["pending", missing],
	] as const) {
		retainSession(
			root,
			{
				getSessionFile: () => file,
				getHeader: () => header,
				getEntries: () => entries,
			},
			phase,
		);
	}
	const [directory] = readdirSync(fixture.evidence);
	assert.ok(directory !== undefined);
	const read = (name: string) => readFileSync(join(fixture.evidence, directory, name), "utf8");
	assert.equal(read("on-disk-session.jsonl"), '{"version":1}\n');
	for (const [phase, persistence, sessionFile] of [
		["in-memory", "in-memory", null],
		["pending", "journal not yet on disk", missing],
	] as const) {
		assert.deepEqual(JSON.parse(read(`${phase}.native-session.snapshot.json`)), {
			kind: "native session snapshot (no on-disk journal)",
			persistence,
			sessionFile,
			header,
			entries,
		});
	}
});

await test("fixture Git ignores inherited repositories and signing configuration", () => {
	using cleanup = new DisposableStack();
	const { path: root } = cleanup.use(mkdtempDisposableSync(join(tmpdir(), "posthorse-git-")));
	const config = join(root, "global.gitconfig");
	writeFileSync(config, "[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = missing-gpg\n");
	const repo = join(root, "repo");
	mkdirSync(repo);
	for (const [key, value] of Object.entries({
		GIT_CONFIG_GLOBAL: config,
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "commit.gpgSign",
		GIT_CONFIG_VALUE_0: "true",
		GIT_CONFIG_PARAMETERS: "'commit.gpgSign=true'",
		GIT_DIR: join(root, "wrong-repo"),
		GIT_WORK_TREE: join(root, "wrong-tree"),
		GIT_INDEX_FILE: join(root, "wrong-index"),
		GIT_COMMON_DIR: join(root, "wrong-common"),
		GIT_OBJECT_DIRECTORY: join(root, "wrong-objects"),
		GIT_ALTERNATE_OBJECT_DIRECTORIES: join(root, "wrong-alternates"),
		GIT_TEMPLATE_DIR: join(root, "wrong-template"),
	})) {
		setFixtureEnv(cleanup, key, value);
	}

	runFixtureGit(["init", "-q"], { cwd: repo });
	runFixtureGit(["commit", "--allow-empty", "-m", "fixture commit"], { cwd: repo });
	const env = gitFixtureEnv();
	assert.equal(
		execFileSync("git", ["log", "-1", "--format=%s"], {
			cwd: repo,
			env,
			encoding: "utf8",
		}).trim(),
		"fixture commit",
	);
	const configKeys = execFileSync("git", ["config", "--list", "--name-only"], {
		cwd: repo,
		env,
		encoding: "utf8",
	});
	assert.doesNotMatch(configKeys, /^commit\.gpgsign$/mu);
});
