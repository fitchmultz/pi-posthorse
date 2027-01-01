import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { buildSessionProjection, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import type { PolicyContext } from "../../src/contracts.ts";
import { posthorseDetails } from "../../src/core-contracts.ts";
import { hostTokenEstimates, tokenEstimates } from "../../src/host.ts";
import { pendingTurnStart, retentionCosts } from "../../src/retention-cost.ts";
import { automaticRecovery, fitsRecentTail } from "../../src/retention.ts";
import { requireValue } from "../harness.ts";

function message(id: string, value: unknown) {
	return { id, type: "message", message: value };
}
function reply(input: number, cacheRead: number, cacheWrite: number) {
	const assistant = fauxAssistantMessage("Clips reviewed.");
	return {
		...assistant,
		provider: "google",
		model: "gemini",
		usage: {
			...assistant.usage,
			input,
			cacheRead,
			cacheWrite,
			totalTokens: input + cacheRead + cacheWrite,
		},
	};
}
const clips = [16, 23, 17].map((seconds, index) => ({
	type: "video",
	mimeType: "video/mp4",
	source: { kind: "file", path: `/clip-${index}.mp4`, size: 1024, mtimeMs: 1 },
	options: {
		startSec: 0,
		endSec: seconds,
		fps: 24,
		resolution: "high",
		processing: "static",
		layers: ["frames"],
	},
}));
const calls = clips.map((clip, index) => ({
	...fauxToolCall("read", { path: clip.source.path }),
	id: `read-${index}`,
	thoughtSignature: "opaque",
}));
const batch = [
	message("ask", { role: "user", timestamp: 1, content: "Inspect the three clips." }),
	message("calls", { ...reply(6_000, 25_000, 5_000), content: calls, stopReason: "toolUse" }),
	...calls.map((call, index) =>
		message(`result-${index}`, {
			role: "toolResult",
			toolName: "read",
			toolCallId: call.id,
			isError: false,
			timestamp: 3 + index,
			content: [clips[index]],
		}),
	),
	{
		id: "scoped",
		type: "custom_message",
		customType: "scoped-instructions",
		content: "Directory instructions",
		display: false,
	},
];
const consumedReply = reply(13_044, 300_000, 100_000);
const consumed = message("reply", {
	...consumedReply,
	usage: { ...consumedReply.usage, inputTokensByModality: { video: 378_000 } },
});

await test("the official fallback removes opaque signatures for content sizing without mutating history", () => {
	const assistant = fauxAssistantMessage([
		{ type: "thinking", thinking: "plan", thinkingSignature: "secret" },
		{ type: "text", text: "result", textSignature: "secret" },
		{ ...fauxToolCall("read", {}), thoughtSignature: "secret" },
	]);
	const fallback = hostTokenEstimates({
		estimateTokens: (entry: unknown) =>
			JSON.stringify(entry).includes("secret") ? 100_000 : 10,
	});
	assert.equal(fallback.content(assistant), 10);
	assert.equal(fallback.replay(assistant), 100_000);
});

// Use Pi's journal reader so the same fixture works on the image-only official SDK.
type Rows = readonly { readonly id: string }[];
function readBranch(rows: Rows) {
	const journal = rows
		.map((row, index) =>
			JSON.stringify({
				...row,
				parentId: rows[index - 1]?.id ?? null,
				timestamp: "2026-12-25T10:00:00Z",
			}),
		)
		.join("\n");
	return parseSessionEntries(journal).filter((entry) => entry.type !== "session");
}
function projectedBranch(rows: Rows) {
	return buildSessionProjection(readBranch(rows)).entries;
}
function mediaHost(
	keepRecentTokens = 20_000,
	estimationModel?: PolicyContext["estimationModel"],
): PolicyContext {
	return {
		estimationModel,
		getCompactionSettings: () => ({
			enabled: true,
			reserveTokens: 64_000,
			keepRecentTokens,
		}),
		getContextUsage: () => ({ contextWindow: 464_000, tokens: 413_044, percent: 89 }),
		getSystemPrompt: () => "Review media.",
	};
}
function recover(
	rows: Rows,
	keepRecentTokens = 20_000,
	firstKeptEntryId?: string,
	estimationModel?: PolicyContext["estimationModel"],
) {
	const entries = readBranch(rows);
	return automaticRecovery(
		entries,
		buildSessionProjection(entries).entries,
		{
			host: mediaHost(keepRecentTokens, estimationModel),
			toolTokens: 1_000,
			firstKeptEntryId,
		},
		false,
	);
}

await test("incomplete journal usage keeps finite retention costs and permits rollover", () => {
	for (const usage of [{}, { input: 50_000 }, { input: "unknown", cacheRead: 50_000 }]) {
		const rows = [...batch, message("reply", { ...reply(0, 0, 0), usage })];
		const costs = retentionCosts(projectedBranch(rows), undefined);
		assert.ok(costs.every(({ content, replay }) => Number.isFinite(content + replay)));
		assert.ok(recover(rows));
	}
});

const videoPrompt = (id: string, length = 0) =>
	message(id, {
		role: "user",
		content: [...clips.slice(0, 1), { type: "text", text: "t".repeat(length) }],
	});

function modalityReply(id: string, input: number, video: number) {
	const answer = reply(input, 0, 0);
	return message(id, { ...answer, usage: { ...answer.usage, inputTokensByModality: { video } } });
}

await test("explicit modality counts bound uplift independently of total prompt growth", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const before = message("before", reply(10_000, 0, 0));
	const previous = modalityReply("previous", 10_000, 1_000);
	for (const [rows, expected] of [
		[[before, videoPrompt("video"), modalityReply("after", 500_000, 5_000)], 5_000],
		[[previous, videoPrompt("video", 40_000), modalityReply("after", 60_000, 1_000)], 11_200],
		[[previous, videoPrompt("video", 40_000), modalityReply("after", 60_000, 800)], 11_200],
	] as const) {
		const entries = projectedBranch(rows);
		assert.equal(
			retentionCosts(entries, undefined).find(({ media }) => media)?.content,
			expected,
		);
	}
});

