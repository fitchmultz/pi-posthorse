import { posix, win32 } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import {
	NOTE_RECEIPT,
	isRecord,
	optionalString,
	presentText,
	unknownArray,
	type EntryLike,
	type MessageLike,
	type ToolCallLike,
} from "./core-contracts.ts";
import { backgroundCodemodeCalls, nestedResultCalls, toolCalls } from "./message-text.ts";
import { isCoreFileTool, legacyCorePath, replayTarget } from "./core-tool-paths.ts";
import { bareToolName, noteOperationKind, verifiedNoteOperations } from "./note-tool-effects.ts";
import { matchNoteDirectory, type NoteOwner } from "./note-scopes.ts";
import {
	hasWindowsDrivePrefix,
	isArchivedManagedForksPath,
	samePlatformText,
	toPosixSlashes,
} from "./paths.ts";

export type ScannedNoteEntry = {
	readonly entry: EntryLike;
	readonly entryId: string;
	readonly inRetained: boolean;
};
type ContentTouchKind = "full-write" | "partial-write" | "read" | "clear";
export type NoteTarget = {
	readonly notePath: string;
	readonly absPath?: string | undefined;
	readonly referenceScope?: string | undefined;
};
/** Forward slashes alone do not identify a UNC path in an archived POSIX journal. */
export function hasWindowsJournalPathSyntax(
	path: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return (
		hasWindowsDrivePrefix(path) ||
		path.startsWith("\\\\") ||
		(platform === "win32" && path.startsWith("//"))
	);
}

export function joinSessionNotePath(
	sessionDir: string,
	notePath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	return hasWindowsJournalPathSyntax(sessionDir, platform)
		? win32.join(sessionDir, notePath)
		: posix.join(toPosixSlashes(sessionDir), toPosixSlashes(notePath));
}
/** Normalize journal path spelling without resolving archived evidence against today's filesystem. */
export function noteTargetKey(
	target: NoteTarget,
	platform: NodeJS.Platform = process.platform,
	sessionDir?: string,
): string {
	const dir = target.referenceScope ?? sessionDir;
	const location =
		target.absPath ??
		(dir === undefined ? target.notePath : joinSessionNotePath(dir, target.notePath, platform));
	const windows = platform === "win32" || hasWindowsJournalPathSyntax(location, platform);
	return windows
		? toPosixSlashes(win32.normalize(location)).toLowerCase()
		: posix.normalize(toPosixSlashes(location));
}
export type NoteTouch = NoteTarget & {
	readonly entryId: string;
	readonly receiptId?: string | undefined;
	readonly toolCallId?: string | undefined;
	readonly owner?: NoteOwner | undefined;
} & (
		| { readonly kind: ContentTouchKind; readonly inRetained: boolean }
		| { readonly kind: "observed-write"; readonly inRetained: false }
	);
type ToolResultInfo = {
	readonly sourceId: string;
	readonly namespace: MessageLike["namespace"];
	readonly isError: boolean;
	readonly notesTool: boolean;
	readonly header: string;
	readonly details: unknown;
};
type TouchContext = {
	readonly entryId: string;
	readonly sourceId: string;
	readonly inRetained: boolean;
	readonly knownDirs: ReadonlySet<string>;
	readonly targets: ReadonlyMap<string, string>;
};

function normalizeRelPath(raw: string): string {
	const cleaned = raw
		.replaceAll("\\", "/")
		.replace(/^(?:\.\/)+/u, "")
		.replace(/^\/+/u, "");
	const invalid = cleaned === "" || cleaned.split("/").includes("..") || cleaned.endsWith("/");
	const normalized = invalid ? "" : posix.normalize(cleaned);
	return normalized === "." ? "" : normalized;
}

const CONFIG_DIR_PATTERN = RegExp.escape(CONFIG_DIR_NAME);
const PACKAGE_NOTES_PATTERN = new RegExp(
	`\\/${CONFIG_DIR_PATTERN}\\/package-notes\\/[0-9a-f]{64}\\/notes\\/(.+)$`,
	"u",
);
const GLOBAL_NOTES_PATTERN = new RegExp(
	`\\/${CONFIG_DIR_PATTERN}\\/(?:agent\\/)?notes\\/[^/]+\\/[^/]+\\/[^/]+\\/(.+)$`,
	"u",
);
const RELATIVE_NOTES_PREFIX = new RegExp(`^(?:\\.\\/)?${CONFIG_DIR_PATTERN}\\/notes\\/`, "u");

