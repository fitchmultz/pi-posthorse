/**
 * Posthorse — fresh context, same journey.
 *
 * Pi owns persisted context boundaries. Posthorse owns recent-tail retention, reminder and
 * rollover policy, bounded recovery, durable notes, and history retrieval.
 */
import {
	SettingsManager,
	estimateTokens,
	type BeforeAgentStartEvent,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getCurrentTools, type Tool } from "@earendil-works/pi-ai";
import { registerPosthorseMessages } from "./ui.ts";
import { policySnapshot } from "./src/budget.ts";
import { isRecord, type CompactionPolicy } from "./src/core-contracts.ts";
import type { PolicyReader } from "./src/contracts.ts";
import { createProjectionCache, type ProjectionCache } from "./src/epoch-cache.ts";
import { activeGuidanceTools, createWindowGuidance } from "./src/guidance.ts";
import { registerHistory } from "./src/history.ts";
import {
	allowsCaller,
	isToolOnlyHost,
	observeSessionStart,
	onReadOnlyContext,
	type ToolInfo,
} from "./src/host.ts";
import { registerNotes } from "./src/notes.ts";
import { createNotesStore } from "./src/note-store.ts";
import { registerNoteGuards } from "./src/note-guards.ts";
import { PageReservations } from "./src/paging.ts";
import {
	POSTHORSE_CAPABILITIES_REQUEST,
	POSTHORSE_CAPABILITIES_REPLY,
	POSTHORSE_PEER_PROTOCOL,
	negotiatePosthorseComposition,
	type PosthorsePeerCapabilitiesV1,
} from "./src/peer-contract.ts";
import { endsBeforeJournalAssistant, isTruncatedContext } from "./src/reminders.ts";
import { automaticProviderSummary, registerRollover } from "./src/rollover.ts";
import { emitSteeringBudget } from "./src/steering-budget.ts";

type RegisteredToolEntry = ToolInfo & Pick<Tool, "description" | "parameters">;

function registeredToolMap(pi: ExtensionAPI): ReadonlyMap<string, RegisteredToolEntry> {
	const byName = new Map<string, RegisteredToolEntry>();
	for (const tool of pi.getAllTools()) {
		const entry: RegisteredToolEntry = tool;
		const existing = byName.get(entry.name);
		if (
			existing === undefined ||
			entry.namespace === undefined ||
			existing.namespace !== undefined
		) {
			byName.set(entry.name, entry);
		}
	}
	return byName;
}

function codemodeModelTools(
	pi: ExtensionAPI,
	tools: Tool[],
	hiddenAtRunStart: readonly string[],
	hasCodemodeSection: boolean,
): Tool[] {
	const hidden = hiddenAtRunStart.length === 0 ? undefined : new Set(hiddenAtRunStart);
	const preparedCodemode = hasCodemodeSection
		? undefined
		: tools.find((tool) => tool.name === "codemode");
	// Pre-section hosts embed listed declarations in the codemode tool description and hide
	// every active callable direct tool in "only" mode (including mid-run activations) without
	// annotating them, while "on" mode annotates every callable direct tool. Prompt-section
	// hosts keep codemode's description fixed, only hide run-start listed tools (already in
	// hiddenAtRunStart), and leave plain-text tools unannotated in "on" mode.
	if (preparedCodemode === undefined) {
		return hidden === undefined ? tools : tools.filter((tool) => !hidden.has(tool.name));
	}
	const registered = registeredToolMap(pi);
	const registeredCodemode = registered.get("codemode");
	const hidesUnannotatedDirect =
		registeredCodemode !== undefined &&
		preparedCodemode.description !== registeredCodemode.description;
	return tools.filter((tool) => {
		if (hidden?.has(tool.name) === true) {
			return false;
		}
		if (!hidesUnannotatedDirect) {
			return true;
		}
		const original = registered.get(tool.name);
		return !(
			original?.exposure === "direct" &&
			allowsCaller(original.callers, "tools") &&
			tool.description === original.description
		);
	});
}

