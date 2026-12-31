import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkPolicy } from "../../scripts/quality-policy.ts";
import { readObject, resolvedLint, settingsProblems } from "../../scripts/quality-settings.ts";
import { sourcePolicies } from "../../scripts/quality-source.ts";
import { isRecord } from "../../src/core-contracts.ts";
import { changeConfiguration, fixture, repository } from "../quality-support.ts";

function policyFixture() {
	const files: Record<string, string> = {
		"index.ts": "export {};\n",
		"AGENTS.md": "",
		"src/control.ts": "export {};\n",
		"test/control.ts": "export {};\n",
		"test/static/control.test.ts": "export {};\n",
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

await test("the real policy rejects configuration, composition and acceptance downgrades", async (t) => {
	const project = policyFixture();
	const cases = [
		["verify", "check:size"],
		["verify", "check"],
		["verify", "test"],
		["verify", "build"],
		["check:static", "check:waivers"],
		["check:static", "test:static"],
	] as const;
	try {
		assert.deepEqual(checkPolicy(project.root), []);
		const manifest = join(project.root, "package.json");
		const original = readFileSync(manifest, "utf8");
		const scripts = readObject(manifest)["scripts"];
		assert.ok(isRecord(scripts));
		for (const [script, gate] of cases) {
			await t.test(`${script} must invoke ${gate}`, () => {
				const command = scripts[script];
				assert.ok(typeof command === "string");
				const args = command.split(" ");
				assert.ok(args.includes(gate));
				try {
					changeConfiguration(
						project.root,
						"package.json",
						["scripts", script],
						`echo ${gate} && ${args.filter((arg) => arg !== gate).join(" ")}`,
					);
					assert.deepEqual(checkPolicy(project.root), [
						`package.json:scripts.${script} must invoke ${gate}`,
					]);
				} finally {
					writeFileSync(manifest, original);
				}
			});
		}
		for (const file of [
			"src/.oxlintrc.json",
			"src/.oxfmtrc.json",
			"oxlint-suppressions.json",
		]) {
			await t.test(file, () => {
				try {
					writeFileSync(
						join(project.root, file),
						file.endsWith("json") ? "{}\n" : "src/**\n",
					);
					assert.deepEqual(checkPolicy(project.root), [
						`Unqualified lint/format composition: ${file}`,
					]);
				} finally {
					rmSync(join(project.root, file));
				}
			});
		}
		await t.test("secondary root tool configs and ignore files", () => {
			const files = [
				"oxlint.config.ts",
				".oxlintrc.jsonc",
				"oxfmt.config.mts",
				".oxfmtrc.jsonc",
				".prettierignore",
				".eslintignore",
			];
			const lint = resolvedLint(project.root);
			assert.deepEqual(
				settingsProblems(project.root, [".oxlintrc.json", ".oxfmtrc.json", ...files], lint),
				files.map((file) => `Unqualified lint/format composition: ${file}`),
			);
		});
		await t.test("formatter configuration must not omit maintained files", () => {
			const config = join(project.root, ".oxfmtrc.json");
			const originalConfig = readFileSync(config, "utf8");
			try {
				changeConfiguration(project.root, ".oxfmtrc.json", ["ignorePatterns"], []);
				assert.deepEqual(checkPolicy(project.root), []);
				changeConfiguration(project.root, ".oxfmtrc.json", ["ignorePatterns"], ["src/**"]);
				assert.deepEqual(checkPolicy(project.root), [
					".oxfmtrc.json:ignorePatterns must be empty",
				]);
			} finally {
				writeFileSync(config, originalConfig);
			}
		});
		await t.test("CLAUDE.md", () => {
			try {
				writeFileSync(join(project.root, "CLAUDE.md"), "@AGENTS.md\n");
				assert.deepEqual(checkPolicy(project.root), [
					"Shadowed instruction file alongside AGENTS.md: CLAUDE.md",
				]);
			} finally {
				rmSync(join(project.root, "CLAUDE.md"));
			}
		});
	} finally {
		project.dispose();
	}
});

await test("native JSONC allows scoped Roam rules ahead of the test profile", () => {
	const project = policyFixture();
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
		writeFileSync(
			join(project.root, ".oxlintrc.json"),
			`// JSONC
${JSON.stringify(config)}`,
		);
	};
	try {
		write();
		assert.deepEqual(checkPolicy(project.root), []);
		config.options.typeCheck = true;
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:options.typeCheck must be false",
		]);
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
	} finally {
		project.dispose();
	}
});

await test("Git inventory ignores Ruff cache and deleted paths but checks untracked source", () => {
	const project = policyFixture();
	try {
		const cache = join(project.root, ".ruff_cache");
		mkdirSync(cache);
		writeFileSync(join(cache, ".gitignore"), "*\n");
		writeFileSync(join(cache, ".oxlintrc.json"), "{}\n");
		assert.deepEqual(checkPolicy(project.root), []);

		execFileSync("git", ["init", "--quiet"], { cwd: project.root });
		execFileSync("git", ["add", "src/control.ts"], { cwd: project.root });
		rmSync(join(project.root, "src/control.ts"));
		assert.deepEqual(checkPolicy(project.root), []);

		writeFileSync(join(project.root, "untracked.ts"), "export {};\n");
		assert.deepEqual(checkPolicy(project.root), [
			"untracked.ts: source is not assigned to the canonical tsconfig.json compiler gate",
		]);
	} finally {
		project.dispose();
	}
});

