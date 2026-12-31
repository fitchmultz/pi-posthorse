import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import { FIXTURE_PNG, registerDump, textOf, toolResults, toolTurn } from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import { isRecord } from "../../src/core-contracts.ts";
import { boundaries, fixture, toolResult, overflow } from "./official-host-helpers.ts";

await test("history explains search and read paging through Pi's tool validation", async (t) => {
	const h = await fixture(t, { fileExtension: true });
	const body = `PAGING_NEWER ${"x".repeat(45_000)} PAGING_END`;
	h.sessionManager.appendMessage({ role: "user", content: "PAGING_HIT first", timestamp: 1 });
	h.sessionManager.appendMessage({ role: "user", content: "PAGING_HIT second", timestamp: 2 });
	const id = h.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: body }, FIXTURE_PNG],
		timestamp: 3,
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Test the history paging contract." })),
		toolTurn(fauxToolCall("history", { op: "search", query: "PAGING_HIT", limit: 51 })),
		toolTurn(fauxToolCall("history", { op: "search", query: "PAGING_HIT", limit: 1 })),
		() => {
			const result = toolResult(h, "history");
			assert.equal(result.isError, false);
			assert.match(textOf(result), /PAGING_HIT second/);
			assert.doesNotMatch(textOf(result), /PAGING_HIT first/);
			const cursor = requireValue(
				textOf(result).match(/continue with cursor "([^"]+)"/)?.[1],
			);
			return toolTurn(
				fauxToolCall("history", { op: "search", query: "PAGING_HIT", limit: 1, cursor }),
			);
		},
		toolTurn(
			fauxToolCall("history", { op: "read", id }),
			fauxToolCall("history", { op: "read", id, limit: 12_000 }),
		),
		() => {
			const result = toolResult(h, "history");
			assert.match(textOf(result), /PAGING_NEWER/);
			assert.doesNotMatch(textOf(result), /PAGING_END/);
			const next = requireValue(
				textOf(result).match(/and offset (\d+) and imageOffset (\d+)\./),
			);
			return toolTurn(
				fauxToolCall("history", {
					op: "read",
					id,
					offset: Number(next[1]),
					imageOffset: Number(next[2]),
				}),
			);
		},
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Verify history paging.");
	const [badSearch, , nextSearch, plainRead, withLimit, finalRead] = toolResults(
		h.sessionManager,
		"history",
	);
	assert.equal(requireValue(plainRead).isError, false);
	const { footerLength } = record(plainRead?.details);
	assert.ok(typeof footerLength === "number");
	const limitHint =
		"\n[Omit limit for history read. It sets the search result count, not the read page size.]";
	const read = requireValue(withLimit);
	assert.equal(read.isError, false);
	assert.equal(textOf(read), textOf(plainRead) + limitHint);
	assert.deepEqual(
		read.content.filter((part) => part.type === "image"),
		[FIXTURE_PNG],
	);
	assert.equal(record(read.details)["footerLength"], footerLength + limitHint.length);
	assert.equal(requireValue(badSearch).isError, true);
	assert.match(textOf(badSearch), /history search limit must be between 1 and 50/i);
	assert.match(textOf(nextSearch), /PAGING_HIT first/);
	assert.equal(requireValue(finalRead).isError, false);
	assert.match(textOf(finalRead), /PAGING_END/);
	assert.doesNotMatch(textOf(finalRead), /More remains/);
	assert.deepEqual(
		requireValue(finalRead).content.map((part) => part.type),
		["text"],
	);
});

await test("automatic handoff preserves projected edits and marks compactions as history windows", async (t) => {
	const h = await fixture(t, {
		extension: registerDump,
		seed(manager) {
			const id = manager.appendMessage({
				role: "user",
				content: "PRIVATE_ORIGINAL",
				timestamp: Date.now(),
			});
			manager.appendContextEdit(id, { content: "APPROVED_REPLACEMENT" });
		},
	});
	// The fresh window's own boundary is in context, so read it rather than search for it.
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		() =>
			toolTurn(
				fauxToolCall("history", { op: "read", id: requireValue(boundaries(h)[0]).id }),
			),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Inspect only.");
	assert.match(requireValue(boundaries(h)[0]).summary, /APPROVED_REPLACEMENT/);
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /PRIVATE_ORIGINAL/);
	assert.match(
		textOf(toolResult(h, "history")),
		new RegExp(
			`\\[window ${requireValue(boundaries(h)[0]).id}\\] \\[${requireValue(boundaries(h)[0]).id}\\]`,
		),
	);
});

