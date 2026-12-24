export type HandoffMode = "off" | "shadow" | "active";

export type HandoffThinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type HandoffConfigSource = "default" | "global" | "project" | "env" | "session";

export type HandoffConfig = {
	readonly mode: HandoffMode;
	readonly writer: string;
	readonly thinking: HandoffThinking;
	readonly maxOwnerTurns: number;
	readonly maxAnchorChars: number;
	readonly maxDigestChars: number;
	readonly minIntervalRuns: number;
	readonly minOwnerChars: number;
	readonly updateOnFileChanges: boolean;
};

export type HandoffConfigResolution = {
	readonly config: HandoffConfig;
	readonly source: HandoffConfigSource;
	readonly warnings: readonly string[];
};

export type AnchorTag = "root" | "correction" | "answer" | "recent" | "latest";

export type SelectedAnchorRecord = {
	readonly id: string;
	readonly timestamp: string;
	readonly tag: AnchorTag;
	readonly label: string;
	readonly text: string;
	readonly chars: number;
	readonly clipped: boolean;
};

export type PrunedAnchorRecord = {
	readonly id: string;
	readonly timestamp: string;
	readonly chars: number;
	readonly isCorrection: boolean;
	readonly preview: string;
};

export type HandoffAnchorSelection = {
	readonly anchors: readonly SelectedAnchorRecord[];
	readonly pruned: readonly PrunedAnchorRecord[];
	readonly totalOwnerTurns: number;
	readonly keptOwnerTurns: number;
	readonly prunedOwnerTurns: number;
	readonly prunedCorrectionCount: number;
	readonly anchorChars: number;
	readonly clippedTurns: number;
	readonly latestOwnerTurn?: SelectedAnchorRecord | undefined;
};

export type ObservedArtifacts = {
	readonly touchedNotes: readonly string[];
	readonly changedFiles: readonly string[];
};

export type RunTriggerReason =
	| "owner-correction"
	| "owner-request"
	| "work-progressed"
	| "owner-ack"
	| "interval-throttled"
	| "no-material-change"
	| "aborted-run";

export type RunTriggerDecision = {
	readonly decision: "trigger" | "skip";
	readonly reason: RunTriggerReason;
	readonly latestOwnerText?: string | undefined;
	readonly latestAssistantText?: string | undefined;
	readonly changedFiles: readonly string[];
	readonly touchedNotes: readonly string[];
};

export type HandoffSnapshot = {
	readonly version: 1;
	readonly sessionId: string;
	readonly branchLeafId: string;
	readonly ancestryIds: readonly string[];
	readonly updatedAt: string;
	readonly mode: HandoffMode;
	readonly writer: string;
	readonly thinking: HandoffThinking;
	readonly selection: HandoffAnchorSelection;
	readonly observed: ObservedArtifacts;
	readonly digest?: string | undefined;
	readonly digestUpdatedAt?: string | undefined;
	readonly digestWriter?: string | undefined;
	readonly digestAddsRestrictionTerms?: boolean | undefined;
};

export type HandoffTelemetryDecision = "triggered" | "skipped" | "error" | "aborted";

export type HandoffTelemetryRecord = {
	readonly version: 1;
	readonly timestamp: string;
	readonly sessionId: string;
	readonly projectHash: string;
	readonly branchLeafId: string;
	readonly mode: HandoffMode;
	readonly writerRequested: string;
	readonly writerResolved?: string | undefined;
	readonly thinkingRequested: HandoffThinking;
	readonly decision: HandoffTelemetryDecision;
	readonly reason: string;
	readonly totalOwnerTurns: number;
	readonly keptOwnerTurns: number;
	readonly prunedOwnerTurns: number;
	readonly prunedCorrectionCount: number;
	readonly anchorChars: number;
	readonly digestChars: number;
	readonly digestAddsRestrictionTerms: boolean;
	readonly elapsedMs: number;
	readonly inputTokens?: number | undefined;
	readonly outputTokens?: number | undefined;
	readonly totalTokens?: number | undefined;
	readonly costUsd?: number | undefined;
	readonly errorKind?: string | undefined;
};

export type SessionTelemetrySummary = {
	readonly runs: number;
	readonly triggered: number;
	readonly skipped: number;
	readonly errors: number;
	readonly driftFlags: number;
	readonly totalTokens: number;
	readonly totalCostUsd: number;
	readonly lastReason?: string | undefined;
	readonly lastDecision?: HandoffTelemetryDecision | undefined;
};

export type DigestWriterInput = {
	readonly previousDigest?: string | undefined;
	readonly latestOwnerTurn?: string | undefined;
	readonly latestAssistantText?: string | undefined;
	readonly touchedNotes: readonly string[];
	readonly changedFiles: readonly string[];
	readonly maxDigestChars: number;
};

export type DigestWriterResult =
	| {
			readonly kind: "ok";
			readonly digest: string;
			readonly model: string;
			readonly elapsedMs: number;
			readonly inputTokens?: number | undefined;
			readonly outputTokens?: number | undefined;
			readonly totalTokens?: number | undefined;
			readonly costUsd?: number | undefined;
	  }
	| { readonly kind: "skipped"; readonly reason: string }
	| { readonly kind: "aborted" }
	| { readonly kind: "error"; readonly errorKind: string };