await test("all effective compiler minimums remain enforced", async (t) => {
	const project = fixture({ files: { "checked.ts": "export const value = 1;\n" } });
	const original = readFileSync(join(project.root, "tsconfig.json"), "utf8");
	try {
		assert.deepEqual(sourcePolicies(project.root, ["checked.ts"])[0]?.compilerProblems, []);
		for (const option of [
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
		]) {
			await t.test(option, () => {
				try {
					changeConfiguration(
						project.root,
						"tsconfig.json",
						["compilerOptions", option],
						false,
					);
					assert.deepEqual(
						sourcePolicies(project.root, ["checked.ts"])[0]?.compilerProblems,
						[`${option} must be true`],
					);
				} finally {
					writeFileSync(join(project.root, "tsconfig.json"), original);
				}
			});
		}
		for (const [label, edits, expected] of [
			[
				"strictNullChecks",
				[[["compilerOptions", "strictNullChecks"], false]],
				["strictNullChecks must not disable the strict family"],
			],
			[
				"allowUnusedLabels",
				[[["compilerOptions", "allowUnusedLabels"], true]],
				["allowUnusedLabels must be false"],
			],
			[
				"allowUnreachableCode",
				[[["compilerOptions", "allowUnreachableCode"], true]],
				["allowUnreachableCode must be false"],
			],
			[
				"isolatedDeclarations",
				[[["compilerOptions", "isolatedDeclarations"], true]],
				["isolatedDeclarations must be false"],
			],
			["noCheck", [[["compilerOptions", "noCheck"], true]], ["noCheck must be false"]],
			[
				"module",
				[
					[["compilerOptions", "module"], "esnext"],
					[["compilerOptions", "moduleResolution"], "nodenext"],
				],
				["module must be NodeNext"],
			],
			[
				"moduleResolution",
				[
					[["compilerOptions", "module"], "esnext"],
					[["compilerOptions", "moduleResolution"], "bundler"],
				],
				["module must be NodeNext", "moduleResolution must be NodeNext"],
			],
		] as const) {
			await t.test(label, () => {
				try {
					for (const [path, value] of edits) {
						changeConfiguration(project.root, "tsconfig.json", path, value);
					}
					assert.deepEqual(
						sourcePolicies(project.root, ["checked.ts"])[0]?.compilerProblems,
						[...expected],
					);
				} finally {
					writeFileSync(join(project.root, "tsconfig.json"), original);
				}
			});
		}
	} finally {
		project.dispose();
	}
});

await test("omitted sources and unrun leaf projects cannot borrow a successful root compiler gate", () => {
	const project = fixture({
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
	try {
		changeConfiguration(
			project.root,
			"tsconfig.json",
			["include"],
			["entry.ts", "leaf/shared.ts"],
		);
		assert.deepEqual(sourcePolicies(project.root, ["leaf/shared.ts"])[0]?.compilerProblems, []);
		assert.deepEqual(
			sourcePolicies(project.root, ["entry.ts", "omitted.ts", "leaf/checked.ts"]).map(
				(source) => source.compilerProblems,
			),
			[
				[],
				["source is not assigned to the canonical tsconfig.json compiler gate"],
				["source is not assigned to the canonical tsconfig.json compiler gate"],
			],
		);
	} finally {
		project.dispose();
	}
});

await test("handwritten declarations cannot inherit the application's dependency skip", () => {
	const project = fixture({
		files: { "boundary.d.ts": "export declare const value: number;\n" },
	});
	try {
		assert.deepEqual(sourcePolicies(project.root, ["boundary.d.ts"])[0]?.compilerProblems, [
			"handwritten declarations need a canonical skipLibCheck:false project",
		]);
		changeConfiguration(
			project.root,
			"tsconfig.json",
			["compilerOptions", "skipLibCheck"],
			false,
		);
		assert.deepEqual(sourcePolicies(project.root, ["boundary.d.ts"])[0]?.compilerProblems, []);
	} finally {
		project.dispose();
	}
});

await test("filesystem inventory and compiler-resolved imports preserve profile boundaries", () => {
	const project = policyFixture();
	try {
		writeFileSync(join(project.root, "test/static/helper.mjs"), "export const value = 1;\n");
		writeFileSync(join(project.root, "src/policy-control.ts"), "export const value = 1;\n");
		assert.deepEqual(checkPolicy(project.root), []);
		writeFileSync(
			join(project.root, "src/policy-control.ts"),
			"import { value } from '../test/static/helper.mjs';\nexport const result = value;\n",
		);
		assert.deepEqual(checkPolicy(project.root), [
			"Production source imports test-only support: src/policy-control.ts -> test/static/helper.mjs",
		]);
		writeFileSync(join(project.root, "test/globals.d.ts"), "declare const testOnly: number;\n");
		changeConfiguration(
			project.root,
			"tsconfig.json",
			["compilerOptions", "skipLibCheck"],
			false,
		);
		writeFileSync(
			join(project.root, "src/policy-control.ts"),
			'/// <reference path="../test/globals.d.ts" />\nexport const result = 1;\n',
		);
		assert.deepEqual(checkPolicy(project.root), [
			"Production source imports test-only support: src/policy-control.ts -> test/globals.d.ts",
		]);
		rmSync(join(project.root, "test/globals.d.ts"));
		writeFileSync(join(project.root, "src/policy-control.ts"), "export const value = 1;\n");
		mkdirSync(join(project.root, "omitted"));
		writeFileSync(join(project.root, "omitted/handwritten.ts"), "export const value = 1;\n");
		const problems = checkPolicy(project.root);
		assert.deepEqual(problems, [
			"omitted/handwritten.ts: source is not assigned to the canonical tsconfig.json compiler gate",
		]);
	} finally {
		project.dispose();
	}
});
