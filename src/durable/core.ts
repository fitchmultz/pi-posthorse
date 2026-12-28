import type { Api, Message, Model, Models } from "@earendil-works/pi-ai";
import type {
	Agent,
	CompactionSettings,
	ContextEdit,
	ConversationId,
	Cursor,
	EntryId,
	EntryRecord,
	PromptInput,
	ToolExecutionApi,
	ToolRegistration,
	Tx,
} from "@earendil-works/pi-durable";
import {
	MAX_HANDOFF_CHARS,
	POSTHORSE_SOFT_REMINDER_TEXT,
	formatCount,
	isRecord,
} from "../core-contracts.ts";
import {
	createDefaultPeerCapabilities,
	negotiatePosthorseComposition,
	type NegotiatedPosthorseComposition,
	type PosthorsePeerCapabilitiesV1,
} from "../peer-contract.ts";
import { createDurableHistoryTool } from "./history.ts";
import { forEstimate, hostCompactionPolicy, storedProviderSummary } from "./host.ts";
import { createDurableNoteDocs, createDurableNotesTool } from "./notes.ts";
import { createBeforeCompactHook } from "./recovery.ts";
import {
	POSTHORSE_SOFT_REMINDER_KEY_PREFIX,
	hostSoftReminderConfigured,
	hostSoftReminderKey,
} from "./reminder.ts";
import type {
	PosthorseContext,
	PosthorseDurableNoteDocs,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
	PosthorseToolRegistration,
} from "./types.ts";

const RESET_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["handoff"],
	properties: {
		handoff: {
			type: "string",
			minLength: 1,
			maxLength: MAX_HANDOFF_CHARS,
			description: "Self-contained continuation note for the fresh context.",
		},
	},
} as const;

const CONTEXT_REMAINING_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	properties: {},
} as const;

function parseResetHandoff(raw: unknown): string {
	if (!isRecord(raw) || typeof raw.handoff !== "string") {
		throw new Error(
			`Pass { handoff } with a non-empty string up to ${formatCount(MAX_HANDOFF_CHARS)} chars.`,
		);
	}
	const trimmed = raw.handoff.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_HANDOFF_CHARS) {
		throw new Error(
			`Pass { handoff } with a non-empty string up to ${formatCount(MAX_HANDOFF_CHARS)} chars.`,
		);
	}
	return trimmed;
}

function createResetTool(
	primitives: PosthorseDurablePrimitives,
	toolName: string,
	direct: boolean,
): PosthorseToolRegistration {
	const base = primitives.defineTool({
		name: toolName,
		callers: ["model"],
		description:
			"Start a fresh context in this conversation with your handoff text as the first message. " +
			"The transcript stays intact. Call directly, not from nested tool scripts.",
		parameters: RESET_PARAMETERS,
		prepareArguments(raw) {
			return { handoff: parseResetHandoff(raw) };
		},
		replay: "safe",
		async execute(rawArgs) {
			const handoff = parseResetHandoff(rawArgs);
			return {
				output: [{ type: "text", text: "Starting a new context with your handoff." }],
				control: { handoff },
			};
		},
	});
	return direct ? { ...base, direct: true } : base;
}

function resolveModels(configured: Models | (() => Models) | undefined, fallback: Models): Models {
	if (configured === undefined) {
		return fallback;
	}
	return typeof configured === "function" ? configured() : configured;
}

const CODEMODE_TOOL_NAME = "codemode";
const TOOL_SEARCH_TOOL_NAME = "tool_search";

type CompactionSettingsOption = PosthorseDurableOptions["compaction"];

function firstDefined<T>(values: readonly (T | undefined)[]): T | undefined {
	for (const value of values) {
		if (value !== undefined) {
			return value;
		}
	}
	return undefined;
}

function modelOverrideFor(settings: CompactionSettings | undefined, modelKey: string | undefined) {
	return modelKey === undefined ? undefined : settings?.modelOverrides?.[modelKey];
}

