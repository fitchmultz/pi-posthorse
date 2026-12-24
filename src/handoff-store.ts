import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { isRecord, presentText } from "./contracts.ts";
import { publishFile } from "./files.ts";
import { handoffModeSchema, handoffThinkingSchema } from "./handoff-config.ts";
import type {
	HandoffAnchorSelection,
	HandoffSnapshot,
	HandoffTelemetryRecord,
	ObservedArtifacts,
	SessionTelemetrySummary,
} from "./handoff-types.ts";
import { codePointBoundary } from "./message-text.ts";

export function projectHashFor(rootPath: string): string {
	return hash("sha256", rootPath).slice(0, 16);
}

export function sessionFileKey(sessionId: string): string {
	const prefix = sessionId.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
	return `${prefix}-${hash("sha256", sessionId).slice(0, 8)}`;
}

function cacheDir(agentDir: string): string {
	return join(agentDir, "cache", "posthorse");
}

function telemetryPath(agentDir: string): string {
	return join(cacheDir(agentDir), "handoff-telemetry.jsonl");
}

export function handoffPaths(
	agentDir: string,
	projectRoot: string,
	sessionId: string,
): {
	readonly dir: string;
	readonly markdownPath: string;
	readonly jsonPath: string;
	readonly telemetryPath: string;
	readonly projectHash: string;
} {
	const projectHash = projectHashFor(projectRoot);
	const dir = join(cacheDir(agentDir), "handoffs", projectHash);
	const key = sessionFileKey(sessionId);
	return {
		dir,
		markdownPath: join(dir, `${key}.md`),
		jsonPath: join(dir, `${key}.json`),
		telemetryPath: telemetryPath(agentDir),
		projectHash,
	};
}

function renderOwnerTurns({ anchors, pruned }: HandoffAnchorSelection): string {
	const blocks = ["## Owner instructions (verbatim, authoritative)"];
	if (anchors.length === 0) {
		blocks.push("No direct owner instructions recorded yet.");
	}
	for (const anchor of anchors.toSorted((a, b) => a.timestamp.localeCompare(b.timestamp))) {
		const { id, label, tag, timestamp, clipped, text } = anchor;
		blocks.push(
			`### [${id}] ${label} (${tag}, ${timestamp})${clipped ? " [clipped]" : ""}`,
			text,
		);
	}
	if (pruned.length > 0) {
		blocks.push("### Earlier owner turns (pruned; read with history)");
		blocks.push(
			pruned
				.map(
					({ id, timestamp, chars, isCorrection, preview }) =>
						`- [${id}] ${timestamp} (${chars} chars${isCorrection ? ", correction" : ""}): ${preview}`,
				)
				.join("\n"),
		);
	}
	return blocks.join("\n\n");
}

function renderObserved({ touchedNotes, changedFiles }: ObservedArtifacts): string {
	const items = [
		...touchedNotes.map((note) => `- Note: ${note}`),
		...changedFiles.map((file) => `- File: ${file}`),
	];
	return items.length === 0 ? "None observed yet." : items.join("\n");
}

export function renderHandoffMarkdown(snapshot: HandoffSnapshot): string {
	const { sessionId, branchLeafId, mode, writer, updatedAt, selection, observed } = snapshot;
	const blocks = [
		"# Posthorse handoff snapshot",
		`Session: ${sessionId} · Leaf: ${branchLeafId} · Mode: ${mode} · Writer: ${writer} · Updated: ${updatedAt}`,
		renderOwnerTurns(selection),
		"## Observed files and notes (verify before acting)",
		renderObserved(observed),
	];
	const digest = presentText(snapshot.digest?.trim());
	if (digest !== undefined) {
		blocks.push(
			"## Working status (non-authoritative digest)",
			`> Generated digest (${snapshot.digestWriter ?? writer}). If anything here conflicts with the verbatim owner instructions above or live files, follow the verbatim instructions and verify in files.`,
			digest,
		);
	}
	return `${blocks.join("\n\n")}\n`;
}

const digestHeader =
	"Optional working-status digest (non-authoritative; follow verbatim owner inputs above and verify in files):\n";

export function formatActiveRolloverDigest(
	snapshot: HandoffSnapshot,
	maxChars: number,
): string | undefined {
	const digest = presentText(snapshot.digest?.trim());
	if (digest === undefined || maxChars < 160) {
		return undefined;
	}
	const available = maxChars - digestHeader.length;
	if (digest.length <= available) {
		return digestHeader + digest;
	}
	return `${digestHeader}${digest.slice(0, codePointBoundary(digest, available - 1))}…`;
}

