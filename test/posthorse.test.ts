import { strict as assert } from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	type StatOptions,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { test, mock } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createEditTool, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	executeFixtureTool,
	fixturePolicy,
	isCallable,
	loadFixture,
	requireValue,
	record,
	stringValue,
} from "./harness.ts";
import { createPosthorse } from "../index.ts";
import { buildAutoHandoff } from "../src/recovery.ts";
import type { EntryLike } from "../src/contracts.ts";
import { noteOperations } from "../src/note-tool-effects.ts";
import { forkScope, NOTES_BINDING } from "../src/note-scopes.ts";
import type { PosthorseDisplay } from "../ui.ts";
import { Type, type TSchema } from "typebox";
import { Check } from "typebox/value";

type ContextInput = Readonly<Omit<TestContext, "sessionManager">> & {
	readonly sessionManager: Readonly<TestContext["sessionManager"]>;
};
type Handler = (event: Readonly<Record<string, unknown>>, context: ContextInput) => unknown;
type Tool = {
	readonly execute: (
		id: string,
		params: Readonly<Record<string, unknown>>,
		signal: AbortSignal | undefined,
		context: ContextInput,
	) => Promise<{
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: PosthorseDisplay;
	}>;
};
type TestContext = {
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
const emptyProjection = () => ({ entries: [], messages: [] });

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
function indexedBranch(branch: readonly Readonly<Record<string, unknown>>[]) {
	// Own normalized entries and keep their identity stable, like SessionManager's by-id index.
	const normalized = new WeakMap<object, Record<string, unknown>>();
	const link = () =>
		branch.map((entry, index) => {
			let owned = normalized.get(entry);
			if (owned === undefined) {
				owned = {};
				normalized.set(entry, owned);
			}
			Object.assign(owned, entry, {
				id: entry.id ?? `fixture-${index}`,
				parentId:
					entry.parentId ??
					(index > 0
						? (requireValue(branch[index - 1]).id ?? `fixture-${index - 1}`)
						: null),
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

function branchContext(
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

async function setup() {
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
			handlers.set(name, async (event, context) => {
				let last: unknown;
				for (const handler of callbacks) {
					const result: unknown = await handler(event, context);
					if (result !== undefined) {
						last = result;
					}
				}
				return last;
			});
		}
	}
	const tools = new Map<string, Tool>();
	for (const name of loaded.extension.tools.keys()) {
		tools.set(name, {
			execute(id, params, signal, context) {
				return executeFixtureTool(loaded.extension, name, params, context, { id, signal });
			},
		});
	}
	const toolDefinitions: Array<{ name: string; description?: string; parameters?: TSchema }> = [
		...loaded.extension.tools.values(),
	].map(({ definition }) => definition);
	const messages: Array<{
		customType?: string;
		content: string;
		display?: boolean;
		details?: { windowId?: string | undefined } | undefined;
	}> = [];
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
		model: { contextWindow: 100_000 },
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

function toolText(result: { readonly content: readonly { readonly text?: string }[] }): string {
	return result.content.map((part) => part.text ?? "").join("\n");
}

function guidanceFor(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
): string {
	const event = {
		messages: [{ role: "system", content: "", sections: record({}), timestamp: 0 }],
	};
	requireValue(handlers.get("context_with_system"))(event, context);
	return stringValue(requireValue(event.messages[0]).sections.posthorse);
}

/** Calibrate fake native usage so an exact page boundary includes the delivered guidance. */
function pageContext(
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

/** The file-qualified id search prints; 0.6 printed the whole digest (`legacy`), which still reads. */
function archivedId(id: string, source: string, legacy = false): string {
	const digest = hash("sha256", source, "base64url");
	return `${id}@${legacy ? digest : digest.slice(0, 10)}`;
}

function writeArchive(file: string, content: string) {
	writeFileSync(
		file,
		`${JSON.stringify({ type: "session", id: file, cwd: process.cwd() })}\n${content}`,
	);
}

function run(
	tools: { readonly get: (name: string) => Tool | undefined },
	name: string,
	params: Readonly<Record<string, unknown>>,
	context: ContextInput,
	signal: AbortSignal = new AbortController().signal,
) {
	return requireValue(tools.get(name)).execute("id", params, signal, context);
}

function notesIn(tools: ReadonlyMap<string, Tool>, context: TestContext) {
	const sessions = new Map<string, SessionManager>();
	return (cwd: string, params: Readonly<Record<string, unknown>>) => {
		const sessionManager = sessions.get(cwd) ?? SessionManager.inMemory(cwd);
		sessions.set(cwd, sessionManager);
		return run(tools, "notes", params, { ...context, cwd, sessionManager });
	};
}

function turnEnd(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
	toolResults: readonly Readonly<Record<string, unknown>>[] = [],
) {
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
function usageContext(
	base: ContextInput,
	contextWindow: number,
	tokens: number,
	reserveTokens = 16_384,
	enabled = true,
): TestContext {
	return {
		...base,
		model: { contextWindow },
		getContextUsage: () => ({ tokens, contextWindow, percent: (tokens / contextWindow) * 100 }),
		getCompactionSettings: () => ({ enabled, reserveTokens }),
	};
}

function automaticResult(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
	branchEntries: readonly Readonly<Record<string, unknown>>[],
	projected?: readonly {
		readonly sourceEntry: unknown;
		readonly messages: readonly unknown[];
	}[],
) {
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
function automaticHandoff(
	handlers: { readonly get: (name: string) => Handler | undefined },
	context: ContextInput,
	branchEntries: readonly Readonly<Record<string, unknown>>[],
) {
	const result = record(automaticResult(handlers, context, branchEntries));
	return stringValue(record(result.compaction).summary);
}

await test("new_context requests a turn-boundary reset and automatic rollover builds a recovery record", async () => {
	const { handlers, tools, context } = await setup();
	const result = await run(tools, "new_context", { handoff: "continue here" }, context);
	assert.match(toolText(result), /Requested a fresh Pi context/);
	assert.equal(
		requireValue(handlers.get("session_before_compact"))({ reason: "manual" }, context),
		undefined,
		"manual /compact is left to Pi",
	);

	const handoff = automaticHandoff(handlers, context, [
		{
			type: "message",
			id: "user",
			timestamp: "2026-09-02T10:00:00Z",
			message: { role: "user", content: "keep working on the fix" },
		},
	]);
	assert.match(handoff, /^Automatic context rollover recovery record\./);
	assert.match(handoff, /owner input.*entry user/);
	assert.match(handoff, /keep working on the fix/);
	assert.match(handoff, /not current progress/);

	const prior = automaticHandoff(handlers, context, [
		{
			type: "context_window",
			id: "prior",
			timestamp: "2026-09-02T10:01:00Z",
			handoff: "persisted task",
		},
	]);
	assert.match(prior, /older checkpoint; possibly stale/);
	assert.match(prior, /persisted task/);
	assert.match(prior, /No selected current-window/);
	assert.ok(prior.indexOf("No selected current-window") < prior.indexOf("older checkpoint"));

	const nonRecursive = automaticHandoff(handlers, context, [
		{
			type: "context_window",
			id: "prior-auto",
			timestamp: "2026-09-02T10:02:00Z",
			handoff: "Automatic context rollover recovery record.\nSECRET NESTED TEXT",
		},
	]);
	assert.match(nonRecursive, /Earlier automatic records skipped/);
	assert.match(nonRecursive, /prior-auto/);
	assert.doesNotMatch(nonRecursive, /SECRET NESTED TEXT/);
});

await test("a minimum-budget automatic record keeps a complete history pointer without nested evidence", () => {
	const boundary = {
		type: "compaction",
		id: "deadbeef",
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
		summary: "Automatic context rollover recovery record.\nOLD_EVIDENCE",
	};
	const branches = [
		[boundary],
		Array.from({ length: 100 }, (_unused, index) => ({
			...boundary,
			id: `record-${index}`,
		})),
	];
	for (const [index, entries] of branches.entries()) {
		const handoff = buildAutoHandoff(entries, [], 1_000, {
			ownerQuestionRegistered: false,
		});
		assert.ok(handoff.length <= 1_000);
		assert.match(
			handoff,
			index === 0 ? /use history read.*deadbeef/ : /use history read.*record-99/,
		);
		assert.doesNotMatch(handoff, /OLD_EVIDENCE/);
		if (index === 1) {
			assert.match(handoff, /99 earlier record\(s\) not listed/);
		}
	}
});

await test("automatic ancestry pins the chain root mission without resurrecting intermediate or pre-reset intent", async () => {
	const { handlers, context } = await setup();
	const automatic = (id: string) => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
		summary: "Automatic context rollover recovery record.\nSECRET_NESTED_TOOL_EVIDENCE",
	});
	const explicit = (id: string) => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "explicit" },
		summary: "Fresh context for new task.",
	});
	const branch = [
		{
			type: "message",
			id: "pre-reset",
			message: { role: "user", content: "PRE_RESET_OWNER_INTENT" },
		},
		explicit("reset-1"),
		{
			type: "message",
			id: "root-mission",
			timestamp: "2026-10-10T16:00:00Z",
			message: { role: "user", content: "ROOT_CHAIN_MISSION" },
		},
		{
			type: "message",
			id: "intermediate",
			timestamp: "2026-10-10T16:20:00Z",
			message: { role: "user", content: "INTERMEDIATE_OWNER_INTENT" },
		},
		automatic("auto-1"),
		{
			type: "message",
			id: "nearest-owner",
			timestamp: "2026-10-10T16:40:00Z",
			message: {
				role: "user",
				content: `CURRENT_OWNER_START ${"x".repeat(15_000)} CURRENT_OWNER_TAIL`,
			},
		},
		automatic("auto-2"),
		automatic("auto-3"),
	];
	const handoff = automaticHandoff(handlers, context, branch);
	assert.ok(handoff.length <= 20_000);
	assert.match(handoff, /ROOT_CHAIN_MISSION/);
	assert.match(
		handoff,
		/session root mission \(owner input; from 3 compactions ago — verify if still current\) \| 2026-10-10T16:00:00Z \| entry root-mission\]/,
	);
	assert.match(handoff, /CURRENT_OWNER_START/);
	assert.match(handoff, /CURRENT_OWNER_TAIL/);
	assert.match(
		handoff,
		/owner input; carried from an earlier window, possibly already handled; not current progress \(from 2 compactions ago — verify if still current\)/,
	);
	assert.match(handoff, /2026-10-10T16:40:00Z \| entry nearest-owner/);
	assert.match(handoff, /auto-3, auto-2/);
	assert.doesNotMatch(
		handoff,
		/PRE_RESET_OWNER_INTENT|INTERMEDIATE_OWNER_INTENT|SECRET_NESTED_TOOL_EVIDENCE|auto-1/,
	);
});

await test("a short owner follow-up keeps the earlier task in later recovery records", async () => {
	const { handlers, context } = await setup();
	const automatic = (id: string) => ({
		type: "compaction",
		id,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
		summary: "Automatic context rollover recovery record.",
	});
	const task = {
		type: "message",
		id: "task",
		timestamp: "2026-11-10T21:14:15Z",
		message: { role: "user", content: `TASK_START ${"x".repeat(1_200)} TASK_RULES` },
	};
	const followUp = {
		type: "message",
		id: "follow-up",
		timestamp: "2026-11-10T22:00:50Z",
		message: { role: "user", content: "Continue." },
	};
	const carried = (id: string, compactionsAgo: number) =>
		new RegExp(
			`owner input; carried from an earlier window, possibly already handled; not current progress \\(from ${compactionsAgo} ${compactionsAgo === 1 ? "compaction" : "compactions"} ago — verify if still current\\) \\| [^|]+ \\| entry ${id}\\]`,
		);
	const inItsWindow = automaticHandoff(handlers, context, [task, automatic("auto-1"), followUp]);
	assert.match(inItsWindow, carried("task", 1));
	assert.match(inItsWindow, /TASK_START x+ TASK_RULES/);
	assert.match(
		inItsWindow,
		/\[owner input \| 2026-11-10T22:00:50Z \| entry follow-up\]\nContinue\./,
	);

	const later = automaticHandoff(handlers, context, [
		task,
		automatic("auto-1"),
		followUp,
		automatic("auto-2"),
		automatic("auto-3"),
	]);
	assert.match(later, carried("task", 3));
	assert.match(later, /TASK_START x+ TASK_RULES/);
	assert.match(later, carried("follow-up", 2));
	assert.ok(later.indexOf("entry task]") < later.indexOf("entry follow-up]"), "oldest first");
	assert.match(later, /auto-3, auto-2/);
	assert.doesNotMatch(later, /auto-1/);
});

await test("automatic recovery keeps whole graphemes in truncated owner previews", async () => {
	const { handlers, context } = await setup();
	const rocket = "x".repeat(118);
	const coder = "y".repeat(117);
	const branch = ["start", `${rocket}🚀 tail`, `${coder}👩‍💻 tail`, "end"].map((content, id) => ({
		type: "message",
		id: String(id),
		message: { role: "user", content },
	}));
	const handoff = automaticHandoff(handlers, context, branch);
	assert.ok(handoff.includes(`entry 1] ${rocket}…`));
	assert.ok(handoff.includes(`entry 2] ${coder}…`));
});

await test("automatic recovery keeps owner anchors and visible coordination without stale transcript guesses", async () => {
	const { handlers, context, toolDefinitions } = await setup();
	toolDefinitions.push({ name: "ask_question" });
	const branch: Record<string, unknown>[] = [
		{
			type: "message",
			id: "old",
			message: { role: "user", content: "old completed task" },
		},
		{
			type: "context_window",
			id: "window-2",
			timestamp: "2026-09-02T10:00:00Z",
			handoff: "Original approved goal",
		},
		{
			type: "custom_message",
			id: "hidden",
			timestamp: "2026-09-02T10:01:00Z",
			customType: "todo-list-context",
			content: "hidden state",
			display: false,
		},
		{
			type: "custom_message",
			id: "reminder",
			timestamp: "2026-09-02T10:02:00Z",
			customType: "posthorse-reminder",
			content: "stale reminder",
			display: true,
		},
		{
			type: "message",
			id: "owner-start",
			timestamp: "2026-09-02T10:03:00Z",
			message: {
				role: "user",
				content: `FIRST OWNER REQUEST ${"a".repeat(9_000)} OWNER REQUEST TAIL`,
			},
		},
		{
			type: "message",
			id: "ordinary-tool",
			timestamp: "2026-09-02T10:04:00Z",
			message: {
				role: "toolResult",
				toolName: "bash",
				content: "assistant-derived state",
			},
		},
	];
	for (let index = 0; index < 8; index++) {
		branch.push({
			type: "custom_message",
			id: `coord-${index}`,
			timestamp: `2026-09-02T10:${10 + index}:00Z`,
			customType: "intercom_message",
			content: `coordination ${index} ${"x".repeat(3_500)}`,
			display: true,
		});
		if (index === 3) {
			branch.push({
				type: "message",
				id: "owner-middle",
				timestamp: "2026-09-02T10:13:30Z",
				message: {
					role: "user",
					content: "Do not touch the billing tables\n\nuntil I confirm",
				},
			});
		}
	}
	branch.push(
		{
			type: "message",
			id: "question-call",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "question", name: "ask_question", arguments: {} },
				],
			},
		},
		{
			type: "message",
			id: "owner-answer",
			timestamp: "2026-09-02T10:20:00Z",
			message: {
				role: "toolResult",
				toolName: "ask_question",
				toolCallId: "question",
				isError: false,
				content: "OWNER APPROVED SHIP",
			},
		},
		{
			type: "custom_message",
			id: "latest-correction",
			timestamp: "2026-09-02T10:21:00Z",
			customType: "agent-irc",
			content: "LATEST COORDINATION CORRECTION",
			display: true,
		},
	);

	const handoff = automaticHandoff(handlers, context, branch);
	assert.ok(handoff.length <= 20_000);
	assert.match(handoff, /Original approved goal/);
	assert.match(handoff, /FIRST OWNER REQUEST/);
	assert.match(handoff, /OWNER REQUEST TAIL/);
	assert.match(handoff, /middle omitted/);
	assert.match(handoff, /OWNER APPROVED SHIP/);
	assert.match(handoff, /LATEST COORDINATION CORRECTION/);
	assert.match(handoff, /not direct owner input/);
	// Inputs outside the fixed anchors are indexed by entry; owner inputs keep a one-line preview.
	assert.match(
		handoff,
		/Other current-window inputs, oldest first \(recover with history read\):/,
	);
	for (let index = 0; index < 8; index++) {
		assert.match(handoff, new RegExp(`\\| entry coord-${index}\\]`));
	}
	assert.doesNotMatch(handoff, /coordination \d x/);
	assert.match(
		handoff,
		/\[owner input \| 2026-09-02T10:13:30Z \| entry owner-middle\] Do not touch the billing tables until I confirm/,
	);
	assert.ok(handoff.indexOf("entry owner-start") < handoff.indexOf("entry owner-answer"));
	assert.ok(handoff.indexOf("entry owner-answer") < handoff.indexOf("entry latest-correction"));
	assert.ok(handoff.indexOf("entry latest-correction") < handoff.indexOf("older checkpoint"));
	assert.doesNotMatch(
		handoff,
		/old completed task|hidden state|stale reminder|assistant-derived state/,
	);
});

for (const { contextWindow, reserve, remindAt } of [
	{ contextWindow: 100_000, reserve: 64_000, remindAt: 32_401 },
	{ contextWindow: 335_000, reserve: 16_384, remindAt: 286_756 },
	{ contextWindow: 335_000, reserve: 64_000, remindAt: 243_901 },
	{ contextWindow: 262_144, reserve: 64_000, remindAt: 178_331 },
	{ contextWindow: 262_144, reserve: 16_384, remindAt: 221_185 },
	{ contextWindow: 1_048_576, reserve: 16_384, remindAt: 1_000_193 },
]) {
	await test(`budget policy sends one reminder and lets Pi own rollover (window=${contextWindow}, reserve=${reserve})`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-test-"));
		try {
			// A project file that disagrees with Pi's effective policy must be ignored: Pi decides trust, not Posthorse.
			mkdirSync(join(dir, ".pi"));
			writeFileSync(
				join(dir, ".pi", "settings.json"),
				JSON.stringify({ compaction: { enabled: false, reserveTokens: 1 } }),
			);
			const { handlers, messages, tools } = await setup();
			const threshold = contextWindow - reserve;
			const rolloverAt = threshold + 1;
			let tokens = remindAt - 1;
			const branch: Record<string, unknown>[] = [{ type: "context_window", id: "window-2" }];
			let branchReads = 0;
			const context: TestContext = {
				cwd: dir,
				model: { contextWindow },
				sessionManager: {
					...indexedBranch(branch),
					getSessionFile: (): string | undefined => undefined,
					buildSessionProjection: emptyProjection,
					getBranch: () => {
						branchReads++;
						return branch;
					},
					getSessionDir: () => dir,
				},
				getContextUsage: () => ({
					tokens,
					contextWindow,
					percent: (tokens / contextWindow) * 100,
				}),
				getCompactionSettings: () => ({
					enabled: true,
					reserveTokens: reserve,
				}),
				getSystemPrompt: () => "You are a test assistant.",
				hasPendingMessages: () => false,
			};

			await requireValue(handlers.get("session_start"))({}, context);
			branchReads = 0;
			turnEnd(handlers, context);
			assert.equal(messages.length, 0, "no reminder below the band");
			assert.equal(branchReads, 0, "below-band turns must not fetch history");
			tokens = remindAt;
			await run(tools, "new_context", {}, context);
			turnEnd(handlers, context, [{ toolName: "new_context", toolCallId: "id" }]);
			assert.equal(messages.length, 0);
			requireValue(handlers.get("turn_end"))(
				{ message: { role: "assistant", stopReason: "error" }, toolResults: [] },
				context,
			);
			assert.equal(messages.length, 0);
			requireValue(handlers.get("turn_end"))(
				{ message: { role: "assistant", stopReason: "aborted" }, toolResults: [] },
				context,
			);
			assert.equal(messages.length, 0);
			assert.equal(
				branchReads,
				0,
				"successful rollover batches, errors, and aborts need no history",
			);

			turnEnd(handlers, context);
			assert.equal(messages.length, 1);
			assert.match(requireValue(messages[0]).content, /Routine task-note update/);
			assert.deepEqual(requireValue(messages[0]).details, {
				windowId: "window-2",
				contextWindow,
				reserveTokens: reserve,
			});
			assert.equal(
				branchReads,
				0,
				"reminder checks use by-id ancestry, not a full branch copy",
			);
			branch.push({
				type: "custom_message",
				customType: "posthorse-reminder",
				details: requireValue(messages[0]).details,
			});

			tokens = threshold;
			turnEnd(handlers, context);
			assert.equal(messages.length, 1, "Pi does not roll at exact threshold equality");
			branch.pop();
			messages.length = 0;
			turnEnd(handlers, context);
			assert.equal(messages.length, 1, "Posthorse still offers a checkpoint at equality");
			assert.equal(branchReads, 0, "in-band checks do not materialize the branch");

			messages.length = 0;
			tokens = rolloverAt;
			turnEnd(handlers, context);
			assert.equal(
				messages.length,
				0,
				"Pi owns the first token that actually triggers rollover",
			);
			assert.equal(branchReads, 0, "rollover equality must not fetch history");
			tokens += 1_000;
			turnEnd(handlers, context);
			assert.equal(
				messages.length,
				0,
				"Posthorse also stays out of Pi's over-threshold path",
			);
			assert.equal(branchReads, 0, "over-threshold turns must not fetch history");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

await test("reminders respect live pending messages and tool calls even with a stop reason", async () => {
	await Promise.all(
		[false, true].map(async (pending) => {
			const { handlers, messages, context } = await setup();
			const host = {
				...usageContext(context, 100_000, 80_000),
				hasPendingMessages: () => pending,
			};
			const event = {
				message: { role: "assistant", stopReason: "stop", content: [] },
				toolResults: [],
				entries: [],
				continue: false,
				context: { pendingMessages: [] },
			};
			requireValue(handlers.get("turn_end"))(event, host);
			assert.equal(messages.length, pending ? 1 : 0);
		}),
	);
	const { handlers, messages, context } = await setup();
	requireValue(handlers.get("turn_end"))(
		{
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{
						type: "toolCall",
						id: "id",
						name: "get_context_remaining",
						arguments: {},
					},
				],
			},
			toolResults: [],
			entries: [],
			continue: false,
			context: { pendingMessages: [] },
		},
		usageContext(context, 100_000, 80_000),
	);
	assert.equal(messages.length, 1, "tool calls make a stop turn a working turn");
});

await test("a large reserve does not send checkpoint reminders in a fresh window", async () => {
	const { handlers, messages, context: base } = await setup();
	for (const tokens of [1000, 9000]) {
		turnEnd(handlers, usageContext(base, 400_000, tokens, 390_000));
	}
	assert.equal(
		messages.length,
		0,
		"a fresh 10K usable window must not immediately checkpoint again",
	);
	turnEnd(handlers, usageContext(base, 400_000, 9001, 390_000));
	assert.equal(messages.length, 1);
	assert.match(requireValue(messages[0]).content, /Routine task-note update/);
});

await test("each safety evaluation reads native usage and policy once, including unknown pages and final handoff validation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-snapshot-"));
	try {
		mkdirSync(join(dir, ".pi", "notes"), { recursive: true });
		writeFileSync(join(dir, ".pi", "notes", "state.md"), "saved state");
		const { handlers, tools, context } = await setup();
		context.cwd = dir;
		let usageReads = 0,
			policyReads = 0,
			known = true,
			enabled = true,
			available = true;
		context.getContextUsage = () => {
			usageReads++;
			if (!available) {
				return;
			}
			return {
				tokens: known ? 1000 : null,
				contextWindow: 100_000,
				percent: known ? 1 : null,
			};
		};
		context.getCompactionSettings = () => {
			policyReads++;
			return { enabled, reserveTokens: 16_384 };
		};
		const once = async <T>(
			action: () => T,
			expectedPolicyReads = 1,
			expectedUsageReads = 1,
		): Promise<Awaited<T>> => {
			usageReads = 0;
			policyReads = 0;
			const result = await action();
			assert.equal(
				usageReads,
				expectedUsageReads,
				"one native acquisition per policy consumer",
			);
			assert.equal(
				policyReads,
				expectedPolicyReads,
				"at most one settings acquisition per evaluation, only when needed",
			);
			return result;
		};
		const guidance = await once(() => guidanceFor(handlers, context));
		assert.match(guidance, /rollover line is 83,617 tokens used/);
		for (known of [true, false]) {
			for (const op of ["read", "list", "search"]) {
				assert.match(
					toolText(
						// Each evaluation owns the shared acquisition counters and current policy state.
						await once(() =>
							run(tools, "notes", { op, path: "state.md", query: "saved" }, context),
						),
					),
					/state\.md|saved state/,
				);
			}
			assert.match(
				toolText(
					await once(() => run(tools, "new_context", { handoff: "continue" }, context)),
				),
				/Requested/,
			);
		}
		enabled = false;
		const drafts = record(
			await once(() =>
				requireValue(handlers.get("turn_end"))(
					{
						message: { role: "assistant", stopReason: "toolUse" },
						toolResults: [{ toolName: "new_context", toolCallId: "id" }],
						entries: [],
						context: { pendingMessages: [] },
					},
					context,
				),
			),
		);
		assert.ok(Array.isArray(drafts.entries));
		assert.equal(
			record(drafts.entries[0]).summary,
			"continue",
			"final handoff evaluation is independent of execute",
		);
		const reminder = {
			role: "custom",
			customType: "posthorse-reminder",
			details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
		};
		const head = { role: "system", content: "" };
		assert.deepEqual(
			await once(
				() =>
					requireValue(handlers.get("context_with_system"))(
						{
							messages: [
								head,
								...Array.from({ length: 30 }, () => ({ ...reminder })),
							],
						},
						context,
					),
				2,
				2,
			),
			{ messages: [head] },
		);
		available = false;
		assert.match(
			toolText(
				await once(() => run(tools, "notes", { op: "read", path: "state.md" }, context), 0),
			),
			/saved state/,
			"an absent native reading is memoized too",
		);
		assert.match(
			guidanceFor(handlers, {
				...context,
				model: { contextWindow: 2_000_000 },
				getContextUsage: (): ReturnType<TestContext["getContextUsage"]> => undefined,
			}),
			/capacity is unknown/,
			"a virtual declaration is not a replacement for the native routed limit",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const archived of [10, 43_000]) {
	await test(`reminder lookups are leaf-certified and preserve the full kept range (${archived} archived entries)`, async () => {
		const { handlers, messages, context: base } = await setup();
		const manager = SessionManager.inMemory();
		for (let i = 0; i < archived; i++) {
			manager.appendCustomEntry("old", {});
		}
		const window = manager.appendCompaction("carry on", null, 100, { posthorse: 1 });
		const fingerprint = { windowId: window, contextWindow: 100_000, reserveTokens: 16_384 };
		const reminder = manager.appendCustomMessageEntry(
			"posthorse-reminder",
			"Checkpoint now",
			true,
			fingerprint,
		);
		manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		manager.appendCompaction("native summary", reminder, 100);
		let reads = 0;
		const context = {
			...usageContext(base, 100_000, 76_000),
			sessionManager: {
				getHeader: () => manager.getHeader(),
				getEntries: () => manager.getEntries(),
				getSessionId: () => manager.getSessionId(),
				getLeafId: () => manager.getLeafId(),
				getEntry: (id: string) => {
					reads++;
					return manager.getEntry(id);
				},
				getBranch: () => {
					throw new Error("Reminder checks must not copy full history");
				},
				getSessionDir: () => manager.getSessionDir(),
				getSessionFile: (): string | undefined => undefined,
				buildSessionProjection: emptyProjection,
			},
		};
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			0,
			"native compaction retains a reminder before its own entry",
		);
		assert.equal(
			reads,
			4,
			"cold lookup stops at the Posthorse boundary, independent of archive size",
		);
		for (let i = 0; i < 5; i++) {
			turnEnd(handlers, context);
		}
		assert.equal(reads, 9, "unchanged leaf needs only one by-id certification");
		manager.appendCustomEntry("new", {});
		reads = 0;
		turnEnd(handlers, context);
		assert.equal(reads, 2, "append lookup stops at the certified previous leaf");
		assert.equal(messages.length, 0);
		const removed = manager.appendCompaction("removed reminder", null, 100);
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			1,
			"removal permits a new reminder in the same logical window",
		);
		assert.deepEqual(requireValue(messages[0]).details, fingerprint);
		manager.branch(reminder);
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			1,
			"navigation back restores the kept reminder without stale negative state",
		);
		manager.branch(removed);
		requireValue(handlers.get("session_tree"))({}, context);
		turnEnd(handlers, context);
		assert.equal(messages.length, 2, "navigation forward restores its absence");
		await requireValue(handlers.get("session_start"))({}, context);
		turnEnd(handlers, context);
		assert.equal(
			messages.length,
			3,
			"session lifecycle invalidates branch facts, not safety snapshots",
		);

		const initial = SessionManager.inMemory();
		for (let i = 0; i < archived; i++) {
			initial.appendCustomEntry("old", {});
		}
		const noWindow = {
			...context,
			sessionManager: {
				...context.sessionManager,
				getHeader: () => initial.getHeader(),
				getEntries: () => initial.getEntries(),
				getSessionId: () => initial.getSessionId(),
				getLeafId: () => initial.getLeafId(),
				getEntry: (id: string) => {
					reads++;
					return initial.getEntry(id);
				},
			},
		};
		reads = 0;
		turnEnd(handlers, noWindow);
		assert.equal(reads, archived, "a negative cold lookup is complete, never capped");
		reads = 0;
		turnEnd(handlers, noWindow);
		assert.equal(reads, 1, "negative state is cached only for the certified leaf and session");
		assert.equal(messages.at(-1)?.details?.windowId, "initial");
	});
}

