import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { posix } from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "./main-module.mjs";

const help = `Usage:
  node scripts/release-quality-scope.ts --event EVENT [--base SHA --head SHA] [--release-source SHA]

Compare a pull request against its merge base or a release's unversioned source against
its parent. Without a source revision the controls run, as they do for unknown paths.

Fast paths (the controls are skipped when every changed path matches one):
  product source and tests: src/**, test/**, index.ts, ui.ts (excluding test/quality/**,
    test/quality-support.ts, and release-control fixture files)
  documentation and policy: docs/**, ARTIFACTS/**, .github/readme/**, changelog.d/**,
    README.md, CHANGELOG.md, AGENTS.md, LICENSE, renovate.json, diagram.svg, diagram.png

Writes controls-required=true|false to GITHUB_OUTPUT when set and a decision summary to
GITHUB_STEP_SUMMARY when set.

Examples:
  node scripts/release-quality-scope.ts --event pull_request --base "$(git rev-parse origin/main)" --head "$(git rev-parse HEAD)"
  node scripts/release-quality-scope.ts --event push --head "$(git rev-parse HEAD)"

Exit codes: 0 = decision recorded; 1 = invalid input or Git failure.
  -h, --help  Show this help`;

const git = (root: string, ...args: readonly string[]) =>
	execFileSync("git", args, {
		encoding: "utf8",
		cwd: root,
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
	});

const matchesAny =
	(patterns: readonly string[]) =>
	(path: string): boolean =>
		patterns.some((pattern) => posix.matchesGlob(path, pattern));

const product = matchesAny(["src/**", "test/**", "index.ts", "ui.ts"]);
const controlsOwned = new Set([
	"src/core-contracts.ts",
	"src/contracts.ts",
	"src/boundary.ts",
	"test/pi-loader.ts",
	"test/static/boundary.test.ts",
	"test/quality-support.ts",
]);
// Keep quality machinery and disposable control fixtures on the controls path.
const fastPaths: ReadonlyArray<readonly [string, (path: string) => boolean]> = [
	[
		"product source and tests",
		(path) => !path.startsWith("test/quality/") && !controlsOwned.has(path) && product(path),
	],
	[
		"documentation and policy",
		matchesAny([
			"docs/**",
			"ARTIFACTS/**",
			".github/readme/**",
			"changelog.d/**",
			"README.md",
			"CHANGELOG.md",
			"AGENTS.md",
			"LICENSE",
			"renovate.json",
			"diagram.svg",
			"diagram.png",
		]),
	],
];

export interface ScopeValues {
	readonly event: string;
	readonly base?: string | undefined;
	readonly head?: string | undefined;
	readonly releaseSource?: string | undefined;
}

export interface ScopePlan {
	readonly controlsRequired: boolean;
	readonly reason: string;
	readonly files: readonly string[];
}

function commitSha(value: string | undefined): string {
	if (value === undefined || !/^[a-f0-9]{40}$/u.test(value)) {
		throw new Error("base and head must be full commit SHAs");
	}
	return value;
}

function resolveDiffRange(
	values: ScopeValues,
	root: string,
): { readonly before: string; readonly target: string } | ScopePlan {
	const head = commitSha(values.head);
	if (values.event === "pull_request") {
		const base = commitSha(values.base);
		return { before: git(root, "merge-base", base, head).trim(), target: head };
	}
	if (
		values.releaseSource !== undefined &&
		values.releaseSource !== "" &&
		values.releaseSource !== head
	) {
		const releaseSource = commitSha(values.releaseSource);
		const parent = git(root, "rev-parse", "--verify", `${head}^`).trim();
		try {
			git(root, "merge-base", "--is-ancestor", releaseSource, parent);
			const releaseBase = git(root, "rev-parse", "--verify", `${releaseSource}^`).trim();
			return { before: git(root, "merge-base", releaseBase, parent).trim(), target: parent };
		} catch {
			return {
				controlsRequired: true,
				reason: "Release source history cannot prove a fast-path scope.",
				files: [],
			};
		}
	}
	const base = git(root, "rev-parse", "--verify", `${head}^`).trim();
	return { before: git(root, "merge-base", base, head).trim(), target: head };
}

export function scopeReleaseQualityControls(
	values: ScopeValues,
	root: string = process.cwd(),
): ScopePlan {
	if (values.event !== "pull_request" && (values.head === undefined || values.head === "")) {
		return { controlsRequired: true, reason: "No source revision was supplied.", files: [] };
	}
	const range = resolveDiffRange(values, root);
	if ("controlsRequired" in range) {
		return range;
	}
	// NUL preserves unusual filenames; disabling rename detection retains deleted paths.
	const files = git(
		root,
		"diff",
		"--name-only",
		"-z",
		"--no-renames",
		range.before,
		range.target,
		"--",
	)
		.split("\0")
		.filter(Boolean);
	if (files.length === 0) {
		return {
			controlsRequired: true,
			reason: "No changed paths to prove a fast-path scope.",
			files,
		};
	}
	const unclassified = files.filter((path) => !fastPaths.some(([, matches]) => matches(path)));
	if (unclassified.length > 0) {
		const paths = unclassified.map((path) => JSON.stringify(path)).join(", ");
		return {
			controlsRequired: true,
			reason: `Default rule: these changed paths are on no fast path, so the controls are required: ${paths}.`,
			files,
		};
	}
	const applied = fastPaths.filter(([, matches]) => files.some(matches)).map(([name]) => name);
	return {
		controlsRequired: false,
		reason: `Every changed path is on a fast path: ${applied.join("; ")}.`,
		files,
	};
}

function writeWorkflowOutputs(plan: ScopePlan): void {
	const output = process.env.GITHUB_OUTPUT;
	if (output !== undefined && output !== "") {
		appendFileSync(output, `controls-required=${plan.controlsRequired}\n`);
	}
	const summary = process.env.GITHUB_STEP_SUMMARY;
	if (summary !== undefined && summary !== "") {
		appendFileSync(
			summary,
			`Release quality controls required: **${plan.controlsRequired}**. ${plan.reason}\n`,
		);
	}
}

if (isMainModule(import.meta.url)) {
	try {
		const { values } = parseArgs({
			options: {
				event: { type: "string" },
				base: { type: "string" },
				head: { type: "string" },
				"release-source": { type: "string" },
				help: { type: "boolean", short: "h" },
			},
		});
		if (values.help === true) {
			console.log(help);
		} else if (typeof values.event !== "string" || values.event.length === 0) {
			throw new Error("--event is required");
		} else {
			const plan = scopeReleaseQualityControls({
				event: values.event,
				base: values.base,
				head: values.head,
				releaseSource: values["release-source"],
			});
			writeWorkflowOutputs(plan);
			console.log(JSON.stringify(plan, null, 2));
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
