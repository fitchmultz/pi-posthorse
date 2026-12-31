import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { freshWindowTokens, policySnapshot } from "../../src/budget.ts";
import { record, requireValue } from "../harness.ts";
import {
	FIXTURE_PNG,
	posthorseBoundaries,
	registerDump,
	textOf,
	toolTurn,
} from "../host-helpers.ts";
import { fixture } from "./native-host-helpers.ts";
import { overflow } from "./official-host-helpers.ts";

const CHANNEL = "pi-posthorse:steering-budget";

for (const media of [false, true]) {
	await test(`announces the eager draft's net steering room before Pi polls steering (mandatory media: ${media ? "yes" : "no"})`, async (t) => {
		const signals: unknown[] = [];
		const signalCountsAtTurnEnd: number[] = [];
		const policy = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
		let operational: number | undefined;
		let retainedTokens: number | undefined;
		let pendingCount: number | undefined;
		const { session, faux, sessionManager } = await fixture(t, {
			...policy,
			contextWindow: 100_000,
			getPolicy: () => policy,
			extension(pi) {
				pi.events.on(CHANNEL, (payload) => {
					signals.push(payload);
				});
				registerDump(pi, { size: 7_000, ...(media ? { image: FIXTURE_PNG } : {}) });
				pi.on("message_end", ({ message }) => {
					if (
						message.role === "assistant" &&
						message.content.some(
							(part) => part.type === "toolCall" && part.name === "dump",
						)
					) {
						// Simulate the provider reporting high input usage. The retained tool pair
						// itself is small, so it must be priced instead of the discretionary cap.
						const usage = { ...message.usage, input: 90_000, totalTokens: 90_000 };
						return { message: { ...message, usage } };
					}
					return;
				});
				pi.on("tool_result", ({ toolName }) => {
					if (toolName !== "dump") {
						return;
					}
					pi.sendMessage(
						{
							customType: "pending-fixture",
							content: "Already queued input. ".repeat(300),
							display: false,
						},
						{ deliverAs: "steer" },
					);
				});
				pi.on("turn_end", (event, ctx) => {
					if (!event.toolResults.some((result) => result.toolName === "dump")) {
						return;
					}
					const active = new Set(pi.getActiveTools());
					const toolsAdded = pi
						.getAllTools()
						.filter((tool) => active.has(tool.name))
						.map(({ name, description, parameters }) => ({
							name,
							description,
							parameters,
						}));
					const prompt = policySnapshot(ctx, () => policy);
					const toolTokens = estimateTokens({
						role: "system",
						content: "",
						toolsAdded,
						timestamp: 0,
					});
					pendingCount = event.context.pendingMessages.length;
					operational = freshWindowTokens(prompt, toolTokens, {
						guidance: "effective",
						pendingMessages: event.context.pendingMessages,
					}).operational;
					retainedTokens = [event.message, ...event.toolResults].reduce(
						(sum, message) => sum + estimateTokens(message),
						0,
					);
				});
			},
			afterExtension(pi) {
				pi.on("turn_end", () => {
					signalCountsAtTurnEnd.push(signals.length);
				});
			},
		});
		const sessionId = sessionManager.getSessionId();
		assert.deepEqual(signals, [{ type: "ready", sessionId }]);
		faux.setResponses([
			toolTurn(fauxToolCall("new_context", { handoff: "Continue the inspection." })),
			toolTurn(fauxToolCall("dump", {})),
			({ messages }) => {
				assert.equal(signals.length, 3);
				assert.ok(
					messages.some(
						(message) => message.role === "toolResult" && message.toolName === "dump",
					),
				);
				assert.ok(
					messages.some((message) => textOf(message).includes("Already queued input.")),
				);
				return fauxAssistantMessage("Done.");
			},
		]);
		await session.prompt("Inspect the output.");
		const [explicit, eager] = posthorseBoundaries(sessionManager);
		assert.equal(record(requireValue(explicit).details)["reason"], "explicit");
		assert.ok(eager, "Posthorse committed the eager threshold draft");
		assert.equal(record(eager.details)["reason"], "threshold");
		const kept = sessionManager.getEntry(requireValue(eager.firstKeptEntryId));
		assert.equal(kept?.type, "message");
		assert.equal(kept.message.role, "assistant");
		assert.equal(pendingCount, 1);
		assert.deepEqual(signalCountsAtTurnEnd, [2, 3, 4]);
		assert.deepEqual(signals, [
			{ type: "ready", sessionId },
			{ type: "turn_end", sessionId },
			{
				type: "turn_end",
				sessionId,
				remainingTokens:
					requireValue(operational) -
					requireValue(retainedTokens) -
					estimateTokens({
						role: "compactionSummary",
						summary: eager.summary,
						tokensBefore: eager.tokensBefore,
						timestamp: 0,
					}),
			},
			{ type: "turn_end", sessionId },
		]);
	});
}

await test("ordinary and length-limited turns omit room, while failed and aborted turns emit nothing", async (t) => {
	const signals: unknown[] = [];
	const { session, faux, sessionManager } = await fixture(t, {
		enabled: false,
		extension(pi) {
			pi.events.on(CHANNEL, (payload) => {
				signals.push(payload);
			});
		},
	});
	const sessionId = sessionManager.getSessionId();
	faux.setResponses([
		fauxAssistantMessage("Done."),
		fauxAssistantMessage("Partial.", { stopReason: "length" }),
		overflow(),
		fauxAssistantMessage("", { stopReason: "aborted" }),
	]);
	for (const input of ["Complete", "Length limit", "Overflow", "Abort"]) {
		await session.prompt(input);
	}
	assert.deepEqual(signals, [
		{ type: "ready", sessionId },
		{ type: "turn_end", sessionId },
		{ type: "turn_end", sessionId },
	]);
	assert.equal(posthorseBoundaries(sessionManager).length, 0);
});
