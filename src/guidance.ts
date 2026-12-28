import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TranscriptMessages } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import {
	ALL_GUIDANCE_TOOLS,
	budgetGuidanceKey,
	buildGuidance,
	type GuidanceEstimate,
	type GuidanceToolAvailability,
	type GuidanceTools,
} from "./budget.ts";
import { isRecord, type EntryLike, type PolicyContext, type SnapshotReader } from "./contracts.ts";
import { startsFreshGuidanceEpoch } from "./boundary.ts";
import {
	createEpochCache,
	type EpochValue,
	type ProjectionCache,
	type SessionContext,
} from "./epoch-cache.ts";
import {
	guidanceUpdateMessage,
	pruneReplayedGuidancePatches,
	resolveGuidancePlacement,
	unwrapGuidanceSection,
	wrapGuidanceSection,
	type GuidancePlacement,
	type GuidancePlan,
	type GuidanceUpdate,
} from "./guidance-placement.ts";
import {
	type BorrowedMessage,
	onReadOnlyContext,
	sessionEntry,
	sessionBranchMetadata,
	sessionIdentity,
	sessionMessages,
	toolFacts,
	type SessionHost,
	type SessionIdentity,
	type SystemPromptOptionsLike,
	type ToolRegistry,
} from "./host.ts";

export const WINDOW_GUIDANCE_TYPE = "posthorse-window-guidance";
const FORCED_START_TYPE = "posthorse-forced-start";
const guidanceToolAvailabilitySchema = Type.Union([Type.Boolean(), Type.Literal("deferred")]);
const guidanceRecordSchema = Type.Object({
	version: Type.Union([Type.Literal(1), Type.Literal(2)]),
	budgetKey: Type.String(),
	text: Type.String(),
	tools: Type.Object({
		newContext: guidanceToolAvailabilitySchema,
		getContextRemaining: guidanceToolAvailabilitySchema,
	}),
});
type WindowGuidanceRecord = Static<typeof guidanceRecordSchema>;
type GuidanceTimeline = {
	readonly byBudget: ReadonlyMap<string, string>;
	readonly tools: GuidanceTools | undefined;
	readonly leadingText: string | undefined;
	readonly activeText: string | undefined;
	/** Undefined until the first completed assistant reply locks the leading prompt. */
	readonly measuredUpdates: number | undefined;
	readonly hasMessageSinceLastUpdate: boolean;
	readonly updates: readonly GuidanceUpdate[];
};
type MemoryEpoch = {
	readonly byBudget: Map<string, string>;
	tools: GuidanceTools | undefined;
	leadingText: string | undefined;
	activeText: string | undefined;
};
type GuidanceEpoch = GuidanceTimeline & {
	readonly anchorKey: string;
	readonly anchorId: string | undefined;
	readonly firstPostAnchorId: string | undefined;
};
export type WindowGuidance = {
	/** Only the session manager is read; the same context the epoch cache accepts. */
	readonly resolve: (ctx: SessionContext, host: PolicyContext) => GuidanceEstimate;
	/** Side-effect-free leading text for the current epoch and budget. */
	readonly leading: (ctx: SessionContext, host: PolicyContext) => string;
	readonly plan: (ctx: SessionContext, host: PolicyContext) => GuidancePlan;
	readonly reset: () => void;
};