await test("guidance uses request-local sections and preserves custom or forced prompts", async () => {
	const { handlers, context } = await setup();
	const handler = requireValue(handlers.get("before_agent_start"));
	const sections: Record<string, string> = { other: "Keep this policy" };
	const options = { sections, customPrompt: "Custom instructions" };
	assert.equal(
		await handler(
			{ systemPrompt: "Custom instructions", systemPromptOptions: options },
			context,
		),
		undefined,
	);
	assert.equal(sections.other, "Keep this policy");
	const guidance = guidanceFor(handlers, context);
	assert.match(guidance, /Automatic context management \(Posthorse\)/);
	assert.match(guidance, /goal, progress, decisions, and next steps/);
	assert.match(guidance, /verify live state/);
	assert.match(guidance, /Configured context capacity: 100,000 tokens/);
	assert.match(guidance, /rollover line is 83,617 tokens used/);
	assert.match(
		guidance,
		/Before reporting a remaining-token count or changing your work plan because of context limits, call get_context_remaining/,
	);
	assert.match(guidance, /If usage is unknown, report it as unknown/);

	const forcedOptions = { sections: {}, forceSystemPrompt: "Forced instructions" };
	await handler({ systemPromptOptions: forcedOptions }, context);
	const event = {
		messages: [{ role: "system", content: "Forced instructions", timestamp: 0 }],
	};
	requireValue(handlers.get("context_with_system"))(event, context);
	assert.equal(forcedOptions.forceSystemPrompt, "Forced instructions");
	assert.equal(requireValue(event.messages[0]).content, "Forced instructions");
	assert.match(
		requireValue(event.messages[1]).content,
		/Configured context capacity: 100,000 tokens/,
	);

	const compacted = {
		messages: [
			{ role: "system", content: "Forced instructions", timestamp: 0 },
			{ role: "system", content: "", timestamp: 0 },
			{ role: "compactionSummary", summary: "Earlier work", tokensBefore: 0, timestamp: 0 },
		],
	};
	requireValue(handlers.get("context_with_system"))(compacted, context);
	assert.deepEqual(
		compacted.messages.map((message) => message.role),
		["system", "system", "custom", "compactionSummary"],
		"the hidden guidance follows every leading system message",
	);

	// Options belong to the run, not its turns: before_agent_start fires before turn_start.
	requireValue(handlers.get("turn_start"))({}, context);
	const continuing = {
		messages: [{ role: "system", content: "Forced instructions", timestamp: 0 }],
	};
	requireValue(handlers.get("context_with_system"))(continuing, context);
	assert.equal(continuing.messages.length, 2, "a continuing turn keeps forced guidance");

	requireValue(handlers.get("agent_settled"))({}, context);
	const settled = [
		{ role: "system", content: "Forced instructions", sections: record({}), timestamp: 0 },
	];
	requireValue(handlers.get("context_with_system"))({ messages: settled }, context);
	assert.equal(settled.length, 1, "a settled run clears the forced-prompt options");
	assert.match(
		stringValue(requireValue(settled[0]).sections.posthorse),
		/Configured context capacity: 100,000 tokens/,
	);
});

await test("disabled Pi compaction disables automatic Posthorse behavior but not new_context", async () => {
	const { handlers, messages, tools, context: base } = await setup();
	const context: TestContext = {
		...base,
		getContextUsage: () => ({ tokens: 99_000, contextWindow: 100_000, percent: 99 }),
		getCompactionSettings: () => ({ enabled: false, reserveTokens: 16_384 }),
	};
	const guidance = guidanceFor(handlers, context);
	assert.match(guidance, /Pi compaction is disabled/);
	assert.match(guidance, /Automatic context management \(Posthorse\)/);
	assert.match(guidance, /Configured context capacity: 100,000 tokens/);
	assert.doesNotMatch(guidance, /rollover line is .* tokens used/);
	turnEnd(handlers, context);
	assert.equal(messages.length, 0);
	const remaining = toolText(await run(tools, "get_context_remaining", {}, context));
	assert.match(remaining, /Automatic rollover is disabled/);
	assert.match(remaining, /1,000 tokens until the configured context limit/);
	const result = await run(tools, "new_context", {}, context);
	assert.match(toolText(result), /Requested a fresh Pi context/);
});

await test("disabling compaction filters persisted reminders without changing history or deduplication", async () => {
	const { handlers, context: base, messages } = await setup();
	let enabled = true;
	const reminder = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "Checkpoint now",
		details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const branch = [{ ...reminder, type: "custom_message", id: "reminder" }];
	const context = {
		...usageContext(base, 100_000, 76_000),
		getCompactionSettings: () => ({ enabled, reserveTokens: 16_384 }),
		sessionManager: {
			...indexedBranch(branch),
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: emptyProjection,
			getSessionDir: () => tmpdir(),
		},
	};
	const owner = { role: "user", content: "continue" };
	const head = { role: "system", content: "" };
	assert.equal(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, owner, reminder] },
			context,
		),
		undefined,
	);
	enabled = false;
	assert.deepEqual(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, owner, reminder] },
			context,
		),
		{
			messages: [head, owner],
		},
	);
	assert.equal(requireValue(branch[0]).content, "Checkpoint now", "raw history stays intact");
	enabled = true;
	turnEnd(handlers, context);
	assert.equal(messages.length, 0, "reenabling does not emit another reminder");
});

await test("reminder-free context and fork reminder filtering never read history", async () => {
	const { handlers, context } = await setup();
	const head = {
		role: "system",
		content: "",
		sections: { posthorse: guidanceFor(handlers, context) },
	};
	const marker = {
		role: "custom",
		customType: "context-window",
		content: "new",
		details: { windowId: "new" },
	};
	const user = { role: "user", content: "posthorse-reminder is just text here" };
	const other = { role: "custom", customType: "intercom_message", content: "keep" };
	let branchReads = 0;
	context.sessionManager.getBranch = () => {
		branchReads++;
		return [];
	};
	for (const messages of [[head], [head, user, other], [head, marker, user, other]]) {
		const original = structuredClone(messages);
		assert.equal(
			requireValue(handlers.get("context_with_system"))({ messages }, context),
			undefined,
		);
		assert.deepEqual(messages, original, "unrelated messages remain unchanged");
	}
	const current = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "current",
		details: { windowId: "new", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const stale = {
		...current,
		content: "stale",
		details: { ...current.details, windowId: "old" },
	};
	assert.deepEqual(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, marker, user, other, stale, current] },
			context,
		),
		{ messages: [head, marker, user, other, current] },
	);
	assert.equal(branchReads, 0, "the fork's window marker identifies the window");
});

await test("context filtering removes reminders from an older window or a different budget", async () => {
	const { handlers, context } = await setup();
	const head = { role: "system", content: "" };
	const marker = {
		role: "custom",
		customType: "context-window",
		content: "new",
		details: { windowId: "new" },
	};
	const current = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "current",
		details: { windowId: "new", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const old = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "old",
		details: { windowId: "old", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const otherModel = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "smaller model",
		details: { windowId: "new", contextWindow: 50_000, reserveTokens: 16_384 },
	};
	const otherReserve = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "other reserve",
		details: { windowId: "new", contextWindow: 100_000, reserveTokens: 64_000 },
	};
	const other = { role: "custom", customType: "intercom_message", content: "keep" };
	const filtered = record(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, marker, old, otherModel, otherReserve, other, current] },
			context,
		),
	);
	assert.deepEqual(filtered.messages, [head, marker, other, current]);
	assert.equal(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, marker, other, current] },
			context,
		),
		undefined,
	);
	// Before any rollover the window is "initial"; a reminder computed for another model size is still stale.
	const initial = {
		role: "custom",
		customType: "posthorse-reminder",
		content: "initial",
		details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
	};
	const filteredInitial = record(
		requireValue(handlers.get("context_with_system"))(
			{ messages: [head, otherModel, initial] },
			context,
		),
	);
	assert.deepEqual(filteredInitial.messages, [head, initial]);
});

await test("history reads current entries without opening every archived session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-history-test-"));
	try {
		mkdirSync(join(dir, "unrelated.jsonl"));
		const { tools, context: base } = await setup();
		const context = branchContext(base, {
			sessionDir: dir,
			branch: [
				{
					type: "message",
					id: "current",
					parentId: null,
					timestamp: "1",
					message: { role: "user", content: "keep me" },
				},
			],
		});

		const reads = await Promise.all(
			Array.from({ length: 5 }, () =>
				run(tools, "history", { op: "read", id: "current" }, context),
			),
		);
		for (const result of reads) {
			assert.match(toolText(result), /keep me/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session history recurses and returns newest matching entries first", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-recursive-history-test-"));
	try {
		const nested = join(dir, "subagents");
		mkdirSync(nested);
		const oldFile = join(dir, "old.jsonl");
		const newFile = join(nested, "new.jsonl");
		writeArchive(
			oldFile,
			JSON.stringify({
				type: "message",
				id: "old",
				parentId: null,
				timestamp: "1",
				message: { role: "user", content: "recursive needle old" },
			}),
		);
		writeArchive(
			newFile,
			[
				JSON.stringify({
					type: "context_window",
					id: "nested-window",
					parentId: null,
					timestamp: "2",
					handoff: "resume",
				}),
				JSON.stringify({
					type: "message",
					id: "nested-old",
					parentId: "nested-window",
					timestamp: "3",
					message: { role: "user", content: "recursive needle nested old" },
				}),
				JSON.stringify({
					type: "message",
					id: "nested-new",
					parentId: "nested-old",
					timestamp: "4",
					message: { role: "user", content: "recursive needle nested newest" },
				}),
			].join("\n"),
		);
		utimesSync(oldFile, new Date(1_000), new Date(1_000));
		utimesSync(newFile, new Date(2_000), new Date(2_000));
		const { tools, context: base } = await setup();
		let mayReadCurrentBranch = false;
		const context = branchContext(base, {
			sessionDir: dir,
			branch: () => {
				assert.ok(
					mayReadCurrentBranch,
					"all-session search must not normalize the current branch",
				);
				return [];
			},
		});
		context.sessionManager.getLeafId = () => null;
		const search = await run(
			tools,
			"history",
			{ op: "search", query: "recursive needle", all: true, limit: 2 },
			context,
		);
		const text = toolText(search);
		assert.match(
			text,
			/^4 \[subagent\] \[window nested-window\] \[nested-new@[\w-]{10}\] .+nested newest/s,
		);
		assert.doesNotMatch(text, /new\.jsonl/);
		assert.ok(text.includes(`[${archivedId("nested-new", "subagents/new.jsonl")}]`));
		assert.ok(text.indexOf("nested-new") < text.indexOf("nested-old"));
		assert.ok(!text.includes(`[${archivedId("old", "old.jsonl")}]`));
		mayReadCurrentBranch = true;
		const read = await run(
			tools,
			"history",
			{ op: "read", id: archivedId("nested-new", "subagents/new.jsonl") },
			context,
		);
		assert.match(toolText(read), /^4 \[subagent\] \[window nested-window\] .+nested newest/s);
		const legacy = await run(
			tools,
			"history",
			{ op: "read", id: archivedId("nested-new", "subagents/new.jsonl", true) },
			context,
		);
		assert.match(toolText(legacy), /nested newest/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history keeps the selected session after a cwd override but excludes foreign and unidentified archives", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-history-scope-"));
	try {
		const entry = (id: string, content: string) =>
			JSON.stringify({
				type: "message",
				id,
				parentId: null,
				message: { role: "user", content },
			});
		const header = (cwd?: string) => JSON.stringify({ type: "session", id: "fixture", cwd });
		const current = join(dir, "current.jsonl");
		writeFileSync(
			current,
			`${header(join(dir, "prior-cwd"))}\n${entry("current", "scope needle current")}`,
		);
		writeFileSync(
			join(dir, "same.jsonl"),
			`invalid prefix\nnull\n${header(process.cwd())}\n${entry("same", "scope needle same")}`,
		);
		writeFileSync(
			join(dir, "foreign.jsonl"),
			`${header(join(dir, "foreign"))}\n${entry("foreign", "scope needle foreign")}`,
		);
		writeFileSync(
			join(dir, "legacy.jsonl"),
			`${header()}\n${entry("legacy", "scope needle legacy")}`,
		);
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir, sessionFile: current });
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "scope needle", all: true },
				context,
			),
		);
		assert.match(hits, /\[user\] scope needle current/);
		assert.match(hits, /\[user\] scope needle same/);
		assert.doesNotMatch(hits, /\[user\] scope needle (foreign|legacy)/);
		assert.match(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: archivedId("current", "current.jsonl") },
					context,
				),
			),
			/scope needle current/,
		);
		await Promise.all(
			["foreign", "legacy"].map((source) =>
				assert.rejects(
					run(
						tools,
						"history",
						{ op: "read", id: archivedId(source, `${source}.jsonl`) },
						context,
					),
					/No history entry/,
				),
			),
		);
		await assert.rejects(
			run(tools, "history", { op: "read", id: "same@" }, context),
			/No history entry/,
		);
		await assert.rejects(
			run(tools, "history", { op: "read", id: "21:45:25.912Z" }, context),
			/Pass an id exactly as history search prints it, such as 1a2f07de/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history searches normalized text and reports native window ids", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "needle-only-in-id",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: "plain" },
		},
		{
			type: "message",
			id: "before",
			parentId: "needle-only-in-id",
			timestamp: "2",
			message: { role: "user", content: "needle before" },
		},
		{
			type: "context_window",
			id: "window-2",
			parentId: "before",
			timestamp: "3",
			handoff: "continue",
		},
		{
			type: "message",
			id: "after",
			parentId: "window-2",
			timestamp: "4",
			message: { role: "assistant", content: "needle after" },
		},
		{
			type: "message",
			id: "long",
			parentId: "after",
			timestamp: "5",
			message: { role: "user", content: `${"x".repeat(40_100)}needle tail` },
		},
	];
	const context = branchContext(base, { branch });
	const result = await run(tools, "history", { op: "search", query: "needle" }, context);
	const text = toolText(result);
	assert.doesNotMatch(text, /needle-only-in-id/);
	assert.ok(text.indexOf("[long]") < text.indexOf("[after]"));
	assert.match(text, /\[window initial\] \[before\]/);
	assert.match(text, /\[window window-2\] \[after\]/);

	const firstPage = await run(tools, "history", { op: "read", id: "long" }, context);
	assert.match(toolText(firstPage), /offset 40000/);
	const secondPage = await run(
		tools,
		"history",
		{ op: "read", id: "long", offset: 40_000 },
		context,
	);
	assert.match(toolText(secondPage), /needle tail/);
});

await test("history search skips entries already in the active context and says how many", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "earlier",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: "needle from an earlier window" },
		},
		{
			type: "context_window",
			id: "window-2",
			parentId: "earlier",
			timestamp: "2",
			handoff: "needle handoff",
		},
		{
			type: "message",
			id: "current",
			parentId: "window-2",
			timestamp: "3",
			message: { role: "user", content: "needle already visible" },
		},
		{
			type: "context_edit",
			id: "edit",
			parentId: "current",
			timestamp: "4",
			targetId: "current",
			replacement: { content: "needle replacement visible" },
		},
		{
			type: "custom_message",
			id: "reminder",
			parentId: "edit",
			timestamp: "5",
			customType: "posthorse-reminder",
			content: "needle checkpoint",
			display: true,
		},
	];
	// Pi projects the edited entry under its own id with the replacement text, as the model sees it. Pi also
	// projects checkpoint reminders that Posthorse may strip from model input.
	const context = {
		...base,
		sessionManager: {
			...base.sessionManager,
			...indexedBranch(branch),
			buildSessionProjection: () => ({
				entries: [
					{
						sourceEntry: requireValue(branch[1]),
						messages: [
							{
								role: "custom",
								content:
									"Context window window-2 starts here.\n\nHandoff from the previous window:\nneedle handoff",
							},
						],
					},
					{
						sourceEntry: requireValue(branch[2]),
						messages: [{ role: "user", content: "needle replacement visible" }],
					},
					{
						sourceEntry: requireValue(branch[4]),
						messages: [{ role: "custom", content: "needle checkpoint" }],
					},
				],
			}),
		},
	};
	const result = await run(tools, "history", { op: "search", query: "needle" }, context);
	const text = toolText(result);
	assert.match(text, /\[earlier\] \[user\] needle from an earlier window/);
	// The model sees only the replacement, so the original stays searchable even though "needle" survived the edit.
	assert.match(text, /\[current\] \[user\] needle already visible/);
	assert.match(text, /\[reminder\] \[custom:posthorse-reminder\] needle checkpoint/);
	assert.doesNotMatch(text, /replacement visible|needle handoff/);
	assert.match(text, /\n\[Skipped 2 matches already in your active context\.\]$/);
	assert.deepEqual(
		[
			result.details?.kind === "history-search" && result.details.skipped,
			result.details?.kind === "history-search" && result.details.more,
		],
		[2, false],
	);

	// An edit that keeps the text but drops an image leaves the image recoverable.
	const shot = {
		type: "message",
		id: "shot",
		parentId: null,
		timestamp: "6",
		message: {
			role: "user",
			content: [
				{ type: "text", text: "keep this text" },
				{ type: "image", data: "AA==", mimeType: "image/png" },
			],
		},
	};
	const trimmed = {
		...context,
		sessionManager: {
			...context.sessionManager,
			getBranch: () => [
				shot,
				{
					type: "context_edit",
					id: "shot-edit",
					parentId: "shot",
					timestamp: "7",
					targetId: "shot",
					replacement: { content: "keep this text" },
				},
			],
			buildSessionProjection: () => ({
				entries: [
					{
						sourceEntry: shot,
						messages: [{ role: "user", content: "keep this text" }],
					},
				],
			}),
		},
	};
	const image = toolText(
		await run(tools, "history", { op: "search", query: "image/png" }, trimmed),
	);
	assert.match(image, /\[shot\] \[user\] keep this text\n\[1 image: image\/png\]/);
	assert.doesNotMatch(image, /Skipped/);
});

await test("history ranks matching original content before recovery and lookup echoes without hiding either", async () => {
	const { tools, context: base } = await setup();
	const image = { type: "image", data: "UE5HREFUQQ==", mimeType: "image/png" };
	const branch = [
		{
			type: "message",
			id: "owner",
			message: { role: "user", content: "needle original request" },
		},
		{
			type: "message",
			id: "assistant",
			message: { role: "assistant", content: "needle original response" },
		},
		{
			type: "message",
			id: "result",
			message: {
				role: "toolResult",
				toolName: "read",
				content: "needle original output",
			},
		},
		{ type: "context_window", id: "window", handoff: "needle checkpoint" },
		{ type: "compaction", id: "summary", summary: "needle summary" },
		{ type: "branch_summary", id: "branch-summary", summary: "needle branch summary" },
		{
			type: "custom_message",
			id: "reminder",
			customType: "posthorse-reminder",
			content: "needle reminder",
		},
		{
			type: "message",
			id: "notes",
			message: { role: "toolResult", toolName: "notes", content: "needle saved note" },
		},
		{
			type: "message",
			id: "lookup",
			message: {
				role: "toolResult",
				toolName: "history",
				content: [{ type: "text", text: "needle recovered output" }, image],
			},
		},
		{
			type: "message",
			id: "rollover",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", name: "new_context", arguments: { handoff: "needle" } },
				],
			},
		},
		{
			type: "message",
			id: "mixed-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "notes",
						arguments: { op: "write", content: `needle ECHO ${"x".repeat(500)}` },
					},
					{
						type: "toolCall",
						name: "bash",
						arguments: { command: "needle MATCHING SIBLING" },
					},
				],
			},
		},
		{
			type: "message",
			id: "mixed-prose",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "needle MATCHING PROSE" },
					{ type: "text", text: "second line" },
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: `needle ECHO ${"x".repeat(500)}` },
					},
				],
			},
		},
		{
			type: "message",
			id: "mixed-echo",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "needle lookup-only" },
					},
					{ type: "text", text: "ordinary prose does not match" },
				],
			},
		},
		{
			type: "message",
			id: "current-search",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "[assistant] needle MATCHING PROSE" },
					},
				],
			},
		},
	].map((entry, index, entries) =>
		Object.assign({}, entry, {
			timestamp: `${index}`,
			parentId: entries[index - 1]?.id ?? null,
		}),
	);
	const context = branchContext(base, { branch });
	const search = async (query: string, limit = 50) =>
		toolText(await run(tools, "history", { op: "search", query, limit }, context));
	const ids = (text: string) =>
		[...text.matchAll(/\[window [^\]]+\] \[([^\]]+)\]/g)].map((match) => match[1]);
	const all = await search("NEEDLE");
	assert.deepEqual(ids(all), [
		"mixed-prose",
		"mixed-call",
		"result",
		"assistant",
		"owner",
		"current-search",
		"mixed-echo",
		"rollover",
		"lookup",
		"notes",
		"reminder",
		"branch-summary",
		"summary",
		"window",
	]);
	const originals = await search("needle", 5);
	assert.deepEqual(ids(originals), ids(all).slice(0, 5));
	assert.match(originals, /MATCHING PROSE/);
	assert.match(originals, /MATCHING SIBLING/);
	assert.doesNotMatch(originals, /ECHO/);
	assert.deepEqual(ids(await search("needle", 1)), ["mixed-prose"]);
	assert.deepEqual(ids(await search("needle MATCHING PROSE\nsecond line", 1)), ["mixed-prose"]);
	assert.deepEqual(ids(await search("[assistant] needle MATCHING PROSE", 1)), ["mixed-prose"]);
	assert.deepEqual(ids(await search("lookup-only")), ["mixed-echo"]);
	assert.match(all, /\[window window\] \[mixed-call\]/);
	const read = await run(tools, "history", { op: "read", id: "mixed-call" }, context);
	assert.match(toolText(read), /needle ECHO/);
	assert.match(toolText(read), /MATCHING SIBLING/);
	const recovered = await run(tools, "history", { op: "read", id: "lookup" }, context);
	assert.match(toolText(recovered), /needle recovered output/);
	assert.deepEqual(recovered.content.slice(1), [image]);
});

await test("archived history preserves Unicode separators across chunks and an unterminated final record", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-jsonl-"));
	try {
		const { tools, context: base } = await setup();
		const body = `${"x".repeat(66_000)}unicode needle\u2028line\u2029paragraph`;
		const entries = [
			{
				type: "context_window",
				id: "unicode-window",
				parentId: null,
				handoff: "prior\u2028checkpoint",
			},
			{
				type: "message",
				id: "unicode",
				parentId: "unicode-window",
				message: { role: "user", content: body },
			},
			{
				type: "message",
				id: "last",
				parentId: "unicode",
				message: { role: "user", content: "final needle\u2029tail" },
			},
		];
		writeArchive(
			join(dir, "session.jsonl"),
			entries.map((entry) => JSON.stringify(entry)).join("\r\n"),
		);
		const context = branchContext(base, { sessionDir: dir });
		const hits = toolText(
			await run(tools, "history", { op: "search", query: "needle", all: true }, context),
		);
		assert.ok(
			hits.includes(`[window unicode-window] [${archivedId("unicode", "session.jsonl")}]`),
		);
		assert.ok(
			hits.includes(`[window unicode-window] [${archivedId("last", "session.jsonl")}]`),
		);
		const read = toolText(
			await run(tools, "history", { op: "read", id: "unicode", offset: 66_000 }, context),
		);
		assert.ok(read.endsWith(body.slice(66_000 - "[user] ".length)));
		assert.ok(
			toolText(await run(tools, "history", { op: "read", id: "last" }, context)).endsWith(
				"[user] final needle\u2029tail",
			),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history preserves assistant failures and ranks them ahead of recovery echoes", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "failed",
			message: {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "HTTP 429 QUOTA_EXCEEDED",
			},
		},
		{
			type: "message",
			id: "partial",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Partial response" },
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "prior state" },
					},
				],
				stopReason: "aborted",
				errorMessage: "QUOTA_EXCEEDED while streaming",
			},
		},
		{
			type: "message",
			id: "echo",
			message: {
				role: "toolResult",
				toolName: "notes",
				content: "QUOTA_EXCEEDED copied into notes",
			},
		},
	];
	const context = branchContext(base, { branch });
	assert.ok(
		toolText(await run(tools, "history", { op: "read", id: "failed" }, context)).endsWith(
			"[assistant] [error] HTTP 429 QUOTA_EXCEEDED",
		),
	);
	const partial = toolText(await run(tools, "history", { op: "read", id: "partial" }, context));
	assert.match(partial, /Partial response/);
	assert.match(partial, /\[aborted\] QUOTA_EXCEEDED while streaming/);
	const hit = toolText(
		await run(tools, "history", { op: "search", query: "QUOTA_EXCEEDED", limit: 1 }, context),
	);
	assert.match(hit, /\[partial\] \[assistant\] \[aborted\] QUOTA_EXCEEDED while streaming/);
	assert.doesNotMatch(hit, /\[echo\]/);
});

