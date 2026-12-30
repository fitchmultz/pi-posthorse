import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { MessageLike } from "../../src/core-contracts.ts";
import {
	hostTokenEstimates,
	journalImageReader,
	ownerQuestionRegistered,
	queryExecutionCwd,
	sessionBranchMetadata,
	sessionEntry,
	sessionIdentity,
	sessionProjection,
	toolFacts,
} from "../../src/host.ts";
import {
	hostProviderSummaryScope,
	isPersonalSignInWithChatGPT,
} from "../../src/provider-summary.ts";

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

await test("toolFacts honors model callers on active tools and tool_search reached via codemode", () => {
	const restrictedActive = toolFacts({
		getActiveTools: () => ["new_context", "tool_search"],
		getAllTools: () => [
			{ name: "new_context", exposure: "direct", callers: ["tools"] },
			{ name: "tool_search", exposure: "model-only", callers: ["tools"] },
			{ name: "get_context_remaining", exposure: "deferred", callers: ["model"] },
		],
	});
	assert.deepEqual([...restrictedActive.activeUnnamespaced], []);
	assert.deepEqual([...restrictedActive.deferredUnnamespaced], []);

	for (const exposure of ["codemode", "deferred"] as const) {
		const viaCodemodeSearch = toolFacts({
			getActiveTools: () => ["codemode"],
			getAllTools: () => [
				{ name: "codemode", exposure: "model-only" },
				{ name: "tool_search", exposure },
				{ name: "new_context", exposure: "deferred", callers: ["model"] },
			],
		});
		assert.deepEqual([...viaCodemodeSearch.activeUnnamespaced], ["codemode"]);
		assert.deepEqual(
			[...viaCodemodeSearch.deferredUnnamespaced],
			["tool_search", "new_context"],
		);
	}
});

await test("hostTokenEstimates binds receiver methods and preserves unknown assistant block types", () => {
	const statefulHost = {
		factor: 3,
		estimateTokens(this: { factor: number }, message: MessageLike) {
			const count = Array.isArray(message.content) ? message.content.length : 1;
			return count * this.factor;
		},
		estimateContentTokens(this: { factor: number }, message: MessageLike) {
			const count = Array.isArray(message.content) ? message.content.length : 1;
			return count * this.factor * 2;
		},
		computeEntryTokenWeights(this: { factor: number }) {
			return [this.factor];
		},
		findPendingTurnStart(this: { factor: number }) {
			return this.factor;
		},
	};
	const estimates = hostTokenEstimates(statefulHost);
	assert.equal(estimates.replay({ role: "user", content: "hi" }), 3);
	assert.equal(estimates.content({ role: "user", content: "hi", timestamp: 0 }), 6);
	assert.deepEqual(estimates.computeEntryTokenWeights?.([]), [3]);
	assert.equal(estimates.findPendingTurnStart?.([]), 3);

	const fallbackHost = hostTokenEstimates({
		estimateTokens(message: MessageLike) {
			assert.ok(Array.isArray(message.content));
			return message.content.reduce((total: number, block: unknown) => {
				assert.ok(block !== null && typeof block === "object" && "type" in block);
				return total + 10;
			}, 0);
		},
	});
	const unknownBlock = { type: "redacted_thinking", data: "opaque" };
	const assistant = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "hello" }, unknownBlock],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 0,
	};
	assert.equal(Reflect.apply(fallbackHost.content, undefined, [assistant]), 20);
});

await test("journalImageReader omits customSessionDir when getCustomSessionDir is absent on a persisted manager", () => {
	const received: unknown[] = [];
	const dir = "/tmp/agent-root";
	const defaultSessionDir = join(dir, "sessions", "--tmp-project--");
	const ctx = {
		agentDir: dir,
		sessionManager: {
			getSessionDir: () => defaultSessionDir,
		},
	};
	const blobHost = {
		readJournalImageBlob(file: string, ref: string, options: unknown) {
			received.push({ file, ref, options });
			return "YQ==";
		},
	};
	const reader: unknown = Reflect.apply(journalImageReader, undefined, [
		ctx,
		join(defaultSessionDir, "s.jsonl"),
		blobHost,
	]);
	assert.ok(typeof reader === "function");
	assert.equal(Reflect.apply(reader, undefined, ["blob.png"]), "YQ==");
	assert.deepEqual(received, [
		{
			file: join(defaultSessionDir, "s.jsonl"),
			ref: "blob.png",
			options: { agentDir: dir, customSessionDir: undefined },
		},
	]);
});

await test("hostProviderSummaryScope respects explicit getProviderSummaryScope results and personal ChatGPT OAuth URLs", () => {
	const model = { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-5-5" };
	assert.equal(
		hostProviderSummaryScope(model, {
			host: {
				supportsProviderSummary: () => true,
				getProviderSummaryScope: () => undefined,
			},
		}),
		undefined,
	);
	assert.equal(
		hostProviderSummaryScope(model, {
			host: {
				supportsProviderSummary: () => true,
				getProviderSummaryScope: () => "future",
			},
		}),
		undefined,
	);
	assert.equal(
		hostProviderSummaryScope(model, {
			host: {
				supportsProviderSummary: () => true,
				getProviderSummaryScope: () => "prefix",
			},
		}),
		"prefix",
	);
	assert.equal(
		hostProviderSummaryScope(model, {
			host: {
				supportsProviderSummary: () => true,
				getProviderSummaryScope: () => "window",
			},
		}),
		"window",
	);
	assert.equal(
		hostProviderSummaryScope(model, {
			host: {
				supportsProviderSummary: () => true,
			},
		}),
		"prefix",
	);

	for (const baseUrl of [
		"",
		"   ",
		"https://API.OPENAI.COM/v1/",
		"HTTPS://api.openai.com/v1",
		"https://api.openai.com:443/v1",
	]) {
		assert.equal(
			isPersonalSignInWithChatGPT(
				{ provider: "openai", api: "openai-responses", baseUrl },
				{ isUsingOAuth: true },
			),
			true,
		);
	}
	for (const baseUrl of [
		"https://api.openai.com.evil.example/v1",
		"https://api.openai.com:8443/v1",
		"http://api.openai.com/v1",
		"not a url",
	]) {
		assert.equal(
			isPersonalSignInWithChatGPT(
				{ provider: "openai", api: "openai-responses", baseUrl },
				{ isUsingOAuth: true },
			),
			false,
		);
	}

	assert.equal(
		isPersonalSignInWithChatGPT(
			{ provider: "chatgpt-rotate", api: "openai-responses", id: "gpt-6.3-astra" },
			{ isUsingOAuth: true },
		),
		true,
	);
	assert.equal(
		isPersonalSignInWithChatGPT(
			{ provider: "chatgpt-rotate", api: "openai-responses", id: "gpt-6.3-astra" },
			{ isUsingOAuth: true, lastAssistantApi: "openai-codex-responses" },
		),
		false,
	);
});
