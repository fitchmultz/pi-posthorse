import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import {
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { queryExecutionCwd } from "./host.ts";
import {
	hasWindowsDrivePrefix,
	isFullyQualifiedWindowsPath,
	platformPath,
	samePlatformText,
} from "./paths.ts";
import {
	addressOf,
	canonicalPath,
	sameScope,
	type NoteAddress,
	type NoteTouchRecord,
} from "./note-scopes.ts";
import { mapBatch } from "./note-snapshots.ts";
import {
	isCoreFileTool,
	normalizeCoreToolPath,
	noteOperations,
	verifiedNoteOperations,
	type NoteOperation,
} from "./note-tool-effects.ts";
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
	const known = addressOf(path, session.scopes);
	if (known !== undefined) {
		return known;
	}
	// An unavailable ancestor cannot identify additional notes; ordinary file tools still run.
	const scopes = await session.ancestorScopes().catch(() => []);
	const ancestor = scopes.length === 0 ? undefined : addressOf(path, scopes);
	if (ancestor !== undefined) {
		return ancestor;
	}
	const canonicalTarget = canonicalPath(path);
	for (const { root } of [...session.scopes, ...scopes]) {
		const selector = forkScopeDirectory(root, canonicalTarget);
		if (selector !== undefined) {
			const scope = await session.selectScope(selector);
			return addressOf(path, [scope]);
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
async function prepareOperation(operation: NoteOperation, captured: CapturedCall): Promise<void> {
	if (operation.action === "read") {
		return;
	}
	const { session, call, tool, resolveCwd } = captured;
	const path = resolveGuardedToolPath(tool, operation.path, resolveCwd);
	const address = await noteAddress(path, session);
	if (address === undefined || !sameScope(address, session.binding)) {
		return;
	}
	if (existingEdit(tool, operation)) {
		const access = await session.access(address.path, { includeDirectories: false });
		if (access.kind === "inherited") {
			await withFileMutationQueue(path, () => session.adopt(address.path, call));
		}
	}
	await session.prepareWrite();
}
async function recordedFiles(
	operations: readonly NoteOperation[],
	captured: CapturedCall,
): Promise<NoteTouchRecord["files"]> {
	const files: NoteTouchRecord["files"][number][] = [];
	const addressed = await mapBatch(operations, async (operation) => ({
		operation,
		address: await noteAddress(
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
export function registerNoteGuards(pi: ExtensionAPI, store: NotesStore): void {
	const calls = new Map<string, CapturedCall>();
	pi.on("tool_call", async (event, ctx) => {
		const call = store.startCall(event.toolCallId, event.parentToolCallId);
		const operations = noteOperations(event.toolName, event.input);
		if (event.toolName === "notes" || operations.length === 0) {
			return;
		}
		const executionCwd = captureExecutionCwd(pi, ctx);
		const cwd = operations.some(
			(operation) => !isAbsoluteToolPath(event.toolName, operation.path),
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
		calls.set(event.toolCallId, captured);
		for (const operation of operations) {
			await prepareOperation(operation, captured);
		}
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
		captured.session.record(await recordedFiles(operations, captured), captured.call);
	});
	pi.on("tool_execution_end", (event) => {
		store.finishCall(event.toolCallId);
		calls.delete(event.toolCallId);
	});
}
