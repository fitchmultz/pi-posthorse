import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import {
	AUTO_HANDOFF_PREFIX,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
} from "../../src/core-contracts.ts";
import { createDurableNoteDocs } from "../../src/durable/notes.ts";
import { hostSoftReminderConfigured } from "../../src/durable/reminder.ts";
import { messageText } from "../../src/durable/tool-support.ts";
import type { BeforeRequestMessage } from "../../src/durable/types.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable request hooks", (t) => t.skip(peerSkipReason));
} else {
	const { AgentDoc, defineDoc } = await import("@earendil-works/pi-durable");
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { POSTHORSE_REMINDER_ENTRY_KIND, POSTHORSE_SOFT_REMINDER_TEXT } =
		await import("../../src/durable/index.ts");
	const { ctx, fixture, primitives, reminder } =
		await import("./durable-core-hardening-fixture.ts");

	const reminderKey = "posthorse-reminder:12600:16000";
	const system = { role: "system", content: "base", timestamp: 1 } as const;
	const nextUser = { role: "user", content: "new turn", timestamp: 9_000 } as const;
	const standIn = {
		role: "user",
		content: `${DURABLE_SUMMARY_PREFIX}Native summary${DURABLE_SUMMARY_SUFFIX}`,
		timestamp: 2,
	} as const;

	function user(content: string, timestamp: number): Message & { readonly role: "user" } {
		return { role: "user", content, timestamp };
	}

	function toolResult(
		toolCallId: string,
		text: string,
		timestamp = 500,
	): Extract<Message, { role: "toolResult" }> {
		return {
			role: "toolResult",
			toolCallId,
			toolName: "read",
			content: [{ type: "text", text }],
			isError: true,
			timestamp,
		};
	}

	function containsRecovery(message: BeforeRequestMessage): boolean {
		return (
			message.role === "user" && messageText(message.content).startsWith(AUTO_HANDOFF_PREFIX)
		);
	}

	await test("a key-only reminder reaches the first eligible request, once across tool rounds", async (t) => {
		const { root, request, probe } = await fixture(t);
		const initial = user("first", 101);
		const tools = {
			...fauxAssistantMessage([fauxToolCall("read", {}, { id: "r" })], {
				stopReason: "toolUse",
			}),
			timestamp: 102,
		};
		await root.commit(async (tx) => {
			Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: reminderKey });
			await tx.appendEntry(root.id, { kind: "pi.user", model: [initial] });
		}, ctx);
		await probe(async (api) => {
			const initialRequest = [system, initial];
			assert.equal(await request([], api), undefined);
			assert.equal(await request([...initialRequest, tools, system], api), undefined);
			assert.match(JSON.stringify(await request(initialRequest, api)), /routine|task note/iu);
			const replacement = toolResult("r", "edited result");
			await root.commit(async (tx) => {
				await tx.appendEntry(root.id, { kind: "pi.assistant", model: [tools] });
				const entry = await tx.appendEntry(root.id, {
					kind: "pi.toolResult",
					model: [toolResult("r", "received")],
				});
				await tx.appendEntry(root.id, {
					kind: "test.edit",
					edits: [{ target: entry.id, action: "replace", messages: [replacement] }],
				});
			}, ctx);
			assert.equal(await request([...initialRequest, tools, replacement], api), undefined);
			await root.commit(
				(tx) =>
					tx.appendEntry(root.id, {
						kind: POSTHORSE_REMINDER_ENTRY_KIND,
						data: { text: "explicit reminder" },
					}),
				ctx,
			);
			assert.deepEqual((await request(initialRequest, api))?.messages.at(-1)?.content, [
				{ type: "text", text: "explicit reminder" },
			]);
		});
	});

	await test("newer context edits invalidate consumed state and affect projected reminder delivery", async (t) => {
		const { root, request, probe } = await fixture(t);
		const { cue, answer } = await root.commit(async (tx) => {
			Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: reminderKey });
			const marker = await tx.appendEntry(root.id, {
				kind: POSTHORSE_REMINDER_ENTRY_KIND,
				data: { text: "cue" },
			});
			const aborted = await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [fauxAssistantMessage("aborted", { stopReason: "aborted" })],
			});
			await tx.appendEntry(root.id, {
				kind: "test.edit",
				edits: [
					{
						target: aborted.id,
						action: "replace",
						messages: [fauxAssistantMessage("completed")],
					},
				],
			});
			return { cue: marker, answer: aborted };
		}, ctx);
		await probe(async (api) => {
			const messages = [system, nextUser];
			assert.equal(await request(messages, api), undefined);
			await root.commit(async (tx) => {
				await tx.appendEntry(root.id, {
					kind: "test.edit",
					edits: [
						{ target: cue.id, action: "replace", messages: [user("new reminder", 12)] },
						{ target: answer.id, action: "omit" },
					],
				});
			}, ctx);
			assert.deepEqual((await request(messages, api))?.messages.at(-1)?.content, [
				{ type: "text", text: "new reminder" },
			]);
			await root.commit(
				(tx) =>
					tx.appendEntry(root.id, {
						kind: "test.edit",
						edits: [{ target: cue.id, action: "omit" }],
					}),
				ctx,
			);
			assert.equal(await request(messages, api), undefined);
		});
	});

	await test("reminder configuration and journal keys must match the active budget", async (t) => {
		const band = { maxTokens: 300, fraction: 0.1 };
		assert.equal(
			hostSoftReminderConfigured({
				softReminder: { ...reminder, band: { ...band, maxTokens: 0 } },
			}),
			false,
		);
		assert.equal(
			hostSoftReminderConfigured({ softReminder: { ...reminder, band, threshold: 2 } }),
			false,
		);
		assert.equal(
			hostSoftReminderConfigured({ softReminder: { band, hook: reminder.hook } }),
			true,
		);
		const { root, request, probe } = await fixture(t);
		const messages = [system, nextUser];
		await root.commit(
			(tx) => tx.appendEntry(root.id, { kind: POSTHORSE_REMINDER_ENTRY_KIND }),
			ctx,
		);
		await probe(async (api) => {
			for (const key of [
				"posthorse-reminder:garbage",
				"posthorse-reminder:12600:32000",
				"posthorse-reminder:12599:16000",
				reminderKey,
			]) {
				await root.commit(async (tx) => {
					Object.assign(await tx.doc(AgentDoc, root.id), { softReminderKey: key });
				}, ctx);
				const output = await request(messages, api);
				assert.equal(
					JSON.stringify(output ?? {}).includes(POSTHORSE_SOFT_REMINDER_TEXT),
					key === reminderKey,
					key,
				);
			}
		});
	});

	await test("the host's provider document enables headless negative caching and new heads invalidate it", async (t) => {
		const upgradedDoc = defineDoc<{ sessionId: string }>({
			kind: "test.provider-v2",
			version: 2,
			scope: "conversation",
			history: "latest",
			fork: "initial",
			initial: () => ({ sessionId: "v2-identity" }),
			checkpointWhen: () => true,
		});
		const { root, request, probe } = await fixture(t, {
			...primitives,
			ProviderDoc: upgradedDoc,
		});
		const retained = user("retained", 103);
		const kept = await root.commit(async (tx) => {
			await tx.doc(upgradedDoc, root.id);
			for (let index = 0; index < 270; index++) {
				await tx.appendEntry(root.id, {
					kind: "test.entry",
					model: [user(`line ${index}`, 200 + index)],
				});
			}
			return tx.appendEntry(root.id, { kind: "pi.user", model: [retained] });
		}, ctx);
		await probe(async (api) => {
			const entries = t.mock.method(api, "entries");
			const snapshots = t.mock.method(api, "snapshot");
			const messages = [system, standIn, retained, nextUser];
			assert.equal(await request(messages, api), undefined);
			assert.ok(
				snapshots.mock.calls.some(({ arguments: [doc] }) => Object.is(doc, upgradedDoc)),
			);
			assert.ok(entries.mock.callCount() >= 3, "the initial scan reaches older pages");
			entries.mock.resetCalls();
			assert.equal(await request(messages, api), undefined);
			assert.equal(entries.mock.callCount(), 1);
			await root.commit(
				(tx) =>
					tx.appendEntry(root.id, {
						kind: "pi.compaction",
						head: kept.id,
						model: [standIn],
						data: { reason: "threshold" },
					}),
				ctx,
			);
			assert.equal((await request(messages, api))?.messages.some(containsRecovery), true);
		});
	});

	await test("bounded recovery honors head and retained edits without losing tool outcomes", async (t) => {
		const { root, request, probe } = await fixture(t);
		const first = user("retained first", 300);
		const second = { ...fauxAssistantMessage("retained second"), timestamp: 400 };
		const trailing = {
			role: "system",
			content: "retained declaration",
			timestamp: 501,
		} as const;
		const head = await root.commit(async (tx) => {
			await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage(
						[{ ...fauxToolCall("read", { path: "important.txt" }), id: "" }],
						{ stopReason: "toolUse" },
					),
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [toolResult("", "specific missing file incident")],
			});
			const kept = await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [first, second, trailing],
			});
			const marker = await tx.appendEntry(root.id, {
				kind: "pi.compaction",
				head: kept.id,
				model: [user(`${AUTO_HANDOFF_PREFIX}\na quoted header in a native summary`, 2)],
				data: { reason: "threshold" },
			});
			for (let index = 0; index < 270; index++) {
				await tx.appendEntry(root.id, { kind: "test.entry" });
			}
			return marker;
		}, ctx);
		await probe(async (api) => {
			const entries = t.mock.method(api, "entries");
			const complete = await request(
				[system, standIn, first, second, trailing, nextUser],
				api,
			);
			assert.ok(complete);
			assert.deepEqual(complete.messages[4], trailing);
			assert.ok(complete.messages[5] && containsRecovery(complete.messages[5]));
			assert.match(JSON.stringify(complete.messages[5]), /specific missing file incident/u);
			assert.ok(
				entries.mock.calls.some(
					({ arguments: [query] }) => query.maxEntryId === head.id - 1,
				),
			);
			const shortened = await request([system, standIn, first, nextUser], api);
			assert.ok(shortened?.messages[3] && containsRecovery(shortened.messages[3]));
			assert.deepEqual(shortened.messages.at(-1), nextUser);
			await root.commit(
				(tx) =>
					tx.appendEntry(root.id, {
						kind: "test.edit",
						edits: [{ target: head.id, action: "omit" }],
					}),
				ctx,
			);
			assert.equal(await request([system, standIn, first, nextUser], api), undefined);
		});
	});

	await test("an unreadable notes index cannot poison the companion recovery cache", async (t) => {
		const { root, request, probe } = await fixture(t);
		const docs = createDurableNoteDocs(primitives);
		const retained = user("retained", 100);
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, { kind: "pi.user", model: [user("old", 99)] });
			(await tx.doc(docs.index, root.id)).entries.push({
				path: "restored.md",
				updatedAt: 10,
				version: 1,
				bytes: 40,
			});
			const kept = await tx.appendEntry(root.id, { kind: "pi.user", model: [retained] });
			await tx.appendEntry(root.id, {
				kind: "pi.compaction",
				head: kept.id,
				model: [standIn],
				data: { reason: "threshold" },
			});
		}, ctx);
		await probe(async (api) => {
			const unreadable = new Proxy(api, {
				get(target, key, receiver) {
					if (key === "snapshot" || key === "snapshotAsOf") {
						return (...args: readonly unknown[]) => {
							const [token] = args;
							if (
								typeof token === "object" &&
								token !== null &&
								"definition" in token &&
								typeof token.definition === "object" &&
								token.definition !== null &&
								"kind" in token.definition &&
								token.definition.kind === docs.index.definition.kind
							) {
								throw new Error("transient index read failure");
							}
							const snapshot: unknown = Reflect.apply(
								key === "snapshot" ? target.snapshot : target.snapshotAsOf,
								target,
								args,
							);
							return snapshot;
						};
					}
					const value: unknown = Reflect.get(target, key, receiver);
					return value;
				},
			});
			const messages = [system, standIn, retained, nextUser];
			const first = await request(messages, unreadable);
			assert.equal(first?.messages.some(containsRecovery), true);
			assert.doesNotMatch(JSON.stringify(first), /restored\.md/u);
			assert.match(JSON.stringify(await request(messages, api)), /restored\.md/u);
		});
	});
}
