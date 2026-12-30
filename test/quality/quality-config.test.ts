import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseDocument, stringify } from "yaml";
import { checkWorkflows, findExecutable } from "../../scripts/check-workflows.ts";
import { checkConfiguration } from "../../scripts/config-policy.ts";
import { objectValue } from "../../scripts/quality-settings.ts";
import { repository, runCli, changeConfiguration as change } from "../quality-support.ts";

const CI = ".github/workflows/ci.yml";
const RELEASE = ".github/workflows/npm-release.yml";
const VERSION = ".github/workflows/npm-version.yml";
const QUALIFICATION = ".github/workflows/release-qualification.yml";
const PINNED_REF = "3".repeat(40);
const NEXT_REF = "a".repeat(40);
const REQUIRED_LANES = JSON.stringify([
	{ os: "ubuntu-26.04", host: "static", node: "26" },
	{ os: "macos-latest", host: "locked", node: "26" },
	{ os: "ubuntu-26.04", host: "official", node: "26" },
	{ os: "ubuntu-26.04", host: "floor", node: "26" },
	{ os: "ubuntu-26.04", host: "fork", node: "26" },
]);

const CANONICAL_QUALIFICATION_IF =
	"!cancelled() && needs.plan.result == 'success' && needs.prepare.result == 'success' && needs.coverage.result == 'success' && needs.plan.outputs.release == 'true' && (needs.checks.result == 'success' || (needs.coverage.outputs.covered == 'true' && needs.checks.result == 'skipped'))";
const LOCKFILE_JQ_RUN =
	'jq -e \'(.packages | type == "object" and length > 1) and all(.packages | to_entries[] | select(.key != "") | .value; (.resolved | type == "string" and startswith("https://registry.npmjs.org/")) and (.integrity | type == "string" and startswith("sha512-")))\' package-lock.json';
const OBSERVATION_JQ_RUN =
	'jq -e \'def names: map(if type == "string" then . else .name end); [.hosts.official.observation, .hosts.fork.observation] | all((["new_context","get_context_remaining","notes","history"] - (.tools | names) == []) and (["new-context","rollover"] - (.commands | names) == []))\' "$RUNNER_TEMP/npm-candidate/release.json"';
const MACOS_SOURCE_RUN =
	'test "$(git rev-parse HEAD)" = "$SOURCE_REF"\nprintf \'Qualified source: %s\\n\' "$SOURCE_REF"';
const MACOS_NPM_RUN =
	'pm="$(node -p \'require("./package.json").packageManager\')"\n[ "$(npm --version)" = "${pm#npm@}" ] || npm install --global "$pm"';
const QUALIFY_BIND_RUN =
	'node automation/scripts/npm-release.mjs qualify --artifact "$RUNNER_TEMP/npm-candidate" --fork "$RUNNER_TEMP/fork-package" --source-ref "$SOURCE_REF" --release-source "$RELEASE_SOURCE" --official-version "$OFFICIAL_VERSION" --fork-ref "$FORK_REF" --output "$RUNNER_TEMP/npm-release-qualification"';

