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
const NEXT_REF = "a".repeat(40);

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
				resolve: {
					...shared("resolve-hosts.yml"),
					with: { "automation-ref": "${{ inputs.automation-ref }}" },
				},
				qualify: {
					steps: [
						{
							uses: "actions/checkout@fixture",
							with: {
								repository: "fitchmultz/.github",
								ref: "${{ needs.resolve.outputs.automation-ref }}",
							},
						},
					],
				},
			},
		},
		[RELEASE]: {
			jobs: {
				plan: shared("npm-release-plan.yml"),
				prepare: planned("npm-release-prepare.yml"),
				coverage: planned("npm-release-coverage.yml"),
				publish: planned("npm-release-qualified.yml"),
				qualification: {
					steps: [
						{
							with: {
								repository: "fitchmultz/.github",
								ref: "${{ needs.plan.outputs.automation-ref }}",
							},
						},
					],
				},
			},
		},
		[VERSION]: { jobs: { reconcile: shared("npm-release-bump.yml") } },
		"package.json": {
			devDependencies: {
				"@earendil-works/pi-ai": "1.4.0",
				"@earendil-works/pi-coding-agent": "1.4.0",
				"@earendil-works/pi-tui": "1.4.0",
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