function toolAvailability(
	name: string,
	activeUnnamespaced: ReadonlySet<string>,
	deferredUnnamespaced: ReadonlySet<string>,
): GuidanceToolAvailability {
	if (activeUnnamespaced.has(name)) {
		return true;
	}
	return deferredUnnamespaced.has(name) ? "deferred" : false;
}
export function activeGuidanceTools(pi: ToolRegistry): GuidanceTools {
	const { activeUnnamespaced, deferredUnnamespaced } = toolFacts(pi);
	return {
		newContext: toolAvailability("new_context", activeUnnamespaced, deferredUnnamespaced),
		getContextRemaining: toolAvailability(
			"get_context_remaining",
			activeUnnamespaced,
			deferredUnnamespaced,
		),
	};
}
function recordVersion(tools: GuidanceTools): 1 | 2 {
	return typeof tools.newContext === "boolean" && typeof tools.getContextRemaining === "boolean"
		? 1
		: 2;
}
function isCompletedAssistantEntry(entry: EntryLike): boolean {
	return (
		entry.type === "message" &&
		entry.message?.role === "assistant" &&
		entry.message.stopReason !== "error" &&
		entry.message.stopReason !== "aborted"
	);
}
function isMessageProducingEntry(entry: EntryLike): boolean {
	if (entry.type === "message") {
		return entry.message?.role !== "system" && entry.message?.excludeFromContext !== true;
	}
	return (
		entry.type === "custom_message" ||
		entry.type === "branch_summary" ||
		entry.type === "compaction"
	);
}
function nextUpdates(
	state: GuidanceTimeline,
	entryId: string | undefined,
	text: string,
): readonly GuidanceUpdate[] {
	if (!state.hasMessageSinceLastUpdate && state.updates.length > 0) {
		const priorText = state.updates.at(-2)?.text ?? state.leadingText;
		if (text === priorText) {
			return state.updates.slice(0, -1);
		}
		return [...state.updates.slice(0, -1), { entryId, text }];
	}
	return [...state.updates, { entryId, text }];
}
function applyGuidanceRecord(
	state: GuidanceTimeline,
	entryId: string | undefined,
	record: WindowGuidanceRecord,
): GuidanceTimeline {
	const byBudget = new Map(state.byBudget);
	byBudget.set(record.budgetKey, record.text);
	const tools = state.tools ?? record.tools;
	if (state.leadingText === undefined || state.measuredUpdates === undefined) {
		return {
			...state,
			byBudget,
			tools,
			leadingText: record.text,
			activeText: record.text,
		};
	}
	if (record.text === state.activeText) {
		return { ...state, byBudget, tools };
	}
	return {
		...state,
		byBudget,
		tools,
		activeText: record.text,
		hasMessageSinceLastUpdate: false,
		updates: nextUpdates(state, entryId, record.text),
	};
}
function stepNonGuidanceEntry(state: GuidanceTimeline, entry: EntryLike): GuidanceTimeline {
	const measuredUpdates =
		state.leadingText !== undefined && isCompletedAssistantEntry(entry)
			? state.updates.length
			: state.measuredUpdates;
	const hasMessageSinceLastUpdate =
		state.hasMessageSinceLastUpdate || isMessageProducingEntry(entry);
	if (
		measuredUpdates === state.measuredUpdates &&
		hasMessageSinceLastUpdate === state.hasMessageSinceLastUpdate
	) {
		return state;
	}
	return { ...state, measuredUpdates, hasMessageSinceLastUpdate };
}
function emptyTimeline(): GuidanceTimeline {
	return {
		byBudget: new Map<string, string>(),
		tools: undefined,
		leadingText: undefined,
		activeText: undefined,
		measuredUpdates: undefined,
		hasMessageSinceLastUpdate: false,
		updates: [],
	};
}
/**
 * Replay oldest first: the last text per budget wins, the first record fixes epoch tools, and once
 * a completed assistant reply follows the initial delivery, later text changes become mid-window
 * updates anchored to their journal entries so the leading system message stays immutable.
 */
