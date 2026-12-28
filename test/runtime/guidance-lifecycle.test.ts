import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	buildGuidance,
	budgetFor,
	fitsActiveWindow,
	freshPayloadChars,
	pageCapacity,
	policySnapshot,
	pendingMessageTokens,
	ALL_GUIDANCE_TOOLS,
} from "../../src/budget.ts";
import type { EntryLike, MessageLike, PolicyContext } from "../../src/contracts.ts";
import { hostTokenEstimates, type ToolInfo } from "../../src/host.ts";
import {
	WINDOW_GUIDANCE_TYPE,
	activeGuidanceTools,
	createWindowGuidance,
	type GuidanceRegistry,
} from "../../src/guidance.ts";
import { resolveGuidancePlacement, wrapGuidanceSection } from "../../src/guidance-placement.ts";
import { hostFixture } from "../host-helpers.ts";
import { requireValue } from "../harness.ts";

type Recorded = { readonly type: string; readonly data: unknown };

/** A session whose journal grows when entries are appended, without reusing entry objects. */
function session() {
	const entries: EntryLike[] = [];
	const append = (entry: EntryLike): void => {
		entries.push({ ...entry, parentId: entries.at(-1)?.id ?? null });
	};
	const ctx = {
		sessionManager: {
			getSessionId: () => "session-1",
			getSessionFile: () => "/tmp/session.jsonl",
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (id: string) => entries.find((entry) => entry.id === id),
			getBranch: () => entries,
			buildSessionProjection: () => ({ entries: [], messages: [] }),
		},
	};
	return { entries, append, ctx };
}

/** The registry and journal members guidance borrows; appends persist into the journal. */
function piStub(recorded: Recorded[], journal: ReturnType<typeof session>): GuidanceRegistry {
	return {
		appendEntry: (type: string, data: unknown): void => {
			recorded.push({ type, data });
			journal.append({
				type: "custom",
				id: `e${journal.entries.length + 1}`,
				customType: type,
				data,
			});
		},
		getAllTools: (): ToolInfo[] => [],
		getActiveTools: (): string[] => [],
	};
}

function host(contextWindow: number): PolicyContext {
	return {
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 10_000, contextWindow, percent: 10 }),
		getSystemPrompt: () => "Synthetic guidance policy",
	};
}

await test("a request after delivery reuses the window's text and writes nothing", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const first = guidance.plan(journal.ctx, host(100_000)).current;
	assert.equal(recorded.length, 1);
	assert.equal(recorded[0]?.type, WINDOW_GUIDANCE_TYPE);
	// The fork's provider-summary request runs the delivery hook mid-compaction, after the
	// request that reached the rollover threshold already delivered this budget's text. It
	// must reuse that text without another journal write.
	const again = guidance.plan(journal.ctx, host(100_000)).current;
	assert.equal(again, first);
	assert.equal(recorded.length, 1);
});

await test("a summary-block compaction carries the epoch a mid-compaction delivery wrote", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budgetA = host(100_000);
	const budgetB = host(200_000);
	const first = guidance.plan(journal.ctx, budgetA).current;
	assert.equal(recorded.length, 1);
	// The model switched budgets mid-compaction: the provider-summary request delivers new text
	// while the boundary is still uncommitted, so the append lands inside the current epoch.
	const switched = guidance.plan(journal.ctx, budgetB).current;
	assert.equal(recorded.length, 2);
	// The compaction commits with a provider summary block, which keeps the previous guidance
	// epoch: the next window must reuse the exact bytes both budgets already saw.
	journal.append({
		type: "compaction",
		id: "c1",
		summary: "record",
		firstKeptEntryId: null,
		providerSummary: { block: { text: "one line" } },
	});
	assert.equal(guidance.plan(journal.ctx, budgetB).current, switched);
	assert.equal(recorded.length, 2);
	assert.equal(guidance.resolve(journal.ctx, budgetA).current, first);
});

