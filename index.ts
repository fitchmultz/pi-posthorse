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
import { activeGuidanceTools, createWindowGuidance } from "./src/guidance.ts";
import { registerHistory } from "./src/history.ts";
import { allowsCaller, type ToolInfo } from "./src/host.ts";
import { registerNotes } from "./src/notes.ts";
import { createNotesStore } from "./src/note-store.ts";
import { registerNoteGuards } from "./src/note-guards.ts";
import { PageReservations } from "./src/paging.ts";
import { registerRollover } from "./src/rollover.ts";

function codemodeModelTools(
	pi: ExtensionAPI,
	tools: readonly Tool[],
	hiddenAtRunStart: readonly string[],
	hasCodemodeSection: boolean,
): Tool[] {
	const registered = new Map<string, ToolInfo & { readonly description: string }>(
		pi.getAllTools().map((tool) => [tool.name, tool]),
	);
	const preparedCodemode = tools.find((tool) => tool.name === "codemode");
	const registeredCodemode = registered.get("codemode");
	// Pre-section hosts embed listed declarations in the codemode tool description and hide
	// every active callable direct tool in "only" mode (including mid-run activations) without
	// annotating them, while "on" mode annotates every callable direct tool. Prompt-section
	// hosts keep codemode's description fixed, only hide run-start listed tools (already in
	// hiddenAtRunStart), and leave plain-text tools unannotated in "on" mode.
	const hidesUnannotatedDirect =
		!hasCodemodeSection &&
		preparedCodemode !== undefined &&
		registeredCodemode !== undefined &&
		preparedCodemode.description !== registeredCodemode.description;
	return tools.filter((tool) => {
		if (hiddenAtRunStart.includes(tool.name)) {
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
export function createPosthorse(getPolicy?: PolicyReader): (pi: ExtensionAPI) => void {
	return (pi) => {
		const readPolicy: PolicyReader =
			getPolicy ??
			((ctx) => SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(ctx.model));
		const guidance = createWindowGuidance(pi);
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
						pi,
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
		});
		pi.on("session_start", async (_event, ctx) => {
			preparedTools = undefined;
			await notes.get(ctx);
		});
		pi.on("session_tree", () => {
			preparedTools = undefined;
		});
		registerNoteGuards(pi, notes);
		registerNotes(pi, policy, pages, notes);
		registerHistory(pi, policy, pages);
	};
}
export default createPosthorse();
