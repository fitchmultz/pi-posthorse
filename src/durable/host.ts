import type { Api, Message, Model, Models, SystemMessage, Tool } from "@earendil-works/pi-ai";
import type {
	getCurrentTools as getTranscriptTools,
	normalizeContext as normalizeToolContext,
	resolveTranscript as resolveSystemPlacement,
	resolveTranscriptTools as resolveToolPlacement,
	TranscriptToolSupport,
} from "@earendil-works/pi-ai/utils/transcript";
import type {
	Agent,
	ContextEdit,
	EntryId,
	EntryRecord,
	JsonObject,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import {
	MIN_USABLE_TOKENS,
	budgetState,
	formatCount,
	isRecord,
	unknownArray,
} from "../core-contracts.ts";
import { fastJsonEqual } from "../json-equality.ts";
import type {
	NegotiatedPosthorseComposition,
	PosthorsePeerCapabilitiesV1,
} from "../peer-contract.ts";
import type {
	CompactionFallback,
	CompactionProviderSummary,
	ContextToolBudget,
	DeferredPayload,
	DurableMessage,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
} from "./types.ts";

const EXCLUDED_STOP_REASONS = new Set(["aborted", "error", "deferred"]);

export function matchesModel(
	identity: { readonly provider: string; readonly api: string; readonly model: string },
	model: Model<Api>,
): boolean {
	const underlying: unknown = Reflect.get(model, "underlyingProvider");
	return (
		identity.provider === (underlying ?? model.provider) &&
		identity.api === model.api &&
		identity.model === model.id
	);
}

export function rememberEdits(entry: EntryRecord, edits: Map<EntryId, ContextEdit>): void {
	for (const edit of entry.edits?.toReversed() ?? []) {
		if (!edits.has(edit.target)) {
			edits.set(edit.target, edit);
		}
	}
}

export function applyEntryContribution(
	entry: EntryRecord,
	edit: ContextEdit | undefined,
): readonly DurableMessage[] {
	if (edit?.action === "omit") {
		return [];
	}
	const raw = edit?.action === "replace" ? edit.messages : (entry.model ?? []);
	return raw.filter(
		(message) => message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason),
	);
}

function earliestToolResults(
	messages: readonly DurableMessage[],
	from: number,
): ReadonlyMap<string, Extract<DurableMessage, { role: "toolResult" }>> {
	const results = new Map<string, Extract<DurableMessage, { role: "toolResult" }>>();
	for (let next = from; next < messages.length; next++) {
		const candidate = messages[next];
		if (candidate?.role === "assistant") {
			break;
		}
		if (candidate?.role === "toolResult" && !results.has(candidate.toolCallId)) {
			results.set(candidate.toolCallId, candidate);
		}
	}
	return results;
}

/** A result-only contribution replays the first result per call, in the
 * assistant's call order rather than in the contribution's own order. */
export function sameContextContribution(
	left: readonly DurableMessage[],
	right: readonly DurableMessage[],
): boolean {
	if (fastJsonEqual(left, right, "structural")) {
		return true;
	}
	if (
		left.some((message) => message.role !== "toolResult") ||
		right.some((message) => message.role !== "toolResult")
	) {
		return false;
	}
	const before = earliestToolResults(left, 0);
	const after = earliestToolResults(right, 0);
	return (
		before.size === after.size &&
		before
			.entries()
			.every(([callId, result]) => fastJsonEqual(result, after.get(callId), "structural"))
	);
}

