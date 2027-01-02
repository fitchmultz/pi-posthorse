import {
	BACKGROUND_CONTEXT,
	type Context,
	contribute,
	defineFacet,
	invalid,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	conversationId,
	drawnInput,
	inputAuthor,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import * as piRoamWorker from "@earendil-works/pi-roam/v1/worker";
import { type Conversation, LiveDoc } from "@earendil-works/pi-roam/v1/worker";
import {
	againWhen,
	HarnessPlugins,
	HarnessSettings,
	type OpenHarness,
	SessionHarness,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ESTIMATED_IMAGE_CHARS, isRecord, unknownArray } from "../src/core-contracts.ts";
import { createPosthorseDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { hostContextPrimitives, supportsAutoProviderSummary } from "../src/durable/host.ts";
import { createDurableNoteDocs } from "../src/durable/notes.ts";
import { hostSummaryEstimate } from "../src/durable/provider-summary-estimate.ts";
import { buildFreshContextHandoff } from "../src/durable/recovery.ts";
import { createPosthorseSoftReminder } from "../src/durable/reminder.ts";
import { hostUsageMatcher } from "../src/durable/usage-anchors.ts";
import type {
	ManualRolloverClaim,
	NoteBodyState,
	NotesIndexState,
	PosthorseDurableNoteDocs,
	PosthorseDurableOptions,
	PosthorseDurablePrimitives,
	PosthorseExtension,
} from "../src/durable/types.ts";
import {
	createDefaultPeerCapabilities,
	type PosthorsePeerCapabilitiesV1,
} from "../src/peer-contract.ts";
import { PosthorseNotes, PosthorseNotesArchive } from "./contract.ts";
import { messages } from "./messages.ts";
import {
	type CompactionValue,
	type FallbackCompactionValue,
	type FileFallbackValue,
	mergeCompactionSettings,
	type NewContextOutcomeValue,
	PosthorseContextControl,
	PosthorseFileSettings,
	PosthorseSettingsKind,
	type PosthorseSettingsState,
	resolveProactiveNewContext,
	type RolloverOutcomeValue,
	SETTINGS_FIELDS,
} from "./own.ts";
import { posthorse } from "./plugin.ts";

// Roam workers cannot import pi-ai. Match Roam's plugins/transcript/conversation-figures.ts
// on the original model messages (before transcript rendering elides mention expansions).
const calculateContextTokens: PosthorseDurablePrimitives["calculateContextTokens"] = (usage) =>
	usage.totalTokens > 0
		? usage.totalTokens
		: usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

const CHARS_PER_TOKEN = 3.5;
const AUDIO_TOKENS_PER_SECOND = 32;
const DOCUMENT_TOKENS_PER_PAGE = 560;

function tokens(chars: number): number {
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

function nonNegativeHint(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function positiveHint(value: unknown): number | undefined {
	const hint = nonNegativeHint(value);
	return hint === 0 ? undefined : hint;
}

function videoChars(duration: unknown, options: Readonly<Record<string, unknown>>): number {
	const end = Math.min(
		positiveHint(duration) ?? Infinity,
		nonNegativeHint(options["endSec"]) ?? Infinity,
	);
	const seconds = end - (positiveHint(options["startSec"]) ?? 0);
	if (!Number.isFinite(seconds) || seconds <= 0) {
		return ESTIMATED_IMAGE_CHARS;
	}
	const layers = unknownArray(options["layers"]);
	const fps = Math.min(positiveHint(options["fps"]) ?? 1, 24);
	const frames = layers === undefined || layers.includes("frames") ? Math.ceil(seconds * fps) : 0;
	const audio =
		layers === undefined || layers.includes("audio")
			? Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND)
			: 0;
	const transcript = layers?.includes("transcript") === true ? Math.ceil(seconds * 4) : 0;
	if (frames + audio + transcript === 0) {
		return ESTIMATED_IMAGE_CHARS;
	}
	const frameTokens = options["resolution"] === "low" ? 66 : 258;
	return (frames * frameTokens + audio + transcript) * CHARS_PER_TOKEN;
}

// Match Fitch Roam's transcript meter for known media hints without loading attachment bytes.
function mediaChars(part: unknown, unrecognized = ESTIMATED_IMAGE_CHARS): number {
	if (!isRecord(part)) {
		return unrecognized;
	}
	const rawOptions = part["options"];
	const options = isRecord(rawOptions) ? rawOptions : {};
	switch (part["type"]) {
		case "image":
			return ESTIMATED_IMAGE_CHARS;
		case "audio": {
			const seconds = positiveHint(part["durationSec"]);
			return seconds === undefined
				? ESTIMATED_IMAGE_CHARS
				: Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND) * CHARS_PER_TOKEN;
		}
		case "video":
			return videoChars(part["durationSec"], options);
		case "document": {
			const end = Math.min(
				positiveHint(part["pageCount"]) ?? Infinity,
				positiveHint(options["endPage"]) ?? Infinity,
			);
			const pages = end - (positiveHint(options["startPage"]) ?? 1) + 1;
			if (Number.isFinite(pages) && pages > 0) {
				return pages * DOCUMENT_TOKENS_PER_PAGE * CHARS_PER_TOKEN;
			}
			const mimeType = part["mimeType"];
			const isText = typeof mimeType === "string" && /^text\//iu.test(mimeType);
			return (isText ? positiveHint(part["size"]) : undefined) ?? ESTIMATED_IMAGE_CHARS;
		}
		default:
			return unrecognized;
	}
}

// The TypeScript declaration omits the undefined result for unsupported top-level values.
const stringify: (value: unknown) => string | undefined = JSON.stringify;

function stringified(value: unknown): string {
	try {
		return stringify(value) ?? "";
	} catch {
		return "";
	}
}

function toolTokens(tools: readonly unknown[] | undefined): number {
	return tools === undefined || tools.length === 0 ? 0 : tokens(stringified(tools).length);
}

export const estimateMessageTokens: PosthorseDurablePrimitives["estimateMessageTokens"] = (
	message,
) => {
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
	if (message.role === "user" || message.role === "toolResult") {
		const { content } = message;
		if (typeof content === "string") {
			return tokens(content.length);
		}
		return tokens(
			content.reduce(
				(chars, block) =>
					chars + (block.type === "text" ? block.text.length : mediaChars(block)),
				0,
			),
		);
	}
	let chars = 0;
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				chars += block.text.length;
				break;
			case "thinking":
				chars += block.thinking.length;
				break;
			case "toolCall":
				chars += block.name.length + stringified(block.arguments).length;
				break;
			default:
				chars += mediaChars(block, 0);
				break;
		}
	}
	return tokens(chars);
};

