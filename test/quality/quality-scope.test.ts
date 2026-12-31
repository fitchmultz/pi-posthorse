import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { scopeReleaseQualityControls } from "../../scripts/release-quality-scope.ts";
import { repository } from "../quality-support.ts";

const SCOPE = join(repository, "scripts", "release-quality-scope.ts");
const GIT_ENV: NodeJS.ProcessEnv = {
	...process.env,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
};

function fixtureRepository() {
	const dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-scope-"));
	try {
		execFileSync("git", ["init", "--initial-branch=main", dir.path], { env: GIT_ENV });
		return dir;
	} catch (error) {
		dir.remove();
		throw error;
	}
}

function readHead(root: string): string {
	const head = readFileSync(join(root, ".git", "HEAD"), "utf8").trim();
	const ref = /^ref:\s+(.+)$/u.exec(head)?.[1];
	return ref === undefined ? head : readFileSync(join(root, ".git", ref), "utf8").trim();
}

function commit(root: string, edits: Readonly<Record<string, string | null>>): string {
	for (const [file, text] of Object.entries(edits)) {
		const path = join(root, file);
		if (text === null) {
			rmSync(path);
		} else {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		}
	}
	execFileSync("git", ["-C", root, "add", "--all"], { env: GIT_ENV });
	execFileSync(
		"git",
		[
			"-C",
			root,
			"-c",
			"user.name=quality scope",
			"-c",
			"user.email=quality-scope@example.invalid",
			"commit",
			"--quiet",
			"--allow-empty",
			"--message=fixture",
		],
		{ env: GIT_ENV },
	);
	return readHead(root);
}

await test("a pull request on fast paths skips the disposable controls and keeps unrelated test/quality-* paths fast", () => {
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	const head = commit(project.path, {
		"src/feature.ts": "export const feature = 1;\n",
		"test/static/feature.test.ts": 'import { test } from "node:test";\n',
		"test/quality-metrics.test.ts": "export {};\n",
		"docs/feature.md": "# Feature\n",
		"changelog.d/note.md": "note\n",
	});
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, false);
	assert.deepEqual(
		[...plan.files],
		[
			"changelog.d/note.md",
			"docs/feature.md",
			"src/feature.ts",
			"test/quality-metrics.test.ts",
			"test/static/feature.test.ts",
		],
	);
	assert.match(plan.reason, /product source and tests; documentation and policy/);
});

await test("a pull request does not adopt main's paths advanced past the branch point", () => {
	using project = fixtureRepository();
	commit(project.path, { "src/anchor.ts": "export {};\n" });
	execFileSync("git", ["-C", project.path, "branch", "pr"], { env: GIT_ENV });
	const base = commit(project.path, { "scripts/verify.ts": "export {};\n" });
	execFileSync("git", ["-C", project.path, "checkout", "--quiet", "pr"], { env: GIT_ENV });
	const head = commit(project.path, { "src/feature.ts": "export const feature = 1;\n" });
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, false);
	assert.deepEqual([...plan.files], ["src/feature.ts"]);
});

await test("quality-machinery and unclassified paths fail closed onto the controls", () => {
	const machineryPaths = [
		"package.json",
		"package-lock.json",
		".oxlintrc.json",
		".oxfmtrc.json",
		"tsconfig.json",
		"roam/tsconfig.json",
		".fitchhub/standards-record.json",
		"scripts/check-size.sh",
		"scripts/check-waivers.mjs",
		"scripts/verify.ts",
		".github/workflows/ci.yml",
		"test/quality/quality-policy.test.ts",
		"test/quality-support.ts",
		"src/core-contracts.ts",
		"src/contracts.ts",
		"src/boundary.ts",
		"test/pi-loader.ts",
		"test/static/boundary.test.ts",
		"unknown.cfg",
	];
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	const head = commit(project.path, {
		"src/feature.ts": "export const fast = true;\n",
		...Object.fromEntries(machineryPaths.map((path) => [path, "{}\n"])),
	});
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, true);
	assert.equal(
		plan.reason,
		`Default rule: these changed paths are on no fast path, so the controls are required: ${machineryPaths
			.toSorted()
			.map((path) => JSON.stringify(path))
			.join(", ")}.`,
	);
});

await test("deleted machinery paths and empty pull-request diffs require the controls", () => {
	using project = fixtureRepository();
	const base = commit(project.path, {
		"tsconfig.json": "{}\n",
		"src/anchor.ts": "export {};\n",
	});
	const deleted = commit(project.path, { "tsconfig.json": null });
	const deletedPlan = scopeReleaseQualityControls(
		{ event: "pull_request", base, head: deleted },
		project.path,
	);
	assert.equal(deletedPlan.controlsRequired, true);
	assert.deepEqual([...deletedPlan.files], ["tsconfig.json"]);

	const empty = commit(project.path, {});
	const emptyPlan = scopeReleaseQualityControls(
		{ event: "pull_request", base: deleted, head: empty },
		project.path,
	);
	assert.equal(emptyPlan.controlsRequired, true);
	assert.match(emptyPlan.reason, /No changed paths/);
});

await test("release controls follow the unversioned source, not the generated bump", () => {
	using project = fixtureRepository();
	commit(project.path, { "package.json": "{}" });
	const source = commit(project.path, { "src/change.ts": "export {};" });
	const machinery = commit(project.path, { "scripts/verify.ts": "export {};" });
	for (const event of ["push", "schedule", "workflow_dispatch", "workflow_call"]) {
		assert.equal(
			scopeReleaseQualityControls({ event, head: source }, project.path).controlsRequired,
			false,
		);
		assert.equal(
			scopeReleaseQualityControls({ event, head: machinery }, project.path).controlsRequired,
			true,
		);
	}
});

await test("invalid or unknown pull-request revisions are rejected", () => {
	assert.throws(() => scopeReleaseQualityControls({ event: "pull_request" }), /full commit SHAs/);
	assert.throws(
		() => scopeReleaseQualityControls({ event: "pull_request", base: "abc", head: "def" }),
		/full commit SHAs/,
	);
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	assert.throws(() =>
		scopeReleaseQualityControls(
			{ event: "pull_request", base, head: "f".repeat(40) },
			project.path,
		),
	);
});

await test("the CLI records workflow outputs, prints usage, and rejects a missing event", () => {
	using output = mkdtempDisposableSync(join(tmpdir(), "posthorse-scope-output-"));
	const outputFile = join(output.path, "github-output.txt");
	const summaryFile = join(output.path, "github-summary.md");
	const result = spawnSync(process.execPath, [SCOPE, "--event", "push"], {
		encoding: "utf8",
		env: {
			...process.env,
			GITHUB_OUTPUT: outputFile,
			GITHUB_STEP_SUMMARY: summaryFile,
		},
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readFileSync(outputFile, "utf8"), "controls-required=true\n");
	assert.match(
		readFileSync(summaryFile, "utf8"),
		/Release quality controls required: \*\*true\*\*/,
	);
	assert.match(result.stdout, /"controlsRequired": true/);

	const help = spawnSync(process.execPath, [SCOPE, "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /Usage:/);

	const missing = spawnSync(process.execPath, [SCOPE], { encoding: "utf8" });
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /--event is required/);
});