await test("history recovers the image and paged text from an oversized receipt after rollover", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 0,
		extension: (pi) => registerDump(pi, { image: FIXTURE_PNG, size: 200_000 }),
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			assert.ok(ctx.messages.some((message) => message.role === "toolResult"));
			return fauxAssistantMessage("p".repeat(400_000), { stopReason: "length" });
		},
	]);
	await h.session.prompt("Inspect the large receipt.");
	const entry = requireValue(
		h.sessionManager
			.getBranch()
			.find(
				(candidate) =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolName === "dump",
			),
	);
	h.faux.setResponses([
		(ctx) => {
			const { summary } = requireValue(boundaries(h)[0]);
			assert.ok(summary.includes(`history read id ${entry.id}`));
			assert.ok(!JSON.stringify(ctx.messages).includes(FIXTURE_PNG.data));
			return toolTurn(fauxToolCall("history", { op: "read", id: entry.id }));
		},
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Recover the full receipt.");
	const read = toolResult(h, "history");
	assert.deepEqual(
		read.content.filter((part) => part.type === "image"),
		[FIXTURE_PNG],
	);
	assert.match(textOf(read), /\[toolResult\] DUMP_HEAD/);
	assert.match(textOf(read), /More remains; call history read/);
});

await test("same-boundary replacement and custom-message references recover committed text and images", async (t) => {
	const replacement = (kind: string): (ImageContent | { type: "text"; text: string })[] => [
		{ type: "text", text: `${kind}_START ${"r".repeat(15_000)} ${kind}_END` },
		FIXTURE_PNG,
	];
	let ownerId: string | undefined, toolId: string | undefined, handoff: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			ownerId = manager.appendMessage({
				role: "user",
				content: "PRIVATE_BEFORE_REPLACEMENT",
				timestamp: Date.now(),
			});
		},
		extension(pi) {
			registerDump(pi);
			pi.on("turn_end", (event) => {
				if (!event.toolResults.some((entry) => entry.toolName === "dump")) {
					return;
				}
				toolId = requireValue(event.toolResultEntryIds[0]);
				return {
					entries: [
						...event.entries,
						{
							type: "context_edit",
							targetId: requireValue(ownerId),
							replacement: { content: replacement("OWNER") },
						},
						{
							type: "context_edit",
							targetId: requireValue(toolId),
							replacement: { content: replacement("TOOL") },
						},
						{
							type: "custom_message",
							customType: "review-draft",
							display: true,
							content: replacement("CUSTOM"),
						},
					],
				};
			});
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			// Let the model see the edited media before pressure makes the receipts historical.
			const request = JSON.stringify(ctx.messages);
			assert.doesNotMatch(request, /PRIVATE_BEFORE_REPLACEMENT/);
			for (const kind of ["OWNER", "TOOL", "CUSTOM"]) {
				assert.match(request, new RegExp(`${kind}_START`));
			}
			return fauxAssistantMessage("p".repeat(600_000), { stopReason: "length" });
		},
		() => {
			handoff = requireValue(boundaries(h)[0]).summary;
			assert.doesNotMatch(handoff, /entry unknown|PRIVATE_BEFORE_REPLACEMENT/);
			const committed = h.sessionManager
				.getBranch()
				.filter(
					(entry) =>
						(entry.type === "context_edit" &&
							[ownerId, toolId].includes(entry.targetId)) ||
						(entry.type === "custom_message" && entry.customType === "review-draft"),
				)
				.map((entry) => entry.id);
			assert.equal(committed.length, 3);
			for (const id of committed) {
				assert.match(handoff, new RegExp(`history read id ${id}`));
			}
			assert.doesNotMatch(
				handoff,
				/history search query/,
				"native hook sees committed IDs, not draft locators",
			);
			return toolTurn(...committed.map((id) => fauxToolCall("history", { op: "read", id })));
		},
		fauxAssistantMessage("Recovered replacement evidence."),
	]);
	await h.session.prompt("Inspect only, then recover the full boundary evidence.");
	await h.session.prompt("Read the committed receipts.");
	assert.ok(handoff !== undefined && handoff.length > 0);
	const reads = toolResults(h.sessionManager, "history").filter(
		(message) => isRecord(message.details) && message.details["kind"] === "history-read",
	);
	assert.equal(reads.length, 3);
	for (const kind of ["OWNER", "TOOL", "CUSTOM"]) {
		const read = reads.find((message) => textOf(message).includes(`${kind}_START`));
		assert.ok(read, kind);
		assert.match(textOf(read), new RegExp(`${kind}_END`));
		assert.deepEqual(
			read.content.filter((part) => part.type === "image"),
			[FIXTURE_PNG],
		);
	}
	assert.match(handoff, /middle omitted/);
});