await test("all-session ranking keeps older originals ahead of newer echoes before applying the result limit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-ranking-test-"));
	try {
		const old = {
			type: "message",
			id: "old",
			message: { role: "user", content: "needle oldest original" },
		};
		const newer = {
			type: "message",
			id: "newer",
			message: { role: "toolResult", toolName: "bash", content: "needle newer original" },
		};
		const echoes = Array.from({ length: 6 }, (_, index) => ({
			type: "message",
			id: `echo-${index}`,
			message: {
				role: "toolResult",
				toolName: "history",
				content: `needle echo-only ${index}`,
			},
		}));
		for (const [index, entries] of [[old], [newer, ...echoes], [echoes[5]]].entries()) {
			const file = join(dir, `${index}.jsonl`);
			writeArchive(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
			utimesSync(file, new Date((index + 1) * 1000), new Date((index + 1) * 1000));
		}
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const search = async (query: string, limit: number) =>
			toolText(
				await run(tools, "history", { op: "search", query, all: true, limit }, context),
			);
		const ids = (text: string) =>
			[...text.matchAll(/\[window initial\] \[([^\]]+)\]/g)].map((match) => match[1]);
		assert.deepEqual(ids(await search("needle", 1)), [archivedId("newer", "1.jsonl")]);
		assert.deepEqual(ids(await search("needle", 2)), [
			archivedId("newer", "1.jsonl"),
			archivedId("old", "0.jsonl"),
		]);
		assert.deepEqual(ids(await search("needle", 4)), [
			archivedId("newer", "1.jsonl"),
			archivedId("old", "0.jsonl"),
			archivedId("echo-5", "2.jsonl"),
			archivedId("echo-5", "1.jsonl"),
		]);
		const all = await search("needle", 50);
		assert.deepEqual(ids(all), [
			archivedId("newer", "1.jsonl"),
			archivedId("old", "0.jsonl"),
			archivedId("echo-5", "2.jsonl"),
			...echoes.map((entry) => archivedId(entry.id, "1.jsonl")).reverse(),
		]);
		assert.ok(
			all
				.split("\n")
				.some(
					(line) =>
						line.includes(`[${archivedId("echo-5", "2.jsonl")}]`) &&
						!line.includes("[subagent]"),
				),
		);
		assert.doesNotMatch(all, /\d\.jsonl/);
		assert.deepEqual(ids(await search("echo-only", 2)), [
			archivedId("echo-5", "2.jsonl"),
			archivedId("echo-5", "1.jsonl"),
		]);
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			run(
				tools,
				"history",
				{ op: "search", query: "needle", all: true },
				context,
				controller.signal,
			),
			{ name: "AbortError" },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("a reminder before a native compaction does not suppress the next reminder", async () => {
	const { handlers, messages, context: base } = await setup();
	const branch: Record<string, unknown>[] = [
		{
			type: "custom_message",
			id: "old-reminder",
			customType: "posthorse-reminder",
			details: { windowId: "initial", contextWindow: 100_000, reserveTokens: 16_384 },
		},
		{ type: "message", id: "kept", message: { role: "user", content: "kept tail" } },
		{ type: "compaction", id: "native", summary: "native summary", firstKeptEntryId: "kept" },
	];
	const context = {
		...usageContext(base, 100_000, 76_000),
		sessionManager: {
			...indexedBranch(branch),
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: emptyProjection,
			getSessionDir: () => tmpdir(),
		},
	};
	turnEnd(handlers, context);
	assert.equal(messages.length, 1);
	branch.push({
		type: "custom_message",
		id: "new-reminder",
		customType: "posthorse-reminder",
		details: requireValue(messages[0]).details,
	});
	turnEnd(handlers, context);
	assert.equal(messages.length, 1, "still one reminder per window and budget");
});

await test("new_context beside a failed sibling tool does not suppress the reminder", async () => {
	const { handlers, messages, tools, context: base } = await setup();
	const context = usageContext(base, 100_000, 76_000);
	await run(tools, "new_context", {}, context);
	turnEnd(handlers, context, [
		{ toolName: "new_context", toolCallId: "id" },
		{ toolName: "bash", isError: true },
	]);
	assert.equal(
		messages.length,
		1,
		"Pi will not commit the boundary, so the checkpoint reminder still applies",
	);
	messages.length = 0;
	await run(tools, "new_context", {}, context);
	turnEnd(handlers, context, [
		{ toolName: "new_context", toolCallId: "id" },
		{ toolName: "bash", isError: false },
	]);
	assert.equal(messages.length, 0, "a fully successful batch rolls over; no reminder needed");
});

await test("automatic handoff carries trailing synchronous results, with entry ids and no base64", async () => {
	const { handlers, context } = await setup();
	const image = {
		type: "image",
		data: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
		mimeType: "image/png",
	};
	const batch: Record<string, unknown>[] = [
		{
			type: "context_window",
			id: "older-window",
			handoff: "FIRST read obsolete-checkpoint.md",
		},
		{
			type: "message",
			id: "owner",
			timestamp: "1",
			message: { role: "user", content: "run the checks" },
		},
		{
			type: "message",
			id: "assistant-1",
			timestamp: "2",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "ASSISTANT PROSE" },
					{
						type: "toolCall",
						id: "call-1",
						name: "bash",
						arguments: { command: "npm test" },
					},
					{
						type: "toolCall",
						id: "call-2",
						name: "read",
						arguments: { path: "missing.txt" },
					},
					{ type: "toolCall", id: "call-3", name: "screenshot", arguments: {} },
				],
			},
		},
		{
			type: "message",
			id: "result-1",
			timestamp: "3",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [
					{
						type: "text",
						text: `3 tests failed FAILURE DETAIL ${"z".repeat(30_000)} FAILURE TAIL`,
					},
				],
			},
		},
		{
			type: "message",
			id: "result-2",
			timestamp: "4",
			message: {
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "read",
				isError: true,
				content: "ENOENT missing.txt",
			},
		},
		{
			type: "message",
			id: "result-3",
			timestamp: "5",
			message: {
				role: "toolResult",
				toolCallId: "call-3",
				toolName: "screenshot",
				content: [image],
			},
		},
	];
	const handoff = automaticHandoff(handlers, context, batch);
	assert.ok(handoff.length <= 20_000);
	assert.match(
		handoff,
		/Tool result evidence \(current projected window; may already have been received or handled; not current progress\)/,
	);
	assert.match(handoff, /Tool-call entry assistant-1/);
	assert.match(handoff, /\[result entry result-1\]\n3 tests failed FAILURE DETAIL/);
	assert.match(handoff, /Call arguments: \{"command":"npm test"\}/);
	assert.match(handoff, /middle omitted[\s\S]*FAILURE TAIL/);
	assert.match(handoff, /\[error entry result-2\]\nENOENT missing.txt/);
	assert.match(
		handoff,
		/\[result entry result-3\]\n\[1 image: image\/png\] — recover with history read id result-3/,
	);
	assert.doesNotMatch(handoff, /ASSISTANT PROSE|QUJDREVG/);
	assert.ok(
		handoff.indexOf("entry result-1") < handoff.indexOf("entry result-2"),
		"results keep their order",
	);
	assert.ok(handoff.indexOf("entry owner") < handoff.indexOf("Tool result evidence"));
	assert.ok(handoff.indexOf("entry result-3") < handoff.indexOf("older checkpoint"));
	assert.match(handoff, /FIRST read obsolete-checkpoint\.md/);

	for (const stopReason of ["error", "aborted", "length"]) {
		const interrupted = automaticHandoff(handlers, context, [
			...batch,
			{
				type: "message",
				id: "assistant-interrupted",
				timestamp: "6",
				message: { role: "assistant", stopReason, content: "I received these results" },
			},
		]);
		assert.match(interrupted, /Tool result evidence/);
		assert.match(interrupted, /entry result-3/);
		assert.doesNotMatch(interrupted, /no model has seen|no model has consumed/);
	}

	const truncatedCall = automaticHandoff(handlers, context, [
		...batch,
		{
			type: "message",
			id: "assistant-length",
			timestamp: "6",
			message: {
				role: "assistant",
				stopReason: "length",
				content: [
					{
						type: "toolCall",
						id: "truncated-call",
						name: "write",
						arguments: { path: "secret" },
					},
				],
			},
		},
		{
			type: "message",
			id: "truncated-result",
			timestamp: "7",
			message: {
				role: "toolResult",
				toolCallId: "truncated-call",
				toolName: "write",
				isError: true,
				content: "not executed",
			},
		},
	]);
	assert.match(truncatedCall, /Tool-call entry assistant-length/);
	assert.match(truncatedCall, /\[error entry truncated-result\]\nnot executed/);
	assert.doesNotMatch(truncatedCall, /entry result-3/);

	const consumed = automaticHandoff(handlers, context, [
		...batch,
		{
			type: "message",
			id: "assistant-2",
			timestamp: "6",
			message: { role: "assistant", stopReason: "stop", content: "All done." },
		},
	]);
	assert.doesNotMatch(consumed, /Tool result evidence|FAILURE DETAIL|ENOENT/);
	assert.match(consumed, /run the checks/);

	const calls = Array.from({ length: 300 }, (_, index) => ({
		type: "toolCall",
		id: `stress-call-${index}`,
		name: "read",
		arguments: { path: `${index}.txt` },
	}));
	const resultIds = calls.map(
		(_, index) => `00000000-0000-7000-8000-${index.toString().padStart(12, "0")}`,
	);
	const stressed = automaticHandoff(handlers, context, [
		{ type: "context_window", id: "prior", handoff: "p".repeat(6000) },
		{
			type: "message",
			id: "first-owner",
			timestamp: "1",
			message: { role: "user", content: "a".repeat(6000) },
		},
		{
			type: "message",
			id: "latest-owner",
			timestamp: "2",
			message: { role: "user", content: "b".repeat(6000) },
		},
		{
			type: "custom_message",
			id: "latest-input",
			timestamp: "3",
			customType: "intercom",
			content: "c".repeat(6000),
			display: true,
		},
		{
			type: "message",
			id: "stress-assistant",
			timestamp: "4",
			message: { role: "assistant", stopReason: "toolUse", content: calls },
		},
		...calls.map((call, index) => ({
			type: "message",
			id: resultIds[index],
			timestamp: `${index + 5}`,
			message: {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: `result ${index} ${"r".repeat(1000)}`,
			},
		})),
	]);
	assert.ok(stressed.length <= 20_000);
	for (const id of resultIds) {
		assert.match(stressed, new RegExp(`entry ${id}\\]`));
	}
});

await test("retained edited async receipts are excluded by source identity while discarded edits keep history pointers", () => {
	const call = {
		type: "message",
		id: "call-entry",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "receipt-call",
					name: "work",
					async: true,
					arguments: {},
				},
			],
		},
	};
	const result = {
		type: "message",
		id: "result-entry",
		message: {
			role: "toolResult",
			toolCallId: "receipt-call",
			toolName: "work",
			content: "PRIVATE_ORIGINAL_RECEIPT",
		},
	};
	const edit = {
		type: "context_edit",
		id: "edit-entry",
		targetId: result.id,
		replacement: { content: "APPROVED_RECEIPT" },
	};
	const projected = [
		{ sourceEntry: call, messages: [call.message] },
		{
			sourceEntry: result,
			messages: [{ ...result.message, content: edit.replacement.content }],
		},
	];
	const entries = [call, result, edit];
	const discarded = buildAutoHandoff(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
	});
	assert.match(discarded, /\[result entry edit-entry\]\nAPPROVED_RECEIPT/);
	assert.doesNotMatch(discarded, /PRIVATE_ORIGINAL_RECEIPT/);
	const retained = buildAutoHandoff(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set([call.id, result.id]),
	});
	assert.doesNotMatch(retained, /Tool result evidence|APPROVED_RECEIPT|PRIVATE_ORIGINAL_RECEIPT/);
});

await test("async receipt recovery shares the handoff header budget across earlier batches", async () => {
	const { handlers, context } = await setup();
	const branch: Record<string, unknown>[] = [
		{
			type: "message",
			id: "owner",
			message: { role: "user", content: "Check prior receipts before taking action." },
		},
	];
	for (let index = 0; index < 600; index++) {
		const id = `00000000-0000-7000-8000-${index.toString().padStart(12, "0")}`;
		branch.push(
			{
				type: "message",
				id: `call-${index}`,
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [
						{
							type: "toolCall",
							id,
							name: "work",
							async: true,
							arguments: { index },
						},
					],
				},
			},
			{
				type: "message",
				id,
				message: {
					role: "toolResult",
					toolCallId: id,
					toolName: "work",
					content: `Receipt ${index} ${"r".repeat(1000)}`,
				},
			},
			{
				type: "message",
				id: `response-${index}`,
				message: { role: "assistant", stopReason: "stop", content: "Complete" },
			},
		);
	}
	const handoff = automaticHandoff(handlers, context, branch);
	assert.ok(handoff.length <= 20_000);
	const omitted = Number(
		handoff.match(/Omitted (\d+) earlier tool result\(s\) whose headers could not fit/)?.[1],
	);
	assert.ok(
		omitted > 0 && omitted < 599,
		"earlier batches remain eligible under the shared header budget",
	);
	assert.equal((handoff.match(/\[result entry /g) ?? []).length, 600 - omitted);
	assert.match(handoff, /entry 00000000-0000-7000-8000-000000000599\]/);
	assert.match(handoff, /history search\/read to recover them/);
	assert.match(handoff, /owner input.*entry owner/);
	assert.doesNotMatch(handoff, /no model has seen|no model has consumed/);
});

await test("same-MIME context edits expose the original image without re-listing its replacement", async () => {
	const { tools, context } = await setup();
	const manager = SessionManager.inMemory();
	const caption = { type: "text", text: "same caption" } as const;
	const original = { type: "image", data: "AA==", mimeType: "image/png" } as const;
	const id = manager.appendMessage({ role: "user", content: [caption, original], timestamp: 1 });
	const edit = manager.appendContextEdit(id, {
		content: [caption, { ...original, data: "AQ==" }],
	});
	const ctx = { ...context, sessionManager: manager };
	const found = toolText(await run(tools, "history", { op: "search", query: "image/png" }, ctx));
	assert.ok(found.includes(`[${id}]`), found);
	assert.ok(!found.includes(`[${edit}]`), found);
	assert.deepEqual((await run(tools, "history", { op: "read", id }, ctx)).content.slice(1), [
		original,
	]);
});

await test("non-persisting history pages across active and archived entries, original before echo", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "history-memory-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previous;
		}
	});
	const peer = SessionManager.create(dir);
	const archived = peer.appendMessage({ role: "user", content: "needle peer", timestamp: 1 });
	peer.appendMessage(fauxAssistantMessage("done"));
	const manager = SessionManager.inMemory(dir);
	const active = manager.appendMessage({ role: "user", content: "needle active", timestamp: 1 });
	const echo = manager.appendMessage({
		role: "toolResult",
		toolCallId: "search",
		toolName: "history",
		content: [{ type: "text", text: "needle echo" }],
		isError: false,
		timestamp: 2,
	});
	manager.appendCompaction("after", null, 1000);
	const { tools, context } = await setup();
	const ctx = { ...context, cwd: dir, sessionManager: manager };
	const search = { op: "search", query: "needle", limit: 1 };
	assert.ok(toolText(await run(tools, "history", search, ctx)).includes(`[${active}]`));
	let cursor: string | undefined;
	const ids: string[] = [];
	do {
		const { id, output } = historySearchPage(
			await run(tools, "history", { ...search, all: true, cursor }, ctx),
		);
		assert.ok(!ids.includes(id));
		ids.push(id);
		assert.match(toolText(await run(tools, "history", { op: "read", id }, ctx)), /needle/u);
		cursor = output.match(/continue with cursor "([^"]+)"/u)?.[1];
	} while (cursor !== undefined);
	assert.deepEqual(
		ids.map((id) => id.split("@")[0]),
		[active, archived, echo],
	);
});

await test("notes and history page whole code points with lossless continuation offsets", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "unicode-pages-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { tools, context } = await setup();
	const manager = SessionManager.inMemory(dir);
	const ctx = { ...context, cwd: dir, sessionManager: manager };
	const content = "a".repeat(39_999 - "[user] ".length) + "💡end";
	const id = manager.appendMessage({ role: "user", content, timestamp: 1 });
	const path = "task.md";
	await run(tools, "notes", { op: "write", path, content: "💡z" }, ctx);
	for (const [name, args, expected] of [
		["notes", { path, limit: 1 }, "💡z"],
		["history", { id }, `[user] ${content}`],
	] as const) {
		let offset = 0;
		let restored = "";
		do {
			const result = await run(tools, name, { op: "read", ...args, offset }, ctx);
			const page = result.details;
			assert.ok(page?.kind === "note-read" || page?.kind === "history-read");
			const text = toolText(result);
			assert.ok(text.isWellFormed());
			assert.ok(page.end > offset);
			const start = requireValue(page.headerLength);
			restored += text.slice(start, start + page.end - offset);
			offset = page.end;
		} while (offset < expected.length);
		assert.equal(restored, expected);
	}
	// The emoji straddles the 64 KiB decoder boundary. Later chunks must keep the page start.
	const prefix = "a".repeat(64 * 1024 - 2);
	await run(tools, "notes", { op: "write", path, content: `${prefix}💡end` }, ctx);
	const offset = prefix.length - 1;
	const page = await run(tools, "notes", { op: "read", path, offset, limit: 4 }, ctx);
	assert.equal(page.details?.kind, "note-read");
	assert.equal(page.details.offset, offset);
	assert.equal(page.details.end, offset + 4);
	assert.match(toolText(page), /\na💡e\n\[chars /u);
});

await test("notes explains when a path must be relative", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "notes-path-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { tools, context, toolDefinitions } = await setup();
	const schema = record(toolDefinitions.find(({ name }) => name === "notes")?.parameters);
	const description = stringValue(record(record(schema.properties).path).description);
	assert.match(description, /write and append require a relative path/iu);
	assert.match(
		description,
		/With scope, use a relative path\. Without scope, read also accepts an absolute path inside this session's notes directory\./u,
	);
	for (const op of ["write", "append"]) {
		await assert.rejects(
			notesIn(tools, context)(cwd, {
				op,
				path: join(cwd, ".pi", "notes", "task.md"),
				content: "x",
			}),
			new RegExp(`notes ${op}.*relative path.*task.md`, "u"),
		);
	}
});

await test("history and its all parameter describe child runs in project-wide searches", async () => {
	const { toolDefinitions } = await setup();
	const history = requireValue(toolDefinitions.find(({ name }) => name === "history"));
	const properties = record(record(history.parameters).properties);
	assert.match(
		stringValue(history.description),
		/all=true includes this project's other sessions and child runs/u,
	);
	assert.match(stringValue(record(properties.all).description), /other sessions and child runs/u);
});

await test("the reference explains rollover, history visibility, and child run provenance", () => {
	const reference = readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8");
	assert.ok(reference.includes("Automatic rollover without a generated progress summary"));
	assert.ok(
		reference.includes(
			"`search` skips content already visible in the active context, but earlier image-bearing versions remain searchable",
		),
	);
	assert.ok(/Hits from child runs .* are tagged `\[subagent\]`/u.test(reference));
});

await test("history returns stored images for a requested entry and summarizes them elsewhere", async () => {
	const { handlers, tools, context: base } = await setup();
	const png = { type: "image", data: "UE5HREFUQQ==", mimeType: "image/png" };
	const jpeg = { type: "image", data: "SlBFR0RBVEE=", mimeType: "image/jpeg" };
	const webp = { type: "image", data: "V0VCUERBVEE=", mimeType: "image/webp" };
	const branch = [
		{
			type: "message",
			id: "img-user",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: [png] },
		},
		{
			type: "message",
			id: "img-tool",
			parentId: "img-user",
			timestamp: "2",
			message: { role: "toolResult", toolName: "screenshot", content: [jpeg] },
		},
		{
			type: "message",
			id: "mixed",
			parentId: "img-tool",
			timestamp: "3",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "look at this" },
					webp,
					{ type: "text", text: "and fix it" },
				],
			},
		},
	];
	const context = branchContext(base, { branch });

	const user = await run(tools, "history", { op: "read", id: "img-user" }, context);
	assert.match(
		stringValue(requireValue(user.content[0]).text),
		/\[user\] \[1 image: image\/png\]/,
	);
	assert.deepEqual(user.content.slice(1), [png]);
	const tool = await run(tools, "history", { op: "read", id: "img-tool" }, context);
	assert.match(
		stringValue(requireValue(tool.content[0]).text),
		/\[toolResult\] \[1 image: image\/jpeg\]/,
	);
	assert.deepEqual(tool.content.slice(1), [jpeg]);
	const mixed = await run(tools, "history", { op: "read", id: "mixed" }, context);
	assert.match(
		stringValue(requireValue(mixed.content[0]).text),
		/look at this\nand fix it\n\[1 image: image\/webp\]/,
	);
	assert.deepEqual(mixed.content.slice(1), [webp]);
	const laterPage = await run(tools, "history", { op: "read", id: "mixed", offset: 5 }, context);
	assert.equal(laterPage.content.length, 1, "images ride along with the first page only");

	const longImage = [
		{
			type: "message",
			id: "long-image",
			parentId: null,
			timestamp: "4",
			message: {
				role: "user",
				content: [{ type: "text", text: "z".repeat(25_000) }, png],
			},
		},
	];
	const tightImage = branchContext(usageContext(base, 100_000, 82_117), { branch: longImage });
	const tight = await run(tools, "history", { op: "read", id: "long-image" }, tightImage);
	assert.deepEqual(tight.content.slice(1), [png], "a tight read still returns the next image");
	assert.match(
		toolText(tight),
		/\[chars 0-1000 of \d+\][\s\S]*and offset 1000 and imageOffset 1\./,
	);

	const search = toolText(
		await run(tools, "history", { op: "search", query: "image/" }, context),
	);
	assert.match(search, /\[img-tool\] \[toolResult\] \[1 image: image\/jpeg\]/);
	assert.match(search, /\[img-user\] \[user\] \[1 image: image\/png\]/);
	assert.doesNotMatch(search, /UE5HREFUQQ|SlBFR0RBVEE/);

	const handoff = automaticHandoff(handlers, context, branch);
	assert.match(
		handoff,
		/\[owner input \| 1 \| entry img-user\]\n\[1 image: image\/png\] — recover with history read id img-user/,
	);
	assert.match(
		handoff,
		/look at this\nand fix it\n\[1 image: image\/webp\] — recover with history read id mixed/,
	);
	assert.doesNotMatch(handoff, /UE5HREFUQQ|SlBFR0RBVEE|V0VCUERBVEE/);
});

await test("history image continuations preserve order and text, even near the rollover line", async () => {
	await Promise.all(
		["short", "x".repeat(25_000)].map(async (text) => {
			const { handlers, tools, context: base } = await setup();
			const images = Array.from({ length: 13 }, (_, index) => ({
				type: "image",
				mimeType: "image/png",
				data: Buffer.from(`image ${index}`).toString("base64"),
			}));
			const context = branchContext(usageContext(base, 32_000, 1_000), {
				branch: [
					{
						type: "message",
						id: "images",
						message: { role: "user", content: [{ type: "text", text }, ...images] },
					},
				],
			});
			let offset = 0,
				imageOffset = 0;
			let recoveredText = "";
			const recoveredImages = [];
			for (let page = 0; page < 30; page++) {
				requireValue(handlers.get("turn_start"))({}, context);
				const result = await run(
					tools,
					"history",
					{ op: "read", id: "images", offset, imageOffset },
					context,
				);
				const display = result.details;
				assert.equal(display?.kind, "history-read");
				recoveredText += toolText(result).slice(
					display.headerLength,
					display.headerLength + display.end - display.offset,
				);
				recoveredImages.push(...result.content.slice(1));
				const next =
					toolText(result).match(/and offset (\d+) and imageOffset (\d+)\./) ?? undefined;
				if (next === undefined) {
					break;
				}
				offset = Number(next[1]);
				imageOffset = Number(next[2]);
				assert.ok(offset > display.offset || imageOffset > (display.imageOffset ?? 0));
			}
			assert.equal(recoveredText, `[user] ${text}\n[13 images: image/png]`);
			assert.deepEqual(recoveredImages, images);
			const pastImage = await run(
				tools,
				"history",
				{ op: "read", id: "images", imageOffset: 14 },
				context,
			);
			assert.equal(
				toolText(pastImage),
				'Image offset 14 is past the end of history entry "images" (13 images). Restart with offset 0 and imageOffset 0.',
			);
			assert.equal(pastImage.content.length, 1);
			const tight = usageContext(context, 32_000, 14_117);
			const page = await run(
				tools,
				"history",
				{ op: "read", id: "images", offset: 5, imageOffset: 4 },
				tight,
			);
			assert.deepEqual(page.content.slice(1), [images[4]]);
			assert.match(toolText(page), /and offset \d+ and imageOffset 5\./);
		}),
	);
});

await test("small-context configurations are unsupported; larger ones derive honest budgets", async () => {
	await Promise.all(
		[4096, 8_192, 16_384].map(async (contextWindow) => {
			const { handlers, tools, messages, context: base } = await setup();
			const context = usageContext(base, contextWindow, contextWindow - 500);
			const guidance = guidanceFor(handlers, context);
			assert.match(guidance, /unsupported configuration/);
			assert.match(
				guidance,
				new RegExp(
					`Configured context capacity: ${contextWindow.toLocaleString("en-US")} tokens`,
				),
			);
			assert.match(
				guidance,
				/Lower compaction.reserveTokens in Pi settings or use a larger-context model/,
			);
			assert.doesNotMatch(guidance, /% used/);
			turnEnd(handlers, context);
			assert.equal(messages.length, 0, `${contextWindow}: no reminder`);
			assert.equal(
				automaticResult(handlers, context, []),
				undefined,
				`${contextWindow}: Pi keeps its own compaction`,
			);
			const remaining = toolText(await run(tools, "get_context_remaining", {}, context));
			assert.match(remaining, /unsupported configuration/);
			assert.match(remaining, /500 tokens until the configured context limit/);
			const rollover = await run(tools, "new_context", { handoff: "still works" }, context);
			assert.match(toolText(rollover), /Requested a fresh Pi context/);
			const oldLimit = Math.min(20_000, Math.floor(contextWindow / 2) * 4);
			if (oldLimit < 20_000) {
				await assert.rejects(
					run(tools, "new_context", { handoff: "x".repeat(oldLimit) }, context),
					/too large for the active model/i,
				);
			}
		}),
	);

	{
		const { handlers, messages, context: base } = await setup();
		// 32,768 - 16,384 leaves 16,384 usable: line at 16,385 (50%), band 1,638 tokens wide.
		const context = usageContext(base, 32_768, 15_000);
		const guidance = guidanceFor(handlers, context);
		assert.match(guidance, /rollover line is 16,385 tokens used/);
		turnEnd(handlers, context);
		assert.equal(messages.length, 1);
		assert.match(requireValue(messages[0]).content, /Routine task-note update/);
		assert.ok(automaticResult(handlers, context, []));
	}

	{
		const { handlers, tools, context: base } = await setup();
		const large = usageContext(base, 400_000, 1_000, 64_000);
		const guidance = guidanceFor(handlers, large);
		assert.match(guidance, /Configured context capacity: 400,000 tokens/);
		assert.match(guidance, /rollover line is 336,001 tokens used/);
		assert.match(guidance, /No routine budget checks are needed/);
		// A 272K window with a 64K reserve has its line at 208,001 (76%).
		const sol = usageContext(base, 272_000, 205_000, 64_000);
		const switched = guidanceFor(handlers, sol);
		assert.match(switched, /Configured context capacity: 272,000 tokens/);
		assert.match(switched, /rollover line is 208,001 tokens used/);
		assert.doesNotMatch(switched, /400,000|336,001/);
		const unknownCapacity = guidanceFor(handlers, {
			...base,
			model: { contextWindow: 0 },
			getContextUsage: (): ReturnType<TestContext["getContextUsage"]> => undefined,
		});
		assert.match(unknownCapacity, /Configured context capacity is unknown/);
		assert.doesNotMatch(unknownCapacity, /rollover line is .* tokens used/);
		assert.match(
			toolText(await run(tools, "get_context_remaining", {}, sol)),
			/^≈3,001 tokens until automatic rollover \(line at 208,001\); ≈67,000 tokens until the configured context limit/,
		);
		const remaining = toolText(
			await run(
				tools,
				"get_context_remaining",
				{},
				usageContext(base, 100_000, 36_000, 64_000),
			),
		);
		assert.match(
			remaining,
			/^≈1 tokens until automatic rollover \(line at 36,001\); ≈64,000 tokens until the configured context limit \(36,000\/100,000 used, 36%\)\. Best available native estimate\./,
		);
		const unknown = toolText(
			await run(
				tools,
				"get_context_remaining",
				{},
				{
					...base,
					getContextUsage: (): ReturnType<TestContext["getContextUsage"]> => undefined,
				},
			),
		);
		assert.match(unknown, /not known until the next model response/);
	}
});

