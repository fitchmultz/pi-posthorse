import assert from "node:assert/strict";
import { test } from "node:test";
import * as PiAi from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	SessionManager,
	buildSessionProjection,
	type ProjectedSessionEntry,
	type SessionEntry,
	type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { freshPayloadChars } from "../../src/budget.ts";
import type { PolicyContext } from "../../src/contracts.ts";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_AUTOMATIC_HANDOFF_CHARS,
	MAX_HANDOFF_CHARS,
	MIN_PAGE_CHARS,
	RETAINED_MARKER_PREFIX,
	automaticHandoffCap,
	posthorseDetails,
	unknownArray,
	type EntryLike,
} from "../../src/core-contracts.ts";
import { NOTES_BINDING, NOTES_TOUCH, type NoteBinding } from "../../src/note-scopes.ts";
import { tokenEstimates } from "../../src/host.ts";
import {
	hostMakesProviderSummary,
	hostProviderSummaryScope,
	isPersonalSignInWithChatGPT,
	providerSummaryInstructions,
	type ProviderSummaryScope,
} from "../../src/provider-summary.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { sessionNotesEvidence } from "../../src/recovery-notes.ts";
import { retentionCosts } from "../../src/retention-cost.ts";
import { automaticRecovery } from "../../src/retention.ts";
import { stripRetainedThinkingSignatures } from "../../src/rollover.ts";
import {
	deepFreeze,
	fixturePolicy,
	loadFixture,
	record,
	requireValue,
	stringValue,
} from "../harness.ts";

