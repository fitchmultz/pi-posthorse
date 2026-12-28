import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompactionPolicy, ContextUsage, GuidanceTools } from "./core-contracts.ts";

export * from "./core-contracts.ts";

export type PolicyContext = {
	readonly estimationModel?: ExtensionContext["model"];
	readonly getCompactionSettings: () => CompactionPolicy;
	readonly getContextUsage: () => ContextUsage | undefined;
	readonly getSystemPrompt: () => string;
	readonly getGuidance?: () => string;
	readonly getGuidanceTools?: () => GuidanceTools;
};
export type PolicyReader = (ctx: ExtensionContext) => CompactionPolicy;
export type SnapshotReader = (
	ctx: ExtensionContext,
	livePolicy?: CompactionPolicy,
) => PolicyContext;
