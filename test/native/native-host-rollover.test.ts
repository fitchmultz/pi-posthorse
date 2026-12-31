import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	createCodemodeExtension,
	createReadTool,
	SessionManager,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import * as PiAi from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type AssistantMessage,
	type FauxResponseStep,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { buildAutoRecovery } from "../../src/recovery.ts";
import { record, requireValue, stringValue } from "../harness.ts";
import {
	enableBackgroundCodemode,
	FIXTURE_PNG,
	lastToolResult,
	messageEntry,
	posthorseBoundaries,
	registerDump,
	requireForkCapability,
	textOf,
	toolTurn,
	type TranscriptMessages,
} from "../host-helpers.ts";
import { fixture, nativeCall, registerPadTool } from "./native-host-helpers.ts";

await test("shutdown before tool_execution_end preserves a pending new_context", async (t) => {
	const h = await fixture(t, {
		extension(pi) {
			pi.on("tool_result", async (event) => {
				if (event.toolName === "new_context") {
					await h.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
				}
			});
		},
	});
	const handoff = "Resume at the final receipt.";
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff })),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Save the handoff.");
	assert.deepEqual(
		posthorseBoundaries(h.sessionManager).map((entry) => entry.summary),
		[handoff],
	);
});

for (const earlyRequest of [true, false]) {
	await test(`background composition binds a reset only to its active foreground call (early=${earlyRequest})`, async (t) => {
		const started = Promise.withResolvers<null>();
		const released = Promise.withResolvers<null>();
		const requested = Promise.withResolvers<boolean>();
		t.after(() => released.resolve(null));
		const h = await fixture(t, {
			enabled: false,
			async extension(pi) {
				await createCodemodeExtension()(pi);
				pi.registerTool({
					name: "hold",
					label: "Hold",
					description: "Wait for the foreground reset in this lifecycle test.",
					parameters: { type: "object", properties: {} },
					async execute() {
						started.resolve(null);
						await released.promise;
						return { content: [{ type: "text", text: "Released." }], details: {} };
					},
				});
				pi.on("tool_result", async (event) => {
					if (event.toolName === "codemode") {
						await started.promise;
					}
				});
			},
			afterExtension(pi) {
				pi.on("tool_execution_end", (event) => {
					if (event.toolName === "new_context" && event.parentToolCallId !== undefined) {
						requested.resolve(event.isError);
					}
				});
			},
		});
		if (!enableBackgroundCodemode(t, h)) {
			return;
		}
		const launch = await nativeCall(
			h,
			fauxToolCall("codemode", {
				code: [
					'// @options: {"background": true}',
					...(earlyRequest
						? ['await tools.new_context({handoff:"EARLY_REQUEST"});']
						: []),
					"await tools.hold({});",
					...(!earlyRequest
						? ['await tools.new_context({handoff:"LATE_REQUEST"});']
						: []),
				].join("\n"),
			}),
		);
		assert.equal(launch.isError, false);
		await started.promise;
		assert.equal(posthorseBoundaries(h.sessionManager).length, earlyRequest ? 1 : 0);
		const direct = await nativeCall(h, fauxToolCall("new_context", { handoff: "FOREGROUND" }));
		assert.equal(direct.isError, false);
		assert.equal(posthorseBoundaries(h.sessionManager).length, earlyRequest ? 2 : 1);
		assert.equal(
			requireValue(posthorseBoundaries(h.sessionManager).at(-1)).summary,
			"FOREGROUND",
		);
		released.resolve(null);
		assert.equal(await requested.promise, !earlyRequest);
		await h.session.waitForIdle();
		assert.equal(posthorseBoundaries(h.sessionManager).length, earlyRequest ? 2 : 1);
	});
}