async function loadPosthorseFixture() {
	const loaded = await loadFixture(createPosthorse(fixturePolicy));
	loaded.runtime.appendEntry = () => {
		// Compaction tests supply leaf ids through the mock session manager.
	};
	loaded.runtime.getActiveTools = () => [];
	loaded.runtime.getAllTools = () => [];
	return loaded;
}

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function policyHost(options: {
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

function projectedMessage(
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

function userMessage(text: string, timestamp = 1): Extract<AgentMessage, { role: "user" }> {
	return { role: "user", content: text, timestamp };
}

function assistantWithSignatures(options: {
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

// ============================================================================
// 3A: Retention budget excludes opaque base64 signature bytes
// ============================================================================

await test("3A: retention sizing ignores thinkingSignature, thoughtSignature, and textSignature bytes", () => {
	const hugeSignature = "S".repeat(72_000);
	const hugeTextSig = "T".repeat(40_000);
	const hugeThoughtSig = "G".repeat(40_000);
	const projected: ProjectedSessionEntry[] = [
		projectedMessage("u1", userMessage("Turn 1 question", 1)),
		projectedMessage(
			"a1",
			assistantWithSignatures({
				text: "Turn 1 answer.",
				thinking: "Short note.",
				thinkingSignature: hugeSignature,
				textSignature: hugeTextSig,
				toolCallId: "tc-1",
				thoughtSignature: hugeThoughtSig,
				timestamp: 2,
			}),
		),
		projectedMessage("r1", {
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "read",
			isError: false,
			timestamp: 3,
			content: [{ type: "text", text: "file contents" }],
		}),
		projectedMessage("u2", userMessage("Turn 2 question", 4)),
		projectedMessage(
			"a2",
			assistantWithSignatures({
				text: "Turn 2 answer.",
				thinkingSignature: hugeSignature,
				timestamp: 5,
			}),
		),
		projectedMessage("u3", userMessage("Turn 3 question", 6)),
		projectedMessage(
			"a3",
			assistantWithSignatures({
				text: "Turn 3 answer.",
				thinkingSignature: hugeSignature,
				timestamp: 7,
			}),
		),
	];
	const entries = projected.map((item) => item.sourceEntry);
	// Real text across all 3 turns is < 100 tokens; signatures alone would exceed 55,000 tokens.
	// Even if an upstream host passed an inflated firstKeptEntryId pointing at u3, Posthorse
	// recomputes the signature-free cut and keeps the whole real conversation within 10,000 tokens.
	const recovery = requireValue(
		automaticRecovery(
			entries,
			projected,
			{
				host: policyHost({ contextWindow: 400_000, keepRecentTokens: 10_000 }),
				toolTokens: 1_000,
				firstKeptEntryId: "u3",
			},
			false,
		),
	);
	assert.equal(
		recovery.firstKeptEntryId,
		"u1",
		"opaque signature bytes must not starve keepRecentTokens or trust a signature-inflated cut",
	);
});

await test("media does not make a signature-inflated host cut authoritative", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const projection = [
		projectedMessage("u1", {
			role: "user",
			timestamp: 1,
			content: [{ type: "image", data: "raw", mimeType: "image/png" }],
		}),
		projectedMessage(
			"a1",
			assistantWithSignatures({
				text: "Image reviewed.",
				thinkingSignature: "S".repeat(72_000),
			}),
		),
		projectedMessage("u2", userMessage("Next", 3)),
	];
	const recovery = automaticRecovery(
		projection.map(({ sourceEntry }) => sourceEntry),
		projection,
		{
			firstKeptEntryId: "u2",
			reservePending: false,
			toolTokens: 0,
			host: policyHost({ contextWindow: 100_000, keepRecentTokens: 20_000 }),
		},
		false,
	);
	assert.equal(recovery?.firstKeptEntryId, "u1");
});

await test("the fresh tail budget charges opaque replay that the context filter leaves in place", (t) => {
	t.mock.method(tokenEstimates, "replay", (message: { content?: unknown }) =>
		JSON.stringify(message.content ?? "").includes("thinkingSignature") ? 37_500 : 1,
	);
	for (const [api, first] of [
		["anthropic-messages", "u2"],
		["openai-responses", "u1"],
	] as const) {
		const projection = [
			projectedMessage("u1", userMessage("Start")),
			projectedMessage(
				"a1",
				assistantWithSignatures({
					text: "Done",
					thinkingSignature: "S".repeat(150_000),
					api,
				}),
			),
			projectedMessage("u2", userMessage("Next", 3)),
		];
		const recovery = automaticRecovery(
			projection.map(({ sourceEntry }) => sourceEntry),
			projection,
			{
				firstKeptEntryId: "u1",
				reservePending: false,
				toolTokens: 0,
				host: policyHost({ contextWindow: 80_000, keepRecentTokens: 20_000 }),
			},
			false,
		);
		assert.equal(recovery?.firstKeptEntryId, first, api);
	}
});

await test("stripped replay prices the same redacted thinking that the provider receives", (t) => {
	const replay = t.mock.method(tokenEstimates, "replay");
	for (const redacted of [true, false]) {
		const original = assistantWithSignatures({
			text: "Answer",
			thinking: "Keep this reasoning",
			thinkingSignature: "rs_original",
		});
		const assistant = {
			...original,
			content: original.content.map((part) =>
				part.type === "thinking" ? Object.assign(part, { redacted }) : part,
			),
		};
		const [expected] = stripRetainedThinkingSignatures([assistant]);
		assert.ok(expected?.role === "assistant");
		assert.deepEqual(expected.content, [
			{ type: "thinking", thinking: "Keep this reasoning", redacted },
			{ type: "text", text: "Answer" },
		]);
		const [cost] = retentionCosts([projectedMessage("assistant", assistant)], undefined);
		assert.ok(Number.isFinite(cost?.strippedReplay));
		assert.deepEqual(replay.mock.calls.at(-1)?.arguments[0], expected);
		assert.equal(
			assistant.content[0]?.type === "thinking" && assistant.content[0].thinkingSignature,
			"rs_original",
		);
	}
});

await test("an omitted host cut never matches an ID-less journal entry", () => {
	const idless = projectedMessage("unused", userMessage("No journal ID"));
	Reflect.deleteProperty(idless.sourceEntry, "id");
	const projection = [
		projectedMessage("u1", userMessage("a".repeat(800))),
		idless,
		projectedMessage("u3", userMessage("b".repeat(800), 3)),
	];
	const recovery = automaticRecovery(
		projection.map(({ sourceEntry }) => sourceEntry),
		projection,
		{
			reservePending: false,
			toolTokens: 0,
			host: policyHost({ contextWindow: 80_000, keepRecentTokens: 100 }),
		},
		false,
	);
	assert.equal(recovery?.firstKeptEntryId, "u3");
});

await test("a failed reattempt cannot erase confirmed files from the prior compaction", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(userMessage("Review the project."));
	const previous = { readFiles: ["/repo/read.ts"], modifiedFiles: ["/repo/changed.ts"] };
	manager.appendCompaction("Already inspected those files.", null, 2_000, previous);
	manager.appendMessage(
		PiAi.fauxAssistantMessage(
			[
				{ ...PiAi.fauxToolCall("read", { path: "/repo/read.ts" }), id: "read" },
				{ ...PiAi.fauxToolCall("edit", { path: "/repo/changed.ts" }), id: "edit" },
				{ ...PiAi.fauxToolCall("edit", { path: "/repo/new.ts" }), id: "new" },
			],
			{ stopReason: "toolUse" },
		),
	);
	for (const [id, name] of [
		["read", "read"],
		["edit", "edit"],
		["new", "edit"],
	] as const) {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			isError: true,
			timestamp: 2,
			content: [{ type: "text", text: "File is unavailable" }],
		});
	}
	manager.appendMessage(userMessage("Continue."));
	const entries = manager.getBranch();
	const recovery = requireValue(
		automaticRecovery(
			entries,
			buildSessionProjection(entries).entries,
			{
				host: policyHost({ contextWindow: 80_000, keepRecentTokens: 0 }),
				toolTokens: 0,
				fileOps: {
					read: previous.readFiles,
					edited: [...previous.modifiedFiles, "/repo/new.ts"],
				},
			},
			false,
		),
	);
	assert.deepEqual(recovery.fileLists, previous);
	assert.match(recovery.handoff, /\/repo\/changed\.ts \(edited\)/u);
});

await test("3A: retention sizing still bounds real visible text and thinking prose", () => {
	const projected: ProjectedSessionEntry[] = [
		projectedMessage("u1", userMessage(`OLD_TURN ${"x".repeat(24_000)}`, 1)),
		projectedMessage(
			"a1",
			assistantWithSignatures({
				text: `OLD_REPLY ${"y".repeat(24_000)}`,
				thinking: `OLD_THINKING ${"z".repeat(24_000)}`,
				thinkingSignature: "S".repeat(80_000),
				timestamp: 2,
			}),
		),
		projectedMessage("u2", userMessage(`RECENT_TURN ${"q".repeat(22_000)}`, 3)),
		projectedMessage(
			"a2",
			assistantWithSignatures({
				text: "RECENT_REPLY",
				thinkingSignature: "S".repeat(80_000),
				timestamp: 4,
			}),
		),
	];
	const entries = projected.map((item) => item.sourceEntry);
	const recovery = requireValue(
		automaticRecovery(
			entries,
			projected,
			{
				host: policyHost({ contextWindow: 400_000, keepRecentTokens: 5_000 }),
				toolTokens: 1_000,
			},
			false,
		),
	);
	assert.equal(recovery.firstKeptEntryId, "u2");
});

// ============================================================================
// 3B: Dead pre-compaction signatures & SIWC providerSummary handling
// ============================================================================

await test("3B: personal SIWC detection skips personal SIWC while preserving Work Codex and API-key OpenAI", () => {
	const responsesCompat = {
		supportsMidConvoEffort: true,
		supportsMidConvoSystemMessages: true,
		supportsAdditionalTools: true,
	};
	const openaiResponses = {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-6.3-astra",
		baseUrl: "https://api.openai.com/v1",
		compat: responsesCompat,
	};
	const secondaryResponses = {
		provider: "chatgpt-secondary",
		api: "openai-responses",
		id: "gpt-6.3-astra",
		baseUrl: "https://api.openai.com/v1",
		compat: responsesCompat,
	};
	const rotateResponses = {
		provider: "chatgpt-rotate",
		api: "openai-responses",
		id: "gpt-6.3-astra",
		baseUrl: "https://api.openai.com/v1",
		compat: responsesCompat,
	};
	const directCodex = {
		provider: "openai-codex",
		api: "openai-codex-responses",
		id: "gpt-6.3-astra",
		compat: responsesCompat,
	};
	assert.equal(isPersonalSignInWithChatGPT(openaiResponses, { isUsingOAuth: true }), true);
	assert.equal(isPersonalSignInWithChatGPT(secondaryResponses, { isUsingOAuth: true }), true);
	assert.equal(
		isPersonalSignInWithChatGPT(rotateResponses, {
			isUsingOAuth: true,
			lastAssistantApi: "openai-responses",
		}),
		true,
	);
	assert.equal(
		isPersonalSignInWithChatGPT(rotateResponses, {
			isUsingOAuth: true,
			lastAssistantApi: "openai-codex-responses",
		}),
		false,
	);
	assert.equal(isPersonalSignInWithChatGPT(openaiResponses, { isUsingOAuth: false }), false);
	assert.equal(isPersonalSignInWithChatGPT(directCodex, { isUsingOAuth: true }), false);
	assert.equal(hostProviderSummaryScope(openaiResponses, { isUsingOAuth: true }), undefined);
	if ("supportsProviderSummary" in PiAi) {
		assert.equal(hostMakesProviderSummary(openaiResponses, { isUsingOAuth: true }), false);
		assert.equal(hostMakesProviderSummary(secondaryResponses, { isUsingOAuth: true }), false);
		assert.equal(
			hostMakesProviderSummary(rotateResponses, {
				isUsingOAuth: true,
				lastAssistantApi: "openai-responses",
			}),
			false,
		);
		assert.equal(
			hostMakesProviderSummary(rotateResponses, {
				isUsingOAuth: true,
				lastAssistantApi: "openai-codex-responses",
			}),
			true,
		);
		assert.equal(hostMakesProviderSummary(openaiResponses, { isUsingOAuth: false }), true);
		assert.equal(hostMakesProviderSummary(directCodex, { isUsingOAuth: true }), true);
		assert.equal(
			hostProviderSummaryScope(openaiResponses, { isUsingOAuth: false }),
			"getProviderSummaryScope" in PiAi ? "window" : "prefix",
		);
		assert.equal(
			hostProviderSummaryScope({
				provider: "anthropic",
				api: "anthropic-messages",
				id: "claude-sonnet-5-5",
				compat: { ...responsesCompat, supportsMidConvoToolChanges: true },
			}),
			"prefix",
		);
	} else {
		assert.equal(hostProviderSummaryScope(openaiResponses), undefined);
	}
});

await test("3B: only prefix summaries require a completed reply at the start of the tail", () => {
	const projected = [
		projectedMessage("u1", userMessage("First question")),
		projectedMessage("a1", assistantWithSignatures({ text: "First answer" })),
		projectedMessage("u2", userMessage("Follow-up", 3)),
		projectedMessage("a2", assistantWithSignatures({ text: "Second answer", timestamp: 4 })),
	];
	const entries = projected.map((entry) => entry.sourceEntry);
	const recover = (providerSummary: ProviderSummaryScope, keepRecentTokens = 100) =>
		requireValue(
			automaticRecovery(
				entries,
				projected,
				{
					host: policyHost({ contextWindow: 100_000, keepRecentTokens }),
					toolTokens: 0,
					firstKeptEntryId: "u2",
					providerSummary,
				},
				false,
			),
		);
	const prefix = recover("prefix");
	assert.equal(prefix.firstKeptEntryId, "a2");
	assert.ok(prefix.providerSummary);
	const fullWindow = recover("window");
	assert.equal(fullWindow.firstKeptEntryId, "u2");
	assert.ok(fullWindow.providerSummary);
	assert.equal(recover("prefix", 0).providerSummary, undefined);
	const noTail = recover("window", 0);
	assert.equal(noTail.firstKeptEntryId, undefined);
	assert.ok(noTail.providerSummary);
});

await test("3B: a note-less summary points to retained context, not a future recovery record", () => {
	const instructions = providerSummaryInstructions(undefined);
	assert.match(instructions, /say to continue the active request using the retained context/);
	assert.doesNotMatch(instructions, /recovery record/);
});

await test("3B: context_with_system strips dead pre-compaction thinkingSignature without providerSummary.block and preserves post-compaction & block-backed signatures", async () => {
	const { extension } = await loadPosthorseFixture();
	const contextHandlers = extension.handlers.get("context_with_system") ?? [];
	assert.ok(contextHandlers.length > 0, "context_with_system handlers");
	const runContextHandlers = async (
		messages: readonly AgentMessage[],
		ctx: unknown,
	): Promise<unknown> => {
		let current: unknown = messages;
		let changed: unknown;
		for (const handler of contextHandlers) {
			const out: unknown = await handler(
				{ type: "context_with_system", messages: deepFreeze(current) },
				ctx,
			);
			if (out !== undefined) {
				changed = out;
				current = record(out)["messages"];
			}
		}
		return changed;
	};
	const retainedAssistant = assistantWithSignatures({
		text: "Pre-compaction reply.",
		thinking: "Pre-compaction thought.",
		thinkingSignature: JSON.stringify({ id: "rs_dead_pre", type: "reasoning" }),
		timestamp: 20,
	});
	const retainedEncryptedOnly = assistantWithSignatures({
		text: "Pre-compaction encrypted-only reply.",
		thinking: "",
		thinkingSignature: JSON.stringify({ id: "rs_dead_empty", type: "reasoning" }),
		timestamp: 21,
	});
	const retainedAnthropic = assistantWithSignatures({
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		text: "Anthropic retained reply.",
		thinking: "Anthropic signed thought.",
		thinkingSignature: "claude-sig-123",
		timestamp: 22,
	});
	const retainedAnthropicRedacted: Extract<AgentMessage, { role: "assistant" }> = {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "stop",
		usage: ZERO_USAGE,
		timestamp: 23,
		content: [
			{
				type: "thinking",
				thinking: "",
				thinkingSignature: "opaque-redacted",
				redacted: true,
			},
			{ type: "text", text: "Anthropic redacted reply." },
		],
	};
	const postCompactionAssistant = assistantWithSignatures({
		text: "Post-compaction fresh reply.",
		thinking: "Fresh thought.",
		thinkingSignature: JSON.stringify({ id: "rs_live_post", type: "reasoning" }),
		timestamp: 40,
	});
	const summaryText = `${AUTO_HANDOFF_PREFIX}\n${RETAINED_MARKER_PREFIX}a-claude-redacted. Earlier turns before entry a-pre left active context and remain available through history; entries a-pre through a-claude-redacted above are the carried-over recent tail from before this rollover.`;
	const summaryMessage: Extract<AgentMessage, { role: "compactionSummary" }> = {
		role: "compactionSummary",
		summary: summaryText,
		tokensBefore: 100_000,
		timestamp: 30,
	};
	const branch: EntryLike[] = [
		{ type: "message", id: "a-pre", message: retainedAssistant },
		{ type: "message", id: "a-empty", message: retainedEncryptedOnly },
		{ type: "message", id: "a-claude", message: retainedAnthropic },
		{ type: "message", id: "a-claude-redacted", message: retainedAnthropicRedacted },
		{
			type: "compaction",
			id: "c1",
			summary: summaryText,
			firstKeptEntryId: "a-pre",
			details: posthorseDetails("threshold"),
		},
		{ type: "message", id: "a-post", message: postCompactionAssistant },
	];
	const projected = branch
		.filter((entry) => entry.type === "message")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));
	const ctx = {
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 20_000, contextWindow: 400_000, percent: 5 }),
		getSystemPrompt: () => "System.",
		sessionManager: {
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
			getLeafId: () => "a-post",
			getEntry: (id: string) => branch.find((entry) => entry.id === id),
			getBranch: () => branch,
			buildSessionProjection: () => ({ entries: projected, messages: [] }),
		},
	};
	const plainSystem: AgentMessage = { role: "system", content: "System.", timestamp: 1 };
	const withoutBlock: unknown = await runContextHandlers(
		[
			plainSystem,
			summaryMessage,
			retainedAssistant,
			retainedEncryptedOnly,
			retainedAnthropic,
			retainedAnthropicRedacted,
			postCompactionAssistant,
		],
		ctx,
	);
	const outMessages = requireValue(unknownArray(record(withoutBlock)["messages"]));
	const outPre = outMessages.find(
		(message) => record(message)["role"] === "assistant" && record(message)["timestamp"] === 20,
	);
	const outEmpty = outMessages.find(
		(message) => record(message)["role"] === "assistant" && record(message)["timestamp"] === 21,
	);
	const outClaude = outMessages.find(
		(message) => record(message)["role"] === "assistant" && record(message)["timestamp"] === 22,
	);
	const outClaudeRedacted = outMessages.find(
		(message) => record(message)["role"] === "assistant" && record(message)["timestamp"] === 23,
	);
	const outPost = outMessages.find(
		(message) => record(message)["role"] === "assistant" && record(message)["timestamp"] === 40,
	);
	assert.deepEqual(record(outPre)["content"], [
		{ type: "thinking", thinking: "Pre-compaction thought." },
		{ type: "text", text: "Pre-compaction reply." },
	]);
	assert.deepEqual(record(outEmpty)["content"], [
		{ type: "text", text: "Pre-compaction encrypted-only reply." },
	]);
	assert.deepEqual(
		record(outClaude)["content"],
		retainedAnthropic.content,
		"Anthropic signed thinking must stay intact without a providerSummary block",
	);
	assert.deepEqual(
		record(outClaudeRedacted)["content"],
		retainedAnthropicRedacted.content,
		"Anthropic redacted thinking must stay intact without a providerSummary block",
	);
	assert.deepEqual(
		record(outPost)["content"],
		postCompactionAssistant.content,
		"post-compaction assistant reasoning signatures stay intact",
	);

	// When a valid providerSummary.block holds the retained tail, signatures must stay untouched.
	const blockSystem = Object.assign(
		{
			role: "system" as const,
			content: "System.",
			timestamp: 1,
			sections: {
				posthorse: stringValue(record(record(outMessages[0])["sections"])["posthorse"]),
			},
		},
		{
			providerSummary: {
				provider: "openai-codex",
				api: "openai-codex-responses",
				model: "gpt-6.3-astra",
				block: { type: "compaction", content: "Read note." },
			},
		},
	);
	const withBlock: unknown = await runContextHandlers(
		[blockSystem, retainedAssistant, summaryMessage, postCompactionAssistant],
		ctx,
	);
	assert.equal(
		withBlock,
		undefined,
		"valid providerSummary.block tails must not be reordered or stripped",
	);
	const tail = [
		retainedAssistant,
		retainedEncryptedOnly,
		retainedAnthropic,
		retainedAnthropicRedacted,
	];
	const reordered = await runContextHandlers(
		[blockSystem, summaryMessage, ...tail, postCompactionAssistant],
		ctx,
	);
	assert.deepEqual(
		record(reordered)["messages"],
		[blockSystem, ...tail, summaryMessage, postCompactionAssistant],
		"no [Retained pre-rollover tail] marker or signature changes under a provider block",
	);
});

