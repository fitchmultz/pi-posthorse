import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { isRecord as objectValue } from "../src/contracts.ts";

type Configuration = Readonly<Record<string, unknown>>;

export { objectValue };

const requiredScripts = {
	check: "tsc --noEmit",
	typecheck: "npm run check",
	"check:assets": "node scripts/verify.ts check:python check:shell check:workflows",
	"check:python":
		"ruff check --no-cache . && ruff format --check --no-cache . && ty check --error-on-warning --output-format concise ARTIFACTS/controlled-comparison/harness/*.py",
	"check:shell":
		"shellcheck scripts/release-quality-controls.sh ARTIFACTS/controlled-comparison/harness/*.sh",
	"check:workflows":
		'sc=$(command -v shellcheck) && actionlint -shellcheck "$sc" -ignore \'unexpected key "queue" for "concurrency" section\' .github/workflows/*.yml',
	"quality:policy": "node scripts/quality-policy.ts",
	"quality:config": "node scripts/config-policy.ts",
	"quality:probes": 'node --test "test/quality/**/*.test.ts"',
	lint: "node scripts/verify.ts quality:policy quality:config lint:oxlint",
	"lint:agent": "node scripts/verify.ts quality:policy quality:config lint:agent:oxlint",
	"lint:fix": "node scripts/verify.ts quality:policy quality:config lint:fix:oxlint",
	"lint:oxlint": "oxlint --deny-warnings .",
	"lint:agent:oxlint": "oxlint --deny-warnings --format=agent .",
	"lint:fix:oxlint": "oxlint --fix .",
	format: "oxfmt --write .",
	"format:check": "oxfmt --check .",
	build: "node scripts/build.mjs && npm pack --dry-run --ignore-scripts",
	prepare: "node scripts/prepare.mjs",
	verify: "node scripts/toolchain-policy.ts && node scripts/verify.ts quality:policy quality:config lint:oxlint format:check check test build",
	"check:compat": "node scripts/verify.ts check test",
	"check:static":
		"node scripts/toolchain-policy.ts && node scripts/verify.ts quality:policy quality:config lint:oxlint format:check test:static",
	"check:runtime": "node scripts/verify.ts check test:runtime",
	"test:static": "node scripts/test.ts static",
	"test:runtime": "node scripts/test.ts runtime",
	"test:native": "node scripts/test.ts native",
	test: "node scripts/test.ts",
	prepublishOnly: "npm run verify",
};

export function readObject(path: string): Configuration {
	return parseObject(readFileSync(path, "utf8"), path);
}

function parseObject(text: string, source: string): Configuration {
	const value: unknown = JSON.parse(text);
	if (!objectValue(value)) {
		throw new Error(`Expected an object from ${source}`);
	}
	return value;
}

/** Oxlint owns JSONC parsing and resolves the root configuration used by the lint gate. */
export function resolvedLint(root: string): Configuration {
	return parseObject(
		execFileSync(
			process.execPath,
			[resolve(root, "node_modules/oxlint/bin/oxlint"), "--print-config"],
			{
				cwd: root,
				encoding: "utf8",
			},
		),
		"oxlint --print-config",
	);
}

export function testProfileFiles(lint: Configuration): readonly string[] {
	const overrides: readonly unknown[] = Array.isArray(lint.overrides) ? lint.overrides : [];
	const [tests] = overrides;
	if (!objectValue(tests) || !Array.isArray(tests.files)) {
		throw new Error("Expected the test profile as the first Oxlint override");
	}
	return tests.files.filter((entry): entry is string => typeof entry === "string");
}

const requiredLintOptions = {
	typeAware: true,
	denyWarnings: true,
	// --print-config normalizes the config file's "error" severity to "deny".
	reportUnusedDisableDirectives: "deny",
	respectEslintDisableDirectives: false,
} as const;

const requiredCategories = ["correctness", "suspicious", "perf"] as const;

