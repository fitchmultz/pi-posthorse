import type { MessageLike, ProjectedEntry } from "./contracts.ts";
import type { ProjectionCache, SessionContext } from "./epoch-cache.ts";
import { sessionProjection, type BorrowedMessage } from "./host.ts";
import { messagesHeldByProviderSummary } from "./provider-summary.ts";
import { projectedMessageMatcher, type ProjectedMessageMatcher } from "./retained-tail.ts";

export type GuidanceUpdate = {
	readonly entryId: string | undefined;
	readonly text: string;
};
export type GuidancePlan = {
	readonly anchorId: string | undefined;
	readonly firstPostAnchorId: string | undefined;
	readonly leading: string;
	readonly current: string;
	readonly updates: readonly GuidanceUpdate[];
};
type GuidanceInsertion = {
	readonly at: number;
	readonly text: string;
};
export type GuidancePlacement = {
	readonly leading: string;
	readonly insertions: readonly GuidanceInsertion[];
};

type SystemMessage = Extract<BorrowedMessage, { role: "system" }>;
type ContextMessage = MessageLike & { readonly role: string };

const GUIDANCE_PREFIX = "<posthorse>\n";
const GUIDANCE_SUFFIX = "\n</posthorse>";

export function wrapGuidanceSection(text: string): string {
	return `${GUIDANCE_PREFIX}${text}${GUIDANCE_SUFFIX}`;
}
export function unwrapGuidanceSection(section: string): string {
	return section.startsWith(GUIDANCE_PREFIX) && section.endsWith(GUIDANCE_SUFFIX)
		? section.slice(GUIDANCE_PREFIX.length, -GUIDANCE_SUFFIX.length)
		: section;
}
export function guidanceUpdateMessage(text: string): {
	readonly role: "system";
	readonly content: string;
	readonly sections: Record<string, string>;
	readonly timestamp: number;
} {
	return {
		role: "system",
		content: "",
		sections: { posthorse: wrapGuidanceSection(text) },
		timestamp: 0,
	};
}

function hasSystemPatch(message: SystemMessage): boolean {
	return (
		message.content !== "" ||
		Object.keys(message.sections ?? {}).length > 0 ||
		(message.toolsAdded?.length ?? 0) > 0 ||
		(message.toolsRemoved?.length ?? 0) > 0
	);
}

function replaysGuidance(posthorse: string | null | undefined, plan: GuidancePlan): boolean {
	if (typeof posthorse !== "string") {
		return false;
	}
	const text = unwrapGuidanceSection(posthorse);
	return (
		text === plan.leading ||
		text === plan.current ||
		plan.updates.some((update) => update.text === text)
	);
}

/** Keep Pi's saved section seed in the journal, but replay it at Posthorse's window anchors. */
export function pruneReplayedGuidancePatches(
	messages: readonly BorrowedMessage[],
	leading: SystemMessage,
	plan: GuidancePlan,
): BorrowedMessage[] | undefined {
	let edited: BorrowedMessage[] | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "system" || message === leading) {
			continue;
		}
		if (!replaysGuidance(message.sections?.posthorse, plan)) {
			continue;
		}
		edited ??= messages.slice();
		const sections = { ...message.sections };
		delete sections.posthorse;
		const patch = { ...message, sections };
		if (hasSystemPatch(patch)) {
			edited[index] = patch;
		} else {
			edited.splice(index, 1);
		}
	}
	return edited;
}

