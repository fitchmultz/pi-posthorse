import { isRecord, unknownArray } from "./core-contracts.ts";

export const POSTHORSE_PEER_PROTOCOL = "posthorse-peer@1";
export const POSTHORSE_CAPABILITIES_REQUEST = "pi-posthorse:capabilities:request";
export const POSTHORSE_CAPABILITIES_REPLY = "pi-posthorse:capabilities:reply";

export type PosthorseHostKind = "coding-agent" | "coding-agent-tool-host" | "durable" | "roam";
export type ProviderSummaryCapability = "persist-block" | "unsupported";
export type DurableCompactionMode = "automatic" | "all" | "off";
export type PosthorsePeerHistoryCapability = {
	readonly owner: "host" | "roam-context";
	readonly toolNames: readonly string[];
	readonly codeModeNamespace?: string;
};
export type PosthorsePeerHandoffCapability = {
	readonly owner: "host" | "roam-context";
	readonly toolName: string;
	readonly mode: "direct" | "codemode";
	readonly respectsSwitch?: true;
};
export type PosthorsePeerNotesCapability = {
	readonly owner: "host" | "posthorse-docs";
	readonly toolName?: string;
};
export type PosthorseContextBudgetSnapshot = {
	readonly contextWindow?: number;
	readonly reserveTokens?: number;
	readonly keepRecentTokens?: number;
	readonly enabled?: boolean;
};
export type PosthorsePeerCapabilitiesV1 = {
	readonly protocol: typeof POSTHORSE_PEER_PROTOCOL;
	readonly hostKind: PosthorseHostKind;
	readonly compaction?: {
		readonly mode?: DurableCompactionMode;
		readonly providerSummary?: ProviderSummaryCapability;
	};
	readonly history?: PosthorsePeerHistoryCapability;
	readonly handoff?: PosthorsePeerHandoffCapability;
	readonly notes?: PosthorsePeerNotesCapability;
	readonly toolHostOnly?: boolean;
	readonly sectionKey?: string;
	readonly contextBudget?: PosthorseContextBudgetSnapshot;
};
export type NegotiatedPosthorseComposition = {
	readonly hostKind: PosthorseHostKind;
	readonly providerSummaryEnabled: boolean;
	readonly compactionMode: DurableCompactionMode;
	readonly registerNotesTool: boolean;
	readonly notesToolName: string;
	readonly registerHistoryTool: boolean;
	readonly historyToolName: "history";
	readonly historyDelegateTools: readonly string[];
	readonly registerResetTool: boolean;
	readonly resetToolName: "new_context";
	readonly resetDelegateTool: string | undefined;
	readonly registerContextRemainingTool: boolean;
	readonly sectionKey: string;
	readonly directTools: boolean;
};

function nonEmptyString(value: unknown): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

function validHistory(history: unknown): boolean {
	if (history === undefined) {
		return true;
	}
	if (
		!isRecord(history) ||
		(history.owner !== "host" && history.owner !== "roam-context") ||
		(history.codeModeNamespace !== undefined && !nonEmptyString(history.codeModeNamespace))
	) {
		return false;
	}
	const toolNames = unknownArray(history.toolNames);
	if (toolNames === undefined) {
		return false;
	}
	for (let index = 0; index < toolNames.length; index++) {
		if (!Object.hasOwn(toolNames, index) || !nonEmptyString(toolNames[index])) {
			return false;
		}
	}
	return true;
}

function validNotes(notes: unknown): boolean {
	return (
		notes === undefined ||
		(isRecord(notes) &&
			(notes.owner === "host" || notes.owner === "posthorse-docs") &&
			(notes.toolName === undefined || nonEmptyString(notes.toolName)))
	);
}

function validHandoff(handoff: unknown): boolean {
	return (
		handoff === undefined ||
		(isRecord(handoff) &&
			(handoff.owner === "host" || handoff.owner === "roam-context") &&
			nonEmptyString(handoff.toolName) &&
			(handoff.mode === "direct" || handoff.mode === "codemode") &&
			(handoff.respectsSwitch === undefined || handoff.respectsSwitch === true))
	);
}

