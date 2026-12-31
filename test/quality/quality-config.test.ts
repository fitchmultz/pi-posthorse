import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { checkConfiguration } from "../../scripts/config-policy.ts";
import { changeConfiguration as change, repository, runCli } from "../quality-support.ts";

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

const sharedWorkflow = (name: string, ref = PINNED_REF): string =>
	`fitchmultz/.github/.github/workflows/${name}@${ref}`;

function configurationFixture() {
	const dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-config-"));
	try {
		mkdirSync(join(dir.path, ".github/workflows"), { recursive: true });
		const shared = (name: string) => ({ uses: sharedWorkflow(name) });
		const planned = (name: string) => ({
			...shared(name),
			with: { "automation-ref": "${{ needs.plan.outputs.automation-ref }}" },
		});
		const files: Readonly<Record<string, unknown>> = {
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
							{ run: "qualify floor 1.9.0" },
						],
					},
					receipt: {
						steps: [{ env: { LANES: REQUIRED_LANES }, run: "jq -n '{}'" }],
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
				join(dir.path, file),
				file.endsWith(".json") ? JSON.stringify(value) : stringify(value),
			);
		}
		return dir;
	} catch (error) {
		dir.remove();
		throw error;
	}
}

function expectSingleProblem(
	file: string,
	path: readonly (string | number)[],
	value: unknown,
	pattern: RegExp,
	requireFilePrefix = false,
): void {
	using project = configurationFixture();
	change(project.path, file, path, value);
	const problems = checkConfiguration(project.path);
	assert.equal(problems.length, 1, problems.join("\n"));
	if (requireFilePrefix) {
		assert.ok((problems[0] ?? "").startsWith(`${file}:`), problems.join("\n"));
	}
	assert.match(problems[0] ?? "", pattern);
}

await test("configuration policy accepts coherent pinned shared refs and a future support-floor update through its real CLI", async () => {
	using project = configurationFixture();
	change(
		project.path,
		"package.json",
		["devDependencies", "@earendil-works/elanor-markdown"],
		"0.3.1",
	);
	assert.deepEqual(checkConfiguration(project.path), []);
	for (const [file, job, workflow] of [
		[CI, "resolve", "resolve-hosts.yml"],
		[RELEASE, "plan", "npm-release-plan.yml"],
		[RELEASE, "prepare", "npm-release-prepare.yml"],
		[RELEASE, "coverage", "npm-release-coverage.yml"],
		[RELEASE, "publish", "npm-release-qualified.yml"],
		[VERSION, "reconcile", "npm-release-bump.yml"],
	] as const) {
		change(project.path, file, ["jobs", job, "uses"], sharedWorkflow(workflow, NEXT_REF));
		if (file !== VERSION) {
			const [problem = ""] = checkConfiguration(project.path);
			assert.match(problem, /pin one identical/u);
			assert.ok(problem.includes(`${file}:jobs.${job}`));
		}
	}
	assert.deepEqual(checkConfiguration(project.path), []);
	for (const name of ["pi-agent-core", "pi-ai", "pi-coding-agent", "pi-tui"]) {
		change(
			project.path,
			"package.json",
			["devDependencies", `@earendil-works/${name}`],
			"2.0.0",
		);
	}
	const result = await runCli(
		process.execPath,
		[join(repository, "scripts/config-policy.ts"), project.path],
		repository,
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.signal, null);
	assert.match(
		result.stdout,
		/shared automation refs, Pi wildcard peers, and support floors agree/u,
	);
});

