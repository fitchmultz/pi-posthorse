import { strict as assert } from "node:assert";
import { hash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	deepFreeze,
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	nextToolCallId,
	requireValue,
	record,
	stringValue,
} from "./harness.ts";
import { createPosthorse } from "../index.ts";
import { isRecord } from "../src/contracts.ts";
import type { PosthorseDisplay } from "../ui.ts";
import { Type, type TSchema } from "typebox";

export type ContextInput = Readonly<Omit<TestContext, "sessionManager">> & {
	readonly sessionManager: Readonly<TestContext["sessionManager"]>;
};
type Handler = (event: Readonly<Record<string, unknown>>, context: ContextInput) => unknown;
type Tool = {
	readonly execute: (
		id: string | undefined,
		params: Readonly<Record<string, unknown>>,
		signal: AbortSignal | undefined,
		context: ContextInput,
	) => Promise<{
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: PosthorseDisplay;
	}>;
};
export type TestContext = {
	cwd: string;
	model: { readonly contextWindow: number };
	sessionManager: {
		getHeader: SessionManager["getHeader"];
		getEntries: () => readonly unknown[];
		getBranch: () => readonly unknown[];
		getLeafId: () => string | null;
		getEntry: (id: string) => unknown;
		getSessionId: () => string;
		getSessionFile: () => string | undefined;
		getSessionDir: () => string;
		buildSessionProjection: () => {
			readonly entries: readonly {
				readonly sourceEntry: unknown;
				readonly messages: readonly unknown[];
			}[];
		};
	};
	getContextUsage: () =>
		| {
				readonly tokens: number | null;
				readonly contextWindow: number;
				readonly percent: number | null;
		  }
		| undefined;
	getCompactionSettings: () => { readonly enabled: boolean; readonly reserveTokens: number };
	getSystemPrompt: () => string;
	hasPendingMessages: () => boolean;
};

/** Fixture branches put nothing in the model's active context unless a test projects entries. */
export const emptyProjection = (): { entries: []; messages: [] } => ({ entries: [], messages: [] });

function sessionIdentity() {
	const manager = SessionManager.inMemory();
	return {
		getHeader: () => manager.getHeader(),
		getSessionId: () => manager.getSessionId(),
		getLeafId(this: Pick<TestContext["sessionManager"], "getBranch">): string | null {
			const leaf = this.getBranch().at(-1);
			const id = leaf === undefined ? undefined : record(leaf).id;
			return typeof id === "string" ? id : null;
		},
		getEntry(this: Pick<TestContext["sessionManager"], "getBranch">, id: string): unknown {
			return this.getBranch().find((entry) => record(entry).id === id);
		},
		getEntries(this: Pick<TestContext["sessionManager"], "getBranch">): readonly unknown[] {
			return this.getBranch();
		},
	};
}

/** Unit branches have implicit ancestry; supply the same by-id access as SessionManager. */
export function indexedBranch(
	branch: readonly Readonly<Record<string, unknown>>[],
): Omit<TestContext["sessionManager"], "buildSessionProjection" | "getSessionDir"> {
	// Own normalized entries and keep their identity stable, like SessionManager's by-id index.
	const normalized = new WeakMap<object, Record<string, unknown>>();
	const link = () =>
		branch.map((entry, index) => {
			let owned = normalized.get(entry);
			if (owned === undefined) {
				owned = {};
				normalized.set(entry, owned);
			}
			const defaultParentId =
				index > 0 ? (requireValue(branch[index - 1]).id ?? `fixture-${index - 1}`) : null;
			Object.assign(owned, entry, {
				id: entry.id ?? `fixture-${index}`,
				parentId: entry.parentId !== undefined ? entry.parentId : defaultParentId,
			});
			return owned;
		});
	return {
		...sessionIdentity(),
		getBranch: () => link(),
		getLeafId: () => {
			const id = link().at(-1)?.id;
			return id === undefined ? null : stringValue(id);
		},
		getEntry: (id: string) => link().find((entry) => entry.id === id),
		getSessionFile: (): string | undefined => undefined,
	};
}