function validCompaction(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			(value.mode === undefined ||
				value.mode === "automatic" ||
				value.mode === "all" ||
				value.mode === "off") &&
			(value.providerSummary === undefined ||
				value.providerSummary === "persist-block" ||
				value.providerSummary === "unsupported"))
	);
}

function validBudget(value: unknown): boolean {
	if (value === undefined) {
		return true;
	}
	if (!isRecord(value)) {
		return false;
	}
	const { enabled, contextWindow, reserveTokens, keepRecentTokens } = value;
	return (
		(enabled === undefined || typeof enabled === "boolean") &&
		(contextWindow === undefined ||
			(typeof contextWindow === "number" &&
				Number.isInteger(contextWindow) &&
				contextWindow > 0)) &&
		[reserveTokens, keepRecentTokens].every(
			(tokens) =>
				tokens === undefined ||
				(typeof tokens === "number" && Number.isInteger(tokens) && tokens >= 0),
		)
	);
}

function validHostKind(value: unknown): boolean {
	return (
		value === "coding-agent" ||
		value === "coding-agent-tool-host" ||
		value === "durable" ||
		value === "roam"
	);
}
export function assertSupportedPeerProtocol(
	peer: unknown,
): asserts peer is PosthorsePeerCapabilitiesV1 {
	if (!isRecord(peer) || peer.protocol !== POSTHORSE_PEER_PROTOCOL) {
		throw new Error(
			`Unsupported Posthorse peer protocol. Expected ${POSTHORSE_PEER_PROTOCOL}.`,
		);
	}
	const { hostKind, toolHostOnly, sectionKey } = peer;
	if (!validHostKind(hostKind)) {
		throw new Error("Unsupported Posthorse peer hostKind.");
	}
	if (
		!validHistory(peer.history) ||
		!validNotes(peer.notes) ||
		!validHandoff(peer.handoff) ||
		!validCompaction(peer.compaction) ||
		!validBudget(peer.contextBudget) ||
		(toolHostOnly !== undefined && typeof toolHostOnly !== "boolean") ||
		(sectionKey !== undefined && !nonEmptyString(sectionKey))
	) {
		throw new Error("Invalid Posthorse peer capabilities.");
	}
}

export function createDefaultPeerCapabilities(
	hostKind: PosthorseHostKind,
): PosthorsePeerCapabilitiesV1 {
	const defaults: PosthorsePeerCapabilitiesV1 = {
		protocol: POSTHORSE_PEER_PROTOCOL,
		hostKind,
		compaction: {
			providerSummary: hostKind === "coding-agent" ? "persist-block" : "unsupported",
		},
	};
	if (hostKind !== "roam") {
		return defaults;
	}
	return {
		...defaults,
		history: {
			owner: "roam-context",
			toolNames: ["pi__context__tools__search", "pi__context__tools__read"],
			codeModeNamespace: "pi__context__tools",
		},
		handoff: {
			owner: "roam-context",
			toolName: "handoff",
			mode: "direct",
			respectsSwitch: true,
		},
	};
}

export function negotiatePosthorseComposition(
	peer: PosthorsePeerCapabilitiesV1,
): NegotiatedPosthorseComposition;
export function negotiatePosthorseComposition(peer: unknown): NegotiatedPosthorseComposition {
	assertSupportedPeerProtocol(peer);
	const toolHost = peer.toolHostOnly === true || peer.hostKind === "coding-agent-tool-host";
	const { history, notes, compaction = {}, handoff } = peer;
	return {
		hostKind: peer.hostKind,
		providerSummaryEnabled:
			!toolHost &&
			peer.hostKind === "coding-agent" &&
			compaction.mode !== "off" &&
			compaction.providerSummary !== "unsupported",
		compactionMode: toolHost ? "off" : (compaction.mode ?? "automatic"),
		registerNotesTool: notes?.owner !== "host",
		notesToolName: notes?.toolName ?? "notes",
		registerHistoryTool: history === undefined,
		historyToolName: "history",
		historyDelegateTools: history === undefined ? [] : [...history.toolNames],
		registerResetTool: !toolHost && handoff === undefined,
		resetToolName: "new_context",
		resetDelegateTool: handoff?.toolName,
		registerContextRemainingTool: !toolHost,
		sectionKey: peer.sectionKey ?? "posthorse",
		directTools: peer.hostKind === "roam",
	};
}
