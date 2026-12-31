import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { isToolOnlyHost, observeSessionStart, resolveAgentDir } from "../../src/host.ts";
import { NOTES_BINDING } from "../../src/note-scopes.ts";
import {
	POSTHORSE_CAPABILITIES_REPLY,
	POSTHORSE_CAPABILITIES_REQUEST,
	POSTHORSE_PEER_PROTOCOL,
	negotiatePosthorseComposition,
} from "../../src/peer-contract.ts";
import { hostProviderSummaryScope } from "../../src/provider-summary.ts";
import {
	executeFixtureTool,
	fixtureAgentDir,
	fixturePolicy,
	loadFixture,
	requireValue,
	setFixtureEnv,
} from "../harness.ts";
import { run, setup, toolText } from "../posthorse-helpers.ts";
import { project } from "./tool-host-isolation-fixture.ts";

await test("session-start directories and tool-only flags remain isolated across overlapping managers", () => {
	const left = { sessionManager: {} };
	const right = { sessionManager: { getAgentDir: () => "" } };
	observeSessionStart({ toolHost: true, agentDir: "/agent/left" }, left);
	observeSessionStart({ agentDir: "/agent/right" }, right);
	assert.equal(resolveAgentDir({ ...left }), "/agent/left");
	assert.equal(resolveAgentDir({ ...right }), "/agent/right");
	assert.equal(resolveAgentDir({ ...left, agentDir: "/agent/context" }), "/agent/context");
	assert.equal(isToolOnlyHost(left), true);
	assert.equal(isToolOnlyHost(right), false);
	observeSessionStart({}, left);
	assert.equal(isToolOnlyHost(left), false);
	assert.equal(resolveAgentDir(left), fixtureAgentDir);
	assert.equal(resolveAgentDir(right), "/agent/right");
});

await test("a tool host without an agentDir can use project notes but never ambient package notes or history", async (t) => {
	const root = project(t);
	const ambient = join(root, ".pi", "agent");
	const pkg = join(ambient, "git", "github.com", "owner", "package");
	const repo = join(root, "git", "work", "team", "repo");
	for (const cwd of [pkg, repo]) {
		mkdirSync(cwd, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd });
	}
	const { context, handlers, tools } = await setup();
	const ctx = {
		...context,
		cwd: pkg,
		sessionManager: {
			...context.sessionManager,
			getAgentDir: () => "",
			getSessionDir: () => "",
		},
	};
	using env = new DisposableStack();
	setFixtureEnv(env, "PI_CODING_AGENT_DIR", ambient);
	await requireValue(handlers.get("session_start"))({ toolHost: true }, ctx);
	const missing = /tool-only host.*explicit agentDir/iu;
	assert.throws(() => resolveAgentDir(ctx), missing);
	const write = { op: "write", path: "task.md", content: "local" };
	await assert.rejects(run(tools, "notes", write, ctx), missing);
	await assert.rejects(
		run(tools, "history", { op: "search", query: "local", all: true }, ctx),
		missing,
	);
	await run(tools, "notes", write, { ...ctx, cwd: repo });
	assert.equal(readFileSync(join(repo, ".pi", "notes", "task.md"), "utf8"), "local");
	assert.deepEqual(readdirSync(ambient), ["git"]);
	assert.equal(existsSync(join(pkg, ".pi")), false);
});

