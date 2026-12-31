import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { unknownArray } from "../../src/core-contracts.ts";
import { createRetainedTailLookup, sameRetainedMessage } from "../../src/retained-tail.ts";
import { deepFreeze, loadFixture, record, requireValue } from "../harness.ts";

await test("context hooks accept deep-frozen input and copy only edits", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-turn-cache-"));
	const cwd = realpathSync(temp.path);
	const manager = SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	});
	const { extension, runtime } = await loadFixture(createPosthorse());
	runtime.getSettings = () => ({ compaction: { enabled: true, reserveTokens: 24_000 } });
	runtime.getActiveTools = () => ["codemode", "notes", "history"];
	const sourceInfo = requireValue(extension.tools.values().next().value).sourceInfo;
	runtime.getAllTools = () => [
		{
			name: "codemode",
			description: "codemode",
			parameters: {},
			exposure: "model-only" as const,
			sourceInfo,
		},
		{
			name: "notes",
			description: "notes",
			parameters: {},
			exposure: "direct" as const,
			sourceInfo,
		},
	];
	runtime.appendEntry = (customType, data) => {
		manager.appendCustomEntry(customType, data);
	};
	const ctx = {
		cwd,
		sessionManager: manager,
		getContextUsage: () => ({ tokens: 2000, contextWindow: 200_000, percent: 1 }),
		getSystemPrompt: () => "System prompt",
	};

	const beforeHandlers = requireValue(extension.handlers.get("before_agent_start"));
	const contextHandlers = requireValue(extension.handlers.get("context_with_system"));
	const systemPromptOptions = {
		sections: { codemode: "<codemode>listed</codemode>" },
		hiddenTools: ["notes"],
	};
	for (const handler of beforeHandlers) {
		await handler({ systemPromptOptions }, ctx);
	}
	const messages = deepFreeze([
		{
			role: "system",
			content: "System prompt",
			sections: { codemode: "<codemode>listed</codemode>" },
			toolsAdded: [
				{
					name: "codemode",
					description: "codemode",
					parameters: { properties: { code: { type: "string" } } },
				},
			],
			timestamp: 0,
		},
		{ role: "user", content: [{ type: "text", text: "start" }], timestamp: 1 },
	]);
	const observe = requireValue(contextHandlers[0]);
	const filter = requireValue(contextHandlers[1]);
	const guide = requireValue(contextHandlers[2]);
	assert.equal(await observe({ messages }, ctx), undefined);
	assert.equal(await filter({ messages }, ctx), undefined);
	const updated = requireValue(unknownArray(record(await guide({ messages }, ctx))["messages"]));
	assert.notEqual(updated, messages);
	assert.notEqual(updated[0], messages[0]);
	assert.equal(record(updated[0])["toolsAdded"], messages[0]?.toolsAdded);
	assert.equal(updated[1], messages[1]);
	const sections = record(record(updated[0])["sections"]);
	const stale = {
		role: "custom",
		customType: "posthorse-reminder",
		details: { windowId: "old" },
	};
	const withReminder = deepFreeze([...updated, stale]);
	assert.deepEqual(record(await filter({ messages: withReminder }, ctx))["messages"], updated);
	const mixed = {
		role: "system",
		content: "",
		sections: { ...sections, extra: "keep" },
		timestamp: 2,
	};
	const replay = {
		role: "system",
		content: "",
		sections: { posthorse: sections["posthorse"] },
		timestamp: 3,
	};
	const patches = deepFreeze([...updated, mixed, replay]);
	const pruned = record(await guide({ messages: patches }, ctx))["messages"];
	assert.deepEqual(pruned, [
		...updated,
		{ ...mixed, sections: { codemode: sections["codemode"], extra: "keep" } },
	]);
	for (const handler of contextHandlers) {
		assert.equal(await handler({ messages: deepFreeze(updated) }, ctx), undefined);
	}
});

await test("retained tail compares large text without serialization and finds a reordered boundary", (t) => {
	const largeText = "x".repeat(50_000);
	const journal = {
		role: "user",
		timestamp: 100,
		content: [{ type: "text", text: largeText }],
	};
	const event = structuredClone(journal);
	const stringifySpy = t.mock.method(JSON, "stringify");
	try {
		assert.equal(sameRetainedMessage(journal, event), true);
		assert.equal(
			sameRetainedMessage(journal, {
				...event,
				content: [{ type: "text", text: "different" }],
			}),
			false,
		);
		assert.equal(
			stringifySpy.mock.callCount(),
			0,
			"plain message equality should not invoke JSON.stringify",
		);
	} finally {
		stringifySpy.mock.restore();
	}

	const kept = { type: "message", id: "m1", parentId: null, message: journal };
	const compaction = { type: "compaction", id: "c1", parentId: "m1", firstKeptEntryId: "m1" };
	const branch = [kept, compaction];
	const ctx = {
		sessionManager: {
			getSessionId: () => "s1",
			getSessionFile: () => "/tmp/s1.jsonl",
			getLeafId: () => "c1",
			getEntry: (id: string) => branch.find((entry) => entry.id === id),
			getBranch: () => branch,
			buildSessionProjection: () => {
				return {
					entries: [{ sourceEntry: kept, messages: [journal] }],
					messages: [journal],
				};
			},
		},
	};
	const summary = { role: "compactionSummary", summary: "record" };
	const interleaved = { role: "system", content: "interleaved" };
	const trailingUser = { role: "user", content: "next" };
	const lookup = createRetainedTailLookup();
	assert.equal(
		lookup.find([summary, event, interleaved, trailingUser], 0, ctx, {
			stale: () => false,
			staleKey: "none",
		}),
		2,
	);
	assert.equal(
		lookup.find([summary, interleaved, event, trailingUser], 0, ctx, {
			stale: () => false,
			staleKey: "none",
		}),
		3,
		"reordered middle messages on the same leaf must recompute the retained-tail boundary",
	);
});