function resolveCompactionEnabled(
	conversation: CompactionSettings | undefined,
	harness: CompactionSettings | undefined,
	modelKey: string | undefined,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
): boolean {
	if (negotiated.compactionMode === "off") {
		return false;
	}
	const conversationModel = modelOverrideFor(conversation, modelKey);
	if (conversationModel?.enabled !== undefined) {
		return conversationModel.enabled;
	}
	if (conversation?.enabled === false) {
		return false;
	}
	const harnessModel = modelOverrideFor(harness, modelKey);
	return (
		firstDefined([
			harnessModel?.enabled,
			conversation?.enabled,
			harness?.enabled,
			peer.contextBudget?.enabled,
		]) ?? true
	);
}

function resolveCompactionReserve(
	conversation: CompactionSettings | undefined,
	harness: CompactionSettings | undefined,
	modelKey: string | undefined,
	peer: PosthorsePeerCapabilitiesV1,
): number | undefined {
	const conversationModel = modelOverrideFor(conversation, modelKey);
	const harnessModel = modelOverrideFor(harness, modelKey);
	return firstDefined([
		conversationModel?.reserveTokens,
		harnessModel?.reserveTokens,
		conversation?.reserveTokens,
		harness?.reserveTokens,
		peer.contextBudget?.reserveTokens,
	]);
}

function resolveAgentCompaction(
	holder: PromptInput<ToolRegistration> | ToolExecutionApi,
	agent: Agent<ToolRegistration>,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	configured: CompactionSettingsOption,
	supportsAuto: boolean | undefined,
): {
	readonly enabled: boolean;
	readonly reserveTokens: number | undefined;
	readonly providerSummary?: "auto" | "prefix" | "window";
	readonly softReminder?: unknown;
} {
	// A run-pinned policy already includes conversation and model overrides.
	const policy =
		hostCompactionPolicy(holder, supportsAuto) ?? hostCompactionPolicy(agent, supportsAuto);
	if (policy !== undefined) {
		const enabled = negotiated.compactionMode !== "off" && policy.enabled;
		return {
			enabled,
			reserveTokens: policy.reserveTokens,
			softReminder: policy.softReminder,
			...(enabled && policy.providerSummary !== "off"
				? { providerSummary: policy.providerSummary }
				: {}),
		};
	}
	const harness = typeof configured === "function" ? configured() : configured;
	const modelKey =
		agent.model === undefined ? undefined : `${agent.model.provider}/${agent.model.modelId}`;
	return {
		enabled: resolveCompactionEnabled(agent.compaction, harness, modelKey, peer, negotiated),
		reserveTokens: resolveCompactionReserve(agent.compaction, harness, modelKey, peer),
	};
}

type TokenEstimates = Pick<
	PosthorseDurablePrimitives,
	| "calculateContextTokens"
	| "estimateMessageTokens"
	| "calculateReplayContextTokens"
	| "estimateContentTokens"
>;

function matchesModel(
	message: Extract<Message, { role: "assistant" }>,
	model: Model<Api>,
): boolean {
	const underlying: unknown = Reflect.get(model, "underlyingProvider");
	return (
		message.provider === (underlying ?? model.provider) &&
		message.api === model.api &&
		message.model === model.id
	);
}

function rememberEdits(entry: EntryRecord, edits: Map<EntryId, ContextEdit>): void {
	for (const edit of entry.edits?.toReversed() ?? []) {
		if (!edits.has(edit.target)) {
			edits.set(edit.target, edit);
		}
	}
}