for (const source of ["context", "manager", "event"]) {
	await test(`package notes and history use only the ${source} agent directory`, async (t) => {
		const root = project(t);
		const agent = join(root, "isolated");
		const pkg = join("github.com", "owner", "package");
		const cwd = join(agent, "git", pkg);
		const sessionDir = join(agent, "sessions", "project");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd });
		const { context, handlers, tools } = await setup();
		const ambient = join(root, "ambient");
		using env = new DisposableStack();
		setFixtureEnv(env, "PI_CODING_AGENT_DIR", ambient);
		const ignored = join(root, "ignored");
		const fromManager = source === "manager" ? agent : ignored;
		const sessionManager = {
			...context.sessionManager,
			getAgentDir: () => (source === "event" ? "" : fromManager),
			getSessionDir: () => sessionDir,
			getHeader: () => ({ ...requireValue(context.sessionManager.getHeader()), cwd }),
		};
		const ctx = {
			...context,
			cwd,
			sessionManager,
			agentDir: source === "context" ? agent : "",
		};
		await requireValue(handlers.get("session_start"))(
			{ toolHost: true, agentDir: source === "event" ? agent : ignored },
			ctx,
		);
		assert.equal(resolveAgentDir(ctx), agent);
		await run(tools, "notes", { op: "write", path: "task.md", content: "isolated" }, ctx);
		assert.equal(readFileSync(join(agent, "notes", pkg, "task.md"), "utf8"), "isolated");
		const header = { ...sessionManager.getHeader(), id: "other" };
		const message = {
			type: "message",
			id: "item",
			parentId: null,
			timestamp: header.timestamp,
			message: { role: "user", content: "isolation-sentinel" },
		};
		writeFileSync(
			join(sessionDir, "other.jsonl"),
			`${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
		);
		const history = await run(
			tools,
			"history",
			{ op: "search", all: true, query: "isolation-sentinel" },
			ctx,
		);
		assert.match(toolText(history), /isolation-sentinel/u);
		assert.ok(existsSync(join(agent, "cache", "posthorse")));
		assert.equal(existsSync(ignored), false);
		assert.equal(existsSync(ambient), false);
	});
}

await test("tool hosts announce the same authoritative capabilities before and after startup, without eager notes", async (t) => {
	const synchronousBus = new EventEmitter();
	const events = {
		on(channel: string, handler: (data: unknown) => void) {
			synchronousBus.on(channel, handler);
			return () => {
				synchronousBus.off(channel, handler);
			};
		},
		emit(channel: string, data: unknown) {
			synchronousBus.emit(channel, data);
		},
	};
	const { context } = await setup();
	const ctx = { ...context, cwd: project(t) };
	const { extension, runtime } = await loadFixture((pi) =>
		createPosthorse(fixturePolicy)({ ...pi, events }),
	);
	const entries: string[] = [];
	runtime.appendEntry = (type) => {
		entries.push(type);
	};
	const announcements: unknown[] = [];
	const replies: unknown[] = [];
	const steering: unknown[] = [];
	events.on(POSTHORSE_CAPABILITIES_REPLY, (value) => {
		announcements.push(value);
	});
	events.on("pi-posthorse:steering-budget", (value) => {
		steering.push(value);
	});
	const request = (requestId: string) =>
		events.emit(POSTHORSE_CAPABILITIES_REQUEST, {
			requestId,
			reply: (value: unknown) => {
				replies.push(value);
			},
		});
	const broken = () =>
		events.emit(POSTHORSE_CAPABILITIES_REQUEST, {
			requestId: "broken",
			reply: () => {
				throw new Error("peer failed");
			},
		});
	for (const handler of requireValue(extension.handlers.get("model_select"))) {
		await handler({}, ctx);
	}
	broken();
	request("early");
	assert.equal(replies.length, 0);
	assert.equal(announcements.length, 0);
	for (const handler of requireValue(extension.handlers.get("session_start"))) {
		await handler({ type: "session_start", toolHost: true }, ctx);
	}
	for (const handler of requireValue(extension.handlers.get("turn_end"))) {
		await handler({ type: "turn_end", outcome: "completed" }, ctx);
	}
	assert.deepEqual(steering, []);
	const capabilities = {
		protocol: POSTHORSE_PEER_PROTOCOL,
		hostKind: "coding-agent-tool-host",
		toolHostOnly: true,
		compaction: { providerSummary: "unsupported", mode: "off" },
	} as const;
	const expected = { capabilities, negotiated: negotiatePosthorseComposition(capabilities) };
	assert.deepEqual(announcements, [expected]);
	assert.deepEqual(replies, [{ ...expected, requestId: "early" }]);
	assert.doesNotThrow(broken);
	request("late");
	assert.deepEqual(replies, [
		{ ...expected, requestId: "early" },
		{ ...expected, requestId: "late" },
	]);
	assert.equal(entries.length, 0);
	await executeFixtureTool(
		extension,
		"notes",
		{ op: "write", path: "lazy.md", content: "ready" },
		ctx,
	);
	assert.ok(entries.includes(NOTES_BINDING));
	assert.equal(readFileSync(join(ctx.cwd, ".pi", "notes", "lazy.md"), "utf8"), "ready");
});

await test("startup and model selection reuse the provider-summary projection until the leaf or session changes", async (t) => {
	const cwd = project(t);
	const manager = SessionManager.inMemory(cwd);
	const build = t.mock.method(manager, "buildSessionProjection");
	const { context, handlers } = await setup();
	const ctx = {
		...context,
		cwd,
		sessionManager: manager,
		model: { ...context.model, provider: "chatgpt-rotate" },
	};
	const selectModel = requireValue(handlers.get("model_select"));

	await requireValue(handlers.get("session_start"))({ reason: "startup" }, ctx);
	assert.equal(build.mock.callCount(), 1);
	await selectModel({}, ctx);
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 1);

	manager.appendMessage({ role: "user", content: "Changed leaf", timestamp: 1 });
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 2);

	manager.newSession();
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 3);
	manager.newSession();
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 4, "a new session can have the same empty leaf");

	manager.appendMessage({
		role: "user",
		content: "A rotated response changed the leaf",
		timestamp: 2,
	});
	await requireValue(handlers.get("turn_end"))({ outcome: "error", toolResults: [] }, ctx);
	assert.equal(build.mock.callCount(), 5);
	await requireValue(handlers.get("session_tree"))({}, ctx);
	assert.equal(build.mock.callCount(), 6, "tree navigation rebuilds advertised capability state");
});

await test("tool-only hosts do not schedule resets, report invented budgets, or compact", async () => {
	const { tools, context, handlers } = await setup();
	const ctx = {
		...context,
		getContextUsage: (): never => {
			throw new Error("no model loop");
		},
	};
	await requireValue(handlers.get("session_start"))({ toolHost: true }, ctx);
	await assert.rejects(
		run(tools, "new_context", {}, ctx),
		/new_context is unavailable in a tool-only host without an active model loop\./u,
	);
	assert.equal(
		toolText(await run(tools, "get_context_remaining", {}, ctx)),
		"Context usage is unavailable in a tool-only host without an active model loop.",
	);
	for (const name of ["turn_end", "session_before_compact"]) {
		assert.equal(await requireValue(handlers.get(name))({}, ctx), undefined);
	}
	assert.equal(
		requireValue(handlers.get("context_with_system"))(
			{
				messages: [
					{ role: "system", content: "policy", sections: {}, timestamp: 0 },
					{ role: "user", content: "hello", timestamp: 1 },
				],
			},
			ctx,
		),
		undefined,
		"tool-only hosts never mutate context or journal guidance",
	);
	assert.equal(
		hostProviderSummaryScope(
			{
				provider: "openai",
				api: "openai-responses",
				id: "gpt-6.3-astra",
				compat: {
					supportsMidConvoEffort: true,
					supportsMidConvoSystemMessages: true,
					supportsAdditionalTools: true,
				},
			},
			{ hostSupportsProviderSummary: false },
		),
		undefined,
	);
});

await test("independent tool-host reads do not inherit a previous page reservation", async (t) => {
	const { tools, context, handlers } = await setup();
	const cwd = project(t);
	const ctx = {
		...context,
		cwd,
		sessionManager: SessionManager.inMemory(cwd),
		getContextUsage: () => undefined,
	};
	await requireValue(handlers.get("session_start"))({ toolHost: true }, ctx);
	const path = "long.md";
	await run(tools, "notes", { op: "write", path, content: "n".repeat(45_000) }, ctx);
	const first = await run(tools, "notes", { op: "read", path, offset: 0 }, ctx);
	const next = await run(tools, "notes", { op: "read", path, offset: 0 }, ctx);
	assert.ok(first.details?.kind === "note-read" && next.details?.kind === "note-read");
	assert.ok(first.details.end > 39_000, "the first read returns a full page");
	assert.equal(next.details.end, first.details.end);
});
