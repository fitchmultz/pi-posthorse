import type { Models } from "@earendil-works/pi-ai";
import type {
	Agent,
	CompactionSettings,
	PromptInput,
	ToolExecutionApi,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import { MAX_HANDOFF_CHARS, formatCount, isRecord } from "../core-contracts.ts";
import {
	createDefaultPeerCapabilities,
	negotiatePosthorseComposition,
	type NegotiatedPosthorseComposition,
	type PosthorsePeerCapabilitiesV1,
} from "../peer-contract.ts";
import { createDurableHistoryTool } from "./history.ts";
import { createDurableNoteDocs, createDurableNotesTool } from "./notes.ts";
import { createBeforeCompactHook } from "./recovery.ts";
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

type CompactionSettingsOption =
	| CompactionSettings
	| (() => CompactionSettings | undefined)
	| undefined;

function resolveCompactionSettings(
	configured: CompactionSettingsOption,
): CompactionSettings | undefined {
	if (configured === undefined) {
		return undefined;
	}
	return typeof configured === "function" ? configured() : configured;
}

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
	agent: Agent<ToolRegistration>,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	harness: CompactionSettings | undefined,
): { readonly enabled: boolean; readonly reserveTokens: number | undefined } {
	const modelKey =
		agent.model === undefined ? undefined : `${agent.model.provider}/${agent.model.modelId}`;
	return {
		enabled: resolveCompactionEnabled(agent.compaction, harness, modelKey, peer, negotiated),
		reserveTokens: resolveCompactionReserve(agent.compaction, harness, modelKey, peer),
	};
}

function appendCapacityLines(
	lines: string[],
	contextWindow: number | undefined,
	compaction: { readonly enabled: boolean; readonly reserveTokens: number | undefined },
): void {
	const hasWindow =
		contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0;
	lines.push(
		hasWindow
			? `Context capacity: ${formatCount(contextWindow)} tokens`
			: "Context capacity: unknown",
	);
	if (!compaction.enabled) {
		lines.push("Automatic rollover: disabled");
		return;
	}
	if (
		hasWindow &&
		compaction.reserveTokens !== undefined &&
		Number.isFinite(compaction.reserveTokens) &&
		compaction.reserveTokens >= 0
	) {
		lines.push(
			`Rollover line: ${formatCount(Math.max(0, contextWindow - compaction.reserveTokens))} tokens`,
		);
		lines.push(`Reserve: ${formatCount(compaction.reserveTokens)} tokens`);
	}
}

async function buildContextRemainingLines(
	api: ToolExecutionApi,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	compactionOption: CompactionSettingsOption,
	modelsOption: Models | (() => Models) | undefined,
	usageDoc: PosthorseDurablePrimitives["UsageDoc"],
	context: PosthorseContext,
): Promise<string[]> {
	const agent = await api.agent(context);
	const models = resolveModels(modelsOption, api.models);
	const model =
		agent.model === undefined
			? undefined
			: models.getModel(agent.model.provider, agent.model.modelId);
	const compaction = resolveAgentCompaction(
		agent,
		peer,
		negotiated,
		resolveCompactionSettings(compactionOption),
	);
	const lines: string[] = [];
	appendCapacityLines(
		lines,
		peer.contextBudget?.contextWindow ?? model?.contextWindow,
		compaction,
	);
	lines.push("Active context usage: unknown", "Remaining tokens: unknown");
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
	options: {
		readonly direct: boolean;
		readonly models?: Models | (() => Models);
		readonly compaction?: CompactionSettings | (() => CompactionSettings | undefined);
	},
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
				primitives.UsageDoc,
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

async function renderGuidanceSection(
	input: PromptInput<ToolRegistration>,
	docs: PosthorseDurableNoteDocs,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	compactionOption: CompactionSettingsOption,
	context: PosthorseContext,
): Promise<string | undefined> {
	const lines: string[] = [];
	const compaction = resolveAgentCompaction(
		input.agent,
		peer,
		negotiated,
		resolveCompactionSettings(compactionOption),
	);
	if (negotiated.compactionMode !== "off") {
		lines.push(
			compaction.enabled
				? "Automatic context rollover preserves a recent tail without summarizing, so the context window is not a deadline."
				: "Automatic context rollover is disabled for this conversation.",
		);
	}
	const notesStatus = toolStatus(input.agent, negotiated.notesToolName);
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
		renderGuidanceSection(input, docs, peer, negotiated, options.compaction, context),
	);
	const hooks =
		negotiated.compactionMode === "off"
			? []
			: [createBeforeCompactHook(primitives, docs, negotiated)];

	return primitives.defineExtension({
		name: extensionName,
		tools,
		sections: [guidanceSection],
		hooks,
	});
}