await test("configuration policy rejects drifted workflow refs, unpinned actions, and hardcoded PI_AUTOMATION_REF", async (t) => {
	const cases: readonly (readonly [
		file: string,
		path: readonly (string | number)[],
		value: unknown,
		pattern: RegExp,
	])[] = [
		[CI, ["env", "PI_AUTOMATION_REF"], NEXT_REF, /env\.PI_AUTOMATION_REF/u],
		[
			CI,
			["jobs", "qualify", "env", "PI_AUTOMATION_REF"],
			NEXT_REF,
			/jobs\.qualify\.env\.PI_AUTOMATION_REF/u,
		],
		[
			CI,
			["jobs", "qualify", "steps", 0, "env", "PI_AUTOMATION_REF"],
			NEXT_REF,
			/jobs\.qualify\.steps\[0\]\.env\.PI_AUTOMATION_REF/u,
		],
		[QUALIFICATION, ["env", "PI_AUTOMATION_REF"], NEXT_REF, /PI_AUTOMATION_REF/u],
		[VERSION, ["env", "PI_AUTOMATION_REF"], NEXT_REF, /PI_AUTOMATION_REF/u],
		[
			CI,
			["jobs", "resolve", "uses"],
			sharedWorkflow("resolve-hosts.yml", "main"),
			/40-hex commit SHA/u,
		],
		[
			CI,
			["jobs", "resolve", "uses"],
			"fitchmultz/.github/.github/workflows/resolve-hosts.yml",
			/40-hex commit SHA.*resolve-hosts\.yml/u,
		],
		[
			CI,
			["jobs", "resolve", "with", "automation-ref"],
			NEXT_REF,
			/jobs\.resolve\.with\.automation-ref/u,
		],
		[
			RELEASE,
			["jobs", "plan", "uses"],
			sharedWorkflow("npm-release-plan.yml", "main"),
			/40-hex commit SHA/u,
		],
		[
			RELEASE,
			["jobs", "plan", "with", "automation-ref"],
			NEXT_REF,
			/jobs\.plan\.with\.automation-ref/u,
		],
		[
			RELEASE,
			["jobs", "prepare", "with", "automation-ref"],
			NEXT_REF,
			/jobs\.prepare\.with\.automation-ref/u,
		],
		[
			RELEASE,
			["jobs", "coverage", "with", "automation-ref"],
			NEXT_REF,
			/jobs\.coverage\.with\.automation-ref/u,
		],
		[
			RELEASE,
			["jobs", "publish", "with", "automation-ref"],
			NEXT_REF,
			/jobs\.publish\.with\.automation-ref/u,
		],
		[
			RELEASE,
			["jobs", "checks", "with", "automation-ref"],
			NEXT_REF,
			/jobs\.checks\.with\.automation-ref/u,
		],
		[
			VERSION,
			["jobs", "reconcile", "uses"],
			sharedWorkflow("npm-release-bump.yml", "A".repeat(40)),
			/lowercase 40-hex commit SHA/u,
		],
		[
			VERSION,
			["jobs", "reconcile", "with", "automation-ref"],
			NEXT_REF,
			/jobs\.reconcile\.with\.automation-ref/u,
		],
		[
			QUALIFICATION,
			["jobs", "helper"],
			{ uses: sharedWorkflow("helper.yml", "experiment") },
			/lowercase 40-hex commit SHA/u,
		],
		[
			QUALIFICATION,
			["jobs", "quality", "steps", 0, "uses"],
			"actions/checkout@v4",
			/40-hex commit SHA/u,
		],
		[
			CI,
			["jobs", "qualify", "steps", 0, "with", "ref"],
			NEXT_REF,
			/jobs\.qualify\.steps\[0\]\.with\.ref/u,
		],
		[
			RELEASE,
			["jobs", "qualification", "steps", 0, "with", "ref"],
			"main",
			/jobs\.qualification\.steps\[0\]\.with\.ref/u,
		],
	];
	for (const [file, path, value, pattern] of cases) {
		await t.test(`${file} ${path.join(".")}`, () => {
			expectSingleProblem(file, path, value, pattern, true);
		});
	}
});