export function branchContext(
	base: ContextInput,
	options: {
		readonly cwd?: string;
		readonly branch?: readonly unknown[] | (() => readonly unknown[]);
		readonly sessionDir?: string;
		readonly sessionFile?: string | undefined;
	} = {},
): TestContext {
	const branch = options.branch ?? [];
	const getBranch = typeof branch === "function" ? branch : () => branch;
	const sessionDir = options.sessionDir ?? options.cwd ?? join(tmpdir(), "missing");
	return {
		...base,
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		sessionManager: {
			...sessionIdentity(),
			getSessionFile: () => options.sessionFile,
			buildSessionProjection: emptyProjection,
			getBranch,
			getSessionDir: () => sessionDir,
		},
	};
}

type Fixture = {
	readonly handlers: Map<string, Handler>;
	readonly tools: Map<string, Tool>;
	readonly toolDefinitions: Array<{ name: string; description?: string; parameters?: TSchema }>;
	readonly messages: Array<{
		customType?: string;
		content: string;
		display?: boolean;
		details?: { windowId?: string | undefined } | undefined;
	}>;
	readonly context: TestContext;
};
function combineHandlers(callbacks: readonly Handler[]): Handler {
	return (event, context) => {
		let index = 0;
		function dispatch(previous?: unknown): unknown {
			let last = previous;
			while (index < callbacks.length) {
				const handler = requireValue(callbacks[index++]);
				const result = handler(event, context);
				if (result instanceof Promise) {
					return result.then((value: unknown) =>
						dispatch(value === undefined ? last : value),
					);
				}
				if (result !== undefined) {
					last = result;
				}
			}
			return last;
		}
		return dispatch();
	};
}

export async function setup(): Promise<Fixture> {
	const loaded = await loadFixture(createPosthorse(fixturePolicy));
	const handlers = new Map<string, Handler>();
	for (const [name, callbacks] of loaded.extension.handlers) {
		if (name === "context_with_system") {
			handlers.set(name, (event, context) => {
				const current = { ...event };
				let transformed: Record<string, unknown> | undefined;
				for (const handler of callbacks) {
					const result: unknown = handler(current, context);
					assert.ok(
						!(result instanceof Promise),
						"Fixture context handlers are synchronous",
					);
					if (result !== undefined) {
						transformed = record(result);
						Object.assign(current, transformed);
					}
				}
				return transformed;
			});
		} else if (callbacks.length === 1) {
			handlers.set(name, requireValue(callbacks[0], name));
		} else {
			handlers.set(name, combineHandlers(callbacks));
		}
	}
	const autoCallIds = new Map<string, string>();
	const explicitLiteralIds = new Set<string>();
	const turnEndHandler = handlers.get("turn_end");
	if (turnEndHandler !== undefined) {
		handlers.set("turn_end", (event, context) => {
			let normalized = event;
			if (Array.isArray(event.toolResults) && autoCallIds.size > 0) {
				const mapped: unknown[] = [];
				let changed = false;
				for (const entry of event.toolResults) {
					if (
						isRecord(entry) &&
						entry.toolCallId === "id" &&
						typeof entry.toolName === "string" &&
						!explicitLiteralIds.has(entry.toolName)
					) {
						const resolvedId = autoCallIds.get(entry.toolName);
						if (resolvedId !== undefined) {
							changed = true;
							mapped.push({ ...entry, toolCallId: resolvedId });
							continue;
						}
					}
					mapped.push(entry);
				}
				if (changed) {
					normalized = { ...event, toolResults: mapped };
				}
			}
			autoCallIds.clear();
			explicitLiteralIds.clear();
			return turnEndHandler(normalized, context);
		});
	}
	const tools = new Map<string, Tool>();
	for (const name of loaded.extension.tools.keys()) {
		tools.set(name, {
			execute(id, params, signal, context) {
				const resolvedId = id ?? nextToolCallId();
				if (id === "id") {
					explicitLiteralIds.add(name);
					autoCallIds.delete(name);
				} else if (id === undefined && !explicitLiteralIds.has(name)) {
					autoCallIds.set(name, resolvedId);
				}
				return executeFixtureTool(loaded.extension, name, params, context, {
					id: resolvedId,
					signal,
				});
			},
		});
	}
	const toolDefinitions: Fixture["toolDefinitions"] = [...loaded.extension.tools.values()].map(
		({ definition }) => definition,
	);
	const messages: Fixture["messages"] = [];
	loaded.runtime.sendMessage = (message) => {
		const details = message.details === undefined ? undefined : record(message.details);
		const windowId = details?.windowId;
		assert.ok(windowId === undefined || typeof windowId === "string");
		messages.push({
			...message,
			content: stringValue(message.content),
			details: details === undefined ? undefined : { ...details, windowId },
		});
	};
	loaded.runtime.appendEntry = () => {
		// Automatic-boundary fixtures provide their sentinel id through getLeafId.
	};
	loaded.runtime.getActiveTools = () => [...tools.keys()];
	loaded.runtime.getAllTools = () =>
		toolDefinitions.map((tool) => ({
			name: tool.name,
			description: tool.description ?? "",
			parameters: tool.parameters ?? Type.Unknown(),
			exposure: "direct",
			sourceInfo: loaded.extension.sourceInfo,
		}));
	const context: TestContext = {
		cwd: process.cwd(),
		model: { ...fauxProvider().getModel(), contextWindow: 100_000 },
		sessionManager: {
			...indexedBranch([]),
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: emptyProjection,
			getSessionDir: () => tmpdir(),
		},
		getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getSystemPrompt: () => "You are a test assistant.",
		hasPendingMessages: () => false,
	};
	return { handlers, tools, toolDefinitions, messages, context };
}