await test("fresh payload budgets count the system prompt and cancel unsafe automatic recovery", async () => {
	const { handlers, tools, context: base } = await setup();
	const context = {
		...usageContext(base, 32_768, 1000),
		getSystemPrompt: () => "s".repeat(60_000),
	};
	await assert.rejects(
		run(tools, "new_context", { handoff: "h".repeat(10_000) }, context),
		/limit 0/,
	);
	assert.deepEqual(automaticResult(handlers, context, []), { cancel: true });
});

await test("read pages shrink to the remaining budget, down to a minimum page that keeps reading", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-page-test-")));
	try {
		const { tools, handlers, context: base } = await setup();
		const branch = [
			{
				type: "message",
				id: "long",
				parentId: null,
				timestamp: "1",
				message: { role: "user", content: "h".repeat(25_000) },
			},
		];
		const withBranch = (context: ContextInput) =>
			pageContext(handlers, branchContext(context, { cwd: dir, branch }));
		await run(
			tools,
			"notes",
			{ op: "write", path: "long.md", content: "n".repeat(25_000) },
			withBranch(base),
		);

		// Line at 83,617; 1,500 tokens short of it leaves 500 tokens after the margin: a 2,000-character page.
		const tight = withBranch(usageContext(base, 100_000, 82_117));
		const note = toolText(await run(tools, "notes", { op: "read", path: "long.md" }, tight));
		const header = `File: ${join(dir, ".pi", "notes", "long.md")}\n`;
		const end = 2000 - header.length;
		assert.equal(
			note,
			`${header}${"n".repeat(end)}\n[chars 0-${end} of 25000; continue with offset ${end}]`,
		);
		// These compare independent reads at the same starting usage, not sibling calls.
		handlers.get("turn_start")?.({}, tight);
		const entry = toolText(await run(tools, "history", { op: "read", id: "long" }, tight));
		assert.match(
			entry,
			/\[chars 0-2000 of 25007\] \[user\] h{1993}\nMore remains; call history read with id "long" and offset 2000\.$/,
		);

		// 1,100 tokens short of the line leaves less than a minimum page after the margin.
		const tighter = withBranch(usageContext(base, 100_000, 82_517));
		handlers.get("turn_start")?.({}, tighter);
		assert.equal(
			toolText(
				await run(tools, "notes", { op: "read", path: "long.md", offset: 2000 }, tighter),
			),
			`${header}${"n".repeat(1000)}\n[chars 2000-3000 of 25000; continue with offset 3000]`,
		);
		handlers.get("turn_start")?.({}, tighter);
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: "long", offset: 2000 }, tighter),
			),
			/\[chars 2000-3000 of 25007\] h{1000}\nMore remains; call history read with id "long" and offset 3000\.$/,
		);

		// Disabled compaction measures against the configured context limit instead of the rollover line.
		const disabled = withBranch(usageContext(base, 100_000, 98_000, 16_384, false));
		assert.match(
			toolText(await run(tools, "notes", { op: "read", path: "long.md" }, disabled)),
			new RegExp(`continue with offset ${4000 - header.length}`),
		);
		const unknown = withBranch({
			...base,
			model: { contextWindow: 4096 },
			getContextUsage: () => ({ tokens: null, contextWindow: 4096, percent: null }),
		});
		handlers.get("turn_start")?.({}, unknown);
		const unknownPage = toolText(
			await run(tools, "notes", { op: "read", path: "long.md" }, unknown),
		);
		const unknownOffset = unknownPage.match(/continue with offset (\d+)/)?.[1];
		assert.notEqual(unknownOffset, undefined);
		assert.ok(Number(unknownOffset) < 8192);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("note and history pages share a batch budget without double-counting consumed pages", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-batch-pages-")));
	try {
		const { tools, handlers, context: base } = await setup();
		let tokens = 98_000;
		const context = pageContext(handlers, {
			...branchContext(usageContext(base, 100_000, tokens, 16_384, false), {
				cwd: dir,
				branch: [
					{
						type: "message",
						id: "long",
						message: { role: "user", content: "h".repeat(25_000) },
					},
				],
			}),
			getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: tokens / 1000 }),
		});
		await run(
			tools,
			"notes",
			{ op: "write", path: "long.md", content: "n".repeat(25_000) },
			context,
		);
		await run(
			tools,
			"notes",
			{ op: "write", path: "short.md", content: "s".repeat(800) },
			context,
		);
		const header = `File: ${join(dir, ".pi", "notes", "long.md")}\n`;
		const startTurn = () => handlers.get("turn_start")?.({}, context);
		startTurn();
		assert.match(
			toolText(await run(tools, "notes", { op: "read", path: "long.md" }, context)),
			new RegExp(`continue with offset ${4000 - header.length}`),
		);
		// The first page spent the shared budget, so its sibling gets a minimum page.
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: "long", offset: 4000 }, context),
			),
			/\[chars 4000-5000 of 25007\] h{1000}\nMore remains; call history read with id "long" and offset 5000\.$/,
		);
		startTurn();
		assert.match(
			toolText(await run(tools, "history", { op: "read", id: "long" }, context)),
			/offset 4000/,
		);
		assert.equal(
			toolText(
				await run(tools, "notes", { op: "read", path: "long.md", offset: 4000 }, context),
			),
			`${header}${"n".repeat(1000)}\n[chars 4000-5000 of 25000; continue with offset 5000]`,
		);

		startTurn();
		tokens = 97_000;
		const shortHeader = `File: ${join(dir, ".pi", "notes", "short.md")}\n`;
		assert.equal(
			toolText(await run(tools, "notes", { op: "read", path: "short.md" }, context)),
			shortHeader + "s".repeat(800),
		);
		// Serial execution has already added the complete result to native usage.
		tokens += Math.ceil((shortHeader.length + 800) / 4);
		assert.match(
			toolText(await run(tools, "notes", { op: "read", path: "long.md" }, context)),
			new RegExp(`continue with offset ${(99_000 - tokens) * 4 - header.length}`),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes list and search page every result through the shared budget, including oversized paths", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-search-pages-")));
	try {
		const { tools, handlers, context: base } = await setup();
		const context = pageContext(handlers, {
			...usageContext(base, 100_000, 98_750, 16_384, false),
			cwd: dir,
		});
		const root = join(dir, ".pi", "notes");
		const nested = Array.from({ length: 4 }, () => "d".repeat(180)).join("/");
		mkdirSync(join(root, nested), { recursive: true });
		const files = Array.from(
			{ length: 120 },
			(_, index) => `${index.toString().padStart(3, "0")}-${"n".repeat(180)}.md`,
		);
		files.push(`${nested}/long-${"f".repeat(70)}.md`);
		const modified = (index: number) =>
			new Date(Date.UTC(2026, 0, 1) + (files.length - index) * 60_000);
		for (const [index, path] of files.entries()) {
			writeFileSync(join(root, path), `needle sample ${"s".repeat(180)}`);
			utimesSync(join(root, path), modified(index), modified(index));
		}
		const read = await run(
			tools,
			"notes",
			{ op: "read", path: files[0], offset: 2, limit: 3 },
			context,
		);
		assert.ok(toolText(read).endsWith("\nedl\n[chars 2-5 of 194; continue with offset 5]"));
		for (const op of ["list", "search"]) {
			const expectedRows = files.map((path, index) =>
				op === "list"
					? `${path}  194B  ${modified(index).toISOString().slice(0, 16)}Z`
					: `${path}:1: needle sample ${"s".repeat(180)}`,
			);
			const expected = expectedRows.join("\n");
			const header = op === "list" ? `Notes directory: ${root}\n` : "";
			const first = await run(tools, "notes", { op, query: "needle", limit: 1 }, context);
			const firstRow = requireValue(expectedRows[0]);
			assert.ok(toolText(first).startsWith(`${header}${firstRow}\n[chars `));
			const next = await run(
				tools,
				"notes",
				{ op, query: "needle", limit: 1, offset: firstRow.length },
				context,
			);
			assert.ok(
				toolText(next).startsWith(`${header}\n${requireValue(expectedRows[1])}\n[chars `),
			);
			let offset = 0;
			let recovered = "";
			for (let page = 0; page < 100; page++) {
				requireValue(handlers.get("turn_start"))({}, context);
				const result = await run(tools, "notes", { op, query: "needle", offset }, context);
				const display = result.details;
				assert.ok(display?.kind === "notes-list" || display?.kind === "notes-search");
				assert.ok(display.page, "list/search must expose continuation metadata");
				const { end, total } = display.page;
				const text = toolText(result);
				assert.ok(
					text.startsWith(header),
					"every listing page identifies the shared directory",
				);
				assert.ok(
					text.length <= header.length + 1000,
					"rows and continuation fit the minimum page after the header",
				);
				if (display.more === true) {
					// Search stops reading once the page is decided, so its total is a lower bound.
					assert.ok(op === "search" && end < total && total <= expected.length);
					assert.match(text, /; more matches follow; continue with offset/);
				} else {
					assert.equal(total, expected.length);
				}
				let position = 0;
				const count = expectedRows.filter((row) => {
					const overlap = position < end && position + row.length > offset;
					position += row.length + 1;
					return overlap;
				}).length;
				assert.equal(
					display.count,
					count,
					"count describes only row portions actually returned",
				);
				assert.ok(op !== "search" || count <= 20);
				recovered += text.slice(header.length, header.length + end - offset);
				assert.ok(end > offset);
				if (end === total) {
					break;
				}
				assert.match(text, new RegExp(`continue with offset ${end}`));
				offset = end;
			}
			assert.equal(
				recovered,
				expected,
				"no result tail is lost even when a single path spans pages",
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("mixed search/list/read outputs and no-match results share one reservation", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-mixed-pages-")));
	try {
		const { tools, handlers, context: base } = await setup();
		const branch = Array.from({ length: 60 }, (_, index) => ({
			type: "message",
			id: `entry-${index}`,
			message: { role: "user", content: `needle ${"h".repeat(500)}` },
		}));
		const context = branchContext(usageContext(base, 100_000, 98_000, 16_384, false), {
			cwd: dir,
			branch,
		});
		mkdirSync(join(dir, ".pi", "notes"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "notes", "long.md"),
			Array.from({ length: 60 }, () => `needle ${"n".repeat(300)}`).join("\n"),
		);
		for (const first of ["history", "notes"]) {
			requireValue(handlers.get("turn_start"))({}, context);
			// Complete this sibling batch before resetting its shared reservation for the next order.
			const results = await Promise.allSettled([
				run(
					tools,
					first,
					first === "history"
						? { op: "search", query: "needle", limit: 50 }
						: { op: "search", query: "needle" },
					context,
				),
				run(tools, "notes", { op: "list" }, context),
				run(tools, "notes", { op: "read", path: "long.md" }, context),
				run(tools, "history", { op: "read", id: "entry-0" }, context),
			]);
			const text = results.map((result) =>
				result.status === "fulfilled"
					? toolText(result.value)
					: stringValue(record(result.reason).message),
			);
			assert.ok(
				results.every((result) => result.status === "fulfilled"),
				"siblings past the shared budget get minimum pages, not refusals",
			);
			assert.ok(
				text.reduce((total, value) => total + Math.ceil(value.length / 4), 0) <= 2000,
			);
		}
		requireValue(handlers.get("turn_start"))({}, context);
		const hugeQuery = "absent".repeat(20_000);
		for (const tool of ["notes", "history"]) {
			const output = toolText(
				// These no-match results intentionally consume one shared batch reservation in order.
				await run(tools, tool, { op: "search", query: hugeQuery }, context),
			);
			assert.ok(output.length < 300, "a no-match echo cannot reprint an unbounded query");
			assert.match(output, /No (notes|history) match/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function historySearchPage(result: {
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

await test("history cursors finish partial headers and progress past growing lookup echoes", async () => {
	const { tools, handlers, context: base } = await setup();
	const branch: Record<string, unknown>[] = [
		{
			type: "message",
			id: "old",
			timestamp: "1",
			message: { role: "user", content: "needle oldest" },
		},
		{
			type: "message",
			id: "long",
			parentId: "old",
			timestamp: "T".repeat(4000),
			message: { role: "user", content: "needle long metadata" },
		},
		{
			type: "message",
			id: "echo",
			parentId: "long",
			message: {
				role: "toolResult",
				toolName: "history",
				content: "needle prior lookup",
			},
		},
	];
	const context = pageContext(
		handlers,
		branchContext(usageContext(base, 100_000, 98_700, 16_384, false), { branch }),
	);
	let cursor: string | undefined;
	let recovered = "";
	const returned: string[] = [];
	let pages = 0;
	for (; pages < 20; pages++) {
		requireValue(handlers.get("turn_start"))({}, context);
		branch.push({
			type: "message",
			id: `call-${pages}`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "history",
						arguments: { op: "search", query: "needle", cursor },
					},
				],
			},
		});
		const result = await run(
			tools,
			"history",
			{ op: "search", query: "needle", limit: 1, cursor },
			context,
		);
		const { output, body, id } = historySearchPage(result);
		returned.push(id);
		if (id === "old" || id === "long") {
			recovered += body.replace(/^\[entry [^;]+; from char \d+\] /, "");
		}
		branch.push({
			type: "message",
			id: `result-${pages}`,
			message: { role: "toolResult", toolName: "history", content: output },
		});
		const next = output.match(
			/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
		)?.[1];
		assert.notEqual(next, cursor ?? "never", "every continued page advances");
		if (next === undefined) {
			break;
		}
		cursor = next;
	}
	assert.ok(
		pages < 20,
		`new echoes must not keep the search alive forever: ${JSON.stringify(returned)}`,
	);
	assert.match(
		recovered,
		new RegExp(`T{4000} \\[window initial\\] \\[long\\] \\[user\\] needle long metadata`),
	);
	assert.equal(recovered.match(/\[old\] \[user\] needle oldest/g)?.length, 1);
	assert.equal(returned.filter((id) => id === "echo").length, 1);
	assert.equal(returned.filter((id) => id === "old").length, 1);
	for (const params of [
		{ query: "different", cursor },
		{ query: "needle", cursor, all: true },
		{ query: "needle", cursor: "not-json" },
	]) {
		requireValue(handlers.get("turn_start"))({}, context);
		await assert.rejects(
			run(tools, "history", { op: "search", ...params }, context),
			/Invalid history cursor/,
		);
	}
});

await test("all-session cursors retain ranking and per-file entries across pages", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-cursor-forks-"));
	try {
		const { tools, handlers, context: base } = await setup();
		const original = {
			type: "message",
			id: "shared",
			message: { role: "user", content: "needle shared ancestor" },
		};
		const older = [
			original,
			{
				type: "message",
				id: "older",
				message: { role: "user", content: "needle older source" },
			},
		];
		const current: Record<string, unknown>[] = [
			original,
			{
				type: "message",
				id: "newer",
				message: { role: "user", content: "needle newer source" },
			},
			{
				type: "message",
				id: "prior-echo",
				message: { role: "toolResult", toolName: "notes", content: "needle prior echo" },
			},
		];
		const oldFile = join(dir, "old.jsonl"),
			activeFile = join(dir, "current.jsonl");
		writeArchive(oldFile, older.map((entry) => JSON.stringify(entry)).join("\n"));
		const context = branchContext(base, { sessionDir: dir });
		let cursor: string | undefined;
		const ids: string[] = [];
		for (let page = 0; page < 20; page++) {
			requireValue(handlers.get("turn_start"))({}, context);
			current.push({
				type: "message",
				id: `lookup-${page}`,
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "history",
							arguments: { op: "search", query: "needle", cursor },
						},
					],
				},
			});
			writeArchive(activeFile, current.map((entry) => JSON.stringify(entry)).join("\n"));
			utimesSync(oldFile, new Date(1000), new Date(1000));
			utimesSync(activeFile, new Date(2000 + page), new Date(2000 + page));
			const result = await run(
				tools,
				"history",
				{ op: "search", query: "needle", limit: 1, all: true, cursor },
				context,
			);
			const text = toolText(result);
			ids.push(
				requireValue(requireValue(text.match(/^[^\n]*?\[window [^\]]+\] \[([^\]]+)\]/))[1]),
			);
			current.push({
				type: "message",
				id: `result-${page}`,
				message: { role: "toolResult", toolName: "history", content: text },
			});
			const next = text.match(
				/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
			)?.[1];
			if (next === undefined) {
				break;
			}
			cursor = next;
		}
		assert.deepEqual(ids.slice(0, 3), [
			archivedId("newer", "current.jsonl"),
			archivedId("shared", "current.jsonl"),
			archivedId("older", "old.jsonl"),
		]);
		assert.equal(new Set(ids).size, ids.length);
		assert.ok(
			ids.includes(archivedId("shared", "old.jsonl")),
			"copied entries keep distinct file references",
		);
		assert.ok(
			ids.includes(archivedId("prior-echo", "current.jsonl")),
			"pagination reaches the oldest echo and terminates",
		);
		assert.ok(ids.length < 20);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("note replacement keeps the existing checkpoint on a real file-size failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-write-failure-"));
	try {
		const notesDir = join(dir, ".pi", "notes");
		mkdirSync(notesDir, { recursive: true });
		const path = join(notesDir, "durable.md");
		writeFileSync(path, "original checkpoint");
		const code = `import assert from "node:assert/strict";
import posthorse from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
import { createEventBus, SessionManager } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
const sessionManager = SessionManager.inMemory(process.cwd());
let notes;
posthorse({ on() {}, registerCommand() {}, events: createEventBus(), appendEntry: (type, data) => sessionManager.appendCustomEntry(type, data), registerMessageRenderer() {}, registerTool(tool) { if (tool.name === "notes") notes = tool; } });
process.on("SIGXFSZ", () => { /* Publication surfaces EFBIG through the awaited rejection. */ });
await assert.rejects(notes.execute("fault", { op: "write", path: "durable.md", content: "N".repeat(8192) }, new AbortController().signal, undefined, { cwd: process.cwd(), sessionManager }), { code: "EFBIG" });`;
		execFileSync(
			"/bin/bash",
			[
				"-c",
				'ulimit -f 2; exec "$@"',
				"note-publication",
				process.execPath,
				"--input-type=module",
				"-e",
				code,
			],
			{
				cwd: dir,
				env: {
					PATH: process.env.PATH,
					HOME: dir,
					TMPDIR: dir,
					PI_CODING_AGENT_DIR: join(dir, "agent"),
					PI_OFFLINE: "1",
					NODE_DISABLE_COMPILE_CACHE: "1",
					NODE_OPTIONS: process.env.NODE_OPTIONS,
					PI_PACKAGE_DIR: process.env.PI_PACKAGE_DIR,
				},
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		assert.equal(readFileSync(path, "utf8"), "original checkpoint");
		assert.deepEqual(readdirSync(notesDir), ["durable.md"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes resolve the repository root from nested directories, worktrees, and plain folders", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-root-test-")));
	try {
		const repo = join(dir, "repo");
		const main = join(dir, "main");
		const worktree = join(dir, "wt");
		const plain = join(dir, "plain", "sub");
		mkdirSync(join(repo, ".git"), { recursive: true });
		mkdirSync(join(repo, "packages", "app"), { recursive: true });
		mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
		writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
		mkdirSync(join(worktree, "packages", "app"), { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
		mkdirSync(plain, { recursive: true });
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		const write = (cwd: string) => notes(cwd, { op: "write", path: "state.md", content: cwd });

		await write(join(repo, "packages", "app"));
		assert.equal(
			readFileSync(join(repo, ".pi", "notes", "state.md"), "utf8"),
			join(repo, "packages", "app"),
		);
		assert.equal(existsSync(join(repo, "packages", "app", ".pi")), false);
		await write(worktree);
		assert.equal(readFileSync(join(main, ".pi", "notes", "state.md"), "utf8"), worktree);
		const notePath = join(main, ".pi", "notes", "state.md");
		const listing = toolText(await notes(worktree, { op: "list" }));
		assert.ok(listing.startsWith(`Notes directory: ${join(main, ".pi", "notes")}\n`));
		assert.match(
			requireValue(listing.split("\n")[1]),
			/^state\.md  \d+B  \d{4}-\d\d-\d\dT\d\d:\d\dZ$/,
		);
		const read = toolText(await notes(worktree, { op: "read", path: "state.md" }));
		const editPath = requireValue(read.split("\n")[0]).replace(/^File: /, "");
		assert.equal(editPath, notePath);
		await createEditTool(worktree).execute("edit-note", {
			path: editPath,
			edits: [{ oldText: worktree, newText: "Updated continuation." }],
		});
		assert.equal(
			readFileSync(notePath, "utf8"),
			"Updated continuation.",
			"the returned absolute path edits the shared note, not a worktree-local copy",
		);
		writeFileSync(join(worktree, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
		await write(join(worktree, "packages", "app"));
		assert.equal(
			readFileSync(join(main, ".pi", "notes", "state.md"), "utf8"),
			join(worktree, "packages", "app"),
		);
		assert.equal(existsSync(join(worktree, ".pi")), false);
		await write(plain);
		assert.equal(readFileSync(join(plain, ".pi", "notes", "state.md"), "utf8"), plain);

		// A copied or orphaned worktree must still be able to keep local notes.
		const orphan = join(dir, "orphan");
		mkdirSync(join(orphan, "nested"), { recursive: true });
		writeFileSync(join(orphan, ".git"), "gitdir: ../missing/.git/worktrees/orphan\n");
		await write(join(orphan, "nested"));
		assert.equal(
			readFileSync(join(orphan, ".pi", "notes", "state.md"), "utf8"),
			join(orphan, "nested"),
		);
		assert.equal(
			toolText(await notes(orphan, { op: "read", path: "state.md" })),
			`File: ${join(orphan, ".pi", "notes", "state.md")}\n${join(orphan, "nested")}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes for Pi package checkouts move to the agent directory and survive pi update", async () => {
	// A linked agent directory must retain the same package storage owner.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-package-notes-")));
	const agentDir = join(dir, "agent");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		mkdirSync(join(dir, "physical-agent"));
		symlinkSync(join(dir, "physical-agent"), agentDir, "junction");
		const git = (cwd: string, ...args: readonly string[]) =>
			execFileSync("git", args, { cwd, stdio: "ignore" });
		const owner = join(agentDir, "git", "github.com", "acme");
		const checkout = join(owner, "tool");
		const legacy = join(checkout, ".pi", "notes");
		mkdirSync(join(checkout, "src"), { recursive: true });
		git(checkout, "init", "-q");
		mkdirSync(join(legacy, "task"), { recursive: true });
		writeFileSync(join(legacy, "task", "state.md"), "Saved before the move.");
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		const moved = join(realpathSync(agentDir), "notes", "github.com", "acme", "tool");

		const listing = toolText(await notes(join(checkout, "src"), { op: "list" }));
		assert.ok(listing.startsWith(`Notes directory: ${moved}\ntask/state.md  `), listing);
		await notes(checkout, {
			op: "append",
			path: "task/state.md",
			content: "Appended after.",
		});
		assert.equal(
			readFileSync(join(legacy, "task", "state.md"), "utf8"),
			"Saved before the move.\nAppended after.\n",
			"sessions running an earlier Posthorse still reach the notes through the old path",
		);
		// pi update resets a git package to its new commit and deletes everything Git does not track.
		git(checkout, "clean", "-fdx", "-q");
		assert.equal(existsSync(join(checkout, ".pi")), false);
		assert.equal(
			toolText(await notes(checkout, { op: "read", path: "task/state.md" })),
			`File: ${join(moved, "task", "state.md")}\nSaved before the move.\nAppended after.\n`,
		);

		// A session still running an older Posthorse writes inside the checkout again after the
		// update removed the link. Both versions survive, and the link returns.
		mkdirSync(join(legacy, "task"), { recursive: true });
		writeFileSync(join(legacy, "task", "state.md"), "Written by an older Posthorse.");
		const relisted = toolText(await notes(checkout, { op: "list" }));
		const copy = requireValue(
			requireValue(/^(from-checkout-\d+)\/task\/state\.md {2}/m.exec(relisted))[1],
		);
		assert.equal(
			readFileSync(join(moved, copy, "task", "state.md"), "utf8"),
			"Written by an older Posthorse.",
		);
		assert.equal(
			readFileSync(join(legacy, "task", "state.md"), "utf8"),
			"Saved before the move.\nAppended after.\n",
		);

		// Pi cleans only the checkouts, so a folder holding several packages keeps its own notes.
		await notes(realpathSync(owner), {
			op: "write",
			path: "fleet.md",
			content: "Owner folder.",
		});
		assert.equal(
			readFileSync(join(owner, ".pi", "notes", "fleet.md"), "utf8"),
			"Owner folder.",
		);
	} finally {
		if (previous === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previous;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("generic Git URL prefix packages cannot disclose or overwrite each other's notes", async () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-package-prefix-")));
	try {
		// Exercise the installed official parser rather than assuming Git-host namespace rules.
		const imported: unknown = await import(
			new URL("./utils/git.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
		);
		const parser = record(imported).parseGitUrl;
		assert.ok(isCallable(parser));
		const source = (url: string) => record(parser(url));
		const first = source("https://git.example.com/acme/tool.git");
		const second = source("https://git.example.com/acme/tool/notes.git");
		assert.equal(first.host, "git.example.com");
		assert.equal(first.path, "acme/tool");
		assert.equal(second.host, first.host);
		assert.equal(second.path, "acme/tool/notes");
		const outer = join(project, ".pi", "git", stringValue(first.host), stringValue(first.path));
		const inner = join(
			project,
			".pi",
			"git",
			stringValue(second.host),
			stringValue(second.path),
		);
		mkdirSync(inner, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: outer });
		execFileSync("git", ["init", "-q"], { cwd: inner });
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		await notes(outer, { op: "write", path: "outer.md", content: "outer checkpoint" });
		await notes(inner, {
			op: "write",
			path: "inner.md",
			content: "private inner checkpoint",
		});
		assert.doesNotMatch(toolText(await notes(outer, { op: "list" })), /inner\.md/);
		assert.doesNotMatch(
			toolText(await notes(outer, { op: "search", query: "checkpoint" })),
			/private inner/,
		);
		assert.doesNotMatch(toolText(await notes(inner, { op: "list" })), /outer\.md/);
		await notes(outer, {
			op: "write",
			path: "notes/inner.md",
			content: "outer-owned file",
		});
		assert.match(
			toolText(await notes(inner, { op: "read", path: "inner.md" })),
			/private inner checkpoint$/,
		);
		assert.match(
			toolText(await notes(outer, { op: "read", path: "notes/inner.md" })),
			/outer-owned file$/,
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("nested project-package notes do not leak through outer package list or search", async () => {
	const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-nested-package-")));
	try {
		const outer = join(join(project, ".pi"), "git", "github.com", "acme", "outer");
		const inner = join(outer, ".pi", "git", "github.com", "acme", "inner");
		mkdirSync(inner, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: outer });
		execFileSync("git", ["init", "-q"], { cwd: inner });
		const { tools, context } = await setup();
		const notes = notesIn(tools, context);
		await notes(outer, { op: "write", path: "outer.md", content: "outer checkpoint" });
		await notes(inner, { op: "write", path: "inner.md", content: "inner checkpoint" });
		const outerList = toolText(await notes(outer, { op: "list" }));
		assert.match(outerList, /outer\.md/);
		assert.doesNotMatch(outerList, /inner\.md/);
		assert.doesNotMatch(
			toolText(await notes(outer, { op: "search", query: "checkpoint" })),
			/inner checkpoint/,
		);
		assert.match(
			toolText(await notes(inner, { op: "search", query: "checkpoint" })),
			/inner checkpoint/,
		);
		assert.doesNotMatch(toolText(await notes(inner, { op: "list" })), /outer\.md/);
		// An outer note named like the nested checkout's path remains only an outer note.
		await notes(outer, {
			op: "write",
			path: ".pi/git/github.com/acme/inner/notes/inner.md",
			content: "not the inner note",
		});
		assert.match(
			toolText(await notes(inner, { op: "read", path: "inner.md" })),
			/inner checkpoint$/,
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

await test("notes list and search follow aliases while skipping cycles and missing targets", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-note-cycles-")));
	try {
		const notesDir = join(dir, ".pi", "notes");
		mkdirSync(join(notesDir, "nested"), { recursive: true });
		writeFileSync(join(notesDir, "nested", "state.md"), "checkpoint");
		symlinkSync("nested", join(notesDir, "alias"), "dir");
		symlinkSync("..", join(notesDir, "nested", "back"), "dir");
		symlinkSync("deleted.md", join(notesDir, "missing.md"));
		symlinkSync("deleted-directory", join(notesDir, "missing-directory"), "dir");
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd: dir });

		assert.equal(
			toolText(await notes({ op: "list" })).split("\n")[0],
			`Notes directory: ${notesDir}`,
		);
		assert.match(
			toolText(await notes({ op: "list" }))
				.split("\n")
				.slice(1)
				.join("\n"),
			/^alias\/state\.md  10B  \S+\nnested\/state\.md  10B  \S+$/,
		);
		assert.equal(
			toolText(await notes({ op: "search", query: "checkpoint" })),
			"alias/state.md:1: checkpoint\nnested/state.md:1: checkpoint",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Runs `during` while each completed `fs.promises.stat` also reports its path to `observe`. */
async function withObservedStats<T>(
	observe: (path: string) => void,
	during: () => Promise<T>,
): Promise<T> {
	const { stat } = fsPromises;
	const observed = mock.method(
		fsPromises,
		"stat",
		async (path: string, options?: Readonly<StatOptions>) => {
			const info = await stat(path, options);
			observe(path);
			return info;
		},
	);
	syncBuiltinESMExports();
	try {
		return await during();
	} finally {
		observed.mock.restore();
		syncBuiltinESMExports();
	}
}

await test("notes list and search skip entries removed while an earlier folder is walked", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-cleanup-")));
	try {
		const root = join(dir, ".pi", "notes");
		mkdirSync(join(root, "a-many"), { recursive: true });
		writeFileSync(join(root, "a-many", "first.md"), "needle in a-many");
		const { tools, context } = await setup();
		// Another session's cleanup removes later entries once the walk is inside a-many.
		const cleanupDuring = async (params: Readonly<Record<string, unknown>>) => {
			mkdirSync(join(root, "z-doomed"), { recursive: true });
			writeFileSync(join(root, "z-doomed", "note.md"), "needle in a removed folder");
			writeFileSync(join(root, "z-doomed.md"), "needle in a removed note");
			let removed = false;
			const result = await withObservedStats(
				(path) => {
					if (path === join(root, "a-many", "first.md") && !removed) {
						rmSync(join(root, "z-doomed"), { recursive: true });
						rmSync(join(root, "z-doomed.md"));
						removed = true;
					}
				},
				async () => run(tools, "notes", params, { ...context, cwd: dir }),
			);
			assert.equal(removed, true, "the cleanup ran during the walk");
			return toolText(result);
		};
		assert.match(
			await cleanupDuring({ op: "list" }),
			/^Notes directory: .+\na-many\/first\.md {2}16B {2}\S+$/,
		);
		assert.equal(
			await cleanupDuring({ op: "search", query: "needle" }),
			"a-many/first.md:1: needle in a-many",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes list, folder reads and search let Pi keep running and stop when cancelled mid-walk", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-walk-")));
	try {
		const root = join(dir, ".pi", "notes", "project");
		for (let topic = 0; topic < 20; topic++) {
			mkdirSync(join(root, `topic-${topic}`), { recursive: true });
			for (let note = 0; note < 50; note++) {
				writeFileSync(join(root, `topic-${topic}`, `note-${note}.md`), "checkpoint");
			}
		}
		const { tools, context } = await setup();
		const execute = (params: Readonly<Record<string, unknown>>, signal: AbortSignal) =>
			run(tools, "notes", params, { ...context, cwd: dir }, signal);
		const exercise = async (params: Readonly<Record<string, unknown>>) => {
			let turned = false;
			setImmediate(() => {
				turned = true;
			});
			const result = toolText(await execute(params, new AbortController().signal));
			assert.equal(turned, true, `${JSON.stringify(params)} let Pi run other work meanwhile`);
			return result;
		};
		const cancelMidWalk = async (params: Readonly<Record<string, unknown>>) => {
			const controller = new AbortController();
			await withObservedStats(
				(path) => {
					if (path.endsWith("note-0.md")) {
						controller.abort();
					}
				},
				async () =>
					assert.rejects(execute(params, controller.signal), { name: "AbortError" }),
			);
		};
		const listed = /^project\/topic-\d+\/note-\d+\.md {2}10B /m;
		assert.match(await exercise({ op: "list" }), listed);
		assert.match(await exercise({ op: "read", path: "project" }), listed);
		assert.match(
			await exercise({ op: "search", query: "checkpoint" }),
			/^project\/topic-\d+\/note-\d+\.md:1: checkpoint$/m,
		);

		// A walk that continues after the abort reaches this loop and fails with ELOOP instead.
		symlinkSync("zz-loop", join(root, "zz-loop"));
		await cancelMidWalk({ op: "list" });
		await cancelMidWalk({ op: "read", path: "project" });
		await cancelMidWalk({ op: "search", query: "checkpoint" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("bash and codemode start without consulting the notes session", async () => {
	const { handlers, context } = await setup();
	const header = mock.method(context.sessionManager, "getHeader");
	const call = requireValue(handlers.get("tool_call"));
	for (const toolName of ["bash", "codemode"]) {
		await call({ toolName, toolCallId: toolName, input: {} }, context);
	}
	assert.equal(header.mock.callCount(), 0);
});

await test("batch edits using tilde paths adopt inherited fork notes", async (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-tilde-notes-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const originalHome = process.env[homeVar];
	process.env[homeVar] = home;
	t.after(() => {
		if (originalHome === undefined) {
			delete process.env[homeVar];
		} else {
			process.env[homeVar] = originalHome;
		}
	});
	const cwd = join(home, "project");
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const parentFile = join(cwd, "parent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const owner = requireValue(manager.getHeader());
	const scope = forkScope(owner);
	manager.appendCustomEntry(NOTES_BINDING, {
		version: 1,
		kind: "fork",
		owner,
		root,
		scope,
		source: { root, scope: "" },
		seeds: [],
		absent: [],
	});
	const { handlers, tools, context: base } = await setup();
	const context = { ...base, cwd, sessionManager: manager };
	const call = requireValue(handlers.get("tool_call"));
	for (const toolName of ["replace_text", "write_files", "apply_patch"]) {
		const name = `${toolName}.md`;
		const source = join(root, name);
		const target = join(root, scope, name);
		const path = `~/${relative(home, target).split(sep).join("/")}`;
		writeFileSync(source, "inherited");
		const read = await run(tools, "notes", { op: "read", path: name }, context);
		assert.match(toolText(read), /^Read-only live reference:/u);
		assert.equal(existsSync(target), false);
		const input =
			toolName === "apply_patch"
				? {
						input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-inherited\n+edited\n*** End Patch`,
					}
				: {
						files: [
							toolName === "replace_text"
								? { path, edits: [{ oldText: "inherited", newText: "edited" }] }
								: { path, mode: "replace", content: "edited" },
						],
					};
		await call({ toolName, toolCallId: toolName, input }, context);
		assert.equal(readFileSync(target, "utf8"), "inherited", toolName);
		assert.equal(readFileSync(source, "utf8"), "inherited", toolName);
	}
});

await test("resuming a fork defers ancestor reads and still discovers legacy cross-project notes", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-resumed-notes-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { handlers, tools, context: base } = await setup();
	const parentFile = join(cwd, "parent.jsonl");
	const grandFile = join(cwd, "grandparent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const owner = requireValue(manager.getHeader());
	const parent = { id: "parent", timestamp: owner.timestamp };
	const grand = { id: "grandparent", timestamp: owner.timestamp };
	const grandRoot = join(cwd, "legacy-store");
	const parentScope = { root: join(cwd, "parent-store"), scope: forkScope(parent) };
	const fork = { version: 1, kind: "fork", seeds: [], absent: [] };
	manager.appendCustomEntry(NOTES_BINDING, {
		...fork,
		owner,
		root: join(cwd, ".pi", "notes"),
		scope: forkScope(owner),
		source: parentScope,
	});
	const context = { ...base, cwd, sessionManager: manager };
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, context);
	// Opening this path would fail with ELOOP, even for root.
	symlinkSync(parentFile, parentFile);
	await requireValue(handlers.get("session_start"))({}, context);
	unlinkSync(parentFile);

	const bindingLine = (data: unknown) =>
		JSON.stringify({ type: "custom", customType: NOTES_BINDING, data });
	writeFileSync(
		parentFile,
		[
			JSON.stringify({ type: "session", ...parent, parentSession: grandFile }),
			bindingLine({
				...fork,
				owner: parent,
				...parentScope,
				source: { root: grandRoot, scope: "" },
			}),
		].join("\n"),
	);
	writeFileSync(
		grandFile,
		bindingLine({ version: 1, kind: "project", owner: grand, root: grandRoot, scope: "" }),
	);
	mkdirSync(grandRoot);
	const path = join(grandRoot, "legacy.md");
	writeFileSync(path, "grandparent checkpoint");
	const call = fauxToolCall("read", { path });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: "grandparent checkpoint" }],
		isError: false,
		timestamp: 0,
	});
	assert.match(toolText(await notes({ op: "list" })), /legacy\.md/u);
	assert.match(
		toolText(await notes({ op: "read", path: "legacy.md" })),
		/grandparent checkpoint$/u,
	);
	const scoped = { op: "read", path: "legacy.md", scope: grandRoot };
	assert.match(toolText(await notes(scoped)), /grandparent checkpoint$/u);
	unlinkSync(parentFile);
	symlinkSync(parentFile, parentFile);
	assert.match(toolText(await notes(scoped)), /grandparent checkpoint$/u);
});

await test("resuming a fork recovers ancestor scope lookups after missing parent and grandparent journals are restored", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-restored-ancestor-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { handlers, tools, context: base } = await setup();
	const parentFile = join(cwd, "parent.jsonl");
	const grandFile = join(cwd, "grandparent.jsonl");
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const owner = requireValue(manager.getHeader());
	const parent = { id: "parent", timestamp: owner.timestamp };
	const grand = { id: "grandparent", timestamp: owner.timestamp };
	const grandRoot = join(cwd, "legacy-store");
	const parentScope = { root: join(cwd, "parent-store"), scope: forkScope(parent) };
	const fork = { version: 1, kind: "fork", seeds: [], absent: [] };
	manager.appendCustomEntry(NOTES_BINDING, {
		...fork,
		owner,
		root: join(cwd, ".pi", "notes"),
		scope: forkScope(owner),
		source: parentScope,
	});
	const context = { ...base, cwd, sessionManager: manager };
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, context);
	await requireValue(handlers.get("session_start"))({}, context);

	// Look up an ancestor scope while parent.jsonl is missing (ENOENT).
	await assert.rejects(
		() => notes({ op: "read", path: "legacy.md", scope: grandRoot }),
		/Unknown notes scope/u,
	);

	// Restore parent.jsonl first (without grandparent.jsonl), then restore grandparent.jsonl.
	const bindingLine = (data: unknown) =>
		JSON.stringify({ type: "custom", customType: NOTES_BINDING, data });
	writeFileSync(
		parentFile,
		[
			JSON.stringify({ type: "session", ...parent, parentSession: grandFile }),
			bindingLine({
				...fork,
				owner: parent,
				...parentScope,
				source: { root: grandRoot, scope: "" },
			}),
		].join("\n"),
	);
	await assert.rejects(
		() => notes({ op: "read", path: "missing-scope", scope: join(cwd, "unlisted-store") }),
		/Unknown notes scope/u,
	);
	writeFileSync(
		grandFile,
		bindingLine({ version: 1, kind: "project", owner: grand, root: grandRoot, scope: "" }),
	);
	mkdirSync(grandRoot);
	const path = join(grandRoot, "legacy.md");
	writeFileSync(path, "grandparent checkpoint");
	const call = fauxToolCall("read", { path });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: "grandparent checkpoint" }],
		isError: false,
		timestamp: 0,
	});
	const listing = toolText(await notes({ op: "list" }));
	const selectorJson = requireValue(
		/legacy\.md \[read-only; read (\{"scope":[^\]]+\})\]/u.exec(listing)?.[1],
	);
	const listedScope = stringValue(record(JSON.parse(selectorJson)).scope);
	assert.match(
		toolText(await notes({ op: "read", path: "legacy.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);

	// Normal hits reuse the populated ancestor cache without re-scanning parentFile.
	unlinkSync(parentFile);
	symlinkSync(parentFile, parentFile);
	assert.match(
		toolText(await notes({ op: "read", path: "legacy.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);
});

await test("a newly forked session recovers grandparent scope lookups once a missing grandparent journal is restored", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-new-fork-grand-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const { handlers, tools, context: base } = await setup();
	const parentFile = join(cwd, "parent.jsonl");
	const grandFile = join(cwd, "grandparent.jsonl");
	const greatGrandRoot = join(cwd, "legacy-store");
	const parent = { id: "parent", timestamp: "2026-12-01T00:00:00.000Z" };
	const grand = { id: "grandparent", timestamp: "2026-12-01T00:00:00.000Z" };
	const parentScope = { root: join(cwd, "parent-store"), scope: forkScope(parent) };
	const grandScope = { root: join(cwd, "grand-store"), scope: forkScope(grand) };
	const bindingLine = (data: unknown) =>
		JSON.stringify({ type: "custom", customType: NOTES_BINDING, data });
	const fork = { version: 1, kind: "fork", seeds: [], absent: [] };
	writeFileSync(
		parentFile,
		[
			JSON.stringify({ type: "session", ...parent, parentSession: grandFile }),
			bindingLine({
				...fork,
				owner: parent,
				...parentScope,
				source: grandScope,
			}),
		].join("\n"),
	);
	const manager = SessionManager.inMemory(cwd);
	manager.newSession({ parentSession: parentFile });
	const context = { ...base, cwd, sessionManager: manager };
	const notes = (params: Readonly<Record<string, unknown>>) =>
		run(tools, "notes", params, context);
	await requireValue(handlers.get("session_start"))({}, context);
	await assert.rejects(
		() => notes({ op: "read", path: "legacy.md", scope: greatGrandRoot }),
		/Unknown notes scope/u,
	);

	writeFileSync(
		grandFile,
		bindingLine({
			...fork,
			owner: grand,
			...grandScope,
			source: { root: greatGrandRoot, scope: "" },
		}),
	);
	mkdirSync(greatGrandRoot);
	const path = join(greatGrandRoot, "legacy.md");
	writeFileSync(path, "grandparent checkpoint");
	const call = fauxToolCall("read", { path });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: "grandparent checkpoint" }],
		isError: false,
		timestamp: 0,
	});
	const listing = toolText(await notes({ op: "list" }));
	const selectorJson = requireValue(
		/legacy\.md \[read-only; read (\{"scope":[^\]]+\})\]/u.exec(listing)?.[1],
	);
	const listedScope = stringValue(record(JSON.parse(selectorJson)).scope);
	assert.match(
		toolText(await notes({ op: "read", path: "legacy.md", scope: listedScope })),
		/grandparent checkpoint$/u,
	);
});

