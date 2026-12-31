import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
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

await test("session identity follows Pi's journal leaf without inventing a file for in-memory sessions", () => {
	const manager = SessionManager.inMemory();
	assert.equal(sessionIdentity(manager).leaf, undefined);
	const message = { role: "user" as const, content: "Pick the palette.", timestamp: 1 };
	const id = manager.appendMessage(message);
	const entry = manager.getEntry(id);
	assert.equal(sessionEntry(manager, id), entry);
	assert.equal(sessionEntry(manager, ""), undefined);
	assert.deepEqual(sessionIdentity(manager), {
		sessionId: manager.getSessionId(),
		file: undefined,
		leaf: entry,
	});
	assert.deepEqual(sessionBranchMetadata(manager), [entry]);
	assert.deepEqual(sessionProjection(manager), [{ sourceEntry: entry, messages: [message] }]);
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
	assert.deepEqual(facts.activeUnnamespaced, new Set(["notes", "history"]));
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
	for (const [active, discoverable] of [
		["notes", []],
		["tool_search", ["new_context", "get_context_remaining", "model_only_deferred"]],
		["codemode", ["new_context", "get_context_remaining", "tools_only_deferred"]],
	] as const) {
		const facts = toolFacts({ getActiveTools: () => [active], getAllTools: () => tools });
		assert.deepEqual(facts.deferredUnnamespaced, new Set(discoverable), active);
	}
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

await test("toolFacts honors model callers on active tools and tool_search reached via codemode", () => {
	const restrictedActive = toolFacts({
		getActiveTools: () => ["new_context", "tool_search"],
		getAllTools: () => [
			{ name: "new_context", exposure: "direct", callers: ["tools"] },
			{ name: "tool_search", exposure: "model-only", callers: ["tools"] },
			{ name: "get_context_remaining", exposure: "deferred", callers: ["model"] },
		],
	});
	assert.equal(restrictedActive.activeUnnamespaced.size, 0);
	assert.equal(restrictedActive.deferredUnnamespaced.size, 0);

	for (const exposure of ["codemode", "deferred"] as const) {
		const viaCodemodeSearch = toolFacts({
			getActiveTools: () => ["codemode"],
			getAllTools: () => [
				{ name: "codemode", exposure: "model-only" },
				{ name: "tool_search", exposure },
				{ name: "new_context", exposure: "deferred", callers: ["model"] },
			],
		});
		assert.deepEqual(viaCodemodeSearch.activeUnnamespaced, new Set(["codemode"]));
		assert.deepEqual(
			viaCodemodeSearch.deferredUnnamespaced,
			new Set(["tool_search", "new_context"]),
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
		...fauxAssistantMessage("hello"),
		content: [{ type: "text", text: "hello" }, unknownBlock],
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

const anthropic = { provider: "anthropic", api: "anthropic-messages" };

for (const [name, host, expected] of [
	["explicit unknown scope", { getProviderSummaryScope: () => undefined }, undefined],
	[
		"unrecognized scope from another host",
		{ getProviderSummaryScope: () => "future" },
		undefined,
	],
	["prefix scope", { getProviderSummaryScope: () => "prefix" }, "prefix"],
	["window scope", { getProviderSummaryScope: () => "window" }, "window"],
	["no scope API", {}, "prefix"],
] as const) {
	await test(`provider summary: ${name}`, () => {
		assert.equal(
			hostProviderSummaryScope(anthropic, {
				host: { supportsProviderSummary: () => true, ...host },
			}),
			expected,
		);
	});
}

for (const [baseUrl, expected] of [
	[undefined, true],
	["   ", true],
	["HTTPS://API.OPENAI.COM:443/v1///", true],
	["https://api.openai.com.evil.example/v1", false],
	["https://api.openai.com:8443/v1", false],
	["http://api.openai.com/v1", false],
	["https://enterprise.example/v1/", false],
	["not a url", false],
] as const) {
	await test(`personal OAuth endpoint: ${String(baseUrl)}`, () => {
		assert.equal(
			isPersonalSignInWithChatGPT(
				{ provider: "openai", api: "openai-responses", baseUrl },
				{ isUsingOAuth: true },
			),
			expected,
		);
	});
}

await test("ChatGPT Rotate recognizes personal OAuth before the first reply and uses the reply API once known", () => {
	const model = { provider: "chatgpt-rotate", api: "openai-responses" };
	assert.equal(isPersonalSignInWithChatGPT(model, { isUsingOAuth: true }), true);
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
