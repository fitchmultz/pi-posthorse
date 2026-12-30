import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	ownerQuestionRegistered,
	queryExecutionCwd,
	sessionBranchMetadata,
	sessionEntry,
	sessionIdentity,
	sessionProjection,
	toolFacts,
} from "../../src/host.ts";
import { isPersonalSignInWithChatGPT } from "../../src/provider-summary.ts";

await test("an in-memory session has an identity, an empty projection, and no file or leaf", () => {
	const manager = SessionManager.inMemory();
	assert.equal(sessionEntry(manager, "entry-1"), undefined);
	assert.deepEqual(sessionIdentity(manager), {
		sessionId: manager.getSessionId(),
		file: undefined,
		leaf: undefined,
	});
	assert.deepEqual(sessionBranchMetadata(manager), []);
	assert.deepEqual(sessionProjection(manager), []);
});

await test("session capabilities read the members the host does provide", () => {
	const entry = { type: "message", id: "entry-1" };
	const manager = {
		getEntry: (id: string) => (id === "entry-1" ? entry : undefined),
		getSessionId: () => "session-1",
		getSessionFile: () => "/tmp/session.jsonl",
		getLeafId: () => "entry-1",
		getBranch: () => [entry],
		buildSessionProjection: () => ({
			entries: [{ sourceEntry: entry, messages: [] }],
			messages: [],
		}),
	};
	assert.equal(sessionEntry(manager, "entry-1"), entry);
	assert.equal(sessionEntry(manager, ""), undefined);
	assert.deepEqual(sessionIdentity(manager), {
		sessionId: "session-1",
		file: "/tmp/session.jsonl",
		leaf: entry,
	});
	assert.deepEqual(sessionBranchMetadata(manager), [entry]);
	assert.deepEqual(sessionProjection(manager), [{ sourceEntry: entry, messages: [] }]);
});

await test("tool facts intersect active names with unnamespaced registrations", () => {
	const pi = {
		getActiveTools: () => ["notes", "history", "ask_question"],
		getAllTools: () => [
			{ name: "notes" },
			{ name: "notes", namespace: "plugin" },
			{ name: "history" },
			{ name: "ask_question", namespace: "other" },
			{ name: "new_context" },
		],
	};
	const facts = toolFacts(pi);
	assert.deepEqual([...facts.active], ["notes", "history", "ask_question"]);
	assert.deepEqual([...facts.unnamespaced], ["notes", "history", "new_context"]);
	assert.deepEqual([...facts.activeUnnamespaced], ["notes", "history"]);
	assert.deepEqual([...facts.deferredUnnamespaced], []);
	assert.equal(ownerQuestionRegistered(pi), false);
});

await test("tool facts report deferred and codemode tools only when a discovery caller is active", () => {
	const tools = [
		{ name: "tool_search", exposure: "model-only" },
		{ name: "codemode", exposure: "model-only" },
		{ name: "new_context", exposure: "deferred" },
		{ name: "get_context_remaining", exposure: "codemode" },
		{ name: "model_only_deferred", exposure: "deferred", callers: ["model"] },
		{ name: "tools_only_deferred", exposure: "deferred", callers: ["tools"] },
		{ name: "inactive_direct", exposure: "direct" },
		{ name: "hidden_tool", exposure: "hidden" },
		{ name: "namespaced_deferred", exposure: "deferred", namespace: "mcp" },
	];
	const withoutDiscovery = toolFacts({
		getActiveTools: () => ["notes"],
		getAllTools: () => tools,
	});
	assert.deepEqual([...withoutDiscovery.deferredUnnamespaced], []);

	const withToolSearch = toolFacts({
		getActiveTools: () => ["tool_search"],
		getAllTools: () => tools,
	});
	assert.deepEqual(
		[...withToolSearch.deferredUnnamespaced],
		["new_context", "get_context_remaining", "model_only_deferred"],
	);

	const withCodemode = toolFacts({
		getActiveTools: () => ["codemode"],
		getAllTools: () => tools,
	});
	assert.deepEqual(
		[...withCodemode.deferredUnnamespaced],
		["new_context", "get_context_remaining", "tools_only_deferred"],
	);
});

await test("execution cwd queries include the session cwd and resolve or fall back cleanly", () => {
	const ctx = { cwd: "/launch/project", sessionManager: { id: "session-1" } };
	let request: unknown;
	const active = queryExecutionCwd(
		{
			emit(event, data) {
				if (event !== "pi-change-working-dir:resolve-execution-cwd") {
					return;
				}
				request = data;
				if (data !== null && typeof data === "object") {
					Object.assign(data, { result: { cwd: "/resolved/project" } });
				}
			},
		},
		ctx,
	);
	assert.equal(active.active, true);
	assert.equal(active.resolve(), "/resolved/project");
	assert.deepEqual(request, {
		cwd: "/launch/project",
		sessionManager: ctx.sessionManager,
		result: { cwd: "/resolved/project" },
	});
	const fallback = queryExecutionCwd(undefined, ctx);
	assert.equal(fallback.active, false);
	assert.equal(fallback.resolve(), "/launch/project");
});

await test("chatgpt-rotate personal sign-in is detected without OAuth metadata", () => {
	const model = {
		provider: "chatgpt-rotate",
		api: "openai-responses",
		id: "gpt-6.3-astra",
	};
	assert.equal(
		isPersonalSignInWithChatGPT(model, {
			isUsingOAuth: false,
			lastAssistantApi: "openai-responses",
		}),
		true,
	);
	assert.equal(
		isPersonalSignInWithChatGPT(model, { lastAssistantApi: "openai-responses" }),
		true,
	);
	assert.equal(
		isPersonalSignInWithChatGPT(model, {
			isUsingOAuth: true,
			lastAssistantApi: "openai-codex-responses",
		}),
		false,
	);
});

await test("personal OpenAI OAuth detection normalizes trailing slashes on baseUrl", () => {
	for (const baseUrl of [
		undefined,
		"https://api.openai.com/v1",
		"https://api.openai.com/v1/",
		"https://api.openai.com/v1///",
	]) {
		assert.equal(
			isPersonalSignInWithChatGPT(
				{ provider: "openai", api: "openai-responses", baseUrl },
				{ isUsingOAuth: true },
			),
			true,
		);
	}
	assert.equal(
		isPersonalSignInWithChatGPT(
			{
				provider: "openai",
				api: "openai-responses",
				baseUrl: "https://enterprise.example/v1/",
			},
			{ isUsingOAuth: true },
		),
		false,
	);
});
