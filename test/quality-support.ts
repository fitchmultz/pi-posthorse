import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { objectValue, readObject } from "../scripts/quality-settings.ts";
import { parseDocument } from "yaml";

export const repository = resolve(import.meta.dirname, "..");
export interface CliResult {
	readonly status: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stdout: string;
	readonly stderr: string;
}
export interface FixtureOptions {
	readonly files: Readonly<Record<string, string>>;
	readonly compiler?: Readonly<Record<string, unknown>>;
}

export function fixture(options: FixtureOptions): {
	readonly root: string;
	readonly dispose: () => void;
} {
	const root = mkdtempSync(join(tmpdir(), "posthorse-quality-"));
	try {
		mkdirSync(join(root, "node_modules"));
		for (const name of [
			".bin",
			"@types",
			"@tsrs",
			"@earendil-works",
			"oxlint",
			"typescript",
			"typebox",
			"tsrs",
		]) {
			symlinkSync(
				join(repository, "node_modules", name),
				join(root, "node_modules", name),
				"junction",
			);
		}
		writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
		writeFileSync(join(root, ".gitignore"), "node_modules/\n/dist/\n");
		const compiler = readObject(join(repository, "tsconfig.json"));
		assert.ok(objectValue(compiler.compilerOptions));
		writeFileSync(
			join(root, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: { ...compiler.compilerOptions, ...options.compiler },
				include: [
					"**/*.ts",
					"**/*.tsx",
					"**/*.mts",
					"**/*.cts",
					"**/*.js",
					"**/*.jsx",
					"**/*.mjs",
					"**/*.cjs",
				],
			}),
		);
		for (const [file, text] of Object.entries(options.files)) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), text);
		}
		return {
			root,
			dispose: () => {
				rmSync(root, { recursive: true, force: true });
			},
		};
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
}

/** Run a CLI without blocking other probes; spawn failures reject. */
export function runCli(command: string, args: readonly string[], cwd: string): Promise<CliResult> {
	return new Promise((resolveResult, reject) => {
		const child = spawn(command, args, { cwd, timeout: 30_000 });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (status, signal) => {
			resolveResult({ status, signal, stdout, stderr });
		});
	});
}

export function changeConfiguration(
	root: string,
	file: string,
	path: readonly (string | number)[],
	value: unknown,
): void {
	const document = parseDocument(readFileSync(join(root, file), "utf8"));
	document.setIn(path, value);
	writeFileSync(
		join(root, file),
		file.endsWith(".json") ? JSON.stringify(document.toJS()) : document.toString(),
	);
}