await test("configuration policy aligns mixed-case first-party refs and shared actions across workflows", async (t) => {
	await t.test("mixed-case repository names still align on the planned automation ref", () => {
		using project = configurationFixture();
		change(
			project.path,
			CI,
			["jobs", "qualify", "steps", 0, "with", "repository"],
			"Fitchmultz/.GitHub",
		);
		const setPrepare = (sha: string) =>
			change(
				project.path,
				RELEASE,
				["jobs", "prepare", "uses"],
				`Fitchmultz/.GitHub/.github/workflows/npm-release-prepare.yml@${sha}`,
			);
		setPrepare(NEXT_REF);
		assert.match(
			checkConfiguration(project.path)[0] ?? "",
			/pin one identical.*jobs\.prepare/u,
		);
		setPrepare(PINNED_REF);
		assert.deepEqual(checkConfiguration(project.path), []);
		change(project.path, RELEASE, ["jobs", "prepare", "with", "automation-ref"], NEXT_REF);
		assert.match(
			checkConfiguration(project.path)[0] ?? "",
			/jobs\.prepare\.with\.automation-ref/u,
		);
	});

	await t.test("shared actions must match the qualification and release workflows", () => {
		for (const sha of [PINNED_REF, NEXT_REF]) {
			using project = configurationFixture();
			change(
				project.path,
				QUALIFICATION,
				["jobs", "quality", "steps", 0, "uses"],
				`Fitchmultz/.GitHub/.github/actions/setup@${sha}`,
			);
			const problems = checkConfiguration(project.path);
			if (sha === PINNED_REF) {
				assert.deepEqual(problems, []);
			} else {
				assert.match(problems[0] ?? "", /pin one identical.*jobs\.quality\.steps\[0\]/u);
			}
		}
	});
});

await test("configuration policy enforces release-qualification, version queue, CI qualify, and lane parity", async (t) => {
	const cases: readonly (readonly [
		label: string,
		file: string,
		path: readonly (string | number)[],
		value: unknown,
		pattern: RegExp,
	])[] = [
		[
			"quality job guarded",
			QUALIFICATION,
			["jobs", "quality", "if"],
			false,
			/jobs\.quality must run unconditionally/u,
		],
		[
			"check:audit guarded",
			QUALIFICATION,
			["jobs", "quality", "steps", 4, "if"],
			"${{ false }}",
			/npm run check:audit must run unconditionally without an if guard/u,
		],
		[
			"check:audit echoed",
			QUALIFICATION,
			["jobs", "quality", "steps", 4],
			{ run: "echo 'npm run check:audit'" },
			/must retain a step running npm run check:audit/u,
		],
		[
			"check:assets missing",
			QUALIFICATION,
			["jobs", "quality", "steps", 1, "run"],
			"echo hi",
			/npm run check:assets/u,
		],
		[
			"check:assets guarded",
			QUALIFICATION,
			["jobs", "quality", "steps", 1, "if"],
			"${{ false }}",
			/npm run check:assets must run unconditionally/u,
		],
		[
			"check:static missing",
			QUALIFICATION,
			["jobs", "quality", "steps", 2, "run"],
			"echo hi",
			/npm run check:static/u,
		],
		[
			"check:static guarded",
			QUALIFICATION,
			["jobs", "quality", "steps", 2, "if"],
			"${{ false }}",
			/npm run check:static must run unconditionally/u,
		],
		[
			"controls guard altered",
			QUALIFICATION,
			["jobs", "quality", "steps", 3, "if"],
			"always()",
			/must be guarded by steps\.controls-scope\.outputs\.controls-required == 'true'/u,
		],
		["version queue not max", VERSION, ["concurrency", "queue"], "min", /concurrency\.queue/u],
		[
			"required-lanes mismatch",
			RELEASE,
			["jobs", "coverage", "with", "required-lanes"],
			JSON.stringify([{ os: "ubuntu-26.04", host: "static", node: "26" }]),
			/LANES must match/u,
		],
		[
			"qualify matrix missing fork",
			CI,
			["jobs", "qualify", "strategy", "matrix", "host"],
			["official"],
			/matrix\.host must include official and fork/u,
		],
		[
			"qualify missing floor 1.9.0",
			CI,
			["jobs", "qualify", "steps", 1, "run"],
			"qualify official 2.0",
			/qualify floor 1\.9\.0/u,
		],
		[
			"qualify commented floor 1.9.0",
			CI,
			["jobs", "qualify", "steps", 1, "run"],
			"  # qualify floor 1.9.0\nqualify official 2.0",
			/qualify floor 1\.9\.0/u,
		],
	];
	for (const [label, file, path, value, pattern] of cases) {
		await t.test(label, () => {
			expectSingleProblem(file, path, value, pattern);
		});
	}

	await t.test("required-lanes compares JSON structurally and rejects shadowed env.LANES", () => {
		using pretty = configurationFixture();
		change(
			pretty.path,
			RELEASE,
			["jobs", "coverage", "with", "required-lanes"],
			JSON.stringify(JSON.parse(REQUIRED_LANES), null, 2),
		);
		assert.deepEqual(checkConfiguration(pretty.path), []);

		using shadowed = configurationFixture();
		change(shadowed.path, CI, ["jobs", "receipt", "env", "LANES"], REQUIRED_LANES);
		change(
			shadowed.path,
			CI,
			["jobs", "receipt", "steps", 0, "env", "LANES"],
			JSON.stringify([{ os: "ubuntu-26.04", host: "static", node: "26" }]),
		);
		const problems = checkConfiguration(shadowed.path);
		assert.ok(
			problems.some((problem) => /must declare env\.LANES in only one place/u.test(problem)),
		);
		assert.ok(problems.some((problem) => /LANES must match/u.test(problem)));
	});

	await t.test("duplicate YAML authority keys are rejected", () => {
		using project = configurationFixture();
		const ci = readFileSync(join(project.path, CI), "utf8");
		writeFileSync(join(project.path, CI), `${ci}\njobs: {}\n`);
		assert.throws(() => checkConfiguration(project.path), /ci\.yml:.*unique/u);
	});
});

