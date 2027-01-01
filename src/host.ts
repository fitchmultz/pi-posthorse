import * as nodeModule from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TranscriptMessages } from "@earendil-works/pi-ai";
import type {
	ContextEventResult,
	ContextWithSystemEvent,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-coding-agent";
import {
	ESTIMATED_IMAGE_CHARS,
	OWNER_QUESTION_TOOL,
	isRecord,
	presentText,
	type EntryLike,
	type Immutable,
	type MessageLike,
	type ProjectedEntry,
	type ReplyBlock,
} from "./core-contracts.ts";
import { journalMedia } from "./message-text.ts";

type Model = ExtensionContext["model"];
type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type AssistantBlock = Assistant["content"][number];
type AssistantClassifier = (message: Immutable<Assistant>) => boolean;

/** Retention measures visible history, not the provider's opaque replay credentials. */
function sizingAssistantBlock(block: AssistantBlock): AssistantBlock {
	switch (block.type) {
		case "thinking":
			return { type: "thinking", thinking: block.thinking };
		case "text":
			return { type: "text", text: block.text };
		case "toolCall":
			return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
		default:
			return block;
	}
}
function sizingMessage(message: AgentMessage): AgentMessage {
	return message.role === "assistant"
		? { ...message, content: message.content.map(sizingAssistantBlock) }
		: message;
}
type MessageEstimator = (message: MessageLike, hidden?: undefined, model?: Model) => number;
type TokenHost = {
	readonly estimateTokens: MessageEstimator;
	readonly estimateContentTokens?: MessageEstimator;
	readonly computeEntryTokenWeights?: (
		entries: readonly ProjectedSessionEntry[],
		model?: Model,
	) => number[];
	readonly findPendingTurnStart?: (entries: readonly ProjectedSessionEntry[]) => number;
	readonly isSkippedAssistantTurn?: AssistantClassifier;
};
function isTokenHost(host: unknown): host is TokenHost {
	return (
		isRecord(host) &&
		typeof host["estimateTokens"] === "function" &&
		[
			"estimateContentTokens",
			"computeEntryTokenWeights",
			"findPendingTurnStart",
			"isSkippedAssistantTurn",
		].every((key) => host[key] === undefined || typeof host[key] === "function")
	);
}

/** Official Pi counts images but ignores other journal media. Keep its per-attachment floor
 * without changing the blocks passed to a host that understands their metadata. */
export function hostTokenEstimates(host: unknown = sdk): {
	readonly replay: (message: MessageLike, model?: Model) => number;
	readonly content: (message: AgentMessage, model?: Model) => number;
	readonly computeEntryTokenWeights: TokenHost["computeEntryTokenWeights"];
	readonly findPendingTurnStart: TokenHost["findPendingTurnStart"];
	readonly isSkippedAssistantTurn: TokenHost["isSkippedAssistantTurn"];
} {
	if (!isTokenHost(host)) {
		throw new Error("Pi token estimation is unavailable.");
	}
	const {
		estimateTokens,
		estimateContentTokens,
		computeEntryTokenWeights,
		findPendingTurnStart,
		isSkippedAssistantTurn,
	} = host;
	function replay(message: MessageLike, model?: Model): number {
		const tokens = estimateTokens.call(host, message, undefined, model);
		if (estimateContentTokens !== undefined) {
			return tokens;
		}
		const other = journalMedia(message.content).filter((part) => part.type !== "image");
		return tokens + other.length * (ESTIMATED_IMAGE_CHARS / 4);
	}
	return {
		replay,
		content: (message: AgentMessage, model?: Model): number =>
			estimateContentTokens === undefined
				? replay(sizingMessage(message), model)
				: estimateContentTokens.call(host, message, undefined, model),
		computeEntryTokenWeights:
			computeEntryTokenWeights === undefined
				? undefined
				: (entries, model) => computeEntryTokenWeights.call(host, entries, model),
		findPendingTurnStart:
			findPendingTurnStart === undefined
				? undefined
				: (entries) => findPendingTurnStart.call(host, entries),
		isSkippedAssistantTurn,
	};
}
export const tokenEstimates = hostTokenEstimates();

const hasLegacyWeights = tokenEstimates.computeEntryTokenWeights !== undefined;
let legacyTruncation: AssistantClassifier | null | undefined;

function loadLegacyTruncation(): AssistantClassifier | null {
	// The bundled loader does not alias this subpath. Find it in the running SDK's
	// pi-ai installation, even when the extension itself has no node_modules.
	const sdkManifest = join(sdk.getPackageDir(), "package.json");
	try {
		// Bun can resolve the manifest directly but does not provide findPackageJSON.
		const aiManifest =
			typeof nodeModule.findPackageJSON === "function"
				? nodeModule.findPackageJSON("@earendil-works/pi-ai", sdkManifest)
				: nodeModule
						.createRequire(sdkManifest)
						.resolve("@earendil-works/pi-ai/package.json");
		if (aiManifest === undefined) {
			return null;
		}
		const legacy = join(dirname(aiManifest), "dist/utils/transform-messages.js");
		const exports: unknown = nodeModule.createRequire(aiManifest)(legacy);
		const classify = isRecord(exports) ? exports["isEmptyTruncatedTurn"] : undefined;
		return typeof classify === "function"
			? (message) => Reflect.apply(classify, undefined, [message]) === true
			: null;
	} catch (error) {
		const code = isRecord(error) ? error["code"] : undefined;
		if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
			return null;
		}
		throw error;
	}
}

