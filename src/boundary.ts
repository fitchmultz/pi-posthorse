import {
	AUTO_HANDOFF_PREFIX,
	POSTHORSE_COMPACTION,
	isRecord,
	presentText,
	type EntryLike,
	type ProjectedEntry,
} from "./core-contracts.ts";

export type BoundaryKind = "native" | "automatic" | "rollover" | "explicit" | "posthorse";
/** Everything the app derives from one persisted context boundary, decided in one place. */
export type Boundary = {
	readonly kind: BoundaryKind;
	/** Counts as a Posthorse window: labels, reminder windows, and note provenance. */
	readonly window: boolean;
	/** An automatic recovery record that walks through earlier windows continue past. */
	readonly chainsAncestry: boolean;
	/** Starts a new guidance epoch; a provider summary block keeps the previous one. */
	readonly freshGuidance: boolean;
};

/** An automatic recovery record opens with this prefix; an earlier window's walk may continue past it. */
function automaticHandoff(entry: EntryLike): boolean {
	return entry.summary?.trim().startsWith(AUTO_HANDOFF_PREFIX) === true;
}
export function hasProviderSummaryBlock(value: unknown): boolean {
	return isRecord(value) && isRecord(value["block"]);
}
/**
 * A compaction with a provider summary block carries forward the previous window's leading system
 * message unchanged, so its guidance section must stay locked to that earlier epoch too.
 */
function providerSummaryBlock(entry: EntryLike): boolean {
	return entry.type === "compaction" && hasProviderSummaryBlock(entry.providerSummary);
}
function compactionKind(details: Readonly<Record<string, unknown>>): BoundaryKind {
	if (details["reason"] === "threshold" || details["reason"] === "overflow") {
		return "automatic";
	}
	return details["reason"] === "explicit" || details["reason"] === "rollover"
		? details["reason"]
		: "posthorse";
}
export function classifyBoundary(entry?: EntryLike): Boundary | undefined {
	if (entry?.type !== "compaction") {
		return undefined;
	}
	const details = isRecord(entry.details) ? entry.details : undefined;
	const freshGuidance = !providerSummaryBlock(entry);
	if (details?.["posthorse"] !== POSTHORSE_COMPACTION) {
		return { kind: "native", window: false, chainsAncestry: false, freshGuidance };
	}
	const kind = compactionKind(details);
	return {
		kind,
		window: true,
		chainsAncestry: (kind === "automatic" || kind === "rollover") && automaticHandoff(entry),
		freshGuidance,
	};
}
export function isWindow(entry: EntryLike): boolean {
	return classifyBoundary(entry)?.window === true;
}
export function startsFreshGuidanceEpoch(entry: EntryLike): boolean {
	return classifyBoundary(entry)?.freshGuidance === true;
}
export function chainsAncestry(entry?: EntryLike): boolean {
	return classifyBoundary(entry)?.chainsAncestry === true;
}
function isCompletedVisibleAssistantTurn(entry: EntryLike): boolean {
	return (
		(entry.type === undefined || entry.type === "message") &&
		entry.message?.role === "assistant" &&
		entry.message.stopReason !== "error" &&
		entry.message.stopReason !== "aborted" &&
		entry.message.excludeFromContext !== true
	);
}
/** Count journaled assistant turns without counting the previous rollover's replayed tail. */
export function rapidAutomaticRollover(entries: readonly EntryLike[]): boolean {
	let turns = 0;
	// Last context_edit per target wins; scanning backward sees the winning edit first.
	const editedTargets = new Map<string, boolean>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry === undefined) {
			continue;
		}
		const kind = classifyBoundary(entry)?.kind;
		if (kind !== undefined) {
			return kind === "automatic";
		}
		if (entry.type === "context_edit") {
			const targetId = presentText(entry.targetId);
			if (targetId !== undefined && !editedTargets.has(targetId)) {
				editedTargets.set(
					targetId,
					entry.replacement === null || entry.replacement === undefined,
				);
			}
			continue;
		}
		const omitted = entry.id !== undefined && editedTargets.get(entry.id) === true;
		if (!omitted && isCompletedVisibleAssistantTurn(entry) && ++turns === 20) {
			return false;
		}
	}
	return false;
}
/** The boundary already applied to a projection: a compaction with a visible tail. -1 when none. */
export function activeBoundaryIndex(projected: readonly ProjectedEntry[]): number {
	return projected.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
}
function keptIndexBefore(
	entries: readonly EntryLike[],
	end: number,
	firstKeptId: string,
	indexById: ReadonlyMap<string, number> | undefined,
): number {
	if (indexById !== undefined) {
		const indexed = indexById.get(firstKeptId);
		return indexed !== undefined && indexed < end ? indexed : -1;
	}
	return entries.findIndex(
		(candidate, candidateIndex) => candidateIndex < end && candidate.id === firstKeptId,
	);
}
/** First active branch entry in `entries.slice(0, end)`, using an optional id index for multi-window walks. */
export function contextStartBefore(
	entries: readonly EntryLike[],
	end: number,
	indexById?: ReadonlyMap<string, number>,
): {
	readonly start: number;
	readonly boundaryIndex: number;
	readonly boundary?: EntryLike;
} {
	for (let index = end - 1; index >= 0; index--) {
		const boundary = entries[index];
		if (boundary === undefined || classifyBoundary(boundary) === undefined) {
			continue;
		}
		const firstKeptId = presentText(boundary.firstKeptEntryId);
		const kept =
			firstKeptId === undefined
				? -1
				: keptIndexBefore(entries, index, firstKeptId, indexById);
		return { start: kept >= 0 ? kept : index + 1, boundaryIndex: index, boundary };
	}
	return { start: 0, boundaryIndex: -1 };
}
/** First active branch entry, including tails retained by Pi's own /compact. */
export function contextStart(entries: readonly EntryLike[]): {
	start: number;
	boundary?: EntryLike;
} {
	const { start, boundary } = contextStartBefore(entries, entries.length);
	return boundary === undefined ? { start } : { start, boundary };
}
