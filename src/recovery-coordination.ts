import { contextStart } from "./boundary.ts";
import {
	isRecord,
	optionalString,
	presentText,
	unknownArray,
	type EntryLike,
	type ProjectedEntry,
	type ToolCallLike,
} from "./core-contracts.ts";
import { contextEdits } from "./history-entries.ts";
import { backgroundCodemodeCalls, nestedResultCalls, toolCalls } from "./message-text.ts";
import { nestedArgs, nestedCallFailed } from "./recovery-note-touches.ts";

export type Supersession = { readonly byEntryId: string; readonly inRetainedTail: boolean };

type ActiveEntry = {
	readonly index: number;
	readonly effectiveId: string;
	readonly inRetainedTail: boolean;
	readonly entry: EntryLike;
};

type SupersederIndex = {
	readonly jobsByIndex: Map<number, readonly string[]>;
	readonly jobLatest: Map<string, ActiveEntry>;
	readonly escalationLatest: Map<string, ActiveEntry>;
	readonly completionLatest: Map<string, ActiveEntry>;
};

const TERMINAL_JOB_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "unknown"]);
const ESCALATION_ACTIONS = new Set(["continue", "review", "stop"]);

type CallCatalog = {
	readonly active: ReadonlyMap<string, ToolCallLike>;
	readonly disallowed: ReadonlySet<string>;
};

function isPlainToolResultEntry(entry: EntryLike, disallowed: ReadonlySet<string>): boolean {
	const message = entry.message;
	if (
		entry.type !== "message" ||
		message?.role !== "toolResult" ||
		message.namespace !== undefined ||
		message.isError === true
	) {
		return false;
	}
	const callId = presentText(message.toolCallId);
	return callId !== undefined && !disallowed.has(callId);
}

function callArgs(
	entry: EntryLike,
	calls: ReadonlyMap<string, ToolCallLike>,
): Readonly<Record<string, unknown>> | undefined {
	const callId = optionalString(entry.message?.toolCallId);
	const call = callId === undefined ? undefined : calls.get(callId);
	const args = call?.executionArguments ?? call?.arguments;
	return call?.namespace === undefined && isRecord(args) ? args : undefined;
}

function backgroundCompleteJobIds(entry: EntryLike): readonly string[] {
	if (!isRecord(entry.details)) {
		return [];
	}
	const ids = new Set<string>();
	for (const item of unknownArray(entry.details["jobs"]) ?? []) {
		const id = isRecord(item) ? presentText(item["id"]) : undefined;
		if (id !== undefined) {
			ids.add(id);
		}
	}
	for (const item of unknownArray(entry.details["jobIds"]) ?? []) {
		const id = presentText(item);
		if (id !== undefined) {
			ids.add(id);
		}
	}
	return [...ids];
}

function singleJobAction(
	args: Readonly<Record<string, unknown>> | undefined,
	details: Readonly<Record<string, unknown>>,
): string | undefined {
	const callAction = optionalString(args?.["action"]);
	if (callAction === "status" && presentText(args?.["id"]) === undefined) {
		return undefined;
	}
	return callAction ?? optionalString(details["action"]);
}

function singleJobSupersederId(
	entry: EntryLike,
	calls: ReadonlyMap<string, ToolCallLike>,
): string | undefined {
	const details = entry.message?.details;
	if (!isRecord(details) || Array.isArray(details["jobs"])) {
		return undefined;
	}
	const args = callArgs(entry, calls);
	const action = args === undefined ? undefined : singleJobAction(args, details);
	if (action !== "status" && action !== "cancel") {
		return undefined;
	}
	const id = presentText(details["id"]);
	const status = optionalString(details["status"]);
	return id !== undefined && status !== undefined && TERMINAL_JOB_STATUSES.has(status)
		? id
		: undefined;
}

function agentRunKeys(
	details: unknown,
	fallback: string | undefined,
	knownRuns: ReadonlySet<string>,
): string[] {
	if (isRecord(details)) {
		const ids = [presentText(details["id"]), presentText(details["predecessor"])].filter(
			(id) => id !== undefined,
		);
		if (ids.length > 0) {
			return ids;
		}
	}
	if (fallback === undefined) {
		return [];
	}
	if (knownRuns.has(fallback)) {
		return [fallback];
	}
	// agent_runs accepts unique prefixes with at least eight hex digits, keeping UUID separators.
	if (!/^[0-9a-f][0-9a-f-]*$/iu.test(fallback) || fallback.replaceAll("-", "").length < 8) {
		return [];
	}
	const prefix = fallback.toLowerCase();
	const matches = [...knownRuns].filter((known) => known.toLowerCase().startsWith(prefix));
	return matches.length === 1 ? matches : [];
}
function recordAgentRunsOutcome(
	item: ActiveEntry,
	args: Readonly<Record<string, unknown>> | undefined,
	details: unknown,
	knownRuns: ReadonlySet<string>,
	index: SupersederIndex,
): void {
	const action = optionalString(args?.["action"]);
	if (action === undefined || !ESCALATION_ACTIONS.has(action)) {
		return;
	}
	for (const id of agentRunKeys(details, presentText(args?.["id"]), knownRuns)) {
		index.escalationLatest.set(id, item);
		if (
			action === "continue" ||
			(action === "review" && args?.["verdict"] === "changes_requested")
		) {
			index.completionLatest.set(id, item);
		}
	}
}
function knownAgentRunIds(active: readonly ActiveEntry[]): ReadonlySet<string> {
	const ids = new Set<string>();
	for (const { entry } of active) {
		if (
			entry.type !== "custom_message" ||
			(entry.customType !== "agent-escalation" && entry.customType !== "agent-completion") ||
			!isRecord(entry.details)
		) {
			continue;
		}
		const id = presentText(entry.details["id"]);
		if (id !== undefined) {
			ids.add(id);
		}
	}
	return ids;
}