await test("fallback measures new media after usage resets and restores checkpoint media after a reset", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const user = message("user", { role: "user", content: "hello" });
	const model = { type: "model_change", id: "model", provider: "google", modelId: "gemini" };
	for (const reset of [
		{ type: "context_edit", id: "edit", targetId: "user", replacement: { content: "hi" } },
		model,
	]) {
		const first = message("before", reply(1_000, 0, 0));
		const rows = [
			user,
			first,
			reset,
			videoPrompt("video"),
			modalityReply("after", 310_000, 300_000),
		];
		const entries = projectedBranch(rows);
		assert.equal(
			retentionCosts(entries, undefined).find(({ media }) => media)?.content,
			300_000,
			reset.type,
		);
	}
	const rows = [
		videoPrompt("video"),
		modalityReply("before", 210_000, 200_000),
		model,
		{
			type: "compaction",
			id: "cp",
			firstKeptEntryId: "video",
			summary: "Earlier",
			tokensBefore: 210_000,
		},
		modalityReply("after", 510_000, 500_000),
	];
	const entries = projectedBranch(rows);
	assert.equal(retentionCosts(entries, undefined).find(({ media }) => media)?.content, 500_000);
});

await test("post-checkpoint media uplift uses the latest, possibly smaller modality baseline", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const rows = [
		videoPrompt("video"),
		modalityReply("first", 201_000, 200_000),
		modalityReply("smaller", 101_000, 100_000),
		{
			type: "compaction",
			id: "cp",
			firstKeptEntryId: "video",
			summary: "Earlier",
			tokensBefore: 201_000,
		},
		modalityReply("after", 151_000, 150_000),
	];
	const entries = projectedBranch(rows);
	assert.equal(retentionCosts(entries, undefined).find(({ media }) => media)?.content, 250_000);
});

await test("a context edit with no target ID does not disqualify an ID-less media span", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const rows = [
		{ type: "context_edit", id: "edit", replacement: null },
		videoPrompt("video"),
		modalityReply("after", 151_000, 150_000),
	];
	const entries = projectedBranch(rows);
	const entry = requireValue(entries.find(({ sourceEntry }) => sourceEntry.id === "video"));
	Reflect.deleteProperty(entry.sourceEntry, "id");
	assert.equal(retentionCosts(entries, undefined).find(({ media }) => media)?.content, 150_000);
});

