import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { Lexer } from "yaml";
import { isMainModule } from "./main-module.mjs";
import { inspectSuppressions } from "./quality-directives.ts";
import { resolvedLint, settingsProblems, testProfileFiles } from "./quality-settings.ts";
import { sourcePolicies } from "./quality-source.ts";

const FORMAT_IGNORE_DIRECTIVE = /^(?:oxfmt|prettier)-ignore\b/u;
const FORMAT_SUPPRESSION_MESSAGE =
	"formatting suppressions require a recorded byte or readability contract";

/** Exclude Git internals, dependencies, the generated root bundle, and build-owned temp dirs. */
function inventory(
	root: string,
	dir = "",
	visited: ReadonlySet<string> = new Set([realpathSync(root)]),
): string[] {
	return readdirSync(resolve(root, dir), { withFileTypes: true }).flatMap((entry) => {
		if (
			entry.name === ".git" ||
			entry.name === "node_modules" ||
			(dir === "" &&
				(entry.name === "dist" ||
					entry.name.startsWith(".dist-staging-") ||
					entry.name.startsWith(".dist-previous-")))
		) {
			return [];
		}
		const file = dir === "" ? entry.name : `${dir}/${entry.name}`;
		const fullPath = resolve(root, file);
		if (entry.isDirectory()) {
			const real = realpathSync(fullPath);
			if (visited.has(real)) {
				return [];
			}
			const nextVisited = new Set(visited);
			nextVisited.add(real);
			return inventory(root, file, nextVisited);
		}
		if (entry.isSymbolicLink()) {
			let targetReal: string;
			try {
				targetReal = realpathSync(fullPath);
			} catch {
				return [file];
			}
			if (statSync(targetReal).isDirectory()) {
				if (visited.has(targetReal)) {
					return [];
				}
				const nextVisited = new Set(visited);
				nextVisited.add(targetReal);
				return inventory(root, file, nextVisited);
			}
			return [file];
		}
		return [file];
	});
}

function skipQuotedString(
	text: string,
	start: number,
	quote: string,
): { readonly nextIndex: number; readonly newlines: number } {
	let i = start + 1;
	let newlines = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\\" && i + 1 < text.length) {
			if (text[i + 1] === "\n") {
				newlines++;
			}
			i += 2;
			continue;
		}
		if (ch === "\n") {
			newlines++;
		}
		if (ch === quote) {
			return { nextIndex: i + 1, newlines };
		}
		i++;
	}
	return { nextIndex: i, newlines };
}

function inspectCssSuppressions(root: string, file: string): readonly string[] {
	const text = readFileSync(resolve(root, file), "utf8");
	const problems: string[] = [];
	let line = 1;
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\n") {
			line++;
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const skipped = skipQuotedString(text, i, ch);
			line += skipped.newlines;
			i = skipped.nextIndex;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			const startLine = line;
			const end = text.indexOf("*/", i + 2);
			const raw = end === -1 ? text.slice(i + 2) : text.slice(i + 2, end);
			line += raw.split(/\r?\n/u).length - 1;
			const body = raw.replace(/^[*\s]+|\s+$/gu, "");
			if (FORMAT_IGNORE_DIRECTIVE.test(body)) {
				problems.push(`${file}:${startLine}: ${FORMAT_SUPPRESSION_MESSAGE}`);
			}
			i = end === -1 ? text.length : end + 2;
			continue;
		}
		i++;
	}
	return problems;
}

function inspectYamlSuppressions(root: string, file: string): readonly string[] {
	const text = readFileSync(resolve(root, file), "utf8");
	const problems: string[] = [];
	const lexer = new Lexer();
	let line = 1;
	for (const token of lexer.lex(text)) {
		if (token.startsWith("#")) {
			const body = token.slice(1).trim();
			if (FORMAT_IGNORE_DIRECTIVE.test(body)) {
				problems.push(`${file}:${line}: ${FORMAT_SUPPRESSION_MESSAGE}`);
			}
		}
		for (let i = 0; i < token.length; i++) {
			if (token[i] === "\n") {
				line++;
			}
		}
	}
	return problems;
}

function nonJsSuppressionProblems(root: string, files: readonly string[]): readonly string[] {
	const problems: string[] = [];
	for (const file of files) {
		if (/\.css$/iu.test(file)) {
			problems.push(...inspectCssSuppressions(root, file));
		} else if (/\.ya?ml$/iu.test(file)) {
			problems.push(...inspectYamlSuppressions(root, file));
		}
	}
	return problems;
}

export function checkPolicy(root: string): readonly string[] {
	const lintConfig = resolvedLint(root);
	const testGlobs = testProfileFiles(lintConfig);
	const isTest = (file: string): boolean =>
		testGlobs.some((pattern) => posix.matchesGlob(file, pattern));
	const files = inventory(root).toSorted();
	const maintained = files.filter((file) => /\.[cm]?[jt]sx?$/iu.test(file));
	const problems = [
		...settingsProblems(root, files, lintConfig),
		...nonJsSuppressionProblems(root, files),
	];
	const linted = new Set(
		execFileSync(
			process.execPath,
			[resolve(root, "node_modules/oxlint/bin/oxlint"), "--debug", "files", "."],
			{
				cwd: root,
				encoding: "utf8",
			},
		)
			.trim()
			.split(/\r?\n/u)
			.map((file) => relative(root, resolve(root, file)).replaceAll("\\", "/")),
	);
	for (const file of maintained) {
		if (!linted.has(file)) {
			problems.push(`Maintained source is not linted: ${file}`);
		}
		if (isTest(file) !== file.startsWith("test/")) {
			problems.push(`Oxlint test profile does not match source ownership: ${file}`);
		}
	}
	for (const source of sourcePolicies(root, maintained)) {
		const audit = inspectSuppressions(source);
		problems.push(
			...audit.problems,
			...source.compilerProblems.map((problem) => `${source.file}: ${problem}`),
		);
		if (!isTest(source.file)) {
			for (const imported of source.imports.filter(isTest)) {
				problems.push(
					`Production source imports test-only support: ${source.file} -> ${imported}`,
				);
			}
		}
	}
	return problems;
}

if (isMainModule(import.meta.url)) {
	if (process.argv.includes("--help") || process.argv.includes("-h")) {
		console.log(
			"Usage: node scripts/quality-policy.ts [repository]\nCheck required verification commands, JS/TS source coverage, compiler membership, and suppression comments.\nExample: npm run quality:policy",
		);
	} else {
		const problems = checkPolicy(resolve(process.argv[2] ?? "."));
		if (problems.length > 0) {
			console.error(problems.join("\n"));
			process.exitCode = 1;
		} else {
			console.log(
				"Quality policy: standard settings, source coverage and exception contracts passed.",
			);
		}
	}
}
