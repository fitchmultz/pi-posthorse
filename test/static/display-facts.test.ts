import assert from "node:assert/strict";
import { test } from "node:test";
import {
	displayOf,
	displaySummary,
	historySections,
	notePreview,
	type PosthorseDisplay,
} from "../../src/ui/display.ts";

// Compile-checked against PosthorseDisplay so producer shapes and the saved-result schema stay aligned.
const validDisplays: readonly PosthorseDisplay[] = [
	{ kind: "context" },
	{
		kind: "context",
		usage: { tokens: 1_000, contextWindow: 100_000, percent: 1 },
		rollover: "enabled",
		rolloverAt: 84_000,
	},
	{
		kind: "context",
		usage: { tokens: 0, contextWindow: 100, percent: 0 },
		rollover: "enabled",
		rolloverAt: 0,
	},
	{
		kind: "context",
		usage: { tokens: 25.5, contextWindow: 100.5, percent: 25.37 },
		rolloverAt: 80.5,
	},
	{ kind: "context", usage: { tokens: null, contextWindow: 8_192, percent: null } },
	{ kind: "notes-list", count: 0 },
	{
		kind: "notes-search",
		count: 3,
		headerLength: 12,
		page: { offset: 0, end: 400, total: 900 },
		more: true,
		truncated: true,
	},
	{ kind: "note-read", headerLength: 20, offset: 0, end: 200, total: 900 },
	{ kind: "note-read", headerLength: 20, offset: 0, end: 200, total: 900, readOnly: true },
	{ kind: "note-write" },
	{ kind: "note-append" },
	{ kind: "new-context" },
	{ kind: "history-search", entries: [] },
	{
		kind: "history-search",
		entries: [{ headerLength: 60, length: 160 }],
		footerLength: 80,
		more: true,
		skipped: 2,
	},
	{
		kind: "history-read",
		headerLength: 10,
		footerLength: 0,
		offset: 0,
		end: 5,
		total: 10,
		imageOffset: 0,
		imageTotal: 2,
	},
	{
		kind: "history-read",
		headerLength: 60,
		footerLength: 75,
		offset: 0,
		end: 300,
		total: 900,
		imageOffset: 0,
		imageEnd: 1,
		imageTotal: 2,
	},
];

await test("displayOf accepts every valid producer shape and forward-compatible extra fields", () => {
	for (const display of validDisplays) {
		assert.deepEqual(displayOf(display), display);
	}
	assert.deepEqual(displayOf({ kind: "new-context", extra: true }), {
		kind: "new-context",
		extra: true,
	});
});

