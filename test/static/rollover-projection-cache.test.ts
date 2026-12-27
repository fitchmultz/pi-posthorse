import assert from "node:assert/strict";
import { test } from "node:test";
import { branchContext, setup } from "../posthorse-helpers.ts";
import { requireValue } from "../harness.ts";

await test("prepareRollover reuses the projection cache for an unchanged leaf", async () => {
	const { handlers, context } = await setup();
	const entry = {
		type: "message",
		id: "user-1",
		parentId: null,
		timestamp: "2026-12-26T00:00:00Z",
		message: { role: "user", content: "keep working on the projection cache" },
	};
	const branch = [entry];
	const projected = [{ sourceEntry: entry, messages: [entry.message] }];
	const base = branchContext(context, { branch });
	let projectionCalls = 0;
	const ctx = {
		...base,
		sessionManager: {
			...base.sessionManager,
			buildSessionProjection: () => {
				projectionCalls += 1;
				return { entries: projected, messages: [] };
			},
		},
	};
	const handler = requireValue(handlers.get("session_before_compact"));
	const event = {
		type: "session_before_compact",
		reason: "threshold",
		branchEntries: branch,
		signal: new AbortController().signal,
		preparation: {
			settings: { ...ctx.getCompactionSettings(), keepRecentTokens: 0 },
			tokensBefore: 100,
		},
	};
	const first = handler(event, ctx);
	assert.equal(projectionCalls, 1);
	assert.ok(first !== undefined);
	const second = handler(event, ctx);
	assert.equal(projectionCalls, 1, "same leaf must reuse the cached projection");
	assert.deepEqual(second, first);
});
