import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextEdit, EntryDraft, Tx } from "@earendil-works/pi-durable";
import { activeContextUsage } from "../../src/durable/core.ts";
import { forEstimate, hostContextPrimitives } from "../../src/durable/host.ts";
import type { DurableMessage } from "../../src/durable/types.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable context usage", (t) => t.skip(peerSkipReason));
} else {
	const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
	const { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } =
		await import("@earendil-works/pi-ai");
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const durable = await import("@earendil-works/pi-durable");
	const { createRegistry, Harness, MemoryStorage } = durable;
	const estimators = hostContextPrimitives(durable, estimateMessageTokens);

	const large = "large input ".repeat(12_000);

	function user(content: string) {
		return { role: "user", content, timestamp: 1 } as const;
	}

	async function fixture(t: TestContext) {
		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 272_000 }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const model = models.getModel("faux", "faux-1");
		assert.ok(model);
		const estimateOptions = { model };
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models, registry: createRegistry(), settings: { compaction: { enabled: false } } },
			context,
		);
		t.after(() => harness.close(context));
		const root = await harness.root(context, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		function estimate(this: void, projection: readonly DurableMessage[]) {
			const messages = projection.map(forEstimate);
			return (
				estimators.calculateReplayContextTokens?.(messages, estimateOptions) ??
				messages.reduce(
					(sum, message) => sum + estimators.estimateMessageTokens(message, model),
					0,
				)
			);
		}
		async function write(entry: EntryDraft) {
			const submission = await root.submit({ type: "write", entry }, context);
			assert.equal((await submission.wait(context)).status, "done");
		}
		return {
			root,
			write,
			edit: (edit: ContextEdit) => write({ kind: "test.context-edit", edits: [edit] }),
			estimate,
			async run(this: void, content: string) {
				faux.setResponses([fauxAssistantMessage("answer")]);
				const submission = await root.submit({ type: "input", content }, context);
				assert.equal((await submission.wait(context)).status, "done");
				const { entries } = await root.context(context);
				const input = entries.findLast((entry) => entry.kind === "pi.user");
				const answer = entries.findLast((entry) => entry.kind === "pi.assistant");
				const message = answer?.model?.[0];
				assert.ok(input && answer && message?.role === "assistant");
				return { input, answer, message, measured: calculateContextTokens(message.usage) };
			},
			async usage(this: void, expectedPages?: number) {
				let pages = 0;
				const used = await root.commit(async (tx) => {
					const scan = tx.scanEntries.bind(tx);
					t.mock.method(tx, "scanEntries", (...args: Parameters<Tx["scanEntries"]>) => {
						pages++;
						return scan(...args);
					});
					return activeContextUsage(
						tx,
						root.id,
						{ calculateContextTokens, ...estimators },
						model,
					);
				}, context);
				if (expectedPages !== undefined) {
					assert.equal(pages, expectedPages);
				}
				return used;
			},
			async replay(this: void) {
				return estimate((await root.context(context)).messages);
			},
		};
	}

	await test("Durable occupancy estimates the active projection after a measured prefix changes", async (t) => {
		for (const action of ["omit", "replace", "replace assistant"] as const) {
			await t.test(action, async (scenario) => {
				const { edit, replay, run, usage } = await fixture(scenario);
				const { input, answer, message, measured } = await run(
					action === "omit" ? large : "small",
				);
				assert.equal(await usage(1), measured);
				if (action === "omit") {
					await edit({ action, target: input.id });
				} else if (action === "replace") {
					await edit({ action, target: input.id, messages: [user(large)] });
				} else {
					await edit({
						action: "replace",
						target: answer.id,
						messages: [{ ...message, content: [{ type: "text", text: large }] }],
					});
				}
				const projected = await replay();
				assert.notEqual(projected, measured);
				assert.equal(await usage(), projected);
			});
		}
	});

	await test("Durable occupancy still uses measurements outside the changed prefix", async (t) => {
		const { root, edit, estimate, run, usage } = await fixture(t);
		const first = await run("first turn");
		const second = await run(large);
		await edit({ action: "omit", target: second.input.id });
		assert.ok(second.measured > first.measured + 10_000);
		assert.equal(await usage(), first.measured + estimate([second.message]));
		const latest = await run("new measurement");
		const suffix = await root.commit(
			(tx) => tx.appendEntry(root.id, { kind: "test.suffix", model: [user(large)] }),
			context,
		);
		await edit({ action: "omit", target: suffix.id });
		assert.equal(await usage(1), latest.measured);
	});

	await test("Durable occupancy validates edits against the assistant's measured version", async (t) => {
		const { root, edit, estimate, replay, run, usage } = await fixture(t);
		const original = user("original");
		const entry = await root.commit(
			(tx) => tx.appendEntry(root.id, { kind: "test.original", model: [original] }),
			context,
		);
		// Verify that the normal measured path stops within one page, but that
		// proving an edit to this older prefix reaches the target.
		await root.commit(async (tx) => {
			for (let index = 0; index < 256; index++) {
				await tx.appendEntry(root.id, { kind: "test.display" });
			}
		}, context);
		const assistant = await run("measure the original");
		assert.equal(await usage(1), assistant.measured);
		await edit({ action: "replace", target: entry.id, messages: [user(large)] });
		const expanded = await run("measure the expansion");
		await edit({ action: "replace", target: entry.id, messages: [original] });
		assert.ok(expanded.measured > assistant.measured + 10_000);
		assert.notEqual(await replay(), expanded.measured);
		const expected =
			assistant.measured + estimate((await root.context(context)).messages.slice(-2));
		assert.equal(await usage(2), expected);

		const reordered = {
			timestamp: original.timestamp,
			content: original.content,
			role: original.role,
		};
		await edit({ action: "replace", target: entry.id, messages: [reordered] });
		const projected = (await root.context(context)).messages.find(
			(message) => message.role === "user" && message.content === original.content,
		);
		assert.ok(projected);
		assert.deepEqual(Object.keys(projected), Object.keys(reordered));
		assert.notDeepEqual(Object.keys(projected), Object.keys(original));
		assert.equal(await usage(2), expected);
	});

	await test("Durable occupancy preserves a measured prefix within a structurally equivalent replacement", async (t) => {
		const { edit, estimate, run, usage } = await fixture(t);
		const { answer, message, measured } = await run(large);
		const { timestamp, ...rest } = message;
		const { cost, ...tokens } = message.usage;
		const suffix = user("added after the unchanged answer");
		await edit({
			action: "replace",
			target: answer.id,
			messages: [{ timestamp, ...rest, usage: { cost, ...tokens } }, suffix],
		});
		assert.equal(await usage(1), measured + estimate([suffix]));
	});

	await test("Durable occupancy preserves a measurement when a tool-result edit leaves replay unchanged", async (t) => {
		const { root, edit, replay, run, usage } = await fixture(t);
		function result(toolCallId: string, text: string): Message {
			return {
				role: "toolResult",
				toolName: "read",
				toolCallId,
				content: [{ type: "text", text }],
				isError: false,
				timestamp: 1,
			};
		}
		const first = result("first", "visible result: first");
		const second = result("second", "visible result: second");
		const duplicate = result("first", "duplicate never replayed");
		const entry = await root.commit(async (tx) => {
			await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage(
						[
							fauxToolCall("read", {}, { id: "first" }),
							fauxToolCall("read", {}, { id: "second" }),
						],
						{ stopReason: "toolUse" },
					),
				],
			});
			return tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [second, first, duplicate],
			});
		}, context);
		const { measured } = await run(large);
		const before = (await root.context(context)).messages;
		assert.equal(await usage(1), measured);
		for (const messages of [
			[second, first, result("first", "different duplicate")],
			[first, second, duplicate],
			[first, second],
		]) {
			await edit({ action: "replace", target: entry.id, messages });
			assert.deepEqual((await root.context(context)).messages, before);
			assert.equal(await usage(1), measured);
		}
		await edit({
			action: "replace",
			target: entry.id,
			messages: [result("first", "changed first visible result"), second, first],
		});
		assert.notDeepEqual((await root.context(context)).messages, before);
		assert.notEqual(await replay(), measured);
		assert.equal(await usage(1), await replay());
	});

	await test("Durable occupancy does not read through a reset to prove edits to discarded context", async (t) => {
		const { root, edit, run, usage } = await fixture(t);
		const old = await run(large);
		await root.reset("new window", context);
		const latest = await run("measure after reset");
		const { entries } = await root.context(context);
		await root.commit(async (tx) => {
			for (let index = entries.length; index < 255; index++) {
				await tx.appendEntry(root.id, { kind: "test.display" });
			}
		}, context);
		await edit({ action: "omit", target: old.input.id });
		assert.equal(await usage(1), latest.measured);
	});

	await test("Durable occupancy keeps valid measurements across a batch of older edits", async (t) => {
		const { root, edit, estimate, run, usage, write } = await fixture(t);
		const earlier = await run("measured before the edited prefix");
		const originals = await root.commit(async (tx) => {
			const edits: ContextEdit[] = [];
			for (let index = 0; index < 32; index++) {
				const message = user(`original ${index}`);
				const entry = await tx.appendEntry(root.id, {
					kind: "test.original",
					model: [message],
				});
				edits.push({ target: entry.id, action: "replace", messages: [message] });
			}
			for (let index = 0; index < 512; index++) {
				await tx.appendEntry(root.id, { kind: "test.display" });
			}
			return edits;
		}, context);
		for (let index = 0; index < 31; index++) {
			await run(`measure after the prefix ${index}`);
		}
		const { measured } = await run("measure the originals");
		assert.equal(await usage(1), measured);
		const first = originals[0];
		assert.ok(first);
		await edit(first);
		assert.equal(await usage(3), measured);
		await write({ kind: "test.context-edit", edits: originals.slice(1) });
		assert.equal(await usage(3), measured);

		await write({
			kind: "test.context-edit",
			edits: originals.map(({ target }) => ({ target, action: "omit" })),
		});
		const suffix = (await root.context(context)).messages.slice(2);
		const expected = earlier.measured + estimate(suffix);
		assert.notEqual(expected, measured);
		assert.equal(await usage(3), expected);
	});
}
