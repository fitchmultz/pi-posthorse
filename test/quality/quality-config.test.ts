import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { checkConfiguration } from "../../scripts/config-policy.ts";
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

function configurationFixture() {
	const root = mkdtempSync(join(tmpdir(), "posthorse-config-"));
	try {
		mkdirSync(join(root, ".github/workflows"), { recursive: true });
		const shared = (name: string) => ({
			uses: `fitchmultz/.github/.github/workflows/${name}@${PINNED_REF}`,
		});
		const planned = (name: string) => ({
			...shared(name),
			with: { "automation-ref": "${{ needs.plan.outputs.automation-ref }}" },
		});
		const files = {
			[CI]: {
				jobs: {
					quality: { uses: "./.github/workflows/release-qualification.yml" },
					resolve: {
						...shared("resolve-hosts.yml"),
						with: { "automation-ref": "${{ inputs.automation-ref }}" },
					},
					qualify: {
						"runs-on": "ubuntu-26.04",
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
								run: "qualify floor 1.9.0",
							},
						],
					},
					receipt: {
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
						with: { "automation-ref": "${{ needs.plan.outputs.automation-ref }}" },
					},
					publish: planned("npm-release-qualified.yml"),
					qualification: {
						steps: [
							{
								uses: `actions/checkout@${PINNED_REF}`,
								with: {
									repository: "fitchmultz/.github",
									ref: "${{ needs.plan.outputs.automation-ref }}",
								},
							},
						],
					},
				},
			},
			[VERSION]: {
				concurrency: { queue: "max", "cancel-in-progress": false },
				jobs: { reconcile: shared("npm-release-bump.yml") },
			},
			[QUALIFICATION]: {
				jobs: {
					quality: {
						"runs-on": "ubuntu-26.04",
						steps: [
							{ uses: `actions/checkout@${PINNED_REF}` },
							{ run: "npm run check:assets" },
							{ run: "npm run check:static" },
							{
								if: "steps.controls-scope.outputs.controls-required == 'true'",
								run: "bash scripts/release-quality-controls.sh",
							},
							{ run: "npm run check:audit" },
						],
					},
				},
			},
			"package.json": {
				version: "1.0.0",
				devDependencies: {
					"@earendil-works/pi-agent-core": "1.4.0",
					"@earendil-works/pi-ai": "1.4.0",
					"@earendil-works/pi-coding-agent": "1.4.0",
					"@earendil-works/pi-tui": "1.4.0",
				},
				peerDependencies: {
					"@earendil-works/pi-agent-core": "*",
					"@earendil-works/pi-ai": "*",
					"@earendil-works/pi-coding-agent": "*",
					"@earendil-works/pi-tui": "*",
				},
				peerDependenciesMeta: {
					"@earendil-works/pi-agent-core": { optional: true },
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
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
}
await test("configuration policy accepts coherent pinned shared refs and a future support-floor update through its real CLI", async () => {
	const project = configurationFixture();
	try {
		change(
			project.root,
			"package.json",
			["devDependencies", "@earendil-works/elanor-markdown"],
			"0.3.1",
		);
		assert.deepEqual(checkConfiguration(project.root), []);
		for (const [file, job, workflow] of [
			[CI, "resolve", "resolve-hosts.yml"],
			[RELEASE, "plan", "npm-release-plan.yml"],
			[RELEASE, "prepare", "npm-release-prepare.yml"],
			[RELEASE, "coverage", "npm-release-coverage.yml"],
			[RELEASE, "publish", "npm-release-qualified.yml"],
			[VERSION, "reconcile", "npm-release-bump.yml"],
		] as const) {
			change(
				project.root,
				file,
				["jobs", job, "uses"],
				`fitchmultz/.github/.github/workflows/${workflow}@${NEXT_REF}`,
			);
			if (file !== VERSION) {
				const [problem = ""] = checkConfiguration(project.root);
				assert.match(problem, /pin one identical/u);
				assert.ok(problem.includes(`${file}:jobs.${job}`));
			}
		}
		assert.deepEqual(checkConfiguration(project.root), []);
		for (const name of ["pi-agent-core", "pi-ai", "pi-coding-agent", "pi-tui"]) {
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
			"fitchmultz/.github/.github/workflows/resolve-hosts.yml@main",
		],
		[CI, ["jobs", "resolve", "with", "automation-ref"], NEXT_REF],
		[
			RELEASE,
			["jobs", "plan", "uses"],
			"fitchmultz/.github/.github/workflows/npm-release-plan.yml@main",
		],
		[RELEASE, ["jobs", "plan", "with", "automation-ref"], NEXT_REF],
		[RELEASE, ["jobs", "prepare", "with", "automation-ref"], NEXT_REF],
		[RELEASE, ["jobs", "coverage", "with", "automation-ref"], NEXT_REF],
		[
			RELEASE,
			["jobs", "publish", "uses"],
			"fitchmultz/.github/.github/workflows/npm-release-qualified.yml@main",
		],
		[RELEASE, ["jobs", "publish", "with", "automation-ref"], NEXT_REF],
		[RELEASE, ["jobs", "qualification", "steps", 0, "with", "ref"], NEXT_REF],
		[RELEASE, ["jobs", "qualification", "steps", 0, "with", "ref"], "main"],
		[
			VERSION,
			["jobs", "reconcile", "uses"],
			"fitchmultz/.github/.github/workflows/npm-release-bump.yml@main",
		],
		[
			VERSION,
			["jobs", "reconcile", "uses"],
			`fitchmultz/.github/.github/workflows/npm-release-bump.yml@${"A".repeat(40)}`,
		],
		[VERSION, ["jobs", "reconcile", "with", "automation-ref"], NEXT_REF],
		[CI, ["jobs", "qualify", "steps", 0, "with", "ref"], NEXT_REF],
		[CI, ["jobs", "qualify", "steps", 0, "with", "ref"], "main"],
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
			assert.match(problems[0] ?? "", /40-hex commit SHA.*resolve-hosts\.yml/u);
		} finally {
			project.dispose();
		}
	});

	await t.test("mixed-case repository names still use the planned automation revision", () => {
		const project = configurationFixture();
		try {
			change(
				project.root,
				CI,
				["jobs", "qualify", "steps", 0, "with", "repository"],
				"Fitchmultz/.GitHub",
			);
			const setPrepare = (sha: string) =>
				change(
					project.root,
					RELEASE,
					["jobs", "prepare", "uses"],
					`Fitchmultz/.GitHub/.github/workflows/npm-release-prepare.yml@${sha}`,
				);
			setPrepare(NEXT_REF);
			assert.match(
				checkConfiguration(project.root)[0] ?? "",
				/pin one identical.*jobs\.prepare/u,
			);
			setPrepare(PINNED_REF);
			assert.deepEqual(checkConfiguration(project.root), []);
			change(project.root, RELEASE, ["jobs", "prepare", "with", "automation-ref"], NEXT_REF);
			assert.match(
				checkConfiguration(project.root)[0] ?? "",
				/jobs\.prepare\.with\.automation-ref/u,
			);
		} finally {
			project.dispose();
		}
	});

	await t.test("shared actions must match the qualification and release workflows", () => {
		const project = configurationFixture();
		try {
			for (const sha of [PINNED_REF, NEXT_REF]) {
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 0, "uses"],
					`Fitchmultz/.GitHub/.github/actions/setup@${sha}`,
				);
				const problems = checkConfiguration(project.root);
				if (sha === PINNED_REF) {
					assert.deepEqual(problems, []);
				} else {
					assert.match(
						problems[0] ?? "",
						/pin one identical.*jobs\.quality\.steps\[0\]/u,
					);
				}
			}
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

	await t.test("release qualification must audit dependencies unconditionally", () => {
		const project = configurationFixture();
		try {
			const step = ["jobs", "quality", "steps", 4];
			change(project.root, QUALIFICATION, [...step, "if"], "${{ false }}");
			assert.deepEqual(checkConfiguration(project.root), [
				`${QUALIFICATION}: npm run check:audit must run unconditionally without an if guard`,
			]);
			change(project.root, QUALIFICATION, step, { run: "echo 'npm run check:audit'" });
			assert.deepEqual(checkConfiguration(project.root), [
				`${QUALIFICATION}: must retain a step running npm run check:audit`,
			]);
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
					["jobs", "quality", "steps", 1, "run"],
					"echo hi",
				);
				assert.match(checkConfiguration(project.root)[0] ?? "", /npm run check:assets/u);

				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 1, "run"],
					"npm run check:assets",
				);
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					"echo hi",
				);
				assert.match(checkConfiguration(project.root)[0] ?? "", /npm run check:static/u);

				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "run"],
					"npm run check:static",
				);
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 3, "if"],
					"always()",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/must be guarded by steps\.controls-scope\.outputs\.controls-required == 'true'/u,
				);

				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 3, "if"],
					"steps.controls-scope.outputs.controls-required == 'true'",
				);
				change(project.root, QUALIFICATION, ["env", "PI_AUTOMATION_REF"], NEXT_REF);
				assert.match(checkConfiguration(project.root)[0] ?? "", /PI_AUTOMATION_REF/u);

				change(project.root, QUALIFICATION, ["env"], {});
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 1, "if"],
					"${{ false }}",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/npm run check:assets must run unconditionally/u,
				);

				change(project.root, QUALIFICATION, ["jobs", "quality", "steps", 1], {
					run: "npm run check:assets",
				});
				change(
					project.root,
					QUALIFICATION,
					["jobs", "quality", "steps", 2, "if"],
					"${{ false }}",
				);
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/npm run check:static must run unconditionally/u,
				);

				change(project.root, QUALIFICATION, ["jobs", "quality", "steps", 2], {
					run: "npm run check:static",
				});
				change(project.root, QUALIFICATION, ["jobs", "helper"], {
					uses: "fitchmultz/.github/.github/workflows/helper.yml@experiment",
				});
				assert.match(
					checkConfiguration(project.root)[0] ?? "",
					/lowercase 40-hex commit SHA/u,
				);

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
		} finally {
			project.dispose();
		}
	});
});