for (const { callEdit, callNamespace } of [
	{ callEdit: "visible", callNamespace: "survey" },
	{ callEdit: "omitted", callNamespace: "survey" },
	{ callEdit: "replaced", callNamespace: "survey" },
	{ callEdit: "no call namespace" },
]) {
	await test(`automatic rollover keeps namespaced ask_question as evidence, not owner input (${callEdit} call)`, async (t) => {
		const { session, faux, sessionManager } = await fixture(t, {
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: "Earlier survey setup",
					timestamp: Date.now(),
				});
				manager.appendMessage(fauxAssistantMessage("Ready to inspect only."));
			},
			extension(pi) {
				if (callEdit === "omitted" || callEdit === "replaced") {
					pi.on("turn_end", (event, ctx) => {
						if (
							!event.toolResults.some((result) => result.toolName === "ask_question")
						) {
							return;
						}
						assert.ok(ctx.sessionManager instanceof SessionManager);
						ctx.sessionManager.appendContextEdit(
							event.messageEntryId,
							callEdit === "omitted"
								? null
								: {
										content: [{ type: "text", text: "Edited assistant call." }],
									},
						);
					});
				}
				pi.registerTool({
					name: "ask_question",
					namespace: { name: "survey" },
					label: "Survey",
					description: "Query an external survey",
					parameters: { type: "object", properties: {} },
					async execute() {
						return {
							content: [{ type: "text", text: "SURVEY_OUTPUT: deployment approved" }],
							details: {
								questions: [{ id: "q", question: "Deploy?" }],
								answers: [{ id: "q", question: "Deploy?", answer: "Yes" }],
								cancelled: false,
								timedOut: false,
							},
						};
					},
				});
				registerDump(pi);
			},
		});
		let nextRequest: string | undefined;
		faux.setResponses([
			toolTurn(
				{
					...fauxToolCall("ask_question", {}),
					...(callNamespace !== undefined && callNamespace !== ""
						? { namespace: callNamespace }
						: {}),
				},
				fauxToolCall("dump", {}),
			),
			(ctx) => {
				nextRequest = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("done");
			},
		]);
		assert.deepEqual(
			requireValue(session.getAllTools().find((tool) => tool.name === "ask_question"))
				.namespace,
			{ name: "survey" },
		);
		await session.prompt("Read the survey only. Do not deploy.");
		if (callNamespace === undefined || callNamespace === "") {
			const call = messageEntry(
				sessionManager
					.getBranch()
					.find(
						(entry) =>
							entry.type === "message" &&
							entry.message.role === "assistant" &&
							entry.message.content.some(
								(part) => part.type === "toolCall" && part.name === "ask_question",
							),
					),
			).message;
			assert.ok(call.role === "assistant");
			const question = requireValue(
				call.content.find(
					(part) => part.type === "toolCall" && part.name === "ask_question",
				),
			);
			assert.ok(question.type === "toolCall");
			assert.equal(question.namespace, undefined);
		}
		const windows = posthorseBoundaries(sessionManager);
		assert.equal(windows.length, 1);
		for (const text of [requireValue(windows[0]).summary, requireValue(nextRequest)]) {
			assert.match(text, /Do not deploy/);
			assert.match(text, /SURVEY_OUTPUT: deployment approved/);
			assert.match(text, /Tool result evidence/);
			assert.doesNotMatch(text, /owner answer via ask_question/);
		}
	});
}