export function isLegacyEmptyTruncatedAssistant(message: Immutable<Assistant>): boolean {
	if (message.stopReason !== "length" || !hasLegacyWeights) {
		return false;
	}
	if (legacyTruncation === undefined) {
		legacyTruncation = loadLegacyTruncation();
	}
	return legacyTruncation?.(message) ?? false;
}

const RESOLVE_EXECUTION_CWD = "pi-change-working-dir:resolve-execution-cwd";
const INVALID_EXECUTION_CWD =
	"pi-change-working-dir returned an invalid execution directory. Update the extension and restart Pi.";

// Fitch Pi leaves journal images on disk. Official Pi ignores the extra argument.
const DEFER_IMAGES: { readonly images: "defer" } = { images: "defer" };

type BorrowedContext = Immutable<ContextWithSystemEvent>;
export type BorrowedMessage = BorrowedContext["messages"][number];
type ContextHandler = ExtensionHandler<BorrowedContext, Immutable<ContextEventResult>>;

/** Official Pi ignores the extra option; on supporting hosts the input is borrowed. */
export function onReadOnlyContext(pi: Pick<ExtensionAPI, "on">, handler: ContextHandler): void {
	const subscription: [BorrowedContext["type"], ContextHandler, { readOnly: true }] = [
		"context_with_system",
		handler,
		{ readOnly: true },
	];
	Reflect.apply(pi.on, pi, subscription);
}

export function isReplyParser(value: unknown): value is (text: string) => ReplyBlock | null {
	return typeof value === "function";
}
// Only the host that defines the reply format can distinguish a selection from ordinary text.
const replyParser: unknown = Reflect.get(sdk, "parseReplyBlock");
export function parseReplyBlock(text: string): ReplyBlock | null {
	return isReplyParser(replyParser) ? replyParser(text) : null;
}

function hasDirectoryGetter<Key extends string>(
	manager: object,
	key: Key,
): manager is Record<Key, () => unknown> {
	return typeof Reflect.get(manager, key) === "function";
}
// Pi creates new contexts for each callback. The manager is stable across those calls.
const toolHosts = new WeakSet<object>();
const sessionStartAgentDirs = new WeakMap<object, string>();