function matchMarkerPath(slash: string): string | undefined {
	const marker = `/${CONFIG_DIR_NAME}/notes/`;
	const idx = slash.lastIndexOf(marker);
	if (idx >= 0) {
		return slash.slice(idx + marker.length);
	}
	if (
		slash.startsWith(`${CONFIG_DIR_NAME}/notes/`) ||
		slash.startsWith(`./${CONFIG_DIR_NAME}/notes/`)
	) {
		return slash.replace(RELATIVE_NOTES_PREFIX, "");
	}
	const pkgMatch = PACKAGE_NOTES_PATTERN.exec(slash);
	if (pkgMatch !== null) {
		return pkgMatch[1];
	}
	return GLOBAL_NOTES_PATTERN.exec(slash)?.[1];
}

function absoluteSlashPath(slash: string): boolean {
	return slash.startsWith("/") || /^[A-Za-z]:\//u.test(slash);
}

/** Receipts are a storage format: parse the leading line the notes tool emits, never note bodies. */
function leadingLine(text: string): string {
	const end = text.search(/[\r\n]/u);
	return end < 0 ? text : text.slice(0, end);
}
function leadingResultLine(message: MessageLike): string {
	if (typeof message.content === "string") {
		return leadingLine(message.content);
	}
	for (const part of unknownArray(message.content) ?? []) {
		if (isRecord(part) && part["type"] === "text") {
			const text = optionalString(part["text"]);
			if (text !== undefined && text !== "") {
				return leadingLine(text);
			}
		}
	}
	return "";
}
function leadingReceipt(text: string, prefix: string): string | undefined {
	const line = leadingLine(text);
	if (!line.startsWith(prefix)) {
		return undefined;
	}
	const value = line.slice(prefix.length);
	return value === "" ? undefined : value;
}
/** Receipt lines are a storage format: parse exactly what the notes tool emits. */
function receiptPattern(prefix: string): RegExp {
	return new RegExp(`^${RegExp.escape(prefix)}([^\\r\\n]+)$`, "mu");
}
const receipts = [
	[NOTE_RECEIPT.wrote, "full-write"],
	[NOTE_RECEIPT.appended, "partial-write"],
	[NOTE_RECEIPT.file, "read"],
] as const;
const receiptPatterns = receipts.map(([prefix, kind]) => [receiptPattern(prefix), kind] as const);
const LIVE_REFERENCE = "Read-only live reference: notes read ";

function actualNotesTool(name: unknown, namespace: unknown): boolean {
	return namespace === undefined && bareToolName(optionalString(name)) === "notes";
}

function hasNoteReadBody(text: string): boolean {
	const first = leadingLine(text);
	return first.startsWith(NOTE_RECEIPT.file) || first.startsWith(LIVE_REFERENCE);
}

export function notesDirectoryOf(text: string): string | undefined {
	return leadingReceipt(text, NOTE_RECEIPT.directory);
}

function unscopedNoteTarget(rawPath: string, slash: string): NoteTarget | undefined {
	if (absoluteSlashPath(slash)) {
		const base = normalizeRelPath(slash.slice(slash.lastIndexOf("/") + 1));
		return base === "" ? undefined : { notePath: base, absPath: rawPath };
	}
	const rel = normalizeRelPath(slash);
	return rel === "" ? undefined : { notePath: rel };
}
function matchedNoteTarget(
	rawPath: string,
	slash: string,
	matched: string,
	fromNotesTool: boolean,
): NoteTarget | undefined {
	const rel = isArchivedManagedForksPath(matched, slash) ? "" : normalizeRelPath(matched);
	if (rel === "") {
		return undefined;
	}
	if (absoluteSlashPath(slash)) {
		return { notePath: rel, absPath: rawPath };
	}
	// The journal does not record a file tool's working directory, so its relative path has no known base.
	return fromNotesTool ? { notePath: rel } : undefined;
}
function resolveNoteTarget(
	rawPath: string | undefined,
	knownDirs: ReadonlySet<string>,
	fromNotesTool: boolean,
): NoteTarget | undefined {
	if (rawPath === undefined) {
		return undefined;
	}
	const slash = toPosixSlashes(rawPath);
	const matched = matchNoteDirectory(slash, [...knownDirs])?.path ?? matchMarkerPath(slash);
	if (matched !== undefined) {
		return matchedNoteTarget(rawPath, slash, matched, fromNotesTool);
	}
	return fromNotesTool ? unscopedNoteTarget(rawPath, slash) : undefined;
}

