import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { EntryLike } from "../../src/core-contracts.ts";
import { registerHistory } from "../../src/history.ts";
import { PageReservations } from "../../src/paging.ts";
import { executeFixtureTool, loadFixture } from "../harness.ts";

type HistoryTool = (
	params: Readonly<Record<string, unknown>>,
	signal?: AbortSignal,
) => ReturnType<typeof executeFixtureTool>;

export async function historyAt(
	dir: string,
	branch: readonly EntryLike[] | SessionManager = [],
	sdk?: unknown,
): Promise<HistoryTool> {
	const { extension } = await loadFixture((pi) => {
		registerHistory(
			pi,
			() => ({
				getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
				getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
				getSystemPrompt: () => "Synthetic archive test",
			}),
			new PageReservations(() => 0),
			sdk,
		);
	});
	const context = {
		cwd: dir,
		sessionManager:
			branch instanceof SessionManager
				? branch
				: {
						getHeader: () => null,
						getSessionDir: () => dir,
						getCustomSessionDir: () => dir,
						getAgentDir: () => join(dir, "agent"),
						getSessionFile: () => join(dir, "synthetic.jsonl"),
						getBranch: () => branch,
						getLeafId: () => branch.at(-1)?.id ?? null,
						getEntry: (id: string) => branch.find((entry) => entry.id === id),
						buildSessionProjection: () => ({ entries: [] }),
					},
	};
	return async (
		params: Readonly<Record<string, unknown>>,
		signal = new AbortController().signal,
	) =>
		executeFixtureTool(extension, "history", params, context, {
			id: "archive-test",
			signal,
		});
}
export function text(result: {
	readonly content: readonly { readonly type: string; readonly text?: string }[];
}): string {
	return result.content.map((part) => part.text ?? "").join("\n");
}
export function header(dir: string): string {
	return (
		JSON.stringify({
			type: "session",
			version: 3,
			id: "synthetic",
			timestamp: "2026-10-24T00:00:00Z",
			cwd: dir,
		}) + "\n"
	);
}
export function message(id: string, content: unknown, parentId: string | null = null): string {
	return JSON.stringify({ type: "message", id, parentId, message: { role: "user", content } });
}
