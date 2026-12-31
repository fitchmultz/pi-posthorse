import * as piModels from "@earendil-works/pi-ai/models";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import * as modelOperations from "@earendil-works/pi-ai/utils/model-operations";
import * as transcript from "@earendil-works/pi-ai/utils/transcript";
import * as piDurable from "@earendil-works/pi-durable";
import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
	DEFAULT_COMPACTION_POLICY,
	GenerationTask,
	ResetEntry,
	UsageDoc,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
} from "@earendil-works/pi-durable";
import { createPosthorseDurableExtensionWithPrimitives } from "./core.ts";
import { hostContextPrimitives } from "./host.ts";
import { hostSummaryEstimate } from "./provider-summary-estimate.ts";
import type {
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
} from "./types.ts";
import { hostUsageMatcher } from "./usage-anchors.ts";

const contextPrimitives = hostContextPrimitives(
	piDurable,
	estimateMessageTokens,
	transcript,
	piModels,
);
const modelPrimitives = hostContextPrimitives(modelOperations, estimateMessageTokens);
const providerSummaryScope =
	contextPrimitives.providerSummaryScope ?? modelPrimitives.providerSummaryScope;

const DURABLE_PRIMITIVES: PosthorseDurablePrimitives = {
	calculateContextTokens,
	...contextPrimitives,
	...hostUsageMatcher(piDurable),
	...hostSummaryEstimate(
		piDurable,
		transcript.normalizeContext,
		providerSummaryScope !== undefined,
	),
	defineExtension,
	defineTool,
	section,
	hook,
	CompactionTask,
	GenerationTask,
	DEFAULT_COMPACTION_POLICY,
	defineDoc,
	defineDocFamily,
	AgentDoc,
	ProviderDoc: piDurable.ProviderDoc,
	UsageDoc,
	...(providerSummaryScope === undefined ? {} : { providerSummaryScope }),
	ResetEntry,
	CompactionEntry,
};

/** Create the Durable-native Posthorse extension bound to `@earendil-works/pi-durable`. */
export function createPosthorseDurableExtension(
	options: PosthorseDurableOptions = {},
): PosthorseExtension {
	return createPosthorseDurableExtensionWithPrimitives(DURABLE_PRIMITIVES, options);
}

export { createPosthorseDurableExtensionWithPrimitives };
export { POSTHORSE_SOFT_REMINDER_TEXT } from "../core-contracts.ts";
export {
	createPosthorseSoftReminder,
	DEFAULT_SOFT_REMINDER_THRESHOLD,
	POSTHORSE_REMINDER_ENTRY_KIND,
} from "./reminder.ts";
export { buildDurableRecoveryRecord, type DurableRecoveryBuildInput } from "./recovery.ts";
export { classifyUniversalBoundary, type UniversalBoundaryRecord } from "../boundary-adapter.ts";
export {
	POSTHORSE_CAPABILITIES_REPLY,
	POSTHORSE_CAPABILITIES_REQUEST,
	POSTHORSE_PEER_PROTOCOL,
	assertSupportedPeerProtocol,
	createDefaultPeerCapabilities,
	negotiatePosthorseComposition,
	type DurableCompactionMode,
	type NegotiatedPosthorseComposition,
	type PosthorseContextBudgetSnapshot,
	type PosthorseHostKind,
	type PosthorsePeerCapabilitiesV1,
	type PosthorsePeerHandoffCapability,
	type PosthorsePeerHistoryCapability,
	type PosthorsePeerNotesCapability,
	type ProviderSummaryCapability,
} from "../peer-contract.ts";
export type {
	DurableMessage,
	ManualRolloverClaim,
	NoteBodyState,
	NoteIndexEntry,
	NoteReceiptState,
	NotesIndexState,
	PosthorseDurableNoteDocs,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
	PosthorseToolRegistration,
	RoamInputHelpers,
} from "./types.ts";
