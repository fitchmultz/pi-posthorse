import { defineFacet } from "@earendil-works/pi-roam/v1";
import { drawnInput, inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
	DEFAULT_COMPACTION_POLICY,
	ResetEntry,
	UsageDoc,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { ESTIMATED_IMAGE_CHARS } from "../src/core-contracts.ts";
import { createPosthorseDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import type { PosthorseDurablePrimitives } from "../src/durable/types.ts";
import { createDefaultPeerCapabilities } from "../src/peer-contract.ts";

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

export default defineFacet((_host, self) => {
	const extension = createPosthorseDurableExtensionWithPrimitives(
		{
			calculateContextTokens,
			estimateMessageTokens,
			defineExtension,
			defineTool,
			section,
			hook,
			CompactionTask,
			DEFAULT_COMPACTION_POLICY,
			defineDoc,
			defineDocFamily,
			AgentDoc,
			UsageDoc,
			ResetEntry,
			CompactionEntry,
		},
		{
			extensionName: "posthorse",
			peer: createDefaultPeerCapabilities("roam"),
			roamInputHelpers: { inputAuthor, drawnInput, saidParts },
		},
	);
	self.contribute(HarnessPlugins, [extension]);
});
