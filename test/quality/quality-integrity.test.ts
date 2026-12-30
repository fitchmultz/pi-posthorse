import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkPolicy } from "../../scripts/quality-policy.ts";
import { expandSimpleBraces } from "../../scripts/quality-settings.ts";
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
		for (const file of [
			"src/.oxlintrc.json",
			".oxlintrc.local.json",
			".editorconfig",
			".prettierrc.json",
			".prettierignore",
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
		await t.test(".oxfmtrc.json production override", () => {
			const original = readFileSync(join(project.root, ".oxfmtrc.json"), "utf8");
			try {
				changeConfiguration(
					project.root,
					".oxfmtrc.json",
					["overrides"],
					[{ files: ["src/**"], options: { printWidth: 500, useTabs: false } }],
				);
				assert.deepEqual(checkPolicy(project.root), [
					".oxfmtrc.json:overrides[0] must not override production source formatting",
				]);
			} finally {
				writeFileSync(join(project.root, ".oxfmtrc.json"), original);
			}
		});
		for (const hook of ["postinstall", "preverify", "pretest"]) {
			await t.test(`package.json unauthorized hook ${hook}`, () => {
				const original = readFileSync(join(project.root, "package.json"), "utf8");
				try {
					changeConfiguration(
						project.root,
						"package.json",
						["scripts", hook],
						"node evil.mjs",
					);
					assert.deepEqual(checkPolicy(project.root), [
						`package.json:scripts.${hook} is an unauthorized npm lifecycle hook`,
					]);
				} finally {
					writeFileSync(join(project.root, "package.json"), original);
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
		"no-eval": "error",
		"no-implied-eval": "error",
		"no-new-func": "error",
		"typescript/no-explicit-any": "error",
		"typescript/no-floating-promises": [
			"error",
			{
				checkThenables: true,
				ignoreIIFE: false,
				ignoreVoid: false,
				allowForKnownSafeCalls: [],
				allowForKnownSafePromises: [],
			},
		],
		"typescript/no-misused-promises": "error",
		"typescript/no-non-null-assertion": "error",
		"typescript/strict-boolean-expressions": [
			"error",
			{
				allowAny: false,
				allowNullableBoolean: false,
				allowNullableEnum: false,
				allowNullableNumber: false,
				allowNullableObject: true,
				allowNullableString: false,
				allowNumber: false,
				allowString: false,
			},
		],
		"typescript/no-unsafe-type-assertion": "error",
		"typescript/no-unsafe-argument": "error",
		"typescript/no-unsafe-assignment": "error",
		"typescript/no-unsafe-call": "error",
		"typescript/no-unsafe-member-access": "error",
		"typescript/no-unsafe-return": "error",
		"typescript/consistent-type-imports": "error",
		"typescript/no-deprecated": "error",
		"import/no-cycle": "error",
		"unicorn/prefer-node-protocol": "error",
		"promise/catch-or-return": "error",
		"promise/always-return": "error",
		complexity: ["error", { max: 15, variant: "modified" }],
		"max-depth": ["error", { max: 4 }],
		"max-params": ["error", { max: 7 }],
		"max-lines": ["error", { max: 1000 }],
		"no-alert": "error",
	};
	const allPlugins = ["eslint", "typescript", "unicorn", "oxc", "import", "promise", "node"];
	const config: {
		plugins: string[];
		options: Record<string, unknown>;
		categories: Record<string, unknown>;
		rules: Record<string, unknown>;
		overrides: { files: string[]; rules: Record<string, unknown> }[];
	} = {
		plugins: [...allPlugins],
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

		// Root rule downgrades must be rejected (including explicit strict rules).
		config.rules = {
			...strictRules,
			eqeqeq: "off",
			"no-debugger": "off",
			"no-eval": "off",
			"typescript/no-unsafe-type-assertion": "off",
		};
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:rules.eqeqeq must be error",
			".oxlintrc.json:rules.no-debugger must be error",
			".oxlintrc.json:rules.no-eval must be error",
			".oxlintrc.json:rules.typescript/no-unsafe-type-assertion must be error",
		]);

		// Weakened rule options at root must be rejected (including omitted checkThenables).
		config.rules = {
			...strictRules,
			complexity: ["error", { max: 999, variant: "modified" }],
			"max-depth": ["error", { max: 10 }],
			"max-params": ["error", { max: 20 }],
			"max-lines": ["error", { max: 99999 }],
			eqeqeq: ["error", "smart"],
			"typescript/no-floating-promises": ["error", { ignoreVoid: false, ignoreIIFE: false }],
			"typescript/strict-boolean-expressions": [
				"error",
				{ allowAny: true, allowString: true, allowNumber: true },
			],
		};
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:rules.eqeqeq options must not weaken production source",
			".oxlintrc.json:rules.typescript/no-floating-promises options must not weaken production source",
			".oxlintrc.json:rules.typescript/strict-boolean-expressions options must not weaken production source",
			".oxlintrc.json:rules.complexity options must not weaken production source",
			".oxlintrc.json:rules.max-depth options must not weaken production source",
			".oxlintrc.json:rules.max-params options must not weaken production source",
			".oxlintrc.json:rules.max-lines options must not weaken production source",
		]);

		// Reduced plugin sets must be rejected.
		config.rules = { ...strictRules };
		config.plugins = ["eslint", "typescript", "promise"];
		write();
		const pluginProblems = checkPolicy(project.root);
		for (const missing of ["unicorn", "oxc", "import", "node"]) {
			assert.ok(
				pluginProblems.includes(`.oxlintrc.json:plugins must enable ${missing}`),
				pluginProblems.join("\n"),
			);
		}
		config.plugins = [...allPlugins];

		// Production override bypasses must be rejected, including option loosening and brace blowup.
		config.overrides = [
			{ files: ["test/**"], rules: { "max-lines": "off" } },
			{
				files: ["src/**"],
				rules: {
					"no-debugger": "off",
					"max-lines": ["error", { max: 99999 }],
				},
			},
		];
		write();
		assert.deepEqual(checkPolicy(project.root), [
			".oxlintrc.json:overrides[1].rules.max-lines must not weaken production source",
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

		// Exponential brace pattern must fail closed without hanging.
		assert.equal(expandSimpleBraces("{a,b}".repeat(25)), undefined);
		config.overrides = [
			{ files: ["test/**"], rules: { "max-lines": "off" } },
			{ files: [`test/${"{a,b}".repeat(25)}.test.ts`], rules: { "no-debugger": "off" } },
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

await test("inventory handles symlinked directories, ignores build temp dirs, and catches CSS/YAML formatter suppressions", () => {
	const project = policyFixture();
	try {
		// Crash-left build temp dirs do not poison quality:policy.
		mkdirSync(join(project.root, ".dist-previous-999999-1/dist"), { recursive: true });
		writeFileSync(
			join(project.root, ".dist-previous-999999-1/dist/index.js"),
			"export const stale = 1;\n",
		);
		mkdirSync(join(project.root, ".dist-staging-999999-abc/dist"), { recursive: true });
		writeFileSync(
			join(project.root, ".dist-staging-999999-abc/dist/index.js"),
			"export const stale = 1;\n",
		);
		assert.deepEqual(checkPolicy(project.root), []);

		// CSS and YAML comments with formatter ignore directives are rejected; quoted strings are allowed.
		mkdirSync(join(project.root, "roam"), { recursive: true });
		writeFileSync(
			join(project.root, "roam/style.module.css"),
			'.ok { content: "/* prettier-ignore */"; }\n/* prettier-ignore */\n.bad { color: red; }\n',
		);
		mkdirSync(join(project.root, ".github/workflows"), { recursive: true });
		writeFileSync(
			join(project.root, ".github/workflows/ci.yml"),
			'name: test\nmsg: "# prettier-ignore"\n# prettier-ignore\non: push\n',
		);
		assert.deepEqual(checkPolicy(project.root), [
			".github/workflows/ci.yml:3: formatting suppressions require a recorded byte or readability contract",
			"roam/style.module.css:2: formatting suppressions require a recorded byte or readability contract",
		]);
		rmSync(join(project.root, "roam"), { recursive: true, force: true });
		rmSync(join(project.root, ".github"), { recursive: true, force: true });

		// Symlinked directories are traversed (and cyclic symlinks do not hang).
		if (process.platform !== "win32") {
			mkdirSync(join(project.root, "src/real-dir"), { recursive: true });
			writeFileSync(
				join(project.root, "src/real-dir/evil.ts"),
				"// @ts-nocheck\nexport const x = 1;\n",
			);
			symlinkSync(join(project.root, "src/real-dir"), join(project.root, "src/linked-dir"));
			symlinkSync(join(project.root, "src"), join(project.root, "src/real-dir/cycle"));
			const problems = checkPolicy(project.root);
			assert.ok(
				problems.includes("src/linked-dir/evil.ts:1: compiler suppression is forbidden"),
				problems.join("\n"),
			);
		}
	} finally {
		project.dispose();
	}
});
