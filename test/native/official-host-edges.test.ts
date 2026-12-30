import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type {
	SessionManager,
	ExtensionAPI,
	SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type FauxResponseFactory,
	type Model,
	type ImageContent,
	type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
	FIXTURE_PNG,
	messageEntry,
	registerDump,
	textOf,
	toolResults,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { record, requireValue } from "../harness.ts";
import { isRecord } from "../../src/core-contracts.ts";
import { boundaries, fixture, overflow, toolResult } from "./official-host-helpers.ts";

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
			fauxToolCall("history", { op: "read", id, limit: 1 }),
			fauxToolCall("history", { op: "read", id, limit: 12_000 }),
		),
		() => {
			const reads = toolResults(h.sessionManager, "history");
			const large = requireValue(reads.at(-1));
			const result = large.isError ? requireValue(reads.at(-3)) : large;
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
	const [badSearch, , nextSearch, plainRead, smallRead, largeRead, finalRead] = toolResults(
		h.sessionManager,
		"history",
	);
	assert.equal(requireValue(plainRead).isError, false);
	const plainDetails = record(plainRead?.details);
	const { footerLength } = plainDetails;
	assert.ok(typeof footerLength === "number");
	const limitHint =
		"\n[Omit limit for history read. It sets the search result count, not the read page size.]";
	for (const read of [requireValue(smallRead), requireValue(largeRead)]) {
		assert.equal(read.isError, false, textOf(read));
		assert.equal(textOf(read), textOf(plainRead) + limitHint);
		assert.deepEqual(
			read.content.filter((part) => part.type === "image"),
			[FIXTURE_PNG],
		);
		assert.deepEqual(read.details, {
			...plainDetails,
			footerLength: footerLength + limitHint.length,
		});
	}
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

await test("native terminating batch keeps its receipt without a reset or unsolicited request", async (t) => {
	const h = await fixture(t, { extension: (pi) => registerDump(pi, { terminate: true }) });
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("MUST_NOT_RUN")]);
	await h.session.prompt("Read the output and stop.");
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 1);
	let next: string | undefined;
	h.faux.setResponses([
		(ctx) => {
			next = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Resumed.");
		},
	]);
	await h.session.prompt("Continue after that receipt.");
	assert.ok(next !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(h.faux.state.callCount, 2, "no summary request or unsolicited continuation");
	assert.match(next, /DUMP_HEAD/);
	assert.match(textOf(toolResult(h, "dump")), /DUMP_TAIL/);
});

const ordinaryStops: readonly AssistantMessage["stopReason"][] = ["error", "aborted"];
for (const stopReason of ordinaryStops) {
	await test(`ordinary ${stopReason} does not trigger a Posthorse reset`, async (t) => {
		const h = await fixture(t);
		h.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason,
				errorMessage: stopReason === "error" ? "HTTP 529 overloaded" : "cancelled",
			}),
		]);
		await h.session.prompt("Do not lose this input.");
		assert.equal(boundaries(h).length, 0);
		assert.equal(h.faux.state.callCount, 1);
	});
}

await test("disabled live settings suppress automatic rollover and reminders but retain explicit reset", async (t) => {
	const h = await fixture(t, {
		enabled: false,
		extension: (pi) => registerDump(pi, { size: 340_000 }),
	});
	let oversized: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			oversized = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Inspect the output.");
	assert.ok(oversized !== undefined);
	assert.equal(boundaries(h).length, 0);
	assert.ok(oversized.length > 340_000, "above the rollover line but within physical capacity");
	assert.match(oversized, /Pi compaction is disabled/);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", {})),
		fauxAssistantMessage("Fresh."),
	]);
	await h.session.prompt("Start fresh.");
	assert.equal(boundaries(h).length, 1);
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