function configurationFixture() {
	const root = mkdtempSync(join(tmpdir(), "posthorse-config-"));
	mkdirSync(join(root, ".github/workflows"), { recursive: true });
	const shared = (name: string) => ({
		uses: `fitchmultz/.github/.github/workflows/${name}@main`,
	});
	const planned = (name: string) => ({
		...shared(name),
		with: { "automation-ref": "${{ needs.plan.outputs.automation-ref }}" },
	});
	const files = {
		[CI]: {
			jobs: {
				quality: { uses: "./.github/workflows/release-qualification.yml" },
				macos: {
					"runs-on": "macos-latest",
					"timeout-minutes": 30,
					steps: [
						{ uses: `actions/checkout@${PINNED_REF}` },
						{ run: MACOS_SOURCE_RUN },
						{ run: MACOS_NPM_RUN },
						{ run: "npm run check:runtime" },
					],
				},
				resolve: {
					...shared("resolve-hosts.yml"),
					with: { "automation-ref": "${{ inputs.automation-ref }}" },
				},
				qualify: {
					if: "${{ !cancelled() }}",
					"timeout-minutes": 30,
					strategy: { matrix: { host: ["official", "fork"] } },
					steps: [
						{
							uses: `actions/checkout@${PINNED_REF}`,
							with: {
								repository: "fitchmultz/.github",
								ref: "${{ needs.resolve.outputs.automation-ref }}",
							},
						},
						{
							if: "matrix.host == 'official'",
							run: "qualify floor 1.9.0",
						},
						{
							if: "matrix.host == 'fork'",
							run: 'node automation/scripts/qualify.mjs --runtime-only --repo pi-posthorse --source "$GITHUB_WORKSPACE/extension" --host fork --target "$RUNNER_TEMP/fork-package" --output "$RUNNER_TEMP/posthorse-fork"',
						},
					],
				},
				receipt: {
					"timeout-minutes": 10,
					steps: [
						{
							env: { LANES: REQUIRED_LANES },
							run: "jq -n '{}'",
						},
					],
				},
			},
		},
		[RELEASE]: {
			concurrency: {
				group: "npm-release-${{ github.repository }}",
				"cancel-in-progress": false,
			},
			jobs: {
				plan: shared("npm-release-plan.yml"),
				prepare: planned("npm-release-prepare.yml"),
				coverage: {
					...planned("npm-release-coverage.yml"),
					with: {
						"automation-ref": "${{ needs.plan.outputs.automation-ref }}",
						"required-lanes": REQUIRED_LANES,
					},
				},
				checks: {
					uses: "./.github/workflows/ci.yml",
					with: {
						"automation-ref": "${{ needs.plan.outputs.automation-ref }}",
						"source-ref": "${{ needs.plan.outputs.source }}",
						"release-source": "${{ needs.plan.outputs.release-source }}",
						"candidate-artifact": "npm-candidate-${{ needs.plan.outputs.source }}",
						"fork-artifact": "npm-fork-host-${{ needs.plan.outputs.source }}",
						"official-version": "${{ needs.plan.outputs.official-version }}",
						"fork-ref": "${{ needs.plan.outputs.fork-ref }}",
					},
				},
				publish: planned("npm-release-qualified.yml"),
				qualification: {
					needs: ["plan", "prepare", "coverage", "checks"],
					if: CANONICAL_QUALIFICATION_IF,
					"timeout-minutes": 10,
					steps: [
						{
							uses: `actions/checkout@${PINNED_REF}`,
							with: {
								repository: "fitchmultz/.github",
								ref: "${{ needs.plan.outputs.automation-ref }}",
							},
						},
						{
							uses: `actions/download-artifact@${PINNED_REF}`,
							with: {
								name: "npm-candidate-${{ needs.plan.outputs.source }}",
								path: "${{ runner.temp }}/npm-candidate",
							},
						},
						{
							uses: `actions/download-artifact@${PINNED_REF}`,
							with: {
								name: "npm-fork-host-${{ needs.plan.outputs.source }}",
								path: "${{ runner.temp }}/fork-package",
							},
						},
						{
							run: OBSERVATION_JQ_RUN,
						},
						{
							env: {
								SOURCE_REF: "${{ needs.plan.outputs.source }}",
								RELEASE_SOURCE: "${{ needs.plan.outputs.release-source }}",
								OFFICIAL_VERSION: "${{ needs.plan.outputs.official-version }}",
								FORK_REF: "${{ needs.plan.outputs.fork-ref }}",
							},
							run: QUALIFY_BIND_RUN,
						},
						{
							uses: `actions/upload-artifact@${PINNED_REF}`,
							with: {
								name: "npm-release-qualification",
								path: "${{ runner.temp }}/npm-release-qualification",
							},
						},
					],
				},
			},
		},
		[VERSION]: {
			concurrency: {
				group: "npm-version-${{ github.repository }}",
				"cancel-in-progress": false,
				queue: "max",
			},
			jobs: { reconcile: shared("npm-release-bump.yml") },
		},
		[QUALIFICATION]: {
			jobs: {
				quality: {
					"timeout-minutes": 30,
					steps: [
						{ uses: `actions/checkout@${PINNED_REF}` },
						{
							id: "controls-scope",
							run: 'node scripts/release-quality-scope.ts --event "$EVENT_NAME" --base "$BASE" --head "$HEAD_SHA" --release-source "$RELEASE_SOURCE"',
						},
						{ run: LOCKFILE_JQ_RUN },
						{ run: "npm run check:assets" },
						{ run: "npm run check:static" },
						{
							if: "steps.controls-scope.outputs.controls-required == 'true'",
							run: "bash scripts/release-quality-controls.sh",
						},
					],
				},
			},
		},
		"package.json": {
			version: "1.0.0",
			engines: { node: ">=24 <25 || >=26.13.1" },
			devDependencies: {
				"@earendil-works/pi-ai": "1.4.0",
				"@earendil-works/pi-coding-agent": "1.4.0",
				"@earendil-works/pi-tui": "1.4.0",
				esbuild: "0.28.2",
			},
			peerDependencies: {
				"@earendil-works/pi-ai": "*",
				"@earendil-works/pi-coding-agent": "*",
				"@earendil-works/pi-tui": "*",
			},
			peerDependenciesMeta: {
				"@earendil-works/pi-ai": { optional: true },
				"@earendil-works/pi-coding-agent": { optional: true },
				"@earendil-works/pi-tui": { optional: true },
			},
		},
	};
	for (const [file, value] of Object.entries(files)) {
		writeFileSync(
			join(root, file),
			file.endsWith(".json") ? JSON.stringify(value) : stringify(value),
		);
	}
	return {
		root,
		dispose: () => rmSync(root, { recursive: true, force: true }),
	};
}
await test("configuration policy accepts coherent @main refs and a future support-floor update through its real CLI", async () => {
	const project = configurationFixture();
	try {
		change(
			project.root,
			"package.json",
			["devDependencies", "@earendil-works/elanor-markdown"],
			"0.3.1",
		);
		assert.deepEqual(checkConfiguration(project.root), []);
		for (const name of ["pi-ai", "pi-coding-agent", "pi-tui"]) {
			change(
				project.root,
				"package.json",
				["devDependencies", `@earendil-works/${name}`],
				"2.0.0",
			);
		}
		const result = await runCli(
			process.execPath,
			[join(repository, "scripts/config-policy.ts"), project.root],
			repository,
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.signal, null);
		assert.match(
			result.stdout,
			/shared automation refs, Pi wildcard peers, and support floors agree/u,
		);
	} finally {
		project.dispose();
	}
});

await test("configuration policy rejects each independently drifted workflow reference with its owner path", async (t) => {
	const cases: readonly (readonly [
		file: string,
		path: readonly (string | number)[],
		value: string,
	])[] = [
		[CI, ["env", "PI_AUTOMATION_REF"], NEXT_REF],
		[
			CI,
			["jobs", "resolve", "uses"],
			`fitchmultz/.github/.github/workflows/resolve-hosts.yml@${NEXT_REF}`,
		],
		[CI, ["jobs", "resolve", "with", "automation-ref"], NEXT_REF],
		[
			RELEASE,
			["jobs", "plan", "uses"],
			`fitchmultz/.github/.github/workflows/npm-release-plan.yml@${NEXT_REF}`,
		],
		[RELEASE, ["jobs", "plan", "with", "automation-ref"], NEXT_REF],
		[RELEASE, ["jobs", "prepare", "with", "automation-ref"], NEXT_REF],
		[RELEASE, ["jobs", "coverage", "with", "automation-ref"], NEXT_REF],
		[
			RELEASE,
			["jobs", "publish", "uses"],
			`fitchmultz/.github/.github/workflows/npm-release-qualified.yml@${NEXT_REF}`,
		],
		[RELEASE, ["jobs", "publish", "with", "automation-ref"], NEXT_REF],
		[RELEASE, ["jobs", "qualification", "steps", 0, "with", "ref"], NEXT_REF],
		[
			VERSION,
			["jobs", "reconcile", "uses"],
			`fitchmultz/.github/.github/workflows/npm-release-bump.yml@${NEXT_REF}`,
		],
		[VERSION, ["jobs", "reconcile", "with", "automation-ref"], NEXT_REF],
		[CI, ["jobs", "qualify", "steps", 0, "with", "ref"], NEXT_REF],
		[CI, ["jobs", "qualify", "env", "PI_AUTOMATION_REF"], NEXT_REF],
		[CI, ["jobs", "qualify", "steps", 0, "env", "PI_AUTOMATION_REF"], NEXT_REF],
	];
	await Promise.all(
		cases.map(async ([file, path, value]) => {
			await t.test(`${file} ${path.join(".")}`, () => {
				const project = configurationFixture();
				try {
					change(project.root, file, path, value);
					const problems = checkConfiguration(project.root);
					assert.equal(problems.length, 1, problems.join("\n"));
					assert.ok(
						problems.every((problem) => problem.startsWith(`${file}:`)),
						problems.join("\n"),
					);
				} finally {
					project.dispose();
				}
			});
		}),
	);
});