export function extractNotesResultTarget(
	text: string,
): { readonly kind: ContentTouchKind; readonly rawPath: string } | undefined {
	if (
		!text.includes(NOTE_RECEIPT.wrote) &&
		!text.includes(NOTE_RECEIPT.appended) &&
		!text.includes(NOTE_RECEIPT.file)
	) {
		return undefined;
	}
	for (const [pattern, kind] of receiptPatterns) {
		const rawPath = pattern.exec(text)?.[1];
		if (rawPath !== undefined) {
			return { kind, rawPath };
		}
	}
	return undefined;
}
type ResultTarget = {
	readonly kind: ContentTouchKind;
	readonly rawPath: string;
	readonly reference?: NoteTarget;
};
function liveReference(header: string): ResultTarget | undefined {
	const raw = leadingReceipt(header, LIVE_REFERENCE);
	const target = raw === undefined ? undefined : parsedArgs(raw);
	const scope = presentText(target?.["scope"]);
	const path = presentText(target?.["path"]);
	if (scope === undefined || !absoluteSlashPath(toPosixSlashes(scope)) || path === undefined) {
		return undefined;
	}
	const notePath = normalizeRelPath(path);
	if (notePath === "") {
		return undefined;
	}
	const absPath = joinSessionNotePath(scope, notePath);
	return {
		kind: "read",
		rawPath: absPath,
		reference: { notePath, absPath, referenceScope: scope },
	};
}
/** A note read returns its note body below the header; never scan that body for receipts. */
function notesResultTarget(
	args: Readonly<Record<string, unknown>>,
	text: string,
	details: unknown,
): ResultTarget | undefined {
	if (nonContentResult(args, details)) {
		return undefined;
	}
	if (text.startsWith(LIVE_REFERENCE)) {
		return liveReference(text);
	}
	for (const [prefix, kind] of receipts) {
		if (args["op"] === "read" && kind !== "read") {
			continue;
		}
		const rawPath = leadingReceipt(text, prefix);
		if (rawPath !== undefined) {
			return { kind, rawPath };
		}
	}
	return undefined;
}

function nonContentResult(args: Readonly<Record<string, unknown>>, details: unknown): boolean {
	return (
		args["op"] === "list" ||
		args["op"] === "search" ||
		(isRecord(details) &&
			(details["kind"] === "notes-list" || details["kind"] === "notes-search"))
	);
}

function collectResultMap(
	entries: readonly ScannedNoteEntry[],
): ReadonlyMap<string, ToolResultInfo> {
	const results = new Map<string, ToolResultInfo>();
	for (const item of entries) {
		const msg = item.entry.message;
		const callId = optionalString(msg?.toolCallId);
		if (
			item.entry.type === "message" &&
			msg?.role === "toolResult" &&
			callId !== undefined &&
			callId !== ""
		) {
			let header: string | undefined;
			results.set(callId, {
				sourceId: item.entry.id ?? item.entryId,
				namespace: msg.namespace,
				isError: msg.isError === true,
				notesTool: actualNotesTool(msg.toolName, msg.namespace),
				get header() {
					header ??= leadingResultLine(msg);
					return header;
				},
				details: msg.details,
			});
		}
	}
	return results;
}

export function stripNotesFileSuffix(rawPath: string, callPath: string): string | undefined {
	const slash = toPosixSlashes(rawPath);
	const suffix = `/${callPath}`;
	const platform = hasWindowsJournalPathSyntax(rawPath) ? "win32" : process.platform;
	if (
		slash.length <= suffix.length ||
		!samePlatformText(slash.slice(-suffix.length), suffix, platform)
	) {
		return undefined;
	}
	const dir = slash.slice(0, -suffix.length);
	return rawPath.startsWith("\\\\") ? win32.normalize(dir) : dir;
}
function inferDirFromCall(
	callArgs: Readonly<Record<string, unknown>>,
	res: ToolResultInfo,
): string | undefined {
	const parsed = notesResultTarget(callArgs, res.header, res.details);
	const rawCallPath = optionalString(callArgs["path"]);
	const callPath = rawCallPath === undefined ? "" : normalizeRelPath(rawCallPath);
	return parsed === undefined || parsed.reference !== undefined || callPath === ""
		? undefined
		: stripNotesFileSuffix(parsed.rawPath, callPath);
}