const count = Type.Integer({ minimum: 0 });
const anchorFields = { id: Type.String(), timestamp: Type.String(), chars: count };
const anchorSchema = Type.Object({
	...anchorFields,
	tag: Type.Enum(["root", "correction", "answer", "recent", "latest"]),
	label: Type.String(),
	text: Type.String(),
	clipped: Type.Boolean(),
});
const selectionCounts = {
	totalOwnerTurns: count,
	keptOwnerTurns: count,
	prunedOwnerTurns: count,
	prunedCorrectionCount: count,
	anchorChars: count,
};
const recordFields = {
	version: Type.Literal(1),
	sessionId: Type.String(),
	branchLeafId: Type.String(),
	mode: handoffModeSchema,
};
const snapshotSchema = Type.Object({
	...recordFields,
	ancestryIds: Type.Array(Type.String()),
	updatedAt: Type.String(),
	writer: Type.String(),
	thinking: handoffThinkingSchema,
	selection: Type.Object({
		...selectionCounts,
		anchors: Type.Array(anchorSchema),
		pruned: Type.Array(
			Type.Object({ ...anchorFields, isCorrection: Type.Boolean(), preview: Type.String() }),
		),
		clippedTurns: count,
		latestOwnerTurn: Type.Optional(anchorSchema),
	}),
	observed: Type.Object({
		touchedNotes: Type.Array(Type.String()),
		changedFiles: Type.Array(Type.String()),
	}),
	digest: Type.Optional(Type.String()),
	digestUpdatedAt: Type.Optional(Type.String()),
	digestWriter: Type.Optional(Type.String()),
	digestAddsRestrictionTerms: Type.Optional(Type.Boolean()),
});

export function readHandoffSnapshot(
	agentDir: string,
	projectRoot: string,
	sessionId: string,
): HandoffSnapshot | undefined {
	try {
		const { jsonPath } = handoffPaths(agentDir, projectRoot, sessionId);
		const value: unknown = JSON.parse(readFileSync(jsonPath, "utf8"));
		return Check(snapshotSchema, value) && value.sessionId === sessionId ? value : undefined;
	} catch {
		return undefined;
	}
}

async function publishPrivateFile(path: string, content: string): Promise<void> {
	await publishFile(path, content);
	// publishFile preserves existing permissions and honors the umask for new files.
	if (process.platform !== "win32") {
		await chmod(path, 0o600);
	}
}

export async function writeHandoffSnapshot(
	agentDir: string,
	projectRoot: string,
	snapshot: HandoffSnapshot,
): Promise<{ readonly markdownPath: string; readonly jsonPath: string }> {
	const { dir, markdownPath, jsonPath } = handoffPaths(agentDir, projectRoot, snapshot.sessionId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await publishPrivateFile(jsonPath, `${JSON.stringify(snapshot, null, 2)}\n`);
	await publishPrivateFile(markdownPath, renderHandoffMarkdown(snapshot));
	return { markdownPath, jsonPath };
}

export async function appendHandoffTelemetry(
	agentDir: string,
	record: HandoffTelemetryRecord,
): Promise<void> {
	const path = telemetryPath(agentDir);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

const telemetrySchema = Type.Object({
	...recordFields,
	...selectionCounts,
	timestamp: Type.String(),
	projectHash: Type.String(),
	writerRequested: Type.String(),
	writerResolved: Type.Optional(Type.String()),
	thinkingRequested: handoffThinkingSchema,
	decision: Type.Enum(["triggered", "skipped", "error", "aborted"]),
	reason: Type.String(),
	digestChars: count,
	digestAddsRestrictionTerms: Type.Boolean(),
	elapsedMs: Type.Number(),
	inputTokens: Type.Optional(count),
	outputTokens: Type.Optional(count),
	totalTokens: Type.Optional(count),
	costUsd: Type.Optional(Type.Number()),
	errorKind: Type.Optional(Type.String()),
});

function sessionRecord(line: string, sessionId: string): HandoffTelemetryRecord | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) && value.sessionId === sessionId && Check(telemetrySchema, value)
			? value
			: undefined;
	} catch {
		return undefined;
	}
}

export function readSessionTelemetrySummary(
	agentDir: string,
	sessionId: string,
): SessionTelemetrySummary {
	const summary = {
		runs: 0,
		triggered: 0,
		skipped: 0,
		errors: 0,
		driftFlags: 0,
		totalTokens: 0,
		totalCostUsd: 0,
	};
	let contents: string;
	try {
		contents = readFileSync(telemetryPath(agentDir), "utf8");
	} catch {
		return summary;
	}
	let last: HandoffTelemetryRecord | undefined;
	for (const line of contents.split("\n")) {
		const record = sessionRecord(line, sessionId);
		if (record === undefined) {
			continue;
		}
		last = record;
		summary.runs++;
		summary.triggered += Number(record.decision === "triggered");
		summary.skipped += Number(record.decision === "skipped");
		summary.errors += Number(record.decision === "error");
		summary.driftFlags += Number(record.digestAddsRestrictionTerms);
		summary.totalTokens +=
			record.totalTokens ?? (record.inputTokens ?? 0) + (record.outputTokens ?? 0);
		summary.totalCostUsd += record.costUsd ?? 0;
	}
	return last === undefined
		? summary
		: { ...summary, lastReason: last.reason, lastDecision: last.decision };
}