await test("a compaction without a summary block starts a fresh epoch that re-delivers", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budget = host(100_000);
	guidance.plan(journal.ctx, budget);
	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	// The rendered text is deterministic, so the bytes may repeat; the fresh epoch carries no
	// saved record and must deliver again by appending a new window-guidance entry.
	const fresh = guidance.plan(journal.ctx, budget).current;
	assert.equal(recorded.length, 2);
	assert.equal(guidance.resolve(journal.ctx, budget).current, fresh);
});

await test("once an assistant reply locks the leading prompt, budget switches become anchored updates", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budget272k = host(272_000);
	const budget500k = host(500_000);

	journal.append({ type: "message", id: "u1", message: { role: "user", content: "first" } });
	const initial = guidance.plan(journal.ctx, budget272k);
	assert.equal(initial.leading, initial.current);
	assert.deepEqual(initial.updates, []);
	assert.equal(recorded.length, 1);

	journal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply 1", stopReason: "stop" },
	});
	journal.append({ type: "message", id: "u2", message: { role: "user", content: "second" } });
	const switched = guidance.plan(journal.ctx, budget500k);
	assert.equal(
		switched.leading,
		initial.leading,
		"leading guidance stays locked to the first reply",
	);
	assert.notEqual(switched.current, initial.leading);
	assert.equal(switched.updates.length, 1);
	assert.equal(switched.updates[0]?.text, switched.current);
	assert.equal(recorded.length, 2);

	journal.append({
		type: "message",
		id: "a2",
		message: { role: "assistant", content: "reply 2", stopReason: "stop" },
	});
	journal.append({ type: "message", id: "u3", message: { role: "user", content: "third" } });
	const stayed = guidance.plan(journal.ctx, budget500k);
	assert.equal(stayed.leading, initial.leading);
	assert.equal(stayed.current, switched.current);
	assert.deepEqual(stayed.updates, switched.updates);
	assert.equal(recorded.length, 2, "staying on the switched budget writes no new entry");

	const returned = guidance.plan(journal.ctx, budget272k);
	assert.equal(returned.leading, initial.leading);
	assert.equal(returned.current, initial.leading, "switching back reuses the saved budget bytes");
	assert.equal(returned.updates.length, 2);
	assert.equal(returned.updates[0]?.text, switched.current);
	assert.equal(returned.updates[1]?.text, initial.leading);
	assert.equal(recorded.length, 3);

	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	journal.append({ type: "message", id: "u4", message: { role: "user", content: "fresh" } });
	const fresh = guidance.plan(journal.ctx, budget500k);
	assert.equal(fresh.leading, fresh.current);
	assert.deepEqual(fresh.updates, []);
	assert.equal(recorded.length, 4);
});

await test("budget switches without an intervening message collapse at the same anchor", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const budgetA = host(100_000);
	const budgetB = host(272_000);
	const budgetC = host(500_000);

	journal.append({ type: "message", id: "u1", message: { role: "user", content: "first" } });
	const initial = guidance.plan(journal.ctx, budgetA);
	journal.append({
		type: "message",
		id: "a1",
		message: { role: "assistant", content: "reply 1", stopReason: "stop" },
	});
	journal.append({ type: "message", id: "u2", message: { role: "user", content: "second" } });
	const firstSwitch = guidance.plan(journal.ctx, budgetB);
	assert.equal(firstSwitch.updates.length, 1);

	const secondSwitch = guidance.plan(journal.ctx, budgetC);
	assert.equal(secondSwitch.leading, initial.leading);
	assert.equal(secondSwitch.updates.length, 1);
	assert.equal(secondSwitch.updates[0]?.text, secondSwitch.current);

	const reverted = guidance.plan(journal.ctx, budgetA);
	assert.equal(reverted.leading, initial.leading);
	assert.deepEqual(reverted.updates, []);
});