function sessionManager(ctx: unknown): object | undefined {
	return isRecord(ctx) && isRecord(ctx["sessionManager"]) ? ctx["sessionManager"] : undefined;
}
export function observeSessionStart(event: unknown, ctx: unknown): void {
	const manager = sessionManager(ctx);
	if (manager === undefined) {
		return;
	}
	if (isRecord(event) && Reflect.get(event, "toolHost") === true) {
		toolHosts.add(manager);
	} else {
		toolHosts.delete(manager);
	}
	const dir = isRecord(event) ? presentText(Reflect.get(event, "agentDir")) : undefined;
	if (dir === undefined) {
		sessionStartAgentDirs.delete(manager);
	} else {
		sessionStartAgentDirs.set(manager, dir);
	}
}
export function isToolOnlyHost(ctx: unknown): boolean {
	const manager = sessionManager(ctx);
	return manager !== undefined && toolHosts.has(manager);
}
/** A tool host can use project-local storage without authorizing any agent directory. */
export function availableAgentDir(ctx?: unknown): string | null {
	const direct = isRecord(ctx) ? presentText(ctx["agentDir"]) : undefined;
	if (direct !== undefined) {
		return direct;
	}
	const manager = sessionManager(ctx);
	if (manager !== undefined) {
		const dir =
			(hasDirectoryGetter(manager, "getAgentDir")
				? presentText(manager.getAgentDir())
				: undefined) ?? sessionStartAgentDirs.get(manager);
		if (dir !== undefined) {
			return dir;
		}
	}
	return isToolOnlyHost(ctx) ? null : sdk.getAgentDir();
}
export function requireAgentDir(dir: string | null): string {
	if (dir === null) {
		throw new Error(
			"Tool-only host must provide an explicit agentDir on the context, session manager, or session_start event.",
		);
	}
	return dir;
}
export function resolveAgentDir(ctx?: unknown): string {
	return requireAgentDir(availableAgentDir(ctx));
}

type BlobHost = {
	readonly readJournalImageBlob: (
		file: string,
		ref: string,
		options: { readonly agentDir: string; readonly customSessionDir?: string | undefined },
	) => unknown;
};
function hasBlobReader(host: unknown): host is BlobHost {
	return isRecord(host) && typeof host["readJournalImageBlob"] === "function";
}
/** Only the loaded host knows the blob store layout and integrity checks. Never open the journal. */
export function journalImageReader(
	ctx: ExtensionContext,
	file: string,
	host: unknown = sdk,
): (ref: string) => string | undefined {
	return (ref) => {
		if (!hasBlobReader(host)) {
			return;
		}
		try {
			const manager = ctx.sessionManager;
			const customSessionDir: unknown = hasDirectoryGetter(manager, "getCustomSessionDir")
				? manager.getCustomSessionDir()
				: undefined;
			const data = host.readJournalImageBlob(file, ref, {
				agentDir: resolveAgentDir(ctx),
				customSessionDir: presentText(customSessionDir),
			});
			return typeof data === "string" ? data : undefined;
		} catch {
			return;
		}
	};
}

type BranchReader<Entry extends EntryLike> = {
	readonly getBranch: (fromId?: string, options?: typeof DEFER_IMAGES) => readonly Entry[];
};
/** Only the session-manager members Posthorse reads. */
export type SessionHost = Pick<
	ExtensionContext["sessionManager"],
	"getSessionId" | "getSessionFile" | "getLeafId"
> &
	BranchReader<EntryLike> & {
		readonly getEntry: (id: string, options?: typeof DEFER_IMAGES) => EntryLike | undefined;
		readonly buildSessionProjection: () => {
			readonly entries: readonly ProjectedEntry[];
			readonly messages: TranscriptMessages;
		};
	};