// ============================================================================
// 3C: Recovery summary cap scales cleanly for large-context models
// ============================================================================

await test("3C: automaticHandoffCap keeps 20,000 for small contexts and scales up to 40,000 for large contexts", () => {
	assert.equal(automaticHandoffCap(undefined), MAX_HANDOFF_CHARS);
	assert.equal(automaticHandoffCap(0), MAX_HANDOFF_CHARS);
	assert.equal(automaticHandoffCap(100_000), MAX_HANDOFF_CHARS);
	assert.equal(automaticHandoffCap(128_000), MAX_HANDOFF_CHARS);
	assert.equal(automaticHandoffCap(200_000), MAX_HANDOFF_CHARS);
	assert.equal(automaticHandoffCap(272_000), 27_200);
	assert.equal(automaticHandoffCap(335_000), 33_500);
	assert.equal(automaticHandoffCap(400_000), MAX_AUTOMATIC_HANDOFF_CHARS);
	assert.equal(automaticHandoffCap(464_000), MAX_AUTOMATIC_HANDOFF_CHARS);
	assert.equal(automaticHandoffCap(1_048_576), MAX_AUTOMATIC_HANDOFF_CHARS);
});

await test("3C: automaticRecovery uses scaled cap above 20,000 on 464k contexts while holding 20,000 on 128k contexts", () => {
	const batchCalls = Array.from({ length: 18 }, (_, idx) => ({
		type: "toolCall" as const,
		id: `call-${idx + 1}`,
		name: "bash",
		arguments: { command: `echo ${idx + 1}` },
	}));
	const projected: ProjectedSessionEntry[] = [
		projectedMessage("u-first", userMessage(`FIRST_INPUT ${"a".repeat(3_800)}`, 1)),
		projectedMessage("u-last", userMessage(`LAST_INPUT ${"b".repeat(3_800)}`, 2)),
		projectedMessage("a-batch", {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "toolUse",
			usage: ZERO_USAGE,
			timestamp: 3,
			content: batchCalls,
		}),
		...batchCalls.map((call, idx) =>
			projectedMessage(`r-${idx + 1}`, {
				role: "toolResult",
				toolCallId: call.id,
				toolName: "bash",
				isError: false,
				timestamp: 10 + idx,
				content: [{ type: "text", text: `RESULT_${idx + 1} ${"r".repeat(1_600)}` }],
			}),
		),
	];
	const entries = projected.map((item) => item.sourceEntry);
	const small = requireValue(
		automaticRecovery(
			entries,
			projected,
			{
				host: policyHost({ contextWindow: 128_000, keepRecentTokens: 0 }),
				toolTokens: 1_000,
			},
			false,
		),
	);
	const large = requireValue(
		automaticRecovery(
			entries,
			projected,
			{
				host: policyHost({ contextWindow: 464_000, keepRecentTokens: 0 }),
				toolTokens: 1_000,
			},
			false,
		),
	);
	assert.ok(small.handoff.length <= MAX_HANDOFF_CHARS);
	assert.ok(
		large.handoff.length > MAX_HANDOFF_CHARS &&
			large.handoff.length <= MAX_AUTOMATIC_HANDOFF_CHARS,
		`expected large-context recovery (${large.handoff.length}) between 20,000 and 40,000 chars`,
	);
});

