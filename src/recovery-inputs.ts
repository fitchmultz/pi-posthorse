import {
	isRecord,
	MAX_RECOVERY_RECORD_CHARS,
	presentText,
	unknownArray,
	type EntryLike,
	type ProjectedEntry,
} from "./contracts.ts";
import { chainsAncestry, contextStartBefore } from "./boundary.ts";
import { type contextEdits, delegationPatch } from "./history-entries.ts";
import { ownerAnswers } from "./owner-answers.ts";
import { pageEnd } from "./message-text.ts";
import { supersededCoordinationMap, type Supersession } from "./recovery-coordination.ts";
import { isChildReport, trackChildReport, type ChildReport } from "./recovery-reports.ts";
import {
	formatRecord,
	previewCost,
	recordHeader,
	recoveryRecord,
	type RecoveryRecord,
} from "./recovery-records.ts";

/** One input's room as a share of the whole record: 4,000 of the 20,000 characters a record may have. */
const RECORD_SHARE = 5;
/** Dedicated budget for pinning the chain's initial user mission once it rolls out of the 4 KB buffer. */
const MAX_ROOT_MISSION_CHARS = 1_000;

const REVISION =
	/\b(?:correction|actually|instead|scratch\s+that|never\s*mind|cancel|drop|stop|override|change|switch|re-?read)\b/iu;