await test("notes list newest first with sizes, read folders as listings, and search only text notes", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-listing-")));
	try {
		const root = join(dir, ".pi", "notes");
		mkdirSync(join(root, "task"), { recursive: true });
		const files: Array<[string, string | Buffer, number]> = [
			["old.md", "needle old", 1_000],
			[
				"task/fixture.sqlite",
				Buffer.concat([
					Buffer.from("SQLite format 3\0"),
					Buffer.from("needle inside binary"),
				]),
				2_000,
			],
			["task/current.md", "needle current", 3_000],
		];
		for (const [path, content, time] of files) {
			writeFileSync(join(root, path), content);
			utimesSync(join(root, path), new Date(time), new Date(time));
		}
		const { tools, context } = await setup();
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, { ...context, cwd: dir });
		assert.equal(
			toolText(await notes({ op: "list" })),
			[
				`Notes directory: ${root}`,
				"task/current.md  14B  1970-01-01T00:00Z",
				"task/fixture.sqlite  36B  1970-01-01T00:00Z",
				"old.md  10B  1970-01-01T00:00Z",
			].join("\n"),
		);
		const folder = toolText(await notes({ op: "list", path: "task" }));
		assert.match(
			folder.split("\n").slice(1).join("\n"),
			/^task\/current\.md .+\ntask\/fixture\.sqlite .+$/,
		);
		assert.equal(
			toolText(await notes({ op: "read", path: "task" })),
			folder,
			"reading a folder lists it instead of failing",
		);
		assert.equal(
			toolText(await notes({ op: "search", query: "needle" })),
			"task/current.md:1: needle current\nold.md:1: needle old",
		);
		await assert.rejects(
			notes({ op: "read", path: "task/fixture.sqlite" }),
			/binary file \(36B\); notes read returns text only/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Evidence trees in .pi/notes once held tens of gigabytes. Search read every file and kept every
// match before paging, so a broad query exhausted Pi's memory.
await test("notes search stops reading at the requested page, skips notes over 1 MiB and still pages every match", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-bounded-search-"));
	const root = join(dir, ".pi", "notes");
	const oldest = join(root, "oldest.md");
	try {
		mkdirSync(root, { recursive: true });
		const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000);
		writeFileSync(join(root, "huge.log"), `needle in a log\n${"l".repeat(1024 * 1024)}`);
		utimesSync(join(root, "huge.log"), at(1000), at(1000));
		const rows = Array.from({ length: 300 }, (_, index) => {
			const name = `note-${String(index).padStart(3, "0")}.md`;
			const line = `needle ${index} ${"n".repeat(150)}`;
			writeFileSync(join(root, name), `${line}\n`);
			utimesSync(join(root, name), at(900 - index), at(900 - index));
			return `${name}:1: ${line}`;
		});
		writeFileSync(oldest, "the needle in the oldest note");
		utimesSync(oldest, at(0), at(0));
		const expected = [...rows, "oldest.md:1: the needle in the oldest note"].join("\n");
		const header = "[Not searched: 1 note over 1 MiB.]\n";
		const { tools, handlers, context: base } = await setup();
		const context = { ...base, cwd: dir };
		const search = (query: string, offset: number, limit?: number) => {
			requireValue(handlers.get("turn_start"))({}, context);
			return run(
				tools,
				"notes",
				{ op: "search", query, offset, ...(limit === undefined ? {} : { limit }) },
				context,
			);
		};

		// Root reads mode-000 files, so only an unprivileged run shows that a full scan fails here.
		if (process.getuid?.() !== 0) {
			chmodSync(oldest, 0o000);
			await assert.rejects(
				search("oldest", 0),
				/EACCES/,
				"a full scan reaches the oldest note",
			);
		}
		const single = await search("needle 1", 0, 1);
		assert.ok(toolText(single).includes("note-001.md"));
		const first = await search("needle", 0);
		const display = first.details;
		assert.ok(display?.kind === "notes-search" && display.page);
		assert.equal(display.more, true);
		const { end } = display.page;
		assert.equal(
			toolText(first),
			`${header}${expected.slice(0, end)}\n[chars 0-${end}; more matches follow; continue with offset ${end}]`,
		);
		await assert.rejects(search("needle", 1_000_000), /search for something more specific/);
		chmodSync(oldest, 0o644);

		let offset = 0;
		let recovered = "";
		for (let page = 0; page < 100; page++) {
			const result = await search("needle", offset);
			const text = toolText(result);
			assert.ok(result.details?.kind === "notes-search" && result.details.page);
			assert.ok(text.startsWith(header), "every page says which notes were not searched");
			const { end: pageEnd, total } = result.details.page;
			recovered += text.slice(header.length, header.length + pageEnd - offset);
			if (result.details.more !== true && pageEnd === total) {
				break;
			}
			offset = pageEnd;
		}
		assert.equal(recovered, expected, "paging recovers every match from every searched note");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const marker of ["file", "directory symlink"]) {
	await test(`separate Git directories share notes in the common Git directory (${marker})`, async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-separate-git-")));
		try {
			const main = join(dir, "main");
			const gitdir = join(dir, "git-storage");
			const worktree = join(dir, "worktree");
			const git = (...args: readonly string[]) =>
				execFileSync("git", args, { stdio: "pipe" });
			git("init", "--separate-git-dir", gitdir, main);
			if (marker === "directory symlink") {
				unlinkSync(join(main, ".git"));
				symlinkSync(gitdir, join(main, ".git"), "dir");
			}
			git(
				"-C",
				main,
				"-c",
				"user.name=Posthorse test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgSign=false",
				"commit",
				"--allow-empty",
				"-m",
				"fixture",
			);
			git("-C", main, "worktree", "add", "--detach", worktree);
			const { tools, context } = await setup();
			const notes = notesIn(tools, context);
			const header = `File: ${join(gitdir, ".pi", "notes", "shared.md")}\n`;
			await notes(main, { op: "write", path: "shared.md", content: "original state" });
			assert.equal(
				toolText(await notes(worktree, { op: "read", path: "shared.md" })),
				header + "original state",
			);
			const append = toolText(
				await notes(worktree, {
					op: "append",
					path: "shared.md",
					content: "worktree update",
				}),
			);
			assert.ok(append.includes(join(gitdir, ".pi", "notes", "shared.md")));
			assert.equal(
				toolText(await notes(main, { op: "read", path: "shared.md" })),
				header + "original state\nworktree update\n",
			);
			assert.equal(
				existsSync(join(main, ".pi")),
				false,
				"notes live in the common Git directory",
			);
			assert.equal(
				existsSync(join(worktree, ".pi")),
				false,
				"writes do not create a worktree-local copy",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

await test("long notes page fully, empty writes clear, appends stay separated, and search centers on the match", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-notes-ops-test-")));
	try {
		const { tools, context: base } = await setup();
		const context = { ...base, cwd: dir };
		const notes = (params: Readonly<Record<string, unknown>>) =>
			run(tools, "notes", params, context);
		const header = `File: ${join(dir, ".pi", "notes", "big.md")}\n`;
		const pageChars = 40_000 - header.length;
		// The emoji straddles the 64 KiB read boundary; offsets count UTF-16 code units.
		const body = `${"é".repeat(32_767)}😀${"c".repeat(52_231)}`;
		await notes({ op: "write", path: "big.md", content: body });
		const first = toolText(await notes({ op: "read", path: "big.md" }));
		assert.equal(
			first,
			`${header}${body.slice(0, pageChars)}\n[chars 0-${pageChars} of 85000; continue with offset ${pageChars}]`,
		);
		const second = toolText(await notes({ op: "read", path: "big.md", offset: pageChars }));
		assert.equal(
			second,
			`${header}${body.slice(pageChars, pageChars * 2)}\n[chars ${pageChars}-${pageChars * 2} of 85000; continue with offset ${pageChars * 2}]`,
		);
		const third = toolText(await notes({ op: "read", path: "big.md", offset: pageChars * 2 }));
		assert.equal(third, header + body.slice(pageChars * 2));
		assert.equal(
			toolText(await notes({ op: "read", path: "big.md", offset: 85_000 })),
			"Offset 85000 is past the end of big.md (85000 chars). Restart with offset 0.",
		);
		const controller = new AbortController();
		const pending = run(
			tools,
			"notes",
			{ op: "read", path: "big.md" },
			context,
			controller.signal,
		);
		setImmediate(() => controller.abort());
		await assert.rejects(pending, { name: "AbortError" });

		await notes({ op: "write", path: "big.md", content: "" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "big.md"), "utf8"), "");
		assert.equal(toolText(await notes({ op: "read", path: "big.md" })), header);
		await assert.rejects(
			notes({ op: "write", path: "big.md" }),
			/"content" is required for op "write"/,
		);

		for (const op of ["write", "append"]) {
			await assert.rejects(notes({ op, content: "text" }), {
				message: `notes ${op} requires "path" relative to the notes directory (for example: {"op":"${op}","path":"task.md","content":"..."})`,
			});
		}

		await notes({ op: "append", path: "log.md", content: "A" });
		await notes({ op: "append", path: "log.md", content: "B\n" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "log.md"), "utf8"), "A\nB\n");
		await notes({ op: "write", path: "log.md", content: "X" });
		await notes({ op: "append", path: "log.md", content: "Y" });
		assert.equal(readFileSync(join(dir, ".pi", "notes", "log.md"), "utf8"), "X\nY\n");
		await assert.rejects(
			notes({ op: "append", path: "log.md", content: "" }),
			/"content" is required/,
		);

		await notes({
			op: "write",
			path: "search.md",
			content: `${" ".repeat(100)}${"x".repeat(250)} needle-here ${"y".repeat(100)}\nsecond line`,
		});
		const hits = toolText(await notes({ op: "search", query: "NEEDLE-here" }));
		assert.match(hits, /^search\.md:1: …x{49} needle-here y{100}$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history flattens bashExecution entries and honors excludeFromContext", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "sh",
			parentId: null,
			timestamp: "1",
			message: { role: "bashExecution", command: "ls -la", output: "total 0\nnotes.md" },
		},
		{
			type: "message",
			id: "hidden",
			parentId: "sh",
			timestamp: "2",
			message: {
				role: "bashExecution",
				command: "cat token",
				output: "TOPSECRET",
				excludeFromContext: true,
			},
		},
	];
	const context = branchContext(base, { branch });
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "notes.md" }, context)),
		/\[sh\] \[bashExecution\] \$ ls -la\ntotal 0\nnotes\.md/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "read", id: "sh" }, context)),
		/\[bashExecution\] \$ ls -la\ntotal 0\nnotes\.md$/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "TOPSECRET" }, context)),
		/No history matches/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "cat token" }, context)),
		/No history matches/,
	);
	const hidden = toolText(await run(tools, "history", { op: "read", id: "hidden" }, context));
	assert.match(hidden, /\[bashExecution\] \(excluded from model context by Pi\)$/);
	assert.doesNotMatch(hidden, /TOPSECRET|cat token/);
});