export function toolText(result: {
	readonly content: readonly { readonly text?: string }[];
}): string {
	return result.content.map((part) => part.text ?? "").join("\n");
}

export function projectContext(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
	messages: readonly Record<string, unknown>[],
): readonly Record<string, unknown>[] {
	const result = requireValue(handlers.get("context_with_system"))(
		{ messages: deepFreeze(messages) },
		context,
	);
	if (result === undefined) {
		return messages;
	}
	const projected = record(result).messages;
	assert.ok(Array.isArray(projected));
	return projected.map(record);
}

export function guidanceFor(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
): string {
	const projected = projectContext(handlers, context, [
		{ role: "system", content: "", sections: {}, timestamp: 0 },
	]);
	return stringValue(record(requireValue(projected[0]).sections).posthorse);
}

/** Calibrate fake native usage so an exact page boundary includes the delivered guidance. */
export function pageContext(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
): TestContext {
	const guidanceTokens = Math.ceil(guidanceFor(handlers, context).length / 4);
	return {
		...context,
		getContextUsage() {
			const usage = context.getContextUsage();
			if (!usage || usage.tokens === null) {
				return usage;
			}
			const tokens = usage.tokens - guidanceTokens;
			return { ...usage, tokens, percent: (tokens / usage.contextWindow) * 100 };
		},
	};
}

export function archivedId(id: string, source: string): string {
	return `${id}@${hash("sha256", source, "base64url").slice(0, 10)}`;
}

export function historySearchPage(result: {
	readonly content: readonly { readonly text?: string }[];
	readonly details?: PosthorseDisplay;
}): { readonly output: string; readonly body: string; readonly id: string } {
	const output = toolText(result);
	assert.ok(output.length <= 1200);
	assert.equal(result.details?.kind, "history-search");
	assert.equal(
		result.details.entries.reduce((sum, span) => sum + span.length + 1, -1),
		output.length - (result.details.footerLength ?? 0),
	);
	for (const span of result.details.entries) {
		assert.ok(span.headerLength >= 0 && span.headerLength <= span.length);
	}
	const body = output.slice(0, output.length - (result.details.footerLength ?? 0));
	const id =
		body.match(/^\[entry ([^;]+); from char \d+\]/)?.[1] ??
		body.match(/\[window [^\]]+\] \[([^\]]+)\]/)?.[1];
	assert.notEqual(id, undefined, "every partial page keeps a usable native entry id");
	return { output, body, id: requireValue(id) };
}