function nestedJobSupersederId(
	args: Readonly<Record<string, unknown>>,
	details: unknown,
): string | undefined {
	const action = optionalString(args["action"]);
	const id = presentText(args["id"]);
	if ((action !== "status" && action !== "cancel") || id === undefined || id === "null") {
		return undefined;
	}
	if (
		isRecord(details) &&
		(Array.isArray(details["jobs"]) ||
			(details["id"] !== undefined && details["id"] !== id) ||
			(details["status"] !== undefined &&
				!TERMINAL_JOB_STATUSES.has(optionalString(details["status"]) ?? "")))
	) {
		return undefined;
	}
	return id;
}

function recordNestedSuperseders(
	item: ActiveEntry,
	index: SupersederIndex,
	calls: readonly unknown[] | undefined,
	knownRuns: ReadonlySet<string>,
): void {
	for (const call of calls ?? []) {
		if (!isRecord(call) || call["namespace"] !== undefined || nestedCallFailed(call)) {
			continue;
		}
		const args = nestedArgs(call);
		const details =
			call["details"] ??
			(isRecord(call["result"])
				? (call["result"]["details"] ?? call["result"])
				: call["result"]);
		if (call["name"] === "agent_runs") {
			recordAgentRunsOutcome(item, args, details, knownRuns, index);
		} else if (call["name"] === "background_command") {
			const jobId = nestedJobSupersederId(args, details);
			if (jobId !== undefined) {
				index.jobLatest.set(jobId, item);
			}
		}
	}
}

function recordCustomSuperseder(item: ActiveEntry, index: SupersederIndex): void {
	const { entry } = item;
	if (entry.display !== true) {
		return;
	}
	if (entry.customType === "background-command-complete") {
		const jobIds = backgroundCompleteJobIds(entry);
		index.jobsByIndex.set(item.index, jobIds);
		for (const jobId of jobIds) {
			index.jobLatest.set(jobId, item);
		}
		return;
	}
	const runId = isRecord(entry.details) ? presentText(entry.details["id"]) : undefined;
	if (runId === undefined) {
		return;
	}
	if (entry.customType === "agent-completion") {
		index.escalationLatest.set(runId, item);
		index.completionLatest.set(runId, item);
	} else if (entry.customType === "agent-escalation") {
		index.escalationLatest.set(runId, item);
	}
}

function latestSupersederForJobs(
	item: ActiveEntry,
	jobIds: readonly string[],
	jobLatest: ReadonlyMap<string, ActiveEntry>,
): ActiveEntry | undefined {
	if (jobIds.length === 0) {
		return undefined;
	}
	let winner: ActiveEntry | undefined;
	for (const jobId of jobIds) {
		const candidate = jobLatest.get(jobId);
		if (candidate === undefined || candidate.index <= item.index) {
			return undefined;
		}
		if (winner === undefined || candidate.index > winner.index) {
			winner = candidate;
		}
	}
	return winner;
}

function latestRunSuperseder(entry: EntryLike, index: SupersederIndex): ActiveEntry | undefined {
	const runId = isRecord(entry.details) ? presentText(entry.details["id"]) : undefined;
	if (runId === undefined) {
		return undefined;
	}
	if (entry.customType === "agent-escalation") {
		return index.escalationLatest.get(runId);
	}
	return entry.customType === "agent-completion" ? index.completionLatest.get(runId) : undefined;
}

function supersederForEntry(item: ActiveEntry, index: SupersederIndex): ActiveEntry | undefined {
	const { entry } = item;
	if (entry.type !== "custom_message" || entry.display !== true) {
		return undefined;
	}
	if (entry.customType === "background-command-complete") {
		return latestSupersederForJobs(
			item,
			index.jobsByIndex.get(item.index) ?? [],
			index.jobLatest,
		);
	}
	const candidate = latestRunSuperseder(entry, index);
	return candidate !== undefined && candidate.index > item.index ? candidate : undefined;
}

function recordToolResultSuperseder(
	item: ActiveEntry,
	catalog: CallCatalog,
	index: SupersederIndex,
	knownRuns: ReadonlySet<string>,
): void {
	const toolName = item.entry.message?.toolName;
	if (toolName === "background_command") {
		const jobId = singleJobSupersederId(item.entry, catalog.active);
		if (jobId !== undefined) {
			index.jobLatest.set(jobId, item);
		}
	} else if (toolName === "agent_runs") {
		recordAgentRunsOutcome(
			item,
			callArgs(item.entry, catalog.active),
			item.entry.message?.details,
			knownRuns,
			index,
		);
	}
	const { message } = item.entry;
	if (message !== undefined) {
		recordNestedSuperseders(item, index, nestedResultCalls(message), knownRuns);
	}
}

