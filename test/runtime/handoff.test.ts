import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { createProjectionCache } from "../../src/epoch-cache.ts";
import { registerHandoff, type HandoffRuntime } from "../../src/handoff.ts";
import { resolveHandoffConfig } from "../../src/handoff-config.ts";
import {
	handoffPaths,
	readHandoffSnapshot,
	readSessionTelemetrySummary,
} from "../../src/handoff-store.ts";
import type { DigestModelCaller } from "../../src/handoff-writer.ts";
import { canonicalPath } from "../../src/note-scopes.ts";
import { createNotesStore } from "../../src/note-store.ts";
import { loadFixture, record, requireValue, stringValue } from "../harness.ts";

const request = "Build an offline Markdown report for the inventory project.";
const model = fauxProvider({ models: [{ id: "offline", contextWindow: 100_000 }] }).getModel();

function message(text: string) {
	const reply = fauxAssistantMessage(text);
	return {
		...reply,
		usage: {
			...reply.usage,
			input: 100,
			output: 8,
			totalTokens: 108,
			cost: { ...reply.usage.cost, total: 0.002 },
		},
	};
}

type ViewerFactory = (
	tui: { terminal: { rows: number }; requestRender: () => void },
	theme: {
		fg: (color: string, text: string) => string;
		bg: (color: string, text: string) => string;
		bold: (text: string) => string;
	},
	keys: ReturnType<typeof getKeybindings>,
	done: () => void,
) => Component;

async function fixture(
	t: TestContext,
	options: {
		readonly mode?: "shadow" | "active";
		readonly writer?: string;
		readonly callModel?: DigestModelCaller;
		readonly invalid?: boolean;
		readonly projectTrusted?: boolean;
	} = {},
) {
	const dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-runtime-"));
	t.after(() => dir.remove());
	const cwd = join(dir.path, "project");
	const agentDir = join(dir.path, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	if (options.invalid === true) {
		writeFileSync(join(agentDir, "posthorse.json"), "{bad");
	}
	const manager = Object.assign(SessionManager.inMemory(cwd), { getAgentDir: () => agentDir });
	const calls: Parameters<DigestModelCaller>[0][] = [];
	let registered: HandoffRuntime | undefined;
	const { extension, runtime } = await loadFixture((pi) => {
		registered = registerHandoff(pi, createNotesStore(pi), {
			projection: createProjectionCache(),
			env: {
				PI_POSTHORSE_HANDOFF: options.mode,
				PI_POSTHORSE_HANDOFF_WRITER: options.writer,
			},
			async callModel(args) {
				calls.push(args);
				return options.callModel === undefined
					? message(`Working digest ${calls.length}`)
					: options.callModel(args);
			},
		});
	});
	const handoff = requireValue<HandoffRuntime>(registered);
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
	const notices: { message: string; level: string | undefined }[] = [];
	const context = {
		cwd,
		model,
		sessionManager: manager,
		isProjectTrusted: () => options.projectTrusted ?? true,
		hasUI: true,
		mode: "rpc",
		ui: { notify: (text: string, level?: string) => notices.push({ message: text, level }) },
	};
	const command = requireValue(extension.commands.get("posthorse-handoff"));
	const sessionId = manager.getSessionId();
	const projectRoot = canonicalPath(join(cwd, ".pi", "notes"));
	const paths = handoffPaths(agentDir, projectRoot, sessionId);
	async function emit(type: string, aborted = false) {
		const handler = requireValue(extension.handlers.get(type)?.[0]);
		await handler({ type, aborted }, context);
	}
	await emit("session_start");
	return {
		manager,
		handoff,
		calls,
		notices,
		cwd,
		agentDir,
		paths,
		emit,
		latest: () => requireValue(notices.at(-1)),
		snapshot: () => requireValue(readHandoffSnapshot(agentDir, projectRoot, sessionId)),
		summary: () => readSessionTelemetrySummary(agentDir, sessionId),
		telemetry: () =>
			readFileSync(paths.telemetryPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => record(JSON.parse(line))),
		active(maxChars = 600): string | undefined {
			const digest: unknown = Reflect.apply(handoff.activeDigestForRollover, undefined, [
				context,
				manager.getBranch(),
				maxChars,
			]);
			assert.ok(digest === undefined || typeof digest === "string");
			return digest;
		},
		owner(content = request) {
			return manager.appendMessage({ role: "user", content, timestamp: Date.now() });
		},
		tool(name: "read" | "edit", path: string) {
			const call = fauxToolCall(name, { path });
			manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
			manager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: name,
				content: [{ type: "text", text: "Done" }],
				isError: false,
				timestamp: Date.now(),
			});
			manager.appendMessage(fauxAssistantMessage("Finished."));
		},
		async settle(aborted = false) {
			await emit("agent_settled", aborted);
			await handoff.flush();
		},
		complete: (prefix: string) => command.getArgumentCompletions?.(prefix),
		async run(args = "", view?: "print" | ((factory: ViewerFactory) => void)) {
			const ctx = { ...context, hasUI: view !== "print" };
			if (typeof view === "function") {
				ctx.mode = "tui";
				Object.assign(ctx, { ui: { ...context.ui, custom: view } });
			}
			await Reflect.apply(command.handler, undefined, [args, ctx]);
		},
	};
}

