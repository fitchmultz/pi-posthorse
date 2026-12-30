import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inspectSuppressions } from "../../scripts/quality-directives.ts";
import { sourcePolicies } from "../../scripts/quality-source.ts";
import { fixture, repository, runCli } from "../quality-support.ts";

await test("suppression policy reads actual comments, not strings, regexes or documentation", () => {
	const project = fixture({
		files: {
			"examples.ts": [
				"export const quoted = '🙂 // oxlint-disable';",
				"export const template = `/* @ts-nocheck */ ${'// eslint-disable'}`;",
				"export const regex = /[/*]oxlint-disable-next-line no-floating-promises/u;",
				"/** Documentation mentions oxlint-disable-next-line and @ts-ignore without applying either. */",
				"// @ts-nocheck",
				"/* oxlint-disable */",
				"// oxlint-disable-next-line typescript/no-floating-promises",
				"export const number = 1;",
			].join("\n"),
		},
	});
	try {
		const source = sourcePolicies(project.root, ["examples.ts"])[0];
		assert.ok(source);
		assert.deepEqual(inspectSuppressions(source).problems, [
			"examples.ts:5: compiler suppression is forbidden",
			"examples.ts:6: lint suppressions are not permitted",
			"examples.ts:7: lint suppressions are not permitted",
		]);
	} finally {
		project.dispose();
	}
});

await test("suppression governance sees empty containers and punctuation gaps", async (t) => {
	for (const container of [
		"export const empty = { /* oxlint-disable eqeqeq */ };",
		"export const empty = [ /* oxlint-disable eqeqeq */ ];",
		"export function empty(): void { /* oxlint-disable eqeqeq */ }",
		"export const number = ( /* oxlint-disable eqeqeq */ 1 );",
		"export const first = 1; /* oxlint-disable eqeqeq */ export const second = 2;",
	]) {
		await t.test(container, () => {
			const files = {
				"hidden.ts": `${container}\nexport function unsafe(n: number): boolean { return n == 1; }\n`,
			};
			const project = fixture({ files });
			try {
				const source = sourcePolicies(project.root, ["hidden.ts"])[0];
				assert.ok(source);
				assert.deepEqual(inspectSuppressions(source).problems, [
					"hidden.ts:1: lint suppressions are not permitted",
				]);
			} finally {
				project.dispose();
			}
		});
	}
});

await test("JSX text is not a directive, but JSX expression comments are", () => {
	const project = fixture({
		files: {
			"example.tsx": [
				"export const template = `🙂 /* oxlint-disable */`;",
				"export const view = <div>// oxlint-disable",
				"@ts-nocheck",
				"{/* oxlint-disable eqeqeq */}</div>;",
			].join("\n"),
		},
		compiler: { jsx: "preserve" },
	});
	try {
		const source = sourcePolicies(project.root, ["example.tsx"])[0];
		assert.ok(source);
		assert.deepEqual(inspectSuppressions(source).problems, [
			"example.tsx:4: lint suppressions are not permitted",
		]);
	} finally {
		project.dispose();
	}
});

await test("used formatter suppressions cannot hide maintained source from acceptance", async (t) => {
	for (const directive of ["oxfmt-ignore", "prettier-ignore"]) {
		await t.test(directive, async () => {
			const project = fixture({
				files: { "hidden.ts": `// ${directive}\nexport const value={messy:1};\n` },
			});
			try {
				const source = sourcePolicies(project.root, ["hidden.ts"])[0];
				assert.ok(source);
				const ignored = await runCli(
					process.execPath,
					[join(repository, "node_modules/oxfmt/bin/oxfmt"), "--check", "hidden.ts"],
					project.root,
				);
				assert.equal(ignored.signal, null);
				assert.equal(ignored.status, 0, ignored.stdout + ignored.stderr);
				assert.deepEqual(inspectSuppressions(source).problems, [
					"hidden.ts:1: formatting suppressions require a recorded byte or readability contract",
				]);
				writeFileSync(
					join(project.root, "hidden.ts"),
					`export const example = "// ${directive}";\nexport const value = { messy: 1 };\n`,
				);
				const valid = sourcePolicies(project.root, ["hidden.ts"])[0];
				assert.ok(valid);
				assert.deepEqual(inspectSuppressions(valid).problems, []);
			} finally {
				project.dispose();
			}
		});
	}
});