function indexActive(active: readonly ActiveEntry[], catalog: CallCatalog): SupersederIndex {
	const index: SupersederIndex = {
		jobsByIndex: new Map(),
		jobLatest: new Map(),
		escalationLatest: new Map(),
		completionLatest: new Map(),
	};
	const knownRuns = knownAgentRunIds(active);
	for (const item of active) {
		if (item.entry.type === "custom_message") {
			recordCustomSuperseder(item, index);
			const runId = isRecord(item.entry.details)
				? optionalString(item.entry.details["runId"])
				: undefined;
			if (
				item.entry.display === true &&
				(runId === undefined || !catalog.disallowed.has(runId))
			) {
				recordNestedSuperseders(
					item,
					index,
					backgroundCodemodeCalls(item.entry),
					knownRuns,
				);
			}
		} else if (isPlainToolResultEntry(item.entry, catalog.disallowed)) {
			recordToolResultSuperseder(item, catalog, index, knownRuns);
		}
	}
	return index;
}

function addDisallowedCalls(
	calls: readonly ToolCallLike[],
	disallowed: Set<string>,
	preserved?: ReadonlySet<string | undefined>,
): void {
	for (const call of calls) {
		if (call.id !== undefined && call.id !== "" && preserved?.has(call.id) !== true) {
			disallowed.add(call.id);
		}
	}
}

function addActiveCalls(
	calls: readonly ToolCallLike[],
	state: { readonly active: Map<string, ToolCallLike>; readonly disallowed: Set<string> },
): void {
	for (const call of calls) {
		if (call.id === undefined || call.id === "") {
			continue;
		}
		if (call.namespace !== undefined) {
			state.disallowed.add(call.id);
		} else {
			state.active.set(call.id, call);
		}
	}
}

function recordAssistantEntryCalls(
	entry: EntryLike,
	excluded: ReadonlySet<string>,
	edits: ReadonlyMap<string, EntryLike>,
	state: { readonly active: Map<string, ToolCallLike>; readonly disallowed: Set<string> },
): void {
	const id = entry.id ?? "";
	const original = toolCalls(entry.message?.content);
	const replacement = edits.get(id)?.replacement;
	const edited =
		replacement === undefined || replacement === null
			? undefined
			: toolCalls(replacement.content);
	if (excluded.has(id)) {
		addDisallowedCalls(original, state.disallowed);
		addDisallowedCalls(edited ?? [], state.disallowed);
		return;
	}
	if (edited !== undefined) {
		addDisallowedCalls(original, state.disallowed, new Set(edited.map((call) => call.id)));
	}
	addActiveCalls(edited ?? original, state);
}

function callCatalog(
	entries: readonly EntryLike[],
	excluded: ReadonlySet<string>,
	edits: ReadonlyMap<string, EntryLike>,
): CallCatalog {
	const active = new Map<string, ToolCallLike>();
	const disallowed = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "message" && entry.message?.role === "assistant") {
			recordAssistantEntryCalls(entry, excluded, edits, { active, disallowed });
		}
	}
	return { active, disallowed };
}

export function supersededCoordinationMap(
	entries: readonly EntryLike[],
	projected: readonly ProjectedEntry[],
	options: {
		readonly retained: ReadonlySet<string>;
		readonly currentWindow?: readonly EntryLike[] | undefined;
		readonly edits?: ReadonlyMap<string, EntryLike> | undefined;
	},
): ReadonlyMap<string, Supersession> {
	const edits = options.edits ?? contextEdits(entries);
	const excluded = new Set([
		...projected
			.filter(({ messages }) => messages.length === 0)
			.map(({ sourceEntry }) => sourceEntry.id ?? ""),
		...[...edits].filter(([, edit]) => edit.replacement === null).map(([id]) => id),
	]);
	excluded.delete("");
	const currentWindow = options.currentWindow ?? entries.slice(contextStart(entries).start);
	const catalog = callCatalog(currentWindow, excluded, edits);
	const active = currentWindow
		.filter((entry) => entry.id !== undefined && entry.id !== "" && !excluded.has(entry.id))
		.map((entry, index): ActiveEntry => {
			const sourceId = entry.id ?? "";
			const edit = edits.get(sourceId);
			return {
				index,
				effectiveId: edit?.replacement !== undefined ? (edit.id ?? sourceId) : sourceId,
				inRetainedTail: options.retained.has(sourceId),
				entry,
			};
		});
	const index = indexActive(active, catalog);
	const result = new Map<string, Supersession>();
	for (const item of active) {
		const winner = supersederForEntry(item, index);
		if (winner !== undefined) {
			result.set(item.effectiveId, {
				byEntryId: winner.effectiveId.slice(0, 120),
				inRetainedTail: winner.inRetainedTail,
			});
		}
	}
	return result;
}
