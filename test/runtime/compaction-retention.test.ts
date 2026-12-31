import assert from "node:assert/strict";
import { test } from "node:test";
import * as PiAi from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import {
	AUTO_HANDOFF_PREFIX,
	MAX_AUTOMATIC_HANDOFF_CHARS,
	MAX_HANDOFF_CHARS,
	RETAINED_MARKER_PREFIX,
	automaticHandoffCap,
	posthorseDetails,
	unknownArray,
	type EntryLike,
} from "../../src/core-contracts.ts";
import { tokenEstimates } from "../../src/host.ts";
import {
	hostMakesProviderSummary,
	hostProviderSummaryScope,
	isPersonalSignInWithChatGPT,
	providerSummaryInstructions,
	type ProviderSummaryScope,
} from "../../src/provider-summary.ts";
import { retentionCosts } from "../../src/retention-cost.ts";
import { automaticRecovery } from "../../src/retention.ts";
import { stripRetainedThinkingSignatures } from "../../src/rollover.ts";
import { deepFreeze, record, requireValue, stringValue } from "../harness.ts";
import {
	ZERO_USAGE,
	assistantWithSignatures,
	branchSessionContext,
	loadPosthorseFixture,
	policyHost,
	projectedMessage,
	userMessage,
} from "./compaction-retention-helpers.ts";

