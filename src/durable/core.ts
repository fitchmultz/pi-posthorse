import type { Api, Message, Model, Models } from "@earendil-works/pi-ai";
import type {
	Agent,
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
	EMPTY_HANDOFF,
	MAX_HANDOFF_CHARS,
	MIN_USABLE_TOKENS,
	PAGE_MARGIN_TOKENS,
	freshRolloverLine,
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
import {
	configuredDurableModels,
	durableBudget,
	durableToolStatus,
	durableUnsupportedGuidance,
	effectiveProviderSummary,
	forEstimate,
	formatDurableToolReference,
	pairToolResults,
	resolveAgentCompaction,
	resolveAgentModel,
	resolveContextWindow,
	resolveDurableModels,
	storedProviderSummary,
	withDefaultCompactionReserve,
	type DurableBudget,
	type DurableCompactionResolution,
	type DurableToolStatus,
} from "./host.ts";
import { createDurableNoteDocs, createDurableNotesTool } from "./notes.ts";
import { createBeforeCompactHook, isAbortError } from "./recovery.ts";
import { hostSoftReminderConfigured, hostSoftReminderKey } from "./reminder.ts";
import { createBeforeRequestHook } from "./request-hook.ts";
import type {
	DurableMessage,
	PosthorseContext,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
	PosthorseToolRegistration,
} from "./types.ts";
import { UsageAnchors } from "./usage-anchors.ts";

const RESET_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	properties: {
		handoff: {
			type: "string",
			maxLength: MAX_HANDOFF_CHARS,
			description:
				"Optional continuation note for the fresh context; omitted or blank uses the default handoff.",
		},
	},
} as const;

const CONTEXT_REMAINING_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	properties: {},
} as const;

type CompactionSettingsOption = PosthorseDurableOptions["compaction"];
type ResetArguments = { readonly handoff?: string };

function resolveCompaction(
	primitives: PosthorseDurablePrimitives,
	holder: PromptInput<ToolRegistration> | ToolExecutionApi,
	agent: Agent<ToolRegistration>,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	configured: CompactionSettingsOption | undefined,
): DurableCompactionResolution {
	return withDefaultCompactionReserve(
		resolveAgentCompaction(
			holder,
			agent,
			peer,
			negotiated,
			configured,
			primitives.supportsAutoProviderSummary,
		),
		primitives.DEFAULT_COMPACTION_POLICY?.reserveTokens,
	);
}

function handoffLimitMessage(actual: number, limit: number): string {
	return `Handoff is too large for the active model (${formatCount(actual)} characters; limit ${formatCount(limit)}). Save fuller state in notes, then retry with a shorter handoff or no handoff.`;
}

function invalidResetArgumentsMessage(): string {
	return `Pass { handoff } with an optional string up to ${formatCount(MAX_HANDOFF_CHARS)} chars.`;
}

function parseResetHandoff(raw: unknown): ResetArguments {
	if (!isRecord(raw)) {
		throw new Error(invalidResetArgumentsMessage());
	}
	if (raw["handoff"] !== undefined && typeof raw["handoff"] !== "string") {
		throw new Error(invalidResetArgumentsMessage());
	}
	const trimmed = typeof raw["handoff"] === "string" ? raw["handoff"].trim() : "";
	if (trimmed.length > MAX_HANDOFF_CHARS) {
		throw new Error(handoffLimitMessage(trimmed.length, MAX_HANDOFF_CHARS));
	}
	return trimmed.length === 0 ? {} : { handoff: trimmed };
}

function resetHandoffLimit(
	compaction: DurableCompactionResolution,
	contextWindow: number | undefined,
): number {
	const budget = durableBudget(compaction, contextWindow);
	if (budget.contextWindow === undefined) {
		return MAX_HANDOFF_CHARS;
	}
	const line = freshRolloverLine(budget.contextWindow, budget.rolloverLine);
	const operational = line - PAGE_MARGIN_TOKENS;
	return Math.min(MAX_HANDOFF_CHARS, Math.max(0, Math.floor(operational / 2)) * 4);
}

