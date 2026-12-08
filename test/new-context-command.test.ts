import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import {
	SessionManager,
	type CompactOptions,
	type CompactionEntryDraft,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { EMPTY_HANDOFF, posthorseDetails } from "../src/contracts.ts";
import { loadFixture, requireValue } from "./harness.ts";

const sdk = "@earendil-works/pi-coding-agent";
const commandModule = new URL("../src/new-context-command.ts", import.meta.url);
const capabilityModule = `data:text/javascript,${encodeURIComponent(
	`export * from ${JSON.stringify(import.meta.resolve(sdk))}; export const supportsCompactBoundary = true;`,
)}`;
const hook = registerHooks({
	resolve(specifier, context, nextResolve) {
		return specifier === sdk && context.parentURL === commandModule.href
			? nextResolve(capabilityModule, context)
			: nextResolve(specifier, context);
	},
});
const { registerNewContextCommand } = await import("../src/new-context-command.ts").finally(() => {
	hook.deregister();
});

type CapturedCompact = CompactOptions & { boundary?: CompactionEntryDraft };
type CommandContext = Pick<
	ExtensionCommandContext,
	"hasUI" | "cwd" | "model" | "compact" | "isIdle" | "sessionManager"
> & {
	readonly ui: Pick<ExtensionCommandContext["ui"], "notify">;
};
const model = fauxProvider({ models: [{ id: "test", contextWindow: 100_000 }] }).getModel();

async function commandFixture(manager = SessionManager.inMemory()) {
	const { extension, runtime } = await loadFixture((pi) => {
		registerNewContextCommand(pi, {
			notes: () => undefined,
			toolTokens: () => 0,
			policy: () => ({
				getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
				getContextUsage: () => undefined,
				getSystemPrompt: () => "",
			}),
		});
	});
	const sent: { readonly message: unknown; readonly options: unknown }[] = [];
	const notices: { readonly message: string; readonly level: string | undefined }[] = [];
	const compactions: CapturedCompact[] = [];
	runtime.sendUserMessage = (message, options) => {
		sent.push({ message, options });
	};
	const command = requireValue(extension.commands.get("new-context"));
	const context: CommandContext = {
		hasUI: true,
		cwd: manager.getCwd(),
		sessionManager: manager,
		model,
		isIdle: () => true,
		compact: (options?: CapturedCompact) => {
			compactions.push(requireValue(options));
		},
		ui: { notify: (message, level) => notices.push({ message, level }) },
	};
	return {
		manager,
		sent,
		notices,
		compactions,
		run: async (args: string, overrides: Partial<CommandContext> = {}): Promise<void> => {
			await Reflect.apply(command.handler, undefined, [args, { ...context, ...overrides }]);
		},
	};
}

await test("busy and missing-model commands leave the context and follow-up untouched", async () => {
	const f = await commandFixture();
	f.manager.appendMessage({ role: "user", content: "Earlier request.", timestamp: 1 });
	const leaf = f.manager.getLeafId();
	await f.run(" do not send ", { isIdle: () => false });
	await f.run(" do not send ", { model: undefined });
	assert.deepEqual(f.notices, [
		{
			message: "Wait for the current turn to finish, then run /new-context.",
			level: "warning",
		},
		{ message: "Select a model before continuing with a message.", level: "error" },
	]);
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, []);
	assert.equal(f.manager.getLeafId(), leaf);
});

await test("a system-only projection is already fresh", async () => {
	const f = await commandFixture();
	f.manager.appendMessage({ role: "system", content: "Session instructions.", timestamp: 1 });
	await f.run("");
	await f.run("  Start working.  ");
	assert.deepEqual(f.notices, [
		{ message: "Context is already fresh.", level: "info" },
		{ message: "Context is already fresh; sending your message.", level: "info" },
	]);
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, [{ message: "Start working.", options: { deliverAs: "followUp" } }]);
});

await test("direct-boundary reset preserves note pointers and rejects overlap until completion", async () => {
	const f = await commandFixture();
	f.manager.appendMessage({ role: "user", content: "Save the task note.", timestamp: 1 });
	const call = fauxToolCall("notes", { op: "write", path: "task.md", content: "NOTE_BODY" });
	f.manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	f.manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "notes",
		content: [{ type: "text", text: "Wrote /project/.pi/notes/task.md" }],
		isError: false,
		timestamp: 3,
	});
	f.manager.appendCompaction("An ordinary /compact summary.", null, 100);
	const first = f.run("  keep working  ");
	const options = requireValue(f.compactions[0]);
	assert.equal(options.customInstructions, undefined);
	const boundary = requireValue(options.boundary);
	assert.equal(boundary.firstKeptEntryId, null);
	assert.deepEqual(boundary.details, posthorseDetails("explicit"));
	assert.ok(boundary.summary.startsWith(`${EMPTY_HANDOFF}\n\n`));
	assert.match(boundary.summary, /task\.md/);
	assert.doesNotMatch(boundary.summary, /NOTE_BODY|keep working|ordinary \/compact/);
	assert.deepEqual(f.sent, []);

	await f.run("reject this");
	assert.equal(f.compactions.length, 1);
	assert.deepEqual(f.notices, [
		{ message: "A context reset is already in progress.", level: "warning" },
	]);
	const id = f.manager.appendCompaction(
		boundary.summary,
		boundary.firstKeptEntryId,
		100,
		boundary.details,
	);
	requireValue(options.onComplete)({
		summary: boundary.summary,
		firstKeptEntryId: id,
		tokensBefore: 100,
	});
	await first;
	assert.deepEqual(f.sent, [{ message: "keep working", options: { deliverAs: "followUp" } }]);
	await f.run("");
	assert.equal(f.compactions.length, 1);
	assert.deepEqual(f.notices.at(-1), { message: "Context is already fresh.", level: "info" });
});