await test("off leaves the project and cache untouched and never runs the writer", async (t) => {
	const f = await fixture(t, { writer: "active-model" });
	f.owner();
	await f.settle();
	assert.equal(f.active(), undefined);
	assert.deepEqual(f.calls, []);
	assert.deepEqual(f.notices, []);
	assert.deepEqual(readdirSync(f.agentDir), []);
	assert.deepEqual(readdirSync(f.cwd), []);
	assert.equal(f.summary().runs, 0);
});

await test("only trusted project settings can opt in to a model writer", async (t) => {
	for (const projectTrusted of [false, true]) {
		const f = await fixture(t, { projectTrusted });
		const dir = join(f.cwd, ".pi");
		mkdirSync(dir);
		writeFileSync(
			join(dir, "posthorse.json"),
			JSON.stringify({
				handoff: { mode: "active", writer: "active-model" },
			}),
		);
		f.owner();
		await f.settle();
		assert.equal(f.calls.length, projectTrusted ? 1 : 0);
		assert.equal(f.summary().runs, projectTrusted ? 1 : 0);
		if (!projectTrusted) {
			assert.deepEqual(readdirSync(f.agentDir), []);
			assert.deepEqual(readdirSync(dir), ["posthorse.json"]);
		}
	}
});

await test("an unset session writer leaves the configured writer intact without a warning", (t) => {
	const dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-settings-"));
	t.after(() => dir.remove());
	const settings = resolveHandoffConfig({
		agentDir: dir.path,
		env: { PI_POSTHORSE_HANDOFF_WRITER: "active-model" },
		sessionOverride: { mode: "shadow", writer: undefined },
	});
	assert.equal(settings.config.mode, "shadow");
	assert.equal(settings.config.writer, "active-model");
	assert.deepEqual(settings.warnings, []);
});

await test("invalid JSON warns once across hooks and tree changes, then defaults to off", async (t) => {
	const f = await fixture(t, { invalid: true });
	f.owner();
	await f.settle();
	await f.emit("session_tree");
	assert.equal(f.active(), undefined);
	assert.equal(f.notices.length, 1);
	assert.equal(f.latest().level, "warning");
	assert.match(f.latest().message, /posthorse.json: invalid JSON/);
	await f.run("status");
	assert.match(f.latest().message, /off \(default\)/);
	assert.equal(existsSync(f.paths.telemetryPath), false);
	f.manager.newSession();
	await f.emit("session_start");
	assert.equal(f.latest().level, "warning");
	assert.equal(f.notices.length, 3);
});

