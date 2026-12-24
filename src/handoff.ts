import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { EntryLike } from "./contracts.ts";
import type { ProjectionCache } from "./epoch-cache.ts";
import { publishFile } from "./files.ts";
import {
	collectObservedArtifacts,
	evaluateRunTrigger,
	selectVerbatimAnchors,
} from "./handoff-anchors.ts";
import { isDeterministicWriter, parseHandoffMode, resolveHandoffConfig } from "./handoff-config.ts";
import {
	appendHandoffTelemetry,
	formatActiveRolloverDigest,
	handoffPaths,
	projectHashFor,
	readHandoffSnapshot,
	readSessionTelemetrySummary,
	renderHandoffMarkdown,
	writeHandoffSnapshot,
} from "./handoff-store.ts";
import type {
	DigestWriterResult,
	HandoffConfig,
	HandoffConfigResolution,
	HandoffMode,
	HandoffSnapshot,
	HandoffTelemetryRecord,
	RunTriggerDecision,
} from "./handoff-types.ts";
import { showHandoffViewer } from "./handoff-ui.ts";
import {
	detectDigestConstraintDrift,
	generateWorkingDigest,
	type DigestModelCaller,
} from "./handoff-writer.ts";
import {
	ownerQuestionRegistered as ownerQuestionTool,
	queryExecutionCwd,
	sessionAgentDir,
	sessionBranchMetadata,
	sessionProjection,
} from "./host.ts";
import { canonicalPath, notePath, noteRelative } from "./note-scopes.ts";
import type { NotesStore } from "./note-store.ts";

export type HandoffRuntime = {
	readonly activeDigestForRollover: (
		ctx: ExtensionContext,
		entries: readonly EntryLike[],
		maxChars: number,
	) => string | undefined;
	readonly flush: () => Promise<void>;
};

type Options = {
	readonly projection?: ProjectionCache | undefined;
	readonly env?: Readonly<Record<string, string | undefined>> | undefined;
	readonly callModel?: DigestModelCaller | undefined;
};

type Session = HandoffConfigResolution & {
	readonly ctx: ExtensionContext;
	readonly sessionId: string;
	readonly agentDir: string;
	readonly cwd: string;
};

type Branch = Session & {
	readonly projectRoot: string;
	readonly notes: ReturnType<NotesStore["recovery"]>;
	readonly entries: readonly EntryLike[];
};

type CompletedDigest = Extract<DigestWriterResult, { kind: "ok" }>;

type RefreshAction =
	| { readonly action: "generate"; readonly signal: AbortSignal }
	| { readonly action: "save" | "record"; readonly signal?: undefined };

type Refresh = RefreshAction & {
	readonly branch: Branch;
	readonly trigger: RunTriggerDecision;
	readonly snapshot: HandoffSnapshot;
};

const choices = ["status", "off", "shadow", "active", "show", "update", "export"];
const usage = "Usage: /posthorse-handoff [status|off|shadow|active|show|update|export [path]]";

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" = "info"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	} else if (level === "info") {
		console.info(message);
	} else {
		console.error(message);
	}
}

function safeCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
	try {
		return queryExecutionCwd(pi.events, ctx).resolve();
	} catch {
		return ctx.cwd;
	}
}

function loadBranch(session: Session, notes: NotesStore, entries: readonly EntryLike[]): Branch {
	const recovery = notes.recovery(session.ctx);
	const projectRoot =
		recovery.binding?.root ?? recovery.destination ?? canonicalPath(session.cwd);
	return { ...session, projectRoot, entries, notes: recovery };
}

function readBranchSnapshot(branch: Branch): HandoffSnapshot | undefined {
	const { agentDir, projectRoot, sessionId, entries } = branch;
	const saved = readHandoffSnapshot(agentDir, projectRoot, sessionId);
	return saved !== undefined && entries.some(({ id }) => id === saved.branchLeafId)
		? saved
		: undefined;
}