function createResetTool(
	primitives: PosthorseDurablePrimitives,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	toolName: string,
	options: Pick<PosthorseDurableOptions, "models" | "compaction"> & {
		readonly direct: boolean;
	},
): PosthorseToolRegistration {
	const base = primitives.defineTool({
		name: toolName,
		callers: ["model"],
		description:
			"Request a fresh context with an optional handoff. Earlier turns remain available through history. " +
			"Verify any note writes first, then call this tool directly in a separate round. " +
			"Durable applies the last handoff in call order even if another tool fails.",
		parameters: RESET_PARAMETERS,
		prepareArguments(raw) {
			return parseResetHandoff(raw);
		},
		replay: "safe",
		async execute(rawArgs, api, context) {
			const args = parseResetHandoff(rawArgs);
			const agent = await api.agent(context);
			const models = resolveDurableModels(options.models, api.models);
			const model = resolveAgentModel(models, agent);
			const compaction = resolveCompaction(
				primitives,
				api,
				agent,
				peer,
				negotiated,
				options.compaction,
			);
			const contextWindow = resolveContextWindow(peer, model);
			const limit = resetHandoffLimit(compaction, contextWindow);
			if (args.handoff !== undefined && args.handoff.length > limit) {
				throw new Error(handoffLimitMessage(args.handoff.length, limit));
			}
			return {
				output: [
					{
						type: "text",
						text: "Reset requested. The last handoff in this round takes effect even if another tool fails.",
					},
				],
				control: { handoff: args.handoff ?? EMPTY_HANDOFF },
			};
		},
	});
	return options.direct ? { ...base, direct: true } : base;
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

type AssistantBlock = Extract<Message, { role: "assistant" }>["content"][number];

function stripAssistantReplaySignature(block: AssistantBlock): AssistantBlock {
	switch (block.type) {
		case "thinking":
			return { type: "thinking", thinking: block.thinking };
		case "text":
			return { type: "text", text: block.text };
		case "toolCall":
			return {
				type: "toolCall",
				id: block.id,
				name: block.name,
				arguments: block.arguments,
				...(block.namespace === undefined ? {} : { namespace: block.namespace }),
			};
		default:
			return block;
	}
}

function contentOnlyMessage(message: Message): Message {
	return message.role === "assistant"
		? { ...message, content: message.content.map(stripAssistantReplaySignature) }
		: message;
}

// Null means the host could not resolve its active model. Omission lets callers
// that supply their own estimators use them without specifying a model.
function usageEstimate(primitives: TokenEstimates, activeModel: Model<Api> | null | undefined) {
	const model = activeModel ?? undefined;
	const replay = primitives.calculateReplayContextTokens;
	const options = model === undefined ? undefined : { model };
	const contentOnly = activeModel === null && replay !== undefined;
	const contentEstimate = primitives.estimateContentTokens ?? primitives.estimateMessageTokens;
	const omittedCalls = new Set<string>();

	return {
		recordEditedCalls(entry: EntryRecord, messages: readonly DurableMessage[]) {
			const retained = new Set(assistantToolIds(messages));
			for (const id of assistantToolIds(entry.model ?? [])) {
				if (!retained.has(id)) {
					omittedCalls.add(id);
				}
			}
		},
		measure(this: void, message: DurableMessage): number {
			return message.role === "assistant" &&
				!contentOnly &&
				(model === undefined || replay === undefined || matchesModel(message, model))
				? primitives.calculateContextTokens(message.usage)
				: 0;
		},
		total(projected: readonly DurableMessage[], measured = 0): number {
			// A measured assistant may be the tool round that is asking for this
			// estimate. Do not charge synthetic results for its still-running tools.
			const messages = pairToolResults(projected, measured === 0, omittedCalls).map(
				forEstimate,
			);
			if (contentOnly) {
				return messages.reduce(
					(total, message) => total + contentEstimate(contentOnlyMessage(message)),
					0,
				);
			}
			if (replay === undefined) {
				return messages
					.slice(measured > 0 ? 1 : 0)
					.reduce(
						(total, message) =>
							total + primitives.estimateMessageTokens(message, model),
						measured,
					);
			}
			if (messages.length === 0) {
				return measured;
			}
			const anchor = measured > 0 ? messages[0] : undefined;
			// Provider usage includes the anchor's visible output but not its replay signatures.
			const content =
				anchor === undefined
					? 0
					: (primitives.estimateContentTokens?.(anchor, model) ??
						replay([contentOnlyMessage(anchor)], options));
			return measured + replay(messages, options) - content;
		},
	};
}

function assistantToolIds(messages: readonly DurableMessage[]): readonly string[] {
	return messages.flatMap((message) =>
		message.role === "assistant"
			? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
			: [],
	);
}

/** Match Durable's compaction estimate: only usage measured after the latest head
 * includes its reset or summary. Older retained messages contribute estimates only. */
export async function activeContextUsage(
	tx: Tx,
	conversationId: ConversationId,
	primitives: TokenEstimates,
	model?: Model<Api> | null,
): Promise<number> {
	const anchors = new UsageAnchors();
	const usage = usageEstimate(primitives, model);
	const tail: {
		readonly id: EntryId;
		readonly messages: readonly DurableMessage[];
		readonly edited?: EntryRecord;
	}[] = [];
	let head: EntryRecord | undefined;
	let lead: readonly DurableMessage[] = [];
	let summary: ReturnType<typeof storedProviderSummary>;
	function total(anchor: UsageAnchors["verified"]): number {
		const boundaryEntry = summary?.boundaryEntry;
		const projected = anchor === undefined ? [...lead] : [];
		const end = anchor?.tailIndex ?? tail.length - 1;
		const start = anchor?.index ?? 0;
		for (let index = end; index >= 0; index--) {
			const item = tail[index];
			if (item === undefined) {
				continue;
			}
			const { id, messages, edited } = item;
			if (edited !== undefined) {
				usage.recordEditedCalls(edited, messages);
			}
			projected.push(...(index === end && start > 0 ? messages.slice(start) : messages));
			if (summary !== undefined && id === boundaryEntry) {
				projected.push(summary.boundary);
			}
		}
		return usage.total(projected, anchor?.measured);
	}
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId, order: "descending" }, 256, cursor);
		for (const entry of page.items) {
			if (head?.head !== undefined && entry.id < head.head) {
				return total(anchors.atWindowStart());
			}
			anchors.remember(entry);
			if (entry.head === undefined) {
				const contribution = anchors.contribute(entry);
				const { messages, edited } = contribution;
				if (head === undefined) {
					anchors.consider(entry, contribution, tail.length, usage.measure);
				}
				tail.push({ id: entry.id, messages, ...(edited ? { edited: entry } : {}) });
			} else if (head === undefined) {
				head = entry;
				anchors.boundWindow(entry.head);
				summary = storedProviderSummary(entry);
				lead = anchors.contribute(entry, summary?.messages).messages;
				if (summary !== undefined && summary.boundaryEntry === entry.id) {
					lead = [...lead, summary.boundary];
				}
			} else {
				anchors.discard(entry.id);
			}
			const anchor = anchors.verified;
			if (anchor !== undefined) {
				return total(anchor);
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return total(anchors.atWindowStart());
}

function capacityModeLines(budget: DurableBudget, used: number | undefined): readonly string[] {
	if (budget.state === "disabled") {
		return ["Automatic rollover: disabled"];
	}
	if (budget.state === "unsupported") {
		let reason: string;
		if (budget.contextWindow !== undefined && budget.contextWindow < MIN_USABLE_TOKENS) {
			reason = `context window ${formatCount(budget.contextWindow)} tokens is below the ${formatCount(MIN_USABLE_TOKENS)}-token minimum`;
		} else if (budget.usable !== undefined) {
			reason = `usable budget ${formatCount(Math.max(0, budget.usable))} tokens is below the ${formatCount(MIN_USABLE_TOKENS)}-token minimum`;
		} else {
			reason = `below the ${formatCount(MIN_USABLE_TOKENS)}-token minimum`;
		}
		return [
			`Automatic rollover: unsupported (${reason}; native compaction applies)`,
			...(budget.reserveTokens === undefined
				? []
				: [`Reserve: ${formatCount(budget.reserveTokens)} tokens`]),
		];
	}
	if (budget.state === "unknown") {
		return [
			budget.contextWindow === undefined
				? "Automatic rollover: unknown until the active model context window is known"
				: "Automatic rollover: unknown without a valid compaction reserve",
		];
	}
	if (
		budget.rolloverLine !== undefined &&
		budget.reserveTokens !== undefined &&
		budget.contextWindow !== undefined
	) {
		const lines = [`Rollover line: ${formatCount(budget.rolloverLine)} tokens`];
		if (used !== undefined) {
			lines.push(
				`Remaining until rollover: ${formatCount(Math.max(0, budget.rolloverLine - used))} tokens`,
			);
		}
		lines.push(`Reserve: ${formatCount(budget.reserveTokens)} tokens`);
		return lines;
	}
	return [
		"Automatic rollover: enabled (rollover line unknown without resolved compaction settings)",
	];
}

function appendCapacityLines(
	lines: string[],
	budget: DurableBudget,
	used: number | undefined,
): void {
	const window = budget.contextWindow;
	lines.push(
		window === undefined
			? "Context capacity: unknown"
			: `Context capacity: ${formatCount(window)} tokens`,
		used === undefined
			? "Active context usage: unknown"
			: `Active context usage: ${formatCount(used)} tokens`,
		used === undefined || window === undefined
			? "Remaining tokens: unknown"
			: `Remaining tokens: ${formatCount(Math.max(0, window - used))}`,
		...capacityModeLines(budget, used),
	);
}

function cumulativeUsageTokens(
	primitives: PosthorseDurablePrimitives,
	usage:
		| Readonly<{
				readonly models: Readonly<Record<string, unknown>>;
				readonly tools: Readonly<Record<string, unknown>>;
		  }>
		| undefined,
): number {
	if (usage === undefined) {
		return 0;
	}
	let total = 0;
	for (const bucket of [usage.models, usage.tools]) {
		for (const entry of Object.values(bucket)) {
			if (isUsageLike(entry)) {
				total += primitives.calculateContextTokens(entry);
			}
		}
	}
	return total;
}

function isUsageLike(
	value: unknown,
): value is Parameters<PosthorseDurablePrimitives["calculateContextTokens"]>[0] {
	return (
		isRecord(value) &&
		typeof value["input"] === "number" &&
		typeof value["output"] === "number" &&
		typeof value["cacheRead"] === "number" &&
		typeof value["cacheWrite"] === "number" &&
		typeof value["totalTokens"] === "number"
	);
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
	const models = resolveDurableModels(modelsOption, api.models);
	const model = resolveAgentModel(models, agent);
	const compaction = resolveCompaction(
		primitives,
		api,
		agent,
		peer,
		negotiated,
		compactionOption,
	);
	const window = resolveContextWindow(peer, model);
	const budget = durableBudget(compaction, window);
	const lines: string[] = [];
	const { UsageDoc: usageDoc } = primitives;
	const used = await api.commit(
		(tx) => activeContextUsage(tx, api.conversationId, primitives, model ?? null),
		context,
	);
	appendCapacityLines(lines, budget, used);
	if (budget.state === "enabled") {
		const providerSummary = effectiveProviderSummary(
			compaction.providerSummary,
			model,
			primitives.providerSummaryScope,
		);
		if (providerSummary !== undefined) {
			lines.push(`Provider summary: ${providerSummary}`);
		}
	}
	if (usageDoc !== undefined) {
		const usage = await api.snapshot(usageDoc, api.conversationId, context);
		const cumulative = cumulativeUsageTokens(primitives, usage);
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

function formatNotesLine(toolName: string, status: DurableToolStatus): string | undefined {
	if (status === "unavailable") {
		return undefined;
	}
	return `Task notes: use ${formatDurableToolReference(toolName, status)} to record the goal, decisions, and progress.`;
}

function formatHistoryLine(
	agent: Agent<ToolRegistration>,
	negotiated: NegotiatedPosthorseComposition,
): string | undefined {
	if (negotiated.historyDelegateTools.length > 0) {
		const available = negotiated.historyDelegateTools.flatMap((name) => {
			const status = durableToolStatus(agent, name);
			return status === "unavailable" ? [] : [formatDurableToolReference(name, status)];
		});
		if (available.length === 0) {
			return undefined;
		}
		return `Earlier entries remain retrievable through ${available.join(" and ")}.`;
	}
	if (!negotiated.registerHistoryTool) {
		return undefined;
	}
	const status = durableToolStatus(agent, negotiated.historyToolName);
	if (status === "unavailable") {
		return undefined;
	}
	return `History: use ${formatDurableToolReference(negotiated.historyToolName, status)} to search or read earlier turns.`;
}

function formatResetLine(
	agent: Agent<ToolRegistration>,
	negotiated: NegotiatedPosthorseComposition,
): string | undefined {
	if (negotiated.resetDelegateTool !== undefined) {
		const status = durableToolStatus(agent, negotiated.resetDelegateTool);
		return status === "unavailable"
			? undefined
			: `${formatDurableToolReference(negotiated.resetDelegateTool, status)} is only when the person asks for a fresh context; never trigger it proactively.`;
	}
	const status = durableToolStatus(agent, negotiated.resetToolName);
	if (status !== "unavailable") {
		return `${formatDurableToolReference(negotiated.resetToolName, status)} is an optional clean reset when a fresh context helps.`;
	}
	return undefined;
}

function rolloverGuidance(
	budget: DurableBudget,
	providerSummary: DurableCompactionResolution["providerSummary"],
): string {
	if (budget.state === "disabled") {
		return "Automatic context rollover is disabled for this conversation.";
	}
	if (budget.state === "unsupported") {
		return durableUnsupportedGuidance(budget);
	}
	if (budget.contextWindow === undefined) {
		return "Automatic context rollover applies when the active model context window supports automatic rollover; the active model's context capacity is not known until the host resolves it.";
	}
	if (providerSummary !== undefined) {
		return `Automatic context rollover preserves a recent tail. Provider summary: ${providerSummary} on supported models.`;
	}
	return "Automatic context rollover preserves a recent tail without summarizing, so the context window is not a deadline.";
}

function contextRemainingGuidanceLine(status: DurableToolStatus): string | undefined {
	if (status === "unavailable") {
		return undefined;
	}
	return `Call ${formatDurableToolReference("get_context_remaining", status)} before reporting remaining capacity; never guess from response-token limits.`;
}

async function softReminderSentence(
	input: PromptInput<ToolRegistration>,
	primitives: PosthorseDurablePrimitives,
	compaction: DurableCompactionResolution,
	notesStatus: DurableToolStatus,
	budget: DurableBudget,
	context: PosthorseContext,
): Promise<string | undefined> {
	if (
		notesStatus === "unavailable" ||
		!compaction.enabled ||
		budget.state !== "enabled" ||
		!hostSoftReminderConfigured(compaction)
	) {
		return undefined;
	}
	try {
		const state = await input.read.snapshot(primitives.AgentDoc, input.conversationId, context);
		if (hostSoftReminderKey(state) === "") {
			// The host marked this budget's reminder suppressed; emit no reminder sentence.
			return undefined;
		}
	} catch (error) {
		if (isAbortError(error, context)) {
			throw error;
		}
		return undefined;
	}
	return "One routine task-note update reminder may arrive near the rollover line.";
}

function appendBudgetGuidance(lines: string[], budget: DurableBudget): void {
	if (budget.contextWindow !== undefined) {
		lines.push(
			`Configured context capacity: ${formatCount(budget.contextWindow)} tokens (not remaining space).`,
		);
	}
	if (budget.rolloverLine !== undefined) {
		lines.push(`The rollover line is ${formatCount(budget.rolloverLine)} tokens used.`);
	}
}

function promptModel(
	input: PromptInput<ToolRegistration> & { readonly model?: Model<Api> },
	configured: PosthorseDurableOptions["models"],
): Model<Api> | undefined {
	if (input.model !== undefined) {
		return input.model;
	}
	const models = configuredDurableModels(configured);
	return models === undefined ? undefined : resolveAgentModel(models, input.agent);
}

function appendRolloverTailGuidance(
	lines: string[],
	budget: DurableBudget,
	notesStatus: DurableToolStatus,
): void {
	if (budget.state === "disabled") {
		return;
	}
	if (budget.state === "unsupported") {
		const restore =
			notesStatus === "unavailable"
				? "After compaction or a manual reset, verify live state before stateful or external work."
				: "After compaction or a manual reset, restore relevant notes and todos, then verify live state before stateful or external work.";
		lines.push(`${restore} History keeps prior turns; handoffs record inputs, not progress.`);
		return;
	}
	const afterRollover =
		notesStatus === "unavailable"
			? "After rollover, verify live state before stateful or external work."
			: "After rollover, restore relevant notes and todos, then verify live state before stateful or external work.";
	lines.push(
		'Do not reduce scope, skip steps or verification, or write a final summary because rollover is near, and do not wait for the user to say "continue". Finish when the requested work and its verification are complete, or report a genuine blocker.',
		`${afterRollover} History keeps prior turns; automatic handoffs record inputs, not progress.`,
	);
}

async function renderGuidanceSection(
	input: PromptInput<ToolRegistration>,
	primitives: PosthorseDurablePrimitives,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	options: Pick<PosthorseDurableOptions, "compaction" | "models">,
	context: PosthorseContext,
): Promise<string | undefined> {
	const agent = input.agent;
	const lines: string[] = [];
	const notesStatus = durableToolStatus(agent, negotiated.notesToolName);
	let budget: DurableBudget | undefined;
	if (negotiated.compactionMode !== "off") {
		const compaction = resolveCompaction(
			primitives,
			input,
			agent,
			peer,
			negotiated,
			options.compaction,
		);
		const model = promptModel(input, options.models);
		budget = durableBudget(compaction, resolveContextWindow(peer, model));
		const providerSummary =
			budget.state === "enabled"
				? effectiveProviderSummary(
						compaction.providerSummary,
						model,
						primitives.providerSummaryScope,
					)
				: undefined;
		lines.push(rolloverGuidance(budget, providerSummary));
		appendBudgetGuidance(lines, budget);
		const reminder = await softReminderSentence(
			input,
			primitives,
			compaction,
			notesStatus,
			budget,
			context,
		);
		if (reminder !== undefined) {
			lines.push(reminder);
		}
	}
	const notesLine = formatNotesLine(negotiated.notesToolName, notesStatus);
	if (notesLine !== undefined) {
		lines.push(notesLine);
	}
	const historyLine = formatHistoryLine(agent, negotiated);
	if (historyLine !== undefined) {
		lines.push(historyLine);
	}
	const resetLine = formatResetLine(agent, negotiated);
	if (resetLine !== undefined) {
		lines.push(resetLine);
	}
	const remainingLine = contextRemainingGuidanceLine(
		durableToolStatus(agent, "get_context_remaining"),
	);
	if (remainingLine !== undefined) {
		lines.push(remainingLine, "No routine budget checks are needed.");
	}
	if (budget !== undefined) {
		appendRolloverTailGuidance(lines, budget, notesStatus);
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
	const toolOptions = { ...options, direct: negotiated.directTools };

	if (negotiated.registerNotesTool) {
		tools.push(createDurableNotesTool(primitives, docs, negotiated.notesToolName, toolOptions));
	}
	if (negotiated.registerHistoryTool) {
		tools.push(createDurableHistoryTool(primitives, negotiated.historyToolName, toolOptions));
	}
	if (negotiated.registerResetTool) {
		tools.push(
			createResetTool(primitives, peer, negotiated, negotiated.resetToolName, toolOptions),
		);
	}
	if (negotiated.registerContextRemainingTool) {
		tools.push(createContextRemainingTool(primitives, peer, negotiated, toolOptions));
	}

	const guidanceSection = primitives.section(negotiated.sectionKey, (input, context) =>
		renderGuidanceSection(input, primitives, peer, negotiated, options, context),
	);
	const requestHook =
		negotiated.compactionMode === "off"
			? undefined
			: createBeforeRequestHook(
					primitives,
					docs,
					negotiated,
					options.roamInputHelpers,
					options,
				);
	const hooks =
		negotiated.compactionMode === "off"
			? []
			: [
					createBeforeCompactHook(
						primitives,
						docs,
						negotiated,
						options.roamInputHelpers,
						options,
					),
					...(requestHook === undefined ? [] : [requestHook]),
				];

	return primitives.defineExtension({
		name: extensionName,
		tools,
		sections: [guidanceSection],
		hooks,
	});
}