const CONSTRAINT =
	/\b(?:don['’]t|do\s+not|must\s+not|never|only|keep|wait|hold|constraints?|policy|exceptions?)\b/iu;
const PRESERVE = /\bleave\b[^.!?\n]*\b(?:alone|unchanged)\b/iu;

function isCorrectionText(text: string): boolean {
	return REVISION.test(text) || CONSTRAINT.test(text) || PRESERVE.test(text);
}
function isPriority(record: RecoveryRecord, lookup: BranchLookup): boolean {
	return (
		record.kind === "owner" &&
		(lookup.answers.has(record.id) || isCorrectionText(record.ownerText ?? record.text))
	);
}
function recordAllowance(maxChars: number): number {
	return Math.min(MAX_RECOVERY_RECORD_CHARS, Math.floor(maxChars / RECORD_SHARE));
}

type BranchLookup = {
	readonly reports: ReadonlyMap<string, ChildReport>;
	readonly edits: ReturnType<typeof contextEdits>;
	readonly answers: ReadonlyMap<string, string>;
	readonly delegated: ReadonlySet<string>;
	readonly omittedIds: ReadonlySet<string | undefined>;
	readonly indexById: ReadonlyMap<string, number>;
};
function createBranchLookup(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: {
		readonly sessionId?: string | undefined;
		readonly retained: ReadonlySet<string>;
		readonly edits: ReturnType<typeof contextEdits>;
	},
): Omit<BranchLookup, "answers"> {
	const omittedIds = new Set(
		projected
			.filter(({ messages }) => messages.length === 0)
			.map(({ sourceEntry }) => sourceEntry.id),
	);
	const { edits } = options;
	const reports = new Map<string, ChildReport>();
	const scope = { sessionId: options.sessionId, retained: options.retained, edits, omittedIds };
	const delegated = new Set<string>();
	const indexById = new Map<string, number>();
	let inDelegation = false;
	for (const [index, entry] of entries.entries()) {
		const id = presentText(entry.id);
		inDelegation = delegationPatch(entry) ?? inDelegation;
		if (id === undefined || indexById.has(id)) {
			continue;
		}
		indexById.set(id, index);
		trackChildReport(reports, entry, scope);
		if (inDelegation && entry.message?.role === "user") {
			// projectedSlice substitutes an edit's id, but authorship belongs to the original input.
			delegated.add(edits.get(id)?.id ?? id);
		}
	}
	return { edits, delegated, omittedIds, indexById, reports };
}

function formatModelRef(
	provider: string | undefined,
	model: string | undefined,
): string | undefined {
	const modelId = presentText(model);
	if (modelId === undefined) {
		return undefined;
	}
	const providerId = presentText(provider);
	return providerId === undefined ? modelId : `${providerId}/${modelId}`;
}
function entryModelFrom(entry: EntryLike):
	| {
			readonly kind: "change" | "assistant";
			readonly ref: string;
	  }
	| undefined {
	if (entry.type === "model_change") {
		const ref = formatModelRef(entry.provider, entry.modelId);
		return ref === undefined ? undefined : { kind: "change", ref };
	}
	if (entry.type === "message" && entry.message?.role === "assistant") {
		const ref = formatModelRef(entry.message.provider, entry.message.model);
		return ref === undefined ? undefined : { kind: "assistant", ref };
	}
	return undefined;
}
function backfillPendingModels(
	models: Map<string, string>,
	pendingLeading: readonly string[],
	ref: string,
): void {
	for (const pendingId of pendingLeading) {
		models.set(pendingId, ref);
	}
}
function resolvedEntryModel(
	entry: EntryLike,
	models: ReadonlyMap<string, string>,
	active: string | undefined,
): string | undefined {
	if (entry.type === "context_edit" && entry.targetId !== undefined) {
		return models.get(entry.targetId) ?? active;
	}
	return active;
}
/** Map each branch entry id to the model active when it was recorded. */
function entryModels(entries: readonly EntryLike[]): ReadonlyMap<string, string> {
	const models = new Map<string, string>();
	const pendingLeading: string[] = [];
	let active: string | undefined;
	for (const entry of entries) {
		const observed = entryModelFrom(entry);
		if (observed !== undefined) {
			if (observed.kind === "assistant" && active === undefined) {
				backfillPendingModels(models, pendingLeading, observed.ref);
			}
			pendingLeading.length = 0;
			active = observed.ref;
		}
		const id = presentText(entry.id);
		if (id === undefined) {
			continue;
		}
		const resolved = resolvedEntryModel(entry, models, active);
		if (resolved !== undefined) {
			models.set(id, resolved);
		} else {
			pendingLeading.push(id);
		}
	}
	return models;
}
function carriedAgeTag(compactionsAgo: number, model: string | undefined): string {
	const age =
		compactionsAgo === 1 ? "from 1 compaction ago" : `from ${compactionsAgo} compactions ago`;
	return model === undefined
		? `${age} — verify if still current`
		: `${age}, while on ${model} — verify if still current`;
}
function carriedLabel(label: string, compactionsAgo: number, model: string | undefined): string {
	return `${label}; carried from an earlier window, possibly already handled; not current progress (${carriedAgeTag(compactionsAgo, model)})`;
}
function rootMissionLabel(
	label: string,
	compactionsAgo: number,
	model: string | undefined,
): string {
	return `session root mission (${label}; ${carriedAgeTag(compactionsAgo, model)})`;
}

function projectedSlice(
	slice: readonly EntryLike[],
	lookup: BranchLookup,
	retained: ReadonlySet<string> = new Set(),
): EntryLike[] {
	return slice.flatMap((entry) => {
		const id = entry.id ?? "";
		// Custom receipts project no messages, even inside a retained tail. The recovery
		// record is the only place their answers can reach the model.
		if (entry.type !== "custom" && (retained.has(id) || lookup.omittedIds.has(id))) {
			return [];
		}
		const edit = lookup.edits.get(id);
		if (edit?.replacement === undefined) {
			return [entry];
		}
		if (edit.replacement === null) {
			return [];
		}
		if (entry.type === "message") {
			return [
				{
					...entry,
					id: edit.id,
					message: { ...entry.message, content: edit.replacement.content },
				},
			];
		}
		if (entry.type === "custom_message") {
			return [{ ...entry, id: edit.id, content: edit.replacement.content }];
		}
		return [entry];
	});
}
function inputRecords(
	entries: readonly EntryLike[],
	lookup: BranchLookup,
	superseded?: ReadonlyMap<string, Supersession>,
): RecoveryRecord[] {
	return entries.flatMap((entry) => {
		if (isChildReport(entry)) {
			return [];
		}
		const record = recoveryRecord(entry, {
			delegated: lookup.delegated.has(entry.id ?? ""),
			answer: lookup.answers.get(entry.id ?? ""),
			supersededBy: entry.id === undefined ? undefined : superseded?.get(entry.id),
		});
		return record === undefined ? [] : [record];
	});
}
function isRequest(record: RecoveryRecord): boolean {
	return record.label === "owner input" || record.kind === "delegated";
}
function anchors(records: readonly RecoveryRecord[]): {
	fixed: RecoveryRecord[];
	others: RecoveryRecord[];
} {
	// Origin changes the label, not the number of anchors competing for the recovery budget.
	const firstRequest =
		records.find(isRequest) ?? records.find((record) => record.supersededBy === undefined);
	const latestDirective = records.findLast((record) => record.kind !== "coordination");
	const latestOverall = records.findLast((record) => record.supersededBy === undefined);
	const selected = new Set([firstRequest, latestDirective, latestOverall]);
	return {
		fixed: records.filter((record) => selected.has(record)),
		others: records.filter((record) => !selected.has(record)),
	};
}
function hasVisibleText(content: unknown): boolean {
	if (typeof content === "string") {
		return content !== "";
	}
	return (
		unknownArray(content)?.some(
			(part) =>
				isRecord(part) && part.type === "text" && presentText(part.text) !== undefined,
		) === true
	);
}
function conversational(entry: EntryLike): boolean {
	if (entry.type === "message") {
		return entry.message?.role !== "system";
	}
	return entry.type === "custom_message" || entry.type === "branch_summary";
}
function ownerReplyId(
	entry: EntryLike,
	lookup: BranchLookup,
	replies: ReadonlySet<string>,
): string | undefined {
	if (entry.message?.role !== "user" || entry.id === undefined) {
		return undefined;
	}
	const id = lookup.edits.get(entry.id)?.id ?? entry.id;
	if (lookup.delegated.has(id) || !(replies.has(id) || replies.has(entry.id))) {
		return undefined;
	}
	return id;
}
/** Only selected direct replies and replies straddling the tail cut need pointers. */
function replyLinks(
	entries: readonly EntryLike[],
	lookup: BranchLookup,
	selected: readonly RecoveryRecord[],
	options: { readonly retained: ReadonlySet<string>; readonly chainStart: number },
): string[] {
	const replies = new Set(
		selected.filter((record) => record.quote === undefined).map(({ id }) => id),
	);
	const links: string[] = [];
	let previous: EntryLike | undefined;
	for (let i = options.chainStart; i < entries.length; i++) {
		const entry = entries[i];
		if (entry === undefined || !conversational(entry)) {
			continue;
		}
		const before = previous;
		previous = entry;
		const id = ownerReplyId(entry, lookup, replies);
		if (before !== undefined && id !== undefined) {
			const [assistant] = projectedSlice([before], lookup, options.retained);
			const link = assistantLink(id, assistant);
			if (link !== undefined) {
				links.push(link);
			}
		}
	}
	return links.reverse();
}
function assistantLink(id: string, before: EntryLike | undefined): string | undefined {
	const message = before?.message;
	if (
		before?.id === undefined ||
		message?.role !== "assistant" ||
		message.stopReason !== "stop"
	) {
		return undefined;
	}
	return hasVisibleText(message.content)
		? `Assistant context only (not owner input) before ${id}: history read id ${before.id}`
		: undefined;
}
function windowDirectives(
	entries: readonly EntryLike[],
	bounds: { readonly start: number; readonly end: number },
	lookup: BranchLookup,
): RecoveryRecord[] {
	const restored = projectedSlice(entries.slice(bounds.start, bounds.end), lookup);
	return inputRecords(restored, lookup).filter((record) => record.kind !== "coordination");
}
type EarlierWindow = {
	readonly closedBy: EntryLike;
	readonly start: number;
	readonly end: number;
	readonly openedBy: EntryLike | undefined;
	readonly compactionsAgo: number;
};
/** Walk automatic boundaries once without copying journal prefixes, returning window bounds and chain start. */
function earlierWindowSlices(
	entries: readonly EntryLike[],
	indexById: ReadonlyMap<string, number>,
): {
	readonly currentStart: number;
	readonly currentBoundary: EntryLike | undefined;
	readonly chainStart: number;
	readonly windows: readonly EarlierWindow[];
} {
	const current = contextStartBefore(entries, entries.length, indexById);
	const windows: EarlierWindow[] = [];
	let window = current;
	while (window.boundary !== undefined && chainsAncestry(window.boundary)) {
		const closedBy = window.boundary;
		const end = window.boundaryIndex;
		window = contextStartBefore(entries, end, indexById);
		windows.push({
			closedBy,
			start: window.start,
			end,
			openedBy: window.boundary,
			compactionsAgo: windows.length + 1,
		});
	}
	return {
		currentStart: current.start,
		currentBoundary: current.boundary,
		chainStart: window.start,
		windows,
	};
}
type CarryContext = {
	readonly compactionsAgo: number;
	readonly models: ReadonlyMap<string, string>;
	readonly seen: Set<string>;
};
function carriedRecord(directive: RecoveryRecord, context: CarryContext): RecoveryRecord {
	return {
		...directive,
		label: carriedLabel(
			directive.label,
			context.compactionsAgo,
			context.models.get(directive.id),
		),
	};
}
/** A window's owner and delegated inputs that still fit the room, taken newest first and returned oldest first. */
function newestThatFit(
	directives: readonly RecoveryRecord[],
	room: number,
	context: CarryContext,
): { readonly records: readonly RecoveryRecord[]; readonly used: number } {
	const records: RecoveryRecord[] = [];
	let used = 0;
	for (const directive of directives.toReversed()) {
		if (used >= room) {
			break;
		}
		if (context.seen.has(directive.id)) {
			continue;
		}
		const record = carriedRecord(directive, context);
		context.seen.add(directive.id);
		records.unshift(record);
		used += recordHeader(record).length + 1 + record.text.length;
	}
	return { records, used };
}
function findRootMission(
	windows: readonly EarlierWindow[],
	directivesAt: (index: number) => readonly RecoveryRecord[],
	models: ReadonlyMap<string, string>,
	seen: ReadonlySet<string>,
): RecoveryRecord | undefined {
	for (let index = windows.length - 1; index >= 0; index--) {
		const window = windows[index];
		const directives = directivesAt(index);
		const root = directives.find(isRequest) ?? directives[0];
		if (root === undefined || window === undefined) {
			continue;
		}
		if (seen.has(root.id)) {
			return undefined;
		}
		return {
			...root,
			label: rootMissionLabel(root.label, window.compactionsAgo, models.get(root.id)),
			maxChars: MAX_ROOT_MISSION_CHARS,
		};
	}
	return undefined;
}
/**
 * Earlier windows give a record the most recent directives, newest first, until they fill the
 * room of one input. Directive text the current window already holds counts against that room, so a
 * short follow-up keeps the task before it and a long new request stands alone. When the chain's
 * initial user mission rolls out of that buffer, a dedicated 1,000-char slot keeps it anchored
 * until an explicit reset starts a new chain.
 */
function recoveryAncestry(
	entries: readonly EntryLike[],
	lookup: BranchLookup,
	options: {
		readonly current: readonly RecoveryRecord[];
		readonly currentBoundary: EntryLike | undefined;
		readonly windows: readonly EarlierWindow[];
		readonly retained: ReadonlySet<string>;
		readonly maxChars: number;
	},
): {
	readonly checkpoint?: EntryLike | undefined;
	readonly carried: readonly RecoveryRecord[];
	readonly rootMission: RecoveryRecord | undefined;
	readonly earlierPriority: () => Iterable<RecoveryRecord>;
	readonly skipped: readonly string[];
} {
	const held = options.current
		.filter((record) => record.kind !== "coordination")
		.reduce((chars, record) => chars + record.text.length, 0);
	let room = recordAllowance(options.maxChars) - held;
	const seen = new Set([...options.current.map((record) => record.id), ...options.retained]);
	const { windows } = options;
	const models = windows.length > 0 ? entryModels(entries) : new Map<string, string>();
	const directiveCache = new Map<number, readonly RecoveryRecord[]>();
	const directivesAt = (index: number): readonly RecoveryRecord[] => {
		const cached = directiveCache.get(index);
		if (cached !== undefined) {
			return cached;
		}
		const window = windows[index];
		const directives = window === undefined ? [] : windowDirectives(entries, window, lookup);
		directiveCache.set(index, directives);
		return directives;
	};
	const carried: RecoveryRecord[] = [];
	const skipped: EntryLike[] = [];
	let directiveWindowFound = false;
	let reached = options.currentBoundary;
	for (const [index, window] of windows.entries()) {
		if (directiveWindowFound && room <= 0) {
			break;
		}
		if (!directiveWindowFound) {
			skipped.push(window.closedBy);
		}
		const directives = directivesAt(index);
		directiveWindowFound ||= directives.length > 0;
		const fit = newestThatFit(directives, room, {
			compactionsAgo: window.compactionsAgo,
			models,
			seen,
		});
		carried.unshift(...fit.records);
		room -= fit.used;
		reached = window.openedBy;
	}
	const rootMission = findRootMission(windows, directivesAt, models, seen);
	if (rootMission !== undefined) {
		seen.add(rootMission.id);
	}
	// The ordinary carry allowance can run out before the first window. Keep walking
	// for decisions, reusing the projections already consulted for carry and the root.
	function* earlierPriority(): Generator<RecoveryRecord> {
		for (const [index, window] of windows.entries()) {
			for (const directive of directivesAt(index).toReversed()) {
				if (!seen.has(directive.id) && isPriority(directive, lookup)) {
					yield carriedRecord(directive, {
						compactionsAgo: window.compactionsAgo,
						models,
						seen,
					});
				}
			}
		}
	}
	return {
		checkpoint: chainsAncestry(reached) ? undefined : reached,
		carried,
		rootMission,
		earlierPriority,
		skipped: skipped.map((boundary) => boundary.id ?? "unknown"),
	};
}
/** Each promoted block pays for its own separator. Never promote a header without text. */
function promote(candidates: Iterable<RecoveryRecord>, room: number) {
	const priority = new Map<string, string>();
	const records: RecoveryRecord[] = [];
	let used = 0;
	if (room <= 0) {
		return { priority, records, used };
	}
	for (const record of candidates) {
		if (priority.has(record.id)) {
			continue;
		}
		const text = formatRecord(record, room - used - 2);
		if (text.length <= recordHeader(record).length + 1) {
			break;
		}
		priority.set(record.id, text);
		records.push(record);
		used += text.length + 2;
		if (used >= room) {
			break;
		}
	}
	return { priority, records, used };
}
/** An edit replaces the original input in place, even when journaled much later. */
function branchOrder(entries: readonly EntryLike[], lookup: BranchLookup) {
	const position = (record: RecoveryRecord) => {
		const index = lookup.indexById.get(record.id) ?? entries.length;
		const entry = entries[index];
		return entry?.type === "context_edit"
			? (lookup.indexById.get(entry.targetId ?? "") ?? index)
			: index;
	};
	return (a: RecoveryRecord, b: RecoveryRecord) => position(a) - position(b);
}
export type SelectedInputs = {
	readonly selected: readonly RecoveryRecord[];
	readonly priority: ReadonlyMap<string, string>;
	readonly reserved: ReadonlyMap<RecoveryRecord, number>;
	readonly used: number;
	readonly others: readonly RecoveryRecord[];
	readonly links: readonly string[];
};
/**
 * Entries use native branch order. First/latest task anchors depend on that order, not timestamps.
 * Returns the inputs quoted in full (oldest first), those only listed, and where ancestry ended.
 */
export function recoveryInputs(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: {
		readonly sessionId?: string | undefined;
		readonly ownerQuestionRegistered: boolean;
		readonly retained: ReadonlySet<string>;
		readonly maxChars: number;
		readonly edits: ReturnType<typeof contextEdits>;
	},
): {
	readonly reports: ReadonlyMap<string, ChildReport>;
	readonly directiveCost: number;
	readonly directiveReserve: number;
	readonly checkpoint: EntryLike | undefined;
	readonly skipped: readonly string[];
	readonly chainStart: number;
	readonly select: (available: number, optionalLimit?: number) => SelectedInputs;
} {
	const { ownerQuestionRegistered, retained, maxChars } = options;
	const branch = createBranchLookup(entries, projected, options);
	const { currentStart, currentBoundary, chainStart, windows } = earlierWindowSlices(
		entries,
		branch.indexById,
	);
	const lookup: BranchLookup = {
		...branch,
		answers: ownerQuestionRegistered
			? ownerAnswers(entries, projected, { chainStart, currentStart, edits: branch.edits })
			: new Map(),
	};
	const currentSlice = entries.slice(currentStart);
	const superseded = supersededCoordinationMap(entries, projected, {
		retained,
		currentWindow: currentSlice,
		edits: branch.edits,
	});
	const discarded = inputRecords(
		projectedSlice(currentSlice, lookup, retained),
		lookup,
		superseded,
	);
	const kept = inputRecords(
		projectedSlice(
			currentSlice.filter((entry) => entry.type !== "custom" && retained.has(entry.id ?? "")),
			lookup,
		),
		lookup,
	);
	const { carried, rootMission, checkpoint, skipped, earlierPriority } = recoveryAncestry(
		entries,
		lookup,
		{
			current: [...discarded, ...kept],
			currentBoundary,
			windows,
			retained,
			maxChars,
		},
	);
	const { fixed, others } = anchors(discarded);
	const directives = fixed.filter((record) => record.kind !== "coordination");
	const directiveCost = directives.reduce((cost, record) => cost + previewCost(record), 0);
	function* candidates(): Generator<RecoveryRecord> {
		for (const record of others.toReversed()) {
			if (isPriority(record, lookup)) {
				yield record;
			}
		}
		yield* earlierPriority();
	}
	// Keep current instructions and corrections ahead of coordination and older windows.
	function select(available: number, optionalLimit = available) {
		let used = 0;
		const reserved = new Map<RecoveryRecord, number>();
		for (const record of directives.toReversed()) {
			const cost = Math.min(previewCost(record), available - used);
			if (cost < 2 + recordHeader(record).length + 1 + pageEnd(record.text, 0, 1)) {
				break;
			}
			reserved.set(record, cost - 2);
			used += cost;
		}
		const promoted = promote(
			candidates(),
			Math.min(recordAllowance(maxChars), optionalLimit - directiveCost),
		);
		used += promoted.used;
		if (optionalLimit >= directiveCost) {
			const coordination = fixed.filter((record) => record.kind === "coordination");
			const older = carried.toReversed();
			if (rootMission !== undefined) {
				older.unshift(rootMission);
			}
			for (const record of [...coordination, ...older]) {
				const cost = previewCost(record);
				if (used + cost <= optionalLimit) {
					reserved.set(record, cost - 2);
					used += cost;
				}
			}
		}
		const selected = [...reserved.keys(), ...promoted.records];
		selected.sort(branchOrder(entries, lookup));
		const links = replyLinks(entries, lookup, [...selected, ...kept], { retained, chainStart });
		const included = new Set(selected);
		return {
			selected,
			priority: promoted.priority,
			reserved,
			used,
			links,
			others: discarded.filter((record) => !included.has(record)),
		};
	}
	return {
		directiveCost,
		directiveReserve: directiveCost + recordAllowance(maxChars),
		checkpoint,
		skipped,
		chainStart,
		select,
		reports: branch.reports,
	};
}
