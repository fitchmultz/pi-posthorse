import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	CompactionTask,
	GenerationTask,
	Harness,
	createRegistry,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
	type CompactionHooks,
	type CompactionSettings,
	type Conversation,
	type Cursor,
	type EntryRecord,
	type Extension,
	type GenerationHooks,
	type HarnessSettings,
	type Storage,
} from "@earendil-works/pi-durable";
import {
	createPosthorseDurableExtension,
	createPosthorseDurableExtensionWithPrimitives,
	type PosthorseDurableOptions,
	type PosthorseExtension,
} from "../../src/durable/index.ts";
import { hostContextPrimitives } from "../../src/durable/host.ts";

export function makeModels(contextWindow = 4_000): {
	faux: ReturnType<typeof fauxProvider>;
	models: ReturnType<typeof createModels>;
} {
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow, maxTokens: 512 }],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, models };
}

export function makeHarness(
	storage: Storage,
	extensions: readonly Extension[],
	models: ReturnType<typeof createModels>,
	compaction: CompactionSettings = {},
	extraSettings: Omit<HarnessSettings, "compaction"> = {},
): Promise<Harness> {
	const registry = createRegistry();
	for (const ext of extensions) {
		registry.install(ext);
	}
	const settings: HarnessSettings = { ...extraSettings, compaction };
	return Harness.open(storage, { models, registry, settings }, BACKGROUND_CONTEXT);
}

export async function allEntries(conversation: Conversation): Promise<readonly EntryRecord[]> {
	const result: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await conversation.entries(
			{ order: "ascending" },
			200,
			cursor,
			BACKGROUND_CONTEXT,
		);
		result.push(...page.items);
		if (page.next === undefined) {
			return result;
		}
		cursor = page.next;
	}
}

export function toolResultText(
	entries: readonly EntryRecord[],
	toolName: string,
	callId?: string,
): string {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		for (const message of entry?.model ?? []) {
			if (
				message.role === "toolResult" &&
				message.toolName === toolName &&
				(callId === undefined || message.toolCallId === callId)
			) {
				return message.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("\n");
			}
		}
	}
	throw new Error(`No tool result found for ${toolName}`);
}

export function toolResultError(
	entries: readonly EntryRecord[],
	toolName: string,
	callId?: string,
): boolean {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		for (const message of entry?.model ?? []) {
			if (
				message.role === "toolResult" &&
				message.toolName === toolName &&
				(callId === undefined || message.toolCallId === callId)
			) {
				return message.isError;
			}
		}
	}
	throw new Error(`No tool result found for ${toolName}`);
}

export function makeExtension(options: PosthorseDurableOptions = {}): PosthorseExtension {
	return createPosthorseDurableExtension(options);
}

export function makeSummarySupportedExtension(
	options: PosthorseDurableOptions = {},
): PosthorseExtension {
	return createPosthorseDurableExtensionWithPrimitives(
		{
			calculateContextTokens,
			...hostContextPrimitives(
				{ getProviderSummaryScope: () => "window" },
				estimateMessageTokens,
			),
			defineExtension,
			defineTool,
			section,
			hook,
			CompactionTask,
			GenerationTask,
			defineDoc,
			defineDocFamily,
			AgentDoc,
		},
		options,
	);
}

export const WINDOW_POLICY = {
	enabled: true,
	reserveTokens: 2_000,
	keepRecentTokens: 200,
	backgroundTokens: 0,
	pruneSearchTools: true,
	providerSummary: "window",
} as const;

export function hasBeforeCompact(
	handlers: object,
): handlers is Pick<CompactionHooks, "beforeCompact"> {
	return "beforeCompact" in handlers && typeof handlers.beforeCompact === "function";
}

export function hasBeforeRequest(
	handlers: object,
): handlers is Pick<GenerationHooks, "beforeRequest"> {
	return "beforeRequest" in handlers && typeof handlers.beforeRequest === "function";
}
