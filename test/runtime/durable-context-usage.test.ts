import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextEdit } from "@earendil-works/pi-durable";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable context usage", (t) => t.skip(peerSkipReason));
} else {
	const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { context, fixture, large, usageMatcher, user } =
		await import("./durable-context-usage-fixture.ts");

	await test("Durable occupancy discards usage from a different model on the same API", async (t) => {
		const { root, run, usage, replay } = await fixture(t);
		const { measured } = await run(large);
		assert.equal(await usage(1), measured);
		await root.configure({ model: { provider: "faux", modelId: "faux-2" } }, context);
		const fresh = await replay();
		assert.notEqual(fresh, measured);
		assert.equal(await usage(1), fresh);
	});

	await test("Durable occupancy keeps router receipts only for the current accounting identity", async (t) => {
		const tokens = 175_000;
		const common = fauxAssistantMessage("router response");
		const receipt = {
			...common,
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "physical-model",
			usage: { ...common.usage, input: tokens, totalTokens: tokens },
		};
		const logical = { provider: "mistral", api: "mistral-conversations", model: "faux-1" };
		for (const mode of ["declared APIs", "stamped", "wrong route", "unstamped"] as const) {
			await t.test(mode, async (scenario) => {
				const { model, root, edit, estimate, tool, fail, usage } = await fixture(
					scenario,
					"mistral",
					"mistral-conversations",
				);
				Object.assign(model, { contextUsageApis: [logical.api, receipt.api] });
				await tool("initial catalog");
				await fail("establish the initial catalog");
				const input = await root.commit(async (tx) => {
					const entry = await tx.appendEntry(root.id, {
						kind: "pi.user",
						model: [user("input")],
					});
					const response = {
						...receipt,
						...(mode === "wrong route" ? logical : {}),
						...(mode === "declared APIs"
							? { provider: logical.provider, model: logical.model }
							: {}),
					};
					const identity =
						mode === "wrong route" ? { ...logical, api: receipt.api } : logical;
					const stored =
						mode === "stamped" || mode === "wrong route"
							? { ...response, contextModel: identity }
							: response;
					await tx.appendEntry(root.id, { kind: "pi.assistant", model: [stored] });
					return entry;
				}, context);
				const fresh = await usage();
				const supported = usageMatcher.matchesContextModel !== undefined;
				if (mode === "wrong route" && !supported) {
					assert.equal(fresh, tokens);
					return;
				}
				if (!supported || mode === "unstamped" || mode === "wrong route") {
					assert.ok(fresh < tokens);
					return;
				}
				assert.equal(fresh, tokens);
				await root.configure(
					{ model: { provider: logical.provider, modelId: "faux-2" } },
					context,
				);
				assert.ok((await usage()) < tokens);
				await root.configure(
					{ model: { provider: logical.provider, modelId: "faux-1" } },
					context,
				);
				assert.equal(await usage(), tokens);
				await tool("changed catalog");
				const changed = "changed request";
				await fail(changed);
				assert.ok((await usage()) < tokens);
				await tool("initial catalog");
				const restored = "restored request";
				await fail(restored);
				assert.equal(await usage(), tokens + estimate([user(changed), user(restored)]));
				await edit({ action: "omit", target: input.id });
				assert.ok((await usage()) < tokens);
			});
		}
	});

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