const supportsAuto = supportsAutoProviderSummary(piRoamWorker);
// The installed host's declarations may predate reminders or automatic summary selection.
type SharedCompaction = Omit<CompactionValue, "providerSummary" | "softReminder">;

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

type WorkerContextView = Awaited<ReturnType<Conversation["context"]>>;

export type PendingManualRollover = {
	readonly conversationId: number;
	claimed: boolean;
};

export function manualRolloverClaim(
	pendingTokens: ReadonlyMap<string, PendingManualRollover>,
): ManualRolloverClaim {
	return (compaction, api) => {
		if (compaction.reason !== "manual" || compaction.instructions === undefined) {
			return false;
		}
		const pending = pendingTokens.get(compaction.instructions);
		if (pending === undefined || pending.conversationId !== api.conversationId) {
			return false;
		}
		// Durable may select the same unsettled task again after a retry.
		pending.claimed = true;
		return true;
	};
}

export type RoamPosthorseExtensionOptions = {
	readonly proactiveNewContext?: boolean;
	readonly claimManualRollover?: ManualRolloverClaim;
	readonly archiveProvider?: PosthorseDurableOptions["archiveProvider"];
};

function roamPeerCapabilities(proactiveNewContext: boolean): PosthorsePeerCapabilitiesV1 {
	const base = createDefaultPeerCapabilities("roam");
	if (!proactiveNewContext) {
		return base;
	}
	const { handoff: _handoff, ...rest } = base;
	return rest;
}

