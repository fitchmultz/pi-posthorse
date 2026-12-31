import assert from "node:assert/strict";
import { copyFileSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createEpochCache, createProjectionCache } from "../../src/epoch-cache.ts";
import type { SessionIdentity } from "../../src/host.ts";

await test("epoch computation sees the previous value on append and reuses an unchanged leaf", () => {
	const manager = SessionManager.inMemory();
	const context = { sessionManager: manager };
	const cache = createEpochCache<{
		leaf: SessionIdentity["leaf"];
		suppliedPrevious: SessionIdentity["leaf"];
	}>((_context, identity, previous) => ({
		leaf: identity.leaf,
		suppliedPrevious: previous?.value.leaf,
	}));
	const empty = cache.read(context);
	assert.equal(cache.read(context), empty);

	const first = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const firstValue = cache.read(context);
	assert.equal(firstValue.leaf, manager.getEntry(first));

	const next = manager.appendMessage({ role: "user", content: "second", timestamp: 2 });
	const appended = cache.read(context);
	assert.equal(appended.leaf, manager.getEntry(next));
	assert.equal(appended.suppliedPrevious, firstValue.leaf);
	assert.equal(cache.read(context), appended);
});

await test("journal reload invalidates reused entry IDs, and a new path or manager starts fresh", () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-reload-"));
	const file = join(dir.path, "session.jsonl");
	const source = SessionManager.inMemory(dir.path);
	const id = source.appendMessage({ role: "user", content: "original", timestamp: 1 });
	const original = source.getEntry(id);
	assert.ok(original?.type === "message" && original.message.role === "user");
	const save = (content: string) =>
		writeFileSync(
			file,
			[source.getHeader(), { ...original, message: { ...original.message, content } }]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
		);
	save("original");
	const manager = SessionManager.open(file, dir.path);
	const ctx = { sessionManager: manager };
	const epoch = createEpochCache<{
		leaf: SessionIdentity["leaf"];
		priorLeaf: SessionIdentity["leaf"];
	}>((_context, identity, previous) => ({
		leaf: identity.leaf,
		priorLeaf: previous?.identity.leaf,
	}));
	const projection = createProjectionCache();
	const originalEpoch = epoch.read(ctx);
	const originalProjection = projection.read(ctx);
	assert.equal(projection.read(ctx), originalProjection);

	save("replacement");
	manager.setSessionFile(file);
	const replaced = epoch.read(ctx);
	assert.equal(replaced.leaf, manager.getEntry(id));
	assert.equal(replaced.priorLeaf, originalEpoch.leaf);
	assert.notEqual(replaced.leaf, originalEpoch.leaf);
	const current = projection.read(ctx);
	assert.notEqual(current, originalProjection);
	assert.equal(current.entries[0]?.sourceEntry, replaced.leaf);
	assert.deepEqual(current.entries[0]?.messages[0], {
		role: "user",
		content: "replacement",
		timestamp: 1,
	});

	projection.reset();
	assert.notEqual(projection.read(ctx), current);

	const other = join(dir.path, "copy.jsonl");
	const sessionId = manager.getSessionId();
	copyFileSync(file, other);
	manager.setSessionFile(other);
	assert.equal(manager.getSessionId(), sessionId);
	assert.equal(manager.getLeafId(), id);
	assert.equal(epoch.read(ctx).priorLeaf, undefined);

	const duplicate = SessionManager.open(other, dir.path);
	const duplicateContext = { sessionManager: duplicate };
	assert.equal(epoch.read(duplicateContext).priorLeaf, undefined);
	duplicate.newSession();
	assert.equal(epoch.read(duplicateContext).priorLeaf, undefined);
});