/** Project Durable's tool exchanges; compacted recovery records omit synthetic missing results. */
export function pairToolResults(
	messages: readonly DurableMessage[],
	includeMissing: boolean,
	omittedCalls?: ReadonlySet<string>,
): DurableMessage[] {
	const paired: DurableMessage[] = [];
	let activeCalls = new Set<string>();
	for (const [index, message] of messages.entries()) {
		if (message.role === "toolResult") {
			if (
				omittedCalls !== undefined &&
				!activeCalls.has(message.toolCallId) &&
				!omittedCalls.has(message.toolCallId)
			) {
				paired.push(message);
			}
			continue;
		}
		paired.push(message);
		if (message.role !== "assistant") {
			continue;
		}
		const calls = message.content.filter((block) => block.type === "toolCall");
		activeCalls = new Set(calls.map((call) => call.id));
		if (calls.length === 0) {
			continue;
		}
		const results = earliestToolResults(messages, index + 1);
		for (const call of calls) {
			const result = results.get(call.id);
			if (result !== undefined) {
				paired.push(result);
			} else if (includeMissing) {
				paired.push({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [
						{
							type: "text",
							text: "Tool result unavailable: history ends before this call completed.",
						},
					],
					isError: true,
					details: { reason: "missing_result" },
					timestamp: message.timestamp,
				});
			}
		}
	}
	return paired;
}

function isStoredMedia(part: unknown): part is DeferredPayload {
	return (
		isRecord(part) &&
		part["data"] === undefined &&
		part["source"] === undefined &&
		typeof part["blobRef"] === "string"
	);
}

/** Estimators need media metadata, never the bytes behind a stored reference. */
export function forEstimate(message: DurableMessage): Message {
	if (message.role === "assistant" || message.role === "system") {
		return message;
	}
	if (typeof message.content === "string") {
		return { ...message, role: "user", content: message.content };
	}
	const content = message.content.map((part) =>
		isStoredMedia(part) ? { ...part, data: "" } : part,
	);
	return { ...message, content };
}

type ResolvedPolicy = {
	readonly enabled: boolean;
	readonly reserveTokens: number;
	readonly providerSummary: CompactionProviderSummary;
	readonly softReminder?: unknown;
};

function isPolicy(value: unknown): value is ResolvedPolicy {
	return (
		isRecord(value) &&
		typeof value["enabled"] === "boolean" &&
		typeof value["reserveTokens"] === "number" &&
		Number.isFinite(value["reserveTokens"]) &&
		value["reserveTokens"] >= 0 &&
		(value["providerSummary"] === "off" ||
			value["providerSummary"] === "auto" ||
			value["providerSummary"] === "prefix" ||
			value["providerSummary"] === "window")
	);
}

export function supportsAutoProviderSummary(host: object): boolean {
	return Reflect.get(host, "SUPPORTS_AUTO_PROVIDER_SUMMARY") === true;
}

export function hostCompactionPolicy(
	holder: unknown,
	supportsAuto = false,
): ResolvedPolicy | undefined {
	if (!isRecord(holder)) {
		return undefined;
	}
	const raw: unknown = Reflect.get(holder, "policy");
	const policy =
		isRecord(raw) && raw["providerSummary"] === undefined
			? { ...raw, providerSummary: "off" }
			: raw;
	if (!isPolicy(policy)) {
		return;
	}
	return policy.providerSummary === "auto" && !supportsAuto
		? { ...policy, providerSummary: "off" }
		: policy;
}

function firstDefined<T>(values: readonly (T | undefined)[]): T | undefined {
	for (const value of values) {
		if (value !== undefined) {
			return value;
		}
	}
	return undefined;
}

function modelOverrideFor(settings: CompactionFallback | undefined, modelKey: string | undefined) {
	return modelKey === undefined ? undefined : settings?.modelOverrides?.[modelKey];
}