/** Only the registry members Posthorse reads. */
export type ToolInfo = {
	readonly name: string;
	readonly namespace?: unknown;
	readonly exposure?: unknown;
	readonly callers?: unknown;
};
export type ToolRegistry = {
	readonly getActiveTools: () => readonly string[];
	readonly getAllTools: () => readonly ToolInfo[];
};
export type EventHost = {
	readonly emit: (event: string, data: unknown) => void;
};
export const RECOVERY_EVIDENCE_EVENT = "pi-posthorse:recovery-evidence";
type RecoveryEvidenceRequest = Readonly<{
	version: 1;
	sessionId: string;
	branchLeafId: string | null;
	chainStartId: string | null;
	cwd: string;
	maxChars: number;
	addSection: (section: string) => void;
}>;
export type RecoveryEvidenceCollector = (
	window: Pick<RecoveryEvidenceRequest, "branchLeafId" | "chainStartId" | "maxChars">,
) => string | undefined;
export type ExecutionCwdQuery = {
	readonly active: boolean;
	readonly resolve: () => string;
};
export type SystemPromptOptionsLike = {
	forceSystemPrompt?: string | undefined;
	sections?: Record<string, string> | undefined;
};
export type SessionIdentity = {
	readonly sessionId: string;
	readonly file: string | undefined;
	readonly leaf: EntryLike | undefined;
};

export function sessionEntry(
	manager: Pick<SessionHost, "getEntry">,
	id: string | null | undefined,
): EntryLike | undefined {
	return id === undefined || id === null || id === ""
		? undefined
		: manager.getEntry(id, DEFER_IMAGES);
}
export function sessionIdentity(manager: SessionHost): SessionIdentity {
	return {
		sessionId: manager.getSessionId(),
		file: manager.getSessionFile(),
		leaf: sessionEntry(manager, manager.getLeafId()),
	};
}
export function sessionEntriesMetadata(manager: {
	readonly getEntries: (options?: typeof DEFER_IMAGES) => readonly EntryLike[];
}): readonly EntryLike[] {
	return manager.getEntries(DEFER_IMAGES);
}
export function sessionBranchMetadata<Entry extends EntryLike = EntryLike>(
	manager: BranchReader<NoInfer<Entry>>,
): readonly Entry[] {
	return manager.getBranch(undefined, DEFER_IMAGES);
}
export function sessionProjection(
	manager: Pick<SessionHost, "buildSessionProjection">,
): readonly ProjectedEntry[] {
	return manager.buildSessionProjection().entries;
}
export function sessionMessages(
	manager: Pick<SessionHost, "buildSessionProjection">,
): TranscriptMessages {
	return manager.buildSessionProjection().messages;
}

function parseExecutionCwdReply(result: unknown): string {
	if (!isRecord(result)) {
		throw new Error(INVALID_EXECUTION_CWD);
	}
	if (result["error"] !== undefined) {
		throw new Error(
			typeof result["error"] === "string" && result["error"] !== ""
				? result["error"]
				: INVALID_EXECUTION_CWD,
		);
	}
	if (
		typeof result["cwd"] !== "string" ||
		!isAbsolute(result["cwd"]) ||
		result["cwd"].includes("\0")
	) {
		throw new Error(INVALID_EXECUTION_CWD);
	}
	return result["cwd"];
}
export function queryExecutionCwd(
	events: EventHost | undefined,
	ctx: { readonly cwd: string; readonly sessionManager: unknown },
): ExecutionCwdQuery {
	if (events === undefined) {
		return { active: false, resolve: () => ctx.cwd };
	}
	const request: { readonly cwd: string; readonly sessionManager: unknown; result?: unknown } = {
		cwd: ctx.cwd,
		sessionManager: ctx.sessionManager,
	};
	events.emit(RESOLVE_EXECUTION_CWD, request);
	const { result } = request;
	return result === undefined
		? { active: false, resolve: () => ctx.cwd }
		: { active: true, resolve: () => parseExecutionCwdReply(result) };
}