function capture(branch: Branch, pi: ExtensionAPI, projection: ProjectionCache | undefined) {
	const { ctx, entries, config, cwd, notes, sessionId } = branch;
	const projected = projection?.read(ctx).entries ?? sessionProjection(ctx.sessionManager);
	const ownerQuestionRegistered = ownerQuestionTool(pi);
	const selection = selectVerbatimAnchors(entries, projected, {
		ownerQuestionRegistered,
		maxOwnerTurns: config.maxOwnerTurns,
		maxAnchorChars: config.maxAnchorChars,
	});
	const snapshot: HandoffSnapshot = {
		version: 1,
		sessionId,
		branchLeafId: ctx.sessionManager.getLeafId() ?? "",
		updatedAt: new Date().toISOString(),
		mode: config.mode,
		writer: config.writer,
		thinking: config.thinking,
		selection,
		observed: collectObservedArtifacts(entries, { cwd, replayCwd: ctx.cwd, notes }),
	};
	return { snapshot, projected, ownerQuestionRegistered };
}

function carryDigest(
	snapshot: HandoffSnapshot,
	previous: HandoffSnapshot | undefined,
): HandoffSnapshot {
	if (previous?.digest === undefined) {
		return snapshot;
	}
	const { digest, digestWriter, digestUpdatedAt, digestAddsRestrictionTerms } = previous;
	return { ...snapshot, digest, digestWriter, digestUpdatedAt, digestAddsRestrictionTerms };
}

function snapshotSummary(snapshot: HandoffSnapshot): string {
	const { anchors, keptOwnerTurns, prunedOwnerTurns } = snapshot.selection;
	const bytes = anchors.reduce((sum, anchor) => sum + Buffer.byteLength(anchor.text), 0);
	return `${keptOwnerTurns} kept, ${prunedOwnerTurns} pruned · anchors ${bytes} bytes · digest ${Buffer.byteLength(snapshot.digest ?? "")} bytes`;
}

function notifyMode(session: Session, mode: HandoffMode, message: string): void {
	if (mode === "active" && isDeterministicWriter(session.config.writer)) {
		notify(
			session.ctx,
			`${message}\nThe writer is still "deterministic". Automatic rollovers won't include a new working digest until you set "writer" to "active-model" or "provider/model-id".`,
			"warning",
		);
		return;
	}
	notify(session.ctx, message);
}

function reportStatus(branch: Branch): void {
	const { agentDir, sessionId, config, source } = branch;
	const previous = readBranchSnapshot(branch);
	const stats = readSessionTelemetrySummary(agentDir, sessionId);
	notifyMode(
		branch,
		config.mode,
		[
			`Posthorse handoff: ${config.mode} (${source})`,
			`Writer: ${config.writer} · thinking: ${config.thinking}`,
			previous === undefined ? "No snapshot on this branch." : snapshotSummary(previous),
			`${stats.runs} runs · ${stats.triggered} triggered · ${stats.skipped} skipped · ${stats.errors} errors · ${stats.driftFlags} drift flags`,
			`${stats.totalTokens} tokens · $${stats.totalCostUsd.toFixed(4)}`,
		].join("\n"),
	);
}

async function exportNote(
	notes: NotesStore,
	ctx: ExtensionContext,
	relative: string,
	markdown: string,
): Promise<void> {
	const session = await notes.get(ctx);
	const { root, scope } = session.binding;
	const target = notePath(session.binding, relative);
	await withFileMutationQueue(target, async () => {
		await session.prepareWrite();
		mkdirSync(dirname(target), { recursive: true });
		await publishFile(target, markdown);
		session.record(
			[{ root, scope, path: relative, kind: "write" }],
			notes.call(`posthorse-handoff:${randomUUID()}`),
		);
	});
	notify(ctx, `Posthorse handoff exported to ${relative}`);
}

