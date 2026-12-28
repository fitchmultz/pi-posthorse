import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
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
import type {
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
} from "./types.ts";

const DURABLE_PRIMITIVES: PosthorseDurablePrimitives = {
	defineExtension,
	defineTool,
	section,
	hook,
	CompactionTask,
	defineDoc,
	defineDocFamily,
	AgentDoc,
	UsageDoc,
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
	NoteBodyState,
	NoteIndexEntry,
	NoteReceiptState,
	NotesIndexState,
	PosthorseDurableNoteDocs,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
	PosthorseToolRegistration,
} from "./types.ts";