await test("fallback estimates malformed media neighbors safely and only prices the attachment once", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const [video, malformed] = projectedBranch([
		message("video", { role: "user", content: [null, ...clips.slice(0, 1)] }),
		message("bad", { role: "user", content: null }),
	]);
	const entry = requireValue(video);
	const costs = retentionCosts(
		[{ ...entry, messages: [...entry.messages, ...requireValue(malformed).messages] }],
		undefined,
	);
	assert.equal(costs[0]?.content, 1_200);
});

await test("checking a recent tail never estimates replay, even on the host's weighted path", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", () => [1_200]);
	const replay = t.mock.method(tokenEstimates, "replay");
	const entries = projectedBranch([videoPrompt("video")]);
	assert.equal(
		fitsRecentTail(entries, {
			getCompactionSettings: () => ({
				enabled: true,
				keepRecentTokens: 2_000,
				reserveTokens: 0,
			}),
			getSystemPrompt: () => "",
			getContextUsage: () => undefined,
		}),
		true,
	);
	assert.equal(replay.mock.callCount(), 0);
});

await test("preflight protects three unseen clips and scoped instructions, then rollover 18 evicts all three after a 377k prompt jump", () => {
	const model = {
		...fauxProvider().getModel(),
		id: "gemini-4-neon",
		api: "google-generative-ai",
	};
	const preflight = requireValue(recover(batch, 1, "scoped", model));
	assert.equal(preflight.firstKeptEntryId, "calls");
	const projected = projectedBranch(batch);
	const costs = retentionCosts(projected, model);
	if (tokenEstimates.computeEntryTokenWeights !== undefined) {
		assert.equal(
			costs.filter((cost) => cost.media).reduce((sum, cost) => sum + cost.content, 0),
			376_320,
		);
	}
	assert.equal(requireValue(recover([...batch, consumed])).firstKeptEntryId, "scoped");
	assert.equal(
		requireValue(recover([...batch, consumed], 20_000, "reply")).firstKeptEntryId,
		"reply",
	);
	const boundary = {
		id: "rollover-17",
		type: "compaction",
		firstKeptEntryId: preflight.firstKeptEntryId,
		summary: preflight.handoff,
		details: posthorseDetails("threshold"),
		tokensBefore: 410_000,
	};
	const after = requireValue(recover([...batch, boundary, consumed], 20_000, "calls"));
	assert.equal(after.firstKeptEntryId, "scoped");
	const next = {
		...boundary,
		id: "rollover-18",
		firstKeptEntryId: after.firstKeptEntryId,
		summary: after.handoff,
	};
	const replay = projectedBranch([...batch, boundary, consumed, next]);
	assert.equal(
		retentionCosts(replay, model).some((cost) => cost.media),
		false,
	);
});

await test("unpaired results do not turn an incomplete batch into a mandatory tail", () => {
	const missingResult = batch.filter(({ id }) => id !== "result-1");
	assert.equal(requireValue(recover(missingResult, 0)).firstKeptEntryId, undefined);
	const user = message("new", { role: "user", timestamp: 7, content: clips });
	assert.equal(requireValue(recover([...missingResult, user], 0)).firstKeptEntryId, "scoped");
	const custom = {
		id: "notice",
		type: "custom_message",
		customType: "attachment",
		content: clips,
		display: true,
	};
	assert.equal(requireValue(recover([consumed, custom], 0)).firstKeptEntryId, "notice");
});

await test("leading session settings do not hide the first prompt's media usage", () => {
	const rows = [
		{ type: "model_change", id: "model", provider: "google", modelId: "gemini" },
		{ type: "thinking_level_change", id: "thinking", thinkingLevel: "high" },
		message("video", { role: "user", timestamp: 1, content: clips }),
		consumed,
	];
	assert.equal(requireValue(recover(rows)).firstKeptEntryId, "reply");
});

await test("fallback costs charge retained video after a compaction and a retained assistant turn", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const video = message("video", { role: "user", timestamp: 1, content: clips.slice(0, 1) });
	const mid = message("mid", reply(1_000, 0, 0));
	const checkpoint = {
		type: "compaction",
		id: "checkpoint",
		firstKeptEntryId: video.id,
		summary: "Earlier discussion.",
		tokensBefore: 400_000,
	};
	const post = modalityReply("post", 300_500, 300_000);
	const rows = [video, mid, checkpoint, post];
	const entries = projectedBranch(rows);
	assert.deepEqual(
		entries.map(({ sourceEntry }) => sourceEntry.id),
		["checkpoint", "video", "mid", "post"],
	);
	const costs = retentionCosts(entries, undefined);
	assert.equal(costs.find(({ media }) => media)?.content, 300_000);
	assert.equal(requireValue(recover(rows, 20_000, "video")).firstKeptEntryId, "mid");
});

