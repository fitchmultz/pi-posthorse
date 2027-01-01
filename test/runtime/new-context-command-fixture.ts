import assert from "node:assert/strict";
import {
	SessionManager,
	type CompactOptions,
	type CompactionResult,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createPosthorse } from "../../index.ts";
import type { MessageOrigin } from "../../src/core-contracts.ts";
import { loadFixture, record, requireValue, stringValue } from "../harness.ts";

type Command = "new-context" | "rollover";
async function createCommandFixture(
	options: {
		readonly contextWindow?: number;
		readonly tokens?: number;
		readonly keepRecentTokens?: number;
		readonly enabled?: boolean;
		readonly reserveTokens?: number;
		readonly systemPrompt?: string;
	} = {},
) {
	const manager = SessionManager.inMemory();
	const model = fauxProvider({ models: [{ id: "test", contextWindow: 100_000 }] }).getModel();
	const settings = {
		enabled: options.enabled ?? true,
		reserveTokens: options.reserveTokens ?? 16_384,
		keepRecentTokens: options.keepRecentTokens ?? 1,
	};
	const { extension, runtime } = await loadFixture(createPosthorse(() => settings));
	const sent: { readonly message: unknown; readonly options: unknown }[] = [];
	const notices: { readonly message: string; readonly level: string | undefined }[] = [];
	const compactions: CompactOptions[] = [];
	runtime.sendUserMessage = (message, delivery) => sent.push({ message, options: delivery });
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
	const context = {
		hasUI: true,
		cwd: manager.getCwd(),
		sessionManager: manager,
		model,
		isIdle: () => true,
		getSystemPrompt: () => options.systemPrompt ?? "",
		getContextUsage: () => ({
			tokens: options.tokens ?? null,
			contextWindow: options.contextWindow ?? model.contextWindow,
			percent: null,
		}),
		compact: (request?: CompactOptions) => compactions.push(requireValue(request)),
		ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
	};
	const hook = requireValue(extension.handlers.get("session_before_compact")?.[0]);
	function prepare(
		customInstructions: string | undefined,
		overrides: Partial<typeof settings> = {},
	): unknown {
		return hook(
			{
				type: "session_before_compact",
				reason: "manual",
				customInstructions,
				signal: new AbortController().signal,
				branchEntries: manager.getBranch(),
				preparation: {
					settings: { ...settings, ...overrides },
					tokensBefore: 30_000,
					firstKeptEntryId: manager.getLeafId(),
					fileOps: {
						read: new Set(["read.ts"]),
						edited: new Set(["edited.ts"]),
						written: new Set(),
					},
				},
			},
			context,
		);
	}
	async function draft(): Promise<CompactionResult> {
		const result = record(await prepare(requireValue(compactions.at(-1)?.customInstructions)));
		const value = record(result["compaction"]);
		assert.equal("providerSummary" in value, false);
		return {
			summary: stringValue(value["summary"]),
			firstKeptEntryId: stringValue(value["firstKeptEntryId"]),
			tokensBefore: 30_000,
			details: value["details"],
		};
	}
	return {
		manager,
		context,
		runtime,
		sourceInfo: extension.sourceInfo,
		sent,
		notices,
		compactions,
		prepare,
		draft,
		seed() {
			manager.appendMessage({ role: "user", content: "Root request", timestamp: 1 });
			return manager.appendMessage(fauxAssistantMessage("Latest reply"));
		},
		complete(value: CompactionResult) {
			manager.appendCompaction(
				value.summary,
				value.firstKeptEntryId,
				value.tokensBefore,
				value.details,
			);
			requireValue(compactions.at(-1)?.onComplete)(value);
		},
		async run(
			name: Command,
			args = "",
			overrides: Partial<
				Pick<ExtensionCommandContext, "model" | "isIdle" | "getContextUsage" | "hasUI">
			> & { readonly inputOrigin?: MessageOrigin } = {},
		) {
			const command = requireValue(extension.commands.get(name));
			await Reflect.apply(command.handler, undefined, [args, { ...context, ...overrides }]);
		},
	};
}

export const commandFixture: typeof createCommandFixture = createCommandFixture;
