import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Immutable } from "./core-contracts.ts";

const RESPONSES_APIS = new Set([
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

type Assistant = Immutable<AssistantMessage>;

/** Remove thinking signatures bound to the previous provider context, preserving visible reasoning. */
export function stripResponsesThinkingSignatures(message: Assistant): Assistant {
	if (!RESPONSES_APIS.has(message.api)) {
		return message;
	}
	let content: Assistant["content"][number][] | undefined;
	for (const [index, block] of message.content.entries()) {
		if (block.type !== "thinking" || block.thinkingSignature === undefined) {
			content?.push(block);
			continue;
		}
		content ??= message.content.slice(0, index);
		if (block.thinking !== "") {
			content.push({
				type: "thinking",
				thinking: block.thinking,
				...(block.redacted === undefined ? {} : { redacted: block.redacted }),
			});
		}
	}
	return content === undefined ? message : { ...message, content };
}
