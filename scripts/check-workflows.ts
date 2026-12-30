import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { isMainModule } from "./main-module.mjs";

const VERSION_QUEUE_IGNORE = 'unexpected key "queue" for "concurrency" section';

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
	if (!existsSync(filePath)) {
		return false;
	}
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) {
			return false;
		}
		return platform === "win32" ? true : (stat.mode & 0o111) !== 0;
	} catch {
		return false;
	}
}

export function findExecutable(
	name: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const rawPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1];
	if (rawPath === undefined || rawPath === "") {
		return undefined;
	}
	const candidates = platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
	for (const entry of rawPath.split(delimiter)) {
		if (entry === "") {
			continue;
		}
		for (const candidate of candidates) {
			const full = join(entry, candidate);
			if (isExecutableFile(full, platform)) {
				return full;
			}
		}
	}
	return undefined;
}

export function listWorkflowFiles(root: string): readonly string[] {
	const dir = resolve(root, ".github/workflows");
	if (!existsSync(dir)) {
		return [];
	}
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && /\.ya?ml$/iu.test(entry.name))
		.map((entry) => `.github/workflows/${entry.name}`)
		.toSorted();
}

function runActionlint(
	actionlint: string,
	root: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
): boolean {
	try {
		execFileSync(actionlint, args, { cwd: root, stdio: "inherit", env });
		return true;
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"status" in error &&
			typeof error.status === "number" &&
			error.status !== 0
		) {
			return false;
		}
		throw error;
	}
}

export function checkWorkflows(
	root: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const shellcheck = findExecutable("shellcheck", env, platform);
	if (shellcheck === undefined) {
		throw new Error("check:workflows requires shellcheck on PATH.");
	}
	const actionlint = findExecutable("actionlint", env, platform);
	if (actionlint === undefined) {
		throw new Error("check:workflows requires actionlint on PATH.");
	}
	const files = listWorkflowFiles(root);
	if (files.length === 0) {
		throw new Error("check:workflows found no workflow files under .github/workflows/.");
	}
	const versionFiles = files.filter((file) => file === ".github/workflows/npm-version.yml");
	const otherFiles = files.filter((file) => file !== ".github/workflows/npm-version.yml");
	let ok = true;
	if (otherFiles.length > 0) {
		ok = runActionlint(actionlint, root, ["-shellcheck", shellcheck, ...otherFiles], env) && ok;
	}
	if (versionFiles.length > 0) {
		ok =
			runActionlint(
				actionlint,
				root,
				["-shellcheck", shellcheck, "-ignore", VERSION_QUEUE_IGNORE, ...versionFiles],
				env,
			) && ok;
	}
	return ok;
}

if (isMainModule(import.meta.url)) {
	const ok = checkWorkflows(resolve(process.argv[2] ?? "."));
	if (!ok) {
		process.exitCode = 1;
	}
}