await test("carried guidance under a provider summary block lands after the last compaction summary", () => {
	const lead = {
		role: "system" as const,
		content: "",
		providerSummary: {
			provider: "faux",
			api: "faux",
			model: "faux-1",
			block: { text: "one line" },
		},
		timestamp: 1,
	};
	const keptReply = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "kept" }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 2,
	};
	const earlierRecord = {
		role: "compactionSummary" as const,
		summary: "earlier record",
		tokensBefore: 100,
		timestamp: 3,
	};
	const latestRecord = {
		role: "compactionSummary" as const,
		summary: "latest record",
		tokensBefore: 200,
		timestamp: 4,
	};
	const nextUser = { role: "user" as const, content: "continue", timestamp: 5 };
	const messages = [lead, keptReply, earlierRecord, latestRecord, nextUser];
	const projection = [
		{ sourceEntry: { type: "compaction", id: "c2" }, messages: [lead] },
		{ sourceEntry: { type: "message", id: "a1" }, messages: [keptReply] },
		{ sourceEntry: { type: "compaction", id: "c1" }, messages: [earlierRecord] },
		{ sourceEntry: { type: "compaction", id: "c2" }, messages: [latestRecord] },
		{ sourceEntry: { type: "message", id: "u2" }, messages: [nextUser] },
	];
	const placement = resolveGuidancePlacement(
		messages,
		{
			sessionManager: {
				...session().ctx.sessionManager,
				buildSessionProjection: () => ({ entries: projection, messages }),
			},
		},
		{
			anchorId: undefined,
			firstPostAnchorId: "u1",
			leading: "guidance A",
			current: "guidance B",
			updates: [{ entryId: "summarized-switch", text: "guidance B" }],
		},
	);
	assert.equal(placement.leading, "guidance A");
	assert.deepEqual(placement.insertions, [{ at: 4, text: "guidance B" }]);
});

await test("deferred rollover tools remain visible in guidance and match freshPayloadChars accounting", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const deferredRegistry: GuidanceRegistry = {
		...piStub(recorded, journal),
		getActiveTools: () => ["notes", "history", "tool_search", "codemode"],
		getAllTools: () => [
			{ name: "notes", exposure: "direct" },
			{ name: "history", exposure: "direct" },
			{ name: "tool_search", exposure: "model-only" },
			{ name: "codemode", exposure: "model-only" },
			{ name: "new_context", exposure: "deferred" },
			{ name: "get_context_remaining", exposure: "deferred" },
		],
	};
	const detected = activeGuidanceTools(deferredRegistry);
	assert.deepEqual(detected, {
		newContext: "deferred",
		getContextRemaining: "deferred",
	});

	const guidance = createWindowGuidance(deferredRegistry);
	const budget = host(335_000);
	const delivered = guidance.plan(journal.ctx, budget).current;
	assert.match(delivered, /new_context \(deferred\) is an optional clean reset\./u);
	assert.match(delivered, /call get_context_remaining \(deferred\)\./u);
	assert.equal(recorded.length, 1);

	const resumed = createWindowGuidance(deferredRegistry);
	assert.equal(
		resumed.resolve(journal.ctx, budget).current,
		delivered,
		"v2 deferred-tool guidance records reload byte-identically",
	);

	// Use a tight window where freshPayloadChars is uncapped by MAX_HANDOFF_CHARS so 1-token shifts show up.
	const tightWindow = 16_384 + 10_500;
	for (const tools of [
		ALL_GUIDANCE_TOOLS,
		detected,
		{ newContext: false, getContextRemaining: false } as const,
	]) {
		const rendered = buildGuidance(host(tightWindow), tools);
		const basePrompt = "Base system prompt without posthorse";
		const withoutEmbedded: PolicyContext = {
			getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
			getContextUsage: () => ({ tokens: 1_000, contextWindow: tightWindow, percent: 4 }),
			getSystemPrompt: () => basePrompt,
			getGuidance: () => rendered,
			getGuidanceTools: () => tools,
		};
		const withEmbedded: PolicyContext = {
			...withoutEmbedded,
			getSystemPrompt: () => `${basePrompt}\n\n${wrapGuidanceSection(rendered)}`,
		};
		const expectedPromptTokens =
			estimateTokens({ role: "system", content: basePrompt, timestamp: 0 }) +
			estimateTokens({
				role: "system",
				content: wrapGuidanceSection(rendered),
				timestamp: 0,
			});
		const expectedChars = Math.floor((10_501 - 1_000 - expectedPromptTokens) / 2) * 4;
		assert.equal(freshPayloadChars(withoutEmbedded, 0), expectedChars);
		assert.equal(
			freshPayloadChars(withEmbedded, 0),
			expectedChars,
			"an already-populated <posthorse> section in getSystemPrompt() is never double-counted",
		);
	}
});

