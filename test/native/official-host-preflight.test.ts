import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionManager, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall, type Model } from "@earendil-works/pi-ai";
import {
	extensionProviderText,
	registerDump,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { requireValue } from "../harness.ts";
import { boundaries, fixture, overflow, toolResult } from "./official-host-helpers.ts";

await test("native terminating batch keeps its receipt without a reset or unsolicited request", async (t) => {
	const h = await fixture(t, { extension: (pi) => registerDump(pi, { terminate: true }) });
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("MUST_NOT_RUN")]);
	await h.session.prompt("Read the output and stop.");
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 1);
	let next: string | undefined;
	h.faux.setResponses([
		(ctx) => {
			next = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Resumed.");
		},
	]);
	await h.session.prompt("Continue after that receipt.");
	assert.ok(next !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(h.faux.state.callCount, 2, "no summary request or unsolicited continuation");
	assert.match(next, /DUMP_HEAD/);
	assert.match(textOf(toolResult(h, "dump")), /DUMP_TAIL/);
});

for (const [stopReason, errorMessage] of [
	["error", "HTTP 529 overloaded"],
	["aborted", "cancelled"],
] as const) {
	await test(`ordinary ${stopReason} does not trigger a Posthorse reset`, async (t) => {
		const h = await fixture(t);
		h.faux.setResponses([fauxAssistantMessage("", { stopReason, errorMessage })]);
		await h.session.prompt("Do not lose this input.");
		assert.equal(boundaries(h).length, 0);
		assert.equal(h.faux.state.callCount, 1);
	});
}

await test("queued input arrives unchanged after native automatic rollover", async (t) => {
	const h = await fixture(t, {
		contextWindow: 32_000,
		reserveTokens: 1_000,
		extension(pi) {
			pi.registerTool({
				name: "queue_dump",
				label: "Queue dump",
				description: "Queue input and emit output",
				parameters: { type: "object", properties: {} },
				async execute() {
					await session.steer(`QUEUED_OWNER_INPUT ${"q".repeat(80_000)}`);
					return { content: [{ type: "text", text: "d".repeat(150_000) }], details: {} };
				},
			});
		},
	});
	const session = h.session;
	let next: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("queue_dump", {})),
		(ctx) => {
			next = ctx.messages;
			return fauxAssistantMessage("Done.");
		},
	]);
	await session.prompt(`ORIGINAL_OWNER ${"a".repeat(12_000)}`);
	assert.ok(next !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.ok(requireValue(boundaries(h)[0]).summary.length < 20_000);
	assert.ok(
		next.some((message) => textOf(message) === `QUEUED_OWNER_INPUT ${"q".repeat(80_000)}`),
	);
	assert.equal(h.faux.state.callCount, 2);
});

await test("oversized incoming input obeys the selected host's preflight boundary", async (t) => {
	const h = await fixture(t);
	let first: string | undefined, retry: string | undefined;
	const input = `OVERSIZED_FRESH_INPUT ${"p".repeat(600_000)} OVERSIZED_OWNER_TAIL`;
	h.faux.setResponses([
		(ctx) => {
			first = JSON.stringify(ctx.messages);
			return overflow();
		},
		(ctx) => {
			retry = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Recovered after provider rejection.");
		},
	]);
	await h.session.prompt(input);
	assert.ok(first !== undefined);
	assert.ok(retry !== undefined);
	assert.match(
		requireValue(boundaries(h)[0]).summary,
		/OVERSIZED_FRESH_INPUT[\s\S]*OVERSIZED_OWNER_TAIL/,
	);
	assert.ok(first.includes(input), "native input remains unchanged before provider recovery");
	assert.ok(first.length > 600_000);
	assert.ok(retry.length < 30_000);
	assert.equal(boundaries(h).length, 1);
	assert.equal(h.faux.state.callCount, 2);
});

