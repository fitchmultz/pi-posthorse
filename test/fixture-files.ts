import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

interface FixtureSession {
	readonly getSessionFile: () => string | undefined;
	readonly getHeader: () => unknown;
	readonly getEntries: () => readonly unknown[];
}

function canonicalRoot(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return resolve(root);
	}
}

function isFileExistsError(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function fixtureEvidence(root: string): string | undefined {
	const evidence = process.env["PI_COMPAT_EVIDENCE_DIR"];
	if (evidence === undefined || evidence === "") {
		return undefined;
	}
	const canonical = canonicalRoot(root);
	const digest = hash("sha256", canonical, "hex").slice(0, 12);
	const base = basename(canonical);
	const label = base === "" ? "root" : base;
	const dir = join(evidence, `${label}-${digest}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function copyExclusive(dir: string, source: string, phase: string): void {
	const name = basename(source);
	for (let attempt = 1; ; attempt += 1) {
		const target = join(
			dir,
			attempt === 1 ? `${phase}-${name}` : `${phase}-${attempt}-${name}`,
		);
		try {
			copyFileSync(source, target, constants.COPYFILE_EXCL);
			return;
		} catch (error) {
			if (!isFileExistsError(error)) {
				throw error;
			}
		}
	}
}

function writeExclusive(dir: string, phase: string, suffix: string, content: string): void {
	for (let attempt = 1; ; attempt += 1) {
		const target = join(
			dir,
			attempt === 1 ? `${phase}${suffix}` : `${phase}-${attempt}${suffix}`,
		);
		try {
			writeFileSync(target, content, { flag: "wx" });
			return;
		} catch (error) {
			if (!isFileExistsError(error)) {
				throw error;
			}
		}
	}
}

export function retainFile(root: string, file: string, phase: string): void {
	const dir = fixtureEvidence(root);
	if (dir !== undefined) {
		copyExclusive(dir, file, phase);
	}
}

export function retainSession(root: string, session: FixtureSession, phase: string): void {
	const dir = fixtureEvidence(root);
	if (dir === undefined) {
		return;
	}
	const file = session.getSessionFile();
	if (file !== undefined && existsSync(file)) {
		copyExclusive(dir, file, phase);
		return;
	}
	writeExclusive(
		dir,
		phase,
		".native-session.snapshot.json",
		JSON.stringify({
			kind: "native session snapshot (no on-disk journal)",
			persistence: file === undefined ? "in-memory" : "journal not yet on disk",
			sessionFile: file ?? null,
			header: session.getHeader(),
			entries: session.getEntries(),
		}) + "\n",
	);
}

export function gitFixtureEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const isolated: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		// Strip inherited Git config/repo/hook overrides while preserving relocatable Git exec paths.
		if (key.startsWith("GIT_") && key !== "GIT_EXEC_PATH") {
			continue;
		}
		isolated[key] = value;
	}
	return {
		...isolated,
		// Git for Windows explicitly supports "/dev/null" and rejects Node's "\\.\nul".
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Posthorse fixture",
		GIT_AUTHOR_EMAIL: "posthorse@example.invalid",
		GIT_COMMITTER_NAME: "Posthorse fixture",
		GIT_COMMITTER_EMAIL: "posthorse@example.invalid",
		GIT_TERMINAL_PROMPT: "0",
	};
}

export function runFixtureGit(
	args: readonly string[],
	options: { readonly cwd?: string } = {},
): void {
	execFileSync("git", ["-c", "commit.gpgSign=false", ...args], {
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		env: gitFixtureEnv(),
		stdio: "ignore",
	});
}
