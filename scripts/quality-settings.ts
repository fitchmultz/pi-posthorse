import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { isRecord as objectValue } from "../src/contracts.ts";

type Configuration = Readonly<Record<string, unknown>>;

export { objectValue };

const MAX_BRACE_EXPANSIONS = 256;

const requiredScripts = {
	check: "tsc --noEmit && tsc -p roam/tsconfig.json --noEmit",
	typecheck: "npm run check",
	"check:assets": "node scripts/verify.ts check:python check:shell check:workflows",
	"check:python":
		"ruff check --no-cache . && ruff format --check --no-cache . && ty check --error-on-warning --output-format concise ARTIFACTS/controlled-comparison/harness/*.py",
	"check:shell": "shellcheck scripts/*.sh ARTIFACTS/controlled-comparison/harness/*.sh",
	"check:workflows": "node scripts/check-workflows.ts",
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

const LIFECYCLE_HOOKS = new Set([
	"preinstall",
	"install",
	"postinstall",
	"preuninstall",
	"uninstall",
	"postuninstall",
	"prepack",
	"pack",
	"postpack",
	"prepublish",
	"publish",
	"postpublish",
	"prepublishOnly",
	"prepare",
	"preprepare",
	"postprepare",
	"preversion",
	"version",
	"postversion",
	"dependencies",
	"prestart",
	"start",
	"poststart",
	"prerestart",
	"restart",
	"postrestart",
	"prestop",
	"stop",
	"poststop",
]);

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

const requiredPlugins = ["typescript", "unicorn", "oxc", "import", "promise", "node"] as const;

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
	"no-eval",
	"no-implied-eval",
	"no-new-func",
	"typescript/no-explicit-any",
	"typescript/no-floating-promises",
	"typescript/no-misused-promises",
	"typescript/no-non-null-assertion",
	"typescript/strict-boolean-expressions",
	"typescript/no-unsafe-type-assertion",
	"typescript/no-unsafe-argument",
	"typescript/no-unsafe-assignment",
	"typescript/no-unsafe-call",
	"typescript/no-unsafe-member-access",
	"typescript/no-unsafe-return",
	"typescript/consistent-type-imports",
	"typescript/no-deprecated",
	"import/no-cycle",
	"unicorn/prefer-node-protocol",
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

function ruleOptionObject(entry: unknown): Configuration | undefined {
	if (Array.isArray(entry) && objectValue(entry[1])) {
		return entry[1];
	}
	return undefined;
}

function isEmptyOrAbsentArray(value: unknown): boolean {
	return value === undefined || (Array.isArray(value) && value.length === 0);
}

function hasBoundedMax(entry: unknown, limit: number): boolean {
	const opt = ruleOptionObject(entry);
	return opt !== undefined && typeof opt.max === "number" && opt.max >= 1 && opt.max <= limit;
}

function hasStrictFloatingPromisesOptions(entry: unknown): boolean {
	const opt = ruleOptionObject(entry);
	return (
		opt !== undefined &&
		opt.ignoreVoid === false &&
		opt.ignoreIIFE === false &&
		opt.checkThenables !== false &&
		isEmptyOrAbsentArray(opt.allowForKnownSafeCalls) &&
		isEmptyOrAbsentArray(opt.allowForKnownSafePromises)
	);
}

function hasStrictBooleanOptions(entry: unknown): boolean {
	const opt = ruleOptionObject(entry);
	if (opt === undefined) {
		return false;
	}
	for (const key of [
		"allowAny",
		"allowString",
		"allowNumber",
		"allowNullableBoolean",
		"allowNullableString",
		"allowNullableNumber",
		"allowNullableEnum",
	] as const) {
		if (opt[key] !== false) {
			return false;
		}
	}
	return true;
}

function hasStrictEqeqeqOptions(entry: unknown): boolean {
	if (typeof entry === "string") {
		return true;
	}
	return Array.isArray(entry) && (entry.length === 1 || entry[1] === "always");
}

function hasValidRuleOptions(rule: string, entry: unknown): boolean {
	switch (rule) {
		case "complexity": {
			const opt = ruleOptionObject(entry);
			return (
				hasBoundedMax(entry, 15) &&
				(opt?.variant === undefined ||
					opt.variant === "modified" ||
					opt.variant === "classic")
			);
		}
		case "max-depth":
			return hasBoundedMax(entry, 4);
		case "max-params":
			return hasBoundedMax(entry, 7);
		case "max-lines":
			return hasBoundedMax(entry, 1000);
		case "eqeqeq":
			return hasStrictEqeqeqOptions(entry);
		case "typescript/no-floating-promises":
			return hasStrictFloatingPromisesOptions(entry);
		case "typescript/strict-boolean-expressions":
			return hasStrictBooleanOptions(entry);
		default:
			return true;
	}
}

export function expandSimpleBraces(
	pattern: string,
	limit = MAX_BRACE_EXPANSIONS,
): readonly string[] | undefined {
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
	const parts = pattern.slice(open + 1, close).split(",");
	if (parts.length > limit) {
		return undefined;
	}
	const results: string[] = [];
	for (const part of parts) {
		const remaining = limit - results.length;
		if (remaining <= 0) {
			return undefined;
		}
		const expanded = expandSimpleBraces(`${prefix}${part}${suffix}`, remaining);
		if (expanded === undefined || results.length + expanded.length > limit) {
			return undefined;
		}
		results.push(...expanded);
	}
	return results;
}

function expandAllPatterns(patterns: readonly string[]): readonly string[] | undefined {
	const expanded: string[] = [];
	for (const pattern of patterns) {
		const remaining = MAX_BRACE_EXPANSIONS - expanded.length;
		if (remaining <= 0) {
			return undefined;
		}
		const parts = expandSimpleBraces(pattern, remaining);
		if (parts === undefined || parts.length === 0) {
			return undefined;
		}
		expanded.push(...parts);
	}
	return expanded;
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
		if (severity === "allow" || severity === "warn" || !hasValidRuleOptions(rule, entry)) {
			return [`${prefix}.rules.${rule} must not weaken production source`];
		}
		return [];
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
	if (files.length > 0) {
		const expanded = expandAllPatterns(files);
		if (
			expanded !== undefined &&
			expanded.every(isPlainNonProductionGlob) &&
			!productionFiles.some((file) => expanded.some((flat) => posix.matchesGlob(file, flat)))
		) {
			return [];
		}
	}
	const prefix = `.oxlintrc.json:overrides[${index}]`;
	return [
		...overrideCategoriesProblems(override.categories, prefix),
		...overrideRulesProblems(override.rules, prefix),
	];
}

function pluginProblems(lint: Configuration): string[] {
	const plugins = Array.isArray(lint.plugins)
		? new Set(lint.plugins.filter((entry): entry is string => typeof entry === "string"))
		: new Set<string>();
	return requiredPlugins.flatMap((plugin) =>
		plugins.has(plugin) ? [] : [`.oxlintrc.json:plugins must enable ${plugin}`],
	);
}

function rootRuleProblems(rules: Configuration): string[] {
	const problems: string[] = [];
	for (const rule of requiredRules) {
		const entry = rules[rule];
		if (ruleSeverity(entry) !== "deny") {
			problems.push(`.oxlintrc.json:rules.${rule} must be error`);
		} else if (!hasValidRuleOptions(rule, entry)) {
			problems.push(`.oxlintrc.json:rules.${rule} options must not weaken production source`);
		}
	}
	return problems;
}

function lintGateProblems(lint: Configuration, inventory: readonly string[]): string[] {
	const options = objectValue(lint.options) ? lint.options : {};
	const categories = objectValue(lint.categories) ? lint.categories : {};
	const rules = objectValue(lint.rules) ? lint.rules : {};
	const overrides: readonly unknown[] = Array.isArray(lint.overrides) ? lint.overrides : [];
	const productionFiles = inventory.filter(
		(file) =>
			/\.[cm]?[jt]sx?$/iu.test(file) &&
			!file.startsWith("test/") &&
			!/\.d\.[cm]?ts$/iu.test(file),
	);
	return [
		...pluginProblems(lint),
		...Object.entries(requiredLintOptions).flatMap(([key, value]) =>
			options[key] === value
				? []
				: [`.oxlintrc.json:options.${key} must be ${String(value)}`],
		),
		...requiredCategories.flatMap((key) =>
			categories[key] === "deny" ? [] : [`.oxlintrc.json:categories.${key} must be error`],
		),
		...rootRuleProblems(rules),
		...overrides.flatMap((override, index) =>
			overrideProblems(override, index, productionFiles),
		),
	];
}

function isUnauthorizedLifecycleHook(name: string, scripts: Configuration): boolean {
	if (Object.hasOwn(requiredScripts, name)) {
		return false;
	}
	if (LIFECYCLE_HOOKS.has(name)) {
		return true;
	}
	if (name.startsWith("pre") && name.length > 3 && Object.hasOwn(scripts, name.slice(3))) {
		return true;
	}
	if (name.startsWith("post") && name.length > 4 && Object.hasOwn(scripts, name.slice(4))) {
		return true;
	}
	return /^(?:pre|post)(?:install|uninstall|pack|publish|prepare|version|verify|check|test|build|lint|format)/u.test(
		name,
	);
}

function commandProblems(root: string): readonly string[] {
	const scripts = readObject(resolve(root, "package.json")).scripts;
	if (!objectValue(scripts)) {
		return ["package.json:scripts must retain the required acceptance commands"];
	}
	const requiredProblems = Object.entries(requiredScripts).flatMap(([name, command]) =>
		scripts[name] === command
			? []
			: [`package.json:scripts.${name} must retain ${JSON.stringify(command)}`],
	);
	const lifecycleProblems = Object.keys(scripts)
		.toSorted()
		.filter((name) => isUnauthorizedLifecycleHook(name, scripts))
		.map((name) => `package.json:scripts.${name} is an unauthorized npm lifecycle hook`);
	return [...requiredProblems, ...lifecycleProblems];
}

function isPlainFormatterDocGlob(flat: string): boolean {
	return (
		!flat.includes("..") &&
		!flat.includes("{") &&
		!flat.includes("}") &&
		!flat.includes("!") &&
		/\.(?:md|ya?ml)$/iu.test(flat)
	);
}

function formatterOverrideProblems(
	oxfmt: Configuration,
	inventory: readonly string[],
): readonly string[] {
	if (oxfmt.overrides === undefined) {
		return [];
	}
	if (!Array.isArray(oxfmt.overrides)) {
		return [".oxfmtrc.json:overrides must be an array"];
	}
	const nonDocFiles = inventory.filter((file) => !/\.(?:md|ya?ml)$/iu.test(file));
	const problems: string[] = [];
	for (const [index, entry] of oxfmt.overrides.entries()) {
		if (!objectValue(entry) || !Array.isArray(entry.files) || entry.files.length === 0) {
			problems.push(`.oxfmtrc.json:overrides[${index}] must declare non-empty files`);
			continue;
		}
		const patterns = entry.files.filter((item): item is string => typeof item === "string");
		const expanded =
			patterns.length === entry.files.length ? expandAllPatterns(patterns) : undefined;
		const allApproved = expanded !== undefined && expanded.every(isPlainFormatterDocGlob);
		if (
			!allApproved ||
			nonDocFiles.some((file) => expanded.some((flat) => posix.matchesGlob(file, flat)))
		) {
			problems.push(
				`.oxfmtrc.json:overrides[${index}] must not override production source formatting`,
			);
		}
	}
	return problems;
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

const UNQUALIFIED_CONFIG_PATTERN =
	/(?:^|\/)(?:\.editorconfig|\.oxlintrc(?:\.[^/]+)?|oxlint\.config\.[^/]+|oxlint-suppressions\.json|\.oxfmtrc(?:\.[^/]+)?|oxfmt\.config\.[^/]+|\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+|\.eslintignore|\.prettierignore|\.gitignore)$/u;

/** Keep the root lookup and ignore scope explicit without duplicating native rule or style config. */
export function settingsProblems(
	root: string,
	inventory: readonly string[],
	lint: Configuration,
): readonly string[] {
	const oxfmt = readObject(resolve(root, ".oxfmtrc.json"));
	const problems = [
		...commandProblems(root),
		...lintGateProblems(lint, inventory),
		...formatterOverrideProblems(oxfmt, inventory),
		...shadowedInstructionProblems(inventory),
	];
	const ignores = oxfmt.ignorePatterns;
	if (ignores !== undefined && (!Array.isArray(ignores) || ignores.length > 0)) {
		problems.push(".oxfmtrc.json: qualify changed formatter ignore coverage");
	}
	for (const file of inventory) {
		if (
			UNQUALIFIED_CONFIG_PATTERN.test(file) &&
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