await test("all-session search returns fork copies with their source-qualified references", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-fork-test-"));
	try {
		const original = join(dir, "original.jsonl");
		const fork = join(dir, "fork.jsonl");
		const sibling = join(dir, "sibling.jsonl");
		const grandchild = join(dir, "grandchild.jsonl");
		const sessionHeader = (id: string, parentSession?: string) =>
			JSON.stringify({
				type: "session",
				version: 3,
				id,
				...(parentSession === undefined ? {} : { parentSession }),
				timestamp: "2026-01-01T00:00:00Z",
				cwd: process.cwd(),
			});
		const shared = JSON.stringify({
			type: "message",
			id: "shared",
			parentId: null,
			message: { role: "user", content: "fork needle shared" },
		});
		const forkNew = JSON.stringify({
			type: "message",
			id: "fork-new",
			parentId: "shared",
			message: { role: "user", content: "fork needle newer" },
		});
		writeFileSync(original, [sessionHeader("original"), shared].join("\n"));
		writeFileSync(fork, [sessionHeader("fork", original), shared, forkNew].join("\n"));
		writeFileSync(sibling, [sessionHeader("sibling", original), shared, forkNew].join("\n"));
		writeFileSync(
			grandchild,
			[
				sessionHeader("grandchild", fork),
				shared,
				forkNew,
				JSON.stringify({
					type: "message",
					id: "grand-new",
					parentId: "fork-new",
					message: { role: "user", content: "fork needle latest" },
				}),
			].join("\n"),
		);
		utimesSync(original, new Date(1_000), new Date(1_000));
		utimesSync(fork, new Date(2_000), new Date(2_000));
		utimesSync(sibling, new Date(3_000), new Date(3_000));
		utimesSync(grandchild, new Date(4_000), new Date(4_000));
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const text = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "fork needle", all: true, limit: 10 },
				context,
			),
		);
		assert.deepEqual(
			text.split("\n").map((line) => line.match(/\[window initial\] \[([^\]]+)\]/)?.[1]),
			[
				archivedId("grand-new", "grandchild.jsonl"),
				archivedId("fork-new", "grandchild.jsonl"),
				archivedId("shared", "grandchild.jsonl"),
				archivedId("fork-new", "sibling.jsonl"),
				archivedId("shared", "sibling.jsonl"),
				archivedId("fork-new", "fork.jsonl"),
				archivedId("shared", "fork.jsonl"),
				archivedId("shared", "original.jsonl"),
			],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session history reads the searched entry when independent sessions reuse an entry id", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-id-collision-"));
	try {
		for (const [name, content, time] of [
			["older", "needle approved requirement", 1_000],
			["newer", "needle unrelated request", 2_000],
		] as const) {
			const file = join(dir, `${name}.jsonl`);
			writeFileSync(
				file,
				[
					{
						type: "session",
						version: 3,
						id: `session-${name}`,
						timestamp: new Date(time).toISOString(),
						cwd: process.cwd(),
					},
					{
						type: "message",
						id: "deadbeef",
						parentId: null,
						timestamp: new Date(time).toISOString(),
						message: { role: "user", content },
					},
					{
						type: "message",
						id: "samecopy",
						parentId: "deadbeef",
						timestamp: new Date(3_000).toISOString(),
						message: { role: "user", content: "exact repeated request" },
					},
					{
						type: "message",
						id: "feedface",
						parentId: "samecopy",
						timestamp: new Date(3_000).toISOString(),
						message: {
							role: "user",
							content: [
								{
									type: "image",
									mimeType: "image/png",
									data: Buffer.from(name).toString("base64"),
								},
							],
						},
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			utimesSync(file, new Date(time), new Date(time));
		}
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const search = (query: string, cursor?: string) =>
			run(tools, "history", { op: "search", query, all: true, limit: 1, cursor }, context);
		const older = toolText(await search("approved"));
		const id = older.match(/\[window initial\] \[([^\]]+)\]/)?.[1];
		assert.notEqual(id, undefined);
		assert.equal(id, archivedId("deadbeef", "older.jsonl"));
		const read = toolText(await run(tools, "history", { op: "read", id }, context));
		assert.match(read, /\[user\] needle approved requirement$/);

		const first = toolText(await search("needle"));
		assert.match(
			first,
			new RegExp(
				`^\\S+ \\[window initial\\] \\[${archivedId("deadbeef", "newer.jsonl")}\\] \\[user\\] needle unrelated request`,
			),
		);
		const cursor = first.match(/\[More results; continue with cursor "([^"]+)"/)?.[1];
		assert.notEqual(
			cursor,
			undefined,
			"the older session must not be hidden by a colliding id",
		);
		const second = toolText(await search("needle", cursor));
		assert.match(second, /\[user\] needle approved requirement/);
		assert.ok(second.includes(`[${id}]`), "the paged hit must use the same read reference");

		const images = toolText(
			await run(tools, "history", { op: "search", query: "image/png", all: true }, context),
		);
		assert.ok(images.includes(`[${archivedId("feedface", "newer.jsonl")}]`));
		assert.ok(images.includes(`[${archivedId("feedface", "older.jsonl")}]`));
		const olderImage = await run(
			tools,
			"history",
			{ op: "read", id: archivedId("feedface", "older.jsonl") },
			context,
		);
		assert.deepEqual(olderImage.content.slice(1), [
			{
				type: "image",
				mimeType: "image/png",
				data: Buffer.from("older").toString("base64"),
			},
		]);
		const repeated = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "exact repeated", all: true },
				context,
			),
		);
		assert.ok(repeated.includes(`[${archivedId("samecopy", "older.jsonl")}]`));
		assert.ok(repeated.includes(`[${archivedId("samecopy", "newer.jsonl")}]`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session history cursors fit the declared limit for nested session files", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-long-source-"));
	try {
		const source = join("a".repeat(180), "b".repeat(180), "newest.jsonl");
		const nested = join(dir, "a".repeat(180), "b".repeat(180));
		mkdirSync(nested, { recursive: true });
		for (const [file, id, time] of [
			[join(nested, "newest.jsonl"), "newest", 2_000],
			[join(dir, "older.jsonl"), "older", 1_000],
		] as const) {
			writeArchive(
				file,
				JSON.stringify({
					type: "message",
					id,
					parentId: null,
					message: { role: "user", content: "needle" },
				}),
			);
			utimesSync(file, new Date(time), new Date(time));
		}
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const first = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "needle", all: true, limit: 1 },
				context,
			),
		);
		assert.ok(first.includes(`[${archivedId("newest", source)}]`));
		const cursor = first.match(/\[More results; continue with cursor "([^"]+)"/)?.[1];
		assert.notEqual(cursor, undefined);
		assert.ok(requireValue(cursor).length <= 512);
		const next = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "needle", all: true, limit: 1, cursor },
				context,
			),
		);
		assert.ok(next.includes(`[${archivedId("older", "older.jsonl")}]`));
		assert.ok(first.includes("[subagent]"), "nested session hits are marked as child runs");
		assert.ok(!next.includes("[subagent]"), "top-level session hits carry no subagent marker");
		const read = toolText(
			await run(tools, "history", { op: "read", id: archivedId("newest", source) }, context),
		);
		assert.ok(read.includes(`[subagent] [window initial] [${archivedId("newest", source)}]`));
		assert.ok(read.endsWith("[user] needle"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("all-session search finds the same entries with or without ripgrep, including text raw JSONL cannot show", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-prefilter-"));
	try {
		const archive = (name: string, content: string) =>
			writeArchive(
				join(dir, `${name}.jsonl`),
				JSON.stringify({
					type: "message",
					id: name,
					parentId: null,
					message: { role: "user", content },
				}),
			);
		archive("quoted", 'say "needle" twice');
		archive("plain", "a plain needle");
		archive("other", "nothing here");
		archive("dotted", "İSTANBUL");
		archive("lone", "half \ud83d moon");
		writeArchive(
			join(dir, "bare.jsonl"),
			JSON.stringify({ type: "context_window", id: "bare", parentId: null }),
		);
		const { tools, context: base } = await setup();
		const context = {
			...base,
			sessionManager: { ...base.sessionManager, getSessionDir: () => dir },
		};
		const hits = async (query: string) =>
			[
				...toolText(
					await run(tools, "history", { op: "search", query, all: true }, context),
				).matchAll(/\[window \S+\] \[([^@\]]+)@/g),
			]
				.map((match) => requireValue(match[1]))
				.sort();
		// Session JSONL stores quotes and lone surrogates escaped, "No handoff" exists only in the
		// rendered entry, and İ lowercases to two characters, so a plain raw-text prefilter would
		// drop these files.
		const queries = ["needle", '"needle"', "No handoff", "İstanbul", "half \ud83d"];
		const expected = [["plain", "quoted"], ["quoted"], ["bare"], ["dotted"], ["lone"]];
		assert.deepEqual(await Promise.all(queries.map(hits)), expected);
		const { PATH, PI_CODING_AGENT_DIR } = process.env;
		process.env.PATH = "";
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			assert.deepEqual(
				await Promise.all(queries.map(hits)),
				expected,
				"without ripgrep every session file is scanned",
			);
		} finally {
			if (PATH === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = PATH;
			}
			if (PI_CODING_AGENT_DIR === undefined) {
				delete process.env.PI_CODING_AGENT_DIR;
			} else {
				process.env.PI_CODING_AGENT_DIR = PI_CODING_AGENT_DIR;
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function normalizedOnlyQueries(normalized: string, raw: string): readonly string[] {
	const words = [...normalized.matchAll(/[\p{L}\p{N}_./-]+/gu)];
	const queries: string[] = [];
	for (const [first, word] of words.entries()) {
		for (let last = first; last < Math.min(words.length, first + 3); last++) {
			const end = requireValue(words[last]);
			const query = normalized.slice(word.index, end.index + end[0].length);
			if (!raw.includes(query)) {
				queries.push(query);
			}
		}
	}
	return queries;
}

await test("all-session search still finds text that exists only in normalized entries", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-normalized-only-"));
	try {
		const image = (mimeType?: string) => ({
			type: "image",
			data: "AA==",
			...(mimeType === undefined ? {} : { mimeType }),
		});
		// One entry per flattenEntry branch, so every label it adds is exercised. Ids, headers, and paths carry
		// no label words or digits, so a query can only reach an entry's file through the entry itself.
		const entries = [
			{
				type: "message",
				id: "pix",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "two shots" },
						image("image/png"),
						image("image/jpeg"),
						image(""),
						image(),
					],
				},
			},
			{
				type: "message",
				id: "invoke",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "toolu_a",
							name: "record",
							namespace: "lab",
							arguments: { target: "a" },
							executionArguments: { target: "b" },
						},
					],
					stopReason: "error",
					errorMessage: "quota hit",
				},
			},
			{
				type: "message",
				id: "outcome",
				message: {
					role: "toolResult",
					toolName: "record",
					namespace: "lab",
					toolCallId: "toolu_a",
					content: [{ type: "text", text: "done" }, image("image/png")],
				},
			},
			{
				type: "message",
				id: "sh",
				message: { role: "bashExecution", command: "ls", output: "notes.md" },
			},
			{
				type: "message",
				id: "quiet",
				message: {
					role: "bashExecution",
					command: "cat secret",
					output: "x",
					excludeFromContext: true,
				},
			},
			{ type: "compaction", id: "digest", summary: "summarized" },
			{ type: "branch_summary", id: "fork", summary: "branched" },
			{
				type: "custom_message",
				id: "note",
				customType: "intercom_message",
				content: [{ type: "text", text: "ping" }, image("image/png")],
			},
			{ type: "context_window", id: "fresh" },
			{ type: "context_window", id: "handed", handoff: "carry on" },
			{ type: "custom_message", id: "plain", content: "hush" },
			{
				type: "context_edit",
				id: "trim",
				targetId: "outcome",
				replacement: { content: "trimmed" },
			},
		];
		for (const { type, id, ...fields } of entries) {
			writeFileSync(
				join(dir, `${id}.jsonl`),
				[
					{ type: "session", id: "s", cwd: "/" },
					// Pi's key order, which lets scans skip lines without parsing them.
					{ type, id, parentId: null, timestamp: "t", ...fields },
				]
					.map((line) => JSON.stringify(line))
					.join("\n"),
			);
		}
		const { tools, context: base } = await setup();
		const context = {
			...base,
			cwd: "/",
			sessionManager: {
				...base.sessionManager,
				getHeader: () => SessionManager.inMemory("/").getHeader(),
				getSessionDir: () => dir,
			},
		};
		const missed: string[] = [];
		for (const entry of entries) {
			const id = archivedId(entry.id, `${entry.id}.jsonl`);
			const read = toolText(await run(tools, "history", { op: "read", id }, context));
			const normalized = read
				.slice(read.indexOf("] ", read.indexOf("[chars ")) + 2)
				.toLowerCase();
			const raw = JSON.stringify(entry).toLowerCase();
			for (const query of normalizedOnlyQueries(normalized, raw)) {
				const hits = toolText(
					// Limit archive scans and their ripgrep children to one query at a time.
					await run(
						tools,
						"history",
						{ op: "search", query, all: true, limit: 50 },
						context,
					),
				);
				if (!hits.includes(`[${id}]`)) {
					missed.push(`${entry.id}: ${JSON.stringify(query)}`);
				}
			}
		}
		assert.deepEqual(missed, [], "a ripgrep prefilter must never drop a normalized match");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("session search and archived reads preserve modification-time ordering including ties", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-mtime-test-"));
	try {
		for (const [name, mtime] of [
			["z", 1000],
			["m", 2000],
			["a", 2000],
		] as const) {
			const file = join(dir, `${name}.jsonl`);
			writeArchive(
				file,
				[
					{
						type: "message",
						id: "shared",
						message: { role: "user", content: "shared ancestor" },
					},
					{
						type: "message",
						id: name,
						parentId: "shared",
						message: { role: "user", content: "mtime needle" },
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		}
		const expected = readdirSync(dir).sort(
			(a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs,
		);
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const search = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "mtime needle", all: true },
				context,
			),
		);
		assert.deepEqual(
			search.split("\n").map((line) => line.match(/\[window initial\] \[([^\]]+)\]/)?.[1]),
			expected.map((file) => archivedId(file.replace(/\.jsonl$/, ""), file)),
		);
		const read = toolText(await run(tools, "history", { op: "read", id: "shared" }, context));
		assert.ok(
			read.includes(`[${archivedId("shared", requireValue(expected[0]))}]`),
			"a bare id resolves in the newest session and prints its qualified id",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("appends from concurrent Pi processes never merge records", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-concurrent-append-"));
	try {
		// Each child loads the real extension and appends 200 records to one shared note as fast as it can.
		const script = `
			await import(${JSON.stringify(new URL("./pi-loader.ts", import.meta.url).href)});
			const { default: posthorse } = await import(${JSON.stringify(new URL("../index.ts", import.meta.url).href)});
			const { createEventBus, SessionManager } = await import(${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))});
			const sessionManager = SessionManager.inMemory(process.argv[1]);
			const tools = new Map();
			posthorse({ on() {}, registerCommand() {}, events: createEventBus(), appendEntry: (type, data) => sessionManager.appendCustomEntry(type, data), registerTool: (tool) => tools.set(tool.name, tool), registerMessageRenderer() {}, sendMessage() {} });
			const [cwd, letter] = process.argv.slice(1);
			const context = { cwd, sessionManager, getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }), getContextUsage: () => undefined };
			for (let i = 0; i < 200; i++) {
				await tools.get("notes").execute("id", { op: "append", path: "shared.md", content: letter.repeat(300) }, undefined, undefined, context);
			}
		`;
		const execFileAsync = promisify(execFile);
		await Promise.all(
			["A", "B"].map((letter) =>
				execFileAsync(process.execPath, ["--input-type=module", "-e", script, dir, letter]),
			),
		);
		const lines = readFileSync(join(dir, ".pi", "notes", "shared.md"), "utf8").split("\n");
		assert.equal(lines.pop(), "", "file ends with a newline");
		// A torn read of an in-flight append may add a blank separator line; records themselves never merge.
		const records = lines.filter(Boolean);
		assert.equal(records.length, 400);
		assert.ok(
			records.every((line) => line === "A".repeat(300) || line === "B".repeat(300)),
			"every record is intact",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("automatic recovery tracks session notes across tools, codemode, context edits, clears, and explicit resets", () => {
	const entries = [
		{
			type: "message",
			id: "pre-reset-write",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-pre",
						name: "notes",
						arguments: { op: "write", path: "obsolete.md", content: "old task" },
					},
				],
			},
		},
		{
			type: "compaction",
			id: "explicit-reset",
			summary: "Fresh explicit task window.",
			firstKeptEntryId: null,
			details: { posthorse: 1, reason: "explicit" },
		},
		{
			type: "message",
			id: "owner-1",
			timestamp: "2026-11-01T00:00:00Z",
			message: { role: "user", content: "Ship the durable recovery fix." },
		},
		{
			type: "message",
			id: "codemode-res",
			message: {
				role: "toolResult",
				toolName: "codemode",
				toolCallId: "cm-1",
				isError: false,
				content: "read note",
				nestedCalls: {
					calls: [
						{
							name: "notes",
							arguments: { op: "read", path: "durable-session-recovery.md" },
							result: "File: /workspace/.pi/notes/durable-session-recovery.md\nprior context",
						},
					],
				},
			},
		},
		{
			type: "message",
			id: "compacted-write-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "nw-1",
						name: "notes",
						arguments: {
							op: "write",
							path: "pi-durable-pr.md",
							content: "# Goal\nShip PR",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "compacted-write-res",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-1",
				isError: false,
				content: "Wrote /workspace/.pi/notes/pi-durable-pr.md",
			},
		},
		{
			type: "message",
			id: "temp-calls",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "nw-temp",
						name: "notes",
						arguments: { op: "write", path: "scratch.md", content: "temp" },
					},
					{
						type: "toolCall",
						id: "nw-clear",
						name: "notes",
						arguments: { op: "write", path: "scratch.md", content: "" },
					},
				],
			},
		},
		{
			type: "message",
			id: "temp-write",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-temp",
				isError: false,
				content: "Wrote /workspace/.pi/notes/scratch.md",
			},
		},
		{
			type: "message",
			id: "temp-clear",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-clear",
				isError: false,
				content: "Wrote /workspace/.pi/notes/scratch.md",
			},
		},
		{
			type: "message",
			id: "omitted-write",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "nw-omit",
				isError: false,
				content: "Wrote /workspace/.pi/notes/redacted.md",
			},
		},
		{
			type: "context_edit",
			id: "edit-omit",
			targetId: "omitted-write",
			replacement: null,
		},
		{
			type: "message",
			id: "failed-edit-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "rt-fail",
						name: "replace_text",
						arguments: {
							files: [{ path: "/workspace/.pi/notes/failed-note.md", edits: [] }],
						},
					},
					{
						type: "toolCall",
						id: "rt-preview",
						name: "replace_text",
						arguments: {
							preview: true,
							files: [{ path: "/workspace/.pi/notes/preview-only.md", edits: [] }],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "failed-edit-res",
			message: {
				role: "toolResult",
				toolName: "replace_text",
				toolCallId: "rt-fail",
				isError: true,
				content: "Anchor not found",
			},
		},
		{
			type: "message",
			id: "retained-partial-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "rt-ok",
						name: "replace_text",
						arguments: {
							files: [{ path: "/workspace/.pi/notes/pi-durable-pr.md", edits: [] }],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "retained-partial-res",
			message: {
				role: "toolResult",
				toolName: "replace_text",
				toolCallId: "rt-ok",
				isError: false,
				content: "Updated 1 file",
			},
		},
	];
	const projected = entries
		.filter((entry) => entry.type === "message" && entry.id !== "omitted-write")
		.map((sourceEntry) => ({
			sourceEntry,
			messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
		}));

	// Case 1: Only a partial edit (replace_text) is in the retained tail; the full write was compacted.
	const partialRetained = buildAutoHandoff(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["retained-partial-call", "retained-partial-res"]),
	});
	assert.doesNotMatch(
		partialRetained,
		/obsolete\.md|scratch\.md|redacted\.md|failed-note\.md|preview-only\.md/,
	);
	assert.match(
		partialRetained,
		/Context rolled over after entry retained-partial-res\. Earlier turns before entry retained-partial-call left active context and remain available through history; entries retained-partial-call through retained-partial-res above are the carried-over recent tail from before this rollover\. Their inputs and tool evidence are not repeated in this record; new messages follow below\. Start the new context window from here\./,
	);
	assert.doesNotMatch(partialRetained, /Recent messages follow separately/);
	assert.match(
		partialRetained,
		/- Active note \(written\): pi-durable-pr\.md \(\/workspace\/\.pi\/notes\/pi-durable-pr\.md\) \[only partial edits are in the retained tail above at entry retained-partial-call — read full note now\]/,
	);
	assert.match(
		partialRetained,
		/- Referenced note \(read\): durable-session-recovery\.md \(\/workspace\/\.pi\/notes\/durable-session-recovery\.md\) \[compacted before entry retained-partial-call\]/,
	);
	assert.match(
		partialRetained,
		/Read pi-durable-pr\.md \(notes read or read on its path\) before continuing/,
	);

	// Case 2: The full write itself is inside the retained tail -> tell the model not to rewrite it unnecessarily.
	const fullRetained = buildAutoHandoff(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set([
			"compacted-write-call",
			"compacted-write-res",
			"retained-partial-call",
			"retained-partial-res",
		]),
	});
	assert.match(
		fullRetained,
		/- Active note \(written\): pi-durable-pr\.md \(\/workspace\/\.pi\/notes\/pi-durable-pr\.md\) \[latest full write is in the retained tail above at entry compacted-write-call, updated at entry retained-partial-call\]/,
	);
	assert.match(
		fullRetained,
		/Your latest full write to pi-durable-pr\.md is already visible above at entry compacted-write-call; do not rewrite it unless new findings after entry retained-partial-res require it\./,
	);

	const replacement: EntryLike[] = [
		{
			type: "message",
			id: "replacement-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "replacement",
						name: "notes",
						arguments: { op: "write", path: "pi-durable-pr.md", content: "New state" },
					},
				],
			},
		},
		{
			type: "message",
			id: "replacement-receipt",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "replacement",
				isError: false,
				content: "Wrote /workspace/.pi/notes/pi-durable-pr.md",
			},
		},
	];
	const renderFollowing = (following: readonly EntryLike[]) => {
		const branch: EntryLike[] = [...entries, ...following];
		return buildAutoHandoff(
			branch,
			branch.flatMap((sourceEntry) =>
				sourceEntry.message === undefined
					? []
					: [{ sourceEntry, messages: [sourceEntry.message] }],
			),
			20_000,
			{
				ownerQuestionRegistered: false,
				retainedEntryIds: new Set([
					"compacted-write-call",
					"compacted-write-res",
					"retained-partial-call",
					"retained-partial-res",
					...following.map((entry) => entry.id ?? ""),
				]),
			},
		);
	};
	const replaced = renderFollowing(replacement);
	assert.match(
		replaced,
		/latest full write is in the retained tail above at entry replacement-call\]/,
	);
	assert.doesNotMatch(replaced, /updated at entry retained-partial-call/);
	const observed: EntryLike = {
		type: "message",
		id: "observed-receipt",
		message: {
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "observed",
			isError: false,
			content: "Saved a newer checkpoint.",
			nestedCalls: {
				calls: [
					{
						name: "notes",
						arguments: {
							op: "write",
							path: "pi-durable-pr.md",
							content: "Newer state",
						},
						result: "Wrote /workspace/.pi/notes/pi-durable-pr.md",
					},
				],
			},
		},
	};
	const effectOnly = renderFollowing([...replacement, observed]);
	assert.match(
		effectOnly,
		/pi-durable-pr\.md.*verified effect at entry observed-receipt.*read this note now/,
	);
	assert.doesNotMatch(effectOnly, /latest full write is in the retained tail/);
	const restored = renderFollowing([observed, ...replacement]);
	assert.match(
		restored,
		/latest full write is in the retained tail above at entry replacement-call\]/,
	);
	assert.doesNotMatch(restored, /verified effect at entry observed-receipt/);
});

