import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, repository, runCli } from "../quality-support.ts";

const oxlint = join(repository, "node_modules/oxlint/bin/oxlint");
function lint(root: string, files: readonly string[]): ReturnType<typeof runCli> {
	// Override globs resolve relative to the config, not the process working directory.
	mkdirSync(join(root, "scripts"));
	for (const path of [".oxlintrc.json", "scripts/compiler-comments.mjs"]) {
		copyFileSync(join(repository, path), join(root, path));
	}
	return runCli(process.execPath, [oxlint, "--format=agent", ...files], root);
}

await test("comment policy ignores quoted examples and preserves documented single-rule disables", async () => {
	const files = {
		"examples.ts": [
			"export const quoted = '🙂 // oxlint-disable';",
			"export const template = `/* @ts-nocheck */ ${quoted} // eslint-disable`;",
			"export const regex = /[/*]oxlint-disable-next-line no-floating-promises/u;",
			"/** Documentation mentions oxlint-disable-next-line and @ts-ignore without applying either. */",
			"export function same(value: number): boolean {",
			"// oxlint-disable-next-line eqeqeq -- Exercise the authorized single-rule form.",
			"return value == 1;",
			"}",
		].join("\n"),
		"test/negative.test-d.tsx":
			"// @ts-expect-error: A string violates this numeric contract.\nexport const value: number = 'wrong';\n",
		"test/negative.spec-d.mts":
			"// @ts-expect-error: A string violates this numeric contract.\nexport const value: number = 'wrong';\n",
		"additional-check.js": "// @ts-check\nexport const value = 1;\n",
	};
	const project = fixture({ files });
	try {
		const result = await lint(project.root, Object.keys(files));
		assert.equal(result.status, 0, result.stdout + result.stderr);
	} finally {
		project.dispose();
	}
});

await test("comment policy rejects prohibited directives including JSX gaps and its own disable", async () => {
	const narrow =
		"// oxlint-disable-next-line eqeqeq -- Exercise the authorized single-rule form.";
	const value = "export const value = 1;";
	const files = {
		"same-line.ts": `${value} ${narrow}\nexport const other = 2;`,
		"same-line-form.ts": `${value} // oxlint-disable-line eqeqeq -- This reason is long enough.`,
		"multiple.ts": `${narrow.replace("eqeqeq", "eqeqeq, no-console")}\n${value}`,
		"invalid-rule.ts": `${narrow.replace("eqeqeq", "eqeqeq!")}\n${value}`,
		"short.ts": `// oxlint-disable-next-line eqeqeq -- Short\n${value}`,
		"gap.ts": `${narrow}\n\n${value}`,
		"eslint.ts": `${narrow.replace("oxlint", "eslint")}\n${value}`,
		"range.ts": `// oxlint-disable eqeqeq\n${value}\n// oxlint-enable eqeqeq`,
		"containers.ts": [
			"export const object = { /* oxlint-disable eqeqeq */ };",
			"export const array = [ /* oxlint-disable eqeqeq */ ];",
			"export function empty(): void { /* oxlint-disable eqeqeq */ }",
			"export const number = ( /* oxlint-disable eqeqeq */ 1 );",
		].join("\n"),
		"jsx.tsx":
			"export const view = <div>// oxlint-disable\n@ts-nocheck\n{/* oxlint-disable eqeqeq */}</div>;",
		"blanket.ts": `// oxlint-disable-next-line\n${value}`,
		"plugin-off.ts": `// oxlint-disable-next-line compiler-comments/directives -- It targets itself.\n${value}`,
		"native-off.ts": `// oxlint-disable-next-line typescript/ban-ts-comment -- It targets the native rule.\n// @ts-nocheck\n${value}`,
		"eslint-off.ts": `/* eslint-disable compiler-comments/directives */\n${value}`,
	};
	const project = fixture({ files, compiler: { jsx: "preserve" } });
	try {
		const result = await lint(project.root, Object.keys(files));
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 1, output);
		assert.deepEqual(
			output
				.split("\n")
				.flatMap((line) => {
					const location =
						/^([^:]+:\d+):\d+:.*compiler-comments\(directives\): lint suppressions are not permitted/u.exec(
							line,
						)?.[1];
					return location === undefined ? [] : [location];
				})
				.toSorted(),
			[
				"containers.ts:1",
				"containers.ts:2",
				"containers.ts:3",
				"containers.ts:4",
				"eslint.ts:1",
				"gap.ts:1",
				"invalid-rule.ts:1",
				"jsx.tsx:3",
				"multiple.ts:1",
				"range.ts:1",
				"range.ts:3",
				"same-line-form.ts:1",
				"same-line.ts:1",
				"short.ts:1",
			],
			output,
		);
		for (const file of ["blanket.ts", "plugin-off.ts", "native-off.ts", "eslint-off.ts"]) {
			assert.ok(
				output
					.split("\n")
					.some(
						(line) =>
							line.includes("Disabling comment policy is prohibited in ") &&
							line.startsWith(`${file}:`),
					),
				output,
			);
		}
	} finally {
		project.dispose();
	}
});