type EvidenceContext = {
	readonly cwd: string;
	readonly sessionManager: Pick<SessionHost, "getSessionId">;
};
function evidenceCwd(events: EventHost, ctx: EvidenceContext): string {
	try {
		return queryExecutionCwd(events, ctx).resolve();
	} catch {
		return ctx.cwd;
	}
}
/** The event borrows a synchronous collector, never the journal or mutable recovery state. */
export function recoveryEvidenceCollector(
	events: EventHost,
	ctx: EvidenceContext,
): RecoveryEvidenceCollector {
	return (window) => {
		const sections = new Set<string>();
		let room = window.maxChars;
		let open = true;
		function addSection(section: string): void {
			if (!open || typeof section !== "string") {
				return;
			}
			const text = section.trim();
			const cost = text.length + (sections.size === 0 ? 0 : 2);
			if (text !== "" && cost <= room && !sections.has(text)) {
				sections.add(text);
				room -= cost;
			}
		}
		try {
			const request: RecoveryEvidenceRequest = Object.freeze({
				version: 1,
				...window,
				sessionId: ctx.sessionManager.getSessionId(),
				cwd: evidenceCwd(events, ctx),
				addSection,
			});
			events.emit(RECOVERY_EVIDENCE_EVENT, request);
		} catch {
			return;
		} finally {
			open = false;
		}
		return sections.size === 0 ? undefined : [...sections].join("\n\n");
	};
}

export type ToolFacts = {
	readonly active: ReadonlySet<string>;
	/** Registered names an active tool can carry without a namespace. */
	readonly unnamespaced: ReadonlySet<string>;
	readonly activeUnnamespaced: ReadonlySet<string>;
	readonly deferredUnnamespaced: ReadonlySet<string>;
};
export function allowsCaller(callers: unknown, kind: "model" | "tools"): boolean {
	return !Array.isArray(callers) || callers.includes(kind);
}
function isDeferredExposure(exposure: unknown): boolean {
	return exposure === "deferred" || exposure === "codemode";
}
function isReachableDeferredTool(
	tool: ToolInfo,
	activeUnnamespaced: ReadonlySet<string>,
	discovery: { readonly hasToolSearch: boolean; readonly hasCodemode: boolean },
): boolean {
	if (activeUnnamespaced.has(tool.name) || !isDeferredExposure(tool.exposure)) {
		return false;
	}
	const viaSearch = discovery.hasToolSearch && allowsCaller(tool.callers, "model");
	const viaCodemode = discovery.hasCodemode && allowsCaller(tool.callers, "tools");
	return viaSearch || viaCodemode;
}
/** Active tools share names with namespaced registrations, so capabilities read the intersected set. */
export function toolFacts(pi: ToolRegistry): ToolFacts {
	const tools = pi.getAllTools();
	const active = new Set(pi.getActiveTools());
	const unnamespacedTools = tools.filter((tool) => tool.namespace === undefined);
	const unnamespaced = new Set(unnamespacedTools.map((tool) => tool.name));
	const visibleModelUnnamespaced = new Set(
		unnamespacedTools
			.filter((tool) => tool.exposure !== "hidden" && allowsCaller(tool.callers, "model"))
			.map((tool) => tool.name),
	);
	const activeUnnamespaced = active.intersection(visibleModelUnnamespaced);
	const hasCodemode = activeUnnamespaced.has("codemode");
	const hasToolSearch =
		activeUnnamespaced.has("tool_search") ||
		(hasCodemode &&
			unnamespacedTools.some(
				(tool) =>
					tool.name === "tool_search" &&
					tool.exposure !== "hidden" &&
					allowsCaller(tool.callers, "tools") &&
					(isDeferredExposure(tool.exposure) || active.has(tool.name)),
			));
	const deferredUnnamespaced = new Set(
		unnamespacedTools
			.filter(
				(tool) =>
					tool.exposure !== "hidden" &&
					isReachableDeferredTool(tool, activeUnnamespaced, {
						hasToolSearch,
						hasCodemode,
					}),
			)
			.map((tool) => tool.name),
	);
	return {
		active,
		unnamespaced,
		activeUnnamespaced,
		deferredUnnamespaced,
	};
}
export function ownerQuestionRegistered(pi: ToolRegistry): boolean {
	return toolFacts(pi).unnamespaced.has(OWNER_QUESTION_TOOL);
}
