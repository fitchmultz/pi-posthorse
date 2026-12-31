import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { ResetRequests } from "../../src/reset-requests.ts";
import { executeFixtureTool, loadFixture, record, requireValue } from "../harness.ts";
import { indexedBranch, run, setup, turnEnd } from "../posthorse-helpers.ts";
import { fixtureResult } from "../results.ts";

for (const throws of [false, true]) {
	await test(`fixture tool emits one failed receipt when execution ${throws ? "throws" : "returns isError"}`, async () => {
		const failure = new Error("tool failed");
		const result = {
			content: [{ type: "text" as const, text: failure.message }],
			isError: true,
			details: undefined,
		};
		const ended: unknown[] = [];
		let requests: ResetRequests | undefined;
		const { extension } = await loadFixture((pi) => {
			const resets = new ResetRequests(pi);
			requests = resets;
			pi.on("tool_execution_end", (event) => {
				ended.push(event);
			});
			pi.registerTool({
				name: "fails",
				label: "Fails",
				description: "Requests a reset before failing",
				parameters: Type.Object({}),
				async execute(id) {
					resets.request(id, "should not commit");
					if (throws) {
						throw failure;
					}
					return result;
				},
			});
		});
		const id = "failed-fixture-call";
		const call = executeFixtureTool(extension, "fails", {}, {}, { id });
		if (throws) {
			await assert.rejects(call, (error) => error === failure);
		} else {
			await call;
		}
		assert.deepEqual(ended, [
			{
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "fails",
				isError: true,
				result: throws ? failure : result,
			},
		]);
		const resets = requireValue(requests);
		assert.throws(() => resets.request(id, "tool has already ended"), /foreground tool batch/u);
		assert.deepEqual(
			resets.settle(
				[
					{
						role: "toolResult",
						toolCallId: id,
						toolName: "fails",
						content: [],
						isError: false,
						timestamp: 0,
					},
				],
				{ aborted: false },
			).reset,
			{ kind: "no-reset", reason: "failed" },
		);
	});
}

await test("fixture tools isolate concurrent generated calls and preserve explicit IDs end-to-end", async () => {
	const events = new Map<string, string[]>();
	const track = (id: string, event: string) => {
		const existing = events.get(id) ?? [];
		existing.push(event);
		events.set(id, existing);
	};
	const { extension } = await loadFixture((pi) => {
		pi.on("tool_execution_start", (event) => track(event.toolCallId, "start"));
		pi.on("tool_execution_end", (event) => track(event.toolCallId, "end"));
		pi.registerTool({
			name: "probe",
			label: "Probe",
			description: "Reports its tool call ID",
			parameters: Type.Object({}),
			async execute(id) {
				track(id, "execute");
				return { content: [{ type: "text", text: id }], details: undefined };
			},
		});
	});
	const results = await Promise.all([
		executeFixtureTool(extension, "probe", {}, {}),
		executeFixtureTool(extension, "probe", {}, {}),
		executeFixtureTool(extension, "probe", {}, {}, { id: "explicit" }),
	]);
	const ids = results.map(({ content: [block] }) => {
		assert.ok(block?.type === "text");
		return block.text;
	});
	assert.equal(new Set(ids).size, 3);
	assert.equal(ids.at(-1), "explicit");
	assert.deepEqual(events, new Map(ids.map((id) => [id, ["start", "execute", "end"]])));
});

await test("turn_end commits only the reset matching its exact completed tool call", async () => {
	const { handlers, tools, context } = await setup();
	const completed = [{ toolName: "new_context", toolCallId: "id", isError: false }];
	await run(tools, "new_context", { handoff: "automatic" }, context);
	assert.equal(await turnEnd(handlers, context, completed), undefined);

	await Promise.all([
		run(tools, "new_context", { handoff: "explicit" }, context, undefined, "id"),
		run(tools, "new_context", { handoff: "another automatic" }, context),
	]);
	const { entries } = record(await turnEnd(handlers, context, completed));
	assert.ok(Array.isArray(entries));
	assert.equal(record(entries[0])["summary"], "explicit");
});

await test("indexed branch fixtures distinguish explicit roots from implicit parent links", () => {
	const branch = indexedBranch([
		{ id: "a" },
		{ id: "b", parentId: null },
		{ id: "c" },
	]).getBranch();
	assert.deepEqual(
		branch.map((entry) => record(entry)["parentId"]),
		[null, null, "b"],
	);
});

await test("fixture results require MIME metadata for image content", () => {
	const image = { type: "image", data: "AAAA", mimeType: "image/png" };
	assert.deepEqual(fixtureResult({ content: [image] }).content, [image]);
	assert.throws(
		() => fixtureResult({ content: [{ type: "image", data: image.data }] }),
		/Expected a valid Posthorse tool result/u,
	);
});
