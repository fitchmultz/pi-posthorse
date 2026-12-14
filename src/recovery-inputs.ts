import {
	OWNER_QUESTION_TOOL,
	presentText,
	type EntryLike,
	type ProjectedEntry,
} from "./contracts.ts";
import { chainsAncestry, classifyBoundary } from "./boundary.ts";
import { contextEdits } from "./history-entries.ts";
import { toolCalls } from "./message-text.ts";
import { supersededCoordinationMap, type Supersession } from "./recovery-coordination.ts";
import {
	formatRecord,
	MAX_RECOVERY_RECORD_CHARS,
	recoveryRecord,
	type RecoveryRecord,
} from "./recovery-records.ts";

/** One input's room as a share of the whole record: 4,000 of the 20,000 characters a record may have. */
const RECORD_SHARE = 5;
/** Dedicated budget for pinning the chain's initial user mission once it rolls out of the 4 KB buffer. */
const MAX_ROOT_MISSION_CHARS = 1_000;

type BranchLookup = {
	readonly edits: ReturnType<typeof contextEdits>;
	readonly omittedIds: ReadonlySet<string | undefined>;
	readonly indexById: ReadonlyMap<string, number>;
};

function createBranchLookup(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
): BranchLookup {
	const omittedIds = new Set(
		projected
			.filter(({ messages }) => messages.length === 0)
			.map(({ sourceEntry }) => sourceEntry.id),
	);
	return { edits: contextEdits(entries), omittedIds, indexById: indexEntriesById(entries) };
}

