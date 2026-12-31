import { mkdirSync, mkdtempDisposableSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext as NodeTestContext } from "node:test";
import { scopedSessionFiles, type ScopedSessionFile } from "../../src/session-files.ts";
import { encodedCwd } from "../../src/session-project-scope.ts";
import { fixtureTempRoot } from "../harness.ts";
import { branchContext, run, setup, toolText, type TestContext } from "../posthorse-helpers.ts";

const timestamp = "2026-01-01T00:00:00Z";

type JournalHeader = { readonly id: string; readonly cwd: string; readonly parentSession?: string };
type ToolSet = Awaited<ReturnType<typeof setup>>["tools"];
type ArchiveContext = TestContext & { readonly agentDir: string };
type Layout = {
	readonly root: string;
	readonly sessions: string;
	readonly cwd: string;
	readonly dir: string;
	readonly projectDir: (path: string) => string;
	readonly runs: string;
	readonly write: (
		file: string,
		id: string,
		options?: { cwd?: string; parentSession?: string; bom?: boolean },
	) => string;
};

export function historyRoot(t: NodeTestContext): string {
	const temp = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-history-"));
	t.after(() => temp.remove());
	return temp.path;
}

export function historyJournal(
	file: string,
	header: JournalHeader,
	entries: readonly Readonly<Record<string, unknown>>[] = [],
	mtime?: number,
	bom = false,
): string {
	mkdirSync(dirname(file), { recursive: true });
	const lines = [{ type: "session", version: 3, timestamp, ...header }, ...entries];
	writeFileSync(
		file,
		(bom ? "\uFEFF" : "") + lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
	);
	if (mtime !== undefined) {
		utimesSync(file, new Date(mtime), new Date(mtime));
	}
	return file;
}

export function historyUser(
	id: string,
	content: string,
	parentId: string | null = null,
): {
	type: "message";
	id: string;
	parentId: string | null;
	timestamp: string;
	message: { role: "user"; content: string };
} {
	return { type: "message", id, parentId, timestamp, message: { role: "user", content } };
}

export function historyLayout(t: NodeTestContext): Layout {
	const root = historyRoot(t);
	const sessions = join(root, "sessions");
	const cwd = join(root, "project");
	const projectDir = (path: string) => join(sessions, encodedCwd(path));
	const write = (
		file: string,
		id: string,
		options: { cwd?: string; parentSession?: string; bom?: boolean } = {},
	) =>
		historyJournal(
			file,
			{
				id,
				cwd: options.cwd ?? cwd,
				...(options.parentSession === undefined
					? {}
					: { parentSession: options.parentSession }),
			},
			[],
			undefined,
			options.bom,
		);
	return {
		root,
		sessions,
		cwd,
		dir: projectDir(cwd),
		projectDir,
		runs: join(sessions, "agent-runs"),
		write,
	};
}

export async function archiveHistory(root: string): Promise<{
	readonly tools: ToolSet;
	readonly context: TestContext;
	readonly select: (file: string, header: JournalHeader, cwd?: string) => ArchiveContext;
}> {
	const { tools, context } = await setup();
	const select = (file: string, header: JournalHeader, cwd = header.cwd) => {
		const branch = branchContext(context, {
			cwd,
			sessionFile: file,
			sessionDir: dirname(file),
		});
		return {
			...branch,
			agentDir: root,
			sessionManager: {
				...branch.sessionManager,
				getHeader: () => ({ type: "session" as const, version: 3, timestamp, ...header }),
				getSessionId: () => header.id,
			},
		};
	};
	return { tools, context, select };
}

export async function projectHits(
	tools: ToolSet,
	context: Parameters<typeof run>[3],
): Promise<string> {
	return toolText(
		await run(
			tools,
			"history",
			{ op: "search", query: "scope needle", all: true, limit: 20 },
			context,
		),
	);
}

export async function listHistoryScope(
	...args: Parameters<typeof scopedSessionFiles>
): Promise<ScopedSessionFile[]> {
	const found: ScopedSessionFile[] = [];
	for await (const item of scopedSessionFiles(...args)) {
		found.push(item);
	}
	return found;
}
