import { isAbsolute } from "node:path";
import type { TranscriptMessages } from "@earendil-works/pi-ai";
import type {
	ContextEventResult,
	ContextWithSystemEvent,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
} from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-coding-agent";
import {
	OWNER_QUESTION_TOOL,
	isRecord,
	presentText,
	type EntryLike,
	type Immutable,
	type ProjectedEntry,
} from "./contracts.ts";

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

export type ReplyBlock = {
	readonly quote: string;
	readonly reply: string;
	readonly parts?: readonly { readonly quote: string | null; readonly reply: string }[];
};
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
export function sessionAgentDir(manager: ExtensionContext["sessionManager"]): string {
	if (hasDirectoryGetter(manager, "getAgentDir")) {
		const dir: unknown = manager.getAgentDir();
		if (typeof dir === "string" && dir !== "") {
			return dir;
		}
	}
	return sdk.getAgentDir();
}
type BlobHost = {
	readonly readJournalImageBlob: (
		file: string,
		ref: string,
		options: { readonly agentDir: string; readonly customSessionDir?: string | undefined },
	) => unknown;
};
function hasBlobReader(host: unknown): host is BlobHost {
	return isRecord(host) && typeof host.readJournalImageBlob === "function";
}
/** Only the loaded host knows the blob store layout and integrity checks. Never open the journal. */
export function journalImageReader(
	manager: ExtensionContext["sessionManager"],
	file: string,
	host: unknown = sdk,
): (ref: string) => string | undefined {
	return (ref) => {
		if (!hasBlobReader(host)) {
			return;
		}
		try {
			const customSessionDir: unknown = hasDirectoryGetter(manager, "getCustomSessionDir")
				? manager.getCustomSessionDir()
				: manager.getSessionDir();
			const data = host.readJournalImageBlob(file, ref, {
				agentDir: sessionAgentDir(manager),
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
export type RecoveryEvidenceRequest = Readonly<{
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
	if (result.error !== undefined) {
		throw new Error(
			typeof result.error === "string" && result.error !== ""
				? result.error
				: INVALID_EXECUTION_CWD,
		);
	}
	if (typeof result.cwd !== "string" || !isAbsolute(result.cwd) || result.cwd.includes("\0")) {
		throw new Error(INVALID_EXECUTION_CWD);
	}
	return result.cwd;
}
export function queryExecutionCwd(
	events: EventHost | undefined,
	ctx: { readonly cwd: string; readonly sessionManager: unknown },
): ExecutionCwdQuery {
	if (events === undefined) {
		return { active: false, resolve: () => ctx.cwd };
	}
	const request: { sessionManager: unknown; result?: unknown } = {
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
function isReachableDeferredTool(tool: ToolInfo, activeUnnamespaced: ReadonlySet<string>): boolean {
	if (activeUnnamespaced.has(tool.name) || !isDeferredExposure(tool.exposure)) {
		return false;
	}
	const viaSearch = activeUnnamespaced.has("tool_search") && allowsCaller(tool.callers, "model");
	const viaCodemode = activeUnnamespaced.has("codemode") && allowsCaller(tool.callers, "tools");
	return viaSearch || viaCodemode;
}
/** Active tools share names with namespaced registrations, so capabilities read the intersected set. */
export function toolFacts(pi: ToolRegistry): ToolFacts {
	const tools = pi.getAllTools();
	const active = new Set(pi.getActiveTools());
	const unnamespacedTools = tools.filter((tool) => tool.namespace === undefined);
	const unnamespaced = new Set(unnamespacedTools.map((tool) => tool.name));
	const visibleUnnamespaced = new Set(
		unnamespacedTools.filter((tool) => tool.exposure !== "hidden").map((tool) => tool.name),
	);
	const activeUnnamespaced = active.intersection(visibleUnnamespaced);
	const deferredUnnamespaced = new Set(
		unnamespacedTools
			.filter(
				(tool) =>
					tool.exposure !== "hidden" && isReachableDeferredTool(tool, activeUnnamespaced),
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