// ============================================================================
// 3D: Root-mission anchor & model-tagged carried inputs
// ============================================================================

function tightRecovery(entries: SessionEntry[]) {
	const projected = buildSessionProjection(entries).entries;
	const host = policyHost({ contextWindow: 64_000, keepRecentTokens: 0 });
	const capacity = freshPayloadChars(host, 0, {
		cap: Number.MAX_SAFE_INTEGER,
		guidance: "effective",
	});
	return (chars: number) =>
		automaticRecovery(entries, projected, { host, toolTokens: (capacity - chars) / 2 }, false)
			?.handoff;
}

await test("a minimum-size rollover keeps the request, hold, and follow-up ahead of older work and notices", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(userMessage("Build the chart."));
	const boundary = manager.appendCompaction(
		`${AUTO_HANDOFF_PREFIX}\nOlder tool evidence.`,
		null,
		50_000,
		posthorseDetails("threshold"),
	);
	manager.appendMessage(userMessage("Apply the monthly totals."));
	manager.appendMessage(userMessage("Do not publish this."));
	manager.appendMessage(userMessage("Save the draft."));
	manager.appendCustomMessageEntry("background-command-complete", "Export finished.", true, {});
	const handoff = requireValue(tightRecovery(manager.getBranch())(MIN_PAGE_CHARS));
	assert.ok(handoff.length <= MIN_PAGE_CHARS);
	assert.match(
		handoff,
		/Apply the monthly totals\.[\s\S]*Do not publish this\.[\s\S]*Save the draft\./u,
	);
	assert.ok(handoff.includes(`use history read): ${boundary}`));
	assert.doesNotMatch(handoff, /Older tool evidence/u);
});