function hasNonSystemMessage(messagesList: readonly { readonly role: string }[]): boolean {
	return messagesList.some((message) => message.role !== "system");
}

function isContextAlreadyFresh(view: WorkerContextView): boolean {
	if (!hasNonSystemMessage(view.messages)) {
		return true;
	}
	if (view.head?.kind !== "pi.reset") {
		return false;
	}
	return view.contributions
		.slice(1)
		.every((entryMessages) => !hasNonSystemMessage(entryMessages));
}

function hasMessagesAfterCheckpoint(view: WorkerContextView): boolean {
	const headId = view.head?.id;
	if (headId === undefined) {
		return hasNonSystemMessage(view.messages);
	}
	for (let index = 1; index < view.entries.length; index++) {
		const entry = view.entries[index];
		const entryMessages = view.contributions[index];
		if (
			entry !== undefined &&
			entry.id > headId &&
			entryMessages !== undefined &&
			hasNonSystemMessage(entryMessages)
		) {
			return true;
		}
	}
	return false;
}

async function snapshotLiveDoc(
	durable: OpenHarness["durable"],
	id: Conversation["id"],
	ctx: Context,
) {
	return durable.snapshot(LiveDoc, id, ctx);
}

export type ManualRolloverDurable = Pick<OpenHarness["durable"], "abortTask" | "waitForTask"> & {
	readonly snapshot: (
		doc: typeof LiveDoc,
		id: Conversation["id"],
		ctx: Context,
	) => ReturnType<typeof snapshotLiveDoc>;
};

export type ManualRolloverOpen = {
	readonly closing: boolean;
	readonly durable: ManualRolloverDurable;
	readonly ready: OpenHarness["ready"];
};

async function assertConversationIdle(
	open: Pick<ManualRolloverOpen, "durable">,
	conversation: Conversation,
	ctx: Context,
): Promise<void> {
	let live = await open.durable.snapshot(LiveDoc, conversation.id, ctx);
	if (live?.run?.afterRun !== undefined) {
		await conversation.waitForIdle(ctx);
		live = await open.durable.snapshot(LiveDoc, conversation.id, ctx);
	}
	if (live?.run !== undefined || (live?.compactions?.length ?? 0) > 0) {
		throw invalid("args", "posthorse: wait for the current turn or compaction to finish", {
			message: messages.message("contextOpBusy"),
		});
	}
}

async function runManualNewContext(
	open: OpenHarness,
	conversation: Conversation,
	docs: PosthorseDurableNoteDocs,
	pendingOps: Set<number>,
	ctx: Context,
): Promise<NewContextOutcomeValue> {
	if (pendingOps.has(conversation.id)) {
		throw invalid("args", "posthorse: a context reset or rollover is already in progress", {
			message: messages.message("contextOpInProgress"),
		});
	}
	pendingOps.add(conversation.id);
	try {
		await open.ready(ctx);
		if (open.closing) {
			throw invalid("args", "posthorse: this session is closing", {
				message: messages.message("contextClosing"),
			});
		}
		await assertConversationIdle(open, conversation, ctx);
		const view = await conversation.context(ctx);
		if (isContextAlreadyFresh(view)) {
			return "already-fresh";
		}
		const notesIndex = await open.durable.snapshot(docs.index, conversation.id, ctx);
		await conversation.reset(buildFreshContextHandoff(notesIndex), ctx);
		return "reset";
	} finally {
		pendingOps.delete(conversation.id);
	}
}

type CompactionTaskId = Awaited<ReturnType<Conversation["compact"]>>;