function createCompactionPolicyReader(pi: ExtensionAPI): PolicyReader {
	let defaultManager: SettingsManager | undefined;
	let cachedCompactionJson: string | undefined;
	let cachedCompactionManager: SettingsManager | undefined;
	return (ctx) => {
		const settings = pi.getSettings();
		const compaction = settings.compaction;
		if (compaction === undefined) {
			defaultManager ??= SettingsManager.inMemory();
			return defaultManager.getCompactionSettings(ctx.model);
		}
		const key = JSON.stringify(compaction);
		if (cachedCompactionManager === undefined || cachedCompactionJson !== key) {
			cachedCompactionManager = SettingsManager.inMemory({ compaction });
			cachedCompactionJson = key;
		}
		return cachedCompactionManager.getCompactionSettings(ctx.model);
	};
}

function declarationTokens(toolsAdded: Tool[]): number {
	return toolsAdded.length === 0
		? 0
		: estimateTokens({ role: "system", content: "", toolsAdded, timestamp: 0 });
}
type PreparedToolCost = { readonly activeTools: string; readonly tokens: number };
function activeToolsSignature(active: readonly string[]): string {
	return active.join("\0");
}
function activeToolTokens(pi: ExtensionAPI, prepared: PreparedToolCost | undefined): number {
	const activeList = pi.getActiveTools();
	const active = new Set(activeList);
	if (
		prepared !== undefined &&
		active.has("codemode") &&
		prepared.activeTools === activeToolsSignature(activeList)
	) {
		return prepared.tokens;
	}
	const registered = registeredToolMap(pi);
	const toolsAdded: Tool[] = [];
	for (const name of active) {
		const tool = registered.get(name);
		if (tool !== undefined) {
			toolsAdded.push({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
			});
		}
	}
	return declarationTokens(toolsAdded);
}
function liveCapabilities(ctx: ExtensionContext, projection: ProjectionCache) {
	const toolHostOnly = isToolOnlyHost(ctx);
	const summary = toolHostOnly
		? undefined
		: automaticProviderSummary(ctx, () => projection.read(ctx).entries);
	const capabilities: PosthorsePeerCapabilitiesV1 = {
		protocol: POSTHORSE_PEER_PROTOCOL,
		hostKind: toolHostOnly ? "coding-agent-tool-host" : "coding-agent",
		toolHostOnly,
		compaction: {
			mode: toolHostOnly ? "off" : "automatic",
			providerSummary: summary === undefined ? "unsupported" : "persist-block",
		},
	};
	return { capabilities, negotiated: negotiatePosthorseComposition(capabilities) };
}