await test("command completion, usage, toggles and mode overrides follow the session", async (t) => {
	const f = await fixture(t);
	assert.deepEqual(await f.complete("sh"), [
		{ value: "shadow", label: "shadow" },
		{ value: "show", label: "show" },
	]);
	assert.equal(await f.complete("wrong"), null);
	assert.equal((await f.complete(""))?.length, 7);
	await f.run("bad");
	assert.deepEqual(f.latest(), {
		level: "warning",
		message: "Usage: /posthorse-handoff [status|off|shadow|active|show|update|export [path]]",
	});
	for (const [args, expected] of [
		["", "shadow"],
		["", "off"],
		["active", "active"],
		["", "off"],
		["off", "off"],
		["shadow", "shadow"],
	] as const) {
		await f.run(args);
		assert.equal(f.latest().message.split("\n")[0], `Posthorse handoff: ${expected}`);
		assert.equal(f.latest().level, expected === "active" ? "warning" : "info");
	}
	await f.emit("session_tree");
	await f.run("status");
	assert.match(f.latest().message, /shadow \(session\).*deterministic.*high/s);
	f.manager.newSession();
	await f.emit("session_start");
	await f.run("status");
	assert.match(f.latest().message, /off \(default\)/);
	await f.run("active");
	await f.emit("session_shutdown");
	await f.emit("session_start");
	await f.run("status");
	assert.match(f.latest().message, /off \(default\)/);
});

await test("active mode and status warn only when the writer cannot generate a digest", async (t) => {
	for (const writer of ["deterministic", "active-model", "provider/model-id"]) {
		const f = await fixture(t, { writer });
		await f.run("active");
		await f.run("status");
		assert.equal(f.notices.length, 2);
		assert.match(f.latest().message, /active \(session\)/);
		for (const { message: notice, level } of f.notices) {
			if (writer === "deterministic") {
				assert.equal(level, "warning");
				assert.match(
					notice,
					/deterministic.*automatic rollovers.*working digest.*active-model.*provider\/model-id/i,
				);
			} else {
				assert.equal(level, "info");
				assert.doesNotMatch(notice, /deterministic|automatic rollovers/i);
			}
		}
	}
});

await test("show previews without writes, sends RPC a hint, and prints full Markdown without a UI", async (t) => {
	const f = await fixture(t);
	f.owner();
	await f.run("show");
	assert.equal(f.notices.length, 1);
	assert.match(f.latest().message, /Posthorse handoff.*export/s);
	const printed: string[] = [];
	t.mock.method(console, "info", (text: string) => printed.push(text));
	await f.run("show", "print");
	await f.run("status", "print");
	assert.ok(requireValue(printed[0]).includes(request));
	assert.match(requireValue(printed[1]), /off \(default\)/);
	assert.equal(f.notices.length, 1);
	assert.deepEqual(readdirSync(f.agentDir), []);
	assert.deepEqual(readdirSync(f.cwd), []);
});