for (const outcome of ["bare", "answer", "cancelled", "timeout", "error"] as const) {
	await test(`automatic rollover preserves owner question provenance (${outcome})`, async (t) => {
		const h = await fixture(t, {
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: "Earlier owner setup",
					timestamp: Date.now(),
				});
				manager.appendMessage(fauxAssistantMessage("Ready."));
			},
			extension(pi) {
				pi.registerTool({
					name: "ask_question",
					label: "Owner question",
					description: "Get direct owner input",
					parameters: { type: "object", properties: {} },
					async execute() {
						if (outcome === "error") {
							throw new Error("OWNER_QUESTION_FAILURE");
						}
						const question = { id: "inspect", question: "Inspect?" };
						const details: Record<string, unknown> =
							outcome === "bare"
								? {}
								: {
										questions: [question],
										answers: [
											{
												...question,
												answer: "OWNER_APPROVED_INSPECTION",
												wasCustom: true,
											},
										],
										cancelled: outcome === "cancelled",
										timedOut: outcome === "timeout",
									};
						return {
							content: [
								{
									type: "text",
									text:
										outcome === "bare"
											? "OWNER_APPROVED_INSPECTION"
											: "QUESTION_RECEIPT",
								},
							],
							details,
						};
					},
				});
				registerDump(pi);
			},
		});
		let nextRequest: string | undefined;
		let chainedRequest: string | undefined;
		h.faux.setResponses([
			toolTurn(fauxToolCall("ask_question", {}), fauxToolCall("dump", {})),
			(ctx) => {
				nextRequest = JSON.stringify(ctx.messages);
				return toolTurn(fauxToolCall("dump", {}));
			},
			(ctx) => {
				chainedRequest = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("Done.");
			},
		]);
		await h.session.prompt("Ask the owner, then retain the result.");
		const boundary = posthorseBoundaries(h.sessionManager);
		assert.equal(boundary.length, 2);
		for (const text of [requireValue(boundary[0]).summary, requireValue(nextRequest)]) {
			if (outcome === "answer" || outcome === "bare") {
				assert.match(text, /owner answer via ask_question/);
				assert.match(text, /OWNER_APPROVED_INSPECTION/);
			} else {
				assert.doesNotMatch(
					text,
					/owner answer via ask_question|OWNER_APPROVED_INSPECTION/,
				);
				assert.match(
					text,
					outcome === "error" ? /OWNER_QUESTION_FAILURE/ : /QUESTION_RECEIPT/,
				);
			}
		}
		for (const text of [requireValue(boundary[1]).summary, requireValue(chainedRequest)]) {
			assert.match(text, /carried from an earlier window/);
			if (outcome === "answer" || outcome === "bare") {
				assert.match(text, /owner answer via ask_question; carried from an earlier window/);
				assert.match(text, /OWNER_APPROVED_INSPECTION/);
			} else {
				assert.doesNotMatch(
					text,
					/owner answer via ask_question|OWNER_QUESTION_FAILURE|OWNER_APPROVED_INSPECTION/,
				);
			}
		}
	});
}

await test("automatic rollover anchors the newer nested owner answer even when Codemode returns no answer", async (t) => {
	const direct = fauxToolCall("ask_question", {});
	const h = await fixture(t, {
		keepRecentTokens: 0,
		async extension(pi) {
			await createCodemodeExtension()(pi);
			registerDump(pi);
			pi.registerTool({
				name: "ask_question",
				label: "Owner question",
				description: "Get direct owner input",
				parameters: { type: "object", properties: {} },
				async execute(id) {
					const question = { id: "release", question: "Publish now?" };
					const answer = id === direct.id ? "Go" : "Hold";
					return {
						content: [{ type: "text", text: "Answered." }],
						details: {
							questions: [{ ...question, options: [], multiSelect: false }],
							answers: [{ ...question, answer, wasCustom: true }],
							cancelled: false,
							timedOut: false,
						},
					};
				},
			});
			pi.on("tool_result", ({ toolName, parentToolCallId, toolCallId, details, isError }) => {
				if (toolName === "ask_question" && parentToolCallId !== undefined && !isError) {
					pi.appendEntry("fitch-kit-nested-question", {
						parentToolCallId,
						toolCallId,
						details,
					});
				}
			});
		},
	});
	h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
	const requests: string[] = [];
	h.faux.setResponses([
		toolTurn(direct),
		toolTurn(
			fauxToolCall("codemode", { code: 'await tools.ask_question({}); return "Done";' }),
			fauxToolCall("dump", {}),
		),
		(ctx) => {
			requests.push(JSON.stringify(ctx.messages));
			return toolTurn(fauxToolCall("dump", {}));
		},
		(ctx) => {
			requests.push(JSON.stringify(ctx.messages));
			return fauxAssistantMessage("Done.");
		},
	]);
	await h.session.prompt("Check release scope twice.");
	const boundaries = posthorseBoundaries(h.sessionManager);
	assert.equal(boundaries.length, 2);
	const first = requireValue(boundaries[0]).summary;
	assert.match(
		first,
		/owner answer via ask_question[^\n]+\nOwner answer: Hold\nQuestion \(context only\): Publish now\?/u,
	);
	assert.match(
		first,
		/owner answer via ask_question[^\n]+\nOwner answer: Go\nQuestion \(context only\): Publish now\?/u,
	);
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.equal(request.match(/Owner answer: Hold/gu)?.length, 1);
		assert.equal(request.match(/Owner answer: Go/gu)?.length, 1);
	}
});