await test("Pi devDependencies cannot drift from the coding-agent support-floor baseline", async (t) => {
	const cases: readonly (readonly [name: string, value: string, pattern: RegExp])[] = [
		[
			"@earendil-works/pi-coding-agent",
			"^1.4.0",
			/^package\.json:devDependencies\.@earendil-works\/pi-coding-agent must declare the exact x\.y\.z Pi support-floor baseline$/u,
		],
		[
			"@earendil-works/pi-tui",
			"2.0.0",
			/^package\.json:devDependencies\.@earendil-works\/pi-tui .*support-floor baseline/u,
		],
		[
			"@earendil-works/pi-ai",
			"2.0.0",
			/^package\.json:devDependencies\.@earendil-works\/pi-ai .*support-floor baseline/u,
		],
		[
			"@earendil-works/pi-agent-core",
			"2.0.0",
			/^package\.json:devDependencies\.@earendil-works\/pi-agent-core .*support-floor baseline/u,
		],
	];
	await Promise.all(
		cases.map(async ([name, value, pattern]) => {
			await t.test(`${name}=${value}`, () => {
				const project = configurationFixture();
				try {
					change(project.root, "package.json", ["devDependencies", name], value);
					const problems = checkConfiguration(project.root);
					assert.equal(problems.length, 1, problems.join("\n"));
					assert.match(problems[0] ?? "", pattern);
				} finally {
					project.dispose();
				}
			});
		}),
	);
});

await test("Pi peerDependencies must remain optional wildcard entries", async (t) => {
	const cases: readonly (readonly [
		label: string,
		mutate: (root: string) => void,
		pattern: RegExp,
	])[] = [
		[
			"coding-agent peer range",
			(root) => {
				change(
					root,
					"package.json",
					["peerDependencies", "@earendil-works/pi-coding-agent"],
					">=1.4.0",
				);
			},
			/^package\.json:peerDependencies\.@earendil-works\/pi-coding-agent .*wildcard "\*"/u,
		],
		[
			"tui peer range",
			(root) => {
				change(
					root,
					"package.json",
					["peerDependencies", "@earendil-works/pi-tui"],
					">=1.4.0",
				);
			},
			/^package\.json:peerDependencies\.@earendil-works\/pi-tui .*wildcard "\*"/u,
		],
		[
			"ai peer range",
			(root) => {
				change(
					root,
					"package.json",
					["peerDependencies", "@earendil-works/pi-ai"],
					">=1.4.0",
				);
			},
			/^package\.json:peerDependencies\.@earendil-works\/pi-ai .*wildcard "\*"/u,
		],
		[
			"extra Pi peer range",
			(root) => {
				change(
					root,
					"package.json",
					["peerDependencies", "@earendil-works/pi-agent-core"],
					">=1.4.0",
				);
				change(
					root,
					"package.json",
					["peerDependenciesMeta", "@earendil-works/pi-agent-core"],
					{ optional: true },
				);
			},
			/^package\.json:peerDependencies\.@earendil-works\/pi-agent-core .*wildcard "\*"/u,
		],
		[
			"non-optional Pi peer",
			(root) => {
				change(
					root,
					"package.json",
					["peerDependenciesMeta", "@earendil-works/pi-tui", "optional"],
					false,
				);
			},
			/^package\.json:peerDependenciesMeta\.@earendil-works\/pi-tui\.optional .*must be optional/u,
		],
	];
	await Promise.all(
		cases.map(async ([label, mutate, pattern]) => {
			await t.test(label, () => {
				const project = configurationFixture();
				try {
					mutate(project.root);
					const problems = checkConfiguration(project.root);
					assert.equal(problems.length, 1, problems.join("\n"));
					assert.match(problems[0] ?? "", pattern);
				} finally {
					project.dispose();
				}
			});
		}),
	);
});

await test("configuration parsing rejects duplicate YAML authority keys", () => {
	const project = configurationFixture();
	try {
		const ci = readFileSync(join(project.root, CI), "utf8");
		writeFileSync(join(project.root, CI), `${ci}\njobs: {}\n`);
		assert.throws(() => checkConfiguration(project.root), /ci\.yml:.*unique/u);
	} finally {
		project.dispose();
	}
});