await test("TUI viewer sanitizes, wraps, scrolls by keyboard and wheel, and closes on escape or q", async (t) => {
	const f = await fixture(t);
	f.owner(`\x1b[31mRed\x1b[0m\n${"界".repeat(120)}\n${"More lines\n".repeat(30)}`);
	let renders = 0;
	let closed = 0;
	let opened: Component | undefined;
	function open(factory: ViewerFactory): void {
		opened = factory(
			{
				terminal: { rows: 20 },
				requestRender() {
					renders++;
				},
			},
			{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
			getKeybindings(),
			() => {
				closed++;
			},
		);
	}
	await f.run("show", open);
	const viewer = requireValue(opened);
	const view = () => viewer.render(70).join("\n");
	assert.match(view(), /Posthorse handoff/);
	assert.match(view(), /↑\/↓ scroll · esc close · lines 1-10 of /);
	viewer.handleInput?.("\x1b[B");
	assert.match(view(), /lines 2-11 of/);
	viewer.handleInput?.("\x1b[A");
	viewer.handleInput?.("\x1b[6~");
	assert.match(view(), /lines 11-20 of/);
	viewer.handleInput?.("\x1b[5~");
	assert.equal(renders, 4);
	const wheel = (wheelDelta: number) =>
		viewer.handleMouse?.({
			type: "wheel",
			button: "none",
			wheelDelta,
			x: 0,
			y: 0,
			screenX: 0,
			screenY: 0,
			width: 70,
			height: 12,
			shift: false,
			alt: false,
			ctrl: false,
		});
	assert.equal(wheel(-3)?.handled, true);
	assert.equal(wheel(6)?.handled, true);
	assert.match(view(), /lines 7-16 of/);
	assert.match(view(), /Red/);
	assert.equal(view().includes("\x1b"), false);
	viewer.invalidate();
	assert.ok(viewer.render(21).every((line) => visibleWidth(line) <= 21));
	viewer.handleInput?.("\x1b");
	assert.equal(closed, 1);
	await f.run("show", open);
	requireValue(opened).handleInput?.("q");
	assert.equal(closed, 2);
	assert.deepEqual(f.notices, []);
});

await test("export validates paths, writes Markdown to notes, and records each write", async (t) => {
	const f = await fixture(t);
	f.owner();
	await f.run("export ../escape");
	assert.equal(f.notices.length, 1);
	assert.equal(f.latest().level, "warning");
	assert.match(f.latest().message, /Invalid note path/);
	assert.deepEqual(readdirSync(f.cwd), []);
	for (const [args, path] of [
		["export", "handoff.md"],
		["export reports/current work.md", "reports/current work.md"],
	] as const) {
		await f.run(args);
		assert.equal(f.latest().message, `Posthorse handoff exported to ${path}`);
		assert.ok(readFileSync(join(f.cwd, ".pi", "notes", path), "utf8").includes(request));
		const receipt = f.manager.getBranch().at(-1);
		assert.ok(receipt?.type === "custom");
		assert.equal(receipt.customType, "posthorse-note-touch");
		assert.ok(JSON.stringify(receipt.data).includes(path));
	}
	assert.equal(existsSync(f.paths.telemetryPath), false);
});

await test("the first export binds notes without stranding the existing active snapshot", async (t) => {
	const f = await fixture(t, { mode: "active", writer: "active-model" });
	f.owner();
	await f.settle();
	const before = requireValue(f.active());
	assert.match(before, /Working digest 1/);
	await f.run("export");
	assert.ok(existsSync(join(f.cwd, ".pi", "notes", "handoff.md")));
	assert.equal(f.active(), before);
	await f.run("status");
	assert.match(f.latest().message, /1 kept, 0 pruned/);
	assert.equal(f.summary().runs, 1);
});

await test("manual update writes deterministic anchors once without enabling automatic handoffs", async (t) => {
	const f = await fixture(t);
	f.owner();
	await f.run("update");
	assert.match(f.latest().message, /1 kept, 0 pruned.*digest 0 bytes/);
	assert.equal(f.snapshot().mode, "shadow");
	assert.equal(f.snapshot().selection.latestOwnerTurn?.text, request);
	assert.equal("ancestryIds" in f.snapshot(), false);
	assert.equal(f.summary().triggered, 1);
	assert.equal(f.calls.length, 0);
	f.owner("Actually, use a table.");
	await f.settle();
	assert.equal(f.summary().runs, 1);
	await f.run("status");
	assert.match(f.latest().message, /off \(default\)/);
});

await test("manual update after an aborted follow-up sends the latest request and completed reply", async (t) => {
	const f = await fixture(t, { mode: "shadow", writer: "active-model" });
	f.owner();
	f.manager.appendMessage(fauxAssistantMessage("Finished the report."));
	await f.settle();
	f.owner("Add the second warehouse.");
	f.manager.appendMessage(fauxAssistantMessage("Partial output", { stopReason: "aborted" }));
	await f.settle(true);
	await f.run("update");
	assert.equal(f.calls.length, 2);
	const input = f.calls.at(-1)?.context.messages.at(0)?.content;
	const parsed = record(JSON.parse(stringValue(input)));
	assert.equal(parsed.latestOwnerTurn, "Add the second warehouse.");
	assert.equal(parsed.latestAssistantText, "Finished the report.");
});

await test("manual model update preserves owner authority, flags drift and reports usage without logging text", async (t) => {
	const digest = "Next action requires an approved receipt.";
	const f = await fixture(t, { writer: "active-model", callModel: async () => message(digest) });
	f.owner();
	await f.run("update");
	assert.equal(f.calls.length, 1);
	assert.equal(f.snapshot().digest, digest);
	assert.equal(f.snapshot().digestAddsRestrictionTerms, true);
	assert.equal(f.telemetry()[0]?.digestAddsRestrictionTerms, true);
	const markdown = readFileSync(f.paths.markdownPath, "utf8");
	assert.ok(markdown.indexOf(request) >= 0);
	assert.ok(markdown.indexOf(request) < markdown.indexOf("non-authoritative"));
	assert.ok(markdown.indexOf("non-authoritative") < markdown.indexOf("> Generated digest"));
	assert.ok(markdown.indexOf("> Generated digest") < markdown.indexOf(digest));
	const telemetry = readFileSync(f.paths.telemetryPath, "utf8");
	assert.equal(telemetry.includes(request), false);
	assert.equal(telemetry.includes(digest), false);
	await f.run("status");
	assert.match(f.latest().message, /1 runs · 1 triggered · 0 skipped · 0 errors · 1 drift flags/);
	assert.match(f.latest().message, /108 tokens · \$0.0020/);
	assert.ok(f.latest().message.split("\n").length <= 6);
});

await test("shadow refreshes anchors on skips, carries digest metadata and triggers on corrections and edits", async (t) => {
	const f = await fixture(t, { mode: "shadow", writer: "active-model" });
	await f.settle();
	assert.equal(f.summary().runs, 0);
	f.owner();
	f.manager.appendMessage(fauxAssistantMessage("Partial report", { stopReason: "length" }));
	await f.settle();
	assert.equal(f.calls.length, 1);
	assert.ok(JSON.stringify(f.calls[0]?.context.messages).includes("Partial report"));
	assert.equal(f.snapshot().digest, "Working digest 1");
	f.owner("Actually, use the warehouse data instead.");
	await f.settle();
	assert.equal(f.calls.length, 2);
	assert.ok(JSON.stringify(f.calls[1]?.context.messages).includes("Working digest 1"));
	const previous = f.snapshot();
	f.owner("ok");
	await f.settle();
	assert.equal(f.snapshot().selection.latestOwnerTurn?.text, "ok");
	f.tool("read", "data.csv");
	await f.settle();
	assert.equal(f.calls.length, 2);
	for (const key of [
		"digest",
		"digestWriter",
		"digestUpdatedAt",
		"digestAddsRestrictionTerms",
	] as const) {
		assert.equal(f.snapshot()[key], previous[key]);
	}
	f.tool("edit", "report.md");
	await f.settle();
	assert.equal(f.calls.length, 3);
	assert.deepEqual(f.snapshot().observed.changedFiles, ["report.md"]);
	assert.deepEqual(
		f.telemetry().map((row) => row.reason),
		["owner-request", "owner-correction", "owner-ack", "no-material-change", "work-progressed"],
	);
	assert.equal(f.summary().skipped, 2);
	assert.equal(f.summary().triggered, 3);
	assert.equal(f.active(), undefined);
});

await test("an aborted run does not replace the previous snapshot or consume the next correction", async (t) => {
	const f = await fixture(t, { mode: "shadow", writer: "active-model" });
	f.owner();
	await f.settle();
	const previous = f.snapshot();
	f.owner("Actually, change the title.");
	await f.settle(true);
	assert.deepEqual(f.snapshot(), previous);
	assert.equal(f.summary().lastReason, "aborted-run");
	f.manager.appendMessage(fauxAssistantMessage("Updated title."));
	await f.settle();
	assert.equal(f.summary().lastReason, "owner-correction");
	assert.equal(f.calls.length, 2);
});

await test("failed and aborted replacements keep the last successful digest alongside new anchors", async (t) => {
	for (const stopReason of ["error", "aborted"] as const) {
		let first = true;
		const f = await fixture(t, {
			mode: "active",
			writer: "active-model",
			async callModel() {
				if (first) {
					first = false;
					return message("Valid digest");
				}
				return fauxAssistantMessage("Incomplete", { stopReason });
			},
		});
		f.owner();
		await f.settle();
		const previous = f.snapshot();
		f.owner("Actually, use sales data.");
		await f.settle();
		assert.equal(f.summary().lastDecision, stopReason);
		const snapshot = f.snapshot();
		assert.equal(snapshot.selection.keptOwnerTurns, 2);
		assert.equal(snapshot.digest, "Valid digest");
		assert.equal(snapshot.digestUpdatedAt, previous.digestUpdatedAt);
		assert.equal(snapshot.digestWriter, previous.digestWriter);
		assert.match(requireValue(f.active()), /Valid digest/);
	}
});

await test("a short acknowledgment saves its anchor without cancelling a pending writer", async (t) => {
	const started = Promise.withResolvers<AbortSignal>();
	const next = Promise.withResolvers<ReturnType<typeof message>>();
	let first = true;
	const f = await fixture(t, {
		mode: "active",
		writer: "active-model",
		async callModel({ signal }) {
			if (first) {
				first = false;
				return message("Initial digest");
			}
			started.resolve(signal);
			return next.promise;
		},
	});
	f.owner();
	await f.settle();
	f.owner("Actually, use sales data.");
	await f.emit("agent_settled");
	const signal = await started.promise;
	const pending = f.snapshot();
	const ack = f.owner("ok");
	await f.emit("agent_settled");
	next.resolve(message("Updated digest"));
	await f.handoff.flush();
	assert.equal(signal.aborted, false);
	assert.equal(pending.digest, "Initial digest");
	assert.equal(f.snapshot().branchLeafId, ack);
	assert.equal(f.snapshot().digest, "Updated digest");
	assert.equal(f.calls.length, 2);
	assert.equal(f.summary().skipped, 1);
	assert.equal(f.summary().triggered, 2);
	assert.equal(f.telemetry().filter((row) => row.reason === "owner-ack").length, 1);
});

await test("a throttled request is durable before a pending writer merges its digest with the newest anchors", async (t) => {
	const started = Promise.withResolvers<AbortSignal>();
	const response = Promise.withResolvers<ReturnType<typeof message>>();
	const f = await fixture(t, {
		mode: "active",
		writer: "active-model",
		async callModel({ signal }) {
			started.resolve(signal);
			return response.promise;
		},
	});
	const firstLeaf = f.owner();
	await f.emit("agent_settled");
	const signal = await started.promise;
	const followUp = "Add the approval date to the warehouse report.";
	const leaf = f.owner(followUp);
	await f.emit("agent_settled");
	// A read behind the anchor write must not wait for the pending model request.
	const pending = await withFileMutationQueue(f.paths.jsonPath, async () => f.snapshot());
	response.resolve(message("Report requires approval."));
	await f.handoff.flush();
	assert.equal(signal.aborted, false);
	assert.equal(f.calls.length, 1);
	const rows = f.telemetry();
	const throttled = requireValue(rows.find((row) => row.reason === "interval-throttled"));
	const triggered = requireValue(rows.find((row) => row.decision === "triggered"));
	assert.equal(throttled.branchLeafId, leaf);
	assert.equal(triggered.branchLeafId, firstLeaf);
	assert.notEqual(triggered.branchLeafId, throttled.branchLeafId);
	assert.equal(pending.branchLeafId, leaf);
	assert.equal(pending.selection.latestOwnerTurn?.text, followUp);
	assert.equal(pending.digest, undefined);
	const merged = f.snapshot();
	assert.equal(merged.branchLeafId, leaf);
	assert.deepEqual(merged.selection, pending.selection);
	assert.equal(merged.digest, "Report requires approval.");
	assert.equal(merged.digestAddsRestrictionTerms, false);
});

await test("shutdown aborts a pending writer after anchors are durable", async (t) => {
	const started = Promise.withResolvers<AbortSignal>();
	const f = await fixture(t, {
		mode: "shadow",
		writer: "active-model",
		async callModel({ signal }) {
			started.resolve(signal);
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return message("Stale digest");
		},
	});
	f.owner();
	await f.emit("agent_settled");
	const signal = await started.promise;
	assert.equal(f.snapshot().selection.latestOwnerTurn?.text, request);
	await f.emit("session_shutdown");
	assert.equal(signal.aborted, true);
	await f.handoff.flush();
	assert.equal(f.snapshot().digest, undefined);
	assert.equal(f.summary().lastDecision, "aborted");
	assert.deepEqual(f.notices, []);
});

await test("a forced update supersedes a pending writer even if it replies late", async (t) => {
	const started = Promise.withResolvers<AbortSignal>();
	const stale = Promise.withResolvers<ReturnType<typeof message>>();
	let first = true;
	const f = await fixture(t, {
		mode: "shadow",
		writer: "active-model",
		async callModel({ signal }) {
			if (first) {
				first = false;
				started.resolve(signal);
				return stale.promise;
			}
			return message("New digest");
		},
	});
	f.owner();
	await f.emit("agent_settled");
	const signal = await started.promise;
	f.owner("Actually, switch to CSV.");
	await f.run("update");
	assert.equal(signal.aborted, true);
	assert.equal(f.snapshot().digest, "New digest");
	stale.resolve(message("Stale digest"));
	await f.handoff.flush();
	assert.equal(f.snapshot().digest, "New digest");
	assert.equal(f.summary().lastDecision, "aborted");
});

await test("provider failures keep deterministic anchors and warn only once per kind", async (t) => {
	const f = await fixture(t, {
		mode: "shadow",
		writer: "active-model",
		callModel: async () => {
			throw new Error("private details");
		},
	});
	f.owner();
	await f.settle();
	f.owner("Actually, switch reports.");
	await f.settle();
	assert.equal(f.snapshot().selection.keptOwnerTurns, 2);
	assert.equal(f.snapshot().digest, undefined);
	assert.equal(f.notices.length, 1);
	assert.match(f.latest().message, /provider-error/);
	assert.equal(f.summary().errors, 2);
	assert.equal(f.telemetry()[1]?.errorKind, "provider-error");
	assert.equal(readFileSync(f.paths.telemetryPath, "utf8").includes("private details"), false);
});

await test("only active mode injects a bounded digest from this branch, never a sibling", async (t) => {
	const f = await fixture(t, {
		mode: "active",
		writer: "active-model",
		callModel: async () => message("Report ready. ".repeat(60)),
	});
	const root = f.owner();
	assert.equal(f.active(), undefined);
	f.manager.appendMessage(fauxAssistantMessage("First branch"));
	await f.settle();
	f.owner("ok");
	const active = requireValue(f.active(180));
	assert.match(active, /non-authoritative.*\nReport ready/);
	assert.equal(active.length, 180);
	assert.equal(f.active(50), undefined);
	await f.run("shadow");
	assert.equal(f.active(), undefined);
	await f.run("off");
	assert.equal(f.active(), undefined);
	await f.run("active");
	f.manager.branch(root);
	f.owner("continue");
	await f.emit("session_tree");
	assert.equal(f.active(), undefined);
	await f.settle();
	assert.equal(f.calls.length, 1);
	assert.equal(f.snapshot().digest, undefined);
	assert.equal(f.active(), undefined);
});
