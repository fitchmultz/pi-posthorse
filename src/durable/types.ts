import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	Models,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import type { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type {
	AgentDoc,
	CompactionEntry,
	CompactionSettings,
	CompactionTask,
	ConversationId,
	DEFAULT_COMPACTION_POLICY,
	EntryRecord,
	Extension,
	GenerationHooks,
	GenerationTask,
	ProviderDoc,
	ResetEntry,
	RewindableConversationDocFamilyToken,
	RewindableConversationDocToken,
	TaskId,
	ToolRegistration,
	UsageDoc,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
} from "@earendil-works/pi-durable";
import type { NotesArchiveProvider } from "../note-archive.ts";
import type { PosthorsePeerCapabilitiesV1 } from "../peer-contract.ts";

export type BeforeRequestMessage = Parameters<
	GenerationHooks["beforeRequest"]
>[0]["messages"][number];

type InputPart = ToolResultMessage["content"][number];

export type DeferredPayload = {
	data?: never;
	source?: never;
	blobRef: string;
};

/** Preserve the loaded host's media kinds and estimation hints without requiring payloads. */
type StoredMedia<Part> = Part extends { data: string }
	? Omit<Part, "data" | "source"> & DeferredPayload & { sha256: string; size: number }
	: never;

type DurableContent = InputPart | StoredMedia<InputPart>;

export type DurableMessage =
	| Exclude<Message, UserMessage | ToolResultMessage>
	| (Omit<UserMessage, "content"> & { content: string | DurableContent[] })
	| (Omit<ToolResultMessage, "content"> & { content: DurableContent[] });

export type ContextToolBudget = (
	messages: readonly DurableMessage[],
	receiptIndex: number | undefined,
	isEarlierReceipt: (index: number) => boolean,
) => { readonly messages: readonly DurableMessage[]; readonly receiptIndex: number | undefined };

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
	readonly calculateContextTokens: typeof calculateContextTokens;
	readonly matchesContextModel?: (message: AssistantMessage, model: Model<Api>) => boolean;
	readonly estimateMessageTokens: (message: Message, model?: Model<Api>) => number;
	readonly estimateContentTokens?: (message: Message, model?: Model<Api>) => number;
	readonly calculateReplayContextTokens?: (
		messages: readonly Message[],
		options?: { readonly provider?: string; readonly model?: Model<Api> },
	) => number;
	readonly contextToolBudget?: (model: Model<Api>) => ContextToolBudget | undefined;
	readonly projectProviderSummary?: (
		model: Model<Api>,
		messages: readonly Message[],
	) => readonly Message[];
	readonly defineExtension: typeof defineExtension;
	readonly defineTool: typeof defineTool;
	readonly section: typeof section;
	readonly hook: typeof hook;
	readonly CompactionTask: typeof CompactionTask;
	readonly GenerationTask?: typeof GenerationTask;
	readonly defineDoc: typeof defineDoc;
	readonly defineDocFamily: typeof defineDocFamily;
	readonly AgentDoc: typeof AgentDoc;
	readonly ProviderDoc?: typeof ProviderDoc;
	readonly DEFAULT_COMPACTION_POLICY?: typeof DEFAULT_COMPACTION_POLICY;
	readonly supportsAutoProviderSummary?: boolean;
	readonly UsageDoc?: typeof UsageDoc;
	/** Model support probe supplied by hosts that can place provider summary blocks. */
	readonly providerSummaryScope?: (model: Model<Api>) => "prefix" | "window" | undefined;
	readonly ResetEntry?: typeof ResetEntry;
	readonly CompactionEntry?: typeof CompactionEntry;
}

/** Roam owns the input envelope and its author provenance. */
export interface RoamInputHelpers {
	readonly inputAuthor: (entry: EntryRecord) => { readonly kind: string } | undefined;
	readonly drawnInput: (
		entry: EntryRecord,
	) => { readonly author: { readonly kind: string } } | undefined;
	readonly saidParts: <P>(parts: readonly P[], entry: EntryRecord) => readonly P[];
}

export type ManualRolloverClaim = (
	compaction: {
		readonly reason: "manual" | "threshold" | "overflow";
		readonly instructions?: string;
	},
	api: { readonly conversationId: number },
) => boolean;

export type ReminderBand = { readonly maxTokens: number; readonly fraction: number };

export type ReminderInput = {
	readonly conversationId: ConversationId;
	readonly taskId: TaskId;
	readonly tokens: number;
	readonly threshold: number;
	readonly contextWindow: number;
};

type CompactionReminder = {
	readonly threshold?: number;
	readonly band?: ReminderBand;
	readonly hook: (input: ReminderInput) => unknown;
};

export type CompactionProviderSummary = "off" | "auto" | "prefix" | "window";

type SupplementalCompactionSettings = {
	readonly providerSummary?: CompactionProviderSummary;
	readonly softReminder?: CompactionReminder;
};

export type CompactionFallback = Omit<CompactionSettings, "providerSummary" | "modelOverrides"> &
	SupplementalCompactionSettings & {
		readonly modelOverrides?: Readonly<
			Record<
				string,
				Omit<NonNullable<CompactionSettings["modelOverrides"]>[string], "providerSummary"> &
					SupplementalCompactionSettings
			>
		>;
	};

/** Configuration for constructing the Durable-native Posthorse extension. */
export interface PosthorseDurableOptions {
	readonly roamInputHelpers?: RoamInputHelpers;
	readonly extensionName?: string;
	readonly peer?: PosthorsePeerCapabilitiesV1;
	readonly maxNoteBytes?: number;
	/** A direct provider or a live lookup, evaluated only for archive-aware note operations. */
	readonly archiveProvider?: NotesArchiveProvider | (() => NotesArchiveProvider | undefined);
	readonly models?: Models | (() => Models);
	/**
	 * Fallback compaction settings for hosts that do not expose a resolved policy
	 * (such as Official Pi 1.12.0). Standalone Durable hosts install
	 * `createPosthorseSoftReminder()` on the host's own compaction settings.
	 */
	readonly compaction?: CompactionFallback | (() => CompactionFallback | undefined);
	/**
	 * Optional one-shot claim predicate for manual rollover commands.
	 * Returning `true` intercepts that manual compaction with Posthorse's deterministic
	 * recovery record without requesting a provider summary or delegating to native summarization.
	 */
	readonly claimManualRollover?: ManualRolloverClaim;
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
	contentDigest?: string;
	/** Legacy raw content from pre-digest receipts; read-only compatibility. */
	content?: string;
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