function assistantCallsOf(entry: EntryLike): readonly ToolCallLike[] {
	return entry.type === "message" && entry.message?.role === "assistant"
		? toolCalls(entry.message.content)
		: [];
}

function admittedArgs(call: ToolCallLike | undefined): Readonly<Record<string, unknown>> {
	const args = call?.executionArguments ?? call?.arguments;
	return isRecord(args) ? args : {};
}

function learnNotesDirs(
	callers: ReadonlyMap<string, ToolCallLike>,
	results: ReadonlyMap<string, ToolResultInfo>,
): ReadonlySet<string> {
	const dirs = new Set<string>();
	for (const [id, info] of results) {
		const caller = callers.get(id);
		const args = admittedArgs(caller);
		if (
			info.isError ||
			!info.notesTool ||
			presentText(args["scope"]) !== undefined ||
			(caller !== undefined && !actualNotesTool(caller.name, caller.namespace))
		) {
			continue;
		}
		const match =
			notesDirectoryOf(info.header) ??
			(caller === undefined ? undefined : inferDirFromCall(args, info));
		if (match !== undefined) {
			const trimmed = match.trim();
			const spelling = trimmed.startsWith("\\\\") ? trimmed : toPosixSlashes(trimmed);
			dirs.add(spelling.replace(/[/\\]+$/u, ""));
		}
	}
	return dirs;
}

function fileToolTouches(
	tool: string,
	args: Readonly<Record<string, unknown>>,
	result: {
		readonly details: unknown;
		readonly isError: boolean;
		readonly callId: string | undefined;
	},
	context: TouchContext,
): NoteTouch[] {
	return verifiedNoteOperations(tool, args, result).flatMap((operation) => {
		const path = isCoreFileTool(tool)
			? (replayTarget(context.targets, result.callId, result.details) ??
				legacyCorePath(operation.path))
			: operation.path;
		const target = resolveNoteTarget(path, context.knownDirs, false);
		return target === undefined
			? []
			: [
					{
						...target,
						kind:
							tool === "apply_patch" && operation.action !== "delete"
								? "partial-write"
								: noteOperationKind(operation.action),
						entryId: context.entryId,
						inRetained: context.inRetained,
					},
				];
	});
}

function notesCallKind(args: Readonly<Record<string, unknown>>): ContentTouchKind | undefined {
	if (args["op"] === "write") {
		return args["content"] === "" ? "clear" : "full-write";
	}
	if (args["op"] === "append") {
		return "partial-write";
	}
	return args["op"] === "read" ? "read" : undefined;
}

function preferredNotePath(
	callTarget: NoteTarget | undefined,
	resTarget: NoteTarget | undefined,
): string | undefined {
	if (callTarget === undefined) {
		return resTarget?.notePath;
	}
	if (callTarget.absPath !== undefined && resTarget !== undefined) {
		return resTarget.notePath;
	}
	return callTarget.notePath;
}

function mergeNoteTargets(
	callTarget: NoteTarget | undefined,
	resTarget: NoteTarget | undefined,
): NoteTarget | undefined {
	const notePath = preferredNotePath(callTarget, resTarget);
	return notePath === undefined
		? undefined
		: {
				notePath,
				absPath: resTarget?.absPath ?? callTarget?.absPath,
				...(resTarget?.referenceScope === undefined
					? {}
					: { referenceScope: resTarget.referenceScope }),
			};
}

function skipNoteInference(
	args: Readonly<Record<string, unknown>>,
	text: string | undefined,
	details: unknown,
): boolean {
	// Pi records nested arguments without receipts. Only a recorded effect can
	// distinguish a keyed mutation from a successful replay in that case.
	if (text === undefined && args["idempotencyKey"] !== undefined) {
		return args["op"] === "write" || args["op"] === "append";
	}
	return (
		(isRecord(details) && details["replayed"] === true) ||
		(text?.startsWith("No note at ") === true && text.endsWith("; nothing to clear."))
	);
}