await test("direct-boundary reset replaces an automatic record and releases the guard after an error", async () => {
	const f = await commandFixture();
	f.manager.appendCompaction(
		"Automatic context rollover recovery record.",
		null,
		100,
		posthorseDetails("threshold"),
	);
	const first = f.run("do not send");
	requireValue(f.compactions[0]?.onError)(new Error("Compaction cancelled"));
	await first;
	assert.deepEqual(f.notices, [{ message: "Compaction cancelled", level: "error" }]);
	assert.deepEqual(f.sent, []);

	const retry = f.run("", { model: undefined });
	const next = requireValue(f.compactions[1]);
	assert.deepEqual(next.boundary, {
		summary: EMPTY_HANDOFF,
		firstKeptEntryId: null,
		details: posthorseDetails("explicit"),
	});
	requireValue(next.onComplete)({
		summary: EMPTY_HANDOFF,
		firstKeptEntryId: "new-boundary",
		tokensBefore: 100,
	});
	await retry;
	assert.deepEqual(f.sent, []);
});

await test("inert metadata between sentinel and compaction still counts as already fresh", async () => {
	const f = await commandFixture();
	f.manager.appendMessage({ role: "user", content: "Old message.", timestamp: 1 });
	const sentinel = f.manager.appendCustomEntry("posthorse-boundary", {});
	f.manager.appendCustomEntry("audit-log", { note: "inert metadata" });
	f.manager.appendCompaction(EMPTY_HANDOFF, sentinel, 100, posthorseDetails("explicit"));
	await f.run("continue cleanly");
	assert.deepEqual(f.compactions, []);
	assert.deepEqual(f.sent, [{ message: "continue cleanly", options: { deliverAs: "followUp" } }]);
});

await test("oversized follow-up is rejected against fresh capacity before resetting", async () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "Existing message.", timestamp: 1 });
	const { extension, runtime } = await loadFixture((pi) => {
		registerNewContextCommand(pi, {
			notes: () => undefined,
			toolTokens: () => 0,
			policy: () => ({
				getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
				getContextUsage: () => ({ tokens: 500, contextWindow: 30_000, percent: 1.7 }),
				getSystemPrompt: () => "",
			}),
		});
	});
	const notices: { readonly message: string; readonly level: string | undefined }[] = [];
	const compactions: CapturedCompact[] = [];
	const sent: unknown[] = [];
	runtime.sendUserMessage = (message) => sent.push(message);
	const command = requireValue(extension.commands.get("new-context"));
	const ctx: CommandContext = {
		hasUI: true,
		cwd: manager.getCwd(),
		sessionManager: manager,
		model: fauxProvider({ models: [{ id: "small", contextWindow: 30_000 }] }).getModel(),
		isIdle: () => true,
		compact: (options?: CapturedCompact) => compactions.push(requireValue(options)),
		ui: { notify: (message, level) => notices.push({ message, level }) },
	};
	await Reflect.apply(command.handler, undefined, ["x".repeat(60_000), ctx]);
	assert.deepEqual(compactions, []);
	assert.deepEqual(sent, []);
	assert.equal(notices.length, 1);
	const notice = requireValue(notices[0]);
	assert.equal(notice.level, "error");
	assert.match(notice.message, /Too little fresh context capacity/);
});

await test("oversized follow-up is rejected in an already-fresh window without sending or resetting", async () => {
	for (const { seedExplicit, followUpChars } of [
		{ seedExplicit: false, followUpChars: 60_000 },
		{ seedExplicit: true, followUpChars: 48_000 },
	]) {
		const manager = SessionManager.inMemory();
		if (seedExplicit) {
			manager.appendMessage({ role: "user", content: "Old.", timestamp: 1 });
			manager.appendCompaction(
				`${EMPTY_HANDOFF}\n\n${"n".repeat(4_000)}`,
				null,
				100,
				posthorseDetails("explicit"),
			);
		}
		const { extension, runtime } = await loadFixture((pi) => {
			registerNewContextCommand(pi, {
				notes: () => undefined,
				toolTokens: () => 0,
				policy: () => ({
					getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
					getContextUsage: () => ({ tokens: null, contextWindow: 30_000, percent: null }),
					getSystemPrompt: () => "",
				}),
			});
		});
		const notices: { readonly message: string; readonly level: string | undefined }[] = [];
		const compactions: CapturedCompact[] = [];
		const sent: unknown[] = [];
		runtime.sendUserMessage = (message) => sent.push(message);
		const command = requireValue(extension.commands.get("new-context"));
		const ctx: CommandContext = {
			hasUI: true,
			cwd: manager.getCwd(),
			sessionManager: manager,
			model: fauxProvider({ models: [{ id: "small", contextWindow: 30_000 }] }).getModel(),
			isIdle: () => true,
			compact: (options?: CapturedCompact) => compactions.push(requireValue(options)),
			ui: { notify: (message, level) => notices.push({ message, level }) },
		};
		await Reflect.apply(command.handler, undefined, ["x".repeat(followUpChars), ctx]);
		assert.deepEqual(compactions, []);
		assert.deepEqual(sent, []);
		assert.equal(notices.length, 1);
		const notice = requireValue(notices[0]);
		assert.equal(notice.level, "error");
		assert.match(notice.message, /Too little fresh context capacity/);
	}
});
