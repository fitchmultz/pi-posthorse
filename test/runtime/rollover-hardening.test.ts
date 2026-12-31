import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	AUTO_HANDOFF_PREFIX,
	BOUNDARY_TYPE,
	RETAINED_MARKER_PREFIX,
	RETAINED_TAIL_TYPE,
	posthorseDetails,
	unknownArray,
} from "../../src/core-contracts.ts";
import { RECOVERY_EVIDENCE_EVENT } from "../../src/host.ts";
import { executeFixtureTool, record, requireValue } from "../harness.ts";
import { FIXTURE_PNG } from "../host-helpers.ts";
import {
	assistant,
	boundary,
	policy,
	prepareEvent,
	rolloverFixture,
	system,
	user,
} from "./rollover-test-helpers.ts";

await test("aborting fallback recovery drops a prepared boundary and suppresses concurrent errors", async (t) => {
	const f = await rolloverFixture(t);
	f.manager.appendMessage(user(1));
	const marker = f.manager.appendCustomEntry(BOUNDARY_TYPE, {});
	f.manager.appendCompaction("Recovery", marker, 85_000, posthorseDetails("threshold"));
	f.manager.appendMessage(assistant(4));
	const event = boundary(f);
	assert.ok(Array.isArray(record(await f.turn(event, f.context))["entries"]));

	const controller = new AbortController();
	const unsubscribe = f.events.on(RECOVERY_EVIDENCE_EVENT, () => controller.abort());
	t.after(unsubscribe);
	assert.equal(await f.turn(event, { ...f.context, signal: controller.signal }), undefined);
	assert.equal(controller.signal.aborted, true);
	unsubscribe();

	const failing = new AbortController();
	f.runtime.getActiveTools = () => {
		failing.abort();
		throw new Error("recovery unavailable after abort");
	};
	assert.equal(await f.turn(event, { ...f.context, signal: failing.signal }), undefined);
	assert.deepEqual(f.notices, []);
	assert.deepEqual(f.sent, []);
});

await test("automatic compaction honors event settings and reads live metadata with deferred images", async (t) => {
	const f = await rolloverFixture(t);
	f.manager.appendMessage(user(1));
	const prepared = prepareEvent(f);
	const event = {
		...prepared,
		get branchEntries(): never {
			throw new Error("the prepared snapshot must not load image payloads");
		},
	};
	const getBranch = t.mock.method(f.manager, "getBranch");
	const disabled = {
		...prepared,
		preparation: { ...prepared.preparation, settings: { ...policy, enabled: false } },
	};
	assert.equal(await f.prepare(disabled, f.context), undefined);
	assert.equal(getBranch.mock.callCount(), 0);
	getBranch.mock.resetCalls();

	const draft = record(record(await f.prepare(event, f.context))["compaction"]);
	assert.match(String(draft["summary"]), /request 1/u);
	assert.ok(
		getBranch.mock.calls.some(({ arguments: args }) =>
			Array.from<unknown>(args).some(
				(arg) =>
					typeof arg === "object" && arg !== null && record(arg)["images"] === "defer",
			),
		),
	);
});

await test("automatic compaction cancels if no boundary was persisted, even when notifying fails", async (t) => {
	const f = await rolloverFixture(t);
	const event = prepareEvent(f);
	f.runtime.appendEntry = () => {};
	assert.deepEqual(await f.prepare(event, f.context), { cancel: true });
	assert.match(requireValue(f.notices.at(0)).message, /did not persist the context boundary/u);
	assert.deepEqual(
		await f.prepare(event, {
			...f.context,
			ui: {
				notify: () => {
					throw new Error("UI closed");
				},
			},
		}),
		{ cancel: true },
	);
});

await test("automatic compaction cancels on a journal read failure without trusting the event snapshot", async (t) => {
	const f = await rolloverFixture(t);
	f.manager.appendMessage(user(1));
	const event = prepareEvent(f);
	const leaf = f.manager.getLeafId();
	t.mock.method(f.manager, "getBranch", () => {
		throw new Error("journal branch unavailable");
	});
	assert.deepEqual(await f.prepare(event, f.context), { cancel: true });
	assert.equal(f.manager.getLeafId(), leaf, "no boundary marker was appended");
	assert.deepEqual(f.notices, [
		{
			message: "Posthorse automatic rollover cancelled: journal branch unavailable",
			level: "error",
		},
	]);
});