function notesCallTarget(
	args: Readonly<Record<string, unknown>>,
	dirs: ReadonlySet<string>,
): NoteTarget | undefined {
	const path = optionalString(args["path"]);
	const scope = presentText(args["scope"]);
	return resolveNoteTarget(
		scope !== undefined && path !== undefined ? `${scope}/${path}` : path,
		dirs,
		true,
	);
}

function notesToolTouches(
	args: Readonly<Record<string, unknown>>,
	resultText: string | undefined,
	details: unknown,
	context: TouchContext,
): NoteTouch[] {
	if (nonContentResult(args, details) || skipNoteInference(args, resultText, details)) {
		return [];
	}
	const parsed =
		resultText === undefined ? undefined : notesResultTarget(args, resultText, details);
	const kind = notesCallKind(args) ?? parsed?.kind;
	if (kind === "read" && resultText !== undefined && !hasNoteReadBody(resultText)) {
		return [];
	}
	const callTarget = notesCallTarget(args, context.knownDirs);
	const resTarget =
		parsed?.reference ?? resolveNoteTarget(parsed?.rawPath, context.knownDirs, true);
	const merged = mergeNoteTargets(callTarget, resTarget);
	return kind === undefined || merged === undefined
		? []
		: [{ ...merged, kind, entryId: context.entryId, inRetained: context.inRetained }];
}

