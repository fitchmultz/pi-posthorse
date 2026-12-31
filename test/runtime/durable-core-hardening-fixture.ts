import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import {
	AgentDoc,
	CompactionTask,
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
	type Conversation,
	type GenerationHooks,
	type HookApi,
} from "@earendil-works/pi-durable";
import {
	createPosthorseDurableExtensionWithPrimitives,
	createPosthorseSoftReminder,
} from "../../src/durable/index.ts";
import type {
	BeforeRequestMessage,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
} from "../../src/durable/types.ts";

export { ctx };
export const primitives = {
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
export const reminder = createPosthorseSoftReminder();
export const policy = {
	enabled: true,
	reserveTokens: 2_000,
	providerSummary: "off",
	softReminder: reminder,
} as const;
function hasBeforeRequest(handlers: object): handlers is Pick<GenerationHooks, "beforeRequest"> {
	return "beforeRequest" in handlers && typeof handlers.beforeRequest === "function";
}

type CoreFixture = {
	faux: ReturnType<typeof fauxProvider>;
	root: Conversation;
	storage: MemoryStorage;
	request: (
		messages: readonly BeforeRequestMessage[],
		api: HookApi,
	) => ReturnType<GenerationHooks["beforeRequest"]>;
	probe: (task: (api: HookApi) => Promise<void>) => Promise<void>;
};

export async function fixture(
	t: TestContext,
	host: PosthorseDurablePrimitives = primitives,
	options: PosthorseDurableOptions = {},
): Promise<CoreFixture> {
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
	const handler = extension.hooks?.find(({ task }) => task === GenerationTask.definition.name);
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
							const pinned = { ...api, policy };
							const [result] = await Promise.allSettled([task(pinned)]);
							outcomes.push(result);
						}
					},
				}),
			],
		}),
	);
	const storage = new MemoryStorage();
	const harness = await Harness.open(
		storage,
		{ models, registry, settings: { compaction: { enabled: false } } },
		ctx,
	);
	t.after(() => harness.close(ctx));
	const root = await harness.root(ctx);
	await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
	return {
		faux,
		root,
		storage,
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
