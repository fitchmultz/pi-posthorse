import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BoundedCache } from "./bounded-cache.ts";
import { queryExecutionCwd } from "./host.ts";
import { isRecord } from "./core-contracts.ts";
import { ignoreMissingPath, withAbortableFileMutationQueue } from "./files.ts";
import {
	FILE_TARGET,
	type CorePathMode,
	corePathCandidates,
	firstExisting,
	hostPathMode,
	isCoreFileTool,
	legacyCorePath,
	legacySpelling,
	normalizeCoreToolPath,
	recordedTarget,
} from "./core-tool-paths.ts";
import {
	hasWindowsDrivePrefix,
	isFullyQualifiedWindowsPath,
	pathComparisonKey,
	platformPath,
	samePath,
	samePlatformText,
} from "./paths.ts";
import {
	addressOfResolved,
	canonicalPath,
	isCaseInsensitiveNotesRoot,
	noteMutationTarget,
	resolveNoteScopes,
	sameScope,
	type NoteAddress,
	type NoteTouchRecord,
} from "./note-scopes.ts";
import { mapBatch, withNoteMutationClaim } from "./note-snapshots.ts";
import { noteOperations, verifiedNoteOperations, type NoteOperation } from "./note-tool-effects.ts";
import {
	isUnusableNotePath,
	type NoteCall,
	type NotesStore,
	type SessionNotes,
} from "./note-store.ts";