await test("configuration policy enforces typebox alignment, forbidden host dep sections, and chord plugin coherence", async (t) => {
	await t.test("typebox optional wildcard peer and lockfile alignment", () => {
		const project = configurationFixture();
		try {
			change(project.root, "package.json", ["devDependencies", "typebox"], "1.3.27");
			change(project.root, "package.json", ["peerDependencies", "typebox"], "*");
			change(project.root, "package.json", ["peerDependenciesMeta", "typebox"], {
				optional: true,
			});
			writeFileSync(
				join(project.root, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/@earendil-works/pi-coding-agent": {
							dependencies: { typebox: "1.3.27" },
						},
					},
				}),
			);
			assert.deepEqual(checkConfiguration(project.root), []);

			change(project.root, "package.json", ["devDependencies", "typebox"], "1.4.0");
			assert.equal(checkConfiguration(project.root).length, 1);
			assert.match(
				checkConfiguration(project.root)[0] ?? "",
				/devDependencies\.typebox .*locked typebox/u,
			);

			change(project.root, "package.json", ["devDependencies", "typebox"], "1.3.27");
			change(project.root, "package.json", ["peerDependencies", "typebox"], "^1.3.0");
			assert.match(
				checkConfiguration(project.root)[0] ?? "",
				/peerDependencies\.typebox .*wildcard "\*"/u,
			);

			change(project.root, "package.json", ["peerDependencies", "typebox"], "*");
			change(
				project.root,
				"package.json",
				["peerDependenciesMeta", "typebox", "optional"],
				false,
			);
			assert.match(
				checkConfiguration(project.root)[0] ?? "",
				/peerDependenciesMeta\.typebox\.optional .*must be optional/u,
			);
		} finally {
			project.dispose();
		}
	});

	for (const [section, value] of [
		["dependencies", { "@earendil-works/pi-ai": "1.4.0" }],
		["optionalDependencies", { typebox: "1.3.27" }],
		["bundledDependencies", ["@earendil-works/pi-tui"]],
		["bundleDependencies", ["typebox"]],
	] as const) {
		await t.test(`rejects host package in ${section}`, () => {
			const project = configurationFixture();
			try {
				change(project.root, "package.json", [section], value);
				const problems = checkConfiguration(project.root);
				assert.equal(problems.length, 1, problems.join("\n"));
				assert.match(problems[0] ?? "", new RegExp(`package\\.json:${section}`, "u"));
			} finally {
				project.dispose();
			}
		});
	}

	await t.test(
		"chord.plugins validates present plugin manifests and skips absent trimmed ones",
		() => {
			const project = configurationFixture();
			try {
				change(project.root, "package.json", ["chord"], { plugins: ["roam"] });
				// Trimmed checkout without roam/package.json must pass.
				assert.deepEqual(checkConfiguration(project.root), []);

				mkdirSync(join(project.root, "roam"), { recursive: true });
				writeFileSync(
					join(project.root, "roam/package.json"),
					JSON.stringify({
						name: "pi-posthorse-roam-plugin",
						version: "1.0.0",
						devDependencies: { "@earendil-works/pi-roam": "1.4.0" },
						peerDependencies: { "@earendil-works/pi-roam": "*" },
					}),
				);
				// Missing roam/plugin.json alongside roam/package.json must be rejected.
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/roam\/plugin\.json: missing sibling plugin manifest/u,
				);
				writeFileSync(
					join(project.root, "roam/plugin.json"),
					JSON.stringify({ name: "posthorse", version: "1.0.0" }),
				);
				assert.deepEqual(checkConfiguration(project.root), []);

				change(project.root, "roam/package.json", ["version"], "0.9.0");
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/roam\/package\.json:version/u,
				);

				change(project.root, "roam/package.json", ["version"], "1.0.0");
				change(
					project.root,
					"roam/package.json",
					["peerDependencies", "@earendil-works/pi-roam"],
					"^1.4.0",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/roam\/package\.json:peerDependencies\.@earendil-works\/pi-roam/u,
				);

				change(
					project.root,
					"roam/package.json",
					["peerDependencies", "@earendil-works/pi-roam"],
					"*",
				);
				change(
					project.root,
					"roam/package.json",
					["devDependencies", "@earendil-works/pi-roam"],
					"2.0.0",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/roam\/package\.json:devDependencies\.@earendil-works\/pi-roam/u,
				);
			} finally {
				project.dispose();
			}
		},
	);
});