await test("system prompt overhead blocks unsafe automatic recovery and nonempty reset handoffs", async (t) => {
	const f = await rolloverFixture(t);
	const context = { ...f.context, getSystemPrompt: () => "s".repeat(420_000) };
	await executeFixtureTool(f.extension, "new_context", {}, context);
	await assert.rejects(
		executeFixtureTool(f.extension, "new_context", { handoff: "will not fit" }, context),
		/limit 0/u,
	);
	assert.deepEqual(await f.prepare(prepareEvent(f), context), { cancel: true });
	assert.equal(f.notices[0]?.level, "error");
	assert.match(
		requireValue(f.notices.at(0)).message,
		/automatic rollover cancelled.*reserveTokens.*tool.*system prompt/iu,
	);
});

await test("an empty-window fallback preserves read and modified file metadata", async (t) => {
	const f = await rolloverFixture(t);
	f.manager.appendCompaction("earlier", null, 100, posthorseDetails("threshold"));
	const calls = [
		{ name: "read", path: "src/app.ts" },
		{ name: "edit", path: "src/fix.ts" },
	].map(({ name, path }) => ({ type: "toolCall" as const, id: name, name, arguments: { path } }));
	f.manager.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
	for (const call of calls) {
		f.manager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 2,
		});
	}
	const entries = requireValue(
		unknownArray(record(await f.turn(boundary(f), f.context))["entries"]),
	);
	const details = record(record(entries.at(-1))["details"]);
	assert.equal(details["reason"], "threshold");
	assert.deepEqual(details["readFiles"], [join(f.context.cwd, "src/app.ts")]);
	assert.deepEqual(details["modifiedFiles"], [join(f.context.cwd, "src/fix.ts")]);
});

await test("an empty-window fallback reports oversized pending media without drafting a rollover", async (t) => {
	const f = await rolloverFixture(t);
	f.manager.appendCompaction("earlier", null, 100, posthorseDetails("threshold"));
	f.manager.appendMessage(
		fauxAssistantMessage(
			[{ type: "toolCall", id: "read", name: "read", arguments: { path: "img.png" } }],
			{ stopReason: "toolUse" },
		),
	);
	f.manager.appendMessage({
		role: "toolResult",
		toolCallId: "read",
		toolName: "read",
		content: Array.from({ length: 30 }, () => FIXTURE_PNG),
		isError: false,
		timestamp: 2,
	});
	const context = {
		...f.context,
		model: { ...f.context.model, contextWindow: 27_384 },
		getContextUsage: () => ({ tokens: 12_000, contextWindow: 27_384, percent: 44 }),
	};
	assert.equal(await f.turn(boundary(f), context), undefined);
	assert.equal(f.notices[0]?.level, "error");
	assert.match(
		requireValue(f.notices.at(0)).message,
		/Pending media cannot fit in a fresh context/u,
	);
});

await test("retained Responses reasoning is stripped after a prepended notice without losing redaction or adding a dangling marker", async (t) => {
	for (const visible of [false, true]) {
		const f = await rolloverFixture(t);
		f.manager.appendMessage(user(1));
		const kept = f.manager.appendMessage({
			...assistant(2),
			api: "openai-responses",
			content: [
				{
					type: "thinking",
					thinking: visible ? "reasoning" : "",
					thinkingSignature: "rs_old",
					redacted: true,
				},
			],
		});
		f.manager.appendCompaction(
			`${AUTO_HANDOFF_PREFIX}\n${RETAINED_MARKER_PREFIX}${kept}.`,
			kept,
			85_000,
			posthorseDetails("threshold"),
		);
		f.manager.appendMessage(user(3));
		const banner = {
			role: "custom",
			customType: "banner",
			content: "earlier handler",
			timestamp: 0,
		};
		const { messages } = f.manager.buildSessionProjection();
		const result = record(
			await requireValue(f.contextHooks[1])(
				{ messages: [system, banner, ...messages] },
				f.context,
			),
		);
		const replayed = requireValue(unknownArray(result["messages"])).map(record);
		assert.equal(replayed[1]?.["customType"], "banner");
		assert.equal(
			replayed.some((message) => message["customType"] === RETAINED_TAIL_TYPE),
			visible,
		);
		assert.deepEqual(
			replayed.find((message) => message["role"] === "assistant")?.["content"],
			visible ? [{ type: "thinking", thinking: "reasoning", redacted: true }] : undefined,
		);
	}
});