await test("fallback costs add only new video tokens when a checkpoint replays priced media", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const video = (index: number) =>
		message(`v${index + 1}`, {
			role: "user",
			timestamp: index,
			content: clips.slice(index, index + 1),
		});
	const checkpoint = {
		type: "compaction",
		id: "checkpoint",
		firstKeptEntryId: "v1",
		summary: "Earlier discussion.",
		tokensBefore: 500_500,
	};
	const prefix = [
		video(0),
		modalityReply("mid1", 200_500, 200_000),
		video(1),
		modalityReply("mid2", 500_500, 500_000),
		checkpoint,
	];
	for (const [postVideoTokens, latestVideoCost] of [
		[500_000, 300_000],
		[550_000, 350_000],
	] as const) {
		const entries = projectedBranch([
			...prefix,
			modalityReply("post", postVideoTokens + 500, postVideoTokens),
		]);
		const costs = retentionCosts(entries, undefined);
		assert.equal(
			costs.find(({ entry }) => entry.sourceEntry.id === "v2")?.content,
			latestVideoCost,
		);
	}
});

await test("fallback pending detection keeps a projected call and its video result together", (t) => {
	t.mock.property(tokenEstimates, "findPendingTurnStart", undefined);
	const entries = readBranch(batch.slice(0, 3));
	const { entries: projected } = buildSessionProjection(entries);
	const [ask, call, result] = projected;
	assert.ok(ask !== undefined && call !== undefined && result !== undefined);
	const [assistant] = call.messages;
	assert.ok(assistant?.role === "assistant");
	const recovery = automaticRecovery(
		entries,
		[
			ask,
			{
				...call,
				messages: [
					{ ...assistant, content: assistant.content.slice(0, 1) },
					...result.messages,
				],
			},
		],
		{ host: mediaHost(0), toolTokens: 1_000 },
		false,
	);
	assert.equal(requireValue(recovery).firstKeptEntryId, "calls");
});

await test("an unseen turn in the reserve still leaves room for a multi-turn recovery record", () => {
	const earlier = (id: string) =>
		message(id, { role: "user", content: `${id} ${"t".repeat(4_000)}`, timestamp: 1 });
	const rows = [
		earlier("original"),
		{
			type: "compaction",
			id: "checkpoint",
			summary: "Preserve the previous request.",
			firstKeptEntryId: "checkpoint",
			tokensBefore: 410_000,
		},
		earlier("prior"),
		message("answer", reply(30_000, 0, 0)),
		earlier("latest"),
		consumed,
		message("pending", {
			role: "user",
			timestamp: 10,
			content: [{ type: "text", text: "x".repeat(401_000 * 4) }, ...clips],
		}),
	];
	const recovery = requireValue(recover(rows));
	assert.equal(recovery.firstKeptEntryId, "pending");
	assert.ok(recovery.handoff.length > 1_000);
	assert.match(recovery.handoff, /prior/);
	assert.match(recovery.handoff, /latest/);
});

await test("a context edit breaks usage continuity", () => {
	const edit = {
		type: "context_edit",
		targetId: "ask",
		replacement: { content: "Revised" },
		id: "edit",
	};
	assert.equal(requireValue(recover([...batch, edit, consumed])).firstKeptEntryId, "ask");
});

await test("a consumed unsigned media span over the replay ceiling can leave an empty tail", () => {
	const plain = message("first", reply(1_000, 0, 0));
	const media = message("video", { role: "user", content: clips, timestamp: 5 });
	assert.equal(
		requireValue(recover([plain, media, consumed], 20_000, "video")).firstKeptEntryId,
		"reply",
	);
	const answer = message("reply", {
		...reply(378_044, 0, 0),
		content: [{ type: "text", text: "r".repeat(820_000) }],
	});
	assert.equal(
		requireValue(recover([plain, media, answer], 5_000, "video")).firstKeptEntryId,
		undefined,
	);
});