await test("configuration policy validates workflow pinning, release qualification, version queue, and lane parity", async (t) => {
	await t.test("missing @ in shared workflow uses does not slice off the last character", () => {
		const project = configurationFixture();
		try {
			change(
				project.root,
				CI,
				["jobs", "resolve", "uses"],
				"fitchmultz/.github/.github/workflows/resolve-hosts.yml",
			);
			const problems = checkConfiguration(project.root);
			assert.equal(problems.length, 1, problems.join("\n"));
			assert.match(problems[0] ?? "", /resolve-hosts\.yml@main/u);
		} finally {
			project.dispose();
		}
	});

	await t.test("unpinned third-party action is rejected across workflows", () => {
		const project = configurationFixture();
		try {
			change(
				project.root,
				QUALIFICATION,
				["jobs", "quality", "steps", 0, "uses"],
				"actions/checkout@v4",
			);
			const problems = checkConfiguration(project.root);
			assert.equal(problems.length, 1, problems.join("\n"));
			assert.match(problems[0] ?? "", /40-hex commit SHA/u);
		} finally {
			project.dispose();
		}
	});

	await t.test(
		"release-qualification.yml checks assets, static, guarded controls, and no PI_AUTOMATION_REF",
		() => {
			const project = configurationFixture();
			try {
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 3, "run"],
					"echo hi",
				);
				assert.match(checkConfiguration(project.root)[0] ?? "", /npm run check:assets/u);

				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 3, "run"],
					"npm run check:assets",
				);
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 4, "run"],
					"echo hi",
				);
				assert.match(checkConfiguration(project.root)[0] ?? "", /npm run check:static/u);

				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 4, "run"],
					"npm run check:static",
				);
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 5, "if"],
					"always()",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/must be guarded by steps\.controls-scope\.outputs\.controls-required == 'true'/u,
				);

				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 5, "if"],
					"steps.controls-scope.outputs.controls-required == 'true'",
				);
				change(project.root, QUALIFICATION, ["env", "PI_AUTOMATION_REF"], NEXT_REF);
				assert.match(checkConfiguration(project.root)[0] ?? "", /PI_AUTOMATION_REF/u);

				change(project.root, QUALIFICATION, ["env"], {});
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 3, "if"],
					"${{ false }}",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/npm run check:assets must run unconditionally/u,
				);

				change(project.root, QUALIFICATION, ["jobs", "quality", "steps", 3], {
					run: "npm run check:assets",
				});
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 4, "if"],
					"${{ false }}",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/npm run check:static must run unconditionally/u,
				);

				change(project.root, QUALIFICATION, ["jobs", "quality", "steps", 4], {
					run: "npm run check:static",
				});
				change(project.root, QUALIFICATION, ["jobs", "helper"], {
					uses: "fitchmultz/.github/.github/workflows/helper.yml@experiment",
				});
				assert.match(checkConfiguration(project.root)[0] ?? "", /track @main/u);

				const guarded = configurationFixture();
				try {
					change(guarded.root, QUALIFICATION, ["jobs", "quality", "if"], false);
					assert.match(
						checkConfiguration(guarded.root)[0] ?? "",
						/jobs\.quality must run unconditionally/u,
					);
				} finally {
					guarded.dispose();
				}
			} finally {
				project.dispose();
			}
		},
	);

	await t.test(
		"npm-version.yml enforces concurrency.queue=max and forbids PI_AUTOMATION_REF",
		() => {
			const project = configurationFixture();
			try {
				change(project.root, VERSION, ["concurrency", "queue"], "min");
				assert.match(checkConfiguration(project.root)[0] ?? "", /concurrency\.queue/u);

				change(project.root, VERSION, ["concurrency", "queue"], "max");
				change(project.root, VERSION, ["env", "PI_AUTOMATION_REF"], NEXT_REF);
				assert.match(checkConfiguration(project.root)[0] ?? "", /PI_AUTOMATION_REF/u);
			} finally {
				project.dispose();
			}
		},
	);

	await t.test(
		"npm-release.yml checks ci.yml caller automation-ref and lanes deep equality",
		() => {
			const project = configurationFixture();
			try {
				// Equivalent JSON with different whitespace passes.
				change(
					project.root,
					RELEASE,
					["jobs", "coverage", "with", "required-lanes"],
					JSON.stringify(JSON.parse(REQUIRED_LANES), null, 2),
				);
				assert.deepEqual(checkConfiguration(project.root), []);

				change(
					project.root,
					RELEASE,
					["jobs", "coverage", "with", "required-lanes"],
					JSON.stringify([{ os: "ubuntu-26.04", host: "static", node: "26" }]),
				);
				assert.match(checkConfiguration(project.root)[0] ?? "", /LANES must match/u);

				change(
					project.root,
					RELEASE,
					["jobs", "coverage", "with", "required-lanes"],
					REQUIRED_LANES,
				);
				change(
					project.root,
					RELEASE,
					["jobs", "checks", "with", "automation-ref"],
					NEXT_REF,
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/jobs\.checks\.with\.automation-ref/u,
				);

				const shadowed = configurationFixture();
				try {
					change(shadowed.root, CI, ["jobs", "receipt", "env", "LANES"], REQUIRED_LANES);
					change(
						shadowed.root,
						CI,
						["jobs", "receipt", "steps", 0, "env", "LANES"],
						JSON.stringify([{ os: "ubuntu-26.04", host: "static", node: "26" }]),
					);
					const problems = checkConfiguration(shadowed.root);
					assert.ok(
						problems.some((p) => /must declare env\.LANES in only one place/u.test(p)),
					);
					assert.ok(problems.some((p) => /LANES must match/u.test(p)));
				} finally {
					shadowed.dispose();
				}
			} finally {
				project.dispose();
			}
		},
	);

	await t.test("ci.yml enforces qualify matrix hosts and floor 1.9.0 step", () => {
		const project = configurationFixture();
		try {
			change(
				project.root,
				CI,
				["jobs", "qualify", "strategy", "matrix", "host"],
				["official"],
			);
			assert.match(
				checkConfiguration(project.root)[0] ?? "",
				/matrix\.host must include official and fork/u,
			);

			change(
				project.root,
				CI,
				["jobs", "qualify", "strategy", "matrix", "host"],
				["official", "fork"],
			);
			change(
				project.root,
				CI,
				["jobs", "qualify", "steps", 1, "run"],
				"qualify official 2.0",
			);
			assert.match(checkConfiguration(project.root)[0] ?? "", /qualify floor 1\.9\.0/u);

			change(
				project.root,
				CI,
				["jobs", "qualify", "steps", 1, "run"],
				"  # qualify floor 1.9.0\nqualify official 2.0",
			);
			assert.match(checkConfiguration(project.root)[0] ?? "", /qualify floor 1\.9\.0/u);

			// Echoed or quoted floor command must also be rejected.
			change(
				project.root,
				CI,
				["jobs", "qualify", "steps", 1, "run"],
				'echo "qualify floor 1.9.0"',
			);
			assert.match(checkConfiguration(project.root)[0] ?? "", /qualify floor 1\.9\.0/u);

			// Real background invocation passes.
			change(
				project.root,
				CI,
				["jobs", "qualify", "steps", 1, "run"],
				"qualify floor 1.9.0 &",
			);
			assert.deepEqual(checkConfiguration(project.root), []);

			// matrix.exclude dropping fork must be rejected.
			change(
				project.root,
				CI,
				["jobs", "qualify", "strategy", "matrix", "exclude"],
				[{ host: "fork" }],
			);
			assert.match(
				checkConfiguration(project.root)[0] ?? "",
				/matrix\.exclude must not exclude required host "fork"/u,
			);
		} finally {
			project.dispose();
		}
	});
});

