import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPolicy } from "../../scripts/quality-policy.ts";
import { readObject, resolvedLint, settingsProblems } from "../../scripts/quality-settings.ts";
import { sourcePolicies } from "../../scripts/quality-source.ts";
import { isRecord } from "../../src/core-contracts.ts";
import { changeConfiguration, fixture, repository } from "../quality-support.ts";

function policyFixture(extraFiles?: Readonly<Record<string, string>>) {
	const files: Record<string, string> = {
		"index.ts": "export {};\n",
		"AGENTS.md": "",
		"src/control.ts": "export {};\n",
		"test/control.ts": "export {};\n",
		"test/static/control.test.ts": "export {};\n",
		...extraFiles,
	};
	for (const file of [
		"package.json",
		"tsconfig.json",
		".oxlintrc.json",
		".oxfmtrc.json",
		"scripts/compiler-comments.mjs",
	]) {
		files[file] = readFileSync(join(repository, file), "utf8");
	}
	return fixture({ files });
}

await test("settings and policy reject script gate downgrades, unqualified tool configs, ignorePatterns, and CLAUDE.md", async (t) => {
	const lint = resolvedLint(repository);
	const manifestText = readFileSync(join(repository, "package.json"), "utf8");
	const fmtText = readFileSync(join(repository, ".oxfmtrc.json"), "utf8");
	const manifestScripts = readObject(join(repository, "package.json"))["scripts"];
	assert.ok(isRecord(manifestScripts));

	const downgrade = (script: string, gate: string): string => {
		const command = manifestScripts[script];
		assert.ok(typeof command === "string");
		const args = command.split(" ");
		assert.ok(args.includes(gate));
		return `echo ${gate} && ${args.filter((arg) => arg !== gate).join(" ")}`;
	};

	await t.test(
		"clean policy fixture passes and end-to-end checkPolicy catches downgrades",
		() => {
			{
				using clean = policyFixture();
				assert.deepEqual(checkPolicy(clean.root), []);
			}
			{
				using broken = policyFixture({
					"src/.oxlintrc.json": "{}\n",
					"CLAUDE.md": "@AGENTS.md\n",
				});
				changeConfiguration(
					broken.root,
					"package.json",
					["scripts", "verify"],
					downgrade("verify", "build"),
				);
				changeConfiguration(broken.root, ".oxfmtrc.json", ["ignorePatterns"], ["src/**"]);
				assert.deepEqual(checkPolicy(broken.root), [
					"package.json:scripts.verify must invoke build",
					".oxfmtrc.json:ignorePatterns must be empty",
					"Shadowed instruction file alongside AGENTS.md: CLAUDE.md",
					"Unqualified lint/format composition: src/.oxlintrc.json",
				]);
			}
		},
	);

	await t.test(
		"settingsProblems rejects every missing gate, non-empty ignorePatterns, and disallowed config",
		() => {
			for (const [script, gate] of [
				["verify", "check:size"],
				["verify", "check"],
				["verify", "test"],
				["verify", "build"],
				["check:static", "check:waivers"],
				["check:static", "test:static"],
			] as const) {
				using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-settings-"));
				writeFileSync(join(dir.path, "package.json"), manifestText);
				writeFileSync(join(dir.path, ".oxfmtrc.json"), fmtText);
				changeConfiguration(
					dir.path,
					"package.json",
					["scripts", script],
					downgrade(script, gate),
				);
				assert.deepEqual(settingsProblems(dir.path, [], lint), [
					`package.json:scripts.${script} must invoke ${gate}`,
				]);
			}

			using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-settings-"));
			writeFileSync(join(dir.path, "package.json"), manifestText);
			writeFileSync(join(dir.path, ".oxfmtrc.json"), fmtText);
			changeConfiguration(dir.path, ".oxfmtrc.json", ["ignorePatterns"], []);
			assert.deepEqual(
				settingsProblems(dir.path, [".oxlintrc.json", ".oxfmtrc.json"], lint),
				[],
			);
			const disallowed = [
				"src/.oxlintrc.json",
				"src/.oxfmtrc.json",
				"oxlint-suppressions.json",
				"oxlint.config.ts",
				".oxlintrc.jsonc",
				"oxfmt.config.mts",
				".oxfmtrc.jsonc",
				".prettierignore",
				".eslintignore",
			];
			assert.deepEqual(
				settingsProblems(
					dir.path,
					[".oxlintrc.json", ".oxfmtrc.json", ...disallowed],
					lint,
				),
				disallowed.map((file) => `Unqualified lint/format composition: ${file}`),
			);
		},
	);
});

