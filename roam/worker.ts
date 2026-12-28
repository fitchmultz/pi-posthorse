import { contribute, defineFacet, type Static } from "@earendil-works/pi-roam/v1";
import {
	conversationId,
	drawnInput,
	inputAuthor,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import * as piRoamWorker from "@earendil-works/pi-roam/v1/worker";
import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
	DEFAULT_COMPACTION_POLICY,
	ResetEntry,
	UsageDoc,
	admitBySessionAccess,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	HarnessSettings,
	type OpenHarness,
	SessionHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ESTIMATED_IMAGE_CHARS } from "../src/core-contracts.ts";
import { createPosthorseDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { hostTokenEstimators, supportsAutoProviderSummary } from "../src/durable/host.ts";
import { createDurableNoteDocs } from "../src/durable/notes.ts";
import { createPosthorseSoftReminder } from "../src/durable/reminder.ts";
import type { PosthorseDurablePrimitives } from "../src/durable/types.ts";
import { createDefaultPeerCapabilities } from "../src/peer-contract.ts";
import { PosthorseNotes } from "./contract.ts";
import { type Compaction, PosthorseSettings } from "./own.ts";
import { posthorse } from "./plugin.ts";

// Roam workers cannot import pi-ai. Match Roam's plugins/transcript/conversation-figures.ts
// on the original model messages (before transcript rendering elides mention expansions).
const calculateContextTokens: PosthorseDurablePrimitives["calculateContextTokens"] = (usage) =>
	usage.totalTokens > 0
		? usage.totalTokens
		: usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

function tokens(chars: number): number {
	return Math.ceil(chars / 3.5);
}

function toolTokens(tools: readonly unknown[] | undefined): number {
	return tools === undefined || tools.length === 0 ? 0 : tokens(JSON.stringify(tools).length);
}

const estimateMessageTokens: PosthorseDurablePrimitives["estimateMessageTokens"] = (message) => {
	if (message.role === "system") {
		const content =
			typeof message.content === "string"
				? message.content
				: message.content.map((block) => block.text).join("\n");
		const text = [content, ...Object.values(message.sections ?? {})]
			.filter(Boolean)
			.join("\n\n");
		return (
			tokens(text.length) + toolTokens(message.toolsAdded) + toolTokens(message.toolsRemoved)
		);
	}
	if (typeof message.content === "string") {
		return tokens(message.content.length);
	}
	let chars = 0;
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				chars += block.text.length;
				break;
			case "image":
				chars += ESTIMATED_IMAGE_CHARS;
				break;
			case "thinking":
				chars += block.thinking.length;
				break;
			case "toolCall":
				chars += block.name.length + JSON.stringify(block.arguments).length;
				break;
		}
	}
	return tokens(chars);
};

const supportsAuto = supportsAutoProviderSummary(piRoamWorker);
// The installed host's declarations may predate reminders or automatic summary selection.
type SharedCompaction = Omit<Static<typeof Compaction>, "providerSummary" | "softReminder">;

function harnessSettings({ providerSummary, softReminder, ...base }: Static<typeof Compaction>) {
	if (!("providerSummary" in DEFAULT_COMPACTION_POLICY)) {
		// Official Durable supports the token settings, but not provider summaries or reminders.
		return Object.keys(base).length === 0 ? {} : { compaction: base };
	}
	return {
		compaction: {
			...base,
			...(providerSummary === undefined || (providerSummary === "auto" && !supportsAuto)
				? {}
				: { providerSummary }),
			softReminder: createPosthorseSoftReminder(softReminder),
		},
	};
}

export default defineFacet((host) => {
	const primitives = {
		calculateContextTokens,
		...hostTokenEstimators(piRoamWorker, estimateMessageTokens),
		defineExtension,
		defineTool,
		section,
		hook,
		CompactionTask,
		DEFAULT_COMPACTION_POLICY,
		supportsAutoProviderSummary: supportsAuto,
		defineDoc,
		defineDocFamily,
		AgentDoc,
		UsageDoc,
		ResetEntry,
		CompactionEntry,
	};
	// Install the tools and hooks immediately, even while the server config is connecting.
	contribute(host, posthorse.id("worker"), (part) => {
		const settings = part.registry(HarnessSettings);
		const extension = createPosthorseDurableExtensionWithPrimitives(primitives, {
			extensionName: "posthorse",
			peer: createDefaultPeerCapabilities("roam"),
			roamInputHelpers: { inputAuthor, drawnInput, saidParts },
			compaction: () => settings.value.compaction,
		});
		part.contribute(HarnessPlugins, [extension]);
	});
	contribute(host, posthorse.id("policy"), (part) => {
		const config = part.get(PosthorseSettings, {});
		// The hook is a worker-local function, not part of the JSON sent over Chord.
		const contribution = part.writable<{ compaction?: SharedCompaction }>(harnessSettings({}));
		part.on(config.compaction, ({ value }) => contribution.set(harnessSettings(value)));
		part.contribute(HarnessSettings, contribution);
	});

	const docs = createDurableNoteDocs(primitives);
	host.serve(
		PosthorseNotes,
		({ conversation, path }, _principal, _admitted, object) => {
			const harness = object.registry(SessionHarness);
			object.retryOn(harness);
			const id = conversationId(conversation);
			const kind = (path === "" ? docs.index : docs.body).definition.kind;
			const note = object.follow(harness, async (open: OpenHarness, observer, ctx) => {
				if (open.closing) {
					return { value: null, detach: () => undefined };
				}
				const { durable } = open;
				// Subscribe before reading, including when the note doesn't exist yet. Chord queues
				// replacements during attachment, so a concurrent first write cannot be missed.
				const subscription = durable.observeCommits({
					advance({ changes }, context) {
						for (const change of changes) {
							if (
								change.type !== "document" ||
								change.conversationId !== id ||
								change.record.kind !== kind ||
								(change.record.key ?? "") !== path
							) {
								continue;
							}
							const value = change.kind === "retire" ? null : change.value;
							observer.advance(
								{ kind: "value", value, ops: [["r", value]], retired: false },
								context,
							);
						}
					},
					end: (end) => observer.end(open.closing ? { kind: "ended" } : end),
				});
				try {
					const value =
						path === ""
							? await durable.snapshot(docs.index, id, ctx)
							: await durable.snapshot(docs.body, id, path, ctx);
					return { value: value ?? null, detach: () => subscription.detach() };
				} catch (error) {
					subscription.detach();
					throw error;
				}
			});
			return { note: () => note };
		},
		{ admit: admitBySessionAccess(PosthorseNotes) },
	);
});