await test("a provider or model change starts a new prompt baseline", () => {
	for (const change of [{ provider: "different" }, { model: "different" }]) {
		const switched = message("reply", { ...reply(413_000, 0, 0), ...change });
		assert.equal(requireValue(recover([...batch, switched])).firstKeptEntryId, "ask");
	}
});

await test("fallback prices the recent clip for the target model after a switch", (t) => {
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	const source = {
		...fauxProvider().getModel(),
		provider: "google",
		api: "google-generative-ai",
		id: "gemini-4-neon",
	};
	const target = { ...source, id: "gemini-2.5-pro" };
	const [clip] = clips;
	assert.ok(clip);
	const video = message("video", {
		role: "user",
		content: [{ ...clip, options: { ...clip.options, endSec: 110, fps: 1 } }],
	});
	const receipt = {
		...reply(31_300, 0, 0),
		provider: source.provider,
		api: source.api,
		model: source.id,
	};
	const answer = message("answer", {
		...receipt,
		usage: { ...receipt.usage, inputTokensByModality: { video: 30_800 } },
	});
	const rows = [message("intro", { role: "user", content: "Inspect the clip." }), video, answer];
	const switched = [
		...rows,
		{ id: "switch", type: "model_change", provider: target.provider, modelId: target.id },
	];
	const costs = (history: Rows, model: PolicyContext["estimationModel"]) => {
		const entries = projectedBranch(history);
		return requireValue(retentionCosts(entries, model).find(({ media }) => media));
	};
	assert.equal(costs(rows, source).content, 30_800);
	assert.equal(recover(rows, 30_000, video.id, source)?.firstKeptEntryId, answer.id);
	const unresolved = { ...source, id: "auto", api: "pi-virtual" };
	assert.equal(costs(rows, unresolved).content, 30_800);

	const repriced = costs(switched, target);
	const [videoMessage] = repriced.entry.messages;
	assert.ok(videoMessage);
	const targetEstimate = tokenEstimates.content(videoMessage, target);
	assert.ok(targetEstimate < 30_000);
	assert.equal(repriced.content, targetEstimate);
	assert.equal(recover(switched, 30_000, video.id, target)?.firstKeptEntryId, video.id);
});

await test("a measured modality jump evicts consumed media even when total prompt usage shrinks", () => {
	const next = reply(1_000, 0, 0);
	const earlier = reply(400_000, 0, 0);
	const prompt = message("calls", {
		...earlier,
		content: calls,
		stopReason: "toolUse",
		usage: { ...earlier.usage, inputTokensByModality: { video: 1_000 } },
	});
	const answer = message("reply", {
		...next,
		usage: {
			...next.usage,
			input: 390_000,
			totalTokens: 390_000,
			inputTokensByModality: { video: 378_000 },
		},
	});
	const note = message("text", { role: "user", timestamp: 7, content: "t".repeat(80_000) });
	const rows = [prompt, ...batch.slice(2), note, answer];
	const costs = retentionCosts(projectedBranch(rows), undefined);
	assert.equal(
		costs.filter((cost) => cost.media).reduce((sum, cost) => sum + cost.content, 0),
		377_000,
	);
	assert.equal(requireValue(recover(rows, 40_000)).firstKeptEntryId, "scoped");
	const mixed = message("mixed", {
		role: "user",
		timestamp: 8,
		content: [{ type: "text", text: "t".repeat(80_000) }, ...clips],
	});
	const mixedRows = [
		message("first", {
			...earlier,
			usage: { ...earlier.usage, inputTokensByModality: { video: 1_000 } },
		}),
		mixed,
		answer,
	];
	const mixedCosts = retentionCosts(projectedBranch(mixedRows), undefined);
	assert.equal(mixedCosts.find((cost) => cost.media)?.content, 397_000);
});

await test("preflight protects unsent input past the soft limit and declines an impossible fresh window", () => {
	const pending = (tokens: number) =>
		message("pending", {
			role: "user",
			timestamp: 8,
			content: [{ type: "text", text: "a".repeat(tokens * 4) }, ...clips],
		});
	assert.equal(
		requireValue(recover([consumed, pending(401_000)], 0)).firstKeptEntryId,
		"pending",
	);
	assert.throws(
		() => recover([consumed, pending(464_000)], 0),
		/shorter clip.*frame rate.*resolution.*smaller attachment/,
	);
});

