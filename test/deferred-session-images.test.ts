import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../index.ts";
import { NOTES_BINDING } from "../src/note-scopes.ts";
import { executeFixtureTool, loadFixture, requireValue } from "./harness.ts";
import { FIXTURE_PNG } from "./host-helpers.ts";

await test("fork startup and history search leave archived images on disk; history read recovers them", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "posthorse-deferred-images-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	mkdirSync(join(cwd, ".git"));
	const initial = SessionManager.create(cwd, cwd, { parentSession: join(cwd, "parent.jsonl") });
	const imageId = initial.appendMessage({ role: "user", content: [FIXTURE_PNG], timestamp: 1 });
	initial.appendMessage({ role: "user", content: [FIXTURE_PNG], timestamp: 2 });
	initial.appendCompaction("Image is now outside the active context.", null, 1200);
	const file = requireValue(initial.getSessionFile());
	const manager = SessionManager.open(file, cwd, cwd);
	const getEntries = t.mock.fn(manager.getEntries.bind(manager));
	const getBranch = t.mock.fn(manager.getBranch.bind(manager));
	const getEntry = t.mock.fn(manager.getEntry.bind(manager));
	const ctx = {
		cwd,
		sessionManager: {
			getHeader: manager.getHeader.bind(manager),
			getSessionDir: manager.getSessionDir.bind(manager),
			getSessionFile: manager.getSessionFile.bind(manager),
			buildSessionProjection: manager.buildSessionProjection.bind(manager),
			getEntries,
			getBranch,
			getEntry,
		},
		getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
	};
	const { extension, runtime } = await loadFixture(
		createPosthorse(() => ({ enabled: true, reserveTokens: 16_384 })),
	);
	const appended: string[] = [];
	runtime.appendEntry = (customType) => {
		appended.push(customType);
	};

	// On Fitch Pi an eager read of the archived image now fails when it opens the journal.
	const displaced = `${file}.displaced`;
	renameSync(file, displaced);
	for (const start of requireValue(extension.handlers.get("session_start"))) {
		await start({ type: "session_start" }, ctx);
	}
	assert.deepEqual(appended, [NOTES_BINDING]);
	assert.ok(getEntries.mock.callCount() > 0);
	for (const call of getEntries.mock.calls) {
		assert.deepEqual(call.arguments, [{ images: "defer" }]);
	}
	assert.deepEqual(
		getBranch.mock.calls.map((call) => call.arguments),
		[[undefined, { images: "defer" }]],
	);

	const match = await executeFixtureTool(
		extension,
		"history",
		{ op: "search", query: "image/png" },
		ctx,
	);
	assert.match(JSON.stringify(match.content), /\[1 image: image\/png\]/u);
	assert.deepEqual(getBranch.mock.calls.at(-1)?.arguments, [undefined, { images: "defer" }]);

	renameSync(displaced, file);
	const read = await executeFixtureTool(extension, "history", { op: "read", id: imageId }, ctx);
	assert.deepEqual(read.content.slice(1), [FIXTURE_PNG]);
	assert.deepEqual(
		getEntry.mock.calls.map((call) => call.arguments),
		[[imageId]],
	);
	for (const call of getBranch.mock.calls) {
		assert.deepEqual(call.arguments, [undefined, { images: "defer" }]);
	}
});

await test("legacy provenance scan handles deeply nested toolResult details with base64 images", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "posthorse-deep-legacy-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	mkdirSync(join(cwd, ".git"));
	const parentFile = join(cwd, "legacy-parent.jsonl");
	const nestedJson = `${"[".repeat(5000)}"leaf"${"]".repeat(5000)}`;
	const imageData = "QUJD".repeat(100);
	const parentHeader = JSON.stringify({
		type: "session",
		version: 3,
		id: "legacy-parent",
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd,
	});
	const deepTool = `{"type":"message","id":"deep-tool","parentId":null,"timestamp":"2026-01-01T00:00:01.000Z","message":{"role":"toolResult","toolCallId":"call-1","toolName":"read","isError":false,"timestamp":1,"details":${nestedJson},"content":[{"type":"image","mimeType":"image/png","data":"${imageData}"}]}}`;
	writeFileSync(parentFile, `${parentHeader}\n${deepTool}\n`);

	const child = SessionManager.create(cwd, cwd, { parentSession: parentFile });
	child.appendMessage({ role: "user", content: "hi", timestamp: 2 });
	const ctx = {
		cwd,
		sessionManager: child,
		getContextUsage: () => ({ tokens: 100, contextWindow: 100_000, percent: 0.1 }),
	};
	const { extension, runtime } = await loadFixture(
		createPosthorse(() => ({ enabled: true, reserveTokens: 16_384 })),
	);
	const appended: string[] = [];
	runtime.appendEntry = (customType) => {
		appended.push(customType);
	};
	for (const start of requireValue(extension.handlers.get("session_start"))) {
		await start({ type: "session_start" }, ctx);
	}
	assert.ok(appended.includes(NOTES_BINDING));
});