for (const trigger of ["user", "custom"]) {
	await test(`resumed over-budget ${trigger} run respects native preflight without a summary request`, async (t) => {
		let api: ExtensionAPI | undefined;
		const trace: string[] = [];
		const persisted = "persisted ".repeat(70_000);
		const seed = (manager: SessionManager, model: Model<string>) => {
			manager.appendMessage({
				role: "user",
				content: persisted,
				timestamp: Date.now(),
			});
			manager.appendMessage({
				...fauxAssistantMessage("Prior response."),
				provider: model.provider,
				model: model.id,
				api: model.api,
				usage: {
					input: 150_000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150_010,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		};
		const h = await fixture(t, {
			seed: trigger === "user" ? seed : undefined,
			extension(pi) {
				api = pi;
				pi.on("before_agent_start", (event) => {
					trace.push(`${event.messageType}_start`);
				});
				pi.on("session_before_compact", () => {
					trace.push("compact");
				});
			},
		});
		if (trigger === "custom") {
			h.faux.setResponses([fauxAssistantMessage("Initial run completed.")]);
			await h.session.prompt("Complete the initial run before custom delivery.");
			seed(h.sessionManager, h.faux.getModel());
			h.session.refreshContext();
			trace.length = 0;
		}
		h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		let request: TranscriptMessages | undefined;
		h.faux.setResponses([
			({ messages }) => {
				trace.push("request");
				request = messages;
				return fauxAssistantMessage("New run completed.");
			},
		]);
		const input =
			trigger === "user"
				? `NEW_OWNER_AFTER_PREFLIGHT ${"q".repeat(100_000)}`
				: "NEW_CUSTOM_AFTER_PREFLIGHT: background work completed.";
		if (trigger === "user") {
			await h.session.prompt(input);
		} else {
			requireValue(api).sendMessage(
				{ customType: "background-completion", content: input, display: true },
				{ triggerTurn: true },
			);
			await h.session.waitForIdle();
		}
		assert.deepEqual(trace, ["compact", `${trigger}_start`, "request"]);
		assert.equal(h.faux.state.callCount, trigger === "user" ? 1 : 2);
		assert.equal(boundaries(h).length, 1);
		const boundary = requireValue(boundaries(h)[0]);
		assert.ok(boundary.summary.length <= 20_000);
		assert.equal(boundary.usage, undefined, "no summary-model usage");
		assert.match(boundary.summary, /persisted/);
		assert.ok(!boundary.summary.includes(input));
		const contents = requireValue(request).map(textOf);
		assert.ok(!contents.includes(persisted));
		const expected = trigger === "custom" ? extensionProviderText(input) : input;
		assert.equal(contents.filter((text) => text === expected).length, 1);
		if (trigger === "custom") {
			assert.equal(
				h.sessionManager
					.getBranch()
					.filter(
						(entry) =>
							"customType" in entry && entry.customType === "background-completion",
					).length,
				1,
			);
		}
	});
}

for (const reason of ["overflow", "length"]) {
	await test(`tiny ${reason} obeys native recovery eligibility with default keepRecentTokens`, async (t) => {
		let intercepted = 0;
		const h = await fixture(t, {
			extension(pi) {
				pi.on("session_before_compact", () => {
					intercepted++;
				});
			},
		});
		h.faux.setResponses([
			reason === "overflow"
				? overflow()
				: fauxAssistantMessage("Partial.", { stopReason: "length" }),
			fauxAssistantMessage("MUST_NOT_RUN"),
		]);
		await h.session.prompt("Tiny input.");
		assert.equal(intercepted, 0, "native preparation declines a tiny span");
		assert.equal(boundaries(h).length, 0);
		assert.equal(h.faux.state.callCount, 1);
	});
}

await test("a refused /new-context leaves manual /compact native and later recovery keeps its summary", async (t) => {
	const notices: unknown[] = [];
	t.mock.method(console, "error", (message: unknown) => notices.push(message));
	const h = await fixture(t, {
		extension: registerDump,
		enabled: false,
		keepRecentTokens: 20_000,
	});
	h.faux.setResponses([
		fauxAssistantMessage("First response."),
		fauxAssistantMessage("Second response."),
		fauxAssistantMessage("NATIVE_MODEL_SUMMARY"),
		fauxAssistantMessage("NATIVE_PREFIX_SUMMARY"),
	]);
	await h.session.prompt("ANCIENT_OWNER_REQUEST");
	await h.session.prompt("Second owner turn.");
	const before = h.sessionManager.buildSessionProjection().messages;
	await h.session.prompt("/new-context");
	await h.session.prompt("/new-context do not send");
	assert.deepEqual(notices, [
		"Pi found no earlier safe cut to compact. Your context is unchanged.",
		"Pi found no earlier safe cut to compact. Your context is unchanged; no message was sent.",
	]);
	assert.deepEqual(h.sessionManager.buildSessionProjection().messages, before);
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 2);

	h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const native = await h.session.compact();
	assert.match(native.summary, /NATIVE_MODEL_SUMMARY/);
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 4);
	h.settingsManager.applyOverrides({ compaction: { enabled: true } });
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("Done.")]);
	await h.session.prompt("AFTER_COMPACT_OWNER: inspect only.");
	assert.equal(boundaries(h).length, 1);
	const summary = requireValue(boundaries(h)[0]).summary;
	assert.match(summary, /AFTER_COMPACT_OWNER/);
	assert.match(summary, /older checkpoint; possibly stale[\s\S]*NATIVE_MODEL_SUMMARY/);
	assert.doesNotMatch(summary, /ANCIENT_OWNER_REQUEST/);
	assert.equal(h.faux.state.callCount, 6, "no summary request for the automatic rollover");
});