await test("only documented preceding-line Oxlint directives for one rule are accepted", () => {
	const operation = "export const value = 1;";
	const valid =
		"// oxlint-disable-next-line eqeqeq -- This comparison accepts a host compatibility value.";
	const files = {
		"valid.ts": [valid, operation].join("\n"),
		"blanket.ts": ["// oxlint-disable-next-line", operation].join("\n"),
		"same-line.ts": [`${operation} ${valid}`, operation.replace("value", "other")].join("\n"),
		"same-line-form.ts": `${operation} // oxlint-disable-line eqeqeq -- This reason is long enough.`,
		"multiple.ts": [valid.replace("eqeqeq", "eqeqeq, no-console"), operation].join("\n"),
		"invalid-rule.ts": [valid.replace("eqeqeq", "eqeqeq!"), operation].join("\n"),
		"short.ts": ["// oxlint-disable-next-line eqeqeq -- Short", operation].join("\n"),
		"gap.ts": [valid, "", operation].join("\n"),
		"block.ts": [valid.replace("// ", "/* ") + " */", operation].join("\n"),
		"eslint.ts": [valid.replace("oxlint", "eslint"), operation].join("\n"),
		"range.ts": ["// oxlint-disable eqeqeq", operation, "// oxlint-enable eqeqeq"].join("\n"),
	};
	const project = fixture({ files });
	try {
		assert.deepEqual(
			sourcePolicies(project.root, Object.keys(files)).flatMap(
				(source) => inspectSuppressions(source).problems,
			),
			[
				...Object.keys(files)
					.slice(1)
					.map((file) => `${file}:1: lint suppressions are not permitted`),
				"range.ts:3: lint suppressions are not permitted",
			],
		);
	} finally {
		project.dispose();
	}
});

await test("compiler-recognized JavaScript suppressions cannot bypass the policy", async () => {
	const files = {
		"unchecked.mjs": "// @TS-NOCHECK\nmissing();\n",
		"ignored.js": "// @ts-ignoreReason\nmissing();\n",
		"upper-ignore.js": "// @TS-IGNORE\nexport {};\n",
		"multiline.cjs": "/* reason\n * @ts-expect-error */\nmissing();\n",
	};
	const project = fixture({ files });
	try {
		const compile = await runCli(
			process.execPath,
			[join(repository, "node_modules/typescript/bin/tsc"), "--noEmit"],
			project.root,
		);
		assert.equal(compile.status, 0, compile.stdout + compile.stderr);
		assert.deepEqual(
			sourcePolicies(project.root, Object.keys(files)).flatMap(
				(source) => inspectSuppressions(source).problems,
			),
			[
				"unchecked.mjs:1: compiler suppression is forbidden",
				"ignored.js:1: compiler suppression is forbidden",
				"upper-ignore.js:1: compiler suppression is forbidden",
				"multiline.cjs:1: expected compiler errors belong in described dedicated type tests",
			],
		);
	} finally {
		project.dispose();
	}
});

await test("only described dedicated negative type tests may use expect-error", () => {
	const files = {
		"production.ts":
			"// @TS-EXPECT-ERROR: A string violates this numeric contract.\nexport const value: number = 'wrong';\n",
		"test/types.test-d.tsx":
			"// @ts-expect-error: The component prop requires a number.\nexport const view = <component value={'wrong'} />;\n",
		"test/types.test-d.ts":
			"// @ts-expect-error: A string violates this numeric contract.\nexport const value: number = 'wrong';\n",
		"test/types.spec-d.mts":
			"// @ts-expect-error: A string violates this numeric contract.\nexport const value: number = 'wrong';\n",
		"test/short.test-d.ts":
			"// @ts-expect-error short\nexport const value: number = 'wrong';\n",
	};
	const project = fixture({ files });
	try {
		assert.deepEqual(
			sourcePolicies(project.root, Object.keys(files)).flatMap(
				(source) => inspectSuppressions(source).problems,
			),
			[
				"production.ts:1: expected compiler errors belong in described dedicated type tests",
				"test/short.test-d.ts:1: expected compiler errors belong in described dedicated type tests",
			],
		);
	} finally {
		project.dispose();
	}
});