await test("a task note written in the automatic chain supersedes the older checkpoint", () => {
	const reset: EntryLike = {
		type: "compaction",
		id: "explicit-reset",
		summary: `SUPERSEDED_HANDOFF_START ${"h".repeat(3_000)} SUPERSEDED_HANDOFF_TAIL`,
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "explicit" },
	};
	const automatic: EntryLike = {
		type: "compaction",
		id: "auto-1",
		summary: "Automatic context rollover recovery record.",
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
	};
	const ownerText = `OWNER_START ${"o".repeat(3_000)} OWNER_TAIL`;
	const ownerMessage = { role: "user", content: ownerText };
	const owner: EntryLike = {
		type: "message",
		id: "owner",
		timestamp: "2026-11-16T10:00:00Z",
		message: ownerMessage,
	};
	const notesCall = (
		id: string,
		args: Readonly<Record<string, unknown>>,
		receipt: string,
	): EntryLike[] => [
		{
			type: "message",
			id: `${id}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id,
						name: "notes",
						arguments: { path: "task.md", ...args },
					},
				],
			},
		},
		{
			type: "message",
			id: `${id}-receipt`,
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: id,
				isError: false,
				content: receipt,
			},
		},
	];
	const wrote = "Wrote /workspace/.pi/notes/task.md";
	const write = notesCall("write", { op: "write", content: "Goal: rotate the secret." }, wrote);
	const clear = notesCall("clear", { op: "write", content: "" }, wrote);
	const read = notesCall(
		"read",
		{ op: "read" },
		"File: /workspace/.pi/notes/task.md\nGoal: rotate the secret.",
	);
	// Pi projects only the current window. A 6,000-character record quotes the owner input in
	// full only when no checkpoint shares its room.
	const recordFor = (entries: readonly EntryLike[], maxChars = 6_000) =>
		buildAutoHandoff(entries, [{ sourceEntry: owner, messages: [ownerMessage] }], maxChars, {
			ownerQuestionRegistered: false,
		});
	const pointers = "Earlier automatic records skipped (not nested; use history read): auto-1";
	const activeNote =
		"- Active note (written): task.md (/workspace/.pi/notes/task.md) [compacted at entry write-call — read this note now]";
	const readNote =
		"- Referenced note (read): task.md (/workspace/.pi/notes/task.md) [compacted at entry read-call]";

	const superseded = recordFor([reset, ...write, automatic, owner]);
	assert.ok(superseded.length <= 6_000);
	assert.doesNotMatch(superseded, /older checkpoint|SUPERSEDED_HANDOFF|explicit-reset/u);
	assert.ok(superseded.includes(`Task notes in this session:\n${activeNote}\n`));
	assert.ok(superseded.includes(ownerText), "the omitted checkpoint takes none of the room");
	assert.ok(superseded.endsWith(`${ownerText}\n\n${pointers}`));

	// A record too small for the notes section keeps the checkpoint's history id.
	const tight = recordFor([reset, ...write, automatic, owner], 1_500);
	assert.ok(tight.length <= 1_500);
	assert.doesNotMatch(tight, /Task notes in this session|task\.md/u);
	assert.ok(
		tight.endsWith(
			`\n\n[owner input | 2026-11-16T10:00:00Z | entry owner]\n\n[older checkpoint; possibly stale | context-window entry explicit-reset]\n\n${pointers}`,
		),
	);

	// A notes section too small to list the written note still tells the model to read it.
	const longNote = `${"n".repeat(400)}.md`;
	const named = recordFor([
		reset,
		...read,
		...notesCall(
			"long",
			{ op: "write", path: longNote, content: "Goal: rotate the secret." },
			`Wrote /workspace/.pi/notes/${longNote}`,
		),
		automatic,
		owner,
	]);
	assert.doesNotMatch(named, /older checkpoint|SUPERSEDED_HANDOFF|Active note/u);
	assert.ok(
		named.includes(
			`\n\nTask notes in this session:\n${readNote}\nRead ${longNote} (notes read or read on its path) before continuing to restore the saved goal, progress, decisions, and next steps, then keep that note current as work progresses.\n\n`,
		),
	);

	const checkpoint =
		/\n\n\[older checkpoint; possibly stale \| context-window entry explicit-reset\]\nSUPERSEDED_HANDOFF_START h+\n… middle omitted …\nh+ SUPERSEDED_HANDOFF_TAIL\n\n/u;
	for (const [chain, entries, notes] of [
		["no note", [reset, automatic, owner], undefined],
		["a note only read", [reset, ...read, automatic, owner], readNote],
		["a note written before the chain", [...write, reset, automatic, owner], undefined],
		["a cleared note", [reset, ...write, ...clear, automatic, owner], undefined],
	] as const) {
		const kept = recordFor(entries);
		assert.ok(kept.length <= 6_000, chain);
		assert.match(kept, checkpoint, chain);
		assert.ok(kept.endsWith(`SUPERSEDED_HANDOFF_TAIL\n\n${pointers}`), chain);
		assert.ok(!kept.includes(ownerText), `${chain}: the checkpoint shares the room`);
		assert.doesNotMatch(kept, /Active note \(written\)/u, chain);
		assert.equal(kept.includes("Task notes in this session:"), notes !== undefined, chain);
		assert.ok(notes === undefined || kept.includes(`\n${notes}\n`), chain);
	}
});

await test("rollover preamble copy distinguishes single-entry, multi-entry, and retain-none rollovers", () => {
	const ownerMessage = { role: "user", content: "Keep going." };
	const owner: EntryLike = {
		type: "message",
		id: "single-retained",
		timestamp: "2026-11-16T10:00:00Z",
		message: ownerMessage,
	};
	const single = buildAutoHandoff(
		[owner],
		[{ sourceEntry: owner, messages: [ownerMessage] }],
		20_000,
		{ ownerQuestionRegistered: false, retainedEntryIds: new Set(["single-retained"]) },
	);
	assert.match(
		single,
		/Context rolled over after entry single-retained\. Earlier turns before entry single-retained left active context and remain available through history; entry single-retained above is the carried-over recent turn from before this rollover\. Their inputs and tool evidence are not repeated in this record; new messages follow below\. Start the new context window from here\./,
	);
	assert.doesNotMatch(single, /Recent messages follow separately/);

	const retainNone = buildAutoHandoff(
		[owner],
		[{ sourceEntry: owner, messages: [ownerMessage] }],
		20_000,
		{ ownerQuestionRegistered: false },
	);
	assert.doesNotMatch(
		retainNone,
		/Context rolled over after entry|new messages follow below|Recent messages follow separately/,
	);
});

await test("secondary written notes soften directives by recency while primary note stays imperative", () => {
	const notesWrite = (id: string, path: string, content = "state"): EntryLike[] => [
		{
			type: "message",
			id: `${id}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id,
						name: "notes",
						arguments: { op: "write", path, content },
					},
				],
			},
		},
		{
			type: "message",
			id: `${id}-res`,
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: id,
				isError: false,
				content: `Wrote /workspace/.pi/notes/${path}`,
			},
		},
	];
	const editFile = (id: string, path: string): EntryLike[] => [
		{
			type: "message",
			id: `${id}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id,
						name: "edit",
						arguments: { path, oldText: "old", newText: "new" },
					},
				],
			},
		},
		{
			type: "message",
			id: `${id}-res`,
			message: {
				role: "toolResult",
				toolName: "edit",
				toolCallId: id,
				isError: false,
				content: "Edited",
			},
		},
	];
	const observedWrite = (id: string, path: string): EntryLike => ({
		type: "message",
		id,
		message: {
			role: "toolResult",
			toolName: "codemode",
			toolCallId: id,
			isError: false,
			content: "Saved",
			nestedCalls: {
				calls: [
					{
						name: "notes",
						arguments: { op: "write", path, content: "nested" },
						result: `Wrote /workspace/.pi/notes/${path}`,
					},
				],
			},
		},
	});
	const rollover1: EntryLike = {
		type: "compaction",
		id: "auto-rollover-1",
		summary: "Automatic context rollover recovery record.",
		firstKeptEntryId: null,
		details: { posthorse: 1, reason: "threshold" },
	};
	const retainedTurn: EntryLike = {
		type: "message",
		id: "tail-msg",
		message: { role: "user", content: "Latest message." },
	};
	const project = (list: readonly EntryLike[]) =>
		list.flatMap((sourceEntry) =>
			sourceEntry.message === undefined
				? []
				: [{ sourceEntry, messages: [sourceEntry.message] }],
		);

	// Scenario 1: earlier-window secondary (own + cross-scope), current-window compacted secondary, primary.
	const multiWindow: EntryLike[] = [
		...notesWrite("w1-own", "earlier-own.md"),
		...editFile("w1-cross", "/other/.pi/notes/cross.md"),
		rollover1,
		...notesWrite("w2-sec", "current-sec.md"),
		...notesWrite("w2-primary", "primary.md"),
		retainedTurn,
	];
	const withTail = buildAutoHandoff(multiWindow, project(multiWindow), 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set(["tail-msg"]),
	});
	assert.match(
		withTail,
		/^- Active note \(written\): primary\.md \(\/workspace\/\.pi\/notes\/primary\.md\) \[compacted before entry tail-msg — read this note now\]$/mu,
	);
	assert.match(
		withTail,
		/^- Active note \(written\): current-sec\.md \(\/workspace\/\.pi\/notes\/current-sec\.md\) \[compacted before entry tail-msg; not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		withTail,
		/^- Earlier note \(written\): \/other\/\.pi\/notes\/cross\.md \[compacted in an earlier window at entry w1-cross-call; not in window — read on its path only if still relevant\]$/mu,
	);
	assert.match(
		withTail,
		/^- Earlier note \(written\): earlier-own\.md \(\/workspace\/\.pi\/notes\/earlier-own\.md\) \[compacted in an earlier window at entry w1-own-call; not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		withTail,
		/^Read primary\.md \(notes read or read on its path\) before continuing/mu,
	);

	// Retain-none secondary in current window uses "compacted at entry ...; not in window".
	const withoutTail = buildAutoHandoff(multiWindow, project(multiWindow), 20_000, {
		ownerQuestionRegistered: false,
	});
	assert.match(
		withoutTail,
		/^- Active note \(written\): primary\.md \(\/workspace\/\.pi\/notes\/primary\.md\) \[compacted at entry w2-primary-call — read this note now\]$/mu,
	);
	assert.match(
		withoutTail,
		/^- Active note \(written\): current-sec\.md \(\/workspace\/\.pi\/notes\/current-sec\.md\) \[compacted at entry w2-sec-call; not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		withoutTail,
		/^- Earlier note \(written\): earlier-own\.md \(\/workspace\/\.pi\/notes\/earlier-own\.md\) \[compacted in an earlier window at entry w1-own-call; not in window — read only if still relevant\]$/mu,
	);

	// Scenario 2: secondary full, partial, and effect-only proofs in the current window.
	const proofMix: EntryLike[] = [
		...notesWrite("full-sec", "full-sec.md"),
		...editFile("partial-sec", "/workspace/.pi/notes/partial-sec.md"),
		observedWrite("effect-sec", "effect-sec.md"),
		...notesWrite("top-primary", "top-primary.md"),
	];
	const mixed = buildAutoHandoff(proofMix, project(proofMix), 20_000, {
		ownerQuestionRegistered: false,
		retainedEntryIds: new Set([
			"full-sec-call",
			"full-sec-res",
			"partial-sec-call",
			"partial-sec-res",
		]),
	});
	assert.match(
		mixed,
		/^- Active note \(written\): top-primary\.md \(\/workspace\/\.pi\/notes\/top-primary\.md\) \[compacted before entry full-sec-call — read this note now\]$/mu,
	);
	assert.match(
		mixed,
		/^- Active note \(written\): effect-sec\.md \(\/workspace\/\.pi\/notes\/effect-sec\.md\) \[verified effect at entry effect-sec; full content is not in window — read only if still relevant\]$/mu,
	);
	assert.match(
		mixed,
		/^- Active note \(written\): partial-sec\.md \(\/workspace\/\.pi\/notes\/partial-sec\.md\) \[only partial edits are in the retained tail above at entry partial-sec-call — read full note only if still relevant\]$/mu,
	);
	assert.match(
		mixed,
		/^- Active note \(written\): full-sec\.md \(\/workspace\/\.pi\/notes\/full-sec\.md\) \[latest full write is in the retained tail above at entry full-sec-call\]$/mu,
	);
});

await test("note guards associate a move only with the immediately preceding update header", () => {
	for (const newline of ["\n", "\r\n", "\r"]) {
		const patch = (headers: readonly string[]) =>
			["*** Begin Patch", ...headers, "*** End Patch"].join(newline);
		assert.deepEqual(
			noteOperations(
				"apply_patch",
				patch(["*** Update File: source", "*** Move to: target"]),
			),
			[
				{ path: "source", action: "delete" },
				{ path: "target", action: "create" },
			],
		);
		for (const { header, action } of [
			{ header: "*** Add File: source", action: "create" },
			{ header: "*** Delete File: source", action: "delete" },
		]) {
			assert.deepEqual(
				noteOperations("apply_patch", patch([header, "*** Move to: target"])),
				[{ path: "source", action }],
			);
		}
		assert.deepEqual(noteOperations("apply_patch", patch(["*** Move to: target"])), []);
		assert.deepEqual(
			noteOperations(
				"apply_patch",
				patch(["*** Update File: source", "@@", "*** Move to: target"]),
			),
			[{ path: "source", action: "edit" }],
		);
	}
});

await test("automatic recovery keeps verified paths from a partially failed editing receipt", () => {
	const source = "/workspace/.pi/notes/source.md";
	const destination = "/workspace/.pi/notes/copied.md";
	const entries = [
		{
			type: "message",
			id: "move-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "move",
						name: "apply_patch",
						arguments: {
							input: `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-old\n+new\n*** Delete File: /workspace/.pi/notes/unattempted.md\n*** End Patch`,
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "move-receipt",
			message: {
				role: "toolResult",
				toolName: "apply_patch",
				toolCallId: "move",
				isError: true,
				content: "The destination committed but the move did not finish.",
				details: {
					modifiedFiles: [destination],
					files: [
						{ path: source, moveTo: destination, operation: "move", status: "failed" },
						{
							path: "/workspace/.pi/notes/unattempted.md",
							operation: "delete",
							status: "unattempted",
						},
						{
							path: "/workspace/.pi/notes/uncertain.md",
							operation: "edit",
							status: "uncertain",
						},
					],
				},
			},
		},
	];
	const projected = entries.map((sourceEntry) => ({
		sourceEntry,
		messages: [sourceEntry.message],
	}));
	const handoff = buildAutoHandoff(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
	});
	assert.match(handoff, /Active note \(written\): copied\.md/u);
	assert.doesNotMatch(
		handoff,
		/^- (?:Active|Referenced) note.*(?:source\.md|unattempted\.md|uncertain\.md)/mu,
	);
});

await test("automatic recovery resolves a notes folder read that sent an empty scope", () => {
	const entries: EntryLike[] = [
		{
			type: "message",
			id: "folder-call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "folder",
						name: "notes",
						arguments: { op: "read", path: "subdir", scope: "" },
					},
				],
			},
		},
		{
			type: "message",
			id: "folder-receipt",
			message: {
				role: "toolResult",
				toolName: "notes",
				toolCallId: "folder",
				isError: false,
				content: "Notes directory: /workspace/.pi/notes\nsubdir/state.md  16B  2026-11-10",
			},
		},
	];
	const projected = entries.map((sourceEntry) => ({
		sourceEntry,
		messages: sourceEntry.message === undefined ? [] : [sourceEntry.message],
	}));
	const handoff = buildAutoHandoff(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
	});
	assert.match(
		handoff,
		/^- Referenced note \(read\): subdir \(\/workspace\/\.pi\/notes\/subdir\)/mu,
	);
});

await test("automatic recovery ignores relative file-tool note paths whose working directory is unknown", () => {
	const entries = ["relative", "absolute"].flatMap((name) => [
		{
			type: "message",
			id: `${name}-call`,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: name,
						name: "read",
						arguments: {
							path:
								name === "relative"
									? ".pi/notes/relative.md"
									: "/workspace/.pi/notes/absolute.md",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: `${name}-receipt`,
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId: name,
				isError: false,
				content: "note text",
			},
		},
	]);
	const projected = entries.map((sourceEntry) => ({
		sourceEntry,
		messages: [sourceEntry.message],
	}));
	const handoff = buildAutoHandoff(entries, projected, 20_000, {
		ownerQuestionRegistered: false,
	});
	assert.match(
		handoff,
		/Referenced note \(read\): absolute\.md \(\/workspace\/\.pi\/notes\/absolute\.md\)/u,
	);
	assert.doesNotMatch(handoff, /relative\.md/u);
});

await test("past-end offsets on notes list, search, read, and history read return soft guidance", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-posthorse-soft-offsets-")));
	try {
		const { tools, context: base } = await setup();
		const branch = [
			{
				type: "message",
				id: "text-entry",
				message: { role: "user", content: "alpha beta" },
			},
			{
				type: "message",
				id: "mixed-entry",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "with pic" },
						{ type: "image", mimeType: "image/png", data: "AA==" },
					],
				},
			},
		];
		const context = branchContext({ ...base, cwd: dir }, { branch });
		await run(tools, "notes", { op: "write", path: "note.md", content: "hello" }, context);
		await run(tools, "notes", { op: "write", path: "empty.md", content: "" }, context);

		assert.equal(
			toolText(
				await run(tools, "notes", { op: "read", path: "note.md", offset: 99 }, context),
			),
			"Offset 99 is past the end of note.md (5 chars). Restart with offset 0.",
		);
		assert.equal(
			toolText(
				await run(tools, "notes", { op: "read", path: "empty.md", offset: 1 }, context),
			),
			"Offset 1 is past the end of empty.md (0 chars). Restart with offset 0.",
		);

		const listed = toolText(await run(tools, "notes", { op: "list" }, context));
		const listBodyLen = listed.slice(
			`Notes directory: ${join(dir, ".pi", "notes")}\n`.length,
		).length;
		assert.equal(
			toolText(await run(tools, "notes", { op: "list", offset: listBodyLen }, context)),
			`Offset ${listBodyLen} is at or past the end (${listBodyLen} chars); no more entries. Restart with offset 0.`,
		);

		const searched = toolText(
			await run(tools, "notes", { op: "search", query: "hello" }, context),
		);
		assert.equal(
			toolText(
				await run(
					tools,
					"notes",
					{ op: "search", query: "hello", offset: searched.length + 10 },
					context,
				),
			),
			`Offset ${searched.length + 10} is at or past the end (${searched.length} chars); no more entries. Restart with offset 0.`,
		);

		const textLen = "[user] alpha beta".length;
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "text-entry", offset: textLen },
					context,
				),
			),
			`Offset ${textLen} is past the end of history entry "text-entry" (${textLen} chars). Restart with offset 0.`,
		);
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "text-entry", offset: textLen + 5 },
					context,
				),
			),
			`Offset ${textLen + 5} is past the end of history entry "text-entry" (${textLen} chars). Restart with offset 0.`,
		);
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "text-entry", imageOffset: 1 },
					context,
				),
			),
			'Image offset 1 is past the end of history entry "text-entry" (0 images). Restart with offset 0.',
		);

		const mixedLen = "[user] with pic\n[1 image: image/png]".length;
		assert.equal(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: "mixed-entry", offset: mixedLen, imageOffset: 1 },
					context,
				),
			),
			`Offset ${mixedLen} is past the end of history entry "mixed-entry" (${mixedLen} chars). Restart with offset 0 and imageOffset 0.`,
		);
		const remainingImage = await run(
			tools,
			"history",
			{ op: "read", id: "mixed-entry", offset: mixedLen, imageOffset: 0 },
			context,
		);
		assert.equal(remainingImage.content.length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("notes, history, and new_context tool schemas disallow unknown extra properties", async () => {
	const { toolDefinitions } = await setup();
	const byName = new Map(toolDefinitions.map((tool) => [tool.name, tool]));
	const cases = [
		{
			name: "notes",
			valid: { op: "list" },
			invalid: { op: "list", unknownExtra: true },
		},
		{
			name: "history",
			valid: { op: "search", query: "needle" },
			invalid: { op: "search", query: "needle", unknownExtra: 1 },
		},
		{
			name: "new_context",
			valid: { handoff: "continue" },
			invalid: { handoff: "continue", unknownExtra: "nope" },
		},
		{
			name: "get_context_remaining",
			valid: {},
			invalid: { unknownExtra: true },
		},
	] as const;
	for (const { name, valid, invalid } of cases) {
		const schema = requireValue(byName.get(name)?.parameters, `${name} schema`);
		assert.equal(record(schema).additionalProperties, false, `${name} additionalProperties`);
		assert.equal(Check(schema, valid), true, `${name} accepts valid input`);
		assert.equal(Check(schema, invalid), false, `${name} rejects extra properties`);
	}
});

await test("all-session history discovers project agent-runs children, excludes other projects, and works from child sessions", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-agent-runs-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "proj");
		const otherCwd = join(root, "work", "other");
		const worktreeCwd = join(root, "worktrees", "proj", "feat");
		const projectDirName = `--${projectCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
		const otherDirName = `--${otherCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
		const projectDir = join(sessionsRoot, projectDirName);
		const otherDir = join(sessionsRoot, otherDirName);
		const agentRunsDir = join(sessionsRoot, "agent-runs");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(otherDir, { recursive: true });

		const writeSession = (
			file: string,
			session: {
				readonly id: string;
				readonly cwd: string;
				readonly parentSession?: string;
			},
			entry: { readonly id: string; readonly content: string; readonly timestamp: string },
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						id: session.id,
						timestamp: entry.timestamp,
						cwd: session.cwd,
						...(session.parentSession === undefined
							? {}
							: { parentSession: session.parentSession }),
					}),
					JSON.stringify({
						type: "message",
						id: entry.id,
						parentId: null,
						timestamp: entry.timestamp,
						message: { role: "user", content: entry.content },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const mainAFile = join(projectDir, "2026-01-01T00-00-00-000Z_main-a.jsonl");
		const mainBFile = join(projectDir, "2026-01-02T00-00-00-000Z_main-b.jsonl");
		const foreignInProjectDir = join(projectDir, "2026-01-03T00-00-00-000Z_foreign-main.jsonl");
		const otherProjectMain = join(otherDir, "2026-01-04T00-00-00-000Z_other-main.jsonl");
		const forkedChildFile = join(
			agentRunsDir,
			"main-a",
			"run-fork",
			"2026-01-05T00-00-00-000Z_child-fork.jsonl",
		);
		const freshChildFile = join(
			agentRunsDir,
			"main-b",
			"run-fresh",
			"2026-01-06T00-00-00-000Z_child-fresh.jsonl",
		);
		const foreignChildFile = join(
			agentRunsDir,
			"foreign-main",
			"run-foreign",
			"2026-01-07T00-00-00-000Z_child-foreign.jsonl",
		);
		const otherProjectChildFile = join(
			agentRunsDir,
			"other-main",
			"run-other",
			"2026-01-08T00-00-00-000Z_child-other.jsonl",
		);

		writeSession(
			mainAFile,
			{ id: "main-a", cwd: projectCwd },
			{ id: "e-main-a", content: "RUN_NEEDLE main a", timestamp: "2026-01-01T00:00:00Z" },
			1_000,
		);
		writeSession(
			mainBFile,
			{ id: "main-b", cwd: projectCwd },
			{
				id: "e-main-b",
				content: "RUN_NEEDLE sibling main",
				timestamp: "2026-01-02T00:00:00Z",
			},
			2_000,
		);
		writeSession(
			foreignInProjectDir,
			{ id: "foreign-main", cwd: otherCwd },
			{
				id: "e-foreign-main",
				content: "RUN_NEEDLE foreign main",
				timestamp: "2026-01-03T00:00:00Z",
			},
			3_000,
		);
		writeSession(
			otherProjectMain,
			{ id: "other-main", cwd: otherCwd },
			{
				id: "e-other-main",
				content: "RUN_NEEDLE other project",
				timestamp: "2026-01-04T00:00:00Z",
			},
			4_000,
		);
		// Forked child running in a worktree cwd, inheriting project via native SessionHeader.parentSession.
		writeSession(
			forkedChildFile,
			{ id: "child-fork", cwd: worktreeCwd, parentSession: mainAFile },
			{
				id: "e-child-fork",
				content: "RUN_NEEDLE forked child",
				timestamp: "2026-01-05T00:00:00Z",
			},
			5_000,
		);
		// Fresh pi-subagents child (no parentSession) in a worktree cwd, owned by sibling main-b.
		writeSession(
			freshChildFile,
			{ id: "child-fresh", cwd: worktreeCwd },
			{
				id: "e-child-fresh",
				content: "RUN_NEEDLE fresh child",
				timestamp: "2026-01-06T00:00:00Z",
			},
			6_000,
		);
		// Foreign child whose own cwd happens to match projectCwd must stay excluded.
		writeSession(
			foreignChildFile,
			{ id: "child-foreign", cwd: projectCwd, parentSession: foreignInProjectDir },
			{
				id: "e-child-foreign",
				content: "RUN_NEEDLE foreign child",
				timestamp: "2026-01-07T00:00:00Z",
			},
			7_000,
		);
		// Child belonging to a different project's main session must stay excluded.
		writeSession(
			otherProjectChildFile,
			{ id: "child-other", cwd: projectCwd, parentSession: otherProjectMain },
			{
				id: "e-child-other",
				content: "RUN_NEEDLE other child",
				timestamp: "2026-01-08T00:00:00Z",
			},
			8_000,
		);

		const { tools, context: base } = await setup();
		const contextFor = (options: {
			readonly cwd: string;
			readonly sessionDir: string;
			readonly sessionFile: string;
			readonly header: {
				readonly id: string;
				readonly cwd: string;
				readonly parentSession?: string;
			};
		}): TestContext => ({
			...base,
			cwd: options.cwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					timestamp: "2026-01-01T00:00:00Z",
					...options.header,
				}),
				getSessionId: () => options.header.id,
				getSessionDir: () => options.sessionDir,
				getSessionFile: () => options.sessionFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		});

		const mainContext = contextFor({
			cwd: projectCwd,
			sessionDir: projectDir,
			sessionFile: mainAFile,
			header: { id: "main-a", cwd: projectCwd },
		});
		const mainSearch = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "RUN_NEEDLE", all: true, limit: 20 },
				mainContext,
			),
		);
		const mainExpectedSibling = archivedId("e-main-b", "2026-01-02T00-00-00-000Z_main-b.jsonl");
		const expectedForkChild = archivedId(
			"e-child-fork",
			"agent-runs/main-a/run-fork/2026-01-05T00-00-00-000Z_child-fork.jsonl",
		);
		const expectedFreshChild = archivedId(
			"e-child-fresh",
			"agent-runs/main-b/run-fresh/2026-01-06T00-00-00-000Z_child-fresh.jsonl",
		);
		assert.ok(mainSearch.includes(`[window initial] [${mainExpectedSibling}]`), mainSearch);
		assert.ok(
			mainSearch.includes(`[subagent] [window initial] [${expectedForkChild}]`),
			mainSearch,
		);
		assert.ok(
			mainSearch.includes(`[subagent] [window initial] [${expectedFreshChild}]`),
			mainSearch,
		);
		assert.doesNotMatch(mainSearch, /foreign (main|child)|other (project|child)/);

		const readForkChild = toolText(
			await run(tools, "history", { op: "read", id: expectedForkChild }, mainContext),
		);
		assert.match(readForkChild, /\[subagent\] \[window initial\].*RUN_NEEDLE forked child$/);
		const readFreshChild = toolText(
			await run(tools, "history", { op: "read", id: expectedFreshChild }, mainContext),
		);
		assert.match(readFreshChild, /\[subagent\] \[window initial\].*RUN_NEEDLE fresh child$/);
		await assert.rejects(
			run(
				tools,
				"history",
				{
					op: "read",
					id: archivedId(
						"e-child-other",
						"agent-runs/other-main/run-other/2026-01-08T00-00-00-000Z_child-other.jsonl",
					),
				},
				mainContext,
			),
			/No history entry/,
		);
		await assert.rejects(
			run(
				tools,
				"history",
				{
					op: "read",
					id: archivedId(
						"e-child-foreign",
						"agent-runs/foreign-main/run-foreign/2026-01-07T00-00-00-000Z_child-foreign.jsonl",
					),
				},
				mainContext,
			),
			/No history entry/,
		);

		// `pi --session <file>` defaults to the worktree sessions directory even for a child journal.
		const sessionManager = SessionManager.open(forkedChildFile);
		assert.equal(
			sessionManager.getSessionDir(),
			SessionManager.create(worktreeCwd).getSessionDir(),
		);
		assert.notEqual(sessionManager.getSessionDir(), join(agentRunsDir, "main-a", "run-fork"));
		assert.equal(sessionManager.getSessionFile(), forkedChildFile);
		const forkedChildContext = { ...base, cwd: worktreeCwd, sessionManager };
		const childSearch = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "RUN_NEEDLE", all: true, limit: 20 },
				forkedChildContext,
			),
		);
		assert.ok(childSearch.includes(`[${mainExpectedSibling}]`), childSearch);
		assert.ok(childSearch.includes(`[${expectedFreshChild}]`), childSearch);
		assert.doesNotMatch(childSearch, /foreign (main|child)|other (project|child)/);
		assert.match(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: mainExpectedSibling },
					forkedChildContext,
				),
			),
			/RUN_NEEDLE sibling main$/,
		);

		// A fresh child session without parentSession resolves its project dir and sibling agent runs.
		const freshChildInProjFile = join(
			agentRunsDir,
			"main-b",
			"run-fresh-proj",
			"2026-01-06T12-00-00-000Z_child-fresh-proj.jsonl",
		);
		writeSession(
			freshChildInProjFile,
			{ id: "child-fresh-proj", cwd: projectCwd },
			{
				id: "e-child-fresh-proj",
				content: "RUN_NEEDLE fresh child in proj",
				timestamp: "2026-01-06T12:00:00Z",
			},
			6_500,
		);
		const freshChildContext = contextFor({
			cwd: projectCwd,
			sessionDir: join(agentRunsDir, "main-b", "run-fresh-proj"),
			sessionFile: freshChildInProjFile,
			header: { id: "child-fresh-proj", cwd: projectCwd },
		});
		const freshChildSearch = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "RUN_NEEDLE", all: true, limit: 20 },
				freshChildContext,
			),
		);
		assert.ok(freshChildSearch.includes(`[${mainExpectedSibling}]`), freshChildSearch);
		assert.ok(freshChildSearch.includes(`[${expectedForkChild}]`), freshChildSearch);
		assert.doesNotMatch(freshChildSearch, /foreign (main|child)|other (project|child)/);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

await test("all-session history anchors project scope on immutable session header cwd after change_dir", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-header-cwd-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "proj");
		const subdirCwd = join(projectCwd, "subdir");
		const projectDir = join(sessionsRoot, "--work-proj--");
		const agentRunsDir = join(sessionsRoot, "agent-runs");
		mkdirSync(projectDir, { recursive: true });

		const siblingFile = join(projectDir, "2026-01-01T00-00-00-000Z_main-1.jsonl");
		const subdirFile = join(projectDir, "2026-01-02T00-00-00-000Z_subdir-session.jsonl");
		const childFile = join(
			agentRunsDir,
			"main-1",
			"run-1",
			"2026-01-03T00-00-00-000Z_child-1.jsonl",
		);
		mkdirSync(join(childFile, ".."), { recursive: true });
		writeFileSync(
			siblingFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "main-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "sib-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE project sibling" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			subdirFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "subdir-1", cwd: subdirCwd }),
				JSON.stringify({
					type: "message",
					id: "sub-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE subdir session" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			childFile,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-1",
					cwd: subdirCwd,
					parentSession: siblingFile,
				}),
				JSON.stringify({
					type: "message",
					id: "ch-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE child run" },
				}),
			].join("\n") + "\n",
		);
		// Also verify dangling and cyclic parentSession headers fail safely without crashing.
		writeFileSync(
			join(projectDir, "2026-01-04T00-00-00-000Z_dangling.jsonl"),
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "dangling",
					cwd: projectCwd,
					parentSession: join(projectDir, "deleted-parent.jsonl"),
				}),
				JSON.stringify({
					type: "message",
					id: "dang-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE dangling parent" },
				}),
			].join("\n") + "\n",
		);
		const cycleA = join(projectDir, "2026-01-05T00-00-00-000Z_cycle-a.jsonl");
		const cycleB = join(projectDir, "2026-01-06T00-00-00-000Z_cycle-b.jsonl");
		writeFileSync(
			cycleA,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "cycle-a",
					cwd: projectCwd,
					parentSession: cycleB,
				}),
				JSON.stringify({
					type: "message",
					id: "cyc-a",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE cycle a" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			cycleB,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "cycle-b",
					cwd: projectCwd,
					parentSession: cycleA,
				}),
				JSON.stringify({
					type: "message",
					id: "cyc-b",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE cycle b" },
				}),
			].join("\n") + "\n",
		);

		const { tools, context: base } = await setup();
		const afterChangeDir: TestContext = {
			...base,
			cwd: subdirCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "current-main",
					timestamp: "2026-01-07T00:00:00Z",
					cwd: projectCwd,
				}),
				getSessionDir: () => projectDir,
				getSessionFile: () =>
					join(projectDir, "2026-01-07T00-00-00-000Z_current-main.jsonl"),
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "CWD_NEEDLE", all: true, limit: 20 },
				afterChangeDir,
			),
		);
		assert.match(hits, /CWD_NEEDLE project sibling/);
		assert.match(hits, /CWD_NEEDLE child run/);
		assert.match(hits, /CWD_NEEDLE dangling parent/);
		assert.doesNotMatch(hits, /CWD_NEEDLE subdir session/);
		assert.doesNotMatch(hits, /CWD_NEEDLE cycle [ab]/);

		// Without a session header, ephemeral sessions fall back to ctx.cwd.
		const ephemeral: TestContext = {
			...afterChangeDir,
			sessionManager: {
				...afterChangeDir.sessionManager,
				getHeader: () => null,
				getSessionFile: () => undefined,
			},
		};
		const ephemeralHits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "CWD_NEEDLE", all: true, limit: 20 },
				ephemeral,
			),
		);
		assert.match(ephemeralHits, /CWD_NEEDLE subdir session/);
		assert.doesNotMatch(ephemeralHits, /CWD_NEEDLE project sibling/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("agent-runs fallback cwd discovery selects the newest matching sibling project directory", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-sibling-fallback-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "shared-proj");
		const staleDir = join(sessionsRoot, "00-stale-copy");
		const activeDir = join(sessionsRoot, "zz-active-project");
		const childDir = join(sessionsRoot, "agent-runs", "deleted-owner-uuid", "run-1");
		mkdirSync(staleDir, { recursive: true });
		mkdirSync(activeDir, { recursive: true });
		mkdirSync(childDir, { recursive: true });

		const staleFile = join(staleDir, "2026-01-01T00-00-00-000Z_stale.jsonl");
		const activeFile = join(activeDir, "2026-01-02T00-00-00-000Z_active.jsonl");
		const childFile = join(childDir, "2026-01-03T00-00-00-000Z_child.jsonl");
		writeFileSync(
			staleFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "stale-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "st-1",
					parentId: null,
					message: { role: "user", content: "FALLBACK_DIR_NEEDLE stale copy" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			activeFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "active-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "ac-1",
					parentId: null,
					message: { role: "user", content: "FALLBACK_DIR_NEEDLE newest active" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			childFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "child-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "ch-1",
					parentId: null,
					message: { role: "user", content: "FALLBACK_DIR_NEEDLE child entry" },
				}),
			].join("\n") + "\n",
		);
		utimesSync(staleFile, 1_700_000_000, 1_700_000_000);
		utimesSync(activeFile, 1_700_000_100, 1_700_000_100);
		utimesSync(childFile, 1_700_000_200, 1_700_000_200);

		const { tools, context: base } = await setup();
		const childCtx: TestContext = {
			...base,
			cwd: projectCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "child-1",
					timestamp: "2026-01-03T00:00:00Z",
					cwd: projectCwd,
				}),
				getSessionDir: () => childDir,
				getSessionFile: () => childFile,
				getSessionId: () => "child-1",
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "FALLBACK_DIR_NEEDLE", all: true, limit: 20 },
				childCtx,
			),
		);
		assert.match(hits, /FALLBACK_DIR_NEEDLE newest active/);
		assert.match(hits, /FALLBACK_DIR_NEEDLE child entry/);
		assert.doesNotMatch(hits, /FALLBACK_DIR_NEEDLE stale copy/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("all-session history walks parentSession chains across canonical checkouts and worktrees without scanning unrelated transcripts", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-worktree-forks-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const encodeDir = (cwd: string) =>
			join(sessionsRoot, `--${cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`);
		const canonicalCwd = join(root, "Users", "dev", "Projects", "AI", "pi-ecosystem", "proj");
		const wtACwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "feat-a");
		const wtBCwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "feat-b");
		const otherCwd = join(root, "Users", "dev", "Projects", "AI", "pi-ecosystem", "unrelated");
		const otherWtCwd = join(
			root,
			"Users",
			"dev",
			"Projects",
			"worktrees",
			"unrelated",
			"feat-u",
		);

		const canonicalDir = encodeDir(canonicalCwd);
		const wtADir = encodeDir(wtACwd);
		const wtBDir = encodeDir(wtBCwd);
		const otherDir = encodeDir(otherCwd);
		const otherWtDir = encodeDir(otherWtCwd);
		const agentRunsDir = join(sessionsRoot, "agent-runs");

		const writeJournal = (
			file: string,
			header: { readonly id: string; readonly cwd: string; readonly parentSession?: string },
			entry: { readonly id: string; readonly text: string; readonly padBytes?: number },
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			const padding = entry.padBytes === undefined ? "" : `${"x".repeat(entry.padBytes)}\n`;
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						timestamp: "2026-02-01T00:00:00Z",
						...header,
					}),
					...(padding === ""
						? []
						: [
								JSON.stringify({
									type: "message",
									id: `${entry.id}-pad`,
									parentId: null,
									message: { role: "assistant", content: padding },
								}),
							]),
					JSON.stringify({
						type: "message",
						id: entry.id,
						parentId: null,
						timestamp: "2026-02-01T00:00:00Z",
						message: { role: "user", content: entry.text },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const main1File = join(canonicalDir, "2026-02-01T00-00-00-000Z_main-1.jsonl");
		const main2File = join(canonicalDir, "2026-02-02T00-00-00-000Z_main-2.jsonl");
		const foreignInCanonical = join(
			canonicalDir,
			"2026-02-02T12-00-00-000Z_foreign-in-canonical.jsonl",
		);
		const forkAFile = join(wtADir, "2026-02-03T00-00-00-000Z_fork-wt-a.jsonl");
		const forkBFile = join(wtBDir, "2026-02-04T00-00-00-000Z_fork-wt-b.jsonl");
		const forkOfForeignFile = join(wtADir, "2026-02-04T12-00-00-000Z_fork-foreign.jsonl");
		const wtAChildFile = join(
			agentRunsDir,
			"fork-wt-a",
			"run-1",
			"2026-02-05T00-00-00-000Z_wt-a-child.jsonl",
		);
		const otherMainFile = join(otherDir, "2026-02-06T00-00-00-000Z_other-main.jsonl");
		const otherForkFile = join(otherWtDir, "2026-02-07T00-00-00-000Z_other-fork.jsonl");

		writeJournal(
			main1File,
			{ id: "main-1", cwd: canonicalCwd },
			{ id: "e-main-1", text: "WORKTREE_LINEAGE_NEEDLE canonical main 1" },
			1_000,
		);
		writeJournal(
			main2File,
			{ id: "main-2", cwd: canonicalCwd },
			{ id: "e-main-2", text: "WORKTREE_LINEAGE_NEEDLE canonical main 2" },
			2_000,
		);
		writeJournal(
			foreignInCanonical,
			{ id: "foreign-in-canonical", cwd: otherCwd },
			{ id: "e-foreign-canon", text: "WORKTREE_LINEAGE_NEEDLE foreign in canonical" },
			2_500,
		);
		writeJournal(
			forkAFile,
			{ id: "fork-wt-a", cwd: wtACwd, parentSession: main1File },
			{ id: "e-fork-a", text: "WORKTREE_LINEAGE_NEEDLE worktree fork a" },
			3_000,
		);
		writeJournal(
			forkBFile,
			{ id: "fork-wt-b", cwd: wtBCwd, parentSession: forkAFile },
			{ id: "e-fork-b", text: "WORKTREE_LINEAGE_NEEDLE worktree grandchild b" },
			4_000,
		);
		writeJournal(
			forkOfForeignFile,
			{ id: "fork-foreign", cwd: wtACwd, parentSession: foreignInCanonical },
			{ id: "e-fork-foreign", text: "WORKTREE_LINEAGE_NEEDLE fork of foreign" },
			4_500,
		);
		writeJournal(
			wtAChildFile,
			{ id: "wt-a-child", cwd: wtACwd },
			{ id: "e-wt-a-child", text: "WORKTREE_LINEAGE_NEEDLE fresh subagent of fork a" },
			5_000,
		);
		// Unrelated project journals pad past the 4 KiB header window so any full-transcript read is observable.
		writeJournal(
			otherMainFile,
			{ id: "other-main", cwd: otherCwd },
			{
				id: "e-other-main",
				text: "WORKTREE_LINEAGE_NEEDLE unrelated main",
				padBytes: 64 * 1024,
			},
			6_000,
		);
		writeJournal(
			otherForkFile,
			{ id: "other-fork", cwd: otherWtCwd, parentSession: otherMainFile },
			{
				id: "e-other-fork",
				text: "WORKTREE_LINEAGE_NEEDLE unrelated fork",
				padBytes: 64 * 1024,
			},
			7_000,
		);

		const { tools, context: base } = await setup();
		const makeContext = (options: {
			readonly cwd: string;
			readonly sessionDir: string;
			readonly sessionFile: string;
			readonly id: string;
			readonly parentSession?: string;
		}): TestContext => ({
			...base,
			cwd: options.cwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: options.id,
					timestamp: "2026-02-01T00:00:00Z",
					cwd: options.cwd,
					...(options.parentSession === undefined
						? {}
						: { parentSession: options.parentSession }),
				}),
				getSessionId: () => options.id,
				getSessionDir: () => options.sessionDir,
				getSessionFile: () => options.sessionFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		});

		// Spy on FileHandle.createReadStream() to prove unrelated project transcripts are never streamed by sessionLines
		// (readSessionHeader only performs bounded 4 KiB positioned handle.read() probes on fork candidates).
		const openedBySessionLines: string[] = [];
		const realOpen = fsPromises.open.bind(fsPromises);
		const openSpy = mock.method(
			fsPromises,
			"open",
			async (...args: Parameters<typeof fsPromises.open>) => {
				const openedPath = String(args[0]);
				const handle = await realOpen(...args);
				const realCreateReadStream = handle.createReadStream.bind(handle);
				mock.method(
					handle,
					"createReadStream",
					(...streamArgs: Parameters<typeof handle.createReadStream>) => {
						openedBySessionLines.push(openedPath);
						return realCreateReadStream(...streamArgs);
					},
				);
				return handle;
			},
		);
		syncBuiltinESMExports();
		try {
			const fromMain1 = makeContext({
				cwd: canonicalCwd,
				sessionDir: canonicalDir,
				sessionFile: main1File,
				id: "main-1",
			});
			const main1Hits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromMain1,
				),
			);
			assert.match(main1Hits, /canonical main 1/u);
			assert.match(main1Hits, /canonical main 2/u);
			assert.match(main1Hits, /worktree fork a/u);
			assert.match(main1Hits, /worktree grandchild b/u);
			assert.match(main1Hits, /fresh subagent of fork a/u);
			assert.doesNotMatch(
				main1Hits,
				/foreign in canonical|fork of foreign|unrelated (main|fork)/u,
			);
			assert.equal(
				openedBySessionLines.some(
					(path) => path === otherMainFile || path === otherForkFile,
				),
				false,
				"unrelated projects' transcripts must never be opened for archive line scanning",
			);

			// Sibling canonical session main-2 also discovers descendant worktree forks of main-1.
			const fromMain2 = makeContext({
				cwd: canonicalCwd,
				sessionDir: canonicalDir,
				sessionFile: main2File,
				id: "main-2",
			});
			const main2Hits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromMain2,
				),
			);
			assert.match(main2Hits, /worktree grandchild b/u);
			assert.match(main2Hits, /fresh subagent of fork a/u);

			// Grandchild worktree fork walks parentSession across sibling --...-- dirs back to canonical sessions.
			const fromForkB = makeContext({
				cwd: wtBCwd,
				sessionDir: wtBDir,
				sessionFile: forkBFile,
				id: "fork-wt-b",
				parentSession: forkAFile,
			});
			const forkBHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromForkB,
				),
			);
			assert.match(forkBHits, /canonical main 1/u);
			assert.match(forkBHits, /canonical main 2/u);
			assert.match(forkBHits, /worktree fork a/u);
			assert.match(forkBHits, /fresh subagent of fork a/u);
			assert.doesNotMatch(
				forkBHits,
				/foreign in canonical|fork of foreign|unrelated (main|fork)/u,
			);

			// Entry IDs printed in canonical search can be read from worktree fork and vice versa.
			const forkBRef = requireValue(/\[(e-fork-b@[^\]]+)\]/u.exec(main1Hits)?.[1]);
			const main2Ref = requireValue(/\[(e-main-2@[^\]]+)\]/u.exec(forkBHits)?.[1]);
			const childRef = requireValue(/\[(e-wt-a-child@[^\]]+)\]/u.exec(main1Hits)?.[1]);
			assert.match(
				toolText(await run(tools, "history", { op: "read", id: forkBRef }, fromMain1)),
				/worktree grandchild b$/u,
			);
			assert.match(
				toolText(await run(tools, "history", { op: "read", id: main2Ref }, fromForkB)),
				/canonical main 2$/u,
			);
			assert.match(
				toolText(await run(tools, "history", { op: "read", id: childRef }, fromMain1)),
				/fresh subagent of fork a$/u,
			);

			// Fresh subagent of worktree fork-wt-a resolves back to canonical + worktree family.
			const fromWtAChild = makeContext({
				cwd: wtACwd,
				sessionDir: join(agentRunsDir, "fork-wt-a", "run-1"),
				sessionFile: wtAChildFile,
				id: "wt-a-child",
			});
			const childHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromWtAChild,
				),
			);
			assert.match(childHits, /canonical main 1/u);
			assert.match(childHits, /canonical main 2/u);
			assert.match(childHits, /worktree grandchild b/u);
			assert.doesNotMatch(childHits, /unrelated (main|fork)/u);
		} finally {
			openSpy.mock.restore();
			syncBuiltinESMExports();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("all-session history tags [subagent] only for genuine agent-runs and nested subagent journals, never sibling worktree main sessions", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-subagent-provenance-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const canonicalCwd = join(root, "Users", "dev", "Projects", "AI", "pi-ecosystem", "proj");
		const wtCwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "feat");
		const canonicalDir = join(
			sessionsRoot,
			`--${canonicalCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`,
		);
		const wtDir = join(
			sessionsRoot,
			`--${wtCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`,
		);
		const agentRunsDir = join(sessionsRoot, "agent-runs");

		const writeJournal = (
			file: string,
			header: { readonly id: string; readonly cwd: string; readonly parentSession?: string },
			entryId: string,
			text: string,
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						timestamp: "2026-02-10T00:00:00Z",
						...header,
					}),
					JSON.stringify({
						type: "message",
						id: entryId,
						parentId: null,
						timestamp: "2026-02-10T00:00:00Z",
						message: { role: "user", content: text },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const canonicalFile = join(canonicalDir, "2026-02-10T00-00-00-000Z_canon.jsonl");
		const worktreeMainFile = join(wtDir, "2026-02-10T01-00-00-000Z_wt-main.jsonl");
		const agentRunChildFile = join(
			agentRunsDir,
			"canon",
			"run-1",
			"2026-02-10T02-00-00-000Z_agent-child.jsonl",
		);
		const nestedInWtFile = join(
			wtDir,
			"subagents",
			"2026-02-10T03-00-00-000Z_nested-subagent.jsonl",
		);

		writeJournal(
			canonicalFile,
			{ id: "canon", cwd: canonicalCwd },
			"e-canon",
			"PROVENANCE_NEEDLE canonical main",
			1_000,
		);
		writeJournal(
			worktreeMainFile,
			{ id: "wt-main", cwd: wtCwd, parentSession: canonicalFile },
			"e-wt-main",
			"PROVENANCE_NEEDLE worktree main",
			2_000,
		);
		writeJournal(
			agentRunChildFile,
			{ id: "agent-child", cwd: wtCwd, parentSession: canonicalFile },
			"e-agent-child",
			"PROVENANCE_NEEDLE agent-runs child",
			3_000,
		);
		writeJournal(
			nestedInWtFile,
			{ id: "nested-subagent", cwd: wtCwd, parentSession: worktreeMainFile },
			"e-nested-sub",
			"PROVENANCE_NEEDLE nested subagent",
			4_000,
		);

		const { tools, context: base } = await setup();
		const canonicalContext: TestContext = {
			...base,
			cwd: canonicalCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "canon",
					timestamp: "2026-02-10T00:00:00Z",
					cwd: canonicalCwd,
				}),
				getSessionId: () => "canon",
				getSessionDir: () => canonicalDir,
				getSessionFile: () => canonicalFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};

		const searchText = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "PROVENANCE_NEEDLE", all: true, limit: 10 },
				canonicalContext,
			),
		);
		const lines = searchText.split("\n");
		const lineFor = (entryPrefix: string) =>
			requireValue(
				lines.find((line) => line.includes(`[${entryPrefix}@`)),
				entryPrefix,
			);

		// Worktree main session lives in a sibling directory (source contains path.sep) and MUST NOT be tagged [subagent].
		assert.doesNotMatch(lineFor("e-canon"), /\[subagent\]/u);
		assert.doesNotMatch(lineFor("e-wt-main"), /\[subagent\]/u);
		// Genuine agent-runs and nested subagent journals MUST be tagged [subagent].
		assert.match(lineFor("e-agent-child"), /\[subagent\]/u);
		assert.match(lineFor("e-nested-sub"), /\[subagent\]/u);

		const wtMainId = requireValue(/\[(e-wt-main@[^\]]+)\]/u.exec(searchText)?.[1]);
		const agentChildId = requireValue(/\[(e-agent-child@[^\]]+)\]/u.exec(searchText)?.[1]);
		const nestedSubId = requireValue(/\[(e-nested-sub@[^\]]+)\]/u.exec(searchText)?.[1]);

		assert.doesNotMatch(
			toolText(await run(tools, "history", { op: "read", id: wtMainId }, canonicalContext)),
			/\[subagent\]/u,
		);
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: agentChildId }, canonicalContext),
			),
			/\[subagent\] \[window initial\]/u,
		);
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: nestedSubId }, canonicalContext),
			),
			/\[subagent\] \[window initial\]/u,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

type LoggedRgRun = { readonly cwd: string; readonly args: readonly string[] };

function writeRgRecorder(binDir: string): void {
	mkdirSync(binDir, { recursive: true });
	const rgPath = join(binDir, "rg");
	const script = [
		`#!${process.execPath}`,
		'const fs = require("node:fs");',
		'const path = require("node:path");',
		"const argv = process.argv.slice(2);",
		"if (process.env.POSTHORSE_RG_LOG) {",
		'  fs.appendFileSync(process.env.POSTHORSE_RG_LOG, JSON.stringify({ cwd: process.cwd(), args: argv }) + "\\n");',
		"}",
		"const needles = [];",
		'const sep = argv.indexOf("--");',
		"for (let i = 0; i < sep; i++) {",
		'  if (argv[i] === "--regexp" && typeof argv[i + 1] === "string") {',
		"    needles.push(argv[i + 1].toLowerCase());",
		"    i++;",
		"  }",
		"}",
		"const files = sep >= 0 ? argv.slice(sep + 1) : [];",
		"const matched = files.filter((rel) => {",
		"  try {",
		'    const text = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8").toLowerCase();',
		"    return needles.some((needle) => text.includes(needle));",
		"  } catch {",
		"    return false;",
		"  }",
		"});",
		"if (matched.length === 0) process.exit(1);",
		'process.stdout.write(matched.join("\\0"));',
	].join("\n");
	writeFileSync(rgPath, `${script}\n`);
	chmodSync(rgPath, 0o755);
}

function parseLoggedRgRuns(logFile: string): LoggedRgRun[] {
	if (!existsSync(logFile)) {
		return [];
	}
	return readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => {
			const parsed = record(JSON.parse(line));
			const rawArgs = Array.isArray(parsed.args) ? parsed.args : [];
			return {
				cwd: stringValue(parsed.cwd),
				args: rawArgs.filter((item): item is string => typeof item === "string"),
			};
		});
}

function writeSmallBoundedJournal(
	file: string,
	header: { readonly id: string; readonly cwd: string; readonly parentSession?: string },
	entryId: string,
	text: string,
	mtime: number,
): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(
		file,
		[
			JSON.stringify({
				type: "session",
				version: 3,
				timestamp: "2026-03-01T00:00:00Z",
				...header,
			}),
			JSON.stringify({
				type: "message",
				id: entryId,
				parentId: null,
				timestamp: "2026-03-01T00:00:00Z",
				message: { role: "user", content: text },
			}),
		].join("\n") + "\n",
	);
	utimesSync(file, new Date(mtime), new Date(mtime));
}

function writeBoundedHeaderFixture(root: string): {
	readonly canonicalCwd: string;
	readonly canonicalDir: string;
	readonly mainFile: string;
	readonly giantUnforkedSibling: string;
} {
	const sessionsRoot = join(root, "sessions");
	const encodeDir = (cwd: string) =>
		join(sessionsRoot, `--${cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`);
	const canonicalCwd = join(root, "Users", "dev", "Projects", "proj");
	const wtACwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "wt-a");
	const wtBCwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "wt-b");
	const unrelatedCwd = join(root, "Users", "dev", "Projects", "unrelated-giant");
	const canonicalDir = encodeDir(canonicalCwd);
	const wtADir = encodeDir(wtACwd);
	const wtBDir = encodeDir(wtBCwd);
	const unrelatedDir = encodeDir(unrelatedCwd);
	const agentRunsDir = join(sessionsRoot, "agent-runs");

	const mainFile = join(canonicalDir, "2026-03-01T00-00-00-000Z_main.jsonl");
	const forkAFile = join(wtADir, "2026-03-01T01-00-00-000Z_fork-a.jsonl");
	const grandchildBFile = join(wtBDir, "2026-03-01T02-00-00-000Z_grand-b.jsonl");
	const forkSubagentFile = join(
		agentRunsDir,
		"fork-a",
		"run-1",
		"2026-03-01T03-00-00-000Z_fork-sub.jsonl",
	);
	const giantUnforkedSibling = join(
		unrelatedDir,
		"2026-03-01T04-00-00-000Z_giant-unforked.jsonl",
	);

	writeSmallBoundedJournal(
		mainFile,
		{ id: "main", cwd: canonicalCwd },
		"e-main",
		"BOUNDED_HEADER_NEEDLE canonical main",
		1_000,
	);
	writeSmallBoundedJournal(
		forkAFile,
		{ id: "fork-a", cwd: wtACwd, parentSession: mainFile },
		"e-fork-a",
		"BOUNDED_HEADER_NEEDLE worktree fork a",
		2_000,
	);
	writeSmallBoundedJournal(
		grandchildBFile,
		{ id: "grand-b", cwd: wtBCwd, parentSession: forkAFile },
		"e-grand-b",
		"BOUNDED_HEADER_NEEDLE grandchild fork b",
		3_000,
	);
	writeSmallBoundedJournal(
		forkSubagentFile,
		{ id: "fork-sub", cwd: wtACwd },
		"e-fork-sub",
		"BOUNDED_HEADER_NEEDLE subagent of fork a",
		4_000,
	);

	// 6 MiB unforked sibling journal with no parentSession in its header ( only unforked body prose).
	mkdirSync(unrelatedDir, { recursive: true });
	const chunkLine =
		JSON.stringify({
			type: "message",
			id: "pad",
			parentId: null,
			message: {
				role: "assistant",
				content: `${"p".repeat(64 * 1024)} BOUNDED_HEADER_NEEDLE unforked sibling body`,
			},
		}) + "\n";
	writeFileSync(
		giantUnforkedSibling,
		JSON.stringify({
			type: "session",
			version: 3,
			id: "giant-unforked",
			timestamp: "2026-03-01T04:00:00Z",
			cwd: unrelatedCwd,
		}) +
			"\n" +
			chunkLine.repeat(96),
	);
	utimesSync(giantUnforkedSibling, new Date(5_000), new Date(5_000));
	assert.ok(statSync(giantUnforkedSibling).size > 6 * 1024 * 1024);

	return {
		canonicalCwd,
		canonicalDir,
		mainFile,
		giantUnforkedSibling: resolve(giantUnforkedSibling),
	};
}

await test("all-session history discovers cross-directory forks via stat-cached 4 KiB header reads without rg or full-scanning unforked multi-MB sibling journals", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-bounded-header-"));
	const savedEnv = {
		PATH: process.env.PATH,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		POSTHORSE_RG_LOG: process.env.POSTHORSE_RG_LOG,
	};
	try {
		const agentWithRg = join(root, "agent-with-rg");
		const agentWithoutRg = join(root, "agent-no-rg");
		const rgLog = join(root, "rg-calls.jsonl");
		mkdirSync(agentWithoutRg, { recursive: true });
		writeRgRecorder(join(agentWithRg, "bin"));
		const fixtureData = writeBoundedHeaderFixture(root);

		const { tools, context: base } = await setup();
		const mainContext: TestContext = {
			...base,
			cwd: fixtureData.canonicalCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "main",
					timestamp: "2026-03-01T00:00:00Z",
					cwd: fixtureData.canonicalCwd,
				}),
				getSessionId: () => "main",
				getSessionDir: () => fixtureData.canonicalDir,
				getSessionFile: () => fixtureData.mainFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};

		const fspOpenPaths: string[] = [];
		const readRequests: Array<{ readonly path: string; readonly length: number }> = [];
		const realFspOpen = fsPromises.open.bind(fsPromises);
		const fspOpenSpy = mock.method(
			fsPromises,
			"open",
			async (...args: Parameters<typeof fsPromises.open>) => {
				const openedPath = resolve(String(args[0]));
				fspOpenPaths.push(openedPath);
				const handle = await realFspOpen(...args);
				const realRead = handle.read.bind(handle);
				mock.method(handle, "read", (...readArgs: Parameters<typeof handle.read>) => {
					const length = readArgs.at(2);
					if (typeof length === "number") {
						readRequests.push({ path: openedPath, length });
					}
					return realRead(...readArgs);
				});
				return handle;
			},
		);
		syncBuiltinESMExports();
		try {
			const giantOpenCount = () =>
				fspOpenPaths.filter((path) => path === fixtureData.giantUnforkedSibling).length;
			const giantReadSizes = () =>
				readRequests
					.filter((entry) => entry.path === fixtureData.giantUnforkedSibling)
					.map((entry) => entry.length);

			process.env.PI_CODING_AGENT_DIR = agentWithRg;
			process.env.POSTHORSE_RG_LOG = rgLog;

			// Cold scan: reads <= 4 KiB per header (including the 6 MiB unforked sibling) and never runs rg on it.
			const coldHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "BOUNDED_HEADER_NEEDLE", all: true, limit: 20 },
					mainContext,
				),
			);
			assert.match(coldHits, /canonical main/u);
			assert.match(coldHits, /worktree fork a/u);
			assert.match(coldHits, /grandchild fork b/u);
			assert.match(coldHits, /subagent of fork a/u);
			assert.doesNotMatch(coldHits, /unforked sibling body/u);

			const rgRuns = parseLoggedRgRuns(rgLog);
			assert.equal(
				rgRuns.some((entry) => entry.args.some((arg) => arg.includes("parentSession"))),
				false,
				"rg must never prefilter sibling archives for parentSession",
			);
			assert.equal(
				rgRuns.some((entry) =>
					entry.args.some(
						(arg) => resolve(entry.cwd, arg) === fixtureData.giantUnforkedSibling,
					),
				),
				false,
				"rg must never scan unrelated unforked sibling session files",
			);
			assert.equal(
				giantOpenCount(),
				1,
				"cold header read opens unforked sibling once and sessionLines never reopens it",
			);
			assert.deepEqual(giantReadSizes(), [4096]);

			// Warm scan with unchanged (mtimeMs, size): 0 opens and 0 header reads.
			fspOpenPaths.length = 0;
			readRequests.length = 0;
			const warmHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "BOUNDED_HEADER_NEEDLE", all: true, limit: 20 },
					mainContext,
				),
			);
			assert.equal(warmHits, coldHits);
			assert.equal(
				giantOpenCount(),
				0,
				"stat-cached header read performs 0 opens on repeat calls",
			);
			assert.deepEqual(giantReadSizes(), []);

			// Without rg at all (and with invalidated mtime), discovery still finds all forks and reads <= 4 KiB.
			utimesSync(fixtureData.giantUnforkedSibling, new Date(9_000), new Date(9_000));
			process.env.PATH = "";
			process.env.PI_CODING_AGENT_DIR = agentWithoutRg;
			delete process.env.POSTHORSE_RG_LOG;
			fspOpenPaths.length = 0;
			readRequests.length = 0;
			const noRgHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "BOUNDED_HEADER_NEEDLE", all: true, limit: 20 },
					mainContext,
				),
			);
			assert.equal(noRgHits, coldHits);
			assert.equal(giantOpenCount(), 1);
			assert.deepEqual(giantReadSizes(), [4096]);
		} finally {
			fspOpenSpy.mock.restore();
			syncBuiltinESMExports();
		}
	} finally {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		rmSync(root, { recursive: true, force: true });
	}
});