function collectGuidanceEntries(
	entries: readonly EntryLike[],
	base?: GuidanceTimeline,
): GuidanceTimeline {
	let state = base ?? emptyTimeline();
	for (const entry of entries) {
		if (
			entry.type === "custom" &&
			entry.customType === WINDOW_GUIDANCE_TYPE &&
			Check(guidanceRecordSchema, entry.data)
		) {
			state = applyGuidanceRecord(state, entry.id, entry.data);
		} else {
			state = stepNonGuidanceEntry(state, entry);
		}
	}
	return state;
}
function withMemoryEpoch(
	collected: GuidanceTimeline,
	memory: MemoryEpoch | undefined,
): GuidanceTimeline {
	if (memory === undefined) {
		return collected;
	}
	const merged = new Map(collected.byBudget);
	for (const [key, text] of memory.byBudget) {
		if (!merged.has(key)) {
			merged.set(key, text);
		}
	}
	return {
		...collected,
		byBudget: merged,
		tools: collected.tools ?? memory.tools,
		leadingText: collected.leadingText ?? memory.leadingText,
		activeText: collected.activeText ?? memory.activeText,
	};
}
function extendPreviousEpoch(
	previous: GuidanceEpoch,
	tail: readonly EntryLike[],
	memoryByEpoch: ReadonlyMap<string, MemoryEpoch> | undefined,
): GuidanceEpoch {
	const collected = collectGuidanceEntries(tail, previous);
	return {
		anchorKey: previous.anchorKey,
		anchorId: previous.anchorId,
		firstPostAnchorId: previous.firstPostAnchorId ?? tail[0]?.id,
		...withMemoryEpoch(collected, memoryByEpoch?.get(previous.anchorKey)),
	};
}
function scanGuidanceEpoch(
	manager: SessionHost,
	identity: SessionIdentity,
	previous: EpochValue<GuidanceEpoch> | undefined,
	memoryByEpoch: ReadonlyMap<string, MemoryEpoch> | undefined,
): GuidanceEpoch {
	const reversed: EntryLike[] = [];
	let anchor: EntryLike | undefined;
	for (
		let entry = identity.leaf;
		entry !== undefined;
		entry = sessionEntry(manager, entry.parentId)
	) {
		if (previous !== undefined && previous.identity.leaf === entry) {
			return extendPreviousEpoch(previous.value, reversed.reverse(), memoryByEpoch);
		}
		if (startsFreshGuidanceEpoch(entry)) {
			anchor = entry;
			break;
		}
		reversed.push(entry);
	}
	const ordered = reversed.reverse();
	const anchorKey =
		anchor === undefined
			? `${identity.sessionId}:root`
			: `${identity.sessionId}:${anchor.id ?? "boundary"}`;
	const collected = collectGuidanceEntries(ordered);
	return {
		anchorKey,
		anchorId: anchor?.id,
		firstPostAnchorId: ordered[0]?.id,
		...withMemoryEpoch(collected, memoryByEpoch?.get(anchorKey)),
	};
}
/**
 * A fresh anchor retires every earlier one on this branch: nothing reads an old epoch again
 * without /tree, which resets all memory. Keep only the current anchor's delivered text.
 */
function pruneRetiredEpochs(
	memoryByManager: WeakMap<object, Map<string, MemoryEpoch>>,
	manager: object,
	anchorKey: string,
): void {
	const byEpoch = memoryByManager.get(manager);
	if (byEpoch === undefined) {
		return;
	}
	for (const key of byEpoch.keys()) {
		if (key !== anchorKey) {
			byEpoch.delete(key);
		}
	}
}
function recordMemoryEpoch(
	memoryByManager: WeakMap<object, Map<string, MemoryEpoch>>,
	manager: object,
	anchorKey: string,
	entry: { readonly key: string; readonly text: string; readonly tools: GuidanceTools },
): void {
	let byEpoch = memoryByManager.get(manager);
	if (byEpoch === undefined) {
		byEpoch = new Map();
		memoryByManager.set(manager, byEpoch);
	}
	let memory = byEpoch.get(anchorKey);
	if (memory === undefined) {
		memory = {
			byBudget: new Map(),
			tools: entry.tools,
			leadingText: entry.text,
			activeText: entry.text,
		};
		byEpoch.set(anchorKey, memory);
	}
	memory.byBudget.set(entry.key, entry.text);
	memory.tools ??= entry.tools;
	memory.leadingText ??= entry.text;
	memory.activeText = entry.text;
}
/** The journal and tool-registry members guidance borrows; the host's full API satisfies these. */
export type GuidanceRegistry = ToolRegistry & Pick<ExtensionAPI, "appendEntry">;