await test("cooperating boundary entries and continuation survive automatic rollover", async (t) => {
	let ownerId: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			ownerId = manager.appendMessage({
				role: "user",
				content: "PRIVATE_BEFORE_EDIT",
				timestamp: Date.now(),
			});
		},
		extension(pi) {
			pi.on("turn_end", (event) => {
				if (!textOf(event.message).startsWith("LARGE_COMPLETED_RESPONSE")) {
					return;
				}
				return {
					entries: [
						...event.entries,
						{
							type: "custom",
							customType: "other-extension-state",
							data: { preserved: true },
						},
						{
							type: "context_edit",
							targetId: requireValue(ownerId),
							replacement: { content: "REPLACED_OWNER_INPUT" },
						},
						{
							type: "custom_message",
							customType: "continue-request",
							display: true,
							content: "Continue the inspection.",
						},
					],
					continue: true,
				};
			});
		},
	});
	h.faux.setResponses([
		fauxAssistantMessage(`LARGE_COMPLETED_RESPONSE ${"x".repeat(600_000)}`),
		fauxAssistantMessage("Continuation preserved."),
	]);
	await h.session.prompt("Continue after the boundary.");
	assert.equal(h.faux.state.callCount, 2);
	assert.equal(boundaries(h).length, 1);
	assert.match(requireValue(boundaries(h)[0]).summary, /REPLACED_OWNER_INPUT/);
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /PRIVATE_BEFORE_EDIT/);
	assert.ok(
		h.sessionManager
			.getBranch()
			.some((entry) => "customType" in entry && entry.customType === "other-extension-state"),
	);
	assert.ok(
		h.sessionManager
			.getBranch()
			.some((entry) => entry.type === "context_edit" && entry.targetId === ownerId),
	);
});

await test("later turn_end replacements are read live by automatic recovery", async (t) => {
	let ownerId: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			ownerId = manager.appendMessage({
				role: "user",
				content: "PRIVATE_LATE_SOURCE",
				timestamp: Date.now(),
			});
		},
		extension: registerDump,
		afterExtension(pi) {
			pi.on("turn_end", (event) =>
				event.toolResults.length > 0
					? {
							entries: [
								...event.entries,
								{
									type: "context_edit",
									targetId: requireValue(ownerId),
									replacement: { content: "APPROVED_LATE_SOURCE" },
								},
							],
						}
					: undefined,
			);
		},
	});
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("Done.")]);
	await h.session.prompt("Inspect only.");
	assert.equal(boundaries(h).length, 1);
	assert.match(requireValue(boundaries(h)[0]).summary, /APPROVED_LATE_SOURCE/);
	assert.doesNotMatch(requireValue(boundaries(h)[0]).summary, /PRIVATE_LATE_SOURCE/);
});

await test("eligible overflow retry (keepRecentTokens=1) preserves later metadata and settlement drafts", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 1,
		extension(pi) {
			pi.on("agent_before_settle", (event) => ({
				entries: [
					...event.entries,
					{ type: "custom", customType: "other-settlement-state" },
				],
			}));
		},
		afterExtension(pi) {
			pi.on("turn_end", (event) => ({
				entries: [...event.entries, { type: "custom", customType: "after-turn-metadata" }],
			}));
		},
	});
	h.faux.setResponses([overflow(), fauxAssistantMessage("Recovered with other extensions.")]);
	await h.session.prompt("Recover the failed request.");
	assert.equal(h.faux.state.callCount, 2);
	const entries = h.sessionManager.getBranch();
	assert.ok(
		entries.some((entry) => "customType" in entry && entry.customType === "posthorse-boundary"),
	);
	assert.ok(
		entries.some(
			(entry) => "customType" in entry && entry.customType === "other-settlement-state",
		),
	);
	assert.equal(
		entries.filter(
			(entry) => "customType" in entry && entry.customType === "after-turn-metadata",
		).length,
		2,
	);
});