function telemetry(run: Refresh, result: DigestWriterResult): HandoffTelemetryRecord {
	const { snapshot, branch, trigger } = run;
	const { sessionId, branchLeafId, mode, writer, thinking, selection } = snapshot;
	const {
		totalOwnerTurns,
		keptOwnerTurns,
		prunedOwnerTurns,
		prunedCorrectionCount,
		anchorChars,
	} = selection;
	const record: HandoffTelemetryRecord = {
		version: 1,
		timestamp: new Date().toISOString(),
		sessionId,
		projectHash: projectHashFor(branch.projectRoot),
		branchLeafId,
		mode,
		writerRequested: writer,
		thinkingRequested: thinking,
		decision: trigger.decision === "skip" ? "skipped" : "triggered",
		reason: trigger.reason,
		totalOwnerTurns,
		keptOwnerTurns,
		prunedOwnerTurns,
		prunedCorrectionCount,
		anchorChars,
		digestChars: snapshot.digest?.length ?? 0,
		digestAddsRestrictionTerms: snapshot.digestAddsRestrictionTerms ?? false,
		elapsedMs: 0,
	};
	switch (result.kind) {
		case "ok": {
			const { model, elapsedMs, inputTokens, outputTokens, totalTokens, costUsd } = result;
			return {
				...record,
				writerResolved: model,
				elapsedMs,
				inputTokens,
				outputTokens,
				totalTokens,
				costUsd,
			};
		}
		case "error":
			return { ...record, decision: "error", errorKind: result.errorKind };
		case "aborted":
			return { ...record, decision: "aborted" };
		case "skipped":
			return record;
	}
}

function isSameOrNewerLeaf(
	live: readonly { readonly id?: string | undefined }[],
	runLeafId: string,
	diskLeafId: string | undefined,
): boolean {
	if (diskLeafId === undefined) {
		return false;
	}
	if (runLeafId === "") {
		return diskLeafId === "" || live.some(({ id }) => id === diskLeafId);
	}
	const runIdx = live.findIndex(({ id }) => id === runLeafId);
	return runIdx !== -1 && live.findIndex(({ id }) => id === diskLeafId) >= runIdx;
}

function mergeDigest(run: Refresh, result: CompletedDigest): HandoffSnapshot | undefined {
	if (run.signal?.aborted !== false) {
		return;
	}
	const { agentDir, projectRoot, sessionId, ctx } = run.branch;
	const onDisk = readHandoffSnapshot(agentDir, projectRoot, sessionId);
	const live = sessionBranchMetadata(ctx.sessionManager);
	const runLeafId = run.snapshot.branchLeafId;
	if (runLeafId !== "" && !live.some(({ id }) => id === runLeafId)) {
		return;
	}
	const base =
		onDisk !== undefined && isSameOrNewerLeaf(live, runLeafId, onDisk.branchLeafId)
			? onDisk
			: run.snapshot;
	return withDigest(base, result);
}

async function save<Snapshot extends HandoffSnapshot | undefined>(
	branch: Branch,
	prepare: () => Snapshot,
): Promise<Snapshot> {
	const { agentDir, projectRoot, sessionId } = branch;
	const { jsonPath } = handoffPaths(agentDir, projectRoot, sessionId);
	// Each side keeps the other's latest contribution, regardless of which write runs first.
	return withFileMutationQueue(jsonPath, async () => {
		const snapshot = prepare();
		if (snapshot !== undefined) {
			await writeHandoffSnapshot(agentDir, projectRoot, snapshot);
		}
		return snapshot;
	});
}

async function refreshDigest(
	run: Refresh,
	callModel: DigestModelCaller | undefined,
): Promise<DigestWriterResult> {
	const { branch, trigger, snapshot } = run;
	const { config, ctx } = branch;
	if (run.action !== "generate") {
		return { kind: "skipped", reason: trigger.reason };
	}
	return generateWorkingDigest({
		ctx,
		config,
		signal: run.signal,
		callModel,
		input: {
			previousDigest: snapshot.digest,
			latestOwnerTurn: trigger.latestOwnerText,
			latestAssistantText: trigger.latestAssistantText,
			changedFiles: snapshot.observed.changedFiles,
			touchedNotes: snapshot.observed.touchedNotes,
			maxDigestChars: config.maxDigestChars,
		},
	});
}

function withDigest(snapshot: HandoffSnapshot, result: CompletedDigest): HandoffSnapshot {
	return {
		...snapshot,
		digest: result.digest,
		digestUpdatedAt: new Date().toISOString(),
		digestWriter: result.model,
		digestAddsRestrictionTerms: detectDigestConstraintDrift(
			result.digest,
			snapshot.selection.anchors,
		),
	};
}

