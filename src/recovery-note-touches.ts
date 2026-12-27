import { posix } from "node:path";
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
} from "./contracts.ts";
import { backgroundCodemodeCalls, nestedToolCalls, textOf, toolCalls } from "./message-text.ts";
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
export type ContentTouchKind = "full-write" | "partial-write" | "read" | "clear";
export type NoteTarget = {
	readonly notePath: string;
	readonly absPath?: string | undefined;
	readonly referenceScope?: string | undefined;
};
function joinSessionNotePath(sessionDir: string, notePath: string): string {
	const dir = toPosixSlashes(sessionDir).replace(/\/+$/u, "");
	return `${dir}/${toPosixSlashes(notePath)}`;
}
/** Normalize journal path spelling without resolving archived evidence against today's filesystem. */
export function noteTargetKey(
	target: NoteTarget,
	platform: NodeJS.Platform = process.platform,
	sessionDir?: string,
): string {
	const location =
		target.referenceScope ??
		target.absPath ??
		(sessionDir === undefined ? "" : joinSessionNotePath(sessionDir, target.notePath));
	const normalizedLocation = posix.normalize(toPosixSlashes(location));
	const normalizedPath = posix.normalize(toPosixSlashes(target.notePath));
	const caseFold = platform === "win32" || hasWindowsDrivePrefix(normalizedLocation);
	return JSON.stringify([
		caseFold ? normalizedLocation.toLowerCase() : normalizedLocation,
		caseFold ? normalizedPath.toLowerCase() : normalizedPath,
	]);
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
	readonly entryId: string;
	readonly sourceId: string;
	readonly inRetained: boolean;
	readonly isError: boolean;
	readonly toolName: string;
	readonly text: string;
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
	const invalid =
		cleaned === "" ||
		cleaned === "." ||
		cleaned === ".." ||
		cleaned.startsWith("../") ||
		cleaned.includes("/../") ||
		cleaned.endsWith("/");
	return invalid ? "" : cleaned;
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

/** Receipt lines are a storage format: parse exactly what the notes tool emits. */
function receiptPattern(prefix: string): RegExp {
	return new RegExp(`^${RegExp.escape(prefix)}([^\\r\\n]+)$`, "mu");
}
const receiptPatterns: readonly (readonly [RegExp, ContentTouchKind])[] = [
	[receiptPattern(NOTE_RECEIPT.wrote), "full-write"],
	[receiptPattern(NOTE_RECEIPT.appended), "partial-write"],
	[receiptPattern(NOTE_RECEIPT.file), "read"],
];

export function notesDirectoryOf(text: string): string | undefined {
	return receiptPattern(NOTE_RECEIPT.directory).exec(text)?.[1];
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
			let text: string | undefined;
			results.set(callId, {
				entryId: item.entryId,
				sourceId: item.entry.id ?? item.entryId,
				inRetained: item.inRetained,
				isError: msg.isError === true,
				toolName: bareToolName(msg.toolName),
				get text() {
					text ??= textOf(msg);
					return text;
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
	return slash.length > suffix.length && samePlatformText(slash.slice(-suffix.length), suffix)
		? slash.slice(0, slash.length - suffix.length)
		: undefined;
}
function inferDirFromCall(
	call: ToolCallLike,
	results: ReadonlyMap<string, ToolResultInfo>,
): string | undefined {
	const callId = optionalString(call.id);
	const res = callId === undefined ? undefined : results.get(callId);
	if (res === undefined || res.isError) {
		return undefined;
	}
	const parsed = extractNotesResultTarget(res.text);
	const rawCallPath = isRecord(call.arguments) ? optionalString(call.arguments.path) : undefined;
	const callPath = rawCallPath === undefined ? "" : normalizeRelPath(rawCallPath);
	return parsed === undefined || callPath === ""
		? undefined
		: stripNotesFileSuffix(parsed.rawPath, callPath);
}

function assistantCallsOf(entry: EntryLike): readonly ToolCallLike[] {
	return entry.type === "message" && entry.message?.role === "assistant"
		? toolCalls(entry.message.content)
		: [];
}

function learnNotesDirs(
	entries: readonly ScannedNoteEntry[],
	results: ReadonlyMap<string, ToolResultInfo>,
): ReadonlySet<string> {
	const dirs = new Set<string>();
	for (const info of results.values()) {
		const match =
			!info.isError && info.toolName === "notes" ? notesDirectoryOf(info.text) : undefined;
		if (match !== undefined) {
			dirs.add(match.trim().replaceAll("\\", "/").replace(/\/+$/u, ""));
		}
	}
	for (const item of entries) {
		for (const call of assistantCallsOf(item.entry)) {
			const inferred = inferDirFromCall(call, results);
			if (inferred !== undefined) {
				dirs.add(inferred);
			}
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
	if (args.op === "write") {
		return args.content === "" ? "clear" : "full-write";
	}
	if (args.op === "append") {
		return "partial-write";
	}
	return args.op === "read" ? "read" : undefined;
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
		: { notePath, absPath: resTarget?.absPath ?? callTarget?.absPath };
}

function notesToolTouches(
	args: Readonly<Record<string, unknown>>,
	resultText: string | undefined,
	context: TouchContext,
): NoteTouch[] {
	const parsed = resultText === undefined ? undefined : extractNotesResultTarget(resultText);
	const kind = notesCallKind(args) ?? parsed?.kind;
	const path = optionalString(args.path);
	const scope = presentText(args.scope);
	const scopedPath = scope !== undefined && path !== undefined ? `${scope}/${path}` : path;
	const callTarget = resolveNoteTarget(scopedPath, context.knownDirs, true);
	const resTarget = resolveNoteTarget(parsed?.rawPath, context.knownDirs, true);
	const merged = mergeNoteTargets(callTarget, resTarget);
	return kind === undefined || merged === undefined
		? []
		: [{ ...merged, kind, entryId: context.entryId, inRetained: context.inRetained }];
}

function extractNestedCalls(message: MessageLike): readonly unknown[] | undefined {
	const details = isRecord(message.details) ? message.details : undefined;
	return (
		nestedToolCalls(message.nestedCalls) ??
		unknownArray(details?.calls) ??
		nestedToolCalls(details?.nestedCalls)
	);
}

function nestedArgs(raw: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	if (isRecord(raw.arguments)) {
		return raw.arguments;
	}
	if (isRecord(raw.args)) {
		return raw.args;
	}
	return isRecord(raw.input) ? raw.input : {};
}

function touchesFromNested(
	calls: readonly unknown[] | undefined,
	context: TouchContext,
): NoteTouch[] {
	return (calls ?? []).flatMap((raw) => {
		if (
			!isRecord(raw) ||
			raw.isError === true ||
			raw.status === "error" ||
			raw.status === "unfinished" ||
			(typeof raw.error === "string" && raw.error !== "")
		) {
			return [];
		}
		const name = bareToolName(optionalString(raw.name) ?? optionalString(raw.toolName));
		const args = nestedArgs(raw);
		const touches =
			name === "notes"
				? notesToolTouches(args, optionalString(raw.result), context)
				: fileToolTouches(
						name,
						args,
						{
							details: raw.details ?? raw.result,
							isError: false,
							callId: optionalString(raw.id),
						},
						context,
					);
		return touches.map((touch): NoteTouch =>
			Object.assign({}, touch, {
				kind:
					touch.kind === "read" || touch.kind === "clear" ? touch.kind : "observed-write",
				inRetained: false,
				receiptId: context.sourceId,
				toolCallId: optionalString(raw.id),
			} satisfies Pick<NoteTouch, "kind" | "inRetained" | "receiptId" | "toolCallId">),
		);
	});
}

function touchesFromAssistantCall(
	call: ToolCallLike,
	results: ReadonlyMap<string, ToolResultInfo>,
	context: TouchContext,
): { readonly consumedCallId?: string | undefined; readonly touches: readonly NoteTouch[] } {
	const callId = optionalString(call.id);
	const res = callId === undefined ? undefined : results.get(callId);
	const consumedCallId = callId !== undefined && res !== undefined ? callId : undefined;
	if (res === undefined || (res.isError && bareToolName(call.name) === "notes")) {
		return { consumedCallId, touches: [] };
	}
	const tool = bareToolName(call.name);
	const input = call.executionArguments ?? call.arguments;
	const args = isRecord(input) ? input : {};
	const touches =
		tool === "notes"
			? notesToolTouches(args, res.text, context)
			: fileToolTouches(tool, args, { ...res, callId }, context);
	return {
		consumedCallId,
		touches: touches.map((touch) =>
			Object.assign({}, touch, { receiptId: res.sourceId, toolCallId: callId }),
		),
	};
}

function touchesFromToolResult(
	msg: MessageLike,
	handledResultIds: ReadonlySet<string>,
	context: TouchContext,
): NoteTouch[] {
	if (msg.role !== "toolResult" || msg.isError === true) {
		return [];
	}
	const callId = optionalString(msg.toolCallId) ?? "";
	const direct =
		!handledResultIds.has(callId) && bareToolName(msg.toolName) === "notes"
			? notesToolTouches({}, textOf(msg), context)
			: [];
	return [
		...direct.map((touch) => Object.assign({}, touch, { toolCallId: callId })),
		...touchesFromNested(extractNestedCalls(msg), context),
	];
}

function notesDirectoryKey(directory: string): string {
	const slash = toPosixSlashes(directory.trim()).replace(/\/+$/u, "");
	return process.platform === "win32" || hasWindowsDrivePrefix(slash)
		? slash.toLowerCase()
		: slash;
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

export function collectTouches(
	entries: readonly ScannedNoteEntry[],
	directories: ReadonlySet<string>,
	targets: ReadonlyMap<string, string>,
): {
	readonly touches: readonly NoteTouch[];
	readonly defaultDir?: string | undefined;
} {
	const results = collectResultMap(entries);
	const knownDirs = mergeKnownDirectories(directories, learnNotesDirs(entries, results));
	const handledResultIds = new Set<string>();
	const touches: NoteTouch[] = [];
	for (const item of entries) {
		const msg = item.entry.message;
		const context: TouchContext = {
			entryId: item.entryId,
			sourceId: item.entry.id ?? item.entryId,
			inRetained: item.inRetained,
			knownDirs,
			targets,
		};
		for (const call of assistantCallsOf(item.entry)) {
			const out = touchesFromAssistantCall(call, results, context);
			if (out.consumedCallId !== undefined) {
				handledResultIds.add(out.consumedCallId);
			}
			touches.push(...out.touches);
		}
		if (item.entry.type === "message" && msg !== undefined) {
			touches.push(...touchesFromToolResult(msg, handledResultIds, context));
		} else if (item.entry.type === "custom_message") {
			touches.push(...touchesFromNested(backgroundCodemodeCalls(item.entry), context));
		}
	}
	const defaultDir = knownDirs.size === 1 ? [...knownDirs][0] : undefined;
	return { touches, defaultDir };
}
