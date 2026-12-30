import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isRecord } from "../src/core-contracts.ts";

type Configuration = Readonly<Record<string, unknown>>;

export function readObject(path: string): Configuration {
	return parseObject(readFileSync(path, "utf8"), path);
}

function parseObject(text: string, source: string): Configuration {
	const value: unknown = JSON.parse(text);
	if (!isRecord(value)) {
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
			{ cwd: root, encoding: "utf8" },
		),
		"oxlint --print-config",
	);
}

export function testProfileFiles(lint: Configuration): readonly string[] {
	const overrides: readonly unknown[] = Array.isArray(lint["overrides"]) ? lint["overrides"] : [];
	for (const override of overrides) {
		if (!isRecord(override) || !Array.isArray(override["files"])) {
			continue;
		}
		const files = override["files"].filter((file): file is string => typeof file === "string");
		if (files.some((file) => file === "test/**" || file.startsWith("**/*.test."))) {
			return files;
		}
	}
	throw new Error("Expected an Oxlint test override for test/** or **/*.test.*");
}

const requiredLintOptions = {
	typeAware: true,
	typeCheck: false,
	denyWarnings: true,
	// --print-config normalizes the config file's "error" severity to "deny".
	reportUnusedDisableDirectives: "deny",
	respectEslintDisableDirectives: false,
} as const;

function lintGateProblems(lint: Configuration): readonly string[] {
	const options = isRecord(lint["options"]) ? lint["options"] : {};
	const categories = isRecord(lint["categories"]) ? lint["categories"] : {};
	return [
		...Object.entries(requiredLintOptions).flatMap(([key, value]) =>
			options[key] === value
				? []
				: [`.oxlintrc.json:options.${key} must be ${String(value)}`],
		),
		...["correctness", "suspicious", "perf"].flatMap((key) =>
			categories[key] === "deny" ? [] : [`.oxlintrc.json:categories.${key} must be error`],
		),
	];
}

const sharedGates = [
	"check:size",
	"check:waivers",
	"quality:policy",
	"quality:config",
	"lint:oxlint",
	"format:check",
];

function commandProblems(root: string): readonly string[] {
	const scripts = readObject(resolve(root, "package.json"))["scripts"];
	if (!isRecord(scripts)) {
		return ["package.json:scripts must retain the required acceptance commands"];
	}
	return Object.entries({
		verify: [...sharedGates, "check", "test", "build"],
		"check:static": [...sharedGates, "test:static"],
	}).flatMap(([name, requiredGates]) => {
		const command = scripts[name];
		// Check the arguments actually passed to the repository's gate runner, not the full script.
		const gates =
			typeof command === "string"
				? [
						...command.matchAll(
							/(?:^|&&\s*)node\s+scripts\/verify\.ts\s+([^;&|\n]+)/gu,
						),
					].flatMap((match) => match[1]?.trim().split(/\s+/u) ?? [])
				: [];
		const missing = requiredGates.filter((gate) => !gates.includes(gate));
		return missing.length === 0
			? []
			: [`package.json:scripts.${name} must invoke ${missing.join(", ")}`];
	});
}

/** Keep repository-owned settings and composition checks independent of native rule/style config. */
export function settingsProblems(
	root: string,
	inventory: readonly string[],
	lint: Configuration,
): readonly string[] {
	const fileSet = new Set(inventory);
	const problems = [...lintGateProblems(lint), ...commandProblems(root)];
	const ignorePatterns = readObject(resolve(root, ".oxfmtrc.json"))["ignorePatterns"];
	if (Array.isArray(ignorePatterns) && ignorePatterns.length > 0) {
		problems.push(".oxfmtrc.json:ignorePatterns must be empty");
	}
	for (const file of inventory) {
		if (
			/(?:^|\/)(?:oxlint-suppressions\.json|ox(?:lint|fmt)\.config\.[^/]+)$/u.test(file) ||
			/\/\.ox(?:lint|fmt)rc(?:\.\w+)?$/u.test(file) ||
			/^(?:\.ox(?:lint|fmt)rc\.jsonc|\.(?:prettier|eslint)ignore)$/u.test(file)
		) {
			problems.push(`Unqualified lint/format composition: ${file}`);
		}
		if (file === "CLAUDE.md" || file.endsWith("/CLAUDE.md")) {
			const sibling = `${file.slice(0, -"CLAUDE.md".length)}AGENTS.md`;
			if (fileSet.has(sibling)) {
				problems.push(`Shadowed instruction file alongside ${sibling}: ${file}`);
			}
		}
	}
	return problems;
}