await test("displayOf rejects malformed values, invalid counts, and out-of-order ranges", () => {
	const baseHistoryRead = {
		kind: "history-read" as const,
		headerLength: 10,
		footerLength: 0,
		offset: 0,
		end: 5,
		total: 10,
		imageOffset: 0,
		imageEnd: 1,
		imageTotal: 2,
	};
	for (const value of [
		undefined,
		null,
		"context",
		{},
		{ kind: "future-display" },
		{ kind: "notes-list" },
		{ kind: "notes-list", count: 1, page: { offset: "0", end: 1, total: 1 } },
		{ kind: "note-read", offset: 0, end: 1 },
		{ kind: "note-read", offset: 0, end: 1, total: 1, readOnly: "yes" },
		{ kind: "history-search", entries: [{}] },
		{ kind: "history-read", headerLength: 1 },
		{ kind: "context", rollover: "sideways" },
		{ kind: "context", usage: { tokens: -10, contextWindow: 100, percent: 10 } },
		{ kind: "context", usage: { tokens: 10, contextWindow: 0, percent: 10 } },
		{ kind: "context", usage: { tokens: 10, contextWindow: 100, percent: -1 } },
		{ kind: "context", rollover: "enabled", rolloverAt: -10 },
		{ kind: "context", usage: { tokens: Number.NaN, contextWindow: 100, percent: null } },
		{
			kind: "context",
			usage: { tokens: 10, contextWindow: Number.POSITIVE_INFINITY, percent: null },
		},
		{ kind: "notes-list", count: -1 },
		{ kind: "notes-search", count: 1.5 },
		{ kind: "notes-search", count: 0, skipped: -1 },
		{ kind: "notes-list", count: 1, warningCount: 0.5 },
		{ kind: "notes-list", count: 1, headerLength: -1 },
		{ kind: "notes-list", count: 0, page: { offset: 5, end: 4, total: 10 } },
		{ kind: "notes-search", count: 0, page: { offset: 0, end: 2, total: 1 } },
		{ kind: "note-read", offset: -1, end: 1, total: 1 },
		{ kind: "note-read", offset: 0, end: 1.5, total: 2 },
		{ kind: "note-read", offset: 0, end: 0, total: 0.5 },
		{ kind: "note-read", offset: 2, end: 1, total: 3 },
		{ kind: "history-search", entries: [{ headerLength: -1, length: 1 }] },
		{ kind: "history-search", entries: [{ headerLength: 0, length: 1.5 }] },
		{ kind: "history-search", entries: [], skipped: 0.5 },
		{ kind: "history-search", entries: [], footerLength: 0.5 },
		{ ...baseHistoryRead, headerLength: 0.5 },
		{ ...baseHistoryRead, footerLength: -1 },
		{ ...baseHistoryRead, imageOffset: -1 },
		{ ...baseHistoryRead, imageEnd: 1.5 },
		{ ...baseHistoryRead, imageTotal: 2.5 },
	]) {
		assert.equal(displayOf(value), undefined, JSON.stringify(value));
	}

	const partialHistoryRead = {
		kind: "history-read" as const,
		headerLength: 10,
		footerLength: 0,
		offset: 0,
		end: 5,
		total: 10,
		imageOffset: 0,
		imageTotal: 2,
	};
	for (const value of [
		{ ...baseHistoryRead, offset: 6 },
		{ ...baseHistoryRead, end: 11 },
		{ ...baseHistoryRead, imageOffset: 2 },
		{ ...baseHistoryRead, imageEnd: 3 },
		{ ...partialHistoryRead, imageOffset: 4 },
	]) {
		assert.equal(displayOf(value), undefined, JSON.stringify(value));
		assert.deepEqual(displaySummary(value, { imageCount: 1 }).lines, []);
	}
});

await test("displaySummary formats note, search, read-only, and replay states with exact boundaries", () => {
	const legacyReadOnly =
		'Read-only live reference: notes read {"scope":"/s","path":"a.md"}\nbody';
	const cases: readonly (readonly [
		PosthorseDisplay | undefined,
		Parameters<typeof displaySummary>[1],
		ReturnType<typeof displaySummary>["lines"],
	])[] = [
		[
			{ kind: "note-read", offset: 0, end: 1, total: 1 },
			undefined,
			[{ text: "1 char · complete" }],
		],
		[{ kind: "note-read", offset: 0, end: 0, total: 0 }, undefined, [{ text: "Empty note" }]],
		[
			{ kind: "note-read", offset: 0, end: 5, total: 10 },
			undefined,
			[{ text: "Chars 0–5 of 10" }, { text: "Next offset 5", priority: true }],
		],
		[
			{ kind: "note-read", headerLength: 20, offset: 0, end: 5, total: 10, readOnly: true },
			undefined,
			[
				{ text: "Read-only reference", priority: true },
				{ text: "Chars 0–5 of 10" },
				{ text: "Next offset 5", priority: true },
			],
		],
		[
			{
				kind: "note-read",
				headerLength: legacyReadOnly.indexOf("\n") + 1,
				offset: 0,
				end: 4,
				total: 4,
			},
			{ raw: legacyReadOnly },
			[{ text: "Read-only reference", priority: true }, { text: "4 chars · complete" }],
		],
		[
			undefined,
			{ toolName: "notes", args: { op: "read", path: "a.md" }, raw: legacyReadOnly },
			[{ text: "Read-only reference", priority: true }],
		],
		[
			{ kind: "history-search", entries: [{ headerLength: 10, length: 20 }] },
			{ validSections: true },
			[{ text: "1 match · current branch" }],
		],
		[
			{
				kind: "notes-search",
				count: 2,
				page: { offset: 100, end: 400, total: 400 },
				truncated: true,
			},
			undefined,
			[
				{ text: "2 matches returned" },
				{ text: "Chars 100–400 of 400 · truncated; refine query", priority: true },
			],
		],
		[
			{
				kind: "notes-search",
				count: 0,
				skipped: 0,
				page: { offset: 5, end: 6, total: 10 },
			},
			undefined,
			[
				{ text: "0 matches returned" },
				{ text: "Chars 5–6 of 10" },
				{ text: "Next offset 6", priority: true },
			],
		],
		[
			{
				kind: "notes-list",
				count: 0,
				truncated: true,
				page: { offset: 0, end: 0, total: 0 },
			},
			undefined,
			[{ text: "No notes yet" }],
		],
		[
			{ kind: "notes-search", count: 0, skipped: 1 },
			undefined,
			[{ text: "No matches" }, { text: "[Not searched: 1 note over 1 MiB.]" }],
		],
		[
			{
				kind: "notes-search",
				count: 1,
				page: { offset: 0, end: 10, total: 10 },
				more: true,
			},
			undefined,
			[
				{ text: "1 match returned" },
				{ text: "Chars 0–10 of 10+" },
				{ text: "Next offset 10", priority: true },
			],
		],
		[
			{
				kind: "notes-list",
				count: 1,
				page: { offset: 0, end: 2, total: 2 },
				more: true,
			},
			undefined,
			[
				{ text: "1 note returned" },
				{ text: "Chars 0–2 of 2+" },
				{ text: "Next offset 2", priority: true },
			],
		],
		[
			{ kind: "note-write", replayed: true },
			{ args: { content: "" } },
			[{ text: "Cleared note (replayed)" }],
		],
		[
			{ kind: "note-write", replayed: true },
			{ args: { content: "note" } },
			[{ text: "Saved note (replayed)" }],
		],
		[
			{ kind: "note-write", replayed: false },
			{ args: { content: "note" } },
			[{ text: "Saved note" }],
		],
		[
			{ kind: "note-append", replayed: true },
			{ args: {} },
			[{ text: "Appended to note (replayed)" }],
		],
		[{ kind: "note-append", replayed: false }, { args: {} }, [{ text: "Appended to note" }]],
	];
	for (const [display, ctx, expected] of cases) {
		assert.deepEqual(displaySummary(display, ctx).lines, expected, JSON.stringify(display));
	}
});