await test("configuration policy enforces Pi cohort, optional wildcard peers, typebox, forbidden host sections, and chord plugins", async (t) => {
	const manifestCases: readonly (readonly [
		label: string,
		path: readonly (string | number)[],
		value: unknown,
		pattern: RegExp,
	])[] = [
		[
			"non-exact coding-agent baseline",
			["devDependencies", "@earendil-works/pi-coding-agent"],
			"^1.4.0",
			/^package\.json:devDependencies\.@earendil-works\/pi-coding-agent must declare the exact x\.y\.z Pi support-floor baseline$/u,
		],
		[
			"required Pi devDependency drift",
			["devDependencies", "@earendil-works/pi-tui"],
			"2.0.0",
			/^package\.json:devDependencies\.@earendil-works\/pi-tui .*support-floor baseline/u,
		],
		[
			"extra Pi devDependency drift",
			["devDependencies", "@earendil-works/pi-agent-core"],
			"2.0.0",
			/^package\.json:devDependencies\.@earendil-works\/pi-agent-core .*support-floor baseline/u,
		],
		[
			"required Pi peer range",
			["peerDependencies", "@earendil-works/pi-coding-agent"],
			">=1.4.0",
			/^package\.json:peerDependencies\.@earendil-works\/pi-coding-agent .*wildcard "\*"/u,
		],
		[
			"extra Pi peer range",
			["peerDependencies", "@earendil-works/pi-agent-core"],
			">=1.4.0",
			/^package\.json:peerDependencies\.@earendil-works\/pi-agent-core .*wildcard "\*"/u,
		],
		[
			"non-optional Pi peer",
			["peerDependenciesMeta", "@earendil-works/pi-tui", "optional"],
			false,
			/^package\.json:peerDependenciesMeta\.@earendil-works\/pi-tui\.optional .*must be optional/u,
		],
		[
			"host package in dependencies",
			["dependencies"],
			{ "@earendil-works/pi-ai": "1.4.0" },
			/package\.json:dependencies/u,
		],
		[
			"host package in optionalDependencies",
			["optionalDependencies"],
			{ typebox: "1.3.27" },
			/package\.json:optionalDependencies/u,
		],
		[
			"host package in bundledDependencies",
			["bundledDependencies"],
			["@earendil-works/pi-tui"],
			/package\.json:bundledDependencies/u,
		],
		[
			"host package in bundleDependencies",
			["bundleDependencies"],
			["typebox"],
			/package\.json:bundleDependencies/u,
		],
	];
	for (const [label, path, value, pattern] of manifestCases) {
		await t.test(label, () => {
			expectSingleProblem("package.json", path, value, pattern);
		});
	}

	await t.test("typebox optional wildcard peer and lockfile alignment", () => {
		const typeboxFixture = () => {
			const project = configurationFixture();
			change(project.path, "package.json", ["devDependencies", "typebox"], "1.3.27");
			change(project.path, "package.json", ["peerDependencies", "typebox"], "*");
			change(project.path, "package.json", ["peerDependenciesMeta", "typebox"], {
				optional: true,
			});
			writeFileSync(
				join(project.path, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/@earendil-works/pi-coding-agent": {
							dependencies: { typebox: "1.3.27" },
						},
					},
				}),
			);
			return project;
		};
		{
			using valid = typeboxFixture();
			assert.deepEqual(checkConfiguration(valid.path), []);
		}
		for (const [path, value, pattern] of [
			[["devDependencies", "typebox"], "1.4.0", /devDependencies\.typebox .*locked typebox/u],
			[
				["peerDependencies", "typebox"],
				"^1.3.0",
				/peerDependencies\.typebox .*wildcard "\*"/u,
			],
			[
				["peerDependenciesMeta", "typebox", "optional"],
				false,
				/peerDependenciesMeta\.typebox\.optional .*must be optional/u,
			],
		] as const) {
			using project = typeboxFixture();
			change(project.path, "package.json", path, value);
			const problems = checkConfiguration(project.path);
			assert.equal(problems.length, 1, problems.join("\n"));
			assert.match(problems[0] ?? "", pattern);
		}
	});

	await t.test(
		"chord.plugins validates present plugin manifests and skips absent trimmed ones",
		() => {
			{
				using trimmed = configurationFixture();
				change(trimmed.path, "package.json", ["chord"], { plugins: ["roam"] });
				assert.deepEqual(checkConfiguration(trimmed.path), []);
			}
			const pluginFixture = () => {
				const project = configurationFixture();
				change(project.path, "package.json", ["chord"], { plugins: ["roam"] });
				mkdirSync(join(project.path, "roam"), { recursive: true });
				writeFileSync(
					join(project.path, "roam/package.json"),
					JSON.stringify({
						name: "pi-posthorse-roam-plugin",
						version: "1.0.0",
						devDependencies: { "@earendil-works/pi-roam": "1.4.0" },
						peerDependencies: { "@earendil-works/pi-roam": "*" },
					}),
				);
				return project;
			};
			{
				using valid = pluginFixture();
				assert.deepEqual(checkConfiguration(valid.path), []);
			}
			for (const [path, value, pattern] of [
				[["version"], "0.9.0", /roam\/package\.json:version/u],
				[
					["peerDependencies", "@earendil-works/pi-roam"],
					"^1.4.0",
					/roam\/package\.json:peerDependencies\.@earendil-works\/pi-roam/u,
				],
				[
					["devDependencies", "@earendil-works/pi-roam"],
					"2.0.0",
					/roam\/package\.json:devDependencies\.@earendil-works\/pi-roam/u,
				],
			] as const) {
				using project = pluginFixture();
				change(project.path, "roam/package.json", path, value);
				const problems = checkConfiguration(project.path);
				assert.equal(problems.length, 1, problems.join("\n"));
				assert.match(problems[0] ?? "", pattern);
			}
		},
	);
});
