import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { startRoamHarness, test } from "./roam-compat-helpers.ts";

await test("Roam publishes paged notes and isolates forked notes across worker restarts", async (roam, t) => {
	const { harness, ctx } = await startRoamHarness(roam, t);
	const root = await (await harness.harness(ctx)).durable.root(ctx);
	const { PosthorseNotes } = await import("../../roam/contract.ts");
	const origin = {
		session: harness.session,
		conversation: roam.harness.conversationKey(root.id),
	};
	const list = await harness.host.get(PosthorseNotes, { ...origin, path: "" }, ctx);
	const active = await harness.host.get(PosthorseNotes, { ...origin, path: "roam.md" }, ctx);
	assert.ok(list.note && active.note);
	assert.deepEqual([list.note.value, active.note.value], [null, null]);
	using refs = new DisposableStack();
	refs.defer(() => list.release());
	refs.defer(() => active.release());

	harness.respond([
		fauxAssistantMessage(
			[fauxToolCall("notes", { op: "write", path: "roam.md", content: "roam-state-v1" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			[
				fauxToolCall("notes", { op: "read", path: "roam.md", limit: 4 }, { id: "page1" }),
				fauxToolCall("notes", { op: "read", path: "roam.md", offset: 4 }, { id: "page2" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("roam ready"),
	]);
	const settled = await harness.ask("Check posthorse in Roam", ctx);
	assert.equal(settled.status, "done");
	const results = harness.results();
	const notesWrite = results.find((item) => item.tool === "notes");
	assert.ok(notesWrite !== undefined);
	assert.equal(notesWrite.isError, false);
	const pages = results.filter((item) => item.tool === "notes" && item.text.startsWith("File:"));
	assert.deepEqual(pages.map((page) => page.text).toSorted(), [
		"File: roam.md (v1, 13 bytes)\n-state-v1\n[Showing chars 5-13 of 13]",
		"File: roam.md (v1, 13 bytes)\nroam\n[Showing chars 1-4 of 13; continue with offset 4]",
	]);
	await roam.api.until(
		list.note,
		(value) =>
			value !== null &&
			"entries" in value &&
			value.entries.some((entry) => entry.path === "roam.md"),
		ctx,
	);
	const original = await roam.api.until(
		active.note,
		(value) => value !== null && "content" in value && value.content === "roam-state-v1",
		ctx,
	);
	// Fork isolation: fork updates roam.md without changing root.
	const rootEntries = (await root.entries({}, 20, undefined, ctx)).items;
	const pageDetails = rootEntries
		.flatMap((entry) => entry.model ?? [])
		.flatMap((message) => {
			if (message.role !== "toolResult" || message.toolName !== "notes") {
				return [];
			}
			const { details } = message;
			return typeof details === "object" && details !== null && "page" in details
				? [details["page"]]
				: [];
		});
	assert.deepEqual(
		new Set(pageDetails),
		new Set([
			{ offset: 0, end: 4, total: 13 },
			{ offset: 4, end: 13, total: 13 },
		]),
	);
	const forkAt = rootEntries[0]?.id;
	assert.ok(forkAt !== undefined);
	const fork = await root.fork(forkAt, { ownership: { kind: "ownerless" } }, ctx);
	const child = await harness.host.get(
		PosthorseNotes,
		{ ...origin, conversation: roam.harness.conversationKey(fork.id), path: "roam.md" },
		ctx,
	);
	refs.defer(() => child.release());
	assert.ok(child.note);
	harness.respond([
		fauxAssistantMessage(
			[
				fauxToolCall(
					"notes",
					{ op: "write", path: "roam.md", content: "fork-only" },
					{ id: "fw1" },
				),
				fauxToolCall(
					"codemode",
					{
						code: 'return await tools.notes({ op: "write", content: "plan".repeat(1000), path: "task.md" });',
					},
					{ id: "fc1" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("fork done"),
	]);
	const forkSub = await fork.submit({ type: "input", content: "update fork note" }, ctx);
	await forkSub.wait(ctx);
	const forkResults = (await fork.entries({}, 20, undefined, ctx)).items.flatMap(
		(entry) => entry.model ?? [],
	);
	const conversation = roam.harness.conversationKey(fork.id);
	assert.partialDeepStrictEqual(
		forkResults.find((item) => item.role === "toolResult" && item.toolCallId === "fw1"),
		{ details: { conversation } },
	);
	assert.partialDeepStrictEqual(
		forkResults.find((item) => item.role === "toolResult" && item.toolCallId === "fc1"),
		{ details: { calls: [{ subject: { op: "write", path: "task.md", conversation } }] } },
	);
	await roam.api.until(
		child.note,
		(value) => value !== null && "content" in value && value.content === "fork-only",
		ctx,
	);
	assert.deepEqual(active.note.value, original);
	refs.dispose();

	// Restart worker and verify root and fork notes persisted isolated from each other.
	await harness.restart(ctx);
	harness.respond([
		fauxAssistantMessage(
			[fauxToolCall("notes", { op: "read", path: "roam.md" }, { id: "rr1" })],
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("verified root after restart"),
	]);
	await harness.ask("verify note after restart", ctx);
	const readAfterRestart = harness.results().findLast((item) => item.tool === "notes");
	assert.ok(readAfterRestart !== undefined);
	assert.equal(readAfterRestart.isError, false);
	assert.ok(
		readAfterRestart.text.includes("roam-state-v1"),
		`Expected root note content after restart, got: ${readAfterRestart.text}`,
	);
	assert.equal(readAfterRestart.text.includes("fork-only"), false);

	const reopened = await harness.harness(ctx);
	const reopenedFork = await reopened.durable.conversation(fork.id, ctx);
	assert.ok(reopenedFork !== undefined);
	harness.respond([
		fauxAssistantMessage(
			[fauxToolCall("notes", { op: "read", path: "roam.md" }, { id: "fr1" })],
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("verified fork after restart"),
	]);
	const forkReadSub = await reopenedFork.submit(
		{ type: "input", content: "verify fork note after restart" },
		ctx,
	);
	await forkReadSub.wait(ctx);
	const forkEntries = (await reopenedFork.entries({ order: "ascending" }, 200, undefined, ctx))
		.items;
	const forkReadText = forkEntries
		.flatMap((entry) => entry.model ?? [])
		.flatMap((message) =>
			message.role === "toolResult" &&
			message.toolName === "notes" &&
			message.toolCallId === "fr1"
				? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
				: [],
		)
		.join("\n");
	assert.ok(
		forkReadText.includes("fork-only"),
		`Expected fork note content, got: ${forkReadText}`,
	);
	assert.equal(forkReadText.includes("roam-state-v1"), false);
});

await test("opening Notes during worker shutdown does not subscribe to a closing Durable session", async (roam, t) => {
	const { PosthorseNotes } = await import("../../roam/contract.ts");
	const { harness, ctx } = await startRoamHarness(roam, t);
	const open = await harness.harness(ctx);
	const root = await open.durable.root(ctx);
	const subscription = t.mock.method(open.durable, "observeCommits");
	const closing = t.mock.getter(open, "closing", () => true);
	const list = await harness.host.get(
		PosthorseNotes,
		{
			session: harness.session,
			conversation: roam.harness.conversationKey(root.id),
			path: "",
		},
		ctx,
	);
	try {
		assert.deepEqual(list.note?.value, { closing: true });
		assert.equal(subscription.mock.callCount(), 0);
		assert.deepEqual(harness.errors, []);
	} finally {
		list.release();
		closing.mock.restore();
		subscription.mock.restore();
	}
});