await test("displaySummary reports history-read image ranges, continuations, and attachment folding", () => {
	type HistoryReadFields = Omit<
		Extract<PosthorseDisplay, { readonly kind: "history-read" }>,
		"kind" | "headerLength"
	>;
	const paged = displaySummary(
		{
			kind: "history-read",
			headerLength: 10,
			offset: 0,
			end: 100,
			total: 300,
			imageOffset: 0,
			imageEnd: 3,
			imageTotal: 5,
		},
		{ imageCount: 3, showImages: false },
	);
	assert.deepEqual(paged, {
		lines: [
			{ text: "Chars 0–100 of 300" },
			{ text: "Images 1–3 of 5 (hidden)", priority: true },
			{ text: "Next offset 100", priority: true },
			{ text: "Image offset 3", priority: true },
		],
		coversAttachments: true,
	});
	assert.equal(
		displaySummary(
			{ kind: "history-read", headerLength: 10, offset: 0, end: 100, total: 300 },
			{ imageCount: 1, showImages: false },
		).coversAttachments,
		false,
	);

	const cases: readonly (readonly [HistoryReadFields, readonly string[]])[] = [
		[
			{ offset: 0, end: 100, total: 100, imageOffset: 0, imageEnd: 3, imageTotal: 5 },
			["Chars 0–100 of 100", "Images 1–3 of 5", "Next offset 100", "Image offset 3"],
		],
		[
			{ offset: 0, end: 0, total: 0, imageOffset: 0, imageEnd: 1, imageTotal: 2 },
			["No text", "Images 1–1 of 2", "Next offset 0", "Image offset 1"],
		],
		[
			{ offset: 0, end: 100, total: 300, imageOffset: 3, imageEnd: 5, imageTotal: 5 },
			["Chars 0–100 of 300", "Images 4–5 of 5", "Next offset 100"],
		],
		[
			{ offset: 100, end: 200, total: 500, imageOffset: 5, imageEnd: 5, imageTotal: 5 },
			["Chars 100–200 of 500", "Next offset 200"],
		],
		[
			{ offset: 0, end: 3, total: 3, imageOffset: 0, imageEnd: 1, imageTotal: 1 },
			["3 chars · complete", "Images 1–1 of 1"],
		],
		[
			{ offset: 0, end: 0, total: 0, imageOffset: 0, imageEnd: 1, imageTotal: 1 },
			["No text", "Images 1–1 of 1"],
		],
		[
			{ offset: 0, end: 0, total: 0, imageOffset: 0, imageEnd: 0, imageTotal: 0 },
			["Empty entry"],
		],
		[
			{ offset: 100, end: 300, total: 300, imageOffset: 0, imageEnd: 2, imageTotal: 2 },
			["Chars 100–300 of 300 · final page", "Images 1–2 of 2"],
		],
	];
	for (const [fields, expected] of cases) {
		const summary = displaySummary({ kind: "history-read", headerLength: 10, ...fields });
		assert.deepEqual(
			summary.lines.map(({ text }) => text),
			expected,
			JSON.stringify(fields),
		);
	}
});

