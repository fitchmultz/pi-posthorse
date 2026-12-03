import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "./contracts.ts";
import {
	addressOf,
	canonicalPath,
	sameScope,
	type NoteAddress,
	type NoteTouchRecord,
} from "./note-scopes.ts";
import { mapBatch } from "./note-snapshots.ts";
import { noteOperations, verifiedNoteOperations, type NoteOperation } from "./note-tool-effects.ts";
import type { NoteCall, NotesStore, SessionNotes } from "./note-store.ts";

const RESOLVE_EXECUTION_CWD = "pi-change-working-dir:resolve-execution-cwd";
const INVALID_EXECUTION_CWD =
	"pi-change-working-dir returned an invalid execution directory. Update the extension and restart Pi.";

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
function captureExecutionCwd(pi: ExtensionAPI, ctx: ExtensionContext): () => string {
	const request: { sessionManager: unknown; result?: unknown } = {
		sessionManager: ctx.sessionManager,
	};
	pi.events.emit(RESOLVE_EXECUTION_CWD, request);
	const { result } = request;
	return () => (result === undefined ? ctx.cwd : parseExecutionCwdReply(result));
}
function isCoreFileTool(tool: string): boolean {
	return tool === "read" || tool === "write" || tool === "edit";
}
function normalizeCoreToolPath(path: string): string {
	let normalized = path
		.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, " ")
		.replace(/^@/u, "");
	if (normalized === "~" || normalized.startsWith("~/")) {
		normalized = join(homedir(), normalized.slice(1));
	}
	if (normalized.startsWith("file://")) {
		normalized = fileURLToPath(normalized);
	}
	return normalized;
}
function isAbsoluteToolPath(tool: string, path: string): boolean {
	return isAbsolute(isCoreFileTool(tool) ? normalizeCoreToolPath(path) : path);
}
/** Native core tools expand @/~ paths; pi-apply-edits deliberately treats them literally. */
function toolPath(tool: string, path: string, resolveCwd: () => string): string {
	if (!isCoreFileTool(tool)) {
		return isAbsolute(path) ? path : `${resolveCwd()}/${path}`;
	}
	const normalized = normalizeCoreToolPath(path);
	return isAbsolute(normalized) ? resolve(normalized) : resolve(resolveCwd(), normalized);
}
type CapturedCall = {
	readonly session: SessionNotes;
	readonly call: NoteCall;
	readonly resolveCwd: () => string;
	readonly tool: string;
};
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
	for (const { root } of [...session.scopes, ...scopes]) {
		const parts = relative(root, canonicalPath(path)).split(sep);
		if (
			parts[0] !== ".forks" ||
			parts[1] === undefined ||
			parts[2] !== "notes" ||
			parts.length < 4
		) {
			continue;
		}
		const scope = await session.selectScope(join(root, ".forks", parts[1], "notes"));
		return addressOf(path, [scope]);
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
	const path = toolPath(tool, operation.path, resolveCwd);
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
			toolPath(captured.tool, operation.path, captured.resolveCwd),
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