await test("native lint rejects formatting comments even when Oxfmt passes the files", async () => {
	const files = {
		"oxfmt.ts": "// oxfmt-ignore\nexport const value={messy:1};\n",
		"prettier.ts": "// prettier-ignore\nexport const value={messy:1};\n",
	};
	const project = fixture({ files });
	try {
		const format = await runCli(
			process.execPath,
			[join(repository, "node_modules/oxfmt/bin/oxfmt"), "--check", ...Object.keys(files)],
			project.root,
		);
		assert.equal(format.status, 0, format.stdout + format.stderr);
		const result = await lint(project.root, Object.keys(files));
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 1, output);
		for (const file of Object.keys(files)) {
			assert.ok(
				output.includes(
					`${file}:1:1: error compiler-comments(directives): formatting suppressions require a recorded byte or readability contract`,
				),
				output,
			);
		}
	} finally {
		project.dispose();
	}
});

await test("native lint covers compiler-recognized comments across checked JS and TS", async () => {
	const files = {
		"uppercase.mjs": "// @TS-NOCHECK\nmissing();\n",
		"boundary.ts": "// @TS-NOCHECKK\nmissing();\n",
		"cr.ts": "/* text\r * @ts-ignore */\nmissing();\n",
		"line.ts": "/* text\u2028 * @ts-ignore */\nmissing();\n",
		"paragraph.ts": "/* text\u2029 * @ts-ignore */\nmissing();\n",
		"ignored.js": "// @ts-ignoreReason\nmissing();\n",
		"multiline.cjs": "/* reason\n * @ts-expect-error */\nmissing();\n",
		"triple.ts": "/// @ts-nocheck\nmissing();\n",
		"test/mixed.test-d.ts":
			"/* @ts-expect-error: A misleading description.\r * @ts-ignore */\nmissing();\n",
		"outside.test-d.ts":
			"// @ts-expect-error: Outside the repository's type-test scope.\nmissing();\n",
		"test/short.test-d.ts": "// @ts-expect-error short\nmissing();\n",
	};
	const project = fixture({ files });
	try {
		const args = [join(repository, "node_modules/typescript/bin/tsc"), "--noEmit"];
		const compiler = await runCli(process.execPath, args, project.root);
		assert.equal(compiler.status, 0, compiler.stdout + compiler.stderr);
		// v6.5 also prohibits a BOM-prefixed directive even on compilers that ignore it.
		writeFileSync(join(project.root, "bom.ts"), "// \ufeff@ts-ignore\nmissing();\n");
		const checked = [...Object.keys(files), "bom.ts"];
		const result = await lint(project.root, checked);
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 1, output);
		for (const file of checked) {
			assert.ok(
				output
					.split("\n")
					.some(
						(line) =>
							line.startsWith(`${file}:`) &&
							/(?:compiler-comments\(directives\)|typescript\(ban-ts-comment\))/u.test(
								line,
							),
					),
				output,
			);
		}
		for (const [file, source] of Object.entries(files)) {
			writeFileSync(join(project.root, file), source.replace(/@ts-/giu, "not-a-directive-"));
		}
		const unsuppressed = await runCli(process.execPath, args, project.root);
		for (const file of Object.keys(files)) {
			assert.ok(
				unsuppressed.stdout
					.split("\n")
					.some(
						(line) =>
							line.startsWith(`${file}(`) &&
							line.includes("error TS2304: Cannot find name 'missing'"),
					),
				unsuppressed.stdout + unsuppressed.stderr,
			);
		}
	} finally {
		project.dispose();
	}
});