await test("notePreview and historySections slice verified spans and fall back on mismatched offsets", () => {
	const header = "File: page.md\n";
	const footer = "\n[chars 0-5 of 40; continue with offset 5]";
	const legacyNotice = "[Not searched: 1 note over 1 MiB.]\n";
	const match = "a.md:1: hit";
	const searchFooter = "\n[chars 0-11 of 40; continue with offset 11]";

	const previewCases: readonly (readonly [
		string,
		PosthorseDisplay,
		{ body: string; trimmed: boolean },
	])[] = [
		[
			`${header}alpha${footer}`,
			{ kind: "note-read", headerLength: header.length, offset: 0, end: 5, total: 40 },
			{ body: "alpha", trimmed: true },
		],
		// Legacy notes-search without skips or warnings keeps its notice visible and trims the footer.
		[
			`${legacyNotice}${match}${searchFooter}`,
			{
				kind: "notes-search",
				count: 1,
				skipped: 0,
				warningCount: 0,
				headerLength: legacyNotice.length,
				page: { offset: 0, end: match.length, total: 40 },
			},
			{ body: `${legacyNotice}${match}`, trimmed: true },
		],
		[
			"a.md:1: hi\n[Search truncated at offset 100; refine the query to see more matches.]",
			{
				kind: "notes-search",
				count: 1,
				headerLength: 0,
				truncated: true,
				page: { offset: 0, end: 10, total: 10 },
			},
			{ body: "a.md:1: hi", trimmed: true },
		],
		[
			"untrimmed text",
			{ kind: "note-read", headerLength: 0, offset: 0, end: 5, total: 40 },
			{ body: "untrimmed text", trimmed: false },
		],
		[
			"legacy body",
			{ kind: "note-read", headerLength: 999, offset: 0, end: 11, total: 11 },
			{ body: "legacy body", trimmed: false },
		],
		[
			"SECRET NOTE CONTENT",
			{ kind: "note-read", headerLength: 7, offset: 0, end: 19, total: 19 },
			{ body: "SECRET NOTE CONTENT", trimmed: false },
		],
	];
	for (const [raw, display, expected] of previewCases) {
		assert.deepEqual(notePreview(raw, display), expected, raw);
	}

	const hHeader = "2026-09-06T17:43:46Z [window w] [e1] [chars 0-5 of 20] ";
	const hFooter = '\nMore remains; call history read with id "e1" and offset 5.';
	const sectionCases: readonly (readonly [
		string,
		PosthorseDisplay,
		ReturnType<typeof historySections>,
	])[] = [
		[
			`${hHeader}hello${hFooter}`,
			{
				kind: "history-read",
				headerLength: hHeader.length,
				footerLength: hFooter.length,
				offset: 0,
				end: 5,
				total: 20,
			},
			[{ header: hHeader.trimEnd(), body: "hello" }],
		],
		[
			"ab:cd\nef:gh",
			{
				kind: "history-search",
				entries: [
					{ headerLength: 3, length: 5 },
					{ headerLength: 3, length: 5 },
				],
			},
			[
				{ header: "ab:", body: "cd" },
				{ header: "ef:", body: "gh" },
			],
		],
		[
			"ab:cdXef:gh",
			{
				kind: "history-search",
				entries: [
					{ headerLength: 3, length: 5 },
					{ headerLength: 3, length: 5 },
				],
			},
			undefined,
		],
		[
			`${hHeader}hello`,
			{
				kind: "history-read",
				headerLength: hHeader.length,
				footerLength: 999,
				offset: 0,
				end: 5,
				total: 20,
			},
			undefined,
		],
	];
	for (const [raw, display, expected] of sectionCases) {
		assert.deepEqual(historySections(raw, display), expected, raw);
	}
});