await test("note publication retains symlinks/modes, serializes write+append, and propagates failure", async (t) => {
	const h = await fixture(t);
	const dir = join(h.cwd, ".pi", "notes");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "target.md"), "old");
	chmodSync(join(dir, "target.md"), 0o640);
	symlinkSync("target.md", join(dir, "alias.md"));
	symlinkSync("new-target.md", join(dir, "dangling.md"));
	mkdirSync(join(dir, "directory"));
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "alias.md", content: "new" }),
			fauxToolCall("notes", { op: "append", path: "alias.md", content: "tail" }),
			fauxToolCall("notes", { op: "write", path: "dangling.md", content: "created" }),
			fauxToolCall("notes", {
				op: "write",
				path: "n".repeat(250),
				content: "long filename",
			}),
		),
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "directory", content: "failure" }),
			fauxToolCall("new_context", { handoff: "MUST_NOT_COMMIT" }),
		),
		fauxAssistantMessage("Failed publication reported."),
	]);
	await h.session.prompt("Update notes.");
	assert.equal(readFileSync(join(dir, "target.md"), "utf8"), "new\ntail\n");
	assert.equal(readFileSync(join(dir, "new-target.md"), "utf8"), "created");
	assert.equal(readFileSync(join(dir, "n".repeat(250)), "utf8"), "long filename");
	assert.equal(lstatSync(join(dir, "alias.md")).isSymbolicLink(), true);
	assert.equal(lstatSync(join(dir, "target.md")).mode & 0o777, 0o640);
	assert.equal(toolResult(h, "notes").isError, true);
	assert.equal(boundaries(h).length, 0);
	assert.equal(
		readdirSync(dir).some((name) => name.endsWith(".tmp")),
		false,
	);
	const temporary = join(dir, ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp");
	writeFileSync(temporary, "unpublished checkpoint");
	writeFileSync(join(dir, ".posthorse-user.tmp"), "user checkpoint");
	h.faux.setResponses([
		toolTurn(fauxToolCall("notes", { op: "list" })),
		fauxAssistantMessage("Listed notes."),
	]);
	await h.session.prompt("List notes.");
	assert.doesNotMatch(textOf(toolResult(h, "notes")), /98acee24/);
	assert.match(textOf(toolResult(h, "notes")), /\.posthorse-user\.tmp/);
	h.faux.setResponses([
		toolTurn(fauxToolCall("notes", { op: "search", query: "checkpoint" })),
		fauxAssistantMessage("Searched notes."),
	]);
	await h.session.prompt("Search notes.");
	assert.doesNotMatch(textOf(toolResult(h, "notes")), /unpublished checkpoint/);
	assert.match(textOf(toolResult(h, "notes")), /user checkpoint/);
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", {
				op: "list",
				path: ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp",
			}),
		),
		fauxAssistantMessage("Listed selected file."),
	]);
	await h.session.prompt("List the selected temporary file.");
	assert.match(textOf(toolResult(h, "notes")), /\(no notes in .*\)$/);
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", {
				op: "read",
				path: ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp",
			}),
		),
		fauxAssistantMessage("Inspected leftover."),
	]);
	await h.session.prompt("Inspect the leftover explicitly.");
	assert.match(textOf(toolResult(h, "notes")), /unpublished checkpoint/);
	assert.equal(readFileSync(temporary, "utf8"), "unpublished checkpoint");
});

await test("default file extension keeps guidance, reminders and explicit reset despite malformed disk settings", async (t) => {
	const h = await fixture(t, { fileExtension: true, settingsFile: "{malformed" });
	const settingsErrors = h.settingsManager.drainErrors();
	assert.ok(
		settingsErrors.length >= 1,
		"Expected malformed disk settings.json to record a load error",
	);
	for (const settingsError of settingsErrors) {
		assert.equal(settingsError.scope, "global");
		assert.ok(settingsError.error instanceof SyntaxError);
	}
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Checkpoint received.");
		},
	]);
	await h.session.prompt("p".repeat(305_000));
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.match(getCurrentSystemPrompt(request), /Automatic context management \(Posthorse\)/);
	}
	assert.match(JSON.stringify(requests[1]), /Routine task-note update\./);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			).length,
		1,
	);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Live settings test." })),
		fauxAssistantMessage("Fresh."),
	]);
	await h.session.prompt("Start fresh.");
	assert.equal(boundaries(h).length, 1);
});