await test("pending estimates pass the original media, options and deferred image references to Pi", () => {
	// Keep capacity uncapped by MAX_HANDOFF_CHARS so every attachment shifts the payload budget.
	const contextWindow = 16_384 + 20_000;
	const policy = host(contextWindow);
	const cap = 100_000;
	const base = freshPayloadChars(policy, 0, { cap });
	const attachments = [
		{ type: "image", blobRef: `${"a".repeat(64)}.png`, mimeType: "image/png" },
		{ type: "audio", data: "QUJD", mimeType: "audio/wav" },
		{
			type: "video",
			mimeType: "video/mp4",
			source: { kind: "file", path: "/tmp/clip.mp4", size: 1024, mtimeMs: 1 },
			options: { startSec: 10, endSec: 26, fps: 24, resolution: "high" },
		},
		{
			type: "document",
			filename: "brief.pdf",
			mimeType: "application/pdf",
			data: "JVBERi0=",
			options: { startPage: 1, endPage: 4 },
		},
	];
	for (const attachment of attachments) {
		assert.ok(
			freshPayloadChars(policy, 0, {
				cap,
				pendingMessages: [{ role: "user", content: [attachment] }],
			}) < base,
			`${attachment.type} reduces the pending budget`,
		);
	}
	const content = [{ type: "text", text: "Inspect." }, ...attachments];
	const enhanced = hostTokenEstimates({
		estimateTokens(message: MessageLike) {
			assert.deepEqual(message.content, content);
			return 107_520;
		},
		estimateContentTokens: () => 1,
	});
	assert.equal(pendingMessageTokens({ role: "user", content }, undefined, enhanced), 107_520);
});

await test("official Pi's image-only estimator reserves non-image attachments exactly once", () => {
	const official = hostTokenEstimates({
		estimateTokens(message: MessageLike) {
			assert.ok(Array.isArray(message.content));
			return (
				message.content.filter(
					(block: MessageLike) => "type" in block && block.type === "image",
				).length * 1_200
			);
		},
	});
	const content = [
		{ type: "image", data: "YQ==", mimeType: "image/png" },
		{ type: "audio", data: "YQ==", mimeType: "audio/wav" },
		{ type: "document", data: "YQ==", mimeType: "application/pdf" },
		{ type: "video", data: "YQ==", mimeType: "video/mp4" },
	];
	assert.equal(official.computeEntryTokenWeights, undefined);
	assert.equal(official.findPendingTurnStart, undefined);
	assert.equal(official.replay({ role: "toolResult", content }), 4_800);
	assert.equal(pendingMessageTokens({ role: "user", content }, undefined, official), 4_800);
});

await test("leading is side-effect-free and reflects a fresh epoch's updated guidance", () => {
	const journal = session();
	const recorded: Recorded[] = [];
	const guidance = createWindowGuidance(piStub(recorded, journal));
	const first = guidance.plan(journal.ctx, host(100_000)).current;
	assert.equal(recorded.length, 1);
	journal.append({ type: "compaction", id: "c1", summary: "record", firstKeptEntryId: null });
	const before = recorded.length;
	const fresh = guidance.leading(journal.ctx, host(200_000));
	assert.equal(recorded.length, before, "leading must not append a guidance record");
	assert.notEqual(fresh, first);
	assert.match(fresh, /rollover line is 183,617 tokens used/u);
	assert.equal(guidance.leading(journal.ctx, host(200_000)), fresh);
	assert.equal(recorded.length, before);
	const planned = guidance.plan(journal.ctx, host(200_000));
	assert.equal(planned.leading, fresh);
	assert.equal(recorded.length, before + 1);
});

await test("a failed first turn leaves leading guidance free to follow a model switch", () => {
	for (const stopReason of ["aborted", "error"]) {
		const journal = session();
		const recorded: Recorded[] = [];
		const guidance = createWindowGuidance(piStub(recorded, journal));
		guidance.plan(journal.ctx, host(100_000));
		journal.append({
			type: "message",
			id: "failed",
			message: { role: "assistant", stopReason },
		});
		const switched = host(200_000);
		const preview = guidance.leading(journal.ctx, switched);
		assert.equal(recorded.length, 1);
		const planned = guidance.plan(journal.ctx, switched);
		assert.match(planned.leading, /capacity: 200,000 tokens/u);
		assert.equal(preview, planned.leading);
		assert.deepEqual(planned.updates, []);
	}
});

