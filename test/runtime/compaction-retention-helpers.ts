import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	Extension,
	ExtensionRuntime,
	ProjectedSessionEntry,
	SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import type { PolicyContext } from "../../src/contracts.ts";
import type { EntryLike, ProjectedEntry } from "../../src/core-contracts.ts";
import { fixturePolicy, loadFixture } from "../harness.ts";

export const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

export async function loadPosthorseFixture(): Promise<{
	readonly extension: Extension;
	readonly runtime: ExtensionRuntime;
}> {
	const loaded = await loadFixture(createPosthorse(fixturePolicy));
	loaded.runtime.appendEntry = () => {
		// Compaction tests supply leaf ids through the mock session manager.
	};
	loaded.runtime.getActiveTools = () => [];
	loaded.runtime.getAllTools = () => [];
	return loaded;
}

export function policyHost(options: {
	readonly contextWindow: number;
	readonly keepRecentTokens: number;
	readonly reserveTokens?: number;
}): PolicyContext {
	const reserveTokens = options.reserveTokens ?? 16_384;
	return {
		getCompactionSettings: () => ({
			enabled: true,
			reserveTokens,
			keepRecentTokens: options.keepRecentTokens,
		}),
		getContextUsage: () => ({
			tokens: Math.floor(options.contextWindow * 0.8),
			contextWindow: options.contextWindow,
			percent: 80,
		}),
		getSystemPrompt: () => "System prompt.",
	};
}

export function projectedMessage(
	id: string,
	message: SessionMessageEntry["message"],
): ProjectedSessionEntry {
	const sourceEntry: SessionMessageEntry = {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-13T10:00:00Z",
		message,
	};
	return { sourceEntry, messages: [message] };
}

export function projectEntries(entries: readonly EntryLike[]): ProjectedEntry[] {
	return entries
		.filter((entry) => entry.type === "message")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));
}

export function branchSessionContext(options: {
	readonly id: string;
	readonly leafId: string;
	readonly branch: readonly EntryLike[];
	readonly cwd?: string;
	readonly keepRecentTokens?: number;
	readonly tokens?: number;
}): {
	readonly cwd?: string;
	readonly hasUI: boolean;
	readonly getCompactionSettings: () => {
		readonly enabled: boolean;
		readonly reserveTokens: number;
		readonly keepRecentTokens?: number;
	};
	readonly getContextUsage: () => {
		readonly tokens: number;
		readonly contextWindow: number;
		readonly percent: number;
	};
	readonly getSystemPrompt: () => string;
	readonly sessionManager: {
		readonly getSessionId: () => string;
		readonly getSessionFile: () => undefined;
		readonly getHeader: () => {
			readonly id: string;
			readonly timestamp: string;
			readonly cwd: string | undefined;
		};
		readonly getEntries: () => readonly EntryLike[];
		readonly getLeafId: () => string;
		readonly getEntry: (entryId: string) => EntryLike | undefined;
		readonly getBranch: () => readonly EntryLike[];
		readonly buildSessionProjection: () => {
			readonly entries: readonly ProjectedEntry[];
			readonly messages: readonly never[];
		};
	};
} {
	const projected = projectEntries(options.branch);
	const tokens = options.tokens ?? 20_000;
	return {
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		hasUI: false,
		getCompactionSettings: () => ({
			enabled: true,
			reserveTokens: 16_384,
			...(options.keepRecentTokens === undefined
				? {}
				: { keepRecentTokens: options.keepRecentTokens }),
		}),
		getContextUsage: () => ({
			tokens,
			contextWindow: 400_000,
			percent: Math.floor((tokens / 400_000) * 100),
		}),
		getSystemPrompt: () => "System.",
		sessionManager: {
			getSessionId: () => options.id,
			getSessionFile: () => undefined,
			getHeader: () => ({
				id: options.id,
				timestamp: "2026-12-13T10:00:00Z",
				cwd: options.cwd,
			}),
			getEntries: () => options.branch,
			getLeafId: () => options.leafId,
			getEntry: (entryId: string) => options.branch.find((entry) => entry.id === entryId),
			getBranch: () => options.branch,
			buildSessionProjection: () => ({ entries: projected, messages: [] }),
		},
	};
}

export function userMessage(text: string, timestamp = 1): Extract<AgentMessage, { role: "user" }> {
	return { role: "user", content: text, timestamp };
}

export function assistantWithSignatures(options: {
	readonly text: string;
	readonly thinking?: string;
	readonly thinkingSignature?: string;
	readonly textSignature?: string;
	readonly thoughtSignature?: string;
	readonly redacted?: boolean;
	readonly toolCallId?: string;
	readonly api?: "openai-responses" | "openai-codex-responses" | "anthropic-messages";
	readonly provider?: string;
	readonly model?: string;
	readonly timestamp?: number;
}): Extract<AgentMessage, { role: "assistant" }> {
	const content: Extract<AgentMessage, { role: "assistant" }>["content"] = [];
	if (options.thinking !== undefined || options.thinkingSignature !== undefined) {
		content.push({
			type: "thinking",
			thinking: options.thinking ?? "",
			...(options.thinkingSignature === undefined
				? {}
				: { thinkingSignature: options.thinkingSignature }),
			...(options.redacted === true ? { redacted: true } : {}),
		});
	}
	content.push({
		type: "text",
		text: options.text,
		...(options.textSignature === undefined ? {} : { textSignature: options.textSignature }),
	});
	if (options.toolCallId !== undefined) {
		content.push({
			type: "toolCall",
			id: options.toolCallId,
			name: "read",
			arguments: { path: "src/index.ts" },
			...(options.thoughtSignature === undefined
				? {}
				: { thoughtSignature: options.thoughtSignature }),
		});
	}
	return {
		role: "assistant",
		api: options.api ?? "openai-responses",
		provider: options.provider ?? "chatgpt-rotate",
		model: options.model ?? "gpt-6.3-astra",
		stopReason: "stop",
		usage: ZERO_USAGE,
		timestamp: options.timestamp ?? 2,
		content,
	};
}