type CapabilityRequest = { readonly requestId: unknown; readonly reply: unknown };
function registerCapabilities(
	pi: ExtensionAPI,
	projection: ProjectionCache,
): (ctx: ExtensionContext) => void {
	let session: ExtensionContext | undefined;
	let announced: string | undefined;
	const pending: CapabilityRequest[] = [];
	const respond = (
		{ requestId, reply }: CapabilityRequest,
		current: ReturnType<typeof liveCapabilities>,
	) => {
		const result = requestId === undefined ? current : { ...current, requestId };
		try {
			if (typeof reply === "function") {
				Reflect.apply(reply, undefined, [result]);
			} else {
				pi.events.emit(POSTHORSE_CAPABILITIES_REPLY, result);
			}
		} catch {
			// A peer's callback must not prevent other replies or abort session startup.
		}
	};
	const announceChange = (ctx: ExtensionContext) => {
		if (session === undefined) {
			return;
		}
		session = ctx;
		const current = liveCapabilities(ctx, projection);
		const key = JSON.stringify(current);
		if (key === announced) {
			return;
		}
		announced = key;
		pi.events.emit(POSTHORSE_CAPABILITIES_REPLY, current);
	};
	pi.on("model_select", (_event, ctx) => {
		announceChange(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		announceChange(ctx);
	});
	pi.on("turn_end", (_event, ctx) => {
		if (ctx.model?.provider === "chatgpt-rotate") {
			announceChange(ctx);
		}
	});
	pi.events.on(POSTHORSE_CAPABILITIES_REQUEST, (payload) => {
		const request = isRecord(payload)
			? { requestId: payload["requestId"], reply: payload["reply"] ?? payload["callback"] }
			: { requestId: undefined, reply: payload };
		if (session !== undefined) {
			respond(request, liveCapabilities(session, projection));
		} else {
			pending.push(request);
		}
	});
	return (ctx) => {
		session = ctx;
		const current = liveCapabilities(ctx, projection);
		announced = JSON.stringify(current);
		pi.events.emit(POSTHORSE_CAPABILITIES_REPLY, current);
		for (const request of pending.splice(0)) {
			respond(request, current);
		}
	};
}

/** Use Pi's live effective settings by default; SDK hosts can inject a policy reader. */
export function createPosthorse(
	getPolicy?: PolicyReader,
): ((pi: ExtensionAPI) => void) & { readonly supportsLiveSteering: true } {
	const posthorse = (pi: ExtensionAPI) => {
		const readPolicy: PolicyReader = getPolicy ?? createCompactionPolicyReader(pi);
		const guidance = createWindowGuidance(pi);
		const projection = createProjectionCache();
		const policy = (ctx: ExtensionContext, livePolicy?: CompactionPolicy) =>
			policySnapshot(ctx, readPolicy, livePolicy, {
				guidance: (target, host) => guidance.resolve(target, host),
				guidanceTools: () => activeGuidanceTools(pi),
			});
		let prepared: PreparedToolCost | undefined;
		let promptOptions: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
		let settled = false;
		pi.on("before_agent_start", (event) => {
			promptOptions = event.systemPromptOptions;
			settled = false;
		});
		onReadOnlyContext(pi, (event, ctx) => {
			const { messages } = event;
			if (
				settled ||
				isToolOnlyHost(ctx) ||
				isTruncatedContext(event) ||
				messages[0]?.role !== "system"
			) {
				return;
			}
			// Pi prepares descriptions before this hook, then removes hidden declarations after it.
			const active = pi.getActiveTools();
			if (!active.includes("codemode")) {
				prepared = undefined;
				return;
			}
			const tools = getCurrentTools(messages);
			const hidden = promptOptions?.hiddenTools ?? [];
			const sections: unknown =
				promptOptions === undefined ? undefined : Reflect.get(promptOptions, "sections");
			const hasCodemodeSection = isRecord(sections) && sections["codemode"] !== undefined;
			if (hasCodemodeSection) {
				const declared = new Set(tools.map((tool) => tool.name));
				if (active.some((name) => !declared.has(name) && !hidden.includes(name))) {
					return;
				}
			}
			if (automaticProviderSummary(ctx, () => projection.read(ctx).entries) === "prefix") {
				const { entries } = projection.read(ctx);
				const lastAssistant = entries.findLastIndex((entry) =>
					entry.messages.some((message) => message.role === "assistant"),
				);
				if (endsBeforeJournalAssistant(messages, entries, lastAssistant)) {
					return;
				}
			}
			prepared = {
				activeTools: activeToolsSignature(active),
				tokens: declarationTokens(
					codemodeModelTools(pi, tools, hidden, hasCodemodeSection),
				),
			};
		});
		const toolTokens = () => activeToolTokens(pi, prepared);
		const pages = new PageReservations(toolTokens);
		registerPosthorseMessages(pi);
		const notes = createNotesStore(pi);
		registerRollover(pi, policy, toolTokens, {
			resetPages: () => {
				pages.reset();
			},
			notes: (ctx) => notes.recovery(ctx),
			guidance,
			projection,
		});
		const resetPrompt = () => {
			promptOptions = undefined;
			settled = true;
		};
		const resetPrepared = () => {
			prepared = undefined;
			promptOptions = undefined;
			settled = false;
		};
		pi.on("agent_settled", resetPrompt);
		pi.on("session_tree", resetPrepared);
		const announce = registerCapabilities(pi, projection);
		pi.on("session_start", async (event, ctx) => {
			observeSessionStart(event, ctx);
			announce(ctx);
			resetPrepared();
			if (!isToolOnlyHost(ctx)) {
				emitSteeringBudget(pi, ctx, { type: "ready" });
				await notes.get(ctx);
			}
		});
		registerNoteGuards(pi, notes);
		registerNotes(pi, policy, pages, notes);
		registerHistory(pi, policy, pages);
	};
	return Object.assign(posthorse, { supportsLiveSteering: true as const });
}
export default createPosthorse();
