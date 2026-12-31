import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextEdit, EntryDraft, Tx } from "@earendil-works/pi-durable";
import { activeContextUsage } from "../../src/durable/core.ts";
import { forEstimate, hostContextPrimitives } from "../../src/durable/host.ts";
import { hostSummaryEstimate } from "../../src/durable/provider-summary-estimate.ts";
import type { DurableMessage } from "../../src/durable/types.ts";
import { hostUsageMatcher } from "../../src/durable/usage-anchors.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable context usage", (t) => t.skip(peerSkipReason));
} else {
	const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
	const ai = await import("@earendil-works/pi-ai");
	const { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } = ai;
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const piModels = await import("@earendil-works/pi-ai/models");
	const modelOperations = await import("@earendil-works/pi-ai/utils/model-operations");
	const transcript = await import("@earendil-works/pi-ai/utils/transcript");
	const durable = await import("@earendil-works/pi-durable");
	const { CompactionEntry, createRegistry, defineExtension, defineTool, Harness, MemoryStorage } =
		durable;
	const usageMatcher = hostUsageMatcher(durable);
	const host = hostContextPrimitives(durable, estimateMessageTokens, transcript, piModels);
	const { providerSummaryScope } = hostContextPrimitives(modelOperations, estimateMessageTokens);
	const estimators = {
		...host,
		...usageMatcher,
		...hostSummaryEstimate(
			durable,
			transcript.normalizeContext,
			(host.providerSummaryScope ?? providerSummaryScope) !== undefined,
		),
	};
	const standIn: unknown = Reflect.get(ai, "getProviderSummaryStandIn");

	function isStandInBuilder(
		value: unknown,
	): value is (messages: readonly DurableMessage[]) => unknown {
		return typeof value === "function";
	}

	const large = "large input ".repeat(12_000);

	function user(content: string) {
		return { role: "user", content, timestamp: 1 } as const;
	}

	function summaryNotice(messages: readonly DurableMessage[]) {
		if (!isStandInBuilder(standIn)) {
			return [];
		}
		const notice: unknown = standIn(messages);
		assert.ok(typeof notice === "object" && notice !== null && "content" in notice);
		assert.ok(typeof notice.content === "string");
		return [user(notice.content)];
	}

	async function fixture(t: TestContext, provider = "faux", api?: string) {
		const faux = fauxProvider({
			provider,
			...(api === undefined ? {} : { api }),
			models: [
				{ id: "faux-1", contextWindow: 272_000 },
				{ id: "faux-2", contextWindow: 272_000 },
			],
		});
		const models = createModels();
		models.setProvider(faux.provider);
		const model = models.getModel(provider, "faux-1");
		assert.ok(model);
		const estimateOptions = { model };
		const registry = createRegistry();
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models, registry, settings: { compaction: { enabled: false } } },
			context,
		);
		t.after(() => harness.close(context));
		const root = await harness.root(context, {
			agent: { model: { provider, modelId: "faux-1" } },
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
		let catalog: ReturnType<typeof defineExtension> | undefined;
		return {
			model,
			root,
			write,
			edit: (edit: ContextEdit) => write({ kind: "test.context-edit", edits: [edit] }),
			estimate,
			async tool(this: void, description: string) {
				const mutate = defineTool({
					name: "mutate",
					description,
					parameters: { type: "object", properties: {} },
					execute: async () => ({ output: [] }),
				});
				if (catalog !== undefined) {
					registry.uninstall(catalog);
				}
				catalog = defineExtension({ name: "catalog", tools: [mutate] });
				registry.install(catalog);
				await root.configure({ tools: [mutate] }, context);
			},
			async fail(this: void, content: string) {
				faux.setResponses([fauxAssistantMessage("", { stopReason: "error" })]);
				const submission = await root.submit({ type: "input", content }, context);
				assert.equal((await submission.wait(context)).status, "unanswered");
			},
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
				const active = (await root.agent(context)).model;
				assert.ok(active);
				const target = models.getModel(active.provider, active.modelId);
				assert.ok(target);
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
						target,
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

	await test("Legacy host bindings preserve native inline tool updates", () => {
		const models = createModels();
		for (const api of ["google-interactions", "openai-completions"] as const) {
			models.setProvider(
				fauxProvider({ provider: api, api, models: [{ id: "model" }] }).provider,
			);
		}
		const google = models.getModel("google-interactions", "model");
		const completions = models.getModel("openai-completions", "model");
		assert.ok(google && completions);
		const legacy = hostContextPrimitives({}, estimateMessageTokens, transcript);
		assert.ok(legacy.contextToolBudget?.(google));
		assert.ok(legacy.contextToolBudget?.(completions));
		const olderStandalone = hostContextPrimitives({}, estimateMessageTokens, transcript, {
			getMidConvoToolSupport: () => "changes",
		});
		const olderWorker = hostContextPrimitives(
			{ getMidConvoToolSupport: () => "changes" },
			estimateMessageTokens,
			transcript,
		);
		assert.equal(olderStandalone.contextToolBudget?.(google), undefined);
		assert.equal(olderWorker.contextToolBudget?.(google), undefined);
		const replacementFlag = {
			...completions,
			compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
		};
		assert.ok(legacy.contextToolBudget?.(replacementFlag));
		assert.equal(olderStandalone.contextToolBudget?.(replacementFlag), undefined);
	});

	await test("Legacy Anthropic projects current tools unless the request has an inline anchor", () => {
		const api = "anthropic-messages";
		const models = createModels();
		models.setProvider(
			fauxProvider({ provider: api, api, models: [{ id: "model" }] }).provider,
		);
		const model = models.getModel(api, "model");
		assert.ok(model);
		const legacy = hostContextPrimitives({}, estimateMessageTokens, transcript);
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
		assert.equal(budget(anchored, undefined, () => false).messages, anchored);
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
		assert.equal(budget(matching, undefined, () => false).messages, matching);
	});

	await test("Legacy addition-only hosts reprice catalog replacements and keep inline loads", async (t) => {
		const models = createModels();
		const api = "openai-completions";
		models.setProvider(
			fauxProvider({ provider: api, api, models: [{ id: "model" }] }).provider,
		);
		const model = models.getModel(api, "model");
		assert.ok(model);
		const legacy = hostContextPrimitives({}, estimateMessageTokens, transcript);
		const budget = legacy.contextToolBudget?.({
			...model,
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
		const { run } = await fixture(t);
		const { message: answer } = await run("first input");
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
				assert.equal(await usage(), total);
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

	await test("Durable occupancy prices native summary replay for the active writer", async (t) => {
		for (const mode of ["prefix", "window"] as const) {
			for (const matching of [false, true]) {
				await t.test(
					`${mode}, ${matching ? "writer" : "foreign"} without tools`,
					async (scenario) => {
						const writer = mode === "prefix" ? "anthropic" : "openai";
						const api = mode === "prefix" ? "anthropic-messages" : "openai-responses";
						const { root, run, usage, replay, estimate } = await fixture(
							scenario,
							matching ? writer : "mistral",
							matching ? api : "mistral-conversations",
						);
						const lead = {
							role: "system",
							content: "Instructions",
							timestamp: 1,
						} as const;
						const keptMessage = user("retained input");
						await root.commit(async (tx) => {
							const kept = await tx.appendEntry(root.id, {
								kind: "pi.user",
								model: [keptMessage],
							});
							await tx.appendEntry(root.id, {
								kind: CompactionEntry.kind,
								head: kept.id,
								data: {
									reason: "manual",
									providerSummary: [
										{
											type: "providerSummary",
											provider:
												mode === "prefix"
													? "anthropic"
													: "openai-responses",
											mode,
											boundaryEntry: kept.id,
											leadingDeclarations: [lead],
											payload: {
												provider: writer,
												api,
												model: "faux-1",
												scope: mode,
												outputTokens: 500,
												block:
													mode === "prefix"
														? {
																type: "compaction",
																content:
																	"Retained conversation fact",
															}
														: {
																type: "compaction",
																encrypted_content: "opaque",
															},
											},
										},
									],
								},
							});
						}, context);
						const view = await root.context(context);
						const expected =
							matching && isStandInBuilder(standIn)
								? await replay()
								: estimate([
										lead,
										...(matching ? [] : summaryNotice(view.messages)),
										keptMessage,
									]);
						assert.equal(await usage(), expected);
						const { measured } = await run("a new measured turn");
						assert.ok(measured > 0);
						assert.equal(await usage(), measured);
					},
				);
			}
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