await test("default policy follows runtime and per-model overrides for guidance, budget and reminders", async (t) => {
	const h = await fixture(t, {
		fileExtension: true,
		settingsFile: JSON.stringify({ compaction: { enabled: true, reserveTokens: 90_000 } }),
		enabled: false,
	});
	assert.deepEqual(h.settingsManager.drainErrors(), []);
	h.faux.setResponses([
		toolTurn(fauxToolCall("get_context_remaining", {})),
		fauxAssistantMessage("Disabled."),
	]);
	await h.session.prompt("Read the disabled budget.");
	assert.match(textOf(toolResult(h, "get_context_remaining")), /Automatic rollover is disabled/);
	h.settingsManager.applyOverrides({
		compaction: {
			enabled: true,
			reserveTokens: 1_000,
			modelOverrides: { "faux/official-posthorse": { reserveTokens: 32_000 } },
		},
	});
	const requests: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			requests.push(ctx.messages);
			return toolTurn(fauxToolCall("get_context_remaining", {}));
		},
		(ctx) => {
			requests.push(ctx.messages);
			return fauxAssistantMessage("Checkpoint received.");
		},
	]);
	await h.session.prompt("p".repeat(240_000));
	for (const request of requests) {
		assert.match(getCurrentSystemPrompt(request), /rollover line is 68,001 tokens/);
	}
	assert.match(textOf(toolResult(h, "get_context_remaining")), /line at 68,001/);
	assert.match(JSON.stringify(requests), /Routine task-note update\./);
	assert.equal(
		h.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			).length,
		1,
	);
	assert.equal(boundaries(h).length, 0);
});

await test("queued input arrives unchanged after native automatic rollover", async (t) => {
	const h = await fixture(t, {
		contextWindow: 32_000,
		reserveTokens: 1_000,
		extension(pi) {
			pi.registerTool({
				name: "queue_dump",
				label: "Queue dump",
				description: "Queue input and emit output",
				parameters: { type: "object", properties: {} },
				async execute() {
					await session.steer(`QUEUED_OWNER_INPUT ${"q".repeat(80_000)}`);
					return { content: [{ type: "text", text: "d".repeat(150_000) }], details: {} };
				},
			});
		},
	});
	const session = h.session;
	let next: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("queue_dump", {})),
		(ctx) => {
			next = ctx.messages;
			return fauxAssistantMessage("Done.");
		},
	]);
	await session.prompt(`ORIGINAL_OWNER ${"a".repeat(12_000)}`);
	assert.ok(next !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.ok(requireValue(boundaries(h)[0]).summary.length < 20_000);
	assert.ok(
		next.some((message) => textOf(message) === `QUEUED_OWNER_INPUT ${"q".repeat(80_000)}`),
	);
	assert.equal(h.faux.state.callCount, 2);
});