function findProjectedMessage(
	messages: readonly ContextMessage[],
	from: number,
	journal: MessageLike,
	matches: ProjectedMessageMatcher,
): number {
	for (let index = from; index < messages.length; index++) {
		const candidate = messages[index];
		if (candidate === undefined) {
			continue;
		}
		if (
			journal.role === "system"
				? candidate.role === "system" && candidate.timestamp === journal.timestamp
				: matches(journal, candidate)
		) {
			return index;
		}
	}
	return -1;
}
function advanceCursor(
	messages: readonly ContextMessage[],
	cursor: number,
	projectedMessages: readonly MessageLike[],
	matches: ProjectedMessageMatcher,
): number {
	let next = cursor;
	for (const msg of projectedMessages) {
		const found = findProjectedMessage(messages, next, msg, matches);
		if (found >= 0) {
			next = found + 1;
		}
	}
	return next;
}
function buildUpdateMap(updates: readonly GuidanceUpdate[]): Map<string, string> {
	const byId = new Map<string, string>();
	for (const update of updates) {
		if (update.entryId !== undefined) {
			byId.set(update.entryId, update.text);
		}
	}
	return byId;
}
function isCompactionSummaryEntry(item: ProjectedEntry): boolean {
	return (
		item.sourceEntry.type === "compaction" &&
		item.messages.some((message) => message.role === "compactionSummary")
	);
}
function carriedSummarizedGuidance(
	projection: readonly ProjectedEntry[],
	plan: GuidancePlan,
	updateById: ReadonlyMap<string, string>,
	summaryEntryIndex: number,
): string | undefined {
	const projectedIds = new Set(
		projection.flatMap((item) =>
			typeof item.sourceEntry.id === "string" && item.sourceEntry.id !== ""
				? [item.sourceEntry.id]
				: [],
		),
	);
	let carried: string | undefined;
	for (const update of plan.updates) {
		if (update.entryId !== undefined && projectedIds.has(update.entryId)) {
			break;
		}
		carried = update.text;
	}
	if (carried === undefined || carried === plan.leading) {
		return undefined;
	}
	if (summaryEntryIndex >= 0) {
		const supersededInTail = projection
			.slice(0, summaryEntryIndex)
			.some(
				(item) => item.sourceEntry.id !== undefined && updateById.has(item.sourceEntry.id),
			);
		if (supersededInTail) {
			return undefined;
		}
	}
	return carried;
}
function projectionWindowStart(
	messages: readonly ContextMessage[],
	projection: readonly ProjectedEntry[],
	plan: GuidancePlan,
): { readonly entryIndex: number; readonly cursor: number } {
	if (
		plan.anchorId === undefined ||
		projection[0]?.sourceEntry.id !== plan.anchorId ||
		messagesHeldByProviderSummary(messages) > 0
	) {
		return { entryIndex: 0, cursor: 0 };
	}
	const summaryIndex = messages.findLastIndex((message) => message.role === "compactionSummary");
	const entryIndex =
		plan.firstPostAnchorId === undefined
			? projection.length
			: projection.findIndex((item) => item.sourceEntry.id === plan.firstPostAnchorId);
	if (summaryIndex < 0 || entryIndex < 0) {
		return { entryIndex: 0, cursor: 0 };
	}
	return { entryIndex, cursor: summaryIndex + 1 };
}
function collectUpdateInsertions(
	messages: readonly ContextMessage[],
	projection: readonly ProjectedEntry[],
	plan: GuidancePlan,
): GuidanceInsertion[] {
	const updateById = buildUpdateMap(plan.updates);
	const held = messagesHeldByProviderSummary(messages);
	const summaryEntryIndex = projection.findLastIndex(isCompactionSummaryEntry);
	const carried =
		held > 0
			? carriedSummarizedGuidance(projection, plan, updateById, summaryEntryIndex)
			: undefined;
	const start = projectionWindowStart(messages, projection, plan);
	const matches = projectedMessageMatcher(() => projection.flatMap((item) => item.messages));
	const insertions: GuidanceInsertion[] = [];
	let cursor = start.cursor;
	let carriedInserted = false;
	for (let index = start.entryIndex; index < projection.length; index++) {
		const item = projection[index];
		if (item === undefined) {
			continue;
		}
		cursor = advanceCursor(messages, cursor, item.messages, matches);
		if (carried !== undefined && index === summaryEntryIndex) {
			insertions.push({ at: cursor, text: carried });
			carriedInserted = true;
			continue;
		}
		const updateText =
			item.sourceEntry.id === undefined ? undefined : updateById.get(item.sourceEntry.id);
		if (updateText !== undefined) {
			insertions.push({ at: cursor, text: updateText });
		}
	}
	if (carried !== undefined && !carriedInserted) {
		const first = insertions[0];
		const at = first === undefined ? held : Math.min(held, first.at);
		insertions.unshift({ at, text: carried });
	}
	return insertions;
}
/**
 * Computes the immutable leading guidance text and anchored mid-conversation section updates.
 * Anchor each update to its projected journal entry. If it has no projected anchor, append once
 * an assistant reply locks the prefix.
 */
export function resolveGuidancePlacement(
	messages: readonly BorrowedMessage[],
	ctx: SessionContext,
	plan: GuidancePlan,
	projectionCache?: ProjectionCache,
): GuidancePlacement {
	if (plan.updates.length === 0 && plan.leading === plan.current) {
		return { leading: plan.leading, insertions: [] };
	}
	const projection =
		projectionCache === undefined
			? sessionProjection(ctx.sessionManager)
			: projectionCache.read(ctx).entries;
	if (projection.length > 0) {
		const insertions = collectUpdateInsertions(messages, projection, plan);
		if (insertions.length > 0) {
			return { leading: plan.leading, insertions };
		}
	}
	if (plan.current === plan.leading) {
		return { leading: plan.leading, insertions: [] };
	}
	if (messages.some((message) => message.role === "assistant")) {
		return {
			leading: plan.leading,
			insertions: [{ at: messages.length, text: plan.current }],
		};
	}
	return { leading: plan.current, insertions: [] };
}
