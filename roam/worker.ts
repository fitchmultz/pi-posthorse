import { contribute, defineFacet, until, withTicks } from "@earendil-works/pi-roam/v1";
import {
	conversationId,
	drawnInput,
	inputAuthor,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import * as piRoamWorker from "@earendil-works/pi-roam/v1/worker";
import {
	againWhen,
	HarnessPlugins,
	HarnessSettings,
	type OpenHarness,
	SessionHarness,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ESTIMATED_IMAGE_CHARS, isRecord } from "../src/core-contracts.ts";
import { createPosthorseDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { hostContextPrimitives, supportsAutoProviderSummary } from "../src/durable/host.ts";
import { createDurableNoteDocs } from "../src/durable/notes.ts";
import { createPosthorseSoftReminder } from "../src/durable/reminder.ts";
import type {
	NoteBodyState,
	NotesIndexState,
	PosthorseDurableNoteDocs,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
} from "../src/durable/types.ts";
import { createDefaultPeerCapabilities } from "../src/peer-contract.ts";
import { PosthorseNotes } from "./contract.ts";
import {
	type CompactionValue,
	mergeCompactionSettings,
	PosthorseFileSettings,
	PosthorseSettingsKind,
	type PosthorseSettingsState,
	SETTINGS_FIELDS,
} from "./own.ts";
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
type SharedCompaction = Omit<CompactionValue, "providerSummary" | "softReminder">;

function sameSoftReminder(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true;
	}
	if (!isRecord(a) || !isRecord(b)) {
		return false;
	}
	const aBand = isRecord(a.band) ? a.band : undefined;
	const bBand = isRecord(b.band) ? b.band : undefined;
	return (
		a.threshold === b.threshold &&
		a.hook === b.hook &&
		aBand?.maxTokens === bBand?.maxTokens &&
		aBand?.fraction === bBand?.fraction
	);
}

const COMPACTION_SCALAR_KEYS = [
	"enabled",
	"reserveTokens",
	"keepRecentTokens",
	"backgroundTokens",
	"providerSummary",
] as const;

/**
 * Compare Posthorse's contributed compaction fields structurally: hosts that compose
 * `HarnessSettings.compaction` by subfields return a fresh object instead of keeping identity.
 */
export function compactionApplied(actual: unknown, expected: unknown): boolean {
	if (actual === expected) {
		return true;
	}
	const actualObj = isRecord(actual) ? actual : undefined;
	const expectedObj = isRecord(expected) ? expected : undefined;
	for (const key of COMPACTION_SCALAR_KEYS) {
		if (actualObj?.[key] !== expectedObj?.[key]) {
			return false;
		}
	}
	return sameSoftReminder(actualObj?.softReminder, expectedObj?.softReminder);
}

function harnessSettings({ providerSummary, softReminder, ...base }: CompactionValue) {
	if (!("providerSummary" in piRoamWorker.DEFAULT_COMPACTION_POLICY)) {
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

export function createRoamPosthorse(worker: typeof piRoamWorker): {
	readonly createExtension: (
		compaction?: PosthorseDurableOptions["compaction"],
	) => PosthorseExtension;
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
	return {
		docs: createDurableNoteDocs(primitives),
		createExtension: (compaction) =>
			createPosthorseDurableExtensionWithPrimitives(primitives, {
				extensionName: "posthorse",
				peer: createDefaultPeerCapabilities("roam"),
				roamInputHelpers: { inputAuthor, drawnInput, saidParts },
				...(compaction === undefined ? {} : { compaction }),
			}),
	};
}

export default defineFacet((host) => {
	const { createExtension, docs } = createRoamPosthorse(piRoamWorker);
	// Install the tools and hooks immediately, even while the server config is connecting.
	contribute(host, posthorse.id("worker"), (part) => {
		const settings = part.registry(HarnessSettings);
		part.contribute(HarnessPlugins, [createExtension(() => settings.value.compaction)]);
	});
	contribute(host, posthorse.id("policy"), (part) => {
		const fileConfig = part.get(PosthorseFileSettings, {});
		let fileFallback: CompactionValue = {};
		let thingSettings: PosthorseSettingsState | undefined;
		let targetVersion = 0;
		// The hook is a worker-local function, not part of the JSON sent over Chord.
		const initial = harnessSettings(mergeCompactionSettings(fileFallback, thingSettings));
		const wanted = part.writable<{
			readonly version: number;
			readonly settings: { readonly compaction?: SharedCompaction };
		}>({ version: 0, settings: initial });
		const contribution = part.writable<{ readonly compaction?: SharedCompaction }>(initial);
		const published = part.writable(0);
		part.contribute(HarnessSettings, contribution);
		const settings = part.registry(HarnessSettings);

		const enqueue = (): number => {
			targetVersion += 1;
			wanted.set({
				version: targetVersion,
				settings: harnessSettings(mergeCompactionSettings(fileFallback, thingSettings)),
			});
			return targetVersion;
		};

		part.on(wanted, ({ value }) => {
			contribution.set(value.settings);
			published.set(value.version);
		});
		part.on(fileConfig.compaction, ({ value }) => {
			fileFallback = value;
			enqueue();
		});

		thingHarness(part, PosthorseSettingsKind, (held) => {
			const nearest = held.findLast(({ granted }) => granted.has("read"));
			const read = nearest === undefined ? undefined : withTicks(nearest.ref, "read");
			thingSettings =
				read === undefined
					? undefined
					: {
							enabled: read.enabled.value,
							reserveTokens: read.reserveTokens.value,
							keepRecentTokens: read.keepRecentTokens.value,
							backgroundTokens: read.backgroundTokens.value,
							providerSummary: read.providerSummary.value,
							softReminderThreshold: read.softReminderThreshold.value,
							softReminderBandMaxTokens: read.softReminderBandMaxTokens.value,
							softReminderBandFraction: read.softReminderBandFraction.value,
						};
			const version = enqueue();
			return {
				ready: async (ctx) => {
					await until(published, (current) => current >= version, ctx);
					await until(
						settings,
						(value) =>
							compactionApplied(value.compaction, contribution.value.compaction),
						ctx,
					);
				},
				again: againWhen<
					string | number | boolean | null,
					string | number | boolean | null
				>(
					read === undefined ? [] : SETTINGS_FIELDS.map((key) => read[key]),
					(value) => value,
				),
			};
		});
	});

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