async function waitForCompactionTask(
	durable: ManualRolloverDurable,
	task: CompactionTaskId,
	ctx: Context,
) {
	return durable.waitForTask(task, ctx);
}

type CompactionTaskOutcome = Awaited<ReturnType<typeof waitForCompactionTask>>["state"]["outcome"];

function hasRolloverOutput(outcome: CompactionTaskOutcome): boolean {
	return (
		outcome.status === "completed" &&
		(outcome.result.entryId !== undefined || outcome.result.submissionId !== undefined)
	);
}

function hasCompetingWork(
	live: Awaited<ReturnType<typeof snapshotLiveDoc>>,
	task: CompactionTaskId,
): boolean {
	return (
		live?.run !== undefined || live?.compactions?.some(({ taskId }) => taskId < task) === true
	);
}

async function stopUnsettledRolloverTask(
	durable: ManualRolloverDurable,
	task: CompactionTaskId,
	release: () => void,
): Promise<void> {
	try {
		await durable.abortTask(task, BACKGROUND_CONTEXT).catch(() => undefined);
		await durable.waitForTask(task, BACKGROUND_CONTEXT);
	} catch {
		// Durable or the worker shut down before the scheduled rollover task settled.
	} finally {
		release();
	}
}

function interpretManualRolloverOutcome(
	outcome: CompactionTaskOutcome,
	entry: PendingManualRollover,
): RolloverOutcomeValue {
	switch (outcome.status) {
		case "completed":
			if (!hasRolloverOutput(outcome)) {
				if (entry.claimed) {
					throw invalid(
						"args",
						"posthorse: rollover is not supported for this model budget",
						{
							message: messages.message("rolloverUnsupported"),
						},
					);
				}
				throw invalid("args", "posthorse: nothing to roll over yet", {
					message: messages.message("nothingToRollover"),
				});
			}
			return "rolled-over";
		case "aborted":
			return "aborted";
		case "failed":
		case "faulted":
			throw invalid("args", `posthorse: rollover failed: ${outcome.error.message}`, {
				message: messages.message("rolloverFailed", outcome.error.message),
			});
		case "orphaned":
			throw invalid("args", `posthorse: rollover failed: ${outcome.reason}`, {
				message: messages.message("rolloverFailed", outcome.reason),
			});
	}
}

export async function runManualRollover(
	open: ManualRolloverOpen,
	conversation: Conversation,
	pendingOps: Set<number>,
	pendingTokens: Map<string, PendingManualRollover>,
	ctx: Context,
): Promise<RolloverOutcomeValue> {
	if (pendingOps.has(conversation.id)) {
		throw invalid("args", "posthorse: a context reset or rollover is already in progress", {
			message: messages.message("contextOpInProgress"),
		});
	}
	pendingOps.add(conversation.id);
	const token = `posthorse:rollover:${crypto.randomUUID()}`;
	const entry: PendingManualRollover = { conversationId: conversation.id, claimed: false };
	let scheduledTask: Awaited<ReturnType<Conversation["compact"]>> | undefined;
	let taskSettled = false;
	const release = (): void => {
		pendingTokens.delete(token);
		pendingOps.delete(conversation.id);
	};
	try {
		await open.ready(ctx);
		if (open.closing) {
			throw invalid("args", "posthorse: this session is closing", {
				message: messages.message("contextClosing"),
			});
		}
		await assertConversationIdle(open, conversation, ctx);
		const agent = await conversation.agent(ctx);
		if (agent.model === undefined) {
			throw invalid("args", "posthorse: select a model before rolling over context", {
				message: messages.message("rolloverNoModel"),
			});
		}
		const view = await conversation.context(ctx);
		if (isContextAlreadyFresh(view)) {
			throw invalid("args", "posthorse: context is already fresh", {
				message: messages.message("contextAlreadyFresh"),
			});
		}
		if (view.head !== undefined && !hasMessagesAfterCheckpoint(view)) {
			throw invalid("args", "posthorse: no new messages follow the last checkpoint", {
				message: messages.message("rolloverNoNewMessages"),
			});
		}
		ctx.abortSignal?.throwIfAborted();
		pendingTokens.set(token, entry);
		const task = await conversation.compact(token, BACKGROUND_CONTEXT);
		scheduledTask = task;
		const live = await open.durable.snapshot(LiveDoc, conversation.id, ctx);
		if (hasCompetingWork(live, task)) {
			await open.durable.abortTask(task, BACKGROUND_CONTEXT).catch(() => undefined);
			const finished = await waitForCompactionTask(
				open.durable,
				task,
				BACKGROUND_CONTEXT,
			).catch(() => undefined);
			if (finished !== undefined) {
				taskSettled = true;
				if (hasRolloverOutput(finished.state.outcome)) {
					return "rolled-over";
				}
			}
			throw invalid("args", "posthorse: wait for the current turn or compaction to finish", {
				message: messages.message("contextOpBusy"),
			});
		}
		const { outcome } = (await waitForCompactionTask(open.durable, task, ctx)).state;
		taskSettled = true;
		return interpretManualRolloverOutcome(outcome, entry);
	} finally {
		if (scheduledTask === undefined || taskSettled) {
			release();
		} else {
			void stopUnsettledRolloverTask(open.durable, scheduledTask, release).catch(
				() => undefined,
			);
		}
	}
}