export function createWindowGuidance(pi: GuidanceRegistry): WindowGuidance {
	let memoryByManager = new WeakMap<object, Map<string, MemoryEpoch>>();
	let cachedTools: GuidanceTools | undefined;
	const epochs = createEpochCache<GuidanceEpoch>((ctx, identity, previous) =>
		scanGuidanceEpoch(
			ctx.sessionManager,
			identity,
			previous,
			memoryByManager.get(ctx.sessionManager),
		),
	);
	/**
	 * Delivering guidance from inside the request hook must persist before the request: a
	 * restart after a rollover with a provider summary block has to reuse these exact bytes —
	 * the leading system message is sent unchanged, and in-memory delivery state does not
	 * survive. On the fork, the provider-summary request runs this hook mid-compaction. That
	 * is safe twice over: the request that reached the rollover threshold already delivered
	 * this budget's text, so the summary request reuses it and writes nothing; and a
	 * compaction with a summary block keeps the previous guidance anchor, so even a budget
	 * change mid-compaction appends inside the epoch the next window still reads.
	 */
	const plan = (ctx: SessionContext, host: PolicyContext): GuidancePlan => {
		let epoch = epochs.read(ctx);
		pruneRetiredEpochs(memoryByManager, ctx.sessionManager, epoch.anchorKey);
		const key = budgetGuidanceKey(host);
		const tools = epoch.tools ?? activeGuidanceTools(pi);
		cachedTools = tools;
		const desired = epoch.byBudget.get(key) ?? buildGuidance(host, tools);
		if (epoch.activeText !== desired) {
			recordMemoryEpoch(memoryByManager, ctx.sessionManager, epoch.anchorKey, {
				key,
				text: desired,
				tools,
			});
			epochs.reset();
			pi.appendEntry(WINDOW_GUIDANCE_TYPE, {
				version: recordVersion(tools),
				budgetKey: key,
				text: desired,
				tools,
			} satisfies WindowGuidanceRecord);
			epoch = epochs.read(ctx);
		}
		return {
			anchorId: epoch.anchorId,
			firstPostAnchorId: epoch.firstPostAnchorId,
			leading: epoch.leadingText ?? desired,
			current: desired,
			updates: epoch.updates,
		};
	};
	const sideEffectFreeEpoch = (ctx: SessionContext): GuidanceEpoch => {
		const manager = ctx.sessionManager;
		return scanGuidanceEpoch(
			manager,
			sessionIdentity(manager),
			undefined,
			memoryByManager.get(manager),
		);
	};
	return {
		resolve(ctx, host) {
			const epoch = epochs.read(ctx);
			const key = budgetGuidanceKey(host);
			const current =
				epoch.byBudget.get(key) ??
				buildGuidance(host, epoch.tools ?? cachedTools ?? ALL_GUIDANCE_TOOLS);
			if (epoch.measuredUpdates === undefined || epoch.leadingText === undefined) {
				return { current };
			}
			const updates =
				epoch.activeText === current
					? epoch.updates
					: nextUpdates(epoch, undefined, current);
			return {
				current,
				locked: { leading: epoch.leadingText, updates, measured: epoch.measuredUpdates },
			};
		},
		leading(ctx, host) {
			const epoch = sideEffectFreeEpoch(ctx);
			const key = budgetGuidanceKey(host);
			const desired =
				epoch.byBudget.get(key) ??
				buildGuidance(host, epoch.tools ?? activeGuidanceTools(pi));
			return epoch.measuredUpdates === undefined ? desired : (epoch.leadingText ?? desired);
		},
		plan,
		reset() {
			epochs.reset();
			memoryByManager = new WeakMap();
			cachedTools = undefined;
		},
	};
}
function writePosthorseSection(target: SystemPromptOptionsLike, text: string | undefined): void {
	if (text === undefined) {
		if (target.sections !== undefined) {
			Reflect.deleteProperty(target.sections, "posthorse");
		}
		return;
	}
	if (target.sections === undefined) {
		Reflect.set(target, "sections", { posthorse: text });
		return;
	}
	Reflect.set(target.sections, "posthorse", text);
}
function stripSeededSection(forced: string, seeded: string): string {
	if (forced.includes(`\n\n${seeded}`)) {
		return forced.replace(`\n\n${seeded}`, "");
	}
	if (forced.includes(`${seeded}\n\n`)) {
		return forced.replace(`${seeded}\n\n`, "");
	}
	return forced.replace(seeded, "");
}
function isForcedStart(entry: EntryLike): boolean {
	return entry.type === "custom" && entry.customType === FORCED_START_TYPE;
}
function awaitsFirstUnforcedPrompt(ctx: ExtensionContext): boolean {
	const branch = sessionBranchMetadata(ctx.sessionManager);
	return (
		branch.some(isForcedStart) &&
		!branch.some(
			(entry) =>
				entry.message?.role === "system" &&
				isRecord(entry.message.sections) &&
				entry.message.sections.posthorse === null,
		)
	);
}
function projectedSessionMessages(ctx: ExtensionContext, projection: ProjectionCache | undefined) {
	return projection === undefined
		? sessionMessages(ctx.sessionManager)
		: projection.read(ctx).messages;
}
/** Undefined means no structured system message; null means one exists without a live seed. */
function latestPosthorseSection(messages: TranscriptMessages): string | null | undefined {
	let fallback: null | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "system" || !("sections" in message) || !isRecord(message.sections)) {
			continue;
		}
		fallback = null;
		if (Object.hasOwn(message.sections, "posthorse")) {
			// A null patch deletes the section. Never fall back to an older seed.
			const value = message.sections.posthorse;
			return typeof value === "string" ? value : null;
		}
	}
	return fallback;
}
function runStartGuidanceBody(
	ctx: ExtensionContext,
	policy: SnapshotReader,
	windowGuidance: WindowGuidance,
	{
		replayOnly = false,
		projection,
	}: {
		readonly replayOnly?: boolean;
		readonly projection?: ProjectionCache | undefined;
	} = {},
): string | undefined {
	const messages = projectedSessionMessages(ctx, projection);
	const existing = latestPosthorseSection(messages);
	if (replayOnly) {
		return typeof existing === "string" ? unwrapGuidanceSection(existing) : undefined;
	}
	if (
		existing === null &&
		messages.some((message) => message.role === "assistant") &&
		!awaitsFirstUnforcedPrompt(ctx)
	) {
		return undefined;
	}
	return windowGuidance.leading(ctx, policy(ctx));
}
function isPreviewContext(value: unknown): value is Readonly<ExtensionContext> {
	return (
		isRecord(value) &&
		isRecord(value.sessionManager) &&
		typeof value.getContextUsage === "function" &&
		typeof value.getSystemPrompt === "function"
	);
}
function unsetPreviewSections(value: unknown): Readonly<Record<string, unknown>> | undefined {
	if (!isRecord(value) || Object.hasOwn(value, "posthorse")) {
		return undefined;
	}
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null ? value : undefined;
}
function syncLeadingSection(options: SystemPromptOptionsLike | undefined, leading: string): void {
	if (options !== undefined && options.sections?.posthorse !== leading) {
		Reflect.set(options, "sections", { ...options.sections, posthorse: leading });
	}
}
function applyGuidancePlacement(
	input: readonly BorrowedMessage[],
	head: number,
	pruned: BorrowedMessage[] | undefined,
	placement: GuidancePlacement,
) {
	const system = input[head];
	if (system?.role !== "system") {
		return;
	}
	const wrapped = wrapGuidanceSection(placement.leading);
	const replaceHead = system.sections?.posthorse !== wrapped;
	if (!replaceHead && pruned === undefined && placement.insertions.length === 0) {
		return;
	}
	const messages = pruned ?? input.slice();
	if (replaceHead) {
		messages[head] = { ...system, sections: { ...system.sections, posthorse: wrapped } };
	}
	let offset = 0;
	for (const item of placement.insertions) {
		messages.splice(item.at + offset, 0, guidanceUpdateMessage(item.text));
		offset += 1;
	}
	return { messages };
}
export function registerGuidance(
	pi: Pick<ExtensionAPI, "on" | "events" | "appendEntry">,
	policy: SnapshotReader,
	windowGuidance: WindowGuidance,
	projection?: ProjectionCache,
): void {
	let promptOptions: SystemPromptOptionsLike | undefined;
	let seededWrapped: string | undefined;
	pi.events.on("system-prompt:preview-sections", (payload) => {
		if (!isRecord(payload) || !isPreviewContext(payload.ctx)) {
			return;
		}
		const sections = unsetPreviewSections(payload.sections);
		if (sections === undefined) {
			return;
		}
		const body = runStartGuidanceBody(payload.ctx, policy, windowGuidance, { projection });
		if (body !== undefined && body !== "") {
			Reflect.set(sections, "posthorse", body);
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		const options: SystemPromptOptionsLike = event.systemPromptOptions;
		promptOptions = options;
		const forced = options.forceSystemPrompt !== undefined;
		// Pi still diffs structured sections when the request uses forced text.
		const body = runStartGuidanceBody(ctx, policy, windowGuidance, {
			replayOnly: forced,
			projection,
		});
		if (forced && body === undefined) {
			// Pi journals structured sections, but not the forced request text or its origin.
			const established = sessionBranchMetadata(ctx.sessionManager).some(
				(entry) => entry.message?.role === "assistant" || isForcedStart(entry),
			);
			if (!established) {
				pi.appendEntry(FORCED_START_TYPE);
			}
		} else {
			writePosthorseSection(options, body);
		}
		seededWrapped = forced || body === undefined ? undefined : wrapGuidanceSection(body);
	});

	pi.on("agent_settled", () => {
		// Prompt options belong to one run, never to later idle context evaluation.
		promptOptions = undefined;
		seededWrapped = undefined;
	});
	onReadOnlyContext(pi, (event, ctx) => {
		const plan = windowGuidance.plan(ctx, policy(ctx));
		const head = event.messages.findIndex((message) => message.role === "system");
		const system = event.messages[head];
		if (system?.role !== "system") {
			return;
		}
		if (promptOptions?.forceSystemPrompt !== undefined) {
			if (
				seededWrapped !== undefined &&
				promptOptions.forceSystemPrompt.includes(seededWrapped)
			) {
				Reflect.set(
					promptOptions,
					"forceSystemPrompt",
					stripSeededSection(promptOptions.forceSystemPrompt, seededWrapped),
				);
			}
			// ponytail: Pi applies forced prompts after this hook; keep request-local guidance
			// until the host projects forced text before context_with_system.
			// After a compaction a second system message (the tool update) can follow the first.
			const conversation = event.messages.findIndex((message) => message.role !== "system");
			const messages = event.messages.toSpliced(
				conversation === -1 ? event.messages.length : conversation,
				0,
				{
					role: "custom",
					customType: "posthorse-guidance",
					content: plan.current,
					display: false,
					timestamp: 0,
				},
			);
			return { messages };
		}
		const pruned = pruneReplayedGuidancePatches(event.messages, system, plan);
		const placement = resolveGuidancePlacement(pruned ?? event.messages, ctx, plan, projection);
		syncLeadingSection(promptOptions, placement.leading);
		return applyGuidancePlacement(event.messages, head, pruned, placement);
	});
}
