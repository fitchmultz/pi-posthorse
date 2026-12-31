import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { AgentDoc, GenerationTask } from "@earendil-works/pi-durable";
import { POSTHORSE_SOFT_REMINDER_TEXT } from "../../src/core-contracts.ts";
import {
	createPosthorseDurableExtension,
	createPosthorseSoftReminder,
	POSTHORSE_REMINDER_ENTRY_KIND,
	type PosthorseDurableOptions,
} from "../../src/durable/index.ts";
import { isCallable, requireValue } from "../harness.ts";

function beforeRequest(options?: PosthorseDurableOptions) {
	const extension = createPosthorseDurableExtension(options);
	const registration = requireValue(
		extension.hooks?.find((hook) => hook.task === GenerationTask.definition.name),
	);
	const handler: unknown = Reflect.get(registration.handlers, "beforeRequest");
	assert.ok(isCallable(handler));
	return handler;
}

await test("Durable recovery cache evicts least-recently-used conversations by count and weight", async () => {
	for (const { fill, kind } of [
		{ fill: 64, kind: "fixture-head" },
		{ fill: 8, kind: "head".padEnd(30 * 1024, "x") },
	]) {
		const request = beforeRequest();
		const messages = [
			{
				role: "user",
				timestamp: 1,
				content: "Summary of the earlier conversation:\n\nnative",
			},
		];
		let scanned = 0;
		const visit = async (conversationId: number) => {
			const outcome: unknown = await request(
				{ messages },
				{
					conversationId,
					snapshot: (doc: object) =>
						doc === AgentDoc ? {} : { sessionId: `session-${conversationId}` },
					entries: (_query: unknown, limit: number) => {
						scanned = limit;
						return { items: [{ id: 2, head: 1, kind }] };
					},
				},
				{},
			);
			assert.equal(outcome, undefined, "an unrelated journal head adds no recovery");
			return scanned;
		};
		const full = await visit(0);
		assert.notEqual(full, 0);
		const delta = await visit(0);
		assert.ok(delta < full, "a repeated request scans only for an incremental checkpoint");
		for (let id = 1; id < fill; id++) {
			await visit(id);
		}
		assert.equal(await visit(0), delta, "touch the oldest conversation");
		assert.equal(await visit(fill), full, "a new conversation forces eviction");
		assert.equal(await visit(0), delta, "the touched conversation remains cached");
		assert.equal(await visit(1), full, "the untouched oldest conversation was evicted");
	}
});

function reminderRequests() {
	const models = createModels();
	models.setProvider(
		fauxProvider({ models: [{ id: "model", contextWindow: 16_000, maxTokens: 512 }] }).provider,
	);
	const request = beforeRequest({ models });
	const softReminder = createPosthorseSoftReminder();
	const policy = { enabled: true, reserveTokens: 2_000, providerSummary: "off", softReminder };
	const messages = [{ role: "user", timestamp: 1, content: "continue" }];
	let compositions = 0;
	return {
		messages,
		get compositions() {
			return compositions;
		},
		visit: (
			conversationId: number,
			entries: readonly {
				id: number;
				kind: string;
				head?: number;
				data?: { text: string };
			}[],
		) =>
			request(
				{ messages },
				{
					conversationId,
					policy,
					snapshot: (doc: object) =>
						doc === AgentDoc
							? { softReminderKey: "posthorse-reminder:12600:16000" }
							: { sessionId: "session" },
					agent: () => {
						compositions++;
						return {
							model: { provider: "faux", modelId: "model" },
							tools: [{ name: "notes" }],
							callable: [],
							deferred: [],
						};
					},
					entries: () => ({ items: entries.toReversed() }),
					now: () => 2,
				},
				{},
			),
	};
}

await test("Durable reminder cache evicts least-recently-used weighted checkpoints", async () => {
	const fixture = reminderRequests();
	const kind = "fixture-head".padEnd(10 * 1024, "x");
	const visit = async (id: number, recomputes: boolean) => {
		const previous = fixture.compositions;
		assert.equal(await fixture.visit(id, [{ id: 1, kind, head: 1 }]), undefined);
		assert.equal(fixture.compositions, previous + Number(recomputes));
	};
	await visit(0, true);
	await visit(1, true);
	await visit(2, true);
	await visit(0, false);
	await visit(3, true);
	await visit(0, false);
	await visit(1, true);
});

await test("Durable reminder cache invalidates on a new head or reminder and falls back for blank text", async () => {
	const fixture = reminderRequests();
	const head = { id: 1, kind: "pi.compaction", head: 1 };
	const nextHead = { ...head, id: 2, head: 2 };
	const entries = [head, nextHead];
	assert.equal(await fixture.visit(1, [head]), undefined);
	const initial = fixture.compositions;
	assert.ok(initial > 0);
	assert.equal(await fixture.visit(1, [head]), undefined);
	assert.equal(fixture.compositions, initial, "the consumed reminder is cached");
	assert.equal(await fixture.visit(1, entries), undefined);
	assert.equal(fixture.compositions, initial + 1, "a new head invalidates the checkpoint");
	const reminder = { id: 3, kind: POSTHORSE_REMINDER_ENTRY_KIND, data: { text: "  " } };
	assert.deepEqual(await fixture.visit(1, [...entries, reminder]), {
		messages: [
			...fixture.messages,
			{
				role: "user",
				timestamp: 2,
				content: [{ type: "text", text: POSTHORSE_SOFT_REMINDER_TEXT }],
			},
		],
	});
	assert.equal(fixture.compositions, initial + 2, "a new reminder invalidates the checkpoint");
});