function usageEstimate(primitives: TokenEstimates, model?: Model<Api>) {
	const replay = primitives.calculateReplayContextTokens;
	const options = model === undefined ? undefined : { model };
	const tail: Message[] = [];
	let head: readonly Message[] = [];
	let summary: ReturnType<typeof storedProviderSummary>;
	let estimated: number | undefined;

	function include(messages: readonly Message[], canMeasure: boolean): number | undefined {
		for (const message of messages.toReversed()) {
			if (message.role === "assistant") {
				if (["aborted", "error", "deferred"].includes(message.stopReason)) {
					continue;
				}
				if (
					canMeasure &&
					(replay === undefined || model === undefined || matchesModel(message, model))
				) {
					const measured = primitives.calculateContextTokens(message.usage);
					if (measured > 0) {
						return measuredUsage(measured, message);
					}
				}
			}
			if (replay === undefined) {
				estimated = (estimated ?? 0) + primitives.estimateMessageTokens(message, model);
			} else {
				tail.push(message);
			}
		}
		return undefined;
	}

	function measuredUsage(measured: number, message: Message): number {
		if (replay === undefined) {
			return measured + (estimated ?? 0);
		}
		// Provider usage includes visible output but not its replay signatures.
		const content = primitives.estimateContentTokens?.(message, model);
		if (content !== undefined) {
			tail.push(message);
		}
		return measured + replay(tail.reverse(), options) - (content ?? 0);
	}

	return {
		add(entry: EntryRecord, edit: ContextEdit | undefined, canMeasure: boolean) {
			const messages =
				(edit === undefined ? entry.model : edit.messages)?.map(forEstimate) ?? [];
			if (replay !== undefined && entry.head !== undefined) {
				summary = storedProviderSummary(entry);
				head = summary?.messages ?? messages;
				return;
			}
			if (summary !== undefined && entry.id === summary.boundaryEntry) {
				tail.push(summary.boundary);
			}
			return include(messages, canMeasure);
		},
		total() {
			return replay !== undefined && head.length + tail.length > 0
				? replay([...head, ...tail.reverse()], options)
				: estimated;
		},
	};
}

/** Match Durable's compaction estimate: only usage measured after the latest head
 * includes its reset or summary. Older retained messages contribute estimates only. */