function normalizeGuardedToolPath(
	tool: string,
	path: string,
	platform: NodeJS.Platform,
	home?: string,
): string {
	if (isCoreFileTool(tool)) {
		return normalizeCoreToolPath(path, platform, home);
	}
	// Match pi-apply-edits: expand tilde, preserve @ and native path traversal.
	if (path === "~") {
		return home ?? homedir();
	}
	if (path.startsWith("~/") || (platform === "win32" && path.startsWith("~\\"))) {
		const directory = home ?? homedir();
		const separator = platformPath(platform).sep;
		const prefix = directory.endsWith(separator) ? directory : `${directory}${separator}`;
		return `${prefix}${path.slice(2)}`;
	}
	return path;
}
export function isAbsoluteToolPath(
	tool: string,
	path: string,
	platform: NodeJS.Platform = process.platform,
	home?: string,
): boolean {
	return platformPath(platform).isAbsolute(normalizeGuardedToolPath(tool, path, platform, home));
}
type GuardPathOptions = {
	readonly platform?: NodeJS.Platform;
	readonly processCwd?: string;
	readonly home?: string;
};
function resolveNonCoreToolPath(
	path: string,
	resolveCwd: () => string,
	platform: NodeJS.Platform,
	processCwd: string | undefined,
): string {
	const api = platformPath(platform);
	if (api.isAbsolute(path)) {
		return platform === "win32" &&
			!isFullyQualifiedWindowsPath(path) &&
			processCwd !== undefined
			? api.resolve(processCwd, path)
			: path;
	}
	const cwd = resolveCwd();
	if (platform === "win32" && hasWindowsDrivePrefix(path)) {
		return api.resolve(cwd, path);
	}
	const prefix = cwd.endsWith(api.sep) ? cwd : `${cwd}${api.sep}`;
	return `${prefix}${path}`;
}
export function resolveGuardedToolPath(
	tool: string,
	path: string,
	resolveCwd: () => string,
	options: GuardPathOptions = {},
): string {
	const platform = options.platform ?? process.platform;
	const normalized = normalizeGuardedToolPath(tool, path, platform, options.home);
	if (!isCoreFileTool(tool)) {
		return resolveNonCoreToolPath(normalized, resolveCwd, platform, options.processCwd);
	}
	const api = platformPath(platform);
	if (api.isAbsolute(normalized)) {
		return options.processCwd === undefined
			? api.resolve(normalized)
			: api.resolve(options.processCwd, normalized);
	}
	return api.resolve(resolveCwd(), normalized);
}
type CapturedCall = {
	readonly session: SessionNotes;
	readonly call: NoteCall;
	readonly resolveCwd: () => string;
	readonly tool: string;
	readonly coreTarget?: string | undefined;
};
function forkScopeDirectory(root: string, canonicalTarget: string): string | undefined {
	const parts = relative(root, canonicalTarget).split(sep);
	const [forksDir, forkName, notesDirName] = parts;
	const platform = isCaseInsensitiveNotesRoot(root) ? "win32" : process.platform;
	return parts.length >= 4 &&
		forksDir !== undefined &&
		forkName !== undefined &&
		notesDirName !== undefined &&
		samePlatformText(forksDir, ".forks", platform) &&
		samePlatformText(notesDirName, "notes", platform)
		? join(root, ".forks", forkName, "notes")
		: undefined;
}
async function noteAddress(
	path: string,
	session: SessionNotes,
	paths?: Map<string, string>,
): Promise<NoteAddress | undefined> {
	let canonicalTarget: string;
	try {
		canonicalTarget = canonicalPath(path, paths);
	} catch (error) {
		if (isUnusableNotePath(error)) {
			return;
		}
		throw error;
	}
	const known = addressOfResolved(path, session.resolvedScopes, canonicalTarget);
	if (known !== undefined) {
		return known;
	}
	if (!session.couldMatchPath(resolve(path)) && !session.couldMatchPath(canonicalTarget)) {
		return undefined;
	}
	// An unavailable ancestor cannot identify additional notes; ordinary file tools still run.
	const resolvedAncestors = await session.resolvedAncestorScopes().catch(() => []);
	const ancestor =
		resolvedAncestors.length === 0
			? undefined
			: addressOfResolved(path, resolvedAncestors, canonicalTarget);
	if (ancestor !== undefined) {
		return ancestor;
	}
	const roots = new Set<string>();
	for (const { canonicalRoot } of [...session.resolvedScopes, ...resolvedAncestors]) {
		const key = pathComparisonKey(canonicalRoot);
		if (roots.has(key)) {
			continue;
		}
		roots.add(key);
		const selector = forkScopeDirectory(canonicalRoot, canonicalTarget);
		if (selector !== undefined) {
			try {
				const selected = await session.selectScope(selector);
				return addressOfResolved(path, resolveNoteScopes([selected]), canonicalTarget);
			} catch {
				continue;
			}
		}
	}
	return;
}
function existingEdit(tool: string, operation: NoteOperation): boolean {
	return (
		operation.action === "edit" ||
		operation.action === "delete" ||
		(tool === "write_files" && (operation.action === "write" || operation.action === "clear"))
	);
}
/** An edit of an inherited note in this session's scope applies to its private copy. */
async function prepareOperation(
	path: string,
	operation: NoteOperation,
	captured: CapturedCall,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	const { session, call, tool } = captured;
	for (;;) {
		const address = await noteAddress(path, session);
		if (address === undefined || !sameScope(address, session.binding)) {
			return false;
		}
		if (!existingEdit(tool, operation)) {
			await session.prepareWrite(signal);
			return false;
		}
		const access = await session.access(address.path, { includeDirectories: false, signal });
		if (access.kind === "own") {
			if (await stat(access.path).catch(ignoreMissingPath)) {
				await session.prepareWrite(signal);
			}
			return false;
		}
		const target = noteMutationTarget(session.binding, address.path);
		const unchanged = () => {
			const current = noteMutationTarget(session.binding, address.path);
			return (
				samePath(current.canonicalTarget, target.canonicalTarget) &&
				current.targetHash === target.targetHash
			);
		};
		const adopted = await withAbortableFileMutationQueue(
			target.canonicalTarget,
			signal,
			async () => {
				if (!unchanged()) {
					return false;
				}
				await session.prepareWrite(signal);
				return withNoteMutationClaim(
					session.binding,
					target.targetHash,
					path,
					async () => {
						if (!unchanged()) {
							return false;
						}
						await session.adopt(address.path, call, signal);
						return true;
					},
					signal,
				);
			},
		);
		if (adopted) {
			return true;
		}
	}
}
async function prepareTarget(
	operation: NoteOperation,
	captured: CapturedCall,
	mode: CorePathMode,
	signal: AbortSignal | undefined,
): Promise<string> {
	const { tool, resolveCwd } = captured;
	const place = (path: string): string => resolveGuardedToolPath(tool, path, resolveCwd);
	const candidates: readonly [string, ...string[]] = isCoreFileTool(tool)
		? corePathCandidates(tool, operation.path, place, mode)
		: [place(operation.path)];
	const existing = await firstExisting(candidates, mode);
	if (operation.action !== "read") {
		// When no private spelling exists, try the same order against live inherited notes.
		for (const candidate of existing === undefined ? candidates : [existing]) {
			if (await prepareOperation(candidate, operation, captured, signal)) {
				return candidate;
			}
		}
	}
	return existing ?? candidates[0];
}
async function recordFiles(
	operations: readonly NoteOperation[],
	captured: CapturedCall,
	coreTarget: string | undefined,
): Promise<void> {
	const files: NoteTouchRecord["files"][number][] = [];
	// A tool can create or retarget a symlink. Share lookups only within its result,
	// never with the pre-execution check or another call.
	const paths =
		operations.length > 1 || operations[0]?.action !== "read"
			? new Map<string, string>()
			: undefined;
	const addressed = await mapBatch(operations, async (operation) => ({
		operation,
		address: await noteAddress(
			coreTarget ??
				resolveGuardedToolPath(captured.tool, operation.path, captured.resolveCwd),
			captured.session,
			paths,
		),
	}));
	for (const { operation, address } of addressed) {
		// Each result belongs to the scope captured before execution, even after /tree.
		if (address === undefined) {
			continue;
		}
		let kind: NoteTouchRecord["files"][number]["kind"] = "write";
		switch (operation.action) {
			case "read":
			case "delete":
				kind = operation.action;
				break;
			case "clear":
			case "create-empty":
				kind = "clear";
				break;
			case "append":
			case "create":
			case "edit":
			case "write":
				break;
		}
		files.push({ ...address, kind });
	}
	captured.session.record(files, captured.call, paths);
}
function legacyTarget(raw: string, captured: CapturedCall): string | undefined {
	const path = legacyCorePath(raw);
	if (path === undefined) {
		return undefined;
	}
	return isAbsolute(path) ? resolve(path) : resolve(captured.resolveCwd(), path);
}
const MAX_TRACKED_CALLS = 1_024;
export function registerNoteGuards(pi: ExtensionAPI, store: NotesStore): void {
	let pathMode: Promise<CorePathMode> | undefined;
	const probe = (cwd: string) => {
		pathMode ??= hostPathMode(cwd).catch((error: unknown) => {
			pathMode = undefined;
			throw error;
		});
		return pathMode;
	};
	const calls = new BoundedCache<string, CapturedCall>({
		maxEntries: MAX_TRACKED_CALLS,
		touchOnGet: true,
	});
	const originalPaths = new BoundedCache<string, string>({
		maxEntries: MAX_TRACKED_CALLS,
		touchOnGet: true,
	});
	pi.on("tool_execution_start", (event) => {
		const args: unknown = event.args;
		if (isCoreFileTool(event.toolName) && isRecord(args) && typeof args["path"] === "string") {
			originalPaths.set(event.toolCallId, args["path"]);
		}
	});
	pi.on("tool_call", async (event, ctx) => {
		const call = store.startCall(event.toolCallId, event.parentToolCallId);
		const operations = noteOperations(event.toolName, event.input);
		if (event.toolName === "notes" || operations.length === 0) {
			return;
		}
		const executionCwd = queryExecutionCwd(pi.events, ctx);
		const mode = isCoreFileTool(event.toolName) ? await probe(ctx.cwd) : "literal";
		const cwd = operations.some(
			(operation) =>
				!isAbsoluteToolPath(
					event.toolName,
					mode === "legacy" ? legacySpelling(operation.path) : operation.path,
				),
		)
			? executionCwd.resolve()
			: undefined;
		let session: SessionNotes;
		try {
			session = await store.get(ctx, executionCwd);
		} catch {
			// Failed notes initialization skips bookkeeping; the notes tool reports the error itself.
			return;
		}
		const resolveCwd = cwd === undefined ? executionCwd.resolve : () => cwd;
		const captured: CapturedCall = { session, call, resolveCwd, tool: event.toolName };
		let coreTarget: string | undefined;
		for (const operation of operations) {
			const target = await prepareTarget(operation, captured, mode, ctx.signal);
			if (isCoreFileTool(event.toolName)) {
				coreTarget = target;
			}
		}
		calls.set(event.toolCallId, { ...captured, coreTarget });
	});
	pi.on("tool_result", async (event) => {
		const captured = calls.get(event.toolCallId);
		if (captured === undefined) {
			return;
		}
		const details: unknown = event.details;
		const operations = verifiedNoteOperations(event.toolName, event.input, {
			details,
			isError: event.isError,
		});
		const hostTarget = isCoreFileTool(event.toolName) ? recordedTarget(details) : undefined;
		const target = hostTarget ?? captured.coreTarget;
		await recordFiles(operations, captured, target);
		// Nested calls keep only arguments and status; bare native tools omit the target too.
		const operation = operations[0];
		if (
			target === undefined ||
			operation === undefined ||
			(hostTarget !== undefined && event.parentToolCallId === undefined)
		) {
			return;
		}
		const raw = originalPaths.get(event.toolCallId) ?? operation.path;
		if (target !== legacyTarget(raw, captured)) {
			pi.appendEntry(FILE_TARGET, { version: 1, toolCallId: event.toolCallId, path: target });
		}
	});
	pi.on("tool_execution_end", (event) => {
		originalPaths.delete(event.toolCallId);
		store.finishCall(event.toolCallId);
		calls.delete(event.toolCallId);
	});
	// Preserve in-flight captures across session_shutdown so a final receipt still records;
	// clear leaked blocked-call entries on session_start and bound maps per session.
	pi.on("session_start", () => {
		calls.clear();
		originalPaths.clear();
		store.clearCalls();
	});
}