function parsedArgs(value: unknown): Readonly<Record<string, unknown>> | undefined {
	if (typeof value === "string") {
		try {
			const parsed: unknown = JSON.parse(value);
			return isRecord(parsed) ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	return isRecord(value) ? value : undefined;
}

export function nestedArgs(
	raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
	if (raw["executionArguments"] !== undefined && raw["executionArguments"] !== null) {
		return parsedArgs(raw["executionArguments"]) ?? {};
	}
	return (
		parsedArgs(raw["arguments"]) ?? parsedArgs(raw["args"]) ?? parsedArgs(raw["input"]) ?? {}
	);
}

export function nestedCallFailed(raw: Readonly<Record<string, unknown>>): boolean {
	return (
		raw["isError"] === true ||
		(raw["status"] !== undefined && raw["status"] !== "ok") ||
		(typeof raw["error"] === "string" && raw["error"] !== "")
	);
}

function touchesFromNested(
	calls: readonly unknown[] | undefined,
	context: TouchContext,
): NoteTouch[] {
	return (calls ?? []).flatMap((raw) => {
		if (!isRecord(raw) || raw["namespace"] !== undefined || nestedCallFailed(raw)) {
			return [];
		}
		const rawName = optionalString(raw["name"]) ?? optionalString(raw["toolName"]);
		const name = bareToolName(rawName);
		const args = nestedArgs(raw);
		if (name === "notes" && !actualNotesTool(rawName, raw["namespace"])) {
			return [];
		}
		const touches = actualNotesTool(rawName, raw["namespace"])
			? notesToolTouches(args, optionalString(raw["result"]), raw["details"], context)
			: fileToolTouches(
					name,
					args,
					{
						details: raw["details"] ?? raw["result"],
						isError: false,
						callId: optionalString(raw["id"]),
					},
					context,
				);
		return touches.map((touch): NoteTouch =>
			Object.assign({}, touch, {
				kind:
					touch.kind === "read" || touch.kind === "clear" ? touch.kind : "observed-write",
				inRetained: false,
				receiptId: context.sourceId,
				toolCallId: optionalString(raw["id"]),
			} satisfies Pick<NoteTouch, "kind" | "inRetained" | "receiptId" | "toolCallId">),
		);
	});
}

function touchesFromAssistantCall(
	call: ToolCallLike,
	results: ReadonlyMap<string, ToolResultInfo>,
	context: TouchContext,
): NoteTouch[] {
	const callId = optionalString(call.id);
	const res = callId === undefined ? undefined : results.get(callId);
	if (res === undefined || call.namespace !== undefined || res.namespace !== undefined) {
		return [];
	}
	const tool = bareToolName(call.name);
	const args = admittedArgs(call);
	let touches: NoteTouch[];
	if (tool === "notes") {
		touches =
			res.notesTool && !res.isError && !nonContentResult(args, res.details)
				? notesToolTouches(args, res.header, res.details, context)
				: [];
	} else {
		touches = fileToolTouches(
			tool,
			args,
			{ details: res.details, isError: res.isError, callId },
			context,
		);
	}
	return touches.map((touch) =>
		Object.assign({}, touch, { receiptId: res.sourceId, toolCallId: callId }),
	);
}

function touchesFromToolResult(
	msg: MessageLike,
	callers: ReadonlyMap<string, ToolCallLike>,
	context: TouchContext,
): NoteTouch[] {
	if (msg.role !== "toolResult" || msg.isError === true || msg.namespace !== undefined) {
		return [];
	}
	const callId = optionalString(msg.toolCallId) ?? "";
	const call = callers.get(callId);
	if (call?.namespace !== undefined) {
		return [];
	}
	const direct =
		call === undefined &&
		actualNotesTool(msg.toolName, msg.namespace) &&
		!nonContentResult({}, msg.details)
			? notesToolTouches({}, leadingResultLine(msg), msg.details, context)
			: [];
	return [
		...direct.map((touch) => Object.assign({}, touch, { toolCallId: callId })),
		...touchesFromNested(nestedResultCalls(msg), context),
	];
}

function notesDirectoryKey(directory: string): string {
	const path = directory.trim().replace(/[/\\]+$/u, "");
	return path === "" ? "" : noteTargetKey({ notePath: "", absPath: path });
}

function mergeKnownDirectories(
	directories: ReadonlySet<string>,
	learned: ReadonlySet<string>,
): ReadonlySet<string> {
	const byKey = new Map<string, string>();
	for (const directory of [...directories, ...learned]) {
		const key = notesDirectoryKey(directory);
		if (key !== "" && !byKey.has(key)) {
			byKey.set(key, directory);
		}
	}
	return new Set(byKey.values());
}

function assistantCallIndex(entries: readonly ScannedNoteEntry[]) {
	const assistantCalls = new Map<EntryLike, readonly ToolCallLike[]>();
	const knownCallers = new Map<string, ToolCallLike>();
	for (const { entry } of entries) {
		const calls = assistantCallsOf(entry);
		if (calls.length > 0) {
			assistantCalls.set(entry, calls);
		}
		for (const call of calls) {
			if (call.id !== undefined && call.id !== "") {
				knownCallers.set(call.id, call);
			}
		}
	}
	return { assistantCalls, knownCallers };
}

export function collectTouches(
	entries: readonly ScannedNoteEntry[],
	directories: ReadonlySet<string>,
	targets: ReadonlyMap<string, string>,
): {
	readonly touches: readonly NoteTouch[];
	readonly defaultDir?: string | undefined;
} {
	const results = collectResultMap(entries);
	const { assistantCalls, knownCallers } = assistantCallIndex(entries);
	const knownDirs = mergeKnownDirectories(directories, learnNotesDirs(knownCallers, results));
	const callers = new Map<string, ToolCallLike>();
	const touches: NoteTouch[] = [];
	for (const item of entries) {
		const { entry } = item;
		const msg = entry.message;
		const context: TouchContext = {
			entryId: item.entryId,
			sourceId: entry.id ?? item.entryId,
			inRetained: item.inRetained,
			knownDirs,
			targets,
		};
		for (const call of assistantCalls.get(entry) ?? []) {
			if (call.id !== undefined && call.id !== "") {
				callers.set(call.id, call);
			}
			touches.push(...touchesFromAssistantCall(call, results, context));
		}
		if (entry.type === "message" && msg !== undefined) {
			touches.push(...touchesFromToolResult(msg, callers, context));
		} else if (entry.type === "custom_message" && isRecord(entry.details)) {
			const runId = optionalString(entry.details["runId"]) ?? "";
			if (callers.get(runId)?.namespace === undefined) {
				touches.push(...touchesFromNested(backgroundCodemodeCalls(entry), context));
			}
		}
	}
	const defaultDir = knownDirs.size === 1 ? [...knownDirs][0] : undefined;
	return { touches, defaultDir };
}
