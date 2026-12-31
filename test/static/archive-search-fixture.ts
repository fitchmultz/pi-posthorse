import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
	EntryLike,
	HistoryHit,
	MessageLike,
	ProjectedEntry,
} from "../../src/core-contracts.ts";
import { historyHit } from "../../src/history-entries.ts";
import { historyMatches, type HistorySource } from "../../src/history-search.ts";
import { sessionWindowEntries } from "../../src/session-files.ts";

export function archiveSearchFixture(t: TestContext): {
	dir: string;
	file: string;
	write: (lines: readonly unknown[]) => void;
	search: (
		query: string,
		cursor?: string,
		active?: readonly ProjectedEntry[],
		limit?: number,
	) => ReturnType<typeof historyMatches>;
} {
	const temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-offsets-"));
	t.after(() => temp.remove());
	const dir = temp.path;
	const file = join(dir, "archive.jsonl");
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id: "archive",
		cwd: dir,
		timestamp: "2026-01-01T00:00:00Z",
	});
	const write = (lines: readonly unknown[]) =>
		writeFileSync(file, [header, ...lines.map((line) => JSON.stringify(line))].join("\r\n"));
	const scope = { dir, cwd: dir, currentFile: file };
	const search = (
		query: string,
		cursor?: string,
		active: readonly ProjectedEntry[] = [],
		limit = 1,
	) => {
		const source: HistorySource = {
			launchScope: scope,
			agentDir: () => dir,
			projectScope: () => scope,
			projection: () => active,
			branch: () => [],
			entry: () => undefined,
		};
		return historyMatches(
			source,
			{
				op: "search",
				all: true,
				query,
				...(cursor === undefined ? {} : { cursor }),
				limit,
			},
			undefined,
			(message) => {
				throw new Error(message);
			},
		);
	};
	return { dir, write, file, search };
}
export function user(
	id: string,
	parentId: string | null,
	content: unknown,
): EntryLike & { message: MessageLike } {
	return { type: "message", id, parentId, message: { role: "user", content } };
}
export function echo(id: string, parentId: string, content: string): EntryLike {
	return {
		type: "message",
		id,
		parentId,
		message: { role: "toolResult", toolName: "history", toolCallId: id, content },
	};
}
export async function fullScan(
	file: string,
	query: string,
	matcher?: Parameters<typeof sessionWindowEntries>[3],
): Promise<HistoryHit[]> {
	const hits: HistoryHit[] = [];
	for await (const item of sessionWindowEntries(file, undefined, undefined, matcher)) {
		const hit = historyHit(item, query.toLowerCase(), { source: "archive.jsonl" });
		if (hit !== undefined) {
			hits.push(hit);
		}
	}
	return hits.reverse().sort((a, b) => a.priority - b.priority);
}
