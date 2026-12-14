import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { queryExecutionCwd } from "./host.ts";
import { isRecord } from "./contracts.ts";
import {
	FILE_TARGET,
	HOST_PATH_MODE,
	corePathCandidates,
	firstExisting,
	isCoreFileTool,
	legacyCorePath,
	legacySpelling,
	normalizeCoreToolPath,
	recordedTarget,
} from "./core-tool-paths.ts";
import {
	hasWindowsDrivePrefix,
	isFullyQualifiedWindowsPath,
	platformPath,
	samePlatformText,
} from "./paths.ts";
import {
	addressOf,
	addressOfResolved,
	canonicalPath,
	sameScope,
	type NoteAddress,
	type NoteTouchRecord,
} from "./note-scopes.ts";
import { mapBatch } from "./note-snapshots.ts";
import { noteOperations, verifiedNoteOperations, type NoteOperation } from "./note-tool-effects.ts";
import type { NoteCall, NotesStore, SessionNotes } from "./note-store.ts";

function captureExecutionCwd(pi: ExtensionAPI, ctx: ExtensionContext): () => string {
	return queryExecutionCwd(pi.events, ctx).resolve;
}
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
export type GuardPathOptions = {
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
	return parts.length >= 4 &&
		forksDir !== undefined &&
		forkName !== undefined &&
		notesDirName !== undefined &&
		samePlatformText(forksDir, ".forks") &&
		samePlatformText(notesDirName, "notes")
		? join(root, ".forks", forkName, "notes")
		: undefined;
}
async function noteAddress(path: string, session: SessionNotes): Promise<NoteAddress | undefined> {
	const canonicalTarget = canonicalPath(path);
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
	for (const { scope } of [...session.resolvedScopes, ...resolvedAncestors]) {
		const selector = forkScopeDirectory(scope.root, canonicalTarget);
		if (selector !== undefined) {
			const selected = await session.selectScope(selector);
			return addressOf(path, [selected]);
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
): Promise<boolean> {
	const { session, call, tool } = captured;
	const address = await noteAddress(path, session);
	if (address === undefined || !sameScope(address, session.binding)) {
		return false;
	}
	if (existingEdit(tool, operation)) {
		const access = await session.access(address.path, { includeDirectories: false });
		if (access.kind === "inherited") {
			await withFileMutationQueue(path, () => session.adopt(address.path, call));
			await session.prepareWrite();
			return true;
		}
	}
	await session.prepareWrite();
	return false;
}
async function prepareTarget(operation: NoteOperation, captured: CapturedCall): Promise<string> {
	const { tool, resolveCwd } = captured;
	const place = (path: string): string => resolveGuardedToolPath(tool, path, resolveCwd);
	const candidates: readonly [string, ...string[]] = isCoreFileTool(tool)
		? corePathCandidates(tool, operation.path, place, HOST_PATH_MODE)
		: [place(operation.path)];
	const existing = await firstExisting(candidates, HOST_PATH_MODE);
	if (operation.action !== "read") {
		// When no private spelling exists, try the same order against live inherited notes.
		for (const candidate of existing === undefined ? candidates : [existing]) {
			if (await prepareOperation(candidate, operation, captured)) {
				return candidate;
			}
		}
	}
	return existing ?? candidates[0];
}
async function recordedFiles(
	operations: readonly NoteOperation[],
	captured: CapturedCall,
	coreTarget: string | undefined,
): Promise<NoteTouchRecord["files"]> {
	const files: NoteTouchRecord["files"][number][] = [];
	const addressed = await mapBatch(operations, async (operation) => ({
		operation,
		address: await noteAddress(
			coreTarget ??
				resolveGuardedToolPath(captured.tool, operation.path, captured.resolveCwd),
			captured.session,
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
	return files;
}
function legacyTarget(raw: string, captured: CapturedCall): string | undefined {
	const path = legacyCorePath(raw);
	if (path === undefined) {
		return undefined;
	}
	return isAbsolute(path) ? resolve(path) : resolve(captured.resolveCwd(), path);
}
const MAX_TRACKED_CALLS = 1_024;
function setBounded<Value>(map: Map<string, Value>, key: string, value: Value): void {
	map.delete(key);
	if (map.size >= MAX_TRACKED_CALLS) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) {
			map.delete(oldest);
		}
	}
	map.set(key, value);
}
export function registerNoteGuards(pi: ExtensionAPI, store: NotesStore): void {
	const calls = new Map<string, CapturedCall>();
	const originalPaths = new Map<string, string>();
	pi.on("tool_execution_start", (event) => {
		const args: unknown = event.args;
		if (isCoreFileTool(event.toolName) && isRecord(args) && typeof args.path === "string") {
			setBounded(originalPaths, event.toolCallId, args.path);
		}
	});
	pi.on("tool_call", async (event, ctx) => {
		const call = store.startCall(event.toolCallId, event.parentToolCallId);
		const operations = noteOperations(event.toolName, event.input);
		if (event.toolName === "notes" || operations.length === 0) {
			return;
		}
		const executionCwd = captureExecutionCwd(pi, ctx);
		const cwd = operations.some(
			(operation) =>
				!isAbsoluteToolPath(
					event.toolName,
					isCoreFileTool(event.toolName) && HOST_PATH_MODE === "legacy"
						? legacySpelling(operation.path)
						: operation.path,
				),
		)
			? executionCwd()
			: undefined;
		let session: SessionNotes;
		try {
			session = await store.get(ctx);
		} catch {
			// Failed notes initialization skips bookkeeping; the notes tool reports the error itself.
			return;
		}
		const resolveCwd = cwd === undefined ? executionCwd : () => cwd;
		const captured: CapturedCall = { session, call, resolveCwd, tool: event.toolName };
		let coreTarget: string | undefined;
		for (const operation of operations) {
			const target = await prepareTarget(operation, captured);
			if (isCoreFileTool(event.toolName)) {
				coreTarget = target;
			}
		}
		setBounded(calls, event.toolCallId, { ...captured, coreTarget });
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
		captured.session.record(await recordedFiles(operations, captured, target), captured.call);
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