await test("Pi usage absorbs a model-switch guidance patch only after the next response", async (t) => {
	const reservations: number[] = [];
	let patchTokens = 0;
	const h = await hostFixture(t, {
		models: [
			{ id: "small", contextWindow: 100_000, maxTokens: 1000 },
			{ id: "large", contextWindow: 1_000_000, maxTokens: 1000 },
		],
		afterExtension(pi) {
			const guidance = createWindowGuidance(pi);
			const capture = (_: unknown, ctx: ExtensionContext) => {
				if (ctx.model?.id !== "large") {
					return;
				}
				const policy = policySnapshot(
					ctx,
					() => h.settingsManager.getCompactionSettings(ctx.model),
					undefined,
					{ guidance: guidance.resolve },
				);
				const used = requireValue(policy.getContextUsage()?.tokens);
				const line = requireValue(budgetFor(policy)).rolloverAt;
				reservations.push(line - used - pageCapacity(policy, () => 0));
			};
			pi.on("context_with_system", capture);
			pi.on("turn_end", capture);
		},
	});
	h.faux.setResponses([
		fauxAssistantMessage("First."),
		(ctx) => {
			for (const message of ctx.messages.slice(1)) {
				if (message.role === "system" && typeof message.sections?.posthorse === "string") {
					patchTokens += estimateTokens(message);
				}
			}
			return fauxAssistantMessage("Second.");
		},
	]);
	await h.session.prompt("Start.");
	await h.session.setModel(requireValue(h.faux.getModel("large")));
	await h.session.prompt("Continue.");
	assert.ok(patchTokens > 0);
	assert.deepEqual(reservations, [patchTokens, 0]);
});

await test("fitsActiveWindow and pageCapacity count persisted leading guidance once", () => {
	const base = host(100_000);
	const rendered = buildGuidance(base, ALL_GUIDANCE_TOOLS);
	const basePrompt = "Base system prompt";
	const embedded = `${basePrompt}\n\n${wrapGuidanceSection(rendered)}`;
	const guidanceCost = estimateTokens({
		role: "system",
		content: wrapGuidanceSection(rendered),
		timestamp: 0,
	});
	const line = 83_617;
	const pendingCost = estimateTokens({ role: "user", content: "next", timestamp: 0 });
	let tokens = 0;
	const context: PolicyContext = {
		...base,
		getSystemPrompt: () => embedded,
		getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: 1 }),
	};
	tokens = line - 1_000 - pendingCost - 1;
	assert.equal(fitsActiveWindow(context, 0, 0, "next"), true);
	tokens = line - 1_000 - pendingCost;
	assert.equal(fitsActiveWindow(context, 0, 0, "next"), false);
	tokens = 80_000;
	assert.equal(
		pageCapacity(context, () => 0),
		line - 80_000,
	);

	const withoutEmbedded: PolicyContext = {
		...context,
		getSystemPrompt: () => basePrompt,
	};
	assert.equal(
		pageCapacity(withoutEmbedded, () => 0),
		line - 80_000 - guidanceCost,
	);
	const unpersistedUsage = line - 1_000 - pendingCost - guidanceCost - 1;
	const unpersisted: PolicyContext = {
		...withoutEmbedded,
		getContextUsage: () => ({
			tokens: unpersistedUsage,
			contextWindow: 100_000,
			percent: 1,
		}),
	};
	assert.equal(fitsActiveWindow(unpersisted, 0, 0, "next"), true);
	const unpersistedAtLine: PolicyContext = {
		...withoutEmbedded,
		getContextUsage: () => ({
			tokens: unpersistedUsage + 1,
			contextWindow: 100_000,
			percent: 1,
		}),
	};
	assert.equal(fitsActiveWindow(unpersistedAtLine, 0, 0, "next"), false);
});