export async function activeContextUsage(
	tx: Tx,
	conversationId: ConversationId,
	primitives: TokenEstimates,
	model?: Model<Api>,
): Promise<number | undefined> {
	const edits = new Map<EntryId, ContextEdit>();
	const usage = usageEstimate(primitives, model);
	let firstKept: EntryId | undefined;
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId, order: "descending" }, 256, cursor);
		for (const entry of page.items) {
			if (firstKept !== undefined && entry.id < firstKept) {
				return usage.total();
			}
			// Only measurements before a pending edit's target remain valid.
			const unedited = edits.size === 0;
			const edit = edits.get(entry.id);
			edits.delete(entry.id);
			rememberEdits(entry, edits);
			if (entry.head !== undefined) {
				if (firstKept !== undefined) {
					continue;
				}
				firstKept = entry.head;
			}
			const measured = usage.add(entry, edit, firstKept === undefined && unedited);
			if (measured !== undefined) {
				return measured;
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return usage.total();
}

function contextBudget(
	model: unknown,
	peer: PosthorsePeerCapabilitiesV1,
	compaction: ReturnType<typeof resolveAgentCompaction>,
	primitives: PosthorseDurablePrimitives,
) {
	const capacity =
		peer.contextBudget?.contextWindow ?? (isRecord(model) ? model.contextWindow : undefined);
	const contextWindow =
		typeof capacity === "number" && Number.isFinite(capacity) && capacity > 0
			? capacity
			: undefined;
	const reserve = compaction.reserveTokens ?? primitives.DEFAULT_COMPACTION_POLICY?.reserveTokens;
	// Durable blocks above the usable budget, not at it.
	const rollover =
		compaction.enabled &&
		contextWindow !== undefined &&
		reserve !== undefined &&
		Number.isFinite(reserve) &&
		reserve >= 0
			? { line: Math.max(0, contextWindow - reserve) + 1, reserve }
			: undefined;
	return { contextWindow, enabled: compaction.enabled, rollover };
}

function appendCapacityLines(
	lines: string[],
	{ contextWindow, enabled, rollover }: ReturnType<typeof contextBudget>,
	used: number | undefined,
): void {
	lines.push(
		contextWindow !== undefined
			? `Context capacity: ${formatCount(contextWindow)} tokens`
			: "Context capacity: unknown",
		used === undefined
			? "Active context usage: unknown"
			: `Active context usage: ${formatCount(used)} tokens`,
		used === undefined || contextWindow === undefined
			? "Remaining tokens: unknown"
			: `Remaining tokens: ${formatCount(Math.max(0, contextWindow - used))}`,
	);
	if (!enabled) {
		lines.push("Automatic rollover: disabled");
		return;
	}
	if (rollover !== undefined) {
		const { line, reserve } = rollover;
		lines.push(`Rollover line: ${formatCount(line)} tokens`);
		if (used !== undefined) {
			lines.push(`Remaining until rollover: ${formatCount(Math.max(0, line - used))} tokens`);
		}
		lines.push(`Reserve: ${formatCount(reserve)} tokens`);
	}
}

async function buildContextRemainingLines(
	api: ToolExecutionApi,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	compactionOption: CompactionSettingsOption,
	modelsOption: Models | (() => Models) | undefined,
	primitives: PosthorseDurablePrimitives,
	context: PosthorseContext,
): Promise<string[]> {
	const agent = await api.agent(context);
	const models = resolveModels(modelsOption, api.models);
	const model =
		agent.model === undefined
			? undefined
			: models.getModel(agent.model.provider, agent.model.modelId);
	const compaction = resolveAgentCompaction(
		api,
		agent,
		peer,
		negotiated,
		compactionOption,
		primitives.supportsAutoProviderSummary,
	);
	const lines: string[] = [];
	const { UsageDoc: usageDoc } = primitives;
	const budget = contextBudget(model, peer, compaction, primitives);
	appendCapacityLines(
		lines,
		budget,
		budget.contextWindow === undefined
			? undefined
			: await api.commit(
					(tx) => activeContextUsage(tx, api.conversationId, primitives, model),
					context,
				),
	);
	if (compaction.providerSummary !== undefined) {
		lines.push(`Provider summary: ${compaction.providerSummary}`);
	}
	if (usageDoc !== undefined) {
		const usage = await api.snapshot(usageDoc, api.conversationId, context);
		const cumulative =
			usage === undefined
				? 0
				: Object.values(usage.models).reduce((sum, entry) => sum + entry.totalTokens, 0);
		if (cumulative > 0) {
			lines.push(
				`Cumulative session tokens (not active occupancy): ${formatCount(cumulative)}`,
			);
		}
	}
	return lines;
}

function createContextRemainingTool(
	primitives: PosthorseDurablePrimitives,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	options: Pick<PosthorseDurableOptions, "models" | "compaction"> & { readonly direct: boolean },
): PosthorseToolRegistration {
	const base = primitives.defineTool({
		name: "get_context_remaining",
		description:
			"Report configured context capacity, rollover threshold, and known usage without guessing.",
		parameters: CONTEXT_REMAINING_PARAMETERS,
		replay: "safe",
		async execute(_args, api, context) {
			const lines = await buildContextRemainingLines(
				api,
				peer,
				negotiated,
				options.compaction,
				options.models,
				primitives,
				context,
			);
			return { output: [{ type: "text", text: lines.join("\n") }] };
		},
	});
	return options.direct ? { ...base, direct: true } : base;
}

function hasScriptExecutor(agent: Agent<ToolRegistration>): boolean {
	return agent.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME);
}

function hasToolSearch(agent: Agent<ToolRegistration>): boolean {
	return (
		agent.tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME) ||
		(hasScriptExecutor(agent) &&
			agent.callable.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME))
	);
}

function toolStatus(
	agent: Agent<ToolRegistration>,
	name: string,
): "direct" | "callable" | "deferred" | "unavailable" {
	if (agent.tools.some((tool) => tool.name === name)) {
		return "direct";
	}
	if (hasScriptExecutor(agent) && agent.callable.some((tool) => tool.name === name)) {
		return "callable";
	}
	if (hasToolSearch(agent) && agent.deferred.some((tool) => tool.name === name)) {
		return "deferred";
	}
	return "unavailable";
}

