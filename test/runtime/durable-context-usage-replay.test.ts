import assert from "node:assert/strict";
import { test } from "node:test";
import { hostContextPrimitives } from "../../src/durable/host.ts";
import type { DurableMessage } from "../../src/durable/types.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable replay and tool catalog usage", (t) => t.skip(peerSkipReason));
} else {
	const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
	const { estimateMessageTokens } = await import("@earendil-works/pi-ai/utils/estimate");
	const transcript = await import("@earendil-works/pi-ai/utils/transcript");
	const { CompactionEntry } = await import("@earendil-works/pi-durable");
	const { context, fixture, hasStandIn, large, summaryNotice, user } =
		await import("./durable-context-usage-fixture.ts");

	const legacy = hostContextPrimitives({}, estimateMessageTokens, transcript);
	const modelFor = (api: string) => fauxProvider({ api }).getModel();

	await test("Legacy host bindings preserve native inline tool updates", () => {
		const google = modelFor("google-interactions");
		const completions = modelFor("openai-completions");
		const replacementFlag = {
			...completions,
			compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
		};
		for (const model of [google, completions, replacementFlag]) {
			assert.ok(legacy.contextToolBudget?.(model), model.api);
		}
		const declared = { getMidConvoToolSupport: () => "changes" };
		const standalone = hostContextPrimitives({}, estimateMessageTokens, transcript, declared);
		const worker = hostContextPrimitives(declared, estimateMessageTokens, transcript);
		assert.equal(standalone.contextToolBudget?.(replacementFlag), undefined);
		assert.equal(worker.contextToolBudget?.(google), undefined);
	});

	await test("Legacy Anthropic projects current tools unless the request has an inline anchor", () => {
		const api = "anthropic-messages";
		const model = modelFor(api);
		const budget = legacy.contextToolBudget?.({
			...model,
			compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
		});
		assert.ok(budget);
		const lead = { role: "system", content: "Instructions", timestamp: 1 } as const;
		const tool = { name: "temporary", description: "a tool", parameters: { type: "object" } };
		const add = { ...lead, content: "", toolsAdded: [tool] };
		const remove = { ...lead, content: "", toolsRemoved: [{ name: tool.name }] };
		const turn = user("try a tool");
		const unanchored = budget([lead, turn, add, turn, remove], undefined, () => false);
		assert.deepEqual(unanchored.messages, [
			lead,
			turn,
			{ ...lead, content: "" },
			turn,
			{ ...lead, content: "" },
		]);
		const anchored = [{ ...lead, toolsAdded: [tool] }, turn, remove];
		assert.deepEqual(budget(anchored, undefined, () => false).messages, anchored);
		const matching = [
			{
				...lead,
				providerSummary: {
					provider: model.provider,
					api,
					model: model.id,
					scope: "prefix",
					block: { type: "compaction", content: "Stored provider summary" },
				} as const,
			},
			turn,
			add,
			remove,
		];
		assert.deepEqual(budget(matching, undefined, () => false).messages, matching);
	});

	await test("Legacy addition-only hosts reprice catalog replacements and keep inline loads", () => {
		const budget = legacy.contextToolBudget?.({
			...modelFor("openai-completions"),
			compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
		});
		assert.ok(budget);
		const change = (name: string, description: string): DurableMessage => ({
			role: "system",
			content: "",
			timestamp: 1,
			toolsAdded: [{ name, description, parameters: { type: "object" } }],
		});
		const initial = change("baseline", "original definition");
		const replacement = change("baseline", "new definition");
		const extra = change("extra", "genuine addition");
		const answer = fauxAssistantMessage("answer");
		const pureAddition = budget([initial, answer, extra], 1, () => false);
		assert.deepEqual(pureAddition, { messages: [answer, extra], receiptIndex: 0 });
		const changed = budget([initial, answer, replacement, extra], 1, () => false);
		assert.equal(changed.receiptIndex, undefined);
		assert.deepEqual(changed.messages, [
			replacement,
			answer,
			{ role: "system", content: "", timestamp: 1 },
			extra,
		]);
		const restored = budget(
			[initial, answer, replacement, answer, initial, extra],
			3,
			(index) => index === 1,
		);
		assert.equal(restored.receiptIndex, 0);
		assert.deepEqual(restored.messages, [
			answer,
			{ role: "system", content: "", timestamp: 1 },
			answer,
			{ role: "system", content: "", timestamp: 1 },
			extra,
		]);
	});

	await test("Durable occupancy keeps exact usage when Mistral restores its catalog", async (t) => {
		for (const outcome of ["failed turn", "successful turn"] as const) {
			await t.test(outcome, async (scenario) => {
				const { root, run, usage, estimate, tool, fail } = await fixture(
					scenario,
					"mistral",
					"mistral-conversations",
				);
				await tool("original ".repeat(8_000));
				await run("establish the tool catalog");
				await root.commit(async (tx) => {
					for (let index = 0; index < 256; index++) {
						await tx.appendEntry(root.id, { kind: "test.display" });
					}
				}, context);
				const { measured } = await run(large);
				assert.equal(await usage(1), measured);
				await tool("temporary ".repeat(9_000));
				const input = "try a temporary catalog";
				const suffix: DurableMessage[] = [user(input)];
				if (outcome === "failed turn") {
					await fail(input);
				} else {
					const newer = await run(input);
					assert.notEqual(newer.measured, measured);
					suffix.push(newer.message);
				}
				await tool("original ".repeat(8_000));
				await fail("restore the original catalog");
				suffix.push(user("restore the original catalog"));
				const total = measured + estimate(suffix);
				assert.equal(await usage(2), total);
			});
		}
	});

	await test("Durable occupancy prices only the current Mistral catalog without a matching receipt", async (t) => {
		for (const first of ["failed turn", "successful turn"] as const) {
			await t.test(first, async (scenario) => {
				const obsolete = await fixture(scenario, "mistral", "mistral-conversations");
				const control = await fixture(scenario, "mistral", "mistral-conversations");
				const current = "current catalog ".repeat(6_000);
				await obsolete.tool("obsolete catalog ".repeat(5_000));
				await control.tool(current);
				for (const session of [obsolete, control]) {
					if (first === "failed turn") {
						await session.fail("first input");
					} else {
						await session.run("first input");
					}
				}
				await obsolete.tool(current);
				await obsolete.fail("second input");
				await control.fail("second input");
				assert.equal(await obsolete.usage(), await control.replay());
			});
		}
	});

	await test("Durable occupancy reconciles tools carried by a foreign provider summary", async (t) => {
		const { root, run, fail, tool, usage, estimate } = await fixture(
			t,
			"mistral",
			"mistral-conversations",
		);
		const keptMessage = user("retained turn");
		const definition = (description: string) => ({
			name: "mutate",
			description,
			parameters: { type: "object", properties: {} },
		});
		const original = "active catalog ".repeat(6000);
		const lead = { role: "system", content: "Instructions", timestamp: 1 } as const;
		await root.commit(async (tx) => {
			const kept = await tx.appendEntry(root.id, { kind: "pi.user", model: [keptMessage] });
			await tx.appendEntry(root.id, {
				kind: CompactionEntry.kind,
				head: kept.id,
				data: {
					reason: "manual",
					providerSummary: [
						{
							type: "providerSummary",
							provider: "anthropic",
							mode: "prefix",
							boundaryEntry: kept.id,
							leadingDeclarations: [
								{ ...lead, toolsAdded: [definition(large)] },
								{
									...lead,
									content: "",
									toolsAdded: [definition(original)],
									toolsRemoved: [{ name: "mutate" }],
								},
							],
							payload: {
								provider: "anthropic",
								api: "anthropic-messages",
								model: "claude",
								scope: "prefix",
								block: {
									type: "compaction",
									content: "Opaque to the active provider",
								},
							},
						},
					],
				},
			});
		}, context);
		assert.equal(
			await usage(),
			estimate([
				{ ...lead, toolsAdded: [definition(original)] },
				...summaryNotice((await root.context(context)).messages),
				keptMessage,
			]),
		);
		await tool(original);
		const { measured } = await run("first measured turn");
		await tool("temporary catalog ".repeat(7000));
		const second = await run("second measured turn");
		await tool(original);
		await fail("restored");
		assert.equal(
			await usage(),
			measured + estimate([user("second measured turn"), second.message, user("restored")]),
		);
	});

	for (const [mode, provider, api, block] of [
		[
			"prefix",
			"anthropic",
			"anthropic-messages",
			{ type: "compaction", content: "Retained conversation fact" },
		],
		[
			"window",
			"openai",
			"openai-responses",
			{ type: "compaction", encrypted_content: "opaque" },
		],
	] as const) {
		for (const matching of [true, false]) {
			await test(`Durable prices ${mode} summary replay for a ${matching ? "matching" : "foreign"} writer`, async (t) => {
				const { root, run, usage, replay, estimate } = await fixture(
					t,
					matching ? provider : "mistral",
					matching ? api : "mistral-conversations",
				);
				const lead = { role: "system", content: "Instructions", timestamp: 1 } as const;
				const retained = user("retained input");
				await root.commit(async (tx) => {
					const kept = await tx.appendEntry(root.id, {
						kind: "pi.user",
						model: [retained],
					});
					await tx.appendEntry(root.id, {
						kind: CompactionEntry.kind,
						head: kept.id,
						data: {
							reason: "manual",
							providerSummary: [
								{
									type: "providerSummary",
									provider: mode === "prefix" ? provider : api,
									mode,
									boundaryEntry: kept.id,
									leadingDeclarations: [lead],
									payload: {
										provider,
										api,
										model: "faux-1",
										scope: mode,
										outputTokens: 500,
										block,
									},
								},
							],
						},
					});
				}, context);
				const notice = matching
					? []
					: summaryNotice((await root.context(context)).messages);
				const expected =
					matching && hasStandIn ? await replay() : estimate([lead, ...notice, retained]);
				assert.equal(await usage(), expected);
				const { measured } = await run("a new measured turn");
				assert.ok(measured > 0);
				assert.equal(await usage(), measured);
			});
		}
	}
}