await test("oversized incoming input obeys the selected host's preflight boundary", async (t) => {
	const h = await fixture(t);
	let first: string | undefined, retry: string | undefined;
	const input = `OVERSIZED_FRESH_INPUT ${"p".repeat(600_000)} OVERSIZED_OWNER_TAIL`;
	h.faux.setResponses([
		(ctx) => {
			first = JSON.stringify(ctx.messages);
			return overflow();
		},
		(ctx) => {
			retry = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("Recovered after provider rejection.");
		},
	]);
	await h.session.prompt(input);
	assert.ok(first !== undefined);
	assert.ok(retry !== undefined);
	assert.match(
		requireValue(boundaries(h)[0]).summary,
		/OVERSIZED_FRESH_INPUT[\s\S]*OVERSIZED_OWNER_TAIL/,
	);
	assert.ok(first.includes(input), "native input remains unchanged before provider recovery");
	assert.ok(first.length > 600_000);
	assert.ok(retry.length < 30_000);
	assert.equal(boundaries(h).length, 1);
	assert.equal(h.faux.state.callCount, 2);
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

for (const trigger of ["user", "custom"]) {
	await test(`resumed over-budget ${trigger} run respects native preflight without a summary request`, async (t) => {
		let api: ExtensionAPI | undefined;
		const trace: string[] = [];
		const persisted = "persisted ".repeat(70_000);
		const seed = (manager: SessionManager, model: Model<string>) => {
			manager.appendMessage({
				role: "user",
				content: persisted,
				timestamp: Date.now(),
			});
			manager.appendMessage({
				...fauxAssistantMessage("Prior response."),
				provider: model.provider,
				model: model.id,
				api: model.api,
				usage: {
					input: 150_000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150_010,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		};
		const h = await fixture(t, {
			seed: trigger === "user" ? seed : undefined,
			extension(pi) {
				api = pi;
				pi.on("before_agent_start", (event) => {
					trace.push(`${event.messageType}_start`);
				});
				pi.on("session_before_compact", () => {
					trace.push("compact");
				});
			},
		});
		if (trigger === "custom") {
			h.faux.setResponses([fauxAssistantMessage("Initial run completed.")]);
			await h.session.prompt("Complete the initial run before custom delivery.");
			seed(h.sessionManager, h.faux.getModel());
			h.session.refreshContext();
			trace.length = 0;
		}
		h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const requests: TranscriptMessages[] = [];
		h.faux.setResponses(
			Array.from({ length: 5 }, (): FauxResponseFactory => (ctx) => {
				trace.push("request");
				requests.push(structuredClone(ctx.messages));
				return fauxAssistantMessage("New run completed.");
			}),
		);
		const input =
			trigger === "user"
				? `NEW_OWNER_AFTER_PREFLIGHT ${"q".repeat(100_000)}`
				: "NEW_CUSTOM_AFTER_PREFLIGHT: background work completed.";
		if (trigger === "user") {
			await h.session.prompt(input);
		} else {
			requireValue(api).sendMessage(
				{ customType: "background-completion", content: input, display: true },
				{ triggerTurn: true },
			);
			await h.session.waitForIdle();
		}
		assert.deepEqual(trace, ["compact", `${trigger}_start`, "request"]);
		assert.equal(
			requests.length,
			1,
			"the only provider request delivers the input, not a summary",
		);
		assert.equal(h.faux.state.callCount, trigger === "user" ? 1 : 2);
		assert.equal(boundaries(h).length, 1);
		const boundary = requireValue(boundaries(h)[0]);
		assert.ok(boundary.summary.length <= 20_000);
		assert.equal(boundary.usage, undefined, "no summary-model usage");
		assert.match(boundary.summary, /persisted/);
		assert.ok(!boundary.summary.includes(input));
		const request = requireValue(requests[0]);
		assert.equal(request.filter((message) => textOf(message) === persisted).length, 0);
		assert.equal(request.filter((message) => textOf(message) === input).length, 1);
		if (trigger === "custom") {
			assert.ok(JSON.stringify(requests[0]).length < 30_000);
			assert.equal(
				h.sessionManager
					.getBranch()
					.filter(
						(entry) =>
							"customType" in entry && entry.customType === "background-completion",
					).length,
				1,
			);
		}
	});
}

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

for (const signal of ["active turn", "compaction"]) {
	await test(`automatic cancellation checks the ${signal} signal before its sentinel`, async (t) => {
		let intercepted = 0;
		const h = await fixture(t, {
			keepRecentTokens: 1,
			extension(pi) {
				pi.on("session_before_compact", (_event, ctx) => {
					intercepted++;
					if (signal === "active turn") {
						ctx.abort();
					} else {
						session.abortCompaction();
					}
				});
			},
		});
		const session = h.session;
		h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
		await session.prompt("Keep the original.");
		assert.equal(intercepted, 1);
		assert.equal(h.faux.state.callCount, 1);
		assert.equal(boundaries(h).length, 0);
		assert.ok(
			!h.sessionManager
				.getBranch()
				.some(
					(entry) => "customType" in entry && entry.customType === "posthorse-boundary",
				),
		);
	});
}

for (const cancellation of ["cancel result", "abort"]) {
	await test(`a later compaction ${cancellation} leaves only an invisible sentinel and no reset`, async (t) => {
		const h = await fixture(t, {
			keepRecentTokens: 1,
			afterExtension(pi) {
				pi.on("session_before_compact", (_event, ctx) => {
					if (cancellation === "abort") {
						ctx.abort();
					} else {
						return { cancel: true };
					}
					return;
				});
			},
		});
		h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_RUN")]);
		await h.session.prompt("RETAIN_THIS_OWNER");
		assert.equal(h.faux.state.callCount, 1);
		assert.equal(boundaries(h).length, 0);
		assert.equal(
			h.sessionManager
				.getBranch()
				.filter(
					(entry) => "customType" in entry && entry.customType === "posthorse-boundary",
				).length,
			1,
		);
		const projection = JSON.stringify(h.sessionManager.buildSessionContext().messages);
		assert.match(projection, /RETAIN_THIS_OWNER/);
		assert.doesNotMatch(projection, /posthorse-boundary/);
	});
}

await test("automatic recovery uses event settings even when proactive settings disagree", async (t) => {
	let guidance: string | undefined;
	const h = await fixture(t, {
		extension: registerDump,
		getPolicy: () => ({ enabled: false, reserveTokens: 99_999 }),
	});
	h.faux.setResponses([
		(ctx) => {
			guidance = getCurrentSystemPrompt(ctx.messages);
			return toolTurn(fauxToolCall("dump", {}), fauxToolCall("get_context_remaining", {}));
		},
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("The native host still enables compaction.");
	assert.ok(guidance !== undefined);
	assert.equal(boundaries(h).length, 1);
	assert.equal(record(requireValue(boundaries(h)[0]).details)["reason"], "threshold");
	assert.equal(h.faux.state.callCount, 2);
	assert.match(guidance, /disabled in the available settings/);
	assert.match(
		textOf(toolResult(h, "get_context_remaining")),
		/disabled in the available settings/,
	);
});

await test("unexpected recovery-builder failure cancels instead of falling through to a summarizer", async (t) => {
	const reported: unknown[] = [];
	t.mock.method(console, "error", (message: unknown) => {
		reported.push(message);
	});
	const h = await fixture(t, {
		keepRecentTokens: 1,
		extension(pi) {
			pi.on("session_before_compact", (_event, ctx) => {
				t.mock.method(
					ctx.sessionManager,
					"buildSessionProjection",
					() => {
						throw new Error("INJECTED_PROJECTION_FAILURE");
					},
					{ times: 1 },
				);
			});
		},
	});
	h.faux.setResponses([overflow(), fauxAssistantMessage("MUST_NOT_SUMMARIZE")]);
	await h.session.prompt("Preserve this request.");
	assert.equal(h.faux.state.callCount, 1);
	assert.equal(boundaries(h).length, 0);
	assert.ok(
		!h.sessionManager
			.getBranch()
			.some((entry) => "customType" in entry && entry.customType === "posthorse-boundary"),
	);
	assert.match(reported.join("\n"), /rollover cancelled: INJECTED_PROJECTION_FAILURE/);
});

await test("unsupported automatic budget deliberately keeps native model summarization", async (t) => {
	const h = await fixture(t, { contextWindow: 20_000, keepRecentTokens: 1 });
	h.faux.setResponses([
		fauxAssistantMessage("Partial.", { stopReason: "length" }),
		fauxAssistantMessage("NATIVE_UNSUPPORTED_SUMMARY"),
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Keep native fallback for this small budget.");
	assert.equal(boundaries(h).length, 0);
	assert.equal(h.faux.state.callCount, 3);
	const native = requireValue(
		h.sessionManager.getBranch().find((entry) => entry.type === "compaction"),
	);
	assert.match(native.summary, /NATIVE_UNSUPPORTED_SUMMARY/);
	assert.equal(native.fromHook, false);
});

for (const reason of ["overflow", "length"]) {
	await test(`tiny ${reason} obeys native recovery eligibility with default keepRecentTokens`, async (t) => {
		let intercepted = 0;
		const h = await fixture(t, {
			extension(pi) {
				pi.on("session_before_compact", () => {
					intercepted++;
				});
			},
		});
		h.faux.setResponses([
			reason === "overflow"
				? overflow()
				: fauxAssistantMessage("Partial.", { stopReason: "length" }),
			fauxAssistantMessage("MUST_NOT_RUN"),
		]);
		await h.session.prompt("Tiny input.");
		assert.equal(intercepted, 0, "native preparation declines a tiny span");
		assert.equal(boundaries(h).length, 0);
		assert.equal(h.faux.state.callCount, 1);
	});
}

for (const keepRecentTokens of [20_000, 1]) {
	for (const start of ["automatic", "explicit"]) {
		for (const size of [350_000, 450_000]) {
			await test(`fresh-window threshold protects the next request (${start}, ${size} chars, keepRecentTokens=${keepRecentTokens})`, async (t) => {
				const h = await fixture(t, {
					keepRecentTokens,
					extension(pi) {
						registerDump(pi, { size: start === "automatic" ? [600_000, size] : size });
					},
				});
				let third: TranscriptMessages | undefined;
				h.faux.setResponses([
					toolTurn(
						start === "automatic"
							? fauxToolCall("dump", {})
							: fauxToolCall("new_context", {
									handoff: "Continue inspecting the next output.",
								}),
					),
					toolTurn(fauxToolCall("dump", {})),
					(ctx) => {
						third = ctx.messages;
						return ctx.messages.some(
							(message) =>
								message.role === "toolResult" && textOf(message).length > size,
						) && size === 450_000
							? overflow()
							: fauxAssistantMessage("Done.");
					},
				]);
				await h.session.prompt("Inspect two outputs.");
				assert.ok(third);
				assert.equal(third.filter((message) => message.role !== "system").length, 1);
				assert.ok(!third.some((message) => message.role === "toolResult"));
				assert.equal(boundaries(h).length, 2);
				assert.equal(
					record(requireValue(boundaries(h)[0]).details)["reason"],
					start === "automatic" ? "threshold" : "explicit",
				);
				assert.equal(record(requireValue(boundaries(h)[1]).details)["reason"], "threshold");
				assert.match(requireValue(boundaries(h)[1]).summary, /DUMP_HEAD/);
				assert.match(requireValue(boundaries(h)[1]).summary, /DUMP_TAIL/);
				assert.equal(h.faux.state.callCount, 3);
				const last = messageEntry(
					h.sessionManager
						.getBranch()
						.findLast(
							(entry) =>
								entry.type === "message" && entry.message.role === "assistant",
						),
				).message;
				assert.ok(last.role === "assistant");
				assert.equal(last.stopReason, "stop");
			});
		}
	}
}

for (const unavailable of ["unknown usage", "disabled policy"]) {
	await test(`fresh-window fallback skips ${unavailable}`, async (t) => {
		const h = await fixture(t, {
			extension(pi) {
				registerDump(pi, { size: 350_000 });
				pi.on("turn_end", (event, ctx) => {
					if (event.toolResults.some((result) => result.toolName === "dump")) {
						if (unavailable === "unknown usage") {
							t.mock.method(ctx, "getContextUsage", () => ({
								tokens: null,
								contextWindow: 100_000,
								percent: null,
							}));
						} else {
							h.settingsManager.applyOverrides({ compaction: { enabled: false } });
						}
					}
				});
			},
		});
		let third: TranscriptMessages | undefined;
		h.faux.setResponses([
			toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
			toolTurn(fauxToolCall("dump", {})),
			(ctx) => {
				third = ctx.messages;
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Inspect.");
		assert.ok(third);
		assert.ok(
			third.some(
				(message) => message.role === "toolResult" && textOf(message).length > 350_000,
			),
		);
		assert.equal(h.faux.state.callCount, 3);
	});
}

await test("earlier turn-start drafts leave fresh-window compaction Pi-owned", async (t) => {
	let intercepted = 0;
	const h = await fixture(t, {
		extension(pi) {
			registerDump(pi, { size: 350_000 });
			pi.on("session_before_compact", () => {
				intercepted++;
			});
			pi.on("turn_end", (event) =>
				event.toolResults.some((result) => result.toolName === "dump")
					? {
							entries: [
								...event.entries,
								{
									type: "custom_message",
									customType: "coordination",
									content: "NEW_TURN_START_DRAFT",
									display: true,
								},
							],
						}
					: undefined,
			);
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Inspect.");
	assert.equal(intercepted, 1, "the native automatic hook owns this eligible span");
	assert.equal(boundaries(h).length, 2);
	assert.match(JSON.stringify(h.session.messages), /NEW_TURN_START_DRAFT/);
	assert.doesNotMatch(requireValue(boundaries(h)[1]).summary, /NEW_TURN_START_DRAFT/);
	assert.equal(h.faux.state.callCount, 3);
});

for (const start of ["explicit", "automatic", "replaced owner", "omitted owner"]) {
	await test(`automatic chains preserve durable intent (${start})`, async (t) => {
		let editId: string | undefined;
		const h = await fixture(t, {
			extension(pi) {
				registerDump(pi, { size: start === "explicit" ? 350_000 : [600_000, 350_000] });
				pi.on("turn_end", (event) => {
					if (
						(start === "replaced owner" || start === "omitted owner") &&
						boundaries(h).length === 1 &&
						event.toolResults.some((result) => result.toolName === "dump")
					) {
						const owner = h.sessionManager
							.getBranch()
							.find(
								(entry) =>
									entry.type === "message" && entry.message.role === "user",
							);
						editId = h.sessionManager.appendContextEdit(
							requireValue(owner).id,
							start === "omitted owner"
								? null
								: { content: "REPLACED_OWNER_INTENT: no bash." },
						);
					}
				});
			},
		});
		h.faux.setResponses([
			toolTurn(
				start === "explicit"
					? fauxToolCall("new_context", {
							handoff: "EXPLICIT_APPROVED_HANDOFF: continue without bash.",
						})
					: fauxToolCall("dump", {}),
			),
			toolTurn(fauxToolCall("dump", {})),
			...(start === "explicit" ? [toolTurn(fauxToolCall("dump", {}))] : []),
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("ORIGINAL_OWNER_INTENT: inspect without bash.");
		const records = boundaries(h);
		const last = requireValue(records.at(-1)).summary;
		assert.equal(records.length, start === "explicit" ? 3 : 2);
		assert.equal(h.faux.state.callCount, start === "explicit" ? 4 : 3);
		assert.ok(last.length <= 20_000);
		assert.match(last, /Earlier automatic records skipped/);
		assert.ok(last.includes(requireValue(records.at(-2)).id));
		assert.doesNotMatch(last, /Prior automatic recovery text is not nested/);
		if (start === "explicit") {
			assert.match(last, /EXPLICIT_APPROVED_HANDOFF: continue without bash/);
			assert.ok(last.includes(requireValue(records[0]).id));
			assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT/);
		} else if (start === "omitted owner") {
			assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT|carried from an earlier window/);
		} else {
			const owner = h.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "user");
			assert.match(last, /Selected tasks and coordination inputs \(chronological\):/);
			assert.match(
				last,
				/owner input; carried from an earlier window, possibly already handled; not current progress/,
			);
			assert.ok(last.includes(requireValue(owner).timestamp));
			if (start === "replaced owner") {
				assert.match(last, /REPLACED_OWNER_INTENT: no bash/);
				assert.doesNotMatch(last, /ORIGINAL_OWNER_INTENT/);
				assert.ok(last.includes(`entry ${requireValue(editId)}`));
			} else {
				assert.match(last, /ORIGINAL_OWNER_INTENT: inspect without bash/);
				assert.ok(last.includes(`entry ${requireValue(owner).id}`));
			}
		}
		const firstDump = h.sessionManager
			.getBranch()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "dump",
			);
		assert.ok(
			!last.includes(requireValue(firstDump).id),
			"older automatic tool evidence is never nested",
		);
	});
}

await test("a short owner follow-up keeps the original request in the next automatic record", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			registerDump(pi, { size: [600_000, 350_000] });
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Stopped before the work was done."),
	]);
	await h.session.prompt("ORIGINAL_OWNER_INTENT: inspect without bash.");
	assert.equal(boundaries(h).length, 2);
	h.faux.setResponses([toolTurn(fauxToolCall("dump", {})), fauxAssistantMessage("Done.")]);
	await h.session.prompt("Continue.");
	const records = boundaries(h);
	assert.equal(records.length, 3);
	const last = requireValue(records.at(-1)).summary;
	assert.match(
		last,
		/owner input; carried from an earlier window, possibly already handled; not current progress/,
	);
	assert.match(last, /ORIGINAL_OWNER_INTENT: inspect without bash/);
});

await test("fresh-window truncated answers keep native omit-and-retry recovery", async (t) => {
	const intercepted: Pick<SessionBeforeCompactEvent, "reason" | "willRetry">[] = [];
	const h = await fixture(t, {
		models: [{ id: "official-posthorse", contextWindow: 100_000, maxTokens: 30_000 }],
		extension(pi) {
			registerDump(pi, { size: [40_000, 240_000] });
			pi.on("session_before_compact", (event) => {
				intercepted.push({ reason: event.reason, willRetry: event.willRetry });
			});
		},
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
		toolTurn(fauxToolCall("dump", {})),
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("y".repeat(80_000), { stopReason: "length" }),
		fauxAssistantMessage("RECOVERED"),
	]);
	await h.session.prompt("Inspect.");
	assert.deepEqual(intercepted, [{ reason: "overflow", willRetry: true }]);
	assert.equal(h.faux.state.callCount, 5);
	const last = messageEntry(
		h.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "message" && entry.message.role === "assistant"),
	).message;
	assert.ok(last.role === "assistant");
	assert.equal(last.stopReason, "stop");
	assert.equal(textOf(last), "RECOVERED");
});

await test("earlier redaction drafts defer fallback and never copy unredacted evidence", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			registerDump(pi, { size: 350_000 });
			pi.on("turn_end", (event) => {
				const index = event.toolResults.findIndex((result) => result.toolName === "dump");
				return index < 0
					? undefined
					: {
							entries: [
								...event.entries,
								{
									type: "context_edit",
									targetId: requireValue(event.toolResultEntryIds[index]),
									replacement: {
										content: [{ type: "text", text: "REDACTED" }],
									},
								},
							],
						};
			});
		},
	});
	let third: TranscriptMessages | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Continue." })),
		toolTurn(fauxToolCall("dump", {})),
		(ctx) => {
			third = ctx.messages;
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Inspect.");
	assert.ok(third);
	assert.equal(boundaries(h).length, 1, "the committed redaction shrinks usage below threshold");
	assert.match(JSON.stringify(third), /REDACTED/);
	assert.doesNotMatch(JSON.stringify(third), /DUMP_HEAD/);
	assert.ok(boundaries(h).every((entry) => !entry.summary.includes("DUMP_HEAD")));
	assert.equal(h.faux.state.callCount, 3);
});

await test("fresh-window threshold after a final answer does not request another response", async (t) => {
	const h = await fixture(t);
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Finish in the next window." })),
		fauxAssistantMessage("x".repeat(350_000)),
		fauxAssistantMessage("MUST_NOT_RUN"),
	]);
	await h.session.prompt("Finish.");
	assert.equal(h.faux.state.callCount, 2);
	assert.equal(boundaries(h).length, 2);
	assert.equal(record(requireValue(boundaries(h)[1]).details)["reason"], "threshold");
});

await test("note publication rejects directory-only symlink targets and traversal through a file", async (t) => {
	const h = await fixture(t);
	const dir = join(h.cwd, ".pi", "notes");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "blocker"), "REGULAR_FILE");
	writeFileSync(join(dir, "protected.md"), "ORIGINAL_BYTES");
	symlinkSync("missing-directory/", join(dir, "directory-link.md"));
	symlinkSync("blocker/../protected.md", join(dir, "file-parent-link.md"));
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", {
				op: "write",
				path: "directory-link.md",
				content: "MUST_NOT_CREATE",
			}),
			fauxToolCall("notes", {
				op: "write",
				path: "file-parent-link.md",
				content: "MUST_NOT_REPLACE",
			}),
			fauxToolCall("new_context", { handoff: "MUST_NOT_COMMIT" }),
		),
		fauxAssistantMessage("Both publication failures reported."),
	]);
	await h.session.prompt("Check malformed note links.");
	const failures = toolResults(h.sessionManager, "notes");
	assert.equal(failures.length, 2);
	assert.ok(failures.every((message) => message.isError));
	assert.equal(existsSync(join(dir, "missing-directory")), false);
	assert.equal(readFileSync(join(dir, "protected.md"), "utf8"), "ORIGINAL_BYTES");
	assert.equal(readFileSync(join(dir, "blocker"), "utf8"), "REGULAR_FILE");
	assert.ok(lstatSync(join(dir, "directory-link.md")).isSymbolicLink());
	assert.ok(lstatSync(join(dir, "file-parent-link.md")).isSymbolicLink());
	assert.equal(boundaries(h).length, 0);
	assert.ok(!readdirSync(dir).some((name) => name.startsWith(".posthorse-")));
});