await test("native JSONC allows scoped Roam rules ahead of the test profile", () => {
	using project = policyFixture();
	const config = {
		options: {
			typeAware: true,
			typeCheck: false,
			denyWarnings: true,
			reportUnusedDisableDirectives: "error",
			respectEslintDisableDirectives: false,
		},
		categories: { correctness: "error", suspicious: "error", perf: "error" },
		overrides: [
			{
				files: ["roam/**/*.tsx"],
				rules: { "typescript/explicit-module-boundary-types": "off" },
			},
			{ files: ["test/**"], rules: { "no-empty-function": "off" } },
		],
	};
	const write = (): void => {
		writeFileSync(join(project.root, ".oxlintrc.json"), `// JSONC\n${JSON.stringify(config)}`);
	};
	write();
	assert.deepEqual(checkPolicy(project.root), []);

	config.options.typeCheck = true;
	write();
	assert.deepEqual(checkPolicy(project.root), [".oxlintrc.json:options.typeCheck must be false"]);

	config.options.typeCheck = false;
	config.options.typeAware = false;
	config.categories.suspicious = "off";
	config.overrides[1]?.files.push("index.ts");
	write();
	assert.deepEqual(checkPolicy(project.root), [
		".oxlintrc.json:options.typeAware must be true",
		".oxlintrc.json:categories.suspicious must be error",
		"Oxlint test profile does not match source ownership: index.ts",
	]);
});

await test("Git inventory ignores Ruff cache and deleted paths but checks untracked source", () => {
	using project = policyFixture();
	const cache = join(project.root, ".ruff_cache");
	mkdirSync(cache);
	writeFileSync(join(cache, ".gitignore"), "*\n");
	writeFileSync(join(cache, ".oxlintrc.json"), "{}\n");
	assert.deepEqual(checkPolicy(project.root), []);

	const gitEnv = {
		...process.env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
	};
	execFileSync("git", ["init", "--quiet"], { cwd: project.root, env: gitEnv });
	execFileSync("git", ["add", "src/control.ts"], { cwd: project.root, env: gitEnv });
	rmSync(join(project.root, "src/control.ts"));
	writeFileSync(join(project.root, "untracked.ts"), "export {};\n");
	assert.deepEqual(checkPolicy(project.root), [
		"untracked.ts: source is not assigned to the canonical tsconfig.json compiler gate",
	]);
});

