import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import type {
	AgentDoc,
	CompactionEntry,
	CompactionSettings,
	CompactionTask,
	ConversationDocFamilyToken,
	ConversationDocToken,
	Extension,
	ResetEntry,
	RewindableConversationDocFamilyToken,
	RewindableConversationDocToken,
	ToolRegistration,
	UsageDoc,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
} from "@earendil-works/pi-durable";
import type { PosthorsePeerCapabilitiesV1 } from "../peer-contract.ts";

/** Durable tool registration extended with Roam's optional `direct` placement marker. */
export type PosthorseToolRegistration<
	TParameters extends object = object,
	TDetails extends JsonValue = JsonValue,
	C extends JsonValue = JsonValue,
> = ToolRegistration<TParameters, TDetails, C> & {
	readonly direct?: true;
};

/**
 * Host-supplied Durable primitives shared by `@earendil-works/pi-durable` and
 * `@earendil-works/pi-roam/v1/worker` without creating a runtime package dependency in `core.ts`.
 */
export interface PosthorseDurablePrimitives {
	readonly defineExtension: typeof defineExtension;
	readonly defineTool: typeof defineTool;
	readonly section: typeof section;
	readonly hook: typeof hook;
	readonly CompactionTask: typeof CompactionTask;
	readonly defineDoc: typeof defineDoc;
	readonly defineDocFamily: typeof defineDocFamily;
	readonly AgentDoc: typeof AgentDoc;
	readonly UsageDoc?: typeof UsageDoc;
	readonly ResetEntry?: typeof ResetEntry;
	readonly CompactionEntry?: typeof CompactionEntry;
}

/** Configuration for constructing the Durable-native Posthorse extension. */
export interface PosthorseDurableOptions {
	readonly extensionName?: string;
	readonly peer?: PosthorsePeerCapabilitiesV1;
	readonly maxNoteBytes?: number;
	readonly models?: Models | (() => Models);
	readonly compaction?: CompactionSettings | (() => CompactionSettings | undefined);
}

/** Durable document value for one indexed conversation note entry. */
export type NoteIndexEntry = {
	readonly path: string;
	readonly updatedAt: number;
	readonly bytes: number;
	readonly version: number;
};

/** Conversation-scoped index of active task notes (array avoids prototype-key hazards). */
export type NotesIndexState = {
	entries: NoteIndexEntry[];
};

/** Conversation-scoped body of a single task note. */
export type NoteBodyState = {
	exists: boolean;
	content: string;
	bytes: number;
	updatedAt: number;
	version: number;
};

/** Per-key idempotency receipt committed atomically with note writes and appends. */
export type NoteReceiptState = {
	applied: boolean;
	op: "none" | "write" | "append";
	path: string;
	content: string;
	version: number;
	receiptText: string;
};

/** Document tokens created from host-supplied `defineDoc` / `defineDocFamily`. */
export interface PosthorseDurableNoteDocs {
	readonly index: RewindableConversationDocToken<NotesIndexState>;
	readonly body: RewindableConversationDocFamilyToken<NoteBodyState, string>;
	readonly receipt: RewindableConversationDocFamilyToken<NoteReceiptState, string>;
}

/** Structural read/write context aliases used by internal helpers. */
export type PosthorseContext = Context;
export type PosthorseExtension = Extension<PosthorseToolRegistration>;
export type { ConversationDocFamilyToken, ConversationDocToken };