export function createRoamPosthorse(worker: typeof piRoamWorker): {
	readonly createExtension: (
		compaction?: PosthorseDurableOptions["compaction"],
		options?: RoamPosthorseExtensionOptions,
	) => PosthorseExtension;
	readonly docs: PosthorseDurableNoteDocs;
} {
	const primitives = {
		calculateContextTokens,
		// On Fitch Pi the worker also exposes the model-aware content and replay estimators.
		...hostContextPrimitives(worker, estimateMessageTokens, worker),
		...hostUsageMatcher(worker),
		...hostSummaryEstimate(worker, worker.normalizeContext),
		defineExtension: worker.defineExtension,
		defineTool: worker.defineTool,
		section: worker.section,
		hook: worker.hook,
		CompactionTask: worker.CompactionTask,
		GenerationTask: worker.GenerationTask,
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
		createExtension: (compaction, options) =>
			createPosthorseDurableExtensionWithPrimitives(primitives, {
				extensionName: "posthorse",
				peer: roamPeerCapabilities(options?.proactiveNewContext === true),
				roamInputHelpers: { inputAuthor, drawnInput, saidParts },
				...(options?.archiveProvider === undefined
					? {}
					: { archiveProvider: options.archiveProvider }),
				...(compaction === undefined ? {} : { compaction }),
				...(options?.claimManualRollover === undefined
					? {}
					: { claimManualRollover: options.claimManualRollover }),
			}),
	};
}

