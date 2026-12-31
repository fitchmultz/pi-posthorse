import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyUniversalBoundary } from "../../src/boundary-adapter.ts";
import {
	AUTO_HANDOFF_PREFIX,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
	posthorseDetails,
	stripDurableSummaryEnvelope,
} from "../../src/core-contracts.ts";

const handoff = `${AUTO_HANDOFF_PREFIX}\nRead the active task.`;

await test("coding-agent adapter preserves the provider guidance epoch and boundary identity", () => {
	const entry = {
		type: "compaction",
		details: posthorseDetails("overflow"),
		summary: handoff,
		firstKeptEntryId: "kept",
		providerSummary: { block: {} },
	};
	assert.deepEqual(classifyUniversalBoundary(entry), {
		source: "coding-agent",
		kind: "automatic",
		reason: "overflow",
		window: true,
		chainsAncestry: true,
		freshGuidance: false,
		firstKeptId: "kept",
		providerSummaryBlocked: true,
		summaryText: handoff,
	});
	assert.equal(classifyUniversalBoundary({ ...entry, firstKeptEntryId: "" })?.firstKeptId, null);
	assert.equal(
		classifyUniversalBoundary({ ...entry, details: { reason: "manual" } })?.kind,
		"native",
	);
});

await test("Durable maps wrapped summaries and provider checkpoints to distinct replay behavior", () => {
	const model = [
		{
			role: "user",
			content: [
				{ type: "text", text: "" },
				{
					type: "text",
					text: `  The conversation history before this point was compacted into the following summary:\n\n<summary>\n${handoff}\n</summary>\n`,
				},
				{ type: "text", text: "" },
			],
		},
	];
	const providerSummary = [
		{
			type: "providerSummary",
			provider: "anthropic",
			mode: "prefix",
			boundaryEntry: 42,
			leadingDeclarations: [{ role: "system", content: "instructions", timestamp: 1 }],
			payload: {
				provider: "anthropic",
				api: "anthropic-messages",
				model: "claude-sonnet-5-5",
				scope: "prefix",
				block: { type: "compaction", content: "summary" },
			},
		},
	];
	for (const [reason, input, kind, ancestry, blocked, summaryText] of [
		["threshold", { model }, "automatic", true, false, handoff],
		["threshold", { data: { providerSummary } }, "automatic", false, true, ""],
		["overflow", { data: { providerSummary } }, "automatic", false, true, ""],
		["manual", { model }, "rollover", true, false, handoff],
		["manual", { data: { providerSummary } }, "rollover", false, true, ""],
		[
			"manual",
			{ model: [{ role: "user", content: "native" }] },
			"native",
			false,
			false,
			"native",
		],
		["future", { data: { providerSummary } }, "native", false, true, ""],
		[undefined, { data: { providerSummary } }, "native", false, true, ""],
	] as const) {
		assert.deepEqual(
			classifyUniversalBoundary({
				kind: "pi.compaction",
				head: 42,
				...input,
				data: { ...("data" in input ? input.data : {}), reason },
			}),
			{
				source: "durable",
				kind,
				reason,
				window: kind !== "native",
				chainsAncestry: ancestry,
				freshGuidance: !blocked,
				firstKeptId: 42,
				providerSummaryBlocked: blocked,
				summaryText,
			},
			JSON.stringify({ reason, kind, blocked }),
		);
	}
});

await test("Durable resets begin independent windows and validate persisted head IDs", () => {
	const model = [{ role: "user", content: "start here" }];
	assert.deepEqual(classifyUniversalBoundary({ kind: "pi.reset", head: 0, model }), {
		source: "durable",
		reason: "reset",
		kind: "reset",
		window: true,
		chainsAncestry: false,
		freshGuidance: true,
		firstKeptId: 0,
		providerSummaryBlocked: false,
		summaryText: "start here",
	});
	for (const [head, expected] of [
		["kept", "kept"],
		[undefined, null],
		["", null],
		[-1, null],
		[1.5, null],
		[Number.MAX_SAFE_INTEGER + 1, null],
	] as const) {
		assert.equal(classifyUniversalBoundary({ kind: "pi.reset", head })?.firstKeptId, expected);
	}
	for (const value of [
		null,
		[],
		{ type: "message" },
		{ kind: "pi.user" },
		{
			kind: "pi.compaction",
			data: { reason: "invalid" },
		},
	]) {
		assert.equal(classifyUniversalBoundary(value), undefined);
	}
});

await test("Durable joins plain text parts around non-text content and only unwraps complete envelopes", () => {
	const record = classifyUniversalBoundary({
		kind: "pi.compaction",
		data: { reason: "threshold" },
		model: [
			{
				role: "user",
				content: [
					{ type: "text", text: ` \n${AUTO_HANDOFF_PREFIX}` },
					{ type: "image", mimeType: "image/png", data: "YQ==" },
					{ type: "text", text: "Line two." },
				],
			},
		],
	});
	assert.equal(record?.summaryText, ` \n${AUTO_HANDOFF_PREFIX}\nLine two.`);
	assert.equal(record.chainsAncestry, true);

	const wrap = (body: string) => DURABLE_SUMMARY_PREFIX + body + DURABLE_SUMMARY_SUFFIX;
	for (const body of ["", " text\n</summary>\n"]) {
		assert.deepEqual(stripDurableSummaryEnvelope(wrap(body)), { wrapped: true, body });
	}
	for (const raw of [
		"unwrapped",
		DURABLE_SUMMARY_PREFIX + "partial",
		wrap("body") + " trailing",
	]) {
		assert.deepEqual(stripDurableSummaryEnvelope(raw), { wrapped: false, body: raw });
	}
});