for (const signal of ["active turn", "compaction"]) {
	await test(`automatic cancellation checks the ${signal} signal before its sentinel`, async (t) => {
		let intercepted = 0;
		const h = await fixture(t, {
			keepRecentTokens: 1,
			extension(pi) {
				pi.on("session_before_compact", (_event, ctx) => {
					intercepted++;
					if (signal === "active turn") {
						ctx.abort();
					} else {
						session.abortCompaction();
					}
				});
			},
		});
		const session = h.session;
		h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
		await session.prompt("Keep the original.");
		assert.equal(intercepted, 1);
		assert.equal(h.faux.state.callCount, 1);
		assert.equal(boundaries(h).length, 0);
		assert.ok(
			!h.sessionManager
				.getBranch()
				.some(
					(entry) => "customType" in entry && entry.customType === "posthorse-boundary",
				),
		);
	});
}

for (const cancellation of ["cancel result", "abort"]) {
	await test(`a later compaction ${cancellation} leaves only an invisible sentinel and no reset`, async (t) => {
		const h = await fixture(t, {
			keepRecentTokens: 1,
			afterExtension(pi) {
				pi.on("session_before_compact", (_event, ctx) => {
					if (cancellation === "abort") {
						ctx.abort();
					} else {
						return { cancel: true };
					}
					return;
				});
			},
		});
		h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
		await h.session.prompt("RETAIN_THIS_OWNER");
		assert.equal(h.faux.state.callCount, 1);
		assert.equal(boundaries(h).length, 0);
		assert.equal(
			h.sessionManager
				.getBranch()
				.filter(
					(entry) => "customType" in entry && entry.customType === "posthorse-boundary",
				).length,
			1,
		);
		const projection = JSON.stringify(h.sessionManager.buildSessionContext().messages);
		assert.match(projection, /RETAIN_THIS_OWNER/);
		assert.doesNotMatch(projection, /posthorse-boundary/);
	});
}

await test("a prompt too large to fit a recovery record cancels instead of calling a summarizer", async (t) => {
	const reported: unknown[] = [];
	t.mock.method(console, "error", (message: unknown) => reported.push(message));
	const h = await fixture(t, {
		keepRecentTokens: 1,
		extension(pi) {
			pi.registerTool({
				name: "large_tool",
				label: "Large tool",
				description: "x".repeat(410_000),
				parameters: { type: "object", properties: {} },
				async execute() {
					assert.fail("The tool should never execute.");
				},
			});
		},
	});
	h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_SUMMARIZE")]);
	await h.session.prompt("Preserve this request.");
	assert.equal(h.faux.state.callCount, 1);
	assert.equal(boundaries(h).length, 0);
	assert.ok(
		!h.sessionManager
			.getBranch()
			.some((entry) => "customType" in entry && entry.customType === "posthorse-boundary"),
	);
	assert.match(
		reported.join("\n"),
		/Too little fresh context capacity for a rollover recovery record/,
	);
});