export default defineFacet((host) => {
	const { createExtension, docs } = createRoamPosthorse(piRoamWorker);
	host.serve(PosthorseNotesArchive, { compose: ([first]) => first?.value });
	const pendingOps = new Set<number>();
	const pendingRolloverTokens = new Map<string, PendingManualRollover>();
	const claimManualRollover = manualRolloverClaim(pendingRolloverTokens);

	let desiredProactive = false;
	let applyProactive: ((enabled: boolean) => void) | undefined;

	// Install the tools and hooks immediately, even while the server config is connecting.
	contribute(host, posthorse.id("worker"), (part) => {
		const settings = part.registry(HarnessSettings);
		const notesArchive = part.registry(PosthorseNotesArchive);
		const readCompaction = () => settings.value.compaction;
		const cached = new Map<boolean, PosthorseExtension>();
		const extensionFor = (proactive: boolean): PosthorseExtension => {
			const existing = cached.get(proactive);
			if (existing !== undefined) {
				return existing;
			}
			const created = createExtension(readCompaction, {
				proactiveNewContext: proactive,
				claimManualRollover,
				archiveProvider: () => notesArchive.value,
			});
			cached.set(proactive, created);
			return created;
		};
		let activeProactive = desiredProactive;
		const plugins = part.writable<readonly PosthorseExtension[]>([
			extensionFor(activeProactive),
		]);
		applyProactive = (enabled) => {
			if (enabled === activeProactive) {
				return;
			}
			activeProactive = enabled;
			plugins.set([extensionFor(enabled)]);
		};
		part.contribute(HarnessPlugins, plugins);
	});
	contribute(host, posthorse.id("policy"), (part) => {
		const fileConfig = part.get(PosthorseFileSettings, {});
		let fileFallback: FileFallbackValue = {};
		let noThingFallback: FallbackCompactionValue = { kind: "hold" };
		let thingSettings: PosthorseSettingsState | undefined;
		let targetVersion = 0;
		// The hook is a worker-local function, not part of the JSON sent over Chord.
		const initial = harnessSettings(mergeCompactionSettings(fileFallback, thingSettings));
		const wanted = part.writable<{
			readonly version: number;
			readonly settings?: { readonly compaction?: SharedCompaction };
			readonly proactiveNewContext?: boolean;
		}>({ version: 0, settings: initial, proactiveNewContext: false });
		const contribution = part.writable<{ readonly compaction?: SharedCompaction }>(initial);
		const published = part.writable(0);
		part.contribute(HarnessSettings, contribution);

		const enqueue = (): number => {
			targetVersion += 1;
			if (thingSettings !== undefined) {
				wanted.set({
					version: targetVersion,
					settings: harnessSettings(mergeCompactionSettings(fileFallback, thingSettings)),
					proactiveNewContext: resolveProactiveNewContext(fileFallback, thingSettings),
				});
			} else if (noThingFallback.kind === "apply") {
				wanted.set({
					version: targetVersion,
					settings: harnessSettings(
						mergeCompactionSettings(noThingFallback.compaction, undefined),
					),
					proactiveNewContext: resolveProactiveNewContext(
						noThingFallback.compaction,
						undefined,
					),
				});
			} else {
				wanted.set({ version: targetVersion });
			}
			return targetVersion;
		};

		part.on(wanted, ({ value }) => {
			if (value.settings === undefined) {
				return;
			}
			contribution.set(value.settings);
			if (value.proactiveNewContext !== undefined) {
				desiredProactive = value.proactiveNewContext;
				applyProactive?.(value.proactiveNewContext);
			}
			published.set(value.version);
		});
		part.on(fileConfig.compaction, ({ value }) => {
			fileFallback = value;
			enqueue();
		});
		part.on(fileConfig.fallback, ({ value }) => {
			noThingFallback = value;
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
							proactiveNewContext: read.proactiveNewContext.value,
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
		PosthorseContextControl,
		({ conversation }, _principal, _admitted, object) => {
			const harness = object.registry(SessionHarness);
			const id = conversationId(conversation);
			const openConversation = async (
				ctx: Context,
			): Promise<{ readonly open: OpenHarness; readonly found: Conversation }> => {
				const open = await until(harness, (value) => value !== undefined, ctx);
				if (open === undefined || open.closing) {
					throw invalid("args", "posthorse: this session is closing", {
						message: messages.message("contextClosing"),
					});
				}
				const found = await open.durable.conversation(id, ctx);
				if (found === undefined) {
					throw invalid("args", `posthorse: no conversation ${conversation} here`, {
						message: messages.message("noConversation"),
					});
				}
				return { open, found };
			};
			return {
				newContext: async (_args, ctx) => {
					const { open, found } = await openConversation(ctx);
					return runManualNewContext(open, found, docs, pendingOps, ctx);
				},
				rollover: async (_args, ctx) => {
					const { open, found } = await openConversation(ctx);
					return runManualRollover(open, found, pendingOps, pendingRolloverTokens, ctx);
				},
			};
		},
		{ admit: piRoamWorker.admitBySessionAccess(PosthorseContextControl) },
	);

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