const requiredRules = [
	"eqeqeq",
	"no-debugger",
	"no-var",
	"prefer-const",
	"typescript/no-explicit-any",
	"typescript/no-floating-promises",
	"typescript/no-misused-promises",
	"typescript/no-non-null-assertion",
	"typescript/strict-boolean-expressions",
	"promise/catch-or-return",
	"promise/always-return",
	"complexity",
	"max-depth",
	"max-params",
	"max-lines",
] as const;

function ruleSeverity(entry: unknown): string | undefined {
	if (typeof entry === "string") {
		return entry;
	}
	if (Array.isArray(entry) && typeof entry[0] === "string") {
		return entry[0];
	}
	return undefined;
}

function expandSimpleBraces(pattern: string): readonly string[] | undefined {
	const open = pattern.indexOf("{");
	if (open === -1) {
		return pattern.includes("}") ? undefined : [pattern];
	}
	const close = pattern.indexOf("}", open);
	if (close === -1 || pattern.slice(open + 1, close).includes("{")) {
		return undefined;
	}
	const prefix = pattern.slice(0, open);
	const suffix = pattern.slice(close + 1);
	const results: string[] = [];
	for (const part of pattern.slice(open + 1, close).split(",")) {
		const expanded = expandSimpleBraces(`${prefix}${part}${suffix}`);
		if (expanded === undefined) {
			return undefined;
		}
		results.push(...expanded);
	}
	return results;
}

function isPlainNonProductionGlob(flat: string): boolean {
	if (flat.includes("..") || flat.includes("{") || flat.includes("}") || flat.includes("!")) {
		return false;
	}
	return (
		flat.startsWith("test/") ||
		/\.d\.[cm]?ts$/u.test(flat) ||
		/(?:^|\/)__tests__\//u.test(flat) ||
		/(?:^|\/)[^/]*\.(?:test|spec)(?:-d)?\.[cm]?[jt]sx?$/u.test(flat)
	);
}

function isOwnedNonProductionGlob(pattern: string): boolean {
	const expanded = expandSimpleBraces(pattern);
	return (
		expanded !== undefined && expanded.length > 0 && expanded.every(isPlainNonProductionGlob)
	);
}

function overrideOptionsProblems(options: unknown, prefix: string): string[] {
	if (!objectValue(options)) {
		return [];
	}
	return Object.entries(requiredLintOptions).flatMap(([key, value]) =>
		Object.hasOwn(options, key) && options[key] !== value
			? [`${prefix}.options.${key} must not weaken production source`]
			: [],
	);
}

function overrideCategoriesProblems(categories: unknown, prefix: string): string[] {
	if (!objectValue(categories)) {
		return [];
	}
	return Object.entries(categories).flatMap(([key, value]) =>
		value === "allow" || value === "warn"
			? [`${prefix}.categories.${key} must not weaken production source`]
			: [],
	);
}

function overrideRulesProblems(rules: unknown, prefix: string): string[] {
	if (!objectValue(rules)) {
		return [];
	}
	return Object.entries(rules).flatMap(([rule, entry]) => {
		const severity = ruleSeverity(entry);
		return severity === "allow" || severity === "warn"
			? [`${prefix}.rules.${rule} must not weaken production source`]
			: [];
	});
}

function overrideProblems(
	override: unknown,
	index: number,
	productionFiles: readonly string[],
): string[] {
	if (!objectValue(override)) {
		return [];
	}
	const files = Array.isArray(override.files)
		? override.files.filter((entry): entry is string => typeof entry === "string")
		: [];
	const matchesProduction = productionFiles.some((file) =>
		files.some((pattern) => posix.matchesGlob(file, pattern)),
	);
	if (files.length > 0 && files.every(isOwnedNonProductionGlob) && !matchesProduction) {
		return [];
	}
	const prefix = `.oxlintrc.json:overrides[${index}]`;
	return [
		...overrideOptionsProblems(override.options, prefix),
		...overrideCategoriesProblems(override.categories, prefix),
		...overrideRulesProblems(override.rules, prefix),
	];
}

