import {
	isRecord,
	safeJsonStringify,
	unknownArray,
	type MessageLike,
	type ProjectedEntry,
} from "./core-contracts.ts";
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
	readonly delivered?: ReadonlySet<string> | undefined;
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

const STANDARD_SYSTEM_KEYS = new Set([
	"role",
	"content",
	"sections",
	"toolsAdded",
	"toolsRemoved",
	"timestamp",
]);

function hasExtraSystemMetadata(message: SystemMessage): boolean {
	for (const key of Object.keys(message)) {
		if (!STANDARD_SYSTEM_KEYS.has(key) && Reflect.get(message, key) !== undefined) {
			return true;
		}
	}
	return false;
}

function hasSystemPatch(message: SystemMessage): boolean {
	return (
		message.content !== "" ||
		Object.keys(message.sections ?? {}).length > 0 ||
		(message.toolsAdded?.length ?? 0) > 0 ||
		(message.toolsRemoved?.length ?? 0) > 0 ||
		hasExtraSystemMetadata(message)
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
		plan.delivered?.has(text) === true ||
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
		if (!replaysGuidance(message.sections?.["posthorse"], plan)) {
			continue;
		}
		edited ??= messages.slice();
		const sections = { ...message.sections };
		delete sections["posthorse"];
		const patch = { ...message, sections };
		if (hasSystemPatch(patch)) {
			edited[index] = patch;
		} else {
			edited.splice(index, 1);
		}
	}
	return edited;
}

function normalizedArrayField(message: MessageLike, key: string): readonly unknown[] {
	return unknownArray(Reflect.get(message, key)) ?? [];
}
function nonPosthorseSections(message: MessageLike): readonly [string, unknown][] {
	if (!isRecord(message.sections)) {
		return [];
	}
	return Object.entries(message.sections)
		.filter(([key, value]) => key !== "posthorse" && value !== undefined)
		.sort(([left], [right]) => left.localeCompare(right));
}
function hasPosthorseSection(message: MessageLike): boolean {
	return isRecord(message.sections) && message.sections["posthorse"] !== undefined;
}
function sameSerialized(left: unknown, right: unknown): boolean {
	return left === right || safeJsonStringify(left) === safeJsonStringify(right);
}
function isPosthorseOnlySystem(
	message: MessageLike,
	nonPosthorseCount: number,
	toolsCount: number,
	hasProviderMetadata: boolean,
): boolean {
	return (
		hasPosthorseSection(message) &&
		(message.content === undefined || message.content === "") &&
		nonPosthorseCount === 0 &&
		toolsCount === 0 &&
		!hasProviderMetadata
	);
}
function sameSystemProviderMetadata(journal: MessageLike, candidate: ContextMessage): boolean {
	const journalBoundary: unknown = Reflect.get(journal, "providerSummaryBoundary");
	const journalSummary: unknown = Reflect.get(journal, "providerSummary");
	return (
		sameSerialized(
			journalBoundary ?? false,
			Reflect.get(candidate, "providerSummaryBoundary") ?? false,
		) &&
		sameSerialized(journalSummary ?? null, Reflect.get(candidate, "providerSummary") ?? null)
	);
}
function sameSystemMessage(journal: MessageLike, candidate: ContextMessage): boolean {
	if (candidate.role !== "system" || candidate.timestamp !== journal.timestamp) {
		return false;
	}
	const journalSections = nonPosthorseSections(journal);
	const journalToolsAdded = normalizedArrayField(journal, "toolsAdded");
	const journalToolsRemoved = normalizedArrayField(journal, "toolsRemoved");
	if (
		!sameSerialized(journal.content ?? "", candidate.content ?? "") ||
		!sameSerialized(journalSections, nonPosthorseSections(candidate)) ||
		!sameSerialized(journalToolsAdded, normalizedArrayField(candidate, "toolsAdded")) ||
		!sameSerialized(journalToolsRemoved, normalizedArrayField(candidate, "toolsRemoved")) ||
		!sameSystemProviderMetadata(journal, candidate)
	) {
		return false;
	}
	const hasProviderMetadata =
		Reflect.get(journal, "providerSummaryBoundary") !== undefined ||
		Reflect.get(journal, "providerSummary") !== undefined;
	const toolsCount = journalToolsAdded.length + journalToolsRemoved.length;
	return (
		!isPosthorseOnlySystem(journal, journalSections.length, toolsCount, hasProviderMetadata) ||
		hasPosthorseSection(candidate)
	);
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
				? sameSystemMessage(journal, candidate)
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
	const head = messages.findIndex((message) => message.role === "system");
	const held = messagesHeldByProviderSummary(messages);
	const heldFloor =
		held > 0 && messages[held]?.role === "compactionSummary"
			? Math.min(messages.length, held + 1)
			: held;
	const minInsertAt = Math.max(head >= 0 ? head + 1 : 0, heldFloor);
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
			insertions.push({ at: Math.max(minInsertAt, cursor), text: carried });
			carriedInserted = true;
			continue;
		}
		const updateText =
			item.sourceEntry.id === undefined ? undefined : updateById.get(item.sourceEntry.id);
		if (updateText !== undefined) {
			insertions.push({ at: Math.max(minInsertAt, cursor), text: updateText });
		}
	}
	const resolved =
		carried !== undefined && !carriedInserted
			? [
					{ at: minInsertAt, text: carried },
					...insertions.map((item) => ({
						at: Math.max(minInsertAt, item.at),
						text: item.text,
					})),
				]
			: insertions;
	return appendUnanchoredCurrent(resolved, minInsertAt, messages.length, plan.current);
}
function appendUnanchoredCurrent(
	insertions: readonly GuidanceInsertion[],
	minInsertAt: number,
	messageCount: number,
	current: string,
): GuidanceInsertion[] {
	if (insertions.length === 0 || insertions.at(-1)?.text === current) {
		return [...insertions];
	}
	return [...insertions, { at: Math.max(minInsertAt, messageCount), text: current }];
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