export function registerHandoff(
	pi: ExtensionAPI,
	notes: NotesStore,
	options: Options = {},
): HandoffRuntime {
	const pendingTasks = new Set<Promise<HandoffSnapshot | undefined>>();
	const warned = new Set<string>();
	let currentId: string | undefined;
	let sessionOverride: Partial<HandoffConfig> | undefined;
	let lastSettledLeafId: string | undefined;
	let runsSinceDigest = 0;
	let activeWriter: AbortController | undefined;

	function reset(id: string | undefined): void {
		activeWriter?.abort();
		activeWriter = undefined;
		lastSettledLeafId = undefined;
		runsSinceDigest = 0;
		if (id !== currentId || id === undefined) {
			currentId = id;
			sessionOverride = undefined;
			warned.clear();
		}
	}

	function warnOnce(ctx: ExtensionContext, message: string): void {
		if (!warned.has(message)) {
			warned.add(message);
			notify(ctx, message, "warning");
		}
	}

	function resolve(ctx: ExtensionContext): Session {
		const sessionId = ctx.sessionManager.getSessionId();
		if (sessionId !== currentId) {
			reset(sessionId);
		}
		const agentDir = sessionAgentDir(ctx.sessionManager);
		const cwd = safeCwd(pi, ctx);
		const projectTrusted =
			typeof Reflect.get(ctx, "isProjectTrusted") === "function" && ctx.isProjectTrusted();
		const settings = resolveHandoffConfig({
			agentDir,
			cwd,
			projectTrusted,
			env: options.env,
			sessionOverride,
		});
		for (const warning of settings.warnings) {
			warnOnce(ctx, warning);
		}
		return { ...settings, ctx, sessionId, agentDir, cwd };
	}

	function failure(ctx: ExtensionContext, error: unknown): void {
		warnOnce(
			ctx,
			`Posthorse handoff: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	async function persist(run: Refresh): Promise<HandoffSnapshot> {
		const { branch, signal } = run;
		const prepare = () => carryDigest(run.snapshot, readBranchSnapshot(branch));
		let snapshot = run.action === "record" ? prepare() : await save(branch, prepare);
		let reported = snapshot;
		const result = await refreshDigest({ ...run, snapshot }, options.callModel);
		let outcome = result;
		if (result.kind === "ok") {
			const merged = await save(branch, () => mergeDigest(run, result));
			if (merged === undefined) {
				outcome = { kind: "aborted" };
			} else {
				snapshot = merged;
				reported = withDigest(run.snapshot, result);
				if (activeWriter?.signal === signal) {
					runsSinceDigest = 0;
				}
			}
		} else if (result.kind === "error" && activeWriter?.signal === signal) {
			warnOnce(
				branch.ctx,
				`Posthorse handoff: digest unavailable (${result.errorKind}). Verbatim instructions saved.`,
			);
		}
		await appendHandoffTelemetry(
			branch.agentDir,
			telemetry({ ...run, snapshot: reported }, outcome),
		);
		return snapshot;
	}

	function launch(run: Refresh) {
		const task = persist(run)
			.catch((error: unknown): undefined => {
				if (run.signal?.aborted !== true) {
					failure(run.branch.ctx, error);
				}
			})
			.finally(() => {
				pendingTasks.delete(task);
				if (activeWriter?.signal === run.signal) {
					activeWriter = undefined;
				}
			});
		pendingTasks.add(task);
		return { task };
	}

	function planRefresh(trigger: RunTriggerDecision, writer: string): RefreshAction {
		if (trigger.decision === "skip") {
			runsSinceDigest++;
			return { action: trigger.reason === "aborted-run" ? "record" : "save" };
		}
		activeWriter?.abort();
		if (isDeterministicWriter(writer)) {
			activeWriter = undefined;
			runsSinceDigest = 0;
			return { action: "save" };
		}
		activeWriter = new AbortController();
		return { action: "generate", signal: activeWriter.signal };
	}

	function refresh(branch: Branch, aborted: boolean, force: boolean) {
		const { entries, notes: recovery, config, cwd, ctx } = branch;
		const { snapshot, projected, ownerQuestionRegistered } = capture(
			branch,
			pi,
			options.projection,
		);
		const trigger = evaluateRunTrigger(entries, projected, {
			ownerQuestionRegistered,
			cwd,
			replayCwd: ctx.cwd,
			notes: recovery,
			aborted,
			force,
			runsSinceDigest,
			previousLeafId: lastSettledLeafId,
			minIntervalRuns: config.minIntervalRuns,
			updateOnFileChanges: config.updateOnFileChanges,
		});
		if (trigger.reason !== "aborted-run") {
			lastSettledLeafId = snapshot.branchLeafId;
		}
		return launch({ branch, snapshot, trigger, ...planRefresh(trigger, config.writer) });
	}

	function currentBranch(session: Session): Branch {
		return loadBranch(session, notes, sessionBranchMetadata(session.ctx.sessionManager));
	}

	function markdown(session: Session): string {
		const branch = currentBranch(session);
		const previous = readBranchSnapshot(branch);
		const snapshot =
			previous?.branchLeafId === session.ctx.sessionManager.getLeafId()
				? previous
				: carryDigest(capture(branch, pi, options.projection).snapshot, previous);
		return renderHandoffMarkdown(snapshot);
	}

	function setMode(session: Session, mode: HandoffMode): void {
		if (mode === "off") {
			reset(currentId);
		}
		sessionOverride = { mode };
		notifyMode(session, mode, `Posthorse handoff: ${mode}`);
	}

	async function update(session: Session): Promise<void> {
		const { config, ctx } = session;
		const branch = currentBranch(
			config.mode === "off" ? { ...session, config: { ...config, mode: "shadow" } } : session,
		);
		const snapshot = await refresh(branch, false, true).task;
		if (snapshot !== undefined) {
			notify(ctx, `Posthorse handoff updated: ${snapshotSummary(snapshot)}`);
		}
	}

	async function command(args: string, ctx: ExtensionContext): Promise<void> {
		const session = resolve(ctx);
		const input = args.trim();
		const mode = parseHandoffMode(input);
		if (mode !== undefined) {
			setMode(session, mode);
			return;
		}
		switch (input) {
			case "":
				setMode(session, session.config.mode === "off" ? "shadow" : "off");
				return;
			case "status":
				reportStatus(currentBranch(session));
				return;
			case "show":
				await showHandoffViewer(ctx, "Posthorse handoff", markdown(session));
				return;
			case "update":
				await update(session);
				return;
		}
		if (/^export(?:\s|$)/u.test(input)) {
			const path = input.slice("export".length).trim();
			const relative = noteRelative(path === "" ? "handoff.md" : path);
			await exportNote(notes, ctx, relative, markdown(session));
			return;
		}
		notify(ctx, usage, "warning");
	}

	function start(event: { readonly type: string }, ctx: ExtensionContext): void {
		try {
			if (event.type === "session_tree") {
				reset(ctx.sessionManager.getSessionId());
			}
			resolve(ctx);
		} catch (error) {
			failure(ctx, error);
		}
	}
	pi.on("session_start", start);
	pi.on("session_tree", start);
	pi.on("session_shutdown", () => reset(undefined));
	pi.on("agent_settled", (event, ctx) => {
		try {
			const session = resolve(ctx);
			if (session.config.mode === "off") {
				return;
			}
			const leaf = ctx.sessionManager.getLeafId();
			if (leaf !== null && leaf !== "") {
				refresh(currentBranch(session), event.aborted, false);
			}
		} catch (error) {
			failure(ctx, error);
		}
	});
	pi.registerCommand("posthorse-handoff", {
		description:
			"Manage opt-in verbatim-anchored handoffs for this session: status, off, shadow, active, show, update, or export",
		getArgumentCompletions(prefix) {
			const matches = choices.filter((choice) => choice.startsWith(prefix));
			return matches.length === 0 ? null : matches.map((value) => ({ value, label: value }));
		},
		async handler(args, ctx) {
			try {
				await command(args, ctx);
			} catch (error) {
				notify(
					ctx,
					`Posthorse handoff: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
		},
	});
	return {
		activeDigestForRollover(ctx, entries, maxChars) {
			try {
				const session = resolve(ctx);
				if (session.config.mode !== "active") {
					return;
				}
				const previous = readBranchSnapshot(loadBranch(session, notes, entries));
				return previous === undefined
					? undefined
					: formatActiveRolloverDigest(previous, maxChars);
			} catch (error) {
				failure(ctx, error);
				return;
			}
		},
		async flush() {
			await Promise.allSettled(pendingTasks);
		},
	};
}
