import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import * as ai from "@earendil-works/pi-ai";
import * as durable from "@earendil-works/pi-durable";
import type { Model, UserMessage } from "@earendil-works/pi-ai";
import type {
	ContextEdit,
	Conversation,
	EntryDraft,
	EntryRecord,
} from "@earendil-works/pi-durable";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import * as piModels from "@earendil-works/pi-ai/models";
import * as modelOperations from "@earendil-works/pi-ai/utils/model-operations";
import * as transcript from "@earendil-works/pi-ai/utils/transcript";
import { activeContextUsage } from "../../src/durable/core.ts";
import { forEstimate, hostContextPrimitives } from "../../src/durable/host.ts";
import { hostSummaryEstimate } from "../../src/durable/provider-summary-estimate.ts";
import type { DurableMessage } from "../../src/durable/types.ts";
import { hostUsageMatcher } from "../../src/durable/usage-anchors.ts";

export { context };

const { createModels, fauxAssistantMessage, fauxProvider } = ai;
const { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } = durable;
export const usageMatcher = hostUsageMatcher(durable);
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

export const hasStandIn = isStandInBuilder(standIn);

export const large = "large input ".repeat(12_000);

export function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

export function summaryNotice(messages: readonly DurableMessage[]): UserMessage[] {
	if (!isStandInBuilder(standIn)) {
		return [];
	}
	const notice: unknown = standIn(messages);
	assert.ok(typeof notice === "object" && notice !== null && "content" in notice);
	assert.ok(typeof notice.content === "string");
	return [user(notice.content)];
}

type UsageFixture = {
	model: Model<string>;
	root: Conversation;
	write: (entry: EntryDraft) => Promise<void>;
	edit: (edit: ContextEdit) => Promise<void>;
	estimate: (projection: readonly DurableMessage[]) => number;
	tool: (description: string) => Promise<void>;
	fail: (content: string) => Promise<void>;
	run: (content: string) => Promise<{
		input: EntryRecord;
		answer: EntryRecord;
		message: ai.AssistantMessage;
		measured: number;
	}>;
	usage: (expectedPages?: number) => Promise<number>;
	replay: () => Promise<number>;
};

export async function fixture(
	t: TestContext,
	provider = "faux",
	api?: string,
): Promise<UsageFixture> {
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
			const active = (await root.agent(context)).model;
			assert.ok(active);
			const target = models.getModel(active.provider, active.modelId);
			assert.ok(target);
			return root.commit(async (tx) => {
				const scan =
					expectedPages === undefined ? undefined : t.mock.method(tx, "scanEntries");
				const used = await activeContextUsage(
					tx,
					root.id,
					{ calculateContextTokens, ...estimators },
					target,
				);
				if (scan !== undefined) {
					assert.equal(scan.mock.callCount(), expectedPages);
				}
				return used;
			}, context);
		},
		async replay(this: void) {
			return estimate((await root.context(context)).messages);
		},
	};
}
