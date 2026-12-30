import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkPolicy } from "../../scripts/quality-policy.ts";
import { sourcePolicies } from "../../scripts/quality-source.ts";
import { changeConfiguration, fixture, repository } from "../quality-support.ts";

function policyFixture() {
	const files: Record<string, string> = {
		"index.ts": "export {};\n",
		"AGENTS.md": "",
		"src/control.ts": "export {};\n",
		"test/control.ts": "export {};\n",
		"test/static/control.test.ts": "export {};\n",
	};
	for (const file of ["package.json", "tsconfig.json", ".oxlintrc.json", ".oxfmtrc.json"]) {
		files[file] = readFileSync(join(repository, file), "utf8");
	}
	return fixture({ files });
}

await test("the real policy rejects configuration, composition and acceptance downgrades", async (t) => {
	const project = policyFixture();
	const cases = [
		{
			file: ".oxfmtrc.json",
			path: ["ignorePatterns"],
			value: ["src/**"],
			problem: ".oxfmtrc.json: qualify changed formatter ignore coverage",
		},
		{
			file: "package.json",
			path: ["scripts", "verify"],
			value: "npm run lint",
			problem: "package.json:scripts.verify must retain",
		},
		{
			file: "package.json",
			path: ["scripts", "check:assets"],
			value: "npm run check:shell",
			problem: "package.json:scripts.check:assets must retain",
		},
	] as const;
	try {
		assert.deepEqual(checkPolicy(project.root), []);
		for (const example of cases) {
			await t.test(`${example.file}:${example.path.join(".")}`, () => {
				const original = readFileSync(join(project.root, example.file), "utf8");
				try {
					changeConfiguration(project.root, example.file, example.path, example.value);
					const problems = checkPolicy(project.root);
					assert.equal(problems.length, 1, problems.join("\n"));
					assert.ok(
						problems[0]?.startsWith(example.problem) === true,
						problems.join("\n"),
					);
				} finally {
					writeFileSync(join(project.root, example.file), original);
				}
			});
		}
		for (const file of ["src/.oxlintrc.json", ".prettierignore", "oxlint-suppressions.json"]) {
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

await test("native JSONC lint config can add strict rules without weakening gates or source profiles", () => {
	const project = policyFixture();
	const strictRules: Record<string, unknown> = {
		eqeqeq: ["error", "always"],
		"no-debugger": "error",
		"no-var": "error",
		"prefer-const": "error",
		"typescript/no-explicit-any": "error",
		"typescript/no-floating-promises": "error",
		"typescript/no-misused-promises": "error",
		"typescript/no-non-null-assertion": "error",
		"typescript/strict-boolean-expressions": "error",
		"promise/catch-or-return": "error",
		"promise/always-return": "error",
		complexity: ["error", { max: 15, variant: "modified" }],
		"max-depth": ["error", { max: 4 }],
		"max-params": ["error", { max: 7 }],
		"max-lines": ["error", { max: 1000 }],
		"no-alert": "error",
	};
	const config: {
		plugins: string[];
		options: Record<string, unknown>;
		categories: Record<string, unknown>;
		rules: Record<string, unknown>;
		overrides: { files: string[]; rules: Record<string, unknown> }[];
	} = {
		plugins: ["eslint", "typescript", "promise"],
		options: {
			typeAware: true,
			denyWarnings: true,
			reportUnusedDisableDirectives: "error",
			respectEslintDisableDirectives: false,
		},
		categories: { correctness: "error", suspicious: "error", perf: "error" },
		rules: { ...strictRules },
		overrides: [
			{ files: ["test/**"], rules: { "max-lines": "off" } },
			{ files: ["src/**"], rules: { "no-alert": "error" } },
		],
	};
	const write = (): void => {
		writeFileSync(join(project.root, ".oxlintrc.json"), `// JSONC\n${JSON.stringify(config)}`);
	};
	try {
		write();
		assert.deepEqual(checkPolicy(project.root), []);

		// Root rule downgrades must be rejected.
		config.rules = { ...strictRules, eqeqeq: "off", "no-debugger": "off" };
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:rules.eqeqeq must be error",
			".oxlintrc.json:rules.no-debugger must be error",
		]);

		// Production override bypasses must be rejected, including brace-expanded patterns.
		config.rules = { ...strictRules };
		config.overrides = [
			{ files: ["test/**"], rules: { "max-lines": "off" } },
			{ files: ["src/**"], rules: { "no-debugger": "off" } },
		];
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:overrides[1].rules.no-debugger must not weaken production source",
		]);

		config.overrides = [
			{ files: ["test/**"], rules: { "max-lines": "off" } },
			{ files: ["src/{**/*.test.ts,index.ts}"], rules: { "no-debugger": "off" } },
		];
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:overrides[1].rules.no-debugger must not weaken production source",
		]);

		config.options.typeAware = false;
		config.categories.suspicious = "off";
		config.overrides = [{ files: ["test/**", "index.ts"], rules: { "max-lines": "off" } }];
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:options.typeAware must be true",
			".oxlintrc.json:categories.suspicious must be error",
			".oxlintrc.json:overrides[0].rules.max-lines must not weaken production source",
			"Oxlint test profile does not match source ownership: index.ts",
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
