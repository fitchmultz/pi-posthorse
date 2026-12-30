import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyUniversalBoundary } from "../../src/boundary-adapter.ts";
import { AUTO_HANDOFF_PREFIX, posthorseDetails } from "../../src/core-contracts.ts";

await test("coding-agent preserves boundary policy and a provider block's guidance epoch", () => {
	const entry = {
		type: "compaction",
		details: posthorseDetails("overflow"),
		summary: AUTO_HANDOFF_PREFIX,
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
		summaryText: AUTO_HANDOFF_PREFIX,
	});
	assert.equal(
		classifyUniversalBoundary({ ...entry, details: posthorseDetails("explicit") })
			?.chainsAncestry,
		false,
	);
	assert.equal(
		classifyUniversalBoundary({ ...entry, details: { reason: "manual" } })?.kind,
		"native",
	);
});

await test("Durable summary envelopes preserve automatic ancestry, including a manual rollover", () => {
	const summaryText = `${AUTO_HANDOFF_PREFIX}\nRead the current task.`;
	const entry = {
		kind: "pi.compaction",
		head: 42,
		model: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summaryText}\n</summary>`,
					},
				],
			},
		],
	};
	for (const reason of ["threshold", "overflow", "manual"]) {
		assert.deepEqual(classifyUniversalBoundary({ ...entry, data: { reason } }), {
			source: "durable",
			reason,
			kind: reason === "manual" ? "rollover" : "automatic",
			window: true,
			chainsAncestry: true,
			freshGuidance: true,
			firstKeptId: 42,
			providerSummaryBlocked: false,
			summaryText,
		});
	}
	const native = classifyUniversalBoundary({
		...entry,
		data: { reason: "manual" },
		model: [{ role: "user", content: "native" }],
	});
	assert.equal(native?.kind, "native");
	assert.equal(native.window, false);
	assert.equal(native.chainsAncestry, false);
	assert.equal(native.freshGuidance, true);
	assert.equal(native.summaryText, "native");
});

await test("Durable resets start independent windows, with or without a handoff", () => {
	const reset = { kind: "pi.reset", head: 7, model: [{ role: "user", content: "start here" }] };
	assert.deepEqual(classifyUniversalBoundary(reset), {
		source: "durable",
		reason: "reset",
		kind: "reset",
		window: true,
		chainsAncestry: false,
		freshGuidance: true,
		firstKeptId: 7,
		providerSummaryBlocked: false,
		summaryText: "start here",
	});
	assert.equal(classifyUniversalBoundary({ kind: "pi.reset" })?.firstKeptId, null);
	for (const value of [
		undefined,
		null,
		[],
		{ type: "message" },
		{ kind: "pi.user" },
		{ kind: "pi.compaction", data: { reason: "invalid" } },
	]) {
		assert.equal(classifyUniversalBoundary(value), undefined);
	}
});

await test("universal boundary normalizes empty firstKeptEntryId, joins multi-part text with newlines, and trims Durable handoffs", () => {
	const emptyKept = classifyUniversalBoundary({
		type: "compaction",
		details: posthorseDetails("explicit"),
		summary: "Fresh context.",
		firstKeptEntryId: "",
	});
	assert.equal(emptyKept?.firstKeptId, null);

	const multiPart = classifyUniversalBoundary({
		kind: "pi.compaction",
		head: 10,
		data: { reason: "threshold" },
		model: [
			{
				role: "user",
				content: [
					{ type: "text", text: `  \n${AUTO_HANDOFF_PREFIX}` },
					{ type: "image", mimeType: "image/png", data: "YQ==" },
					{ type: "text", text: "Line two." },
				],
			},
		],
	});
	assert.equal(multiPart?.kind, "automatic");
	assert.equal(multiPart.window, true);
	assert.equal(multiPart.chainsAncestry, true);
	assert.equal(multiPart.summaryText, `  \n${AUTO_HANDOFF_PREFIX}\nLine two.`);
});

await test("Durable summary envelopes unwrap cleanly with empty text parts and surrounding whitespace", () => {
	const inner = `${AUTO_HANDOFF_PREFIX}\nRecovered durable inputs.`;
	const wrapped = `  The conversation history before this point was compacted into the following summary:\n\n<summary>\n${inner}\n</summary>\n`;
	const entry = {
		kind: "pi.compaction",
		head: 12,
		data: { reason: "threshold" },
		model: [
			{
				role: "user",
				content: [
					{ type: "text", text: "" },
					{ type: "text", text: wrapped },
					{ type: "text", text: "" },
				],
			},
		],
	};
	assert.deepEqual(classifyUniversalBoundary(entry), {
		source: "durable",
		kind: "automatic",
		reason: "threshold",
		window: true,
		chainsAncestry: true,
		freshGuidance: true,
		firstKeptId: 12,
		providerSummaryBlocked: false,
		summaryText: inner,
	});
});

await test("Durable head validates non-negative safe integers and non-empty strings", () => {
	for (const [head, expected] of [
		[0, 0],
		[42, 42],
		["kept", "kept"],
		["", null],
		[Number.NaN, null],
		[Number.POSITIVE_INFINITY, null],
		[-1, null],
		[1.5, null],
	] as const) {
		assert.equal(classifyUniversalBoundary({ kind: "pi.reset", head })?.firstKeptId, expected);
	}
});

await test("Durable pi.compaction preserves provider-summary blocks and Posthorse window classification", () => {
	const storedBlock = [
		{
			type: "providerSummary",
			provider: "anthropic",
			mode: "prefix",
			boundaryEntry: 5,
			leadingDeclarations: [{ role: "system", content: "sys", timestamp: 1 }],
			payload: {
				provider: "anthropic",
				api: "anthropic-messages",
				model: "claude-sonnet-5-5",
				scope: "prefix",
				block: { type: "compaction", content: "one-line summary" },
			},
		},
	];
	for (const [reason, expectedKind] of [
		["threshold", "automatic"],
		["overflow", "automatic"],
		["manual", "rollover"],
	] as const) {
		assert.deepEqual(
			classifyUniversalBoundary({
				kind: "pi.compaction",
				head: 5,
				data: { reason, providerSummary: storedBlock },
			}),
			{
				source: "durable",
				kind: expectedKind,
				reason,
				window: true,
				chainsAncestry: false,
				freshGuidance: false,
				firstKeptId: 5,
				providerSummaryBlocked: true,
				summaryText: "",
			},
		);
	}
	for (const reason of [undefined, "future"] as const) {
		assert.deepEqual(
			classifyUniversalBoundary({
				kind: "pi.compaction",
				head: 5,
				data:
					reason === undefined
						? { providerSummary: storedBlock }
						: { reason, providerSummary: storedBlock },
			}),
			{
				source: "durable",
				kind: "native",
				reason,
				window: false,
				chainsAncestry: false,
				freshGuidance: false,
				firstKeptId: 5,
				providerSummaryBlocked: true,
				summaryText: "",
			},
		);
	}
});