function windowBoundsBefore(
	entries: readonly EntryLike[],
	end: number,
	indexById: ReadonlyMap<string, number>,
): { readonly start: number; readonly boundaryIndex: number; readonly boundary?: EntryLike } {
	for (let index = end - 1; index >= 0; index--) {
		const boundary = entries[index];
		if (boundary === undefined || classifyBoundary(boundary) === undefined) {
			continue;
		}
		const firstKeptId =
			boundary.type === "compaction" ? presentText(boundary.firstKeptEntryId) : undefined;
		const kept = firstKeptId === undefined ? undefined : indexById.get(firstKeptId);
		const start = kept !== undefined && kept < end ? kept : index + 1;
		return { start, boundaryIndex: index, boundary };
	}
	return { start: 0, boundaryIndex: -1 };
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
		if (retained.has(id) || lookup.omittedIds.has(id)) {
			return [];
		}
		const edit = lookup.edits.get(id);
		if (edit?.replacement === null) {
			return [];
		}
		if (edit?.replacement === undefined) {
			return [entry];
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
function ownerRecords(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	ownerQuestionRegistered: boolean,
	superseded?: ReadonlyMap<string, Supersession>,
): RecoveryRecord[] {
	const calls = new Map(
		projected.flatMap(({ messages }) =>
			messages.flatMap((message) =>
				message.role === "assistant"
					? toolCalls(message.content).map((call) => [call.id, call] as const)
					: [],
			),
		),
	);
	return entries.flatMap((entry) => {
		const call = calls.get(entry.message?.toolCallId);
		const record = recoveryRecord(
			entry,
			ownerQuestionRegistered &&
				call?.name === OWNER_QUESTION_TOOL &&
				call.namespace === undefined,
			entry.id === undefined ? undefined : superseded?.get(entry.id),
		);
		return record === undefined ? [] : [record];
	});
}
function anchors(records: readonly RecoveryRecord[]): {
	fixed: RecoveryRecord[];
	others: RecoveryRecord[];
} {
	const firstOwner =
		records.find((record) => record.label === "owner input") ??
		records.find((record) => record.supersededBy === undefined) ??
		records[0];
	const latestOwner = records.findLast((record) => record.kind === "owner");
	const latestOverall = records.findLast((record) => record.supersededBy === undefined);
	const selected = new Set([firstOwner, latestOwner, latestOverall]);
	return {
		fixed: records.filter((record) => selected.has(record)),
		others: records.filter((record) => !selected.has(record)),
	};
}
function indexEntriesById(entries: readonly EntryLike[]): ReadonlyMap<string, number> {
	const indexById = new Map<string, number>();
	for (const [index, entry] of entries.entries()) {
		if (entry.id !== undefined && entry.id !== "" && !indexById.has(entry.id)) {
			indexById.set(entry.id, index);
		}
	}
	return indexById;
}
export function automaticChainStart(entries: readonly EntryLike[]): number {
	const indexById = indexEntriesById(entries);
	let window = windowBoundsBefore(entries, entries.length, indexById);
	while (chainsAncestry(window.boundary) && window.boundaryIndex >= 0) {
		window = windowBoundsBefore(entries, window.boundaryIndex, indexById);
	}
	return window.start;
}
function windowOwners(
	entries: readonly EntryLike[],
	bounds: { readonly start: number; readonly end: number },
	lookup: BranchLookup,
	ownerQuestionRegistered: boolean,
): RecoveryRecord[] {
	const restored = projectedSlice(entries.slice(bounds.start, bounds.end), lookup);
	const historical = restored.map((sourceEntry) => ({
		sourceEntry,
		messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
	}));
	return ownerRecords(restored, historical, ownerQuestionRegistered).filter(
		(record) => record.kind === "owner",
	);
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
	const current = windowBoundsBefore(entries, entries.length, indexById);
	const windows: EarlierWindow[] = [];
	let window = current;
	while (window.boundary !== undefined && chainsAncestry(window.boundary)) {
		const closedBy = window.boundary;
		const end = window.boundaryIndex;
		window = windowBoundsBefore(entries, end, indexById);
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
/** A window's owner inputs that still fit the room, taken newest first and returned oldest first. */
function newestThatFit(
	owners: readonly RecoveryRecord[],
	room: number,
	context: CarryContext,
): { readonly records: readonly RecoveryRecord[]; readonly used: number } {
	const records: RecoveryRecord[] = [];
	let used = 0;
	for (const owner of owners.toReversed()) {
		if (used >= room) {
			break;
		}
		if (context.seen.has(owner.id)) {
			continue;
		}
		const record: RecoveryRecord = {
			...owner,
			label: carriedLabel(owner.label, context.compactionsAgo, context.models.get(owner.id)),
		};
		context.seen.add(owner.id);
		records.unshift(record);
		used += formatRecord(record, Number.MAX_SAFE_INTEGER).length;
	}
	return { records, used };
}
function findRootMission(
	windows: readonly EarlierWindow[],
	ownersAt: (index: number) => readonly RecoveryRecord[],
	models: ReadonlyMap<string, string>,
	seen: ReadonlySet<string>,
): RecoveryRecord | undefined {
	for (let index = windows.length - 1; index >= 0; index--) {
		const window = windows[index];
		const owners = ownersAt(index);
		const root = owners.find((record) => record.label === "owner input") ?? owners[0];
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
 * Earlier windows give a record the owner's most recent inputs, newest first, until they fill the
 * room of one input. Owner text the current window already holds counts against that room, so a
 * short follow-up keeps the task before it and a long new request stands alone. When the chain's
 * initial user mission rolls out of that buffer, a dedicated 1,000-char slot keeps it anchored
 * until an explicit reset starts a new chain.
 */
function recoveryAncestry(
	entries: readonly EntryLike[],
	lookup: BranchLookup,
	ownerQuestionRegistered: boolean,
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
	readonly skipped: readonly string[];
} {
	const held = options.current
		.filter((record) => record.kind === "owner")
		.reduce((chars, record) => chars + record.text.length, 0);
	let room =
		Math.min(MAX_RECOVERY_RECORD_CHARS, Math.floor(options.maxChars / RECORD_SHARE)) - held;
	const seen = new Set([...options.current.map((record) => record.id), ...options.retained]);
	const models = entryModels(entries);
	const { windows } = options;
	const ownerCache = new Map<number, readonly RecoveryRecord[]>();
	const ownersAt = (index: number): readonly RecoveryRecord[] => {
		const cached = ownerCache.get(index);
		if (cached !== undefined) {
			return cached;
		}
		const window = windows[index];
		const owners =
			window === undefined
				? []
				: windowOwners(entries, window, lookup, ownerQuestionRegistered);
		ownerCache.set(index, owners);
		return owners;
	};
	const carried: RecoveryRecord[] = [];
	const skipped: EntryLike[] = [];
	let ownerWindowFound = false;
	let reached = options.currentBoundary;
	for (const [index, window] of windows.entries()) {
		if (ownerWindowFound && room <= 0) {
			break;
		}
		if (!ownerWindowFound) {
			skipped.push(window.closedBy);
		}
		const owners = ownersAt(index);
		ownerWindowFound ||= owners.length > 0;
		const fit = newestThatFit(owners, room, {
			compactionsAgo: window.compactionsAgo,
			models,
			seen,
		});
		carried.unshift(...fit.records);
		room -= fit.used;
		reached = window.openedBy;
	}
	const rootMission = findRootMission(windows, ownersAt, models, seen);
	if (rootMission !== undefined) {
		carried.unshift(rootMission);
	}
	return {
		checkpoint: chainsAncestry(reached) ? undefined : reached,
		carried,
		skipped: skipped.map((boundary) => boundary.id?.slice(0, 120) ?? "unknown"),
	};
}
/**
 * Entries use native branch order. First/latest owner anchors depend on that order, not timestamps.
 * Returns the inputs quoted in full (oldest first), those only listed, and where ancestry ended.
 */
export function recoveryInputs(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: {
		readonly ownerQuestionRegistered: boolean;
		readonly retained: ReadonlySet<string>;
		readonly maxChars: number;
	},
): {
	readonly fixed: readonly RecoveryRecord[];
	readonly others: readonly RecoveryRecord[];
	readonly checkpoint?: EntryLike | undefined;
	readonly skipped: readonly string[];
	readonly chainStart: number;
} {
	const { ownerQuestionRegistered, retained, maxChars } = options;
	const lookup = createBranchLookup(entries, projected);
	const { currentStart, currentBoundary, chainStart, windows } = earlierWindowSlices(
		entries,
		lookup.indexById,
	);
	const currentSlice = entries.slice(currentStart);
	const { carried, checkpoint, skipped } = recoveryAncestry(
		entries,
		lookup,
		ownerQuestionRegistered,
		{
			current: ownerRecords(
				projectedSlice(currentSlice, lookup),
				projected,
				ownerQuestionRegistered,
			),
			currentBoundary,
			windows,
			retained,
			maxChars,
		},
	);
	const superseded = supersededCoordinationMap(entries, projected, { retained });
	const { fixed, others } = anchors(
		ownerRecords(
			projectedSlice(currentSlice, lookup, retained),
			projected,
			ownerQuestionRegistered,
			superseded,
		),
	);
	return { fixed: [...carried, ...fixed], others, checkpoint, skipped, chainStart };
}