function formatNotesLine(
	toolName: string,
	status: "direct" | "callable" | "deferred" | "unavailable",
	noteCount: number,
): string | undefined {
	if (status === "unavailable") {
		return undefined;
	}
	const countSuffix = noteCount > 0 ? ` (${formatCount(noteCount)} saved)` : "";
	if (status === "deferred") {
		return `Task notes: use ${toolName} (deferred)${countSuffix} to keep goal, decisions, and progress durable across rollovers.`;
	}
	if (status === "callable") {
		return `Task notes: use ${toolName} (callable via tool scripts)${countSuffix} to keep goal, decisions, and progress durable across rollovers.`;
	}
	return `Task notes: use ${toolName}${countSuffix} to keep goal, decisions, and progress durable across rollovers.`;
}

function formatHistoryLine(
	agent: Agent<ToolRegistration>,
	negotiated: NegotiatedPosthorseComposition,
): string | undefined {
	if (negotiated.historyDelegateTools.length > 0) {
		const available = negotiated.historyDelegateTools.filter((name) => {
			const status = toolStatus(agent, name);
			return status === "direct" || status === "callable";
		});
		if (available.length === 0) {
			return undefined;
		}
		return `Earlier entries remain retrievable through ${available.join(" and ")}.`;
	}
	const status = toolStatus(agent, negotiated.historyToolName);
	if (status === "unavailable") {
		return undefined;
	}
	if (status === "callable") {
		return `History: use ${negotiated.historyToolName} (callable via tool scripts) to search or read earlier turns.`;
	}
	return status === "deferred"
		? `History: use ${negotiated.historyToolName} (deferred) to search or read earlier turns.`
		: `History: use ${negotiated.historyToolName} to search or read earlier turns.`;
}

function formatResetLine(
	agent: Agent<ToolRegistration>,
	negotiated: NegotiatedPosthorseComposition,
): string | undefined {
	if (negotiated.resetDelegateTool !== undefined) {
		const status = toolStatus(agent, negotiated.resetDelegateTool);
		return status === "direct" || status === "callable"
			? `${negotiated.resetDelegateTool} is only when the person asks for a fresh context; never trigger it proactively.`
			: undefined;
	}
	const status = toolStatus(agent, negotiated.resetToolName);
	if (status === "direct" || status === "deferred") {
		const suffix = status === "deferred" ? " (deferred)" : "";
		return `${negotiated.resetToolName}${suffix} is an optional clean reset when a fresh context helps.`;
	}
	return undefined;
}

async function loadSafeNotesIndex(
	input: PromptInput<ToolRegistration>,
	docs: PosthorseDurableNoteDocs,
	context: PosthorseContext,
): Promise<Readonly<{ readonly entries: readonly unknown[] }> | undefined> {
	try {
		const index = await input.read.snapshot(docs.index, input.conversationId, context);
		return index !== undefined && Array.isArray(index.entries) ? index : undefined;
	} catch {
		return undefined;
	}
}

function rolloverGuidance(compaction: ReturnType<typeof resolveAgentCompaction>): string {
	if (!compaction.enabled) {
		return "Automatic context rollover is disabled for this conversation.";
	}
	if (compaction.providerSummary !== undefined) {
		return `Automatic context rollover preserves a recent tail. Provider summary: ${compaction.providerSummary} on supported models.`;
	}
	return "Automatic context rollover preserves a recent tail without summarizing, so the context window is not a deadline.";
}

function appendBudgetGuidance(
	lines: string[],
	{ contextWindow, rollover }: ReturnType<typeof contextBudget>,
): void {
	if (contextWindow !== undefined) {
		lines.push(
			`Configured context capacity: ${formatCount(contextWindow)} tokens (not remaining space).`,
		);
	}
	if (rollover !== undefined) {
		lines.push(`The rollover line is ${formatCount(rollover.line)} tokens used.`);
	}
}