function resolveCompactionEnabled(
	conversation: CompactionFallback | undefined,
	harness: CompactionFallback | undefined,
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

export type DurableCompactionResolution = {
	readonly enabled: boolean;
	readonly reserveTokens: number | undefined;
	readonly providerSummary?: "auto" | "prefix" | "window";
	readonly softReminder?: unknown;
};

export function resolveDurableModels(
	configured: Models | (() => Models) | undefined,
	fallback: Models,
): Models {
	return configuredDurableModels(configured) ?? fallback;
}

export function configuredDurableModels(
	configured: Models | (() => Models) | undefined,
): Models | undefined {
	if (configured === undefined) {
		return undefined;
	}
	return typeof configured === "function" ? configured() : configured;
}

export function resolveAgentModel(
	models: Models,
	agent: Pick<Agent, "model">,
): Model<Api> | undefined {
	return agent.model === undefined
		? undefined
		: models.getModel(agent.model.provider, agent.model.modelId);
}

export function resolveAgentCompaction(
	holder: unknown,
	agent: Agent<ToolRegistration>,
	peer: PosthorsePeerCapabilitiesV1,
	negotiated: NegotiatedPosthorseComposition,
	configured: PosthorseDurableOptions["compaction"],
	supportsAuto: boolean | undefined,
): DurableCompactionResolution {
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
	const conversation = agent.compaction;
	const layers: readonly (CompactionFallback | undefined)[] = [
		modelOverrideFor(conversation, modelKey),
		modelOverrideFor(harness, modelKey),
		conversation,
		harness,
	];
	const enabled = resolveCompactionEnabled(conversation, harness, modelKey, peer, negotiated);
	const providerSummary = firstDefined(layers.map((layer) => layer?.providerSummary));
	return {
		enabled,
		reserveTokens:
			firstDefined(layers.map((layer) => layer?.reserveTokens)) ??
			peer.contextBudget?.reserveTokens,
		softReminder: firstDefined(layers.map((layer) => layer?.softReminder)),
		...(enabled &&
		(providerSummary === "prefix" ||
			providerSummary === "window" ||
			(providerSummary === "auto" && supportsAuto === true))
			? { providerSummary }
			: {}),
	};
}

export function effectiveProviderSummary(
	requested: DurableCompactionResolution["providerSummary"],
	model: Model<Api> | undefined,
	scope: PosthorseDurablePrimitives["providerSummaryScope"],
): DurableCompactionResolution["providerSummary"] {
	if (requested === undefined || model === undefined || scope === undefined) {
		return undefined;
	}
	const supported = scope(model);
	return supported !== undefined && (requested === "auto" || requested === supported)
		? requested
		: undefined;
}

export function withDefaultCompactionReserve(
	compaction: DurableCompactionResolution,
	defaultReserveTokens: number | undefined,
): DurableCompactionResolution {
	if (compaction.reserveTokens !== undefined || defaultReserveTokens === undefined) {
		return compaction;
	}
	return { ...compaction, reserveTokens: defaultReserveTokens };
}

type DurableBudgetState = "disabled" | "unsupported" | "unknown" | "enabled";
export type DurableBudget = {
	readonly contextWindow: number | undefined;
	readonly reserveTokens: number | undefined;
	readonly state: DurableBudgetState;
	readonly usable: number | undefined;
	readonly rolloverLine: number | undefined;
};

function validContextWindow(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function resolveContextWindow(
	peer: PosthorsePeerCapabilitiesV1,
	model: Pick<Model<Api>, "contextWindow"> | undefined,
): number | undefined {
	return validContextWindow(model?.contextWindow) ?? peer.contextBudget?.contextWindow;
}

function validReserveTokens(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function durableBudget(
	compaction: Pick<DurableCompactionResolution, "enabled" | "reserveTokens">,
	contextWindow: number | undefined,
): DurableBudget {
	const window = validContextWindow(contextWindow);
	const reserve = validReserveTokens(compaction.reserveTokens);
	const usable = window !== undefined && reserve !== undefined ? window - reserve : undefined;
	if (!compaction.enabled) {
		return {
			contextWindow: window,
			reserveTokens: reserve,
			state: "disabled",
			usable,
			rolloverLine: undefined,
		};
	}
	if (window === undefined || (compaction.reserveTokens !== undefined && reserve === undefined)) {
		return {
			contextWindow: window,
			reserveTokens: reserve,
			state: "unknown",
			usable: undefined,
			rolloverLine: undefined,
		};
	}
	if (reserve === undefined || usable === undefined) {
		return {
			contextWindow: window,
			reserveTokens: undefined,
			state: window < MIN_USABLE_TOKENS ? "unsupported" : "enabled",
			usable: undefined,
			rolloverLine: undefined,
		};
	}
	const state = budgetState(true, usable);
	return {
		contextWindow: window,
		reserveTokens: reserve,
		state,
		usable,
		rolloverLine: state === "enabled" ? usable + 1 : undefined,
	};
}

export function durableUnsupportedGuidance(budget: DurableBudget): string {
	const window = budget.contextWindow;
	const reserve = budget.reserveTokens;
	const usable = budget.usable === undefined ? undefined : Math.max(0, budget.usable);
	const remedy =
		window !== undefined && window < MIN_USABLE_TOKENS
			? `The model's context window is under ${formatCount(MIN_USABLE_TOKENS)} tokens, so lowering reserveTokens cannot make it usable. Use a larger-context model.`
			: "Lower compaction reserveTokens or use a larger-context model.";
	let details: string;
	if (window !== undefined && reserve !== undefined && usable !== undefined) {
		details = `The model's context window (${formatCount(window)} tokens) minus compaction reserveTokens (${formatCount(reserve)}) leaves ${formatCount(usable)} usable tokens; Posthorse needs at least ${formatCount(MIN_USABLE_TOKENS)}. `;
	} else if (usable !== undefined) {
		details = `Usable context (${formatCount(usable)} tokens) is below the ${formatCount(MIN_USABLE_TOKENS)}-token minimum. `;
	} else if (window !== undefined) {
		details = `The model's context window (${formatCount(window)} tokens) is below the ${formatCount(MIN_USABLE_TOKENS)}-token usable minimum. `;
	} else {
		details = `Usable context is below the ${formatCount(MIN_USABLE_TOKENS)}-token minimum. `;
	}
	return `Posthorse: unsupported configuration. ${details}Automatic Posthorse rollover and task-note reminders are off for this model, so native compaction applies. ${remedy}`;
}

export type DurableToolStatus = "direct" | "callable" | "deferred" | "unavailable";

const CODEMODE_TOOL_NAME = "codemode";
const TOOL_SEARCH_TOOL_NAME = "tool_search";

function hasScriptExecutor(agent: Pick<Agent, "tools">): boolean {
	return agent.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME);
}

function hasToolSearch(agent: Pick<Agent, "tools" | "callable">): boolean {
	return (
		agent.tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME) ||
		(hasScriptExecutor(agent) &&
			agent.callable.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME))
	);
}