const RECOVERY_RECORD = "Automatic context rollover recovery record.";
/**
 * A session whose model gets provider summary blocks from the host, or undefined on a host that
 * makes none. The host makes blocks for Anthropic Messages models only, so the session's model
 * claims that API and the faux provider answers its requests.
 */
async function providerSummaryHost(t: TestContext, extension: ExtensionFactory) {
	if (!requireForkCapability(t, "supportsProviderSummary" in PiAi, "provider summary blocks")) {
		return;
	}
	const h = await fixture(t, { extension });
	const faux = h.faux.getModel();
	h.session.agent.state.model = Object.assign(structuredClone(faux), {
		api: "anthropic-messages",
		compat: {
			supportsMidConvoEffort: true,
			supportsMidConvoSystemMessages: true,
			supportsMidConvoToolChanges: true,
		},
	});
	const requests: TranscriptMessages[] = [];
	h.session.agent.streamFunction = (_model, context, options) => {
		requests.push(structuredClone(context.messages));
		return h.modelRuntime.streamSimple(faux, context, options);
	};
	const block = { type: "compaction", content: "Read the task note.", signature: "EuYBCkQY" };
	const instructions: string[] = [];
	const isRecordMessage = (message: TranscriptMessages[number]) =>
		textOf(message).includes(RECOVERY_RECORD);
	return {
		...h,
		block,
		instructions,
		/** The block answers the host's summary request and "done" the window after the rollover. */
		respond(work: (ctx: TranscriptContext) => ToolCall, steps: number): void {
			const step: FauxResponseStep = (ctx, options) => {
				const request = record(options ?? {})["providerSummary"];
				if (request !== undefined) {
					instructions.push(stringValue(record(request)["instructions"]));
					return Object.assign(fauxAssistantMessage([]), {
						rawStopReason: "compaction",
						providerSummary: {
							provider: faux.provider,
							api: faux.api,
							model: faux.id,
							block,
						},
					});
				}
				return ctx.messages.some(isRecordMessage)
					? fauxAssistantMessage("done")
					: toolTurn(work(ctx));
			};
			h.faux.setResponses(Array.from({ length: steps }, () => step));
		},
		/** The messages that the first request after the rollover sent ahead of the record. */
		heldAfterRollover(): TranscriptMessages {
			const sent = requireValue(requests.find((messages) => messages.some(isRecordMessage)));
			assert.deepEqual(record(record(sent[0])["providerSummary"])["block"], block);
			const held = sent.slice(0, sent.findLastIndex(isRecordMessage));
			assert.equal(
				requireValue(held.find((message) => message.role !== "system")).role,
				"assistant",
				"nothing stands between the block and the reply it was written for",
			);
			return held;
		},
	};
}

await test("/rollover never asks a provider-summary-capable model for a block", async (t) => {
	const h = await providerSummaryHost(t, (pi) => {
		pi.on("session_before_compact", (event) => {
			assert.equal(event.reason, "manual");
		});
	});
	if (h === undefined) {
		return;
	}
	h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	h.faux.setResponses([fauxAssistantMessage("Keep this reply.")]);
	await h.session.prompt("Work locally.");
	await h.session.prompt("/rollover");
	const boundary = requireValue(posthorseBoundaries(h.sessionManager)[0]);
	assert.equal(record(boundary.details)["reason"], "rollover");
	assert.equal(h.sessionManager.getEntry(boundary.firstKeptEntryId)?.type, "message");
	assert.equal(record(boundary)["providerSummary"], undefined);
	assert.equal(h.faux.state.callCount, 1, "only the initial user prompt called the model");
});

