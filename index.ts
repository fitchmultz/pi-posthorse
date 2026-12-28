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
import { isRecord, type CompactionPolicy, type PolicyReader } from "./src/contracts.ts";
import { createProjectionCache } from "./src/epoch-cache.ts";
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
import { automaticProviderSummary, registerRollover } from "./src/rollover.ts";

type RegisteredToolEntry = ToolInfo & { readonly description: string };

function sameToolList(
	previous: readonly RegisteredToolEntry[],
	current: readonly RegisteredToolEntry[],
): boolean {
	if (previous === current) {
		return true;
	}
	if (previous.length !== current.length) {
		return false;
	}
	for (let index = 0; index < previous.length; index++) {
		if (previous[index] !== current[index]) {
			return false;
		}
	}
	return true;
}

function createRegisteredToolMap(pi: ExtensionAPI): () => ReadonlyMap<string, RegisteredToolEntry> {
	let cachedTools: readonly RegisteredToolEntry[] | undefined;
	let cachedMap: ReadonlyMap<string, RegisteredToolEntry> | undefined;
	return () => {
		const tools = pi.getAllTools();
		if (
			cachedTools !== undefined &&
			cachedMap !== undefined &&
			sameToolList(cachedTools, tools)
		) {
			return cachedMap;
		}
		cachedTools = tools;
		cachedMap = new Map<string, RegisteredToolEntry>(tools.map((tool) => [tool.name, tool]));
		return cachedMap;
	};
}

function codemodeModelTools(
	registeredTools: () => ReadonlyMap<string, RegisteredToolEntry>,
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
	const registered = registeredTools();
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
function activeToolTokens(pi: ExtensionAPI, prepared: number | undefined): number {
	const active = new Set(pi.getActiveTools());
	if (prepared !== undefined && active.has("codemode")) {
		return prepared;
	}
	return declarationTokens(
		pi
			.getAllTools()
			.filter((tool) => active.has(tool.name))
			.map(({ name, description, parameters }) => ({ name, description, parameters })),
	);
}
function liveCapabilities(ctx: ExtensionContext) {
	const toolHostOnly = isToolOnlyHost(ctx);
	const summary = toolHostOnly ? undefined : automaticProviderSummary(ctx);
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
function registerCapabilities(pi: ExtensionAPI): (ctx: ExtensionContext) => void {
	let session: ExtensionContext | undefined;
	const pending: CapabilityRequest[] = [];
	const respond = (
		{ requestId, reply }: CapabilityRequest,
		current: ReturnType<typeof liveCapabilities>,
	) => {
		const result = requestId === undefined ? current : { ...current, requestId };
		if (typeof reply === "function") {
			Reflect.apply(reply, undefined, [result]);
		} else {
			pi.events.emit(POSTHORSE_CAPABILITIES_REPLY, result);
		}
	};
	pi.events.on(POSTHORSE_CAPABILITIES_REQUEST, (payload) => {
		const request = isRecord(payload)
			? { requestId: payload.requestId, reply: payload.reply ?? payload.callback }
			: { requestId: undefined, reply: payload };
		if (session !== undefined) {
			respond(request, liveCapabilities(session));
		} else if (pending.length < 128) {
			pending.push(request);
		}
	});
	return (ctx) => {
		session = ctx;
		const current = liveCapabilities(ctx);
		pi.events.emit(POSTHORSE_CAPABILITIES_REPLY, current);
		for (const request of pending.splice(0)) {
			try {
				respond(request, current);
			} catch {
				// A peer's callback must not prevent other replies or abort session startup.
			}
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
		const registeredTools = createRegisteredToolMap(pi);
		const policy = (ctx: ExtensionContext, livePolicy?: CompactionPolicy) =>
			policySnapshot(ctx, readPolicy, livePolicy, {
				guidance: (target, host) => guidance.resolve(target, host),
				guidanceTools: () => activeGuidanceTools(pi),
			});
		let preparedTokens: number | undefined;
		let promptOptions: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
		pi.on("before_agent_start", (event) => {
			promptOptions = event.systemPromptOptions;
		});
		onReadOnlyContext(pi, ({ messages }) => {
			// Pi prepares descriptions before this hook, then removes hidden declarations after it.
			preparedTokens = pi.getActiveTools().includes("codemode")
				? declarationTokens(
						codemodeModelTools(
							registeredTools,
							getCurrentTools(messages),
							promptOptions?.hiddenTools ?? [],
							promptOptions?.sections.codemode !== undefined,
						),
					)
				: undefined;
		});
		const toolTokens = () => activeToolTokens(pi, preparedTokens);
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
			preparedTokens = undefined;
			promptOptions = undefined;
		};
		pi.on("agent_settled", resetPrompt);
		pi.on("session_tree", resetPrompt);
		const announce = registerCapabilities(pi);
		pi.on("session_start", async (event, ctx) => {
			observeSessionStart(event, ctx);
			announce(ctx);
			resetPrompt();
			if (!isToolOnlyHost(ctx)) {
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