export function durableToolStatus(
	agent: Pick<Agent, "tools" | "callable" | "deferred">,
	name: string,
): DurableToolStatus {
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

export function formatDurableToolReference(
	name: string,
	status: DurableToolStatus | undefined,
	detail?: string,
): string {
	const parts: string[] = [];
	if (status === "deferred") {
		parts.push("deferred");
	} else if (status === "callable") {
		parts.push("callable via tool scripts");
	}
	if (detail !== undefined) {
		parts.push(detail);
	}
	return parts.length === 0 ? name : `${name} (${parts.join("; ")})`;
}

function isMessageEstimator(
	value: unknown,
): value is PosthorseDurablePrimitives["estimateMessageTokens"] {
	return typeof value === "function";
}

function isReplayEstimator(
	value: unknown,
): value is NonNullable<PosthorseDurablePrimitives["calculateReplayContextTokens"]> {
	return typeof value === "function";
}

function isSummaryScopeProbe(
	value: unknown,
): value is NonNullable<PosthorseDurablePrimitives["providerSummaryScope"]> {
	return typeof value === "function";
}

function isToolBudgetProjector(value: unknown): value is (
	messages: readonly DurableMessage[],
	model: Model<Api>,
	options: {
		readonly receiptIndex?: number;
		readonly isEarlierReceipt: (index: number) => boolean;
	},
) => ReturnType<ContextToolBudget> {
	return typeof value === "function";
}

function isContextToolSupportProbe(
	value: unknown,
): value is (model: Model<Api>) => TranscriptToolSupport | undefined {
	return typeof value === "function";
}

function legacyToolSupport(model: Model<Api>): TranscriptToolSupport | undefined {
	const compat: unknown = model.compat;
	const flags = isRecord(compat) ? compat : {};
	const mid = flags["supportsMidConvoSystemMessages"] === true;
	switch (model.api) {
		case "mistral-conversations":
		case "bedrock-converse-stream":
		case "google-generative-ai":
		case "google-vertex":
		case "google-interactions":
			return "none";
		case "anthropic-messages":
			return mid && flags["supportsMidConvoToolChanges"] === true ? "changes" : "none";
		case "openai-completions":
			return mid && flags["supportsMidConvoToolAdditions"] === true ? "additions" : "none";
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses":
			if (mid && flags["supportsAdditionalTools"] === true) {
				return "changes";
			}
			return mid && flags["supportsToolSearch"] === true ? "additions" : "none";
		case "pi-messages":
		default:
			return undefined;
	}
}

type LegacyTranscriptTools = {
	readonly getCurrentTools: typeof getTranscriptTools;
	readonly normalizeContext: typeof normalizeToolContext;
	readonly resolveTranscript: typeof resolveSystemPlacement;
	readonly resolveTranscriptTools: typeof resolveToolPlacement;
};

function keepsNativeAnthropicTools(
	messages: readonly DurableMessage[],
	{ normalizeContext, resolveTranscript }: LegacyTranscriptTools,
): boolean {
	const first = messages[0];
	if (first?.role !== "system") {
		return false;
	}
	if ((first.toolsAdded?.length ?? 0) > 0) {
		return true;
	}
	const leading = [];
	for (const message of messages) {
		if (message.role !== "system") {
			break;
		}
		leading.push(message);
	}
	const normalized = resolveTranscript(normalizeContext({ messages: leading }), true).messages[0];
	return normalized?.role === "system" && (normalized.toolsAdded?.length ?? 0) > 0;
}

function matchesAdditionPrefix(
	messages: readonly DurableMessage[],
	receipt: number,
	current: ReturnType<typeof resolveToolPlacement>,
	resolve: typeof resolveToolPlacement,
): boolean {
	const previous = resolve(messages.slice(0, receipt), "additions");
	if (!fastJsonEqual(previous.requestTools, current.requestTools, "structural")) {
		return false;
	}
	if (previous.foldedSystemMessages >= current.foldedSystemMessages) {
		return true;
	}
	let ordinal = 0;
	for (let index = 0; index < receipt && ordinal < current.foldedSystemMessages; index++) {
		const message = messages[index];
		if (
			message?.role === "system" &&
			++ordinal > previous.foldedSystemMessages &&
			hasToolDelta(message)
		) {
			return false;
		}
	}
	return true;
}

function compatibleLegacyReceipt(
	messages: readonly DurableMessage[],
	receiptIndex: number,
	isEarlierReceipt: (index: number) => boolean,
	transcript: LegacyTranscriptTools,
	placement: ReturnType<typeof resolveToolPlacement>,
	mode: "none" | "additions",
): number | undefined {
	const { getCurrentTools, resolveTranscriptTools } = transcript;
	if (
		mode === "additions" &&
		matchesAdditionPrefix(messages, receiptIndex, placement, resolveTranscriptTools)
	) {
		return receiptIndex;
	}
	const candidate = matchingCatalogReceipt(
		messages,
		receiptIndex,
		(index) => (index === receiptIndex ? mode === "none" : isEarlierReceipt(index)),
		getCurrentTools,
		placement.requestTools,
	);
	if (
		candidate !== undefined &&
		(mode === "none" ||
			matchesAdditionPrefix(messages, candidate, placement, resolveTranscriptTools))
	) {
		return candidate;
	}
	return undefined;
}

export function messageProviderSummary(
	lead: DurableMessage | undefined,
): SummaryPayload | undefined {
	const summary: unknown = lead?.role === "system" && Reflect.get(lead, "providerSummary");
	const mode = isRecord(summary) && summary["scope"] === "window" ? "window" : "prefix";
	return isSummaryPayload(summary, mode) ? summary : undefined;
}

function legacyCatalogBudget(
	transcript: LegacyTranscriptTools,
	support: TranscriptToolSupport,
	model: Model<Api>,
): ContextToolBudget {
	return (messages, receiptIndex, isEarlierReceipt) => {
		const summary = messageProviderSummary(messages[0]);
		if (summary !== undefined && matchesModel(summary, model)) {
			return { messages, receiptIndex };
		}
		if (support === "changes" && keepsNativeAnthropicTools(messages, transcript)) {
			return { messages, receiptIndex };
		}
		const mode = support === "additions" ? support : "none";
		const placement = transcript.resolveTranscriptTools(messages, mode);
		const compatible =
			receiptIndex === undefined
				? undefined
				: compatibleLegacyReceipt(
						messages,
						receiptIndex,
						isEarlierReceipt,
						transcript,
						placement,
						mode,
					);
		return {
			messages: projectLegacyTools(messages, placement, compatible),
			receiptIndex: compatible === undefined ? undefined : 0,
		};
	};
}

function projectLegacyTools(
	messages: readonly DurableMessage[],
	{ requestTools, foldedSystemMessages }: ReturnType<typeof resolveToolPlacement>,
	compatible: number | undefined,
): DurableMessage[] {
	// Keep declarations sent inline. A compatible receipt already includes
	// the top-level catalog and every declaration in its measured prefix.
	const projected: DurableMessage[] = [];
	let ordinal = 0;
	for (const [index, message] of messages.entries()) {
		const folded = message.role === "system" && ++ordinal <= foldedSystemMessages;
		if (compatible !== undefined && index < compatible) {
			continue;
		}
		if (message.role !== "system" || !folded) {
			projected.push(message);
		} else {
			const { toolsAdded: _added, toolsRemoved: _removed, ...withoutTools } = message;
			projected.push(
				compatible === undefined && ordinal === 1 && requestTools.length > 0
					? { ...withoutTools, toolsAdded: requestTools }
					: withoutTools,
			);
		}
	}
	return projected;
}

function matchingCatalogReceipt(
	messages: readonly DurableMessage[],
	newest: number,
	isEligible: (index: number) => boolean,
	getCurrentTools: typeof getTranscriptTools,
	current: readonly Tool[],
): number | undefined {
	let tools: Tool[] = [];
	let matches: boolean | undefined;
	let compatible: number | undefined;
	for (let index = 0; index <= newest; index++) {
		const message = messages[index];
		if (message === undefined) {
			break;
		}
		if (hasToolDelta(message)) {
			const snapshot = { role: "system", toolsAdded: tools };
			tools = getCurrentTools([snapshot, message]);
			matches = undefined;
		} else if (isEligible(index)) {
			matches ??= fastJsonEqual(tools, current, "structural");
			if (matches) {
				compatible = index;
			}
		}
	}
	return compatible;
}

export function hasToolDelta(message: DurableMessage): boolean {
	return (
		message.role === "system" &&
		((message.toolsAdded?.length ?? 0) > 0 || (message.toolsRemoved?.length ?? 0) > 0)
	);
}

export function usageEntryBaseline(
	entry: EntryRecord,
	hasHead: boolean,
): SystemMessage | null | false | undefined {
	const isSystem = (message: DurableMessage): message is SystemMessage =>
		message.role === "system";
	if (entry.kind === "pi.system") {
		return entry.model?.find(isSystem) ?? null;
	}
	// Without a head, Durable's baseline scan stops even at raw system
	// messages a later edit removed.
	if (
		!hasHead &&
		(entry.model?.some(isSystem) === true ||
			entry.edits?.some(
				(edit) => edit.action === "replace" && edit.messages.some(isSystem),
			) === true)
	) {
		return false;
	}
	return undefined;
}

function contextToolBudget(
	host: object,
	transcript: LegacyTranscriptTools | undefined,
	modelCapabilities: object,
): NonNullable<PosthorseDurablePrimitives["contextToolBudget"]> {
	const contextSupport: unknown = Reflect.get(host, "getContextToolSupport");
	const project: unknown = Reflect.get(host, "projectToolBudget");
	if (!isContextToolSupportProbe(contextSupport) || !isToolBudgetProjector(project)) {
		const inline: unknown = Reflect.get(modelCapabilities, "getMidConvoToolSupport");
		return (model) => {
			const fallback = legacyToolSupport(model);
			if (transcript === undefined || fallback === undefined) {
				return;
			}
			const support = isContextToolSupportProbe(inline)
				? (inline(model) ?? fallback)
				: fallback;
			if (support === "changes" && model.api !== "anthropic-messages") {
				return;
			}
			// Responses adapters collapse system updates before tool search without mid-conversation instructions.
			return legacyCatalogBudget(
				transcript,
				support === "changes" ? support : fallback,
				model,
			);
		};
	}
	return (model) => {
		if (contextSupport(model) === undefined) {
			return;
		}
		return (messages, receiptIndex, isEarlierReceipt) =>
			project(messages, model, {
				...(receiptIndex === undefined ? {} : { receiptIndex }),
				isEarlierReceipt,
			});
	};
}

/** Durable and Roam name the replay estimator like pi-ai's unrelated Usage calculator. */
export function hostContextPrimitives(
	host: object,
	fallback: PosthorseDurablePrimitives["estimateMessageTokens"],
	transcript?: LegacyTranscriptTools,
	modelCapabilities: object = host,
): Pick<
	PosthorseDurablePrimitives,
	| "estimateMessageTokens"
	| "estimateContentTokens"
	| "calculateReplayContextTokens"
	| "contextToolBudget"
	| "providerSummaryScope"
	| "supportsAutoProviderSummary"
> {
	const message: unknown = Reflect.get(host, "estimateMessageTokens");
	const content: unknown = Reflect.get(host, "estimateContentTokens");
	const replay: unknown = Reflect.get(host, "calculateContextTokens");
	const scope: unknown = Reflect.get(host, "getProviderSummaryScope");
	return {
		supportsAutoProviderSummary: supportsAutoProviderSummary(host),
		contextToolBudget: contextToolBudget(host, transcript, modelCapabilities),
		estimateMessageTokens: isMessageEstimator(message) ? message : fallback,
		...(isMessageEstimator(content) ? { estimateContentTokens: content } : {}),
		...(isReplayEstimator(replay) ? { calculateReplayContextTokens: replay } : {}),
		...(isSummaryScopeProbe(scope) ? { providerSummaryScope: scope } : {}),
	};
}

function isDeclaration(value: unknown): value is SystemMessage {
	return (
		isRecord(value) &&
		value["role"] === "system" &&
		typeof value["timestamp"] === "number" &&
		(typeof value["content"] === "string" ||
			unknownArray(value["content"])?.every(
				(part) =>
					isRecord(part) && part["type"] === "text" && typeof part["text"] === "string",
			) === true)
	);
}

export type ProviderSummaryRequest =
	| { readonly provider: "anthropic"; readonly mode: "prefix" }
	| { readonly provider: "openai-responses"; readonly mode: "window" };

export function isProviderSummaryRequest(value: unknown): value is ProviderSummaryRequest {
	return (
		isRecord(value) &&
		((value["provider"] === "anthropic" && value["mode"] === "prefix") ||
			(value["provider"] === "openai-responses" && value["mode"] === "window"))
	);
}

type SummaryPayload = JsonObject & {
	provider: string;
	api: string;
	model: string;
	block: JsonObject;
	scope: ProviderSummaryRequest["mode"];
	cacheIdentity?: string;
	outputTokens?: number;
	timestamp?: number;
};

// EntryRecord.data is already strict JSON. Keep that guarantee while narrowing
// its nested objects, including the opaque block that must be replayed unchanged.
function isJsonObject(value: unknown): value is JsonObject {
	return isRecord(value);
}

function optionalNumber(value: unknown): boolean {
	return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function isSummaryPayload(value: unknown, mode: SummaryPayload["scope"]): value is SummaryPayload {
	if (!isRecord(value) || !isRecord(value["block"])) {
		return false;
	}
	const content =
		mode === "prefix" ? value["block"]["content"] : value["block"]["encrypted_content"];
	return (
		value["scope"] === mode &&
		typeof value["provider"] === "string" &&
		typeof value["api"] === "string" &&
		typeof value["model"] === "string" &&
		value["block"]["type"] === "compaction" &&
		typeof content === "string" &&
		content.length > 0 &&
		(value["cacheIdentity"] === undefined || typeof value["cacheIdentity"] === "string") &&
		optionalNumber(value["outputTokens"]) &&
		optionalNumber(value["timestamp"])
	);
}

function summaryBlock(entry: unknown) {
	if (!isRecord(entry) || entry["kind"] !== "pi.compaction" || !isRecord(entry["data"])) {
		return;
	}
	const blocks = unknownArray(entry["data"]["providerSummary"]);
	const block = blocks?.length === 1 ? blocks[0] : undefined;
	if (
		!isJsonObject(block) ||
		block["type"] !== "providerSummary" ||
		typeof block["boundaryEntry"] !== "number" ||
		!Number.isSafeInteger(block["boundaryEntry"])
	) {
		return;
	}
	const { payload, leadingDeclarations, boundaryEntry } = block;
	if (!isProviderSummaryRequest(block) || !isSummaryPayload(payload, block.mode)) {
		return;
	}
	const declarations = unknownArray(leadingDeclarations);
	if (declarations === undefined || !declarations.every(isDeclaration)) {
		return;
	}
	return { payload, declarations, boundaryEntry };
}

/** Whether a Durable compaction entry carries a valid persisted provider-summary block. */
export function hasStoredProviderSummary(entry: unknown): boolean {
	return summaryBlock(entry) !== undefined;
}

/** Native checkpoints store a block instead of model messages. Restore the same
 * leading declarations and window boundary as Durable's context projection. */
export function storedProviderSummary(entry: EntryRecord):
	| {
			readonly mode: "prefix" | "window";
			readonly messages: readonly Message[];
			readonly boundary: Message;
			readonly boundaryEntry: number | undefined;
			readonly content: string | undefined;
	  }
	| undefined {
	const block = summaryBlock(entry);
	if (block === undefined) {
		return;
	}
	const { payload, declarations } = block;
	const { scope: mode, timestamp = 0 } = payload;
	const [first, ...rest] = declarations;
	const lead: SystemMessage = first ?? { role: "system", content: "", timestamp };
	const firstMessage = { ...lead, providerSummary: payload };
	const boundary = {
		role: "system",
		content: "",
		providerSummaryBoundary: true,
		timestamp,
	} as const;
	const boundaryEntry = mode === "window" ? block.boundaryEntry : undefined;
	const content =
		mode === "prefix" && typeof payload.block["content"] === "string"
			? payload.block["content"]
			: undefined;
	return { mode, messages: [firstMessage, ...rest], boundary, boundaryEntry, content };
}
