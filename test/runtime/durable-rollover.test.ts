import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { CompactionSettings } from "@earendil-works/pi-durable";
import { peerSkipReason } from "../pi-loader.ts";

if (peerSkipReason !== undefined) {
	await test("Durable rollover", { skip: peerSkipReason });
} else {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const { calculateContextTokens, estimateMessageTokens } =
		await import("@earendil-works/pi-ai/utils/estimate");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { CompactionEntry, CompactionTask, MemoryStorage, defineExtension, hook } =
		await import("@earendil-works/pi-durable");
	const { AUTO_HANDOFF_PREFIX } = await import("../../src/core-contracts.ts");
	const { createDefaultPeerCapabilities } = await import("../../src/durable/index.ts");
	const { activeContextUsage } = await import("../../src/durable/core.ts");
	const { forEstimate, hostContextPrimitives, storedProviderSummary } =
		await import("../../src/durable/host.ts");
	const { makeModels, makeHarness, allEntries, makeExtension, WINDOW_POLICY, hasBeforeCompact } =
		await import("./durable-test-helpers.ts");
	const { hostProviderSummaryRequest } = await import("../../src/durable/recovery.ts");

	await test("blocking threshold and overflow rollovers use zero LLM summary calls, while manual compact summarizes natively", async () => {
		const compaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 2_000,
			keepRecentTokens: 120,
			backgroundTokens: 0,
		};
		const { faux, models } = makeModels(12_000);
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ compaction })],
			models,
			compaction,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);

			const bigA = `First owner goal: ship durable support. ${"alpha ".repeat(4_000)}`;
			const bigB = `Second owner detail: preserve edits. ${"beta ".repeat(4_000)}`;
			faux.setResponses([
				fauxAssistantMessage("ack one"),
				fauxAssistantMessage("ack two"),
				fauxAssistantMessage("after rollover"),
			]);
			const s1 = await root.submit({ type: "input", content: bigA }, BACKGROUND_CONTEXT);
			await s1.wait(BACKGROUND_CONTEXT);
			const s2 = await root.submit({ type: "input", content: bigB }, BACKGROUND_CONTEXT);
			await s2.wait(BACKGROUND_CONTEXT);

			const s3 = await root.submit(
				{ type: "input", content: "continue now" },
				BACKGROUND_CONTEXT,
			);
			await s3.wait(BACKGROUND_CONTEXT);

			const entriesAfterThreshold = await allEntries(root);
			const autoCompactions = entriesAfterThreshold.filter(
				(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
			);
			assert.ok(autoCompactions.length >= 1, "expected threshold compaction");
			const autoSummaryText =
				autoCompactions[0]?.model?.[0]?.role === "user" &&
				Array.isArray(autoCompactions[0].model[0].content)
					? autoCompactions[0].model[0].content
							.flatMap((part) => (part.type === "text" ? [part.text] : []))
							.join("")
					: "";
			assert.ok(autoSummaryText.includes(AUTO_HANDOFF_PREFIX));
			// Zero extra LLM summarization calls: exactly 3 assistant responses were issued.
			assert.equal(faux.state.callCount, 3);

			// Overflow compaction also avoids LLM summarization (use a large context window
			// so threshold compaction does not preempt the provider overflow response).
			const overflowCompaction: CompactionSettings = {
				enabled: true,
				reserveTokens: 200,
				keepRecentTokens: 80,
				backgroundTokens: 0,
			};
			const overflowSetup = makeModels(16_000);
			const overflowHarness = await makeHarness(
				new MemoryStorage(),
				[makeExtension({ compaction: overflowCompaction })],
				overflowSetup.models,
				overflowCompaction,
			);
			try {
				const overflowRoot = await overflowHarness.root(BACKGROUND_CONTEXT);
				await overflowRoot.configure(
					{ model: { provider: "faux", modelId: "faux-1" } },
					BACKGROUND_CONTEXT,
				);
				overflowSetup.faux.setResponses([
					fauxAssistantMessage("seed before overflow"),
					fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage: "prompt is too long: 20000 tokens > 16000 maximum",
					}),
					fauxAssistantMessage("recovered from overflow"),
				]);
				const overflowSeed = await overflowRoot.submit(
					{ type: "input", content: "Overflow seed message" },
					BACKGROUND_CONTEXT,
				);
				await overflowSeed.wait(BACKGROUND_CONTEXT);
				const overflowSub = await overflowRoot.submit(
					{ type: "input", content: "Overflow trigger message" },
					BACKGROUND_CONTEXT,
				);
				await overflowSub.wait(BACKGROUND_CONTEXT);
				const entriesAfterOverflow = await allEntries(overflowRoot);
				const overflowEntry = entriesAfterOverflow.find(
					(entry) => CompactionEntry.is(entry) && entry.data.reason === "overflow",
				);
				assert.ok(overflowEntry !== undefined, "expected overflow compaction");
				assert.ok(JSON.stringify(overflowEntry.model).includes(AUTO_HANDOFF_PREFIX));
				assert.equal(overflowSetup.faux.state.callCount, 3);
			} finally {
				await overflowHarness.close(BACKGROUND_CONTEXT);
			}

			// Manual compact() is unclaimed when compactionMode is "automatic" and calls the model once.
			const beforeManualCalls = faux.state.callCount;
			faux.setResponses([fauxAssistantMessage("native manual summary")]);
			const manualTaskId = await root.compact("summarize briefly", BACKGROUND_CONTEXT);
			await harness.waitForTask(manualTaskId, BACKGROUND_CONTEXT);
			assert.equal(faux.state.callCount, beforeManualCalls + 1);
			const entriesAfterManual = await allEntries(root);
			const manual = entriesAfterManual.find(
				(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
			);
			assert.ok(manual !== undefined);
			const manualText = JSON.stringify(manual.model);
			assert.ok(manualText.includes("native manual summary"));
			assert.equal(manualText.includes(AUTO_HANDOFF_PREFIX), false);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("background compaction uses Posthorse recovery and no-cut history completes cleanly", async () => {
		const compaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 2_000,
			keepRecentTokens: 120,
			backgroundTokens: 1_000,
		};
		const { faux, models } = makeModels(13_000);
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ compaction })],
			models,
			compaction,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);

			// Too little history to cut: manual compact completes without adding a compaction entry.
			const noCutTask = await root.compact(undefined, BACKGROUND_CONTEXT);
			const noCutResult = await harness.waitForTask(noCutTask, BACKGROUND_CONTEXT);
			assert.equal(noCutResult.state.outcome.status, "completed");
			assert.deepEqual(noCutResult.state.outcome.result, {});

			// Crossing background threshold (10,000) without crossing blocking threshold (11,000)
			// triggers a background compaction (owner === undefined, background === true)
			// with zero LLM summarization calls.
			const beforeBgCalls = faux.state.callCount;
			faux.setResponses([
				fauxAssistantMessage("bg seed ack"),
				fauxAssistantMessage("bg trigger ack"),
			]);
			const bgSub1 = await root.submit(
				{ type: "input", content: `Background seed ${"epsilon ".repeat(2_100)}` },
				BACKGROUND_CONTEXT,
			);
			await bgSub1.wait(BACKGROUND_CONTEXT);
			const bgSub2 = await root.submit(
				{ type: "input", content: `Background trigger ${"zeta ".repeat(3_800)}` },
				BACKGROUND_CONTEXT,
			);
			await bgSub2.wait(BACKGROUND_CONTEXT);
			// A generation may place the queued write, so its byTaskId need not be the
			// compaction task. Follow the compaction's submission to the placed entry.
			const tasks = await root.commit(
				(tx) =>
					tx.scanTasks(
						{
							conversationId: root.id,
							kind: CompactionTask.definition.name,
							background: true,
						},
						1,
					),
				BACKGROUND_CONTEXT,
			);
			const task = tasks.items[0];
			assert.ok(task, "expected background threshold CompactionTask");
			const backgroundTask = await harness.waitForTask(task.id, BACKGROUND_CONTEXT);
			assert.equal(backgroundTask.kind, CompactionTask.definition.name);
			assert.equal(backgroundTask.owner, undefined);
			assert.equal(backgroundTask.background, true);
			assert.equal(backgroundTask.state.outcome.status, "completed");
			const write = await root.commit(
				(tx) => tx.submissionByRequest(root.id, `compaction:${backgroundTask.id}`),
				BACKGROUND_CONTEXT,
			);
			assert.ok(write);
			const submission = await harness.submission(write.id, BACKGROUND_CONTEXT);
			assert.ok(submission);
			const placed = await submission.wait(BACKGROUND_CONTEXT);
			assert.equal(placed.status, "done");
			const bgCompaction = (await allEntries(root)).find(
				(entry) => entry.id === placed.entry,
			);
			assert.ok(CompactionEntry.is(bgCompaction));
			assert.equal(bgCompaction.data.reason, "threshold");
			assert.ok(JSON.stringify(bgCompaction.model).includes(AUTO_HANDOFF_PREFIX));
			assert.equal(faux.state.callCount, beforeBgCalls + 2);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("live Harness editContext omit removes the omitted user input from placed compaction recovery", async () => {
		const { faux, models } = makeModels(16_000);
		const basePeer = createDefaultPeerCapabilities("durable");
		const peer = {
			...basePeer,
			compaction: { ...basePeer.compaction, mode: "all" as const },
		};
		const compaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 200,
			keepRecentTokens: 60,
			backgroundTokens: 0,
		};
		const harness = await makeHarness(
			new MemoryStorage(),
			[makeExtension({ peer, compaction })],
			models,
			compaction,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([
				fauxAssistantMessage("ack secret"),
				fauxAssistantMessage("ack goal"),
				fauxAssistantMessage("ack latest"),
			]);
			const s1 = await root.submit(
				{ type: "input", content: `SECRET_OMITTED_TOKEN_987 ${"old turn ".repeat(500)}` },
				BACKGROUND_CONTEXT,
			);
			await s1.wait(BACKGROUND_CONTEXT);
			const s2 = await root.submit(
				{ type: "input", content: "SURVIVING_OWNER_GOAL_123" },
				BACKGROUND_CONTEXT,
			);
			await s2.wait(BACKGROUND_CONTEXT);
			const s3 = await root.submit(
				{ type: "input", content: `LATEST_STEP_456 ${"keep ".repeat(140)}` },
				BACKGROUND_CONTEXT,
			);
			await s3.wait(BACKGROUND_CONTEXT);

			const beforeEntries = await allEntries(root);
			const omittedUserEntry = beforeEntries.find((entry) =>
				JSON.stringify(entry.model ?? []).includes("SECRET_OMITTED_TOKEN_987"),
			);
			assert.ok(omittedUserEntry !== undefined, "expected user entry with secret token");
			const usage = () =>
				root.commit(
					(tx) =>
						activeContextUsage(tx, root.id, {
							calculateContextTokens,
							estimateMessageTokens,
						}),
					BACKGROUND_CONTEXT,
				);
			const beforeOmit = await usage();
			const omitSub = await root.submit(
				{
					type: "write",
					entry: {
						kind: "pi.user",
						edits: [{ target: omittedUserEntry.id, action: "omit" }],
					},
				},
				BACKGROUND_CONTEXT,
			);
			await omitSub.wait(BACKGROUND_CONTEXT);
			const afterOmit = await usage();
			const projected = (await root.context(BACKGROUND_CONTEXT)).messages.map(forEstimate);
			assert.equal(
				afterOmit,
				projected.reduce((sum, message) => sum + estimateMessageTokens(message), 0),
			);
			assert.ok(afterOmit < beforeOmit);
			const replayed: Message[] = [];
			const host = {
				estimateMessageTokens,
				estimateContentTokens: estimateMessageTokens,
				calculateContextTokens(messages: readonly Message[]) {
					replayed.push(...messages);
					return messages.reduce(
						(sum, message) => sum + estimateMessageTokens(message),
						0,
					);
				},
			};
			const estimators = hostContextPrimitives(host, () =>
				assert.fail("unexpected fallback"),
			);
			const replayUsage = await root.commit(
				(tx) => activeContextUsage(tx, root.id, { calculateContextTokens, ...estimators }),
				BACKGROUND_CONTEXT,
			);
			assert.equal(replayUsage, afterOmit);
			// The fork may annotate projected receipts. Replay reads the same model messages
			// from entries and validates the measurements independently.
			assert.deepEqual(
				replayed,
				projected.map((message) => {
					if (message.role === "assistant" && "contextUsage" in message) {
						const { contextUsage: _contextUsage, ...modelMessage } = message;
						return modelMessage;
					}
					return message;
				}),
			);

			const compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
			await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
			const afterEntries = await allEntries(root);
			const placedCompaction = afterEntries.find((entry) => CompactionEntry.is(entry));
			assert.ok(placedCompaction !== undefined, "expected placed CompactionEntry");
			const placedText = JSON.stringify(placedCompaction.model ?? []);
			assert.ok(placedText.includes(AUTO_HANDOFF_PREFIX));
			assert.equal(
				placedText.includes("SECRET_OMITTED_TOKEN_987"),
				false,
				`omitted user input leaked into compaction recovery:\n${placedText}`,
			);
			assert.ok(
				placedText.includes("SURVIVING_OWNER_GOAL_123"),
				`surviving user input missing from compaction recovery:\n${placedText}`,
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("A new compaction applies edits from intervening compaction markers", async () => {
		const { models } = makeModels(16_000);
		const compaction: CompactionSettings = {
			enabled: true,
			reserveTokens: 2_000,
			keepRecentTokens: 60,
			backgroundTokens: 0,
		};
		const harness = await makeHarness(
			new MemoryStorage(),
			[
				makeExtension({
					compaction,
					models,
					peer: {
						...createDefaultPeerCapabilities("durable"),
						compaction: { mode: "all" },
					},
				}),
			],
			models,
			compaction,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			await root.commit(async (tx) => {
				const originalUser = await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "PRE_INTERMEDIATE_ORIGINAL" }],
							timestamp: 1_000,
						},
					],
				});
				// Intermediate older head marker replacing originalUser with REPLACED_BY_INTERMEDIATE_HEAD.
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: originalUser.id,
					edits: [
						{
							target: originalUser.id,
							action: "replace",
							messages: [
								{
									role: "user",
									content: [
										{ type: "text", text: "REPLACED_BY_INTERMEDIATE_HEAD" },
									],
									timestamp: 1_000,
								},
							],
						},
					],
					data: { reason: "threshold" },
				});
				// Newer prior head keeping originalUser alive; selectActive() will drop the intermediate head above.
				await tx.appendEntry(root.id, {
					kind: CompactionEntry.kind,
					head: originalUser.id,
					data: { reason: "threshold" },
				});
				await tx.appendEntry(root.id, {
					kind: "pi.user",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: `TAIL_KEEP ${"pad ".repeat(80)}` }],
							timestamp: 2_000,
						},
					],
				});
			}, BACKGROUND_CONTEXT);
			const taskId = await root.compact(undefined, BACKGROUND_CONTEXT);
			await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
			const latestCompaction = (await allEntries(root)).findLast((entry) =>
				CompactionEntry.is(entry),
			);
			assert.ok(latestCompaction !== undefined);
			const text = JSON.stringify(latestCompaction.model ?? []);
			assert.ok(text.includes(AUTO_HANDOFF_PREFIX), text);
			assert.ok(
				text.includes("REPLACED_BY_INTERMEDIATE_HEAD"),
				`expected beforeCompact to honor intermediate older head marker replace edit, got:\n${text}`,
			);
			assert.equal(text.includes("PRE_INTERMEDIATE_ORIGINAL"), false, text);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	await test("a native provider request delegates the cut, while a policy preference alone does not", async () => {
		const base = createDefaultPeerCapabilities("durable");
		const extension = makeExtension({
			peer: { ...base, compaction: { ...base.compaction, mode: "all" } },
			compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 40 },
		});
		const handlers = extension.hooks?.[0]?.handlers;
		assert.ok(handlers && hasBeforeCompact(handlers));
		assert.equal(
			hostProviderSummaryRequest({
				providerSummary: { provider: "unknown", mode: "prefix" },
			}),
			undefined,
		);
		const probe = defineExtension({
			name: "native-request",
			hooks: [
				hook(CompactionTask, {
					async beforeCompact(compaction, api, context) {
						for (const providerSummary of [
							{ provider: "anthropic", mode: "prefix" },
							{ provider: "openai-responses", mode: "window" },
						] as const) {
							const native = { ...compaction, providerSummary };
							assert.equal(
								await handlers.beforeCompact(native, api, context),
								undefined,
							);
						}
						const unsupported = { ...compaction, policy: WINDOW_POLICY };
						return handlers.beforeCompact(unsupported, api, context);
					},
				}),
			],
		});
		const { faux, models } = makeModels(16_000);
		const harness = await makeHarness(new MemoryStorage(), [probe], models, {
			enabled: false,
			keepRecentTokens: 40,
		});
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			await root.configure(
				{ model: { provider: "faux", modelId: "faux-1" } },
				BACKGROUND_CONTEXT,
			);
			faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			for (const content of ["original goal ".repeat(100), "continue ".repeat(80)]) {
				const turn = await root.submit({ type: "input", content }, BACKGROUND_CONTEXT);
				await turn.wait(BACKGROUND_CONTEXT);
			}
			await harness.waitForTask(
				await root.compact(undefined, BACKGROUND_CONTEXT),
				BACKGROUND_CONTEXT,
			);
			const placed = (await allEntries(root)).find((entry) => CompactionEntry.is(entry));
			assert.ok(placed && JSON.stringify(placed.model).includes(AUTO_HANDOFF_PREFIX));
			assert.equal(faux.state.callCount, 2);
			const { model: _text, ...marker } = placed;
			const payload = {
				provider: "openai",
				api: "openai-responses",
				model: "faux-1",
				scope: "window",
				outputTokens: 42,
				block: { type: "compaction", encrypted_content: "opaque" },
			};
			const checkpoint = {
				type: "providerSummary",
				provider: "openai-responses",
				mode: "window",
				boundaryEntry: placed.id,
				payload,
				leadingDeclarations: [],
			};
			const summary = storedProviderSummary({
				...marker,
				data: { providerSummary: [checkpoint] },
			});
			assert.ok(summary);
			for (const invalid of [
				{ scope: "prefix" },
				{ block: { type: "compaction", encrypted_content: "" } },
				{ timestamp: "now" },
				{ cacheIdentity: 42 },
				{ outputTokens: "42" },
			]) {
				const malformed = { ...checkpoint, payload: { ...payload, ...invalid } };
				assert.equal(
					storedProviderSummary({ ...marker, data: { providerSummary: [malformed] } }),
					undefined,
				);
			}
			assert.deepEqual(summary.messages, [
				{
					role: "system",
					content: "",
					timestamp: 0,
					providerSummary: payload,
				},
			]);
			assert.equal(summary.boundaryEntry, placed.id);
			assert.deepEqual(summary.boundary, {
				role: "system",
				content: "",
				timestamp: 0,
				providerSummaryBoundary: true,
			});
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});
}