function lintGateProblems(lint: Configuration, inventory: readonly string[]): string[] {
	const options = objectValue(lint.options) ? lint.options : {};
	const categories = objectValue(lint.categories) ? lint.categories : {};
	const rules = objectValue(lint.rules) ? lint.rules : {};
	const overrides: readonly unknown[] = Array.isArray(lint.overrides) ? lint.overrides : [];
	const productionFiles = inventory.filter(
		(file) =>
			/\.[cm]?[jt]sx?$/u.test(file) &&
			!file.startsWith("test/") &&
			!/\.d\.[cm]?ts$/u.test(file),
	);
	return [
		...Object.entries(requiredLintOptions).flatMap(([key, value]) =>
			options[key] === value
				? []
				: [`.oxlintrc.json:options.${key} must be ${String(value)}`],
		),
		...requiredCategories.flatMap((key) =>
			categories[key] === "deny" ? [] : [`.oxlintrc.json:categories.${key} must be error`],
		),
		...requiredRules.flatMap((rule) =>
			ruleSeverity(rules[rule]) === "deny"
				? []
				: [`.oxlintrc.json:rules.${rule} must be error`],
		),
		...overrides.flatMap((override, index) =>
			overrideProblems(override, index, productionFiles),
		),
	];
}

function commandProblems(root: string): readonly string[] {
	const scripts = readObject(resolve(root, "package.json")).scripts;
	if (!objectValue(scripts)) {
		return ["package.json:scripts must retain the required acceptance commands"];
	}
	return Object.entries(requiredScripts).flatMap(([name, command]) =>
		scripts[name] === command
			? []
			: [`package.json:scripts.${name} must retain ${JSON.stringify(command)}`],
	);
}

function shadowedInstructionProblems(inventory: readonly string[]): readonly string[] {
	const fileSet = new Set(inventory);
	return inventory.flatMap((file) => {
		if (file === "CLAUDE.md" || file.endsWith("/CLAUDE.md")) {
			const sibling = `${file.slice(0, -"CLAUDE.md".length)}AGENTS.md`;
			if (fileSet.has(sibling)) {
				return [`Shadowed instruction file alongside ${sibling}: ${file}`];
			}
		}
		return [];
	});
}

/** Keep the root lookup and ignore scope explicit without duplicating native rule or style config. */
export function settingsProblems(
	root: string,
	inventory: readonly string[],
	lint: Configuration,
): readonly string[] {
	const problems = [
		...commandProblems(root),
		...lintGateProblems(lint, inventory),
		...shadowedInstructionProblems(inventory),
	];
	const ignores = readObject(resolve(root, ".oxfmtrc.json")).ignorePatterns;
	if (ignores !== undefined && (!Array.isArray(ignores) || ignores.length > 0)) {
		problems.push(".oxfmtrc.json: qualify changed formatter ignore coverage");
	}
	for (const file of inventory) {
		if (
			/(?:^|\/)(?:\.oxlintrc(?:\.[\w]+)?|oxlint\.config\.[\w]+|oxlint-suppressions\.json|\.oxfmtrc(?:\.[\w]+)?|oxfmt\.config\.[\w]+|\.eslintignore|\.prettierignore|\.gitignore)$/u.test(
				file,
			) &&
			file !== ".oxlintrc.json" &&
			file !== ".oxfmtrc.json" &&
			file !== ".gitignore"
		) {
			problems.push(`Unqualified lint/format composition: ${file}`);
		}
	}
	if (
		readFileSync(resolve(root, ".gitignore"), "utf8").replaceAll("\r\n", "\n") !==
		"node_modules/\n/dist/\n"
	) {
		problems.push(".gitignore: qualify changed formatter/linter ignore coverage");
	}
	return problems;
}
