import { defineFacet, type Registry } from "@earendil-works/pi-roam/v1";
import {
	conversationId,
	drawnInput,
	inputAuthor,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import * as piRoamWorker from "@earendil-works/pi-roam/v1/worker";
import * as piRoamWorkerHarness from "@earendil-works/pi-roam/v1/worker/harness";
import {
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ESTIMATED_IMAGE_CHARS, isRecord } from "../src/core-contracts.ts";
import { createPosthorseDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { hostContextPrimitives } from "../src/durable/host.ts";
import { createDurableNoteDocs } from "../src/durable/notes.ts";
import { createPosthorseSoftReminder } from "../src/durable/reminder.ts";
import type {
	NoteBodyState,
	NotesIndexState,
	PosthorseDurableNoteDocs,
	PosthorseDurablePrimitives,
	PosthorseExtension,
} from "../src/durable/types.ts";
import { createDefaultPeerCapabilities } from "../src/peer-contract.ts";
import { PosthorseNotes } from "./contract.ts";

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

type ReminderSettings = {
	compaction: { softReminder: ReturnType<typeof createPosthorseSoftReminder> };
};

function isHarnessSettings(value: unknown): value is Registry<ReminderSettings, unknown> {
	return (
		isRecord(value) &&
		value.kind === "registry" &&
		value.name === "pi.harness.settings" &&
		typeof value.version === "number"
	);
}

export function createRoamPosthorse(worker: typeof piRoamWorker): {
	readonly extension: PosthorseExtension;
	readonly docs: PosthorseDurableNoteDocs;
} {
	const primitives = {
		calculateContextTokens,
		...hostContextPrimitives(worker, estimateMessageTokens),
		defineExtension: worker.defineExtension,
		defineTool: worker.defineTool,
		section: worker.section,
		hook: worker.hook,
		CompactionTask: worker.CompactionTask,
		DEFAULT_COMPACTION_POLICY: worker.DEFAULT_COMPACTION_POLICY,
		defineDoc: worker.defineDoc,
		defineDocFamily: worker.defineDocFamily,
		AgentDoc: worker.AgentDoc,
		UsageDoc: worker.UsageDoc,
		ResetEntry: worker.ResetEntry,
		CompactionEntry: worker.CompactionEntry,
	};
	const extension = createPosthorseDurableExtensionWithPrimitives(primitives, {
		extensionName: "posthorse",
		peer: createDefaultPeerCapabilities("roam"),
		roamInputHelpers: { inputAuthor, drawnInput, saidParts },
	});
	return { extension, docs: createDurableNoteDocs(primitives) };
}

export default defineFacet((host, self) => {
	const { extension, docs } = createRoamPosthorse(piRoamWorker);
	self.contribute(HarnessPlugins, [extension]);
	if (Reflect.get(piRoamWorker.DEFAULT_COMPACTION_POLICY, "providerSummary") !== undefined) {
		const settings: unknown = Reflect.get(piRoamWorkerHarness, "HarnessSettings");
		if (isHarnessSettings(settings)) {
			self.contribute(settings, {
				compaction: { softReminder: createPosthorseSoftReminder() },
			});
		}
	}

	host.serve(
		PosthorseNotes,
		({ conversation, path }, _principal, _admitted, object) => {
			const harness = object.registry(SessionHarness);
			object.retryOn(harness);
			const id = conversationId(conversation);
			const kind = (path === "" ? docs.index : docs.body).definition.kind;
			type NoteState = NoteBodyState | NotesIndexState | { readonly closing: true } | null;
			const note = object.follow<OpenHarness, NoteState>(
				harness,
				async (open: OpenHarness, observer, ctx) => {
					if (open.closing) {
						return { value: { closing: true }, detach: () => undefined };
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
				},
			);
			return { note: () => note };
		},
		{ admit: piRoamWorker.admitBySessionAccess(PosthorseNotes) },
	);
});
