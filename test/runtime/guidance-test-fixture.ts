import type { PolicyContext } from "../../src/contracts.ts";
import type { EntryLike } from "../../src/core-contracts.ts";
import type { GuidanceRegistry } from "../../src/guidance.ts";

export type Recorded = { readonly type: string; readonly data: unknown };

function createSession(id = "session-1") {
	const entries: EntryLike[] = [];
	const append = (entry: EntryLike): void => {
		entries.push({ ...entry, parentId: entries.at(-1)?.id ?? null });
	};
	const ctx = {
		sessionManager: {
			getSessionId: () => id,
			getSessionFile: () => undefined,
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (entryId: string) => entries.find((entry) => entry.id === entryId),
			getBranch: () => entries,
			buildSessionProjection: () => ({ entries: [], messages: [] }),
		},
	};
	return { entries, append, ctx };
}

export const session: typeof createSession = createSession;

export function host(contextWindow: number, reserveTokens = 16_384): PolicyContext {
	return {
		getCompactionSettings: () => ({ enabled: true, reserveTokens }),
		getContextUsage: () => ({ tokens: 10_000, contextWindow, percent: 10 }),
		getSystemPrompt: () => "Synthetic guidance policy",
	};
}

export function piStub(
	recorded: Recorded[],
	journal: ReturnType<typeof session>,
): GuidanceRegistry {
	return {
		appendEntry(type: string, data: unknown) {
			recorded.push({ type, data });
			journal.append({
				type: "custom",
				id: `e${journal.entries.length + 1}`,
				customType: type,
				data,
			});
		},
		getAllTools: () => [],
		getActiveTools: (): string[] => [],
	};
}