export function writeArchive(file: string, content: string): void {
	writeFileSync(
		file,
		`${JSON.stringify({ type: "session", id: file, cwd: process.cwd() })}\n${content}`,
	);
}

export function run(
	tools: { readonly get: (name: string) => Tool | undefined },
	name: string,
	params: Readonly<Record<string, unknown>>,
	context: ContextInput,
	signal: AbortSignal = new AbortController().signal,
	id?: string,
): ReturnType<Tool["execute"]> {
	return requireValue(tools.get(name)).execute(id, params, signal, context);
}

export function notesIn(
	tools: ReadonlyMap<string, Tool>,
	context: TestContext,
): (cwd: string, params: Readonly<Record<string, unknown>>) => ReturnType<Tool["execute"]> {
	const sessions = new Map<string, SessionManager>();
	return (cwd: string, params: Readonly<Record<string, unknown>>) => {
		const sessionManager = sessions.get(cwd) ?? SessionManager.inMemory(cwd);
		sessions.set(cwd, sessionManager);
		return run(tools, "notes", params, { ...context, cwd, sessionManager });
	};
}

export function turnEnd(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
	toolResults: readonly Readonly<Record<string, unknown>>[] = [],
): void {
	requireValue(handlers.get("turn_end"))(
		{
			message: {
				role: "assistant",
				stopReason: toolResults.length > 0 ? "toolUse" : "stop",
				content: [],
			},
			toolResults,
			continue: true,
			entries: [],
			context: { pendingMessages: [] },
		},
		context,
	);
}

/** A context whose usage sits at `tokens` inside a window of `contextWindow`. */
export function usageContext(
	base: ContextInput,
	contextWindow: number,
	tokens: number,
	reserveTokens = 16_384,
	enabled = true,
): TestContext {
	return {
		...base,
		model: { ...base.model, contextWindow },
		getContextUsage: () => ({ tokens, contextWindow, percent: (tokens / contextWindow) * 100 }),
		getCompactionSettings: () => ({ enabled, reserveTokens }),
	};
}

export function automaticResult(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
	branchEntries: readonly Readonly<Record<string, unknown>>[],
	projected?: readonly {
		readonly sourceEntry: unknown;
		readonly messages: readonly unknown[];
	}[],
): Readonly<Record<string, unknown>> | undefined {
	const entries =
		projected ??
		branchEntries
			.filter((entry) => entry.type === "message")
			.map((entry) => ({ sourceEntry: entry, messages: [entry.message] }));
	const result = requireValue(handlers.get("session_before_compact"))(
		{
			reason: "threshold",
			branchEntries,
			signal: new AbortController().signal,
			preparation: {
				settings: { ...context.getCompactionSettings(), keepRecentTokens: 0 },
				tokensBefore: 100,
			},
		},
		{
			...context,
			sessionManager: {
				...context.sessionManager,
				getLeafId: () => "boundary",
				getEntry: (id: string) => branchEntries.find((entry) => entry.id === id),
				// Notes scan journal metadata independently of Pi's compaction branch.
				getEntries: () => branchEntries,
				getBranch: () => {
					throw new Error("Use compaction event history");
				},
				buildSessionProjection: () => ({ entries }),
			},
		},
	);
	return result === undefined ? undefined : record(result);
}
export function automaticHandoff(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
	branchEntries: readonly Readonly<Record<string, unknown>>[],
): string {
	const result = record(automaticResult(handlers, context, branchEntries));
	return stringValue(record(result.compaction).summary);
}