await test("configuration policy rejects continue-on-error, missing controls-scope, extra unpinned workflows, case-varied refs, empty lanes, and release/manifest drift", async (t) => {
	await t.test("continue-on-error on required jobs and steps is rejected", () => {
		const cases: readonly (readonly [string, readonly (string | number)[], RegExp])[] = [
			[QUALIFICATION, ["jobs", "quality", "continue-on-error"], /continue-on-error/u],
			[
				QUALIFICATION,
				["jobs", "quality", "steps", 2, "continue-on-error"],
				/lockfile jq check must not set continue-on-error/u,
			],
			[
				QUALIFICATION,
				["jobs", "quality", "steps", 3, "continue-on-error"],
				/check:assets must not set continue-on-error/u,
			],
			[
				QUALIFICATION,
				["jobs", "quality", "steps", 4, "continue-on-error"],
				/check:static must not set continue-on-error/u,
			],
			[
				QUALIFICATION,
				["jobs", "quality", "steps", 5, "continue-on-error"],
				/release-quality-controls\.sh must not set continue-on-error/u,
			],
			[CI, ["jobs", "qualify", "continue-on-error"], /continue-on-error/u],
			[CI, ["jobs", "macos", "steps", 3, "continue-on-error"], /continue-on-error/u],
			[CI, ["jobs", "qualify", "steps", 2, "continue-on-error"], /continue-on-error/u],
		];
		for (const [file, path, pattern] of cases) {
			const project = configurationFixture();
			try {
				change(project.root, file, path, true);
				const problems = checkConfiguration(project.root);
				assert.equal(problems.length, 1, problems.join("\n"));
				assert.match(problems[0] ?? "", pattern);
			} finally {
				project.dispose();
			}
		}
	});

	await t.test(
		"falsy if overrides on ci.yml and release workflows and echoed lockfile jq are rejected",
		() => {
			const cases: readonly (readonly [
				string,
				readonly (string | number)[],
				unknown,
				RegExp,
			])[] = [
				[CI, ["jobs", "qualify", "steps", 1, "if"], "${{ false }}", /floor step if guard/u],
				[CI, ["jobs", "qualify", "steps", 2, "if"], "${{ false }}", /fork step if guard/u],
				[CI, ["jobs", "macos", "steps", 3, "if"], "${{ false }}", /check:runtime/u],
				[
					RELEASE,
					["jobs", "qualification", "if"],
					"false && needs.plan.outputs.release == 'true'",
					/canonical release qualification guard/u,
				],
				[
					QUALIFICATION,
					["jobs", "quality", "steps", 1, "run"],
					"node scripts/release-quality-scope.ts --help",
					/controls-scope step/u,
				],
				[
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					`echo "${LOCKFILE_JQ_RUN}"`,
					/lockfile jq registry and sha512 integrity check step/u,
				],
				[
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					`${LOCKFILE_JQ_RUN} || true`,
					/lockfile jq registry and sha512 integrity check step/u,
				],
				[
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					`${LOCKFILE_JQ_RUN}# || true`,
					/lockfile jq registry and sha512 integrity check step/u,
				],
				[
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					`${LOCKFILE_JQ_RUN}\r# || true`,
					/lockfile jq registry and sha512 integrity check step/u,
				],
				[
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					LOCKFILE_JQ_RUN.replace(
						"))' package-lock.json",
						") or true)' package-lock.json",
					),
					/lockfile jq registry and sha512 integrity check step/u,
				],
				[
					RELEASE,
					["jobs", "qualification", "steps", 3, "run"],
					`${OBSERVATION_JQ_RUN} || true`,
					/jq exact-tarball observation check step/u,
				],
				[
					RELEASE,
					["jobs", "qualification", "steps", 3, "run"],
					`${OBSERVATION_JQ_RUN}# || true`,
					/jq exact-tarball observation check step/u,
				],
				[
					RELEASE,
					["jobs", "qualification", "steps", 3, "run"],
					OBSERVATION_JQ_RUN.replace("))' ", ") or true)' "),
					/jq exact-tarball observation check step/u,
				],
				[
					RELEASE,
					["jobs", "qualification", "steps", 4, "run"],
					`${QUALIFY_BIND_RUN} || true`,
					/qualify bind step/u,
				],
			];
			for (const [file, path, value, pattern] of cases) {
				const project = configurationFixture();
				try {
					change(project.root, file, path, value);
					const problems = checkConfiguration(project.root);
					assert.equal(problems.length, 1, problems.join("\n"));
					assert.match(problems[0] ?? "", pattern);
				} finally {
					project.dispose();
				}
			}

			// Valid trailing shell comments after multiline single-quoted jq steps remain accepted.
			const commented = configurationFixture();
			try {
				change(
					commented.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					`jq -e '\n  (.packages | type == "object" and length > 1) and\n  all(\n    .packages | to_entries[] | select(.key != "") | .value;\n    (.resolved | type == "string" and startswith("https://registry.npmjs.org/")) and\n    (.integrity | type == "string" and startswith("sha512-"))\n  )\n' package-lock.json # harmless comment\n`,
				);
				change(
					commented.root,
					RELEASE,
					["jobs", "qualification", "steps", 3, "run"],
					`jq -e '\n  def names: map(if type == "string" then . else .name end);\n  [.hosts.official.observation, .hosts.fork.observation] | all(\n    (["new_context","get_context_remaining","notes","history"] - (.tools | names) == []) and\n    (["new-context","rollover"] - (.commands | names) == [])\n  )' "$RUNNER_TEMP/npm-candidate/release.json" # harmless comment\n`,
				);
				assert.deepEqual(checkConfiguration(commented.root), []);
			} finally {
				commented.dispose();
			}
		},
	);

	await t.test("missing or renamed controls-scope step is rejected", () => {
		const project = configurationFixture();
		try {
			change(project.root, QUALIFICATION, ["jobs", "quality", "steps", 1, "id"], "other");
			const problems = checkConfiguration(project.root);
			assert.equal(problems.length, 1, problems.join("\n"));
			assert.match(problems[0] ?? "", /controls-scope step/u);
		} finally {
			project.dispose();
		}
	});

	await t.test("extra workflows and case-varied fitchmultz/.github refs are audited", () => {
		const project = configurationFixture();
		try {
			writeFileSync(
				join(project.root, ".github/workflows/extra.yml"),
				stringify({
					env: { PI_AUTOMATION_REF: NEXT_REF },
					jobs: {
						test: {
							steps: [{ uses: "actions/checkout@v4" }],
						},
					},
				}),
			);
			const problems = checkConfiguration(project.root);
			assert.ok(
				problems.some((p) => p.includes("extra.yml") && /40-hex commit SHA/u.test(p)),
				problems.join("\n"),
			);
			assert.ok(
				problems.some((p) => p.includes("extra.yml") && /PI_AUTOMATION_REF/u.test(p)),
				problems.join("\n"),
			);
		} finally {
			project.dispose();
		}

		const cased = configurationFixture();
		try {
			change(
				cased.root,
				CI,
				["jobs", "resolve", "uses"],
				`FitchMultz/.github/.github/workflows/resolve-hosts.yml@${NEXT_REF}`,
			);
			change(cased.root, CI, ["jobs", "qualify", "steps", 0, "with"], {
				repository: "FitchMultz/.github",
				ref: "main",
			});
			const problems = checkConfiguration(cased.root);
			assert.ok(
				problems.some((p) => /track @main/u.test(p)),
				problems.join("\n"),
			);
			assert.ok(
				problems.some((p) => /with\.ref/u.test(p)),
				problems.join("\n"),
			);
		} finally {
			cased.dispose();
		}
	});

	await t.test(
		"empty or reduced matching LANES and workflow-level env.LANES duplicates are rejected",
		() => {
			const project = configurationFixture();
			try {
				change(project.root, CI, ["jobs", "receipt", "steps", 0, "env", "LANES"], "[]");
				change(project.root, RELEASE, ["jobs", "coverage", "with", "required-lanes"], "[]");
				const problems = checkConfiguration(project.root);
				assert.equal(problems.length, 1, problems.join("\n"));
				assert.match(problems[0] ?? "", /exact five required qualification lanes/u);

				change(
					project.root,
					CI,
					["jobs", "receipt", "steps", 0, "env", "LANES"],
					REQUIRED_LANES,
				);
				change(
					project.root,
					RELEASE,
					["jobs", "coverage", "with", "required-lanes"],
					REQUIRED_LANES,
				);
				change(project.root, CI, ["env", "LANES"], REQUIRED_LANES);
				const dupProblems = checkConfiguration(project.root);
				assert.equal(dupProblems.length, 1, dupProblems.join("\n"));
				assert.match(dupProblems[0] ?? "", /must declare env\.LANES in only one place/u);
			} finally {
				project.dispose();
			}
		},
	);

	await t.test(
		"release concurrency, checks forwarded inputs, and qualification job steps are enforced",
		() => {
			for (const file of [RELEASE, VERSION]) {
				const project = configurationFixture();
				try {
					change(project.root, file, ["concurrency", "cancel-in-progress"], true);
					assert.match(
						checkConfiguration(project.root)[0] ?? "",
						/concurrency\.cancel-in-progress/u,
					);
					change(project.root, file, ["concurrency", "cancel-in-progress"], false);
					change(project.root, file, ["concurrency", "group"], "");
					assert.match(checkConfiguration(project.root)[0] ?? "", /concurrency\.group/u);
				} finally {
					project.dispose();
				}
			}

			for (const key of [
				"source-ref",
				"release-source",
				"candidate-artifact",
				"fork-artifact",
				"official-version",
				"fork-ref",
			]) {
				const project = configurationFixture();
				try {
					change(project.root, RELEASE, ["jobs", "checks", "with", key], "wrong");
					const problems = checkConfiguration(project.root);
					assert.equal(problems.length, 1, problems.join("\n"));
					assert.match(
						problems[0] ?? "",
						new RegExp(`jobs\\.checks\\.with\\.${key}`, "u"),
					);
				} finally {
					project.dispose();
				}
			}

			const qual = configurationFixture();
			try {
				change(qual.root, RELEASE, ["jobs", "qualification", "steps", 3, "run"], "true");
				assert.match(
					checkConfiguration(qual.root)[0] ?? "",
					/jq exact-tarball observation/u,
				);

				change(qual.root, RELEASE, ["jobs", "qualification", "steps", 4, "run"], "true");
				assert.ok(checkConfiguration(qual.root).some((p) => /qualify bind step/u.test(p)));
			} finally {
				qual.dispose();
			}
		},
	);

	await t.test(
		"engines.node, esbuild pin, missing lockfile for typebox, roam/plugin.json version, and roam typebox are enforced",
		() => {
			const project = configurationFixture();
			try {
				change(project.root, "package.json", ["engines", "node"], ">=26.13.1");
				assert.match(checkConfiguration(project.root)[0] ?? "", /engines\.node/u);

				change(project.root, "package.json", ["engines", "node"], ">=24 <25 || >=26.13.1");
				change(project.root, "package.json", ["devDependencies", "esbuild"], "^0.28.2");
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/devDependencies\.esbuild/u,
				);

				change(project.root, "package.json", ["devDependencies", "esbuild"], "0.28.2");
				change(project.root, "package.json", ["devDependencies", "typebox"], "1.3.27");
				change(project.root, "package.json", ["peerDependencies", "typebox"], "*");
				change(project.root, "package.json", ["peerDependenciesMeta", "typebox"], {
					optional: true,
				});
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/package-lock\.json: required/u,
				);

				writeFileSync(
					join(project.root, "package-lock.json"),
					JSON.stringify({
						packages: {
							"node_modules/@earendil-works/pi-coding-agent": {
								dependencies: { typebox: "1.3.27" },
							},
							"node_modules/esbuild": { version: "0.28.2" },
						},
					}),
				);
				change(project.root, "package.json", ["chord"], { plugins: ["roam"] });
				mkdirSync(join(project.root, "roam"), { recursive: true });
				writeFileSync(
					join(project.root, "roam/package.json"),
					JSON.stringify({
						name: "pi-posthorse-roam-plugin",
						version: "1.0.0",
						devDependencies: { "@earendil-works/pi-roam": "1.4.0" },
						peerDependencies: { "@earendil-works/pi-roam": "*" },
					}),
				);
				writeFileSync(
					join(project.root, "roam/plugin.json"),
					JSON.stringify({ name: "posthorse", version: "0.0.1" }),
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/roam\/plugin\.json:version/u,
				);

				writeFileSync(
					join(project.root, "roam/plugin.json"),
					JSON.stringify({ name: "posthorse", version: "1.0.0" }),
				);
				change(project.root, "roam/package.json", ["devDependencies", "typebox"], "0.0.1");
				change(
					project.root,
					"roam/package.json",
					["peerDependencies", "typebox"],
					"^0.0.1",
				);
				const roamProblems = checkConfiguration(project.root);
				assert.ok(
					roamProblems.some((p) =>
						/roam\/package\.json:peerDependencies\.typebox/u.test(p),
					),
				);
				assert.ok(
					roamProblems.some((p) =>
						/roam\/package\.json:devDependencies\.typebox/u.test(p),
					),
				);
			} finally {
				project.dispose();
			}
		},
	);

	await t.test(
		"timeout-minutes, macos source/npm steps, and stray concurrency.queue are enforced",
		() => {
			const project = configurationFixture();
			try {
				change(project.root, CI, ["jobs", "receipt", "timeout-minutes"], 0);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/receipt\.timeout-minutes/u,
				);

				change(project.root, CI, ["jobs", "receipt", "timeout-minutes"], 10);
				change(
					project.root,
					CI,
					["jobs", "macos", "steps", 1, "run"],
					"printf 'Qualified source: %s\\n' \"$(git rev-parse HEAD)\"",
				);
				assert.match(checkConfiguration(project.root)[0] ?? "", /candidate source commit/u);

				change(project.root, CI, ["jobs", "macos", "steps", 1, "run"], MACOS_SOURCE_RUN);
				change(
					project.root,
					CI,
					["jobs", "macos", "steps", 2, "run"],
					'pm="$(node -p \'require("./package.json").packageManager\')"',
				);
				assert.match(checkConfiguration(project.root)[0] ?? "", /packageManager/u);

				change(project.root, CI, ["jobs", "macos", "steps", 2, "run"], MACOS_NPM_RUN);
				change(project.root, CI, ["concurrency", "queue"], "max");
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/concurrency\.queue is only permitted/u,
				);
			} finally {
				project.dispose();
			}
		},
	);

	await t.test(
		"release-qualification.yml lockfile jq check rejects missing resolved, missing integrity, and falsy values",
		(sub) => {
			if (findExecutable("jq") === undefined) {
				sub.skip("jq not available on PATH");
				return;
			}
			const parsed: unknown = parseDocument(
				readFileSync(join(repository, QUALIFICATION), "utf8"),
			).toJS();
			assert.ok(
				objectValue(parsed) && objectValue(parsed.jobs) && objectValue(parsed.jobs.quality),
			);
			assert.ok(Array.isArray(parsed.jobs.quality.steps));
			const lockStep: unknown = parsed.jobs.quality.steps.find(
				(step) =>
					objectValue(step) &&
					step.name === "Lockfile resolves only from the public npm registry",
			);
			assert.ok(objectValue(lockStep) && typeof lockStep.run === "string");
			const match = /jq -e '([\s\S]+)' package-lock\.json/u.exec(lockStep.run);
			assert.ok(match !== null && match[1] !== undefined, lockStep.run);
			const expr = match[1];

			const realCheck = spawnSync("jq", ["-e", expr, join(repository, "package-lock.json")], {
				encoding: "utf8",
			});
			assert.equal(realCheck.status, 0, realCheck.stderr);

			for (const bad of [
				{ packages: {} },
				{
					packages: {
						"": {},
						"node_modules/evil": { resolved: false, integrity: "sha512-abc" },
					},
				},
				{
					packages: {
						"": {},
						"node_modules/evil": {
							resolved: "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz",
						},
					},
				},
				{
					packages: {
						"": {},
						"node_modules/evil": { integrity: "sha512-abc" },
					},
				},
			]) {
				const res = spawnSync("jq", ["-e", expr], {
					input: JSON.stringify(bad),
					encoding: "utf8",
				});
				assert.notEqual(res.status, 0, JSON.stringify(bad));
			}
		},
	);

	await t.test(
		"check:workflows requires actionlint/shellcheck on PATH and scopes queue ignore strictly to npm-version.yml",
		{ skip: process.platform === "win32" },
		() => {
			const project = mkdtempSync(join(tmpdir(), "posthorse-actionlint-"));
			try {
				const fakeBin = join(project, "bin");
				const invocationsLog = join(project, "invocations.log");
				mkdirSync(fakeBin, { recursive: true });
				mkdirSync(join(project, ".github/workflows"), { recursive: true });
				writeFileSync(join(project, ".github/workflows/npm-version.yml"), "name: v\n");
				writeFileSync(join(project, ".github/workflows/ci.yml"), "name: ci\n");
				writeFileSync(join(fakeBin, "shellcheck"), "#!/bin/sh\nexit 0\n", {
					mode: 0o755,
				});

				// Missing actionlint throws instead of falsely returning false.
				assert.throws(
					() => checkWorkflows(project, { PATH: fakeBin }),
					/requires actionlint on PATH/u,
				);

				writeFileSync(
					join(fakeBin, "actionlint"),
					`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(invocationsLog)}
exit 0
`,
					{ mode: 0o755 },
				);
				assert.equal(checkWorkflows(project, { PATH: fakeBin }), true);
				const lines = readFileSync(invocationsLog, "utf8").trim().split("\n");
				assert.equal(lines.length, 2);
				assert.doesNotMatch(lines[0] ?? "", /-ignore/u);
				assert.match(lines[0] ?? "", /\.github\/workflows\/ci\.yml/u);
				assert.match(lines[1] ?? "", /-ignore/u);
				assert.match(lines[1] ?? "", /\.github\/workflows\/npm-version\.yml/u);

				// Real actionlint check when installed on PATH.
				if (
					findExecutable("actionlint") !== undefined &&
					findExecutable("shellcheck") !== undefined
				) {
					writeFileSync(
						join(project, ".github/workflows/npm-version.yml"),
						readFileSync(join(repository, VERSION), "utf8"),
					);
					writeFileSync(
						join(project, ".github/workflows/ci.yml"),
						`name: Bad\non: push\nconcurrency:\n  group: bad\n  queue: max\njobs:\n  ok:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`,
					);
					assert.equal(checkWorkflows(project), false);
				}
			} finally {
				rmSync(project, { recursive: true, force: true });
			}
		},
	);
});
