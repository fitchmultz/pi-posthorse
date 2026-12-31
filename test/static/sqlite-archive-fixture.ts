import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { archiveDatabasePath } from "../../src/sqlite-archive.ts";

export const ARCHIVE_SCHEMA_VERSION = 3;
export const FUTURE_SCHEMA_VERSION = ARCHIVE_SCHEMA_VERSION + 1;

type LaunchScope = { dir: string; currentFile?: string | undefined };

type ArchiveProbe = { spawns: number; listings: number; discoveryOpens: number; result: unknown };

export function sqliteArchiveFixture(t: TestContext): {
	root: string;
	dir: string;
	sessions: string;
	database: string;
	search: (
		query: string,
		all?: boolean,
		launch?: LaunchScope,
	) => ReturnType<typeof historyMatches>;
	cold: (query: string, fork?: { dir: string; currentFile: string }) => ArchiveProbe;
	journal: (id: string, parentSession?: string) => string;
} {
	const temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-cache-"));
	t.after(() => temp.remove());
	const root = temp.path;
	const sessions = join(root, "sessions");
	const dir = join(sessions, "project");
	mkdirSync(dir, { recursive: true });
	const search = (query: string, all = true, launch: LaunchScope = { dir }) => {
		const scope = { ...launch, cwd: root };
		const source: HistorySource = {
			launchScope: scope,
			agentDir: () => root,
			projectScope: () => scope,
			projection: () => [],
			branch: () => [],
			entry: () => undefined,
		};
		return historyMatches(source, { op: "search", all, query }, undefined, (message) => {
			throw new Error(message);
		});
	};
	const database = archiveDatabasePath(root, sessions);
	const journal = (id: string, parentSession?: string) =>
		[
			JSON.stringify({ type: "session", version: 3, id, cwd: root, parentSession }),
			JSON.stringify({
				type: "message",
				id,
				parentId: null,
				message: { role: "user", content: `shared-marker ${id}` },
			}),
			"",
		].join("\n");
	const cold = (query: string, fork?: { dir: string; currentFile: string }) => {
		const probe = fileURLToPath(new URL("../archive-probe.ts", import.meta.url));
		const args = [probe, fork?.dir ?? dir, root, query];
		if (fork !== undefined) {
			args.push(fork.currentFile);
		}
		const text = execFileSync(process.execPath, args, {
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, PI_CODING_AGENT_DIR: root },
		});
		const output: unknown = JSON.parse(text);
		assert.ok(
			typeof output === "object" &&
				output !== null &&
				"spawns" in output &&
				typeof output.spawns === "number" &&
				"result" in output &&
				"discoveryOpens" in output &&
				typeof output.discoveryOpens === "number" &&
				"listings" in output &&
				typeof output.listings === "number",
		);
		return {
			spawns: output.spawns,
			result: output.result,
			discoveryOpens: output.discoveryOpens,
			listings: output.listings,
		};
	};
	return { root, dir, sessions, database, search, cold, journal };
}