await test("all effective compiler minimums remain enforced", async (t) => {
	const requiredTrue = [
		"strict",
		"noUnusedLocals",
		"noUnusedParameters",
		"noImplicitReturns",
		"noFallthroughCasesInSwitch",
		"noImplicitOverride",
		"noUncheckedIndexedAccess",
		"noPropertyAccessFromIndexSignature",
		"exactOptionalPropertyTypes",
		"noUncheckedSideEffectImports",
		"forceConsistentCasingInFileNames",
		"checkJs",
		"verbatimModuleSyntax",
		"erasableSyntaxOnly",
	];
	const cases: readonly (readonly [
		label: string,
		compiler: Readonly<Record<string, unknown>>,
		expected: readonly string[],
	])[] = [
		["baseline", {}, []],
		[
			"required boolean flags disabled",
			Object.fromEntries(requiredTrue.map((option) => [option, false])),
			requiredTrue.map((option) => `${option} must be true`),
		],
		[
			"strict-family and forbidden flags",
			{
				strictNullChecks: false,
				allowUnusedLabels: true,
				allowUnreachableCode: true,
				isolatedDeclarations: true,
				noCheck: true,
			},
			[
				"strictNullChecks must not disable the strict family",
				"allowUnusedLabels must be false",
				"allowUnreachableCode must be false",
				"isolatedDeclarations must be false",
				"noCheck must be false",
			],
		],
		["module", { module: "esnext", moduleResolution: "nodenext" }, ["module must be NodeNext"]],
		[
			"moduleResolution",
			{ module: "esnext", moduleResolution: "bundler" },
			["module must be NodeNext", "moduleResolution must be NodeNext"],
		],
	];
	for (const [label, compiler, expected] of cases) {
		await t.test(label, () => {
			using project = fixture({
				files: { "checked.ts": "export const value = 1;\n" },
				compiler,
			});
			assert.deepEqual(
				sourcePolicies(project.root, ["checked.ts"])[0]?.compilerProblems,
				expected,
			);
		});
	}
});

await test("omitted sources and unrun leaf projects cannot borrow a successful root compiler gate", () => {
	using project = fixture({
		files: {
			"entry.ts": "export const value = 1;\n",
			"omitted.ts": "export const value = 1;\n",
			"leaf/checked.ts": "export const value = 1;\n",
			"leaf/shared.ts": "export const value = 1;\n",
			"leaf/tsconfig.json": JSON.stringify({
				extends: "../tsconfig.json",
				include: ["*.ts"],
			}),
		},
	});
	changeConfiguration(project.root, "tsconfig.json", ["include"], ["entry.ts", "leaf/shared.ts"]);
	assert.deepEqual(
		sourcePolicies(project.root, [
			"leaf/shared.ts",
			"entry.ts",
			"omitted.ts",
			"leaf/checked.ts",
		]).map((source) => source.compilerProblems),
		[
			[],
			[],
			["source is not assigned to the canonical tsconfig.json compiler gate"],
			["source is not assigned to the canonical tsconfig.json compiler gate"],
		],
	);
});

await test("handwritten declarations cannot inherit the application's dependency skip", () => {
	const files = { "boundary.d.ts": "export declare const value: number;\n" };
	{
		using skipped = fixture({ files });
		assert.deepEqual(sourcePolicies(skipped.root, ["boundary.d.ts"])[0]?.compilerProblems, [
			"handwritten declarations need a canonical skipLibCheck:false project",
		]);
	}
	{
		using checked = fixture({ files, compiler: { skipLibCheck: false } });
		assert.deepEqual(sourcePolicies(checked.root, ["boundary.d.ts"])[0]?.compilerProblems, []);
	}
});

await test("filesystem inventory and compiler-resolved imports preserve profile boundaries", () => {
	using project = policyFixture({
		"test/static/helper.mjs": "export const value = 1;\n",
		"test/globals.d.ts": "declare const testOnly: number;\n",
		"src/policy-control.ts":
			"import { value } from '../test/static/helper.mjs';\nexport const result = value;\n",
		"src/policy-ref.ts":
			'/// <reference path="../test/globals.d.ts" />\nexport const refResult = 1;\n',
		"omitted/handwritten.ts": "export const value = 1;\n",
	});
	changeConfiguration(project.root, "tsconfig.json", ["compilerOptions", "skipLibCheck"], false);
	assert.deepEqual(checkPolicy(project.root), [
		"omitted/handwritten.ts: source is not assigned to the canonical tsconfig.json compiler gate",
		"Production source imports test-only support: src/policy-control.ts -> test/static/helper.mjs",
		"Production source imports test-only support: src/policy-ref.ts -> test/globals.d.ts",
	]);
});
