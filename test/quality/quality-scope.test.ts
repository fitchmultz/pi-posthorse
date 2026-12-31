import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { scopeReleaseQualityControls } from "../../scripts/release-quality-scope.ts";
import { repository } from "../quality-support.ts";

const SCOPE = join(repository, "scripts", "release-quality-scope.ts");

function fixtureRepository() {
	const dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-scope-"));
	try {
		execFileSync("git", ["init", "--initial-branch=main", dir.path]);
		return dir;
	} catch (error) {
		dir.remove();
		throw error;
	}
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
	execFileSync("git", ["-C", root, "add", "--all"]);
	execFileSync("git", [
		"-C",
		root,
		"-c",
		"user.name=quality scope",
		"-c",
		"user.email=quality-scope@example.invalid",
		"commit",
		"--allow-empty",
		"--message=fixture",
	]);
	return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

await test("a pull request on fast paths skips the disposable controls", () => {
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	const head = commit(project.path, {
		"src/feature.ts": "export const feature = 1;\n",
		"test/static/feature.test.ts": 'import { test } from "node:test";\n',
		"docs/feature.md": "# Feature\n",
	});
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, false);
	assert.deepEqual(
		[...plan.files],
		["docs/feature.md", "src/feature.ts", "test/static/feature.test.ts"],
	);
	assert.match(plan.reason, /product source and tests; documentation and policy/);
});

await test("a pull request does not adopt main's paths advanced past the branch point", () => {
	using project = fixtureRepository();
	commit(project.path, { "src/anchor.ts": "export {};\n" });
	execFileSync("git", ["-C", project.path, "branch", "pr"]);
	const base = commit(project.path, { "scripts/verify.ts": "export {};\n" });
	execFileSync("git", ["-C", project.path, "checkout", "--quiet", "pr"]);
	const head = commit(project.path, { "src/feature.ts": "export const feature = 1;\n" });
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, false);
	assert.deepEqual([...plan.files], ["src/feature.ts"]);
});

await test("quality-machinery paths require the controls", async (t) => {
	for (const path of [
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
	]) {
		await t.test(path, () => {
			using project = fixtureRepository();
			const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
			const head = commit(project.path, { [path]: "{}\n" });
			const plan = scopeReleaseQualityControls(
				{ event: "pull_request", base, head },
				project.path,
			);
			assert.equal(plan.controlsRequired, true);
			assert.match(plan.reason, new RegExp(RegExp.escape(path)));
		});
	}
});

await test("deleted machinery paths still require the controls", () => {
	using project = fixtureRepository();
	const base = commit(project.path, {
		"tsconfig.json": "{}\n",
		"src/anchor.ts": "export {};\n",
	});
	const head = commit(project.path, { "tsconfig.json": null });
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, true);
	assert.deepEqual([...plan.files], ["tsconfig.json"]);
});

await test("unclassified paths fail closed onto the controls", () => {
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	const head = commit(project.path, { "unknown.cfg": "{}\n" });
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, true);
	assert.match(plan.reason, /Default rule/);
	assert.match(plan.reason, /unknown\.cfg/);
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

await test("a pull request scope requires full commit SHAs", () => {
	assert.throws(() => scopeReleaseQualityControls({ event: "pull_request" }), /full commit SHAs/);
	assert.throws(
		() => scopeReleaseQualityControls({ event: "pull_request", base: "abc", head: "def" }),
		/full commit SHAs/,
	);
});

await test("unknown commits are rejected instead of silently skipping", () => {
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	assert.throws(() =>
		scopeReleaseQualityControls(
			{ event: "pull_request", base, head: "f".repeat(40) },
			project.path,
		),
	);
});

await test("an empty pull-request diff requires the controls", () => {
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	const head = commit(project.path, {});
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, true);
	assert.match(plan.reason, /No changed paths/);
});

await test("the CLI records the decision in workflow outputs", () => {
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
});

await test("test/quality/ prefix exclusion does not block unrelated test paths", () => {
	using project = fixtureRepository();
	const base = commit(project.path, { "src/anchor.ts": "export {};\n" });
	const head = commit(project.path, { "test/quality-metrics.test.ts": "export {};\n" });
	const plan = scopeReleaseQualityControls({ event: "pull_request", base, head }, project.path);
	assert.equal(plan.controlsRequired, false);
	assert.deepEqual([...plan.files], ["test/quality-metrics.test.ts"]);
});

await test("the CLI explains its usage and rejects a missing event", () => {
	const help = spawnSync(process.execPath, [SCOPE, "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /Usage:/);
	assert.match(help.stdout, /changelog\.d\/\*\*/);
	const missing = spawnSync(process.execPath, [SCOPE], { encoding: "utf8" });
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /--event is required/);
});