async function renderGuidanceSection(
	input: PromptInput<ToolRegistration>,
	primitives: PosthorseDurablePrimitives,
	docs: PosthorseDurableNoteDocs,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	compactionOption: CompactionSettingsOption,
	context: PosthorseContext,
): Promise<string | undefined> {
	const lines: string[] = [];
	const compaction = resolveAgentCompaction(
		input,
		input.agent,
		peer,
		negotiated,
		compactionOption,
		primitives.supportsAutoProviderSummary,
	);
	const notesStatus = toolStatus(input.agent, negotiated.notesToolName);
	if (negotiated.compactionMode !== "off") {
		lines.push(rolloverGuidance(compaction));
		// Older hosts supply only the model reference on the agent, not the resolved model.
		appendBudgetGuidance(
			lines,
			contextBudget(Reflect.get(input, "model"), peer, compaction, primitives),
		);
		if (
			notesStatus !== "unavailable" &&
			compaction.enabled &&
			hostSoftReminderConfigured(compaction)
		) {
			const state = await input.read.snapshot(
				primitives.AgentDoc,
				input.conversationId,
				context,
			);
			lines.push(
				hostSoftReminderKey(state)?.startsWith(POSTHORSE_SOFT_REMINDER_KEY_PREFIX) === true
					? POSTHORSE_SOFT_REMINDER_TEXT
					: "One routine task-note update reminder may arrive near the rollover line.",
			);
		}
	}
	if (notesStatus !== "unavailable") {
		const notesIndex = negotiated.registerNotesTool
			? await loadSafeNotesIndex(input, docs, context)
			: undefined;
		const noteCount = notesIndex === undefined ? 0 : notesIndex.entries.length;
		const notesLine = formatNotesLine(negotiated.notesToolName, notesStatus, noteCount);
		if (notesLine !== undefined) {
			lines.push(notesLine);
		}
	}
	const historyLine = formatHistoryLine(input.agent, negotiated);
	if (historyLine !== undefined) {
		lines.push(historyLine);
	}
	const resetLine = formatResetLine(input.agent, negotiated);
	if (resetLine !== undefined) {
		lines.push(resetLine);
	}
	if (toolStatus(input.agent, "get_context_remaining") !== "unavailable") {
		lines.push(
			"Call get_context_remaining before reporting remaining capacity; never guess from response-token limits.",
		);
	}
	return lines.length > 0 ? lines.join("\n") : undefined;
}

/**
 * Build the Durable-native Posthorse extension using host-supplied primitives.
 * Safe for `@earendil-works/pi-durable` Workers and `@earendil-works/pi-roam` plugin bundles.
 */
export function createPosthorseDurableExtensionWithPrimitives(
	primitives: PosthorseDurablePrimitives,
	options: PosthorseDurableOptions = {},
): PosthorseExtension {
	const peer = options.peer ?? createDefaultPeerCapabilities("durable");
	const negotiated = negotiatePosthorseComposition(peer);
	const extensionName = options.extensionName ?? "posthorse";
	const docs = createDurableNoteDocs(primitives);
	const tools: PosthorseToolRegistration[] = [];

	if (negotiated.registerNotesTool) {
		tools.push(
			createDurableNotesTool(primitives, docs, negotiated.notesToolName, {
				direct: negotiated.directTools,
				...(options.maxNoteBytes === undefined
					? {}
					: { maxNoteBytes: options.maxNoteBytes }),
			}),
		);
	}
	if (negotiated.registerHistoryTool) {
		tools.push(
			createDurableHistoryTool(primitives, negotiated.historyToolName, {
				direct: negotiated.directTools,
			}),
		);
	}
	if (negotiated.registerResetTool) {
		tools.push(createResetTool(primitives, negotiated.resetToolName, negotiated.directTools));
	}
	if (negotiated.registerContextRemainingTool) {
		tools.push(
			createContextRemainingTool(primitives, peer, negotiated, {
				direct: negotiated.directTools,
				...(options.models === undefined ? {} : { models: options.models }),
				...(options.compaction === undefined ? {} : { compaction: options.compaction }),
			}),
		);
	}

	const guidanceSection = primitives.section(negotiated.sectionKey, (input, context) =>
		renderGuidanceSection(
			input,
			primitives,
			docs,
			peer,
			negotiated,
			options.compaction,
			context,
		),
	);
	const hooks =
		negotiated.compactionMode === "off"
			? []
			: [createBeforeCompactHook(primitives, docs, negotiated, options.roamInputHelpers)];

	return primitives.defineExtension({
		name: extensionName,
		tools,
		sections: [guidanceSection],
		hooks,
	});
}
