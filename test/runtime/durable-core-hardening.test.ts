import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type {
	Agent,
	Conversation,
	EntryId,
	GenerationHooks,
	HookApi,
	PromptInput,
	Tx,
} from "@earendil-works/pi-durable";
import {
	AUTO_HANDOFF_PREFIX,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
} from "../../src/core-contracts.ts";
import { activeContextUsage } from "../../src/durable/core.ts";
import {
	durableBudget,
	hostCompactionPolicy,
	hostContextPrimitives,
	resolveAgentCompaction,
	resolveContextWindow,
} from "../../src/durable/host.ts";
import type {
	BeforeRequestMessage,
	ManualRolloverClaim,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
} from "../../src/durable/types.ts";
import { createDurableNoteDocs } from "../../src/durable/notes.ts";
import { hostSoftReminderConfigured } from "../../src/durable/reminder.ts";
import { messageText } from "../../src/durable/tool-support.ts";
import {
	createDefaultPeerCapabilities,
	negotiatePosthorseComposition,
} from "../../src/peer-contract.ts";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable core hardening", (t) => t.skip(peerSkipReason));
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } =
		await import("@earendil-works/pi-ai");
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const {
		AgentDoc,
		CompactionTask,
		DEFAULT_COMPACTION_POLICY,
		GenerationTask,
		Harness,
		MemoryStorage,
		ProviderDoc,
		createRegistry,
		defineDoc,
		defineDocFamily,
		defineExtension,
		defineTool,
		hook,
		section,
	} = await import("@earendil-works/pi-durable");
	const {
		createPosthorseDurableExtensionWithPrimitives,
		createPosthorseSoftReminder,
		POSTHORSE_REMINDER_ENTRY_KIND,
		POSTHORSE_SOFT_REMINDER_TEXT,
	} = await import("../../src/durable/index.ts");

	const ctx = BACKGROUND_CONTEXT;
	const primitives = {
		calculateContextTokens,
		estimateMessageTokens,
		defineExtension,
		defineTool,
		section,
		hook,
		CompactionTask,
		GenerationTask,
		defineDoc,
		defineDocFamily,
		AgentDoc,
		ProviderDoc,
	} satisfies PosthorseDurablePrimitives;
	const reminder = createPosthorseSoftReminder();
	const policy = {
		enabled: true,
		reserveTokens: 2_000,
		providerSummary: "off",
		softReminder: reminder,
	} as const;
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

	function hasBeforeRequest(
		handlers: object,
	): handlers is Pick<GenerationHooks, "beforeRequest"> {
		return "beforeRequest" in handlers && typeof handlers.beforeRequest === "function";
	}

	function annotatedApi(api: HookApi, overrides: Partial<HookApi> = {}): HookApi {
		const pinned = { ...api, ...overrides, policy };
		return pinned;
	}

	async function fixture(
		t: TestContext,
		host: PosthorseDurablePrimitives = primitives,
		options: PosthorseDurableOptions = {},
	) {
		const faux = fauxProvider({
			provider: "faux",
			models: [{ id: "faux-1", contextWindow: 16_000 }],
		});
		const models = createModels();
		models.setProvider(faux.provider);
		const extension = createPosthorseDurableExtensionWithPrimitives(host, {
			models,
			...options,
		});
		const handler = extension.hooks?.find(
			({ task }) => task === GenerationTask.definition.name,
		);
		assert.ok(handler !== undefined && hasBeforeRequest(handler.handlers));
		const handlers = handler.handlers;
		let check: ((api: HookApi) => Promise<void>) | undefined;
		const outcomes: PromiseSettledResult<void>[] = [];
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "fixture",
				tools: extension.tools ?? [],
				hooks: [
					hook(GenerationTask, {
						async beforeRequest(_request, api) {
							if (check !== undefined) {
								const task = check;
								check = undefined;
								const [result] = await Promise.allSettled([
									task(annotatedApi(api)),
								]);
								outcomes.push(result);
							}
						},
					}),
				],
			}),
		);
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models, registry, settings: { compaction: { enabled: false } } },
			ctx,
		);
		t.after(() => harness.close(ctx));
		const root = await harness.root(ctx);
		await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
		return {
			faux,
			root,
			request: (messages: readonly BeforeRequestMessage[], api: HookApi) =>
				handlers.beforeRequest({ messages }, api, ctx),
			probe: async (task: (api: HookApi) => Promise<void>) => {
				check = task;
				faux.setResponses([fauxAssistantMessage("ok")]);
				await (await root.submit({ type: "input", content: "probe" }, ctx)).wait(ctx);
				const result = outcomes.pop();
				assert.ok(result, "probe generation did not reach beforeRequest");
				if (result.status === "rejected") {
					const reason: unknown = result.reason;
					throw reason instanceof Error
						? reason
						: new Error("Probe rejected", { cause: reason });
				}
			},
		};
	}

	function containsRecovery(message: BeforeRequestMessage): boolean {
		return (
			message.role === "user" && messageText(message.content).startsWith(AUTO_HANDOFF_PREFIX)
		);
	}

	function windowSummary(boundaryEntry: EntryId) {
		return {
			reason: "threshold",
			providerSummary: [
				{
					type: "providerSummary",
					mode: "window",
					provider: "openai-responses",
					boundaryEntry,
					leadingDeclarations: [],
					payload: {
						provider: "openai",
						api: "openai-responses",
						model: "faux-1",
						scope: "window",
						timestamp: 500,
						block: { type: "compaction", encrypted_content: "opaque" },
					},
				},
			],
		};
	}

	await test("R2-143: a key-only reminder reaches the first eligible request, once across tool rounds", async (t) => {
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
			for (let round = 0; round < 2; round++) {
				const result = toolResult("r", "received");
				const replacement = toolResult("r", "edited result");
				await root.commit(async (tx) => {
					await tx.appendEntry(root.id, { kind: "pi.assistant", model: [tools] });
					const entry = await tx.appendEntry(root.id, {
						kind: "pi.toolResult",
						model: [result],
					});
					await tx.appendEntry(root.id, {
						kind: "test.edit",
						edits: [{ target: entry.id, action: "replace", messages: [replacement] }],
					});
				}, ctx);
				assert.equal(
					await request([...initialRequest, tools, replacement], api),
					undefined,
				);
			}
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

	await test("R2-144: newer context edits invalidate consumed state and affect projected reminder delivery", async (t) => {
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

	await test("R2-145: reminder configuration and journal keys must match the active budget", async (t) => {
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

	await test("R2-146/R2-151: the host's provider document enables headless negative caching and new heads invalidate it", async (t) => {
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
			let scans = 0;
			let usedHostDoc = false;
			const wrapped = new Proxy(
				annotatedApi(api, {
					entries(...args) {
						scans++;
						return api.entries(...args);
					},
				}),
				{
					get(target, key, receiver) {
						if (key === "snapshot") {
							return (...args: readonly unknown[]) => {
								usedHostDoc ||= args[0] === upgradedDoc;
								const snapshot: unknown = Reflect.apply(
									target.snapshot,
									target,
									args,
								);
								return snapshot;
							};
						}
						const value: unknown = Reflect.get(target, key, receiver);
						return value;
					},
				},
			);
			const messages = [system, standIn, retained, nextUser];
			assert.equal(await request(messages, wrapped), undefined);
			assert.equal(usedHostDoc, true);
			assert.ok(scans >= 3, `initial scan read ${scans} pages`);
			scans = 0;
			assert.equal(await request(messages, wrapped), undefined);
			assert.equal(scans, 1);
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
			assert.equal((await request(messages, wrapped))?.messages.some(containsRecovery), true);
		});
	});

	await test("R2-147/R2-148/R2-149/R2-150: bounded recovery honors head and retained edits without losing tool outcomes", async (t) => {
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
			const bounds: (number | undefined)[] = [];
			const observed = annotatedApi(api, {
				entries(query, ...args) {
					bounds.push(query.maxEntryId);
					return api.entries(query, ...args);
				},
			});
			const complete = await request(
				[system, standIn, first, second, trailing, nextUser],
				observed,
			);
			assert.ok(complete);
			assert.deepEqual(complete.messages[4], trailing);
			assert.ok(complete.messages[5] && containsRecovery(complete.messages[5]));
			assert.match(JSON.stringify(complete.messages[5]), /specific missing file incident/u);
			assert.ok(bounds.includes(head.id - 1));
			const shortened = await request([system, standIn, first, nextUser], observed);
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
			assert.equal(await request([system, standIn, first, nextUser], observed), undefined);
		});
	});

	await test("R2-152: active occupancy pairs tool results and includes a window boundary on the head itself", async (t) => {
		const { root } = await fixture(t);
		const head = await root.commit(async (tx) => {
			const omitted = await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage([fauxToolCall("read", {}, { id: "orphan" })], {
						stopReason: "toolUse",
					}),
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [toolResult("orphan", "must not count")],
			});
			await tx.appendEntry(root.id, {
				kind: "test.edit",
				edits: [{ target: omitted.id, action: "omit" }],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					fauxAssistantMessage([fauxToolCall("read", {}, { id: "kept" })], {
						stopReason: "toolUse",
					}),
				],
			});
			await tx.appendEntry(root.id, {
				kind: "pi.toolResult",
				model: [toolResult("kept", "first"), toolResult("kept", "duplicate")],
			});
			return tx.appendEntry(root.id, {
				kind: "pi.compaction",
				head: omitted.id,
			});
		}, ctx);
		await root.commit(async (tx) => {
			const scan = tx.scanEntries.bind(tx);
			t.mock.method(tx, "scanEntries", async (...args: Parameters<Tx["scanEntries"]>) => {
				const page = await scan(...args);
				const items = [...page.items];
				const index = items.findIndex((entry) => entry.id === head.id);
				const match = items[index];
				if (match !== undefined) {
					items[index] = { ...match, data: windowSummary(match.id) };
				}
				return { ...page, items };
			});
			const estimate = (message: Message) =>
				message.role === "system" &&
				Reflect.get(message, "providerSummaryBoundary") === true
					? 100
					: 1;
			assert.equal(
				await activeContextUsage(
					tx,
					root.id,
					{ calculateContextTokens, estimateMessageTokens: estimate },
					null,
				),
				103,
			);
			assert.equal(
				await activeContextUsage(tx, root.id, {
					calculateContextTokens,
					estimateMessageTokens: estimate,
					calculateReplayContextTokens: (messages) =>
						messages.reduce((total, message) => total + estimate(message), 0),
				}),
				103,
			);
		}, ctx);
	});

	await test("R2-153: an unresolved model never charges foreign provider usage or replay signatures", async (t) => {
		const { root } = await fixture(t);
		await root.commit(async (tx) => {
			const assistant = fauxAssistantMessage(
				[{ type: "thinking", thinking: "plan", thinkingSignature: "foreign" }],
				{ stopReason: "stop" },
			);
			await tx.appendEntry(root.id, {
				kind: "pi.assistant",
				model: [
					{
						...assistant,
						usage: { ...assistant.usage, input: 40_000, totalTokens: 40_000 },
					},
				],
			});
		}, ctx);
		await root.commit(async (tx) => {
			const estimate = {
				calculateContextTokens,
				estimateMessageTokens: () => 17,
				calculateReplayContextTokens: () => assert.fail("foreign replay must not run"),
			};
			assert.equal(await activeContextUsage(tx, root.id, estimate, null), 17);
		}, ctx);
	});

	await test("R2-153: the budget tool reports occupancy even when capacity is unresolved", async (t) => {
		const { faux, root } = await fixture(t, primitives, { models: createModels() });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("get_context_remaining", {}, { id: "budget" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		await (
			await root.submit({ type: "input", content: "estimate active context" }, ctx)
		).wait(ctx);
		const { items } = await root.entries({ order: "descending" }, 50, undefined, ctx);
		const response = items
			.flatMap((entry) => entry.model ?? [])
			.find((message) => message.role === "toolResult" && message.toolCallId === "budget");
		assert.ok(response?.role === "toolResult");
		const text = messageText(response.content);
		assert.match(text, /Context capacity: unknown/u);
		assert.match(text, /Active context usage: [1-9][\d,]* tokens/u);
		assert.match(text, /Remaining tokens: unknown/u);
	});

	await test("R2-153: unknown assistant blocks survive the content-only replay estimate", async (t) => {
		const { root } = await fixture(t);
		const assistant = fauxAssistantMessage("opaque host block");
		const block = assistant.content[0];
		assert.ok(block);
		Reflect.set(block, "type", "future_host_block");
		const entry = await root.commit(
			(tx) => tx.appendEntry(root.id, { kind: "pi.assistant" }),
			ctx,
		);
		await root.commit(async (tx) => {
			t.mock.method(tx, "scanEntries", async () => ({
				items: [
					{
						...entry,
						model: [
							{
								...assistant,
								usage: { ...assistant.usage, input: 100, totalTokens: 100 },
							},
						],
					},
				],
			}));
			const used = await activeContextUsage(tx, root.id, {
				calculateContextTokens: () => 100,
				estimateMessageTokens,
				calculateReplayContextTokens(messages) {
					const [anchor] = messages;
					assert.ok(anchor?.role === "assistant");
					assert.deepEqual(anchor.content, [block]);
					return 20;
				},
			});
			assert.equal(used, 100);
		}, ctx);
	});

	function tool(name: string) {
		return defineTool({
			name,
			description: name,
			parameters: { type: "object" },
			replay: "safe",
			execute: async () => ({ output: [] }),
		});
	}

	async function prompt(
		conversation: Conversation,
		tools: Partial<Agent> = {},
	): Promise<PromptInput> {
		const agent = {
			...(await conversation.agent(ctx)),
			tools: [],
			callable: [],
			deferred: [],
			extensions: [],
			sections: [],
			policy: { ...DEFAULT_COMPACTION_POLICY, ...policy },
			...tools,
		};
		const input: PromptInput & { readonly policy: typeof agent.policy } = {
			conversationId: conversation.id,
			agent,
			policy: agent.policy,
			shown: {},
			env: undefined,
			read: {
				snapshot: () => {
					throw new Error("AgentDoc unavailable");
				},
				snapshotAsOf: () => {
					throw new Error("unused historical read");
				},
			},
		};
		return input;
	}

	await test("R2-155: guidance respects delegation, compaction-off mode, and optional snapshot failures", async (t) => {
		const { root } = await fixture(t);
		const off = createPosthorseDurableExtensionWithPrimitives(primitives, {
			peer: createDefaultPeerCapabilities("coding-agent-tool-host"),
			models: () => assert.fail("compaction is off"),
			compaction: () => assert.fail("compaction is off"),
		});
		assert.match(
			(await off.sections?.[0]?.render(
				await prompt(root, { tools: [tool("notes")] }),
				ctx,
			)) ?? "",
			/Task notes/u,
		);
		const defaults = createDefaultPeerCapabilities("roam");
		const peer = {
			...defaults,
			history: { owner: "host", toolNames: ["history"] },
			contextBudget: { contextWindow: 16_000 },
		} as const;
		const ext = createPosthorseDurableExtensionWithPrimitives(primitives, {
			peer,
			compaction: { reserveTokens: 2_000, softReminder: reminder },
		});
		const render = ext.sections?.[0];
		assert.ok(render);
		for (const [input, expected] of [
			[
				await prompt(root, {
					tools: [tool("notes"), tool("history"), tool("tool_search")],
					deferred: [tool("handoff")],
				}),
				"handoff (deferred)",
			],
			[
				await prompt(root, {
					tools: [tool("notes"), tool("history"), tool("codemode")],
					callable: [tool("handoff")],
				}),
				"handoff (callable via tool scripts)",
			],
		] as const) {
			const text: unknown = await render.render(input, ctx);
			assert.ok(typeof text === "string");
			assert.ok(text.includes(`${expected} is only when the person asks`), text);
			assert.match(text, /Task notes/u);
			assert.doesNotMatch(text, /History:|One routine task-note update reminder/u);
		}
	});

	await test("R2-156/R2-157/R2-158: fallback policies and live model capacities take effect", async (t) => {
		const { root } = await fixture(t);
		const legacy = { enabled: true, reserveTokens: 2_000, softReminder: reminder };
		assert.deepEqual(hostCompactionPolicy({ policy: legacy }), {
			...legacy,
			providerSummary: "off",
		});
		assert.equal(hostCompactionPolicy({ policy: { ...legacy, reserveTokens: -1 } }), undefined);
		assert.equal(
			durableBudget({ enabled: true, reserveTokens: Number.NaN }, 8_000).state,
			"unknown",
		);
		assert.equal(
			durableBudget({ enabled: true, reserveTokens: undefined }, 8_000).state,
			"unsupported",
		);
		const peer = {
			...createDefaultPeerCapabilities("durable"),
			contextBudget: { contextWindow: 200_000 },
		};
		assert.equal(resolveContextWindow(peer, { contextWindow: 8_000 }), 8_000);
		assert.equal(resolveContextWindow(peer, undefined), 200_000);
		const model = { provider: "faux", modelId: "faux-1" };
		const harnessOptions = {
			...legacy,
			modelOverrides: { "faux/faux-1": { providerSummary: "window" as const } },
		};
		const { agent } = await prompt(root, { model });
		Reflect.deleteProperty(agent, "policy");
		const resolved = resolveAgentCompaction(
			{},
			agent,
			peer,
			negotiatePosthorseComposition(peer),
			harnessOptions,
			true,
		);
		assert.deepEqual(resolved, { ...legacy, providerSummary: "window" });
		const host = {
			estimateMessageTokens() {
				return 17;
			},
			estimateContentTokens() {
				return 34;
			},
			calculateContextTokens() {
				return 51;
			},
			getProviderSummaryScope() {
				return "window" as const;
			},
		};
		const probe = hostContextPrimitives(host, estimateMessageTokens);
		assert.equal(probe.estimateMessageTokens(nextUser), 17);
		assert.equal(probe.estimateContentTokens?.(nextUser), 34);
		assert.equal(probe.calculateReplayContextTokens?.([nextUser]), 51);
		assert.equal(
			probe.providerSummaryScope?.(fauxProvider({ models: [{ id: "faux-1" }] }).getModel()),
			"window",
		);
		const claim: ManualRolloverClaim = (compaction) => compaction.reason === "manual";
		assert.equal(
			createPosthorseDurableExtensionWithPrimitives(primitives, {
				claimManualRollover: claim,
			}).name,
			"posthorse",
		);
	});

	await test("R2-159: an unreadable notes index cannot poison the companion recovery cache", async (t) => {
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
