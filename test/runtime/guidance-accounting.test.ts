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
import type { PolicyContext } from "../../src/contracts.ts";
import type { MessageLike } from "../../src/core-contracts.ts";
import { registerContextTools } from "../../src/context-tools.ts";
import { hostTokenEstimates } from "../../src/host.ts";
import { createWindowGuidance } from "../../src/guidance.ts";
import { wrapGuidanceSection } from "../../src/guidance-placement.ts";
import { hostFixture } from "../host-helpers.ts";
import { executeFixtureTool, loadFixture, record, requireValue } from "../harness.ts";
import { host, session } from "./guidance-test-fixture.ts";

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
				if (
					message.role === "system" &&
					typeof message.sections?.["posthorse"] === "string"
				) {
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

await test("embedded guidance is counted once; quoted examples never replace live guidance", () => {
	const contextWindow = 16_384 + 10_500;
	const base = host(contextWindow);
	const guidance = buildGuidance(base, ALL_GUIDANCE_TOOLS);
	const wrapped = wrapGuidanceSection(guidance);
	const estimate = (content: string) => estimateTokens({ role: "system", content, timestamp: 0 });
	const guidanceCost = estimate(wrapped);
	const rolloverAt = 10_501;
	const used = 8_000;
	const pending = estimateTokens({ role: "user", content: "next", timestamp: 0 });
	const prompt = "Base prompt.";
	const examples = [
		prompt,
		`<posthorse>\nQuoted example.\n</posthorse>\n\n${prompt}`,
		`<project_context>\n<project_instructions path="/tmp/AGENTS.md">\n\n${wrapped}\n</project_instructions>\n</project_context>`,
		`<addendum>\n\n${wrapped}\n</addendum>`,
		`Custom prompt.\n\n\`\`\`markdown\n${wrapped}\n\`\`\``,
		`Custom prompt.\n\n  ~~~xml\n${wrapped}\n  ~~~`,
	];
	for (const example of examples) {
		for (const embedded of [false, true]) {
			const policy = (tokens: number): PolicyContext => ({
				...base,
				getContextUsage: () => ({ tokens, contextWindow, percent: null }),
				getSystemPrompt: () => (embedded ? `${example}\n\n${wrapped}` : example),
				getGuidance: () => guidance,
				getGuidanceTools: () => ALL_GUIDANCE_TOOLS,
			});
			const cost = embedded ? 0 : guidanceCost;
			assert.equal(
				pageCapacity(policy(used), () => 0),
				rolloverAt - used - cost,
			);
			assert.equal(
				freshPayloadChars(policy(used), 0),
				Math.floor((rolloverAt - 1_000 - estimate(example) - guidanceCost) / 2) * 4,
			);
			const atLine = rolloverAt - 1_000 - pending - cost;
			assert.equal(fitsActiveWindow(policy(atLine - 1), 0, 0, "next"), true);
			assert.equal(fitsActiveWindow(policy(atLine), 0, 0, "next"), false);
		}
	}
});

await test("get_context_remaining omits null/non-finite percentages and sanitizes display.usage.percent", async () => {
	let currentPercent: number | null = null;
	const { extension, runtime } = await loadFixture((pi) => {
		registerContextTools(
			pi,
			() => ({
				getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
				getContextUsage: () => ({
					tokens: 80_000,
					contextWindow: 100_000,
					percent: currentPercent,
				}),
				getSystemPrompt: () => "policy",
			}),
			() => 0,
			() => {},
		);
	});
	runtime.getAllTools = () => [];
	runtime.getActiveTools = () => [];
	const ctx = session().ctx;

	for (const badPercent of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
		currentPercent = badPercent;
		const result = await executeFixtureTool(extension, "get_context_remaining", {}, ctx);
		const text = result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		assert.match(text, /\(80,000\/100,000 used\)\./u);
		assert.doesNotMatch(text, /0%|NaN%|Infinity%/u);
		const details = record(result.details);
		assert.equal(record(details["usage"])["percent"], null);
	}
});