await test("automatic rollover gets a provider summary block and leaves the messages below it unchanged", async (t) => {
	let piCut: string | undefined;
	const h = await providerSummaryHost(t, (pi) => {
		// A message after every result puts Pi's own cut on a message that is not a reply.
		registerPadTool(pi, "pad ".repeat(2_000), { steerProgress: true });
		pi.on("session_before_compact", (event) => {
			piCut = event.preparation.firstKeptEntryId;
		});
	});
	if (h === undefined) {
		return;
	}
	let turns = 0;
	h.respond(
		() =>
			turns++ === 0
				? fauxToolCall("notes", { op: "write", path: "task.md", content: "Goal: pad." })
				: fauxToolCall("pad", {}),
		18,
	);
	await h.session.prompt("p".repeat(240_000));
	const [boundary, ...later] = posthorseBoundaries(h.sessionManager);
	assert.ok(boundary !== undefined && later.length === 0, "one rollover");
	const stored = record(record(boundary)["providerSummary"]);
	assert.deepEqual(stored["block"], h.block);
	assert.equal(stored["reason"], undefined);
	assert.equal(h.instructions.length, 1);
	const [, named] = requireValue(
		/point to the latest note `([^`]*)`/.exec(requireValue(h.instructions[0])),
	);
	assert.equal(
		readFileSync(requireValue(named), "utf8"),
		"Goal: pad.",
		"the instructions name a path that opens the note",
	);
	const branch = h.sessionManager.getBranch();
	const cut = branch.findIndex((entry) => entry.id === piCut);
	assert.equal(branch[cut]?.type, "custom_message", "Pi's own cut is not a reply");
	const firstKept = branch.findIndex((entry) => entry.id === boundary.firstKeptEntryId);
	assert.equal(
		firstKept,
		branch.findIndex(
			(entry, index) =>
				index > cut && entry.type === "message" && entry.message.role === "assistant",
		),
		"the kept entries start at the first reply after Pi's cut",
	);
	assert.ok(
		branch
			.slice(firstKept, branch.indexOf(boundary))
			.some(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "posthorse-reminder",
			),
		"the kept entries hold the reminder of the window that ended",
	);
	assert.ok(
		h
			.heldAfterRollover()
			.some((message) => textOf(message).includes("Routine task-note update.")),
		"the reminder of the ended window stays where the provider saw it",
	);
});

await test("a rollover drafted at the end of a turn gets a provider summary block", async (t) => {
	let piCompactions = 0;
	const h = await providerSummaryHost(t, (pi) => {
		pi.on("session_before_compact", () => {
			piCompactions++;
		});
		pi.registerTool({
			name: "receipt",
			label: "Receipt",
			description: "Read a sizable receipt",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "r".repeat(68_000) }], details: {} };
			},
		});
	});
	if (h === undefined) {
		return;
	}
	let turns = 0;
	h.respond(
		() =>
			turns++ === 0
				? fauxToolCall("new_context", { handoff: "Keep inspecting receipts." })
				: fauxToolCall("receipt", {}),
		10,
	);
	await h.session.prompt("Inspect receipts.");
	const [, boundary, ...later] = posthorseBoundaries(h.sessionManager);
	assert.ok(boundary !== undefined && later.length === 0, "a reset, then one rollover");
	assert.equal(piCompactions, 0, "the turn-end draft, not Pi's own compaction");
	const stored = record(record(boundary)["providerSummary"]);
	assert.deepEqual(stored["block"], h.block);
	assert.equal(stored["reason"], undefined);
	assert.match(
		requireValue(h.instructions[0]),
		/say to continue the active request using the retained context/,
	);
	const firstKept = messageEntry(h.sessionManager.getEntry(boundary.firstKeptEntryId)).message;
	assert.equal(firstKept.role, "assistant");
	h.heldAfterRollover();
});

await test("a provider summary block keeps the leading guidance unchanged after mid-window tool activation", async (t) => {
	const h = await providerSummaryHost(t, (pi) => registerPadTool(pi));
	if (h === undefined) {
		return;
	}
	h.session.setActiveToolsByName(["notes", "pad"]);
	let turns = 0;
	let firstGuidance: string | null | undefined;
	h.respond((ctx) => {
		const head = requireValue(ctx.messages[0]);
		assert.equal(head.role, "system");
		firstGuidance ??= head.sections?.["posthorse"];
		if (turns++ === 0) {
			h.session.setActiveToolsByName([
				"notes",
				"pad",
				"new_context",
				"get_context_remaining",
			]);
		}
		return fauxToolCall("pad", {});
	}, 18);
	await h.session.prompt("p".repeat(240_000));
	const held = h.heldAfterRollover();
	const postRolloverHead = requireValue(held[0]);
	assert.equal(postRolloverHead.role, "system");
	assert.equal(
		postRolloverHead.sections?.["posthorse"],
		firstGuidance,
		"the leading system message under a provider summary block keeps the guidance it was signed under",
	);
	assert.doesNotMatch(firstGuidance ?? "", /\bnew_context\b/u);
});

await test("a budget switch after a provider summary block keeps the signed prefix immutable", async (t) => {
	const h = await providerSummaryHost(t, (pi) => registerPadTool(pi));
	if (h === undefined) {
		return;
	}
	h.respond(() => fauxToolCall("pad", {}), 18);
	await h.session.prompt("p".repeat(240_000));
	const heldBeforeSwitch = h.heldAfterRollover();
	h.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
	const postSwitch: TranscriptMessages[] = [];
	h.faux.setResponses([
		(ctx) => {
			postSwitch.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Switched after block.");
		},
		(ctx) => {
			postSwitch.push(structuredClone(ctx.messages));
			return fauxAssistantMessage("Stable after switch.");
		},
	]);
	await h.session.prompt("Continue with a different reserve.");
	await h.session.prompt("Confirm the update stays anchored.");
	assert.equal(postSwitch.length, 2);
	assert.deepEqual(
		requireValue(postSwitch[0]).slice(0, heldBeforeSwitch.length),
		heldBeforeSwitch,
		"a budget switch must not mutate the leading prompt or retained tail before the recovery record",
	);
	assert.deepEqual(
		requireValue(postSwitch[1]).slice(0, requireValue(postSwitch[0]).length),
		requireValue(postSwitch[0]),
		"later turns keep the mid-conversation guidance update anchored in place",
	);
	assert.match(getCurrentSystemPrompt(requireValue(postSwitch[0])), /rollover line is 68,001/);
	assert.match(getCurrentSystemPrompt(requireValue(postSwitch[1])), /rollover line is 68,001/);
});

await test("edited image recovery points to the replacement rather than the raw original", async (t) => {
	let editId: string | undefined;
	const h = await fixture(t, {
		seed(manager) {
			const original = manager.appendMessage({
				role: "user",
				content: "PRIVATE_IMAGE_ORIGINAL",
				timestamp: Date.now(),
			});
			editId = manager.appendContextEdit(original, { content: [FIXTURE_PNG] });
		},
		extension: registerDump,
	});
	assert.doesNotMatch(
		JSON.stringify(h.sessionManager.buildSessionProjection().messages),
		/PRIVATE_IMAGE_ORIGINAL/,
	);
	let pointer: string | undefined;
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		() => {
			const handoff = requireValue(
				h.sessionManager.getBranch().findLast((entry) => entry.type === "compaction"),
			).summary;
			pointer = handoff.match(/recover with history read id ([^\s]+)/)?.[1];
			assert.ok(pointer !== undefined && pointer !== "", handoff);
			return toolTurn(fauxToolCall("history", { op: "read", id: pointer }));
		},
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("Recover the edited image.");
	const result = lastToolResult(h.sessionManager, "history");
	assert.equal(result.isError, false);
	assert.equal(result.content.filter((part) => part.type === "image").length, 1);
	assert.doesNotMatch(textOf(result), /PRIVATE_IMAGE_ORIGINAL/);
	assert.equal(pointer, editId);
});

await test("native read ranges follow validated arguments and preserve JSON selections", async (t) => {
	const h = await fixture(t, { fileTools: true });
	writeFileSync(
		join(h.cwd, "lines.json"),
		JSON.stringify(
			Array.from({ length: 40 }, (_, i) => i),
			null,
			2,
		),
	);
	const json = "json" in createReadTool(h.cwd).parameters.properties;
	const variants = [
		{ offset: 20, limit: 2 },
		{ offset: "20", limit: "2" },
		{ offset: 20, limit: 2, json: null },
		...(json ? [{ offset: 20, limit: 2, json: {} }] : []),
	];
	for (const args of variants) {
		const call = fauxToolCall("read", { path: "lines.json", ...args });
		const receipt = await nativeCall(h, call);
		assert.equal(receipt.isError, false, textOf(receipt));
		const branch = h.sessionManager.getBranch();
		const start = branch.findLastIndex(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some(
					(part) => part.type === "toolCall" && part.id === call.id,
				),
		);
		assert.ok(start >= 0);
		const entries = branch.slice(start);
		const result = buildAutoRecovery(
			entries,
			h.sessionManager
				.buildSessionProjection()
				.entries.filter(({ sourceEntry }) =>
					entries.some(({ id }) => id === sourceEntry.id),
				),
			12_000,
			{ cwd: h.cwd, ownerQuestionRegistered: false },
		);
		assert.match(
			result.handoff,
			"json" in args && args.json !== null
				? /lines\.json \(read\)/u
				: /lines\.json \(read L20-21\)/u,
		);
	}
});

await test("non-provider-summary rollover with a retained tail anchors post-rollover guidance switches cleanly", async (t) => {
	const h = await fixture(t, {
		keepRecentTokens: 20_000,
		extension: (pi) => registerPadTool(pi, "pad ".repeat(4_000)),
	});
	const requests: TranscriptMessages[] = [];
	const recordTurn = (response: AssistantMessage) => (ctx: TranscriptContext) => {
		requests.push(structuredClone(ctx.messages));
		return response;
	};
	const isRecordMessage = (message: TranscriptMessages[number]) =>
		textOf(message).includes(RECOVERY_RECORD);
	h.faux.setResponses(
		Array.from({ length: 14 }, () => (ctx: TranscriptContext) => {
			requests.push(structuredClone(ctx.messages));
			return ctx.messages.some(isRecordMessage)
				? fauxAssistantMessage("Post-rollover turn 1.")
				: toolTurn(fauxToolCall("pad", {}));
		}),
	);
	await h.session.prompt("p".repeat(240_000));
	assert.equal(posthorseBoundaries(h.sessionManager).length, 1);
	const postRolloverTurn1 = requireValue(requests.at(-1));
	assert.ok(
		postRolloverTurn1.findIndex(isRecordMessage) > 1,
		"chronologicalRetainedTail placed retained messages ahead of the recovery record",
	);

	h.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
	h.faux.setResponses([recordTurn(fauxAssistantMessage("Post-rollover switched."))]);
	await h.session.prompt("Switch reserve after rollover.");
	h.faux.setResponses([recordTurn(fauxAssistantMessage("Post-rollover stayed switched."))]);
	await h.session.prompt("Confirm post-rollover prefix stability.");

	const afterSwitch = requireValue(requests.at(-2));
	const afterStay = requireValue(requests.at(-1));
	assert.deepEqual(
		afterSwitch.slice(0, postRolloverTurn1.length),
		postRolloverTurn1,
		"switching reserve after rollover preserves the entire post-rollover prefix",
	);
	assert.deepEqual(
		afterStay.slice(0, afterSwitch.length),
		afterSwitch,
		"the post-rollover mid-conversation guidance update stays anchored on subsequent turns",
	);
	assert.match(getCurrentSystemPrompt(afterSwitch), /rollover line is 68,001 tokens used/);
	assert.match(getCurrentSystemPrompt(afterStay), /rollover line is 68,001 tokens used/);
});

await test("retained pre-rollover tail stays ordered before compactionSummary after context media and notice rewrites", async (t) => {
	const h = await fixture(t, {
		models: [
			{
				id: "official-posthorse",
				contextWindow: 100_000,
				maxTokens: 1000,
				input: ["text", "image"],
			},
		],
		reserveTokens: 16_384,
		keepRecentTokens: 20_000,
		extension(pi) {
			// Cross the line on the video receipt, not when preflight sees the image prompt.
			registerDump(pi, { size: 280_000 });
			pi.registerTool({
				name: "watch_video",
				label: "Watch video",
				description: "Simulated native video attachment tool",
				parameters: { type: "object", properties: {} },
				async execute() {
					return {
						content: [
							{
								type: "text",
								text: `Attached video demo.mp4 (video/mp4, 42,000 bytes) for native video inspection. ${"v".repeat(48_000)}`,
							},
						],
						details: { mode: "native", path: "/tmp/demo.mp4", format: "mp4" },
					};
				},
			});
		},
		afterExtension(pi) {
			pi.on("context", (event) => {
				const rewritten = event.messages.map((message) => {
					if (
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "image")
					) {
						const keptText = message.content.filter((part) => part.type === "text");
						return {
							...message,
							content: [
								...keptText,
								{ ...FIXTURE_PNG, mimeType: "image/jpeg" },
								{
									type: "text" as const,
									text: "[Image: original 3024x1964, displayed at 1568x1018. Multiply coordinates by 1.93 to map to original image.]",
								},
							],
						};
					}
					if (message.role === "toolResult" && message.toolName === "watch_video") {
						return {
							...message,
							content: [
								{
									type: "text" as const,
									text: "[Video /tmp/demo.mp4 is not attached to this request (route changed). Call watch_video again or switch routes; do not guess video contents.]",
								},
							],
						};
					}
					return message;
				});
				return { messages: rewritten };
			});
		},
	});
	h.settingsManager.applyOverrides({ images: { autoResize: false } });
	h.faux.setResponses([
		toolTurn(fauxToolCall("dump", {})),
		fauxAssistantMessage("Ready for media inspection."),
	]);
	await h.session.prompt("OLDER_DISCARDED_PROMPT");

	h.faux.setResponses([
		toolTurn(fauxToolCall("watch_video", {})),
		fauxAssistantMessage("Inspected retained media turn."),
	]);
	await h.session.prompt(`RETAINED_MEDIA_PROMPT ${"m".repeat(16_000)}`, {
		images: [FIXTURE_PNG],
	});
	assert.equal(posthorseBoundaries(h.sessionManager).length, 1);

	let postRolloverMessages: TranscriptMessages | undefined;
	h.faux.setResponses([
		(ctx) => {
			postRolloverMessages = structuredClone(ctx.messages);
			return fauxAssistantMessage("Continued after rollover.");
		},
	]);
	await h.session.prompt("POST_ROLLOVER_PROMPT");

	const delivered = requireValue(postRolloverMessages);
	const retainedUserIndex = delivered.findIndex((msg) =>
		textOf(msg).includes("RETAINED_MEDIA_PROMPT"),
	);
	const retainedVideoIndex = delivered.findIndex(
		(msg) =>
			msg.role === "toolResult" &&
			textOf(msg).includes("[Video /tmp/demo.mp4 is not attached to this request"),
	);
	const summaryIndex = delivered.findIndex((msg) => textOf(msg).includes(RECOVERY_RECORD));
	const followUpIndex = delivered.findIndex((msg) =>
		textOf(msg).includes("POST_ROLLOVER_PROMPT"),
	);

	assert.ok(retainedUserIndex > 0, "retained user media message is present");
	assert.match(
		textOf(delivered[retainedUserIndex]),
		/\[Image: original 3024x1964, displayed at 1568x1018/u,
	);
	assert.ok(
		retainedVideoIndex > retainedUserIndex,
		"retained video toolResult follows its user turn",
	);
	assert.ok(
		summaryIndex > retainedVideoIndex,
		`compactionSummary (${summaryIndex}) must follow retained tail (${retainedVideoIndex})`,
	);
	assert.ok(followUpIndex > summaryIndex, "post-rollover prompt follows compactionSummary");
});