await test("skipped assistant turns preserve media span measurements on both native and official fallback paths", (t) => {
	const model = {
		...fauxProvider().getModel(),
		provider: "faux",
		api: "anthropic-messages",
		id: "faux-1",
		contextWindow: 100_000,
		input: ["text", "image"] satisfies ("text" | "image")[],
	};
	const usage = (input: number, output = 10) => ({
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	const meta = { provider: model.provider, api: model.api, model: model.id };
	const image = {
		type: "image" as const,
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=",
	};
	const startRows = [
		message("start", { role: "user", content: "start", timestamp: 1 }),
		message("ok", { ...fauxAssistantMessage("ok"), ...meta, usage: usage(10_000) }),
		message("img", { role: "user", content: [image], timestamp: 2 }),
	];
	const finalReply = message("final", {
		...fauxAssistantMessage("saw image"),
		...meta,
		usage: usage(25_000),
	});
	const abortedAttempt = message("skipped", {
		...fauxAssistantMessage(
			[
				{
					...fauxToolCall("inspect", { path: "big.ts", payload: "p".repeat(80_000) }),
					id: "ab",
				},
			],
			{ stopReason: "aborted", errorMessage: "aborted" },
		),
		...meta,
	});
	const emptyLengthMeasured = message("skipped", {
		...fauxAssistantMessage([{ type: "thinking", thinking: "t".repeat(80_000) }], {
			stopReason: "length",
		}),
		...meta,
		usage: usage(25_000, 20_000),
	});
	const emptyLengthUnmeasured = message("skipped", {
		...fauxAssistantMessage([{ type: "thinking", thinking: "t".repeat(80_000) }], {
			stopReason: "length",
		}),
		...meta,
		usage: usage(0, 20_000),
	});

	const check = (label: string) => {
		const controlCosts = retentionCosts(projectedBranch([...startRows, finalReply]), model);
		const controlImage = requireValue(
			controlCosts.find((c) => c.entry.sourceEntry.id === "img"),
		).content;
		assert.equal(controlImage, 14_999, `${label} control image`);

		for (const [caseName, rows] of [
			["aborted between image and final", [...startRows, abortedAttempt, finalReply]],
			[
				"empty-length receipt with final reply",
				[...startRows, emptyLengthMeasured, finalReply],
			],
			["empty-length receipt before final reply", [...startRows, emptyLengthMeasured]],
			[
				"empty-length without prompt tokens spans across",
				[...startRows, emptyLengthUnmeasured, finalReply],
			],
		] as const) {
			const costs = retentionCosts(projectedBranch([...rows]), model);
			const imgCost = requireValue(costs.find((c) => c.entry.sourceEntry.id === "img"));
			const skippedCost = requireValue(
				costs.find((c) => c.entry.sourceEntry.id === "skipped"),
			);
			assert.equal(imgCost.content, controlImage, `${label}: ${caseName} image weight`);
			assert.equal(skippedCost.content, 0, `${label}: ${caseName} skipped content`);
			assert.equal(skippedCost.replay, 0, `${label}: ${caseName} skipped replay`);
		}
	};

	check("default");
	t.mock.property(tokenEstimates, "computeEntryTokenWeights", undefined);
	check("fallback");
});

await test("pendingTurnStart ignores think-only length turns on both native and fallback paths", (t) => {
	const rows = [
		message("old", { role: "user", content: "old", timestamp: 1 }),
		consumed,
		message("pending", { role: "user", timestamp: 5, content: clips }),
		{ type: "custom", id: "guidance", customType: "posthorse-window-guidance", data: {} },
		message("think-only", {
			...fauxAssistantMessage([{ type: "thinking", thinking: "t".repeat(12_000) }], {
				stopReason: "length",
			}),
			provider: "google",
			model: "gemini",
		}),
	];
	const projected = projectedBranch(rows);
	const expected = projected.findIndex((entry) => entry.sourceEntry.id === "pending");
	assert.equal(pendingTurnStart(projected), expected, "default pendingTurnStart");
	assert.equal(requireValue(recover(rows, 0)).firstKeptEntryId, "pending");

	t.mock.property(tokenEstimates, "findPendingTurnStart", undefined);
	assert.equal(pendingTurnStart(projected), expected, "fallback pendingTurnStart");
	assert.equal(requireValue(recover(rows, 0)).firstKeptEntryId, "pending");
});