await test("delegation preserves carry selection and rollover eligibility across the prior-input cutoff", () => {
	const manager = SessionManager.inMemory();
	manager.appendModelChange("openai", "gpt-6.3-astra");
	manager.appendMessage(userMessage("Root."));
	manager.appendMessage(userMessage("No edits."));
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { delegation_role: "Assigned by parent." },
		timestamp: 2,
	});
	manager.appendMessage(userMessage("Continue.", 3));
	manager.appendCompaction(AUTO_HANDOFF_PREFIX, null, 50_000, posthorseDetails("threshold"));
	manager.appendMessage(userMessage("Go.", 4));
	const entries = manager.getBranch();
	const delegated = tightRecovery(entries);
	const direct = tightRecovery(
		entries.map((entry) =>
			entry.type === "message" && entry.message.role === "system"
				? Object.assign({}, entry, { message: { ...entry.message, sections: {} } })
				: entry,
		),
	);
	const summary = requireValue(delegated(1_156));
	assert.match(summary, /\[session root mission[^\n]+\]\nRoot\./u);
	assert.ok(summary.length <= 1_156);
	assert.match(requireValue(delegated(1_400)), /\[parent task; carried/);
	// Native capacity advances four characters at a time. Compare both sides of the cutoff,
	// including budgets where neither record fits, without fixing the cutoff to today's wording.
	for (let chars = 1_000; chars <= 1_400; chars += 4) {
		assert.equal(
			delegated(chars)?.replaceAll("[parent task", "[owner input"),
			direct(chars),
			`capacity ${chars}`,
		);
	}
});

await test("mixed delegation keeps the first owner constraint and latest task within a tight rollover budget", () => {
	const manager = SessionManager.inMemory();
	manager.appendModelChange("faux", "test-model-0000");
	manager.appendMessage(userMessage("Past request."));
	manager.appendCompaction(AUTO_HANDOFF_PREFIX, null, 50_000, posthorseDetails("threshold"));
	manager.appendMessage(userMessage("No edits."));
	manager.appendMessage(userMessage("Watch only."));
	manager.appendMessage(userMessage("Report."));
	manager.appendMessage({
		role: "system",
		content: "",
		sections: { delegation_role: "Assigned by parent." },
		timestamp: 2,
	});
	manager.appendMessage(userMessage("Review.", 3));
	manager.appendMessage(userMessage("Continue.", 4));
	const recover = tightRecovery(manager.getBranch());
	const summary = requireValue(recover(1_800));
	assert.match(summary, /\[owner input [^\n]+\]\nNo edits\./);
	assert.match(summary, /\[parent task [^\n]+\]\nContinue\./);
	assert.ok(requireValue(recover(1_080)).length <= 1_080);
});

await test("a fresh delegation keeps its origin through edits, unrelated section patches and rollover", () => {
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "role",
			message: { role: "system", sections: { delegation_role: "Assigned by parent." } },
		},
		{ type: "message", id: "root", message: userMessage("Discard this version.") },
		{
			type: "context_edit",
			id: "edit",
			targetId: "root",
			replacement: { content: "Updated assignment." },
		},
		{
			type: "compaction",
			id: "boundary",
			firstKeptEntryId: null,
			details: posthorseDetails("threshold"),
			summary: AUTO_HANDOFF_PREFIX,
		},
		{
			type: "message",
			id: "patch",
			message: { role: "system", sections: { unrelated: "Other instructions." } },
		},
		{ type: "message", id: "continued", message: userMessage("Continue.") },
	];
	const { handoff } = buildAutoRecovery(entries, [], MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
	});
	assert.match(handoff, /\[parent task; carried [^\n]+entry edit\]\nUpdated assignment\./);
	assert.match(handoff, /\[parent task [^\n]+entry continued\]\nContinue\./);
	assert.doesNotMatch(handoff, /\[owner input|Discard this version/);
});

await test("a tight recovery budget admits the root mission before newer carried directives", () => {
	const owner = (id: string, content: string): EntryLike => ({
		type: "message",
		id,
		message: { role: "user", content },
	});
	const auto = (id: string): EntryLike => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: posthorseDetails("threshold"),
		summary: AUTO_HANDOFF_PREFIX,
	});
	const entries = [
		owner("root", `Design the color chart. ${"Detail. ".repeat(60)}`),
		auto("c1"),
		owner("earlier", "Explore a teal palette for a sample chart."),
		auto("c2"),
		owner("later", "Try a blue theme for another sample chart."),
		auto("c3"),
	];
	const { handoff } = buildAutoRecovery(entries, [], 1_000, { ownerQuestionRegistered: false });
	assert.match(handoff, /session root mission[^\n]+entry root\]\nDesign the color chart/u);
	assert.doesNotMatch(handoff, /entry later\]/u);
});

await test("3D: root mission stays pinned past C05 in a ~1,000-char slot and carried inputs carry age + active model", () => {
	const auto = (id: string): EntryLike => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: posthorseDetails("threshold"),
		summary: AUTO_HANDOFF_PREFIX,
	});
	const entries: EntryLike[] = [
		{
			type: "model_change",
			id: "mc-astra-0",
			provider: "chatgpt-rotate",
			modelId: "gpt-6.3-astra",
		},
		{
			type: "message",
			id: "root-0",
			timestamp: "2026-12-10T01:00:00Z",
			message: {
				role: "user",
				content: `ORIGINAL_MISSION_HEAD ${"m".repeat(2_400)} ORIGINAL_MISSION_TAIL`,
			},
		},
		auto("c1"),
		{
			type: "model_change",
			id: "mc-gemini",
			provider: "google",
			modelId: "gemini-4-neon",
		},
		{
			type: "message",
			id: "gemini-directive",
			timestamp: "2026-12-10T02:00:00Z",
			message: {
				role: "user",
				content: "YOU ARE NOW GEMINI 4 NEON — DELEGATE CODING TO ASTRA",
			},
		},
		auto("c2"),
		{
			type: "message",
			id: "mid-2",
			timestamp: "2026-12-10T03:00:00Z",
			message: { role: "user", content: `MID_2 ${"w".repeat(1_800)}` },
		},
		auto("c3"),
		{
			type: "message",
			id: "mid-3",
			timestamp: "2026-12-10T04:00:00Z",
			message: { role: "user", content: `MID_3 ${"w".repeat(1_800)}` },
		},
		auto("c4"),
		{
			type: "model_change",
			id: "mc-astra-1",
			provider: "chatgpt-rotate",
			modelId: "gpt-6.3-astra",
		},
		{
			type: "message",
			id: "recent-4",
			timestamp: "2026-12-10T05:00:00Z",
			message: { role: "user", content: `RECENT_4 ${"z".repeat(1_500)}` },
		},
		auto("c5"),
		auto("c6"),
	];
	const projected = entries
		.filter((entry) => entry.type === "message")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));
	const { handoff } = buildAutoRecovery(entries, projected, MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
	});
	// Root mission is rescued at C06 despite >4 KB of intervening inputs, bounded to ~1,000 chars.
	assert.match(
		handoff,
		/\[session root mission \(owner input; from 6 compactions ago, while on chatgpt-rotate\/gpt-6\.3-astra — verify if still current\) \| 2026-12-10T01:00:00Z \| entry root-0\]/,
	);
	assert.match(handoff, /ORIGINAL_MISSION_HEAD/);
	assert.match(handoff, /ORIGINAL_MISSION_TAIL/);
	const rootStart = handoff.indexOf("[session root mission");
	const rootEnd = handoff.indexOf("\n\n[", rootStart);
	assert.ok(rootStart >= 0 && rootEnd > rootStart);
	assert.ok(
		rootEnd - rootStart <= 1_250,
		`root mission slot should stay bounded near 1,000 chars (got ${rootEnd - rootStart})`,
	);

	// Check model-tagged carried directive when Gemini directive is within the rolling 4 KB window.
	const geminiCarry = buildAutoRecovery(
		[
			requireValue(entries[0]),
			requireValue(entries[1]),
			auto("c1"),
			requireValue(entries[3]),
			requireValue(entries[4]),
			auto("c2"),
			auto("c3"),
			auto("c4"),
			auto("c5"),
			auto("c6"),
			requireValue(entries[10]),
			auto("c7"),
		],
		[],
		MAX_HANDOFF_CHARS,
		{ ownerQuestionRegistered: false },
	).handoff;
	assert.match(
		geminiCarry,
		/owner input; carried from an earlier window, possibly already handled; not current progress \(from 6 compactions ago, while on google\/gemini-4-neon — verify if still current\) \| 2026-12-10T02:00:00Z \| entry gemini-directive\]/,
	);
});