await test("retention sizing ignores opaque signatures while still bounding visible text and thinking", () => {
	const hugeSignature = "S".repeat(72_000);
	const signedProjected: ProjectedSessionEntry[] = [
		projectedMessage("u1", userMessage("Turn 1 question", 1)),
		projectedMessage(
			"a1",
			assistantWithSignatures({
				text: "Turn 1 answer.",
				thinking: "Short note.",
				thinkingSignature: hugeSignature,
				textSignature: "T".repeat(40_000),
				toolCallId: "tc-1",
				thoughtSignature: "G".repeat(40_000),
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
	// Real text is < 100 tokens while signatures exceed 55,000 tokens; Posthorse overrides an inflated host cut.
	const signed = requireValue(
		automaticRecovery(
			signedProjected.map((item) => item.sourceEntry),
			signedProjected,
			{
				host: policyHost({ contextWindow: 400_000, keepRecentTokens: 10_000 }),
				toolTokens: 1_000,
				firstKeptEntryId: "u3",
			},
			false,
		),
	);
	assert.equal(signed.firstKeptEntryId, "u1");

	const proseProjected: ProjectedSessionEntry[] = [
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
	const bounded = requireValue(
		automaticRecovery(
			proseProjected.map((item) => item.sourceEntry),
			proseProjected,
			{
				host: policyHost({ contextWindow: 400_000, keepRecentTokens: 5_000 }),
				toolTokens: 1_000,
			},
			false,
		),
	);
	assert.equal(bounded.firstKeptEntryId, "u2");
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

await test("personal SIWC skips provider summary while preserving Work Codex, API-key OpenAI, and live host probes", () => {
	const compat = {
		supportsMidConvoEffort: true,
		supportsMidConvoSystemMessages: true,
		supportsAdditionalTools: true,
	};
	const base = {
		api: "openai-responses",
		id: "gpt-6.3-astra",
		baseUrl: "https://api.openai.com/v1",
		compat,
	};
	const openaiResponses = { ...base, provider: "openai" };
	const cases = [
		["openai OAuth", openaiResponses, { isUsingOAuth: true }, true],
		[
			"chatgpt-secondary OAuth",
			{ ...base, provider: "chatgpt-secondary" },
			{ isUsingOAuth: true },
			true,
		],
		[
			"chatgpt-rotate responses",
			{ ...base, provider: "chatgpt-rotate" },
			{ isUsingOAuth: true, lastAssistantApi: "openai-responses" },
			true,
		],
		[
			"chatgpt-rotate codex",
			{ ...base, provider: "chatgpt-rotate" },
			{ isUsingOAuth: true, lastAssistantApi: "openai-codex-responses" },
			false,
		],
		["openai API key", openaiResponses, { isUsingOAuth: false }, false],
		[
			"openai-codex OAuth",
			{
				provider: "openai-codex",
				api: "openai-codex-responses",
				id: "gpt-6.3-astra",
				compat,
			},
			{ isUsingOAuth: true },
			false,
		],
	] as const;

	const hostSupports = "supportsProviderSummary" in PiAi;
	for (const [label, model, options, personal] of cases) {
		assert.equal(isPersonalSignInWithChatGPT(model, options), personal, label);
		if (hostSupports) {
			assert.equal(hostMakesProviderSummary(model, options), !personal, label);
		}
	}
	assert.equal(hostProviderSummaryScope(openaiResponses, { isUsingOAuth: true }), undefined);
	if (hostSupports) {
		assert.equal(
			hostProviderSummaryScope(openaiResponses, { isUsingOAuth: false }),
			"getProviderSummaryScope" in PiAi ? "window" : "prefix",
		);
		assert.equal(
			hostProviderSummaryScope({
				provider: "anthropic",
				api: "anthropic-messages",
				id: "claude-sonnet-5-5",
				compat: { ...compat, supportsMidConvoToolChanges: true },
			}),
			"prefix",
		);
	} else {
		assert.equal(hostProviderSummaryScope(openaiResponses), undefined);
	}
});

await test("only prefix summaries require a completed reply at the start of the tail", () => {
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

await test("a note-less summary points to retained context, not a future recovery record", () => {
	const instructions = providerSummaryInstructions(undefined);
	assert.match(instructions, /say to continue the active request using the retained context/u);
	assert.doesNotMatch(instructions, /recovery record/u);
});

await test("context_with_system strips dead pre-compaction OpenAI signatures without a block and preserves Anthropic, post-compaction, and block-backed tails", async () => {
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
	const ctx = branchSessionContext({ id: "s1", leafId: "a-post", branch });
	const plainSystem: AgentMessage = { role: "system", content: "System.", timestamp: 1 };
	const tail = [
		retainedAssistant,
		retainedEncryptedOnly,
		retainedAnthropic,
		retainedAnthropicRedacted,
	];
	const withoutBlock = await runContextHandlers(
		[plainSystem, summaryMessage, ...tail, postCompactionAssistant],
		ctx,
	);
	const outMessages = requireValue(unknownArray(record(withoutBlock)["messages"]));
	const byTimestamp = (ts: number) =>
		record(
			outMessages.find(
				(message) =>
					record(message)["role"] === "assistant" && record(message)["timestamp"] === ts,
			),
		)["content"];
	assert.deepEqual(byTimestamp(20), [
		{ type: "thinking", thinking: "Pre-compaction thought." },
		{ type: "text", text: "Pre-compaction reply." },
	]);
	assert.deepEqual(byTimestamp(21), [
		{ type: "text", text: "Pre-compaction encrypted-only reply." },
	]);
	assert.deepEqual(byTimestamp(22), retainedAnthropic.content);
	assert.deepEqual(byTimestamp(23), retainedAnthropicRedacted.content);
	assert.deepEqual(byTimestamp(40), postCompactionAssistant.content);

	// When a valid providerSummary.block holds the retained tail, signatures stay untouched.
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
	assert.equal(
		await runContextHandlers(
			[blockSystem, retainedAssistant, summaryMessage, postCompactionAssistant],
			ctx,
		),
		undefined,
	);
	const reordered = await runContextHandlers(
		[blockSystem, summaryMessage, ...tail, postCompactionAssistant],
		ctx,
	);
	assert.deepEqual(record(reordered)["messages"], [
		blockSystem,
		...tail,
		summaryMessage,
		postCompactionAssistant,
	]);
});

await test("automaticHandoffCap scales cleanly between 20,000 and 40,000 and automaticRecovery applies it", () => {
	for (const [window, expected] of [
		[undefined, MAX_HANDOFF_CHARS],
		[0, MAX_HANDOFF_CHARS],
		[200_000, MAX_HANDOFF_CHARS],
		[272_000, 27_200],
		[400_000, MAX_AUTOMATIC_HANDOFF_CHARS],
		[1_048_576, MAX_AUTOMATIC_HANDOFF_CHARS],
	] as const) {
		assert.equal(automaticHandoffCap(window), expected, String(window));
	}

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
