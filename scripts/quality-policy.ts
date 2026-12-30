import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { sourcePolicies } from "./quality-source.ts";
import { inspectSuppressions } from "./quality-directives.ts";
import { resolvedLint, settingsProblems, testProfileFiles } from "./quality-settings.ts";

/** Disposable policy probes also run outside Git. */
function filesystemInventory(root: string, dir = ""): string[] {
	return readdirSync(resolve(root, dir), { withFileTypes: true }).flatMap((entry) => {
		if (
			entry.name === ".git" ||
			entry.name === "node_modules" ||
			entry.name === ".ruff_cache" ||
			(dir === "" && entry.name === "dist")
		) {
			return [];
		}
		const file = dir === "" ? entry.name : `${dir}/${entry.name}`;
		return entry.isDirectory() ? filesystemInventory(root, file) : [file];
	});
}

function inventory(root: string): readonly string[] {
	const worktree = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
		cwd: root,
		encoding: "utf8",
	});
	if (worktree.status !== 0 || worktree.stdout.trim() !== "true") {
		return filesystemInventory(root);
	}
	return execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
		{ cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	)
		.split("\0")
		.filter((file) => file !== "" && existsSync(resolve(root, file)));
}

export function checkPolicy(root: string): readonly string[] {
	const lintConfig = resolvedLint(root);
	const testGlobs = testProfileFiles(lintConfig);
	const isTest = (file: string): boolean =>
		testGlobs.some((pattern) => posix.matchesGlob(file, pattern));
	const files = inventory(root).toSorted();
	const maintained = files.filter((file) => /\.[cm]?[jt]sx?$/u.test(file));
	const problems = [...settingsProblems(root, files, lintConfig)];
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

if (import.meta.main) {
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