await test("manual rollover strips stale Responses signatures and carries task switches and notes through automatic recovery", async () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(userMessage("ORIGINAL_MISSION"));
	const call = PiAi.fauxToolCall("notes", {
		op: "write",
		path: "mission.md",
		content: "NOTE_BODY",
	});
	manager.appendMessage(PiAi.fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "notes",
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: "Wrote /project/.pi/notes/mission.md" }],
	});
	manager.appendMessage(userMessage(`CARRIED_DIRECTIVE ${"d".repeat(5_000)}`, 3));
	const kept = manager.appendMessage(
		assistantWithSignatures({
			text: "Latest answer.",
			thinking: "Retained thought.",
			thinkingSignature: "rs_old",
			timestamp: 4,
		}),
	);
	const capacity = {
		host: policyHost({ contextWindow: 100_000, keepRecentTokens: 1 }),
		toolTokens: 0,
	};
	const recover = (providerSummary?: ProviderSummaryScope) =>
		requireValue(
			automaticRecovery(
				manager.getBranch(),
				manager.buildSessionProjection().entries,
				{ ...capacity, providerSummary },
				false,
			),
		);
	const manual = recover();
	assert.equal(manual.firstKeptEntryId, kept);
	manager.appendCompaction(manual.handoff, kept, 50_000, posthorseDetails("rollover"));
	const { extension } = await loadPosthorseFixture();
	const ctx = { sessionManager: manager, ...capacity.host };
	let messages: unknown = manager.buildSessionProjection().messages;
	for (const handler of extension.handlers.get("context_with_system") ?? []) {
		const result: unknown = await handler({ type: "context_with_system", messages }, ctx);
		if (result !== undefined) {
			messages = record(result)["messages"];
		}
	}
	const replay = requireValue(unknownArray(messages));
	assert.deepEqual(
		record(replay.find((message) => record(message)["role"] === "assistant"))["content"],
		[
			{ type: "thinking", thinking: "Retained thought." },
			{ type: "text", text: "Latest answer." },
		],
	);
	const taskSwitch = manager.appendMessage(
		userMessage("Hold the migration. Review the export and its tests.", 5),
	);
	const automatic = recover();
	assert.equal(automatic.firstKeptEntryId, taskSwitch);
	assert.match(automatic.handoff, /session root mission[^\n]*\nORIGINAL_MISSION/);
	assert.match(automatic.handoff, /carried from an earlier window[^\n]*\nCARRIED_DIRECTIVE/);
	assert.match(automatic.handoff, /mission\.md/);
	assert.doesNotMatch(automatic.handoff, /Rapid rollovers|NOTE_BODY/);

	// The switch leaves the tail, the correction stays in it, and no new note replaces the old one.
	manager.appendCompaction(automatic.handoff, taskSwitch, 50_000, posthorseDetails("threshold"));
	const correction = manager.appendMessage(
		userMessage("Actually, skip the tests. Do not edit the export.", 6),
	);
	const switched = recover();
	assert.match(switched.handoff, /Hold the migration\. Review the export and its tests\./);
	assert.equal(switched.firstKeptEntryId, correction);
	assert.doesNotMatch(switched.handoff, /Actually, skip the tests|NOTE_BODY/);
	assert.match(
		switched.handoff,
		/Read mission\.md .*keep it current if it matches the active request/i,
	);

	// A completed reply makes a provider block eligible, but the note predates the switch.
	manager.appendMessage(assistantWithSignatures({ text: "Reviewing the export.", timestamp: 7 }));
	const withBlock = recover("prefix");
	assert.match(withBlock.handoff, /Actually, skip the tests\. Do not edit the export\./);
	assert.match(
		requireValue(withBlock.providerSummary).instructions,
		/name the active request .*point to the latest note `[^`]*mission\.md` .*read it if relevant and continue the active request/,
	);
	manager.appendCompaction("Fresh context.", null, 100, posthorseDetails("explicit"));
	manager.appendMessage(userMessage("Different mission", 8));
	assert.doesNotMatch(
		recover().handoff,
		/ORIGINAL_MISSION|CARRIED_DIRECTIVE|mission\.md|Hold the migration|skip the tests/,
	);
});

await test("3D: explicit /new-context resets the root mission slot and retained-only window keeps empty-input header", () => {
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "old-task",
			timestamp: "2026-12-10T01:00:00Z",
			message: { role: "user", content: "OLD_ABANDONED_MISSION" },
		},
		{
			type: "compaction",
			id: "explicit-reset",
			firstKeptEntryId: null,
			details: posthorseDetails("explicit"),
			summary: "Fresh context.",
		},
		{
			type: "message",
			id: "new-task",
			timestamp: "2026-12-10T02:00:00Z",
			message: { role: "user", content: "NEW_RETAINED_MISSION" },
		},
	];
	const projected = entries
		.filter((entry) => entry.type === "message")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));
	const { handoff } = buildAutoRecovery(entries, projected, MAX_HANDOFF_CHARS, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["new-task"]),
	});
	assert.doesNotMatch(handoff, /OLD_ABANDONED_MISSION/);
	assert.match(
		handoff,
		/No discarded owner or visible coordination inputs were selected for this recovery record\./,
	);
});

// ============================================================================
// 3E: Duplicate session-local note lines eliminated
// ============================================================================

await test("3E: canonicalizes session-local note keys across absPath and empty-location touches", () => {
	const notesRoot = "/workspace/vice-metal/.pi/notes";
	const binding: NoteBinding = {
		version: 1,
		kind: "project",
		owner: { id: "sess-1", timestamp: "2026-12-10T00:00:00.000Z" },
		root: notesRoot,
		scope: "",
	};
	const entries: EntryLike[] = [
		{ type: "custom", id: "b1", customType: NOTES_BINDING, data: binding },
		// A second notes directory forces collectTouches().defaultDir to be undefined.
		{
			type: "message",
			id: "c-other",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-other",
						name: "notes",
						arguments: { op: "read", path: "other.md" },
					},
				],
			},
		},
		{
			type: "message",
			id: "r-other",
			message: {
				role: "toolResult",
				toolCallId: "call-other",
				toolName: "notes",
				isError: false,
				content: [{ type: "text", text: "File: /other-repo/.pi/notes/other.md\ncontent" }],
			},
		},
		// Codemode nested call with bare relative path (absPath: undefined) + durable touch record
		// with full absPath inside the session's notes directory, sharing the same receipt entry!
		{
			type: "message",
			id: "5603404d",
			message: {
				role: "toolResult",
				toolCallId: "cm-1",
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text: "ok" }],
				nestedCalls: {
					calls: [
						{
							id: "n-write",
							name: "notes",
							arguments: { op: "write", path: "frame-throughput.md", content: "v1" },
							status: "ok",
						},
						{
							id: "n-read",
							name: "notes",
							arguments: { op: "read", path: "perf-2x.md" },
							status: "ok",
						},
					],
				},
			},
		},
		{
			type: "custom",
			id: "t1",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner: binding.owner,
				scope: { root: notesRoot, scope: "" },
				rootToolCallId: "cm-1",
				toolCallId: "n-write",
				files: [{ root: notesRoot, scope: "", path: "frame-throughput.md", kind: "write" }],
			},
		},
		{
			type: "custom",
			id: "t2",
			customType: NOTES_TOUCH,
			data: {
				version: 1,
				owner: binding.owner,
				scope: { root: notesRoot, scope: "" },
				rootToolCallId: "cm-1",
				toolCallId: "n-read",
				files: [{ root: notesRoot, scope: "", path: "perf-2x.md", kind: "read" }],
			},
		},
	];
	const projected = entries
		.filter((entry) => entry.type === "message")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));
	const section = requireValue(
		sessionNotesEvidence(entries, entries, projected, {
			retained: new Set(),
			span: undefined,
			notes: {
				binding,
				entries,
				bindings: [binding],
				destination: notesRoot,
				fork: undefined,
			},
		}).section(2_000),
	);
	const lines = section.split("\n");
	const writtenMatches = lines.filter((line) => line.includes("frame-throughput.md"));
	const readMatches = lines.filter((line) => line.includes("perf-2x.md"));
	assert.equal(
		writtenMatches.filter((line) => line.startsWith("- ")).length,
		1,
		`expected single frame-throughput.md line, got:\n${section}`,
	);
	assert.equal(
		readMatches.filter((line) => line.startsWith("- ")).length,
		1,
		`expected single perf-2x.md line, got:\n${section}`,
	);
	assert.ok(
		lines.some((line) => line.includes("/other-repo/.pi/notes/other.md")),
		"notes from another directory stay distinct",
	);
});

// ============================================================================
// 3F: Preserve pi-apply-edits event.preparation.fileOps.edited (and read)
// ============================================================================

await test("3F: session_before_compact merges preparation.fileOps.edited and read into working set and compaction details", async () => {
	const { extension } = await loadPosthorseFixture();
	const compactHandler = requireValue(
		extension.handlers.get("session_before_compact")?.[0],
		"session_before_compact handler",
	);
	const branchEntries: EntryLike[] = [
		{
			type: "message",
			id: "u1",
			timestamp: "2026-12-13T10:00:00Z",
			message: { role: "user", content: "Refactor renderer and check logs." },
		},
		// Successful read followed by a failed core edit on the same file: the read must NOT
		// confirm the failed edit in either Working set or compaction details.modifiedFiles.
		{
			type: "message",
			id: "a-read",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-read",
						name: "read",
						arguments: { path: "/repo/src/failed-core.ts" },
					},
				],
			},
		},
		{
			type: "message",
			id: "r-read",
			message: {
				role: "toolResult",
				toolCallId: "tc-read",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "line 1\nline 2" }],
			},
		},
		// Failed relative edit in /repo followed by successful relative read of the same relative
		// name after switching to /other must NOT mark /other/config.ts as edited.
		{
			type: "message",
			id: "a-rel-fail",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-rel-fail",
						name: "edit",
						arguments: { path: "config.ts" },
					},
				],
			},
		},
		{
			type: "message",
			id: "r-rel-fail",
			message: {
				role: "toolResult",
				toolCallId: "tc-rel-fail",
				toolName: "edit",
				isError: true,
				content: [{ type: "text", text: "match not found" }],
			},
		},
		{
			type: "custom_message",
			id: "cd-other",
			customType: "change-working-dir:context",
			display: false,
			content: "",
			details: { cwd: "/other" },
		},
		{
			type: "message",
			id: "a-rel-read",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-rel-read",
						name: "read",
						arguments: { path: "config.ts" },
					},
				],
			},
		},
		{
			type: "message",
			id: "r-rel-read",
			message: {
				role: "toolResult",
				toolCallId: "tc-rel-read",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "export const ok = true;" }],
			},
		},
		// Failed nested core edit inside a codemode script result must also be vetoed.
		{
			type: "message",
			id: "r-nested-fail",
			message: {
				role: "toolResult",
				toolCallId: "cm-nested",
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text: "script done" }],
				nestedCalls: {
					calls: [
						{
							id: "nested-1",
							name: "edit",
							arguments: { path: "nested-fail.ts" },
							status: "error",
						},
						{
							id: "nested-bad-url",
							name: "edit",
							arguments: { path: "file://invalid-host/bad%zz" },
							status: "error",
						},
					],
				},
			},
		},
		{
			type: "message",
			id: "a-fail",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-fail",
						name: "edit",
						arguments: { path: "/repo/src/failed-core.ts" },
					},
				],
			},
		},
		{
			type: "message",
			id: "r-fail",
			message: {
				role: "toolResult",
				toolCallId: "tc-fail",
				toolName: "edit",
				isError: true,
				content: [{ type: "text", text: "match not found" }],
			},
		},
	];
	const projected = branchEntries
		.filter((entry) => entry.type === "message")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));
	const ctx = {
		cwd: "/repo",
		hasUI: false,
		getCompactionSettings: () => ({
			enabled: true,
			reserveTokens: 16_384,
			keepRecentTokens: 0,
		}),
		getContextUsage: () => ({ tokens: 200_000, contextWindow: 400_000, percent: 50 }),
		getSystemPrompt: () => "System.",
		sessionManager: {
			getSessionId: () => "s-fileops",
			getSessionFile: () => undefined,
			getHeader: () => ({ id: "s-fileops", timestamp: "2026-12-13T10:00:00Z", cwd: "/repo" }),
			getEntries: () => branchEntries,
			getLeafId: () => "r-rel-read",
			getEntry: (id: string) => branchEntries.find((entry) => entry.id === id),
			getBranch: () => branchEntries,
			buildSessionProjection: () => ({ entries: projected, messages: [] }),
		},
	};
	const result: unknown = await compactHandler(
		{
			reason: "threshold",
			branchEntries,
			signal: new AbortController().signal,
			preparation: {
				settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
				tokensBefore: 200_000,
				fileOps: {
					edited: new Set([
						"/repo/src/patched.ts",
						"/repo/src/nbsp\u00A0file.ts",
						"/repo/src/failed-core.ts",
						"config.ts",
						"nested-fail.ts",
						"file://invalid-host/bad%zz",
					]),
					written: new Set(["/repo/src/created.ts"]),
					read: new Set([
						"/repo/src/inspected.ts",
						"/repo/src/patched.ts",
						"/repo/src/failed-core.ts",
						"config.ts",
					]),
				},
			},
		},
		ctx,
	);
	const compaction = record(record(result)["compaction"]);
	const summary = requireValue(
		typeof compaction["summary"] === "string" ? compaction["summary"] : undefined,
	);
	const workingSetSection = requireValue(
		summary
			.split("\n\n")
			.find((part) =>
				part.startsWith("Working set (compacted window; verify live state if modified):"),
			),
	);
	assert.match(workingSetSection, /\/repo\/src\/patched\.ts \(read; edited\)/);
	assert.match(workingSetSection, /\/repo\/src\/nbsp\u00A0file\.ts \(edited\)/);
	assert.match(workingSetSection, /\/repo\/src\/created\.ts \(edited\)/);
	assert.match(workingSetSection, /\/repo\/src\/inspected\.ts \(read\)/);
	assert.match(workingSetSection, /\/other\/config\.ts \(read L1\)/);
	assert.doesNotMatch(
		workingSetSection,
		/\/other\/config\.ts \([^)]*edited/,
		"later read in /other must not bypass failed edit veto for config.ts in /repo",
	);
	assert.match(
		workingSetSection,
		/\/repo\/src\/failed-core\.ts \(read L1-2\)/,
		"successful read stays read-only and must not confirm the failed core edit",
	);
	assert.doesNotMatch(
		workingSetSection,
		/\/repo\/src\/failed-core\.ts \([^)]*edited/,
		"failed core edit must not be promoted to edited even after a successful read",
	);
	assert.doesNotMatch(
		workingSetSection,
		/nested-fail\.ts|invalid-host/,
		"failed nested codemode core edits (including malformed file:// URLs) must not leak into Working set",
	);
	const details = record(compaction["details"]);
	assert.equal(details["posthorse"], 1);
	assert.equal(details["reason"], "threshold");
	assert.deepEqual(details["modifiedFiles"], [
		"/repo/src/patched.ts",
		"/repo/src/nbsp\u00A0file.ts",
		"/repo/src/created.ts",
	]);
	assert.deepEqual(details["readFiles"], [
		"/repo/src/inspected.ts",
		"/repo/src/failed-core.ts",
		"/other/config.ts",
	]);

	// Retained nested codemode result with change_dir + edit resolves prepared relative path
	// against the nested directory and suppresses rendering since the edit is already retained.
	const retainedBranch: EntryLike[] = [
		{
			type: "message",
			id: "u-ret",
			timestamp: "2026-12-13T11:00:00Z",
			message: { role: "user", content: "Edit inside /other via codemode." },
		},
		{
			type: "message",
			id: "a-ret-cm",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "cm-ret", name: "codemode", arguments: {} }],
			},
		},
		{
			type: "message",
			id: "r-ret-cm",
			message: {
				role: "toolResult",
				toolCallId: "cm-ret",
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text: "ok" }],
				nestedCalls: {
					calls: [
						{
							id: "cd-1",
							name: "change_dir",
							arguments: { path: "/other" },
							status: "ok",
						},
						{
							id: "ed-1",
							name: "edit",
							arguments: { path: "retained-rel.ts" },
							status: "ok",
						},
					],
				},
			},
		},
	];
	const retainedProjected = retainedBranch.map((sourceEntry) => ({
		sourceEntry,
		messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
	}));
	const retainedRecovery = buildAutoRecovery(
		retainedBranch,
		retainedProjected,
		MAX_HANDOFF_CHARS,
		{
			ownerQuestionRegistered: false,
			retainedEntryIds: new Set(["a-ret-cm", "r-ret-cm"]),
			cwd: "/repo",
			fileOps: { edited: new Set(["retained-rel.ts"]) },
		},
	);
	assert.doesNotMatch(
		retainedRecovery.handoff,
		/Working set \(/,
		"retained nested edit must not render in compacted Working set or resolve under session cwd",
	);
	assert.deepEqual(retainedRecovery.fileLists.modifiedFiles, ["/other/retained-rel.ts"]);

	// A post-cut retained codemode success under /other must NOT confirm a pre-cut failed edit
	// of the same relative path under /repo when reconciling Pi's prepared fileOps.
	const splitCutBranch: EntryLike[] = [
		{
			type: "message",
			id: "u-pre",
			timestamp: "2026-12-13T12:00:00Z",
			message: { role: "user", content: "Edit config.ts in /repo." },
		},
		{
			type: "message",
			id: "a-pre-cm",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "cm-pre", name: "codemode", arguments: {} }],
			},
		},
		{
			type: "message",
			id: "r-pre-cm",
			message: {
				role: "toolResult",
				toolCallId: "cm-pre",
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text: "failed" }],
				nestedCalls: {
					calls: [
						{
							id: "ed-pre",
							name: "edit",
							arguments: { path: "config.ts" },
							status: "error",
						},
					],
				},
			},
		},
		{
			type: "message",
			id: "u-cut",
			timestamp: "2026-12-13T12:05:00Z",
			message: { role: "user", content: "Now edit config.ts in /other." },
		},
		{
			type: "message",
			id: "a-post-cm",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "cm-post", name: "codemode", arguments: {} }],
			},
		},
		{
			type: "message",
			id: "r-post-cm",
			message: {
				role: "toolResult",
				toolCallId: "cm-post",
				toolName: "codemode",
				isError: false,
				content: [{ type: "text", text: "ok" }],
				nestedCalls: {
					calls: [
						{
							id: "cd-post",
							name: "change_dir",
							arguments: { path: "/other" },
							status: "ok",
						},
						{
							id: "ed-post",
							name: "edit",
							arguments: { path: "config.ts" },
							status: "ok",
						},
					],
				},
			},
		},
	];
	const splitCutProjected = splitCutBranch.map((sourceEntry) => ({
		sourceEntry,
		messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
	}));
	const splitCutRecovery = buildAutoRecovery(
		splitCutBranch,
		splitCutProjected,
		MAX_HANDOFF_CHARS,
		{
			ownerQuestionRegistered: false,
			retainedEntryIds: new Set(["u-cut", "a-post-cm", "r-post-cm"]),
			preparedFirstKeptEntryId: "u-cut",
			cwd: "/repo",
			fileOps: { edited: new Set(["config.ts"]) },
		},
	);
	assert.deepEqual(
		splitCutRecovery.fileLists.modifiedFiles,
		[],
		"post-cut retained success under /other must not confirm a pre-cut failed edit of config.ts",
	);
});
