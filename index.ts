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
import type { CompactionPolicy, PolicyReader } from "./src/contracts.ts";
import { createProjectionCache } from "./src/epoch-cache.ts";
import { activeGuidanceTools, createWindowGuidance } from "./src/guidance.ts";
import { registerHistory } from "./src/history.ts";
import { allowsCaller, type ToolInfo } from "./src/host.ts";
import { registerNotes } from "./src/notes.ts";
import { createNotesStore } from "./src/note-store.ts";
import { registerNoteGuards } from "./src/note-guards.ts";
import { PageReservations } from "./src/paging.ts";
import { registerRollover } from "./src/rollover.ts";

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
	tools: readonly Tool[],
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
		return hidden === undefined ? [...tools] : tools.filter((tool) => !hidden.has(tool.name));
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

function activeToolTokens(pi: ExtensionAPI, prepared: Tool[] | undefined): number {
	const active = new Set(pi.getActiveTools());
	const toolsAdded =
		active.has("codemode") && prepared !== undefined
			? prepared
			: pi
					.getAllTools()
					.filter((tool) => active.has(tool.name))
					.map(({ name, description, parameters }) => ({
						name,
						description,
						parameters,
					}));
	return toolsAdded.length === 0
		? 0
		: estimateTokens({ role: "system", content: "", toolsAdded, timestamp: 0 });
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
		let preparedTools: Tool[] | undefined;
		let promptOptions: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
		pi.on("before_agent_start", (event) => {
			promptOptions = event.systemPromptOptions;
		});
		pi.on("context_with_system", ({ messages }) => {
			// Pi prepares descriptions before this hook, then removes hidden declarations after it.
			preparedTools = pi.getActiveTools().includes("codemode")
				? codemodeModelTools(
						registeredTools,
						getCurrentTools(messages),
						promptOptions?.hiddenTools ?? [],
						promptOptions?.sections.codemode !== undefined,
					)
				: undefined;
		});
		const toolTokens = () => activeToolTokens(pi, preparedTools);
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
		pi.on("session_start", async (_event, ctx) => {
			preparedTools = undefined;
			await notes.get(ctx);
		});
		pi.on("session_tree", () => {
			preparedTools = undefined;
		});
		pi.on("session_shutdown", () => {
			preparedTools = undefined;
		});
		registerNoteGuards(pi, notes);
		registerNotes(pi, policy, pages, notes);
		registerHistory(pi, policy, pages);
	};
	return Object.assign(posthorse, { supportsLiveSteering: true as const });
}
export default createPosthorse();
