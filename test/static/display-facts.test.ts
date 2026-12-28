import assert from "node:assert/strict";
import { test } from "node:test";
import {
	displayOf,
	displaySummary,
	historySections,
	notePreview,
	type PosthorseDisplay,
} from "../../src/ui/display.ts";

// The project types every display the app produces, so this list fails to compile when a producer
// shape and the saved-result schema disagree.
const displays: readonly PosthorseDisplay[] = [
	{ kind: "context" },
	{
		kind: "context",
		usage: { tokens: 1_000, contextWindow: 100_000, percent: 1 },
		rollover: "enabled",
		rolloverAt: 84_000,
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
	{
		kind: "note-read",
		headerLength: 20,
		offset: 0,
		end: 200,
		total: 900,
		readOnly: true,
	},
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

await test("every display the app produces is accepted by the saved-result schema", () => {
	for (const display of displays) {
		assert.deepEqual(displayOf(display), display);
	}
});

await test("an incomplete or unknown display is not trusted", () => {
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
	]) {
		assert.equal(displayOf(value), undefined);
	}
});

await test("extra facts do not invalidate an otherwise known display", () => {
	assert.deepEqual(displayOf({ kind: "new-context", extra: true }), {
		kind: "new-context",
		extra: true,
	});
});

await test("summaries use singular counts for one character and one match", () => {
	assert.deepEqual(displaySummary({ kind: "note-read", offset: 0, end: 1, total: 1 }).lines, [
		{ text: "1 char · complete" },
	]);
	assert.deepEqual(
		displaySummary(
			{
				kind: "history-search",
				entries: [{ headerLength: 10, length: 20 }],
			},
			{ validSections: true },
		).lines,
		[{ text: "1 match · current branch" }],
	);
	assert.deepEqual(
		displaySummary({
			kind: "notes-search",
			count: 2,
			page: { offset: 100, end: 400, total: 400 },
			truncated: true,
		}).lines,
		[
			{ text: "2 matches returned" },
			{ text: "Chars 100–400 of 400 · truncated; refine query", priority: true },
		],
	);
});

await test("read-only note reads surface prioritized provenance for current and legacy receipts", () => {
	assert.deepEqual(
		displaySummary({
			kind: "note-read",
			headerLength: 20,
			offset: 0,
			end: 5,
			total: 10,
			readOnly: true,
		}).lines,
		[
			{ text: "Read-only reference", priority: true },
			{ text: "Chars 0–5 of 10" },
			{ text: "Next offset 5", priority: true },
		],
	);
	const legacyRaw = 'Read-only live reference: notes read {"scope":"/s","path":"a.md"}\nbody';
	assert.equal(
		displaySummary(
			{
				kind: "note-read",
				headerLength: legacyRaw.indexOf("\n") + 1,
				offset: 0,
				end: 4,
				total: 4,
			},
			{ raw: legacyRaw },
		).lines[0]?.text,
		"Read-only reference",
	);
	assert.deepEqual(
		displaySummary(undefined, {
			toolName: "notes",
			args: { op: "read", path: "a.md" },
			raw: legacyRaw,
		}).lines,
		[{ text: "Read-only reference", priority: true }],
	);
	assert.deepEqual(
		displaySummary({ kind: "note-read", offset: 0, end: 5, total: 10 }).lines.map(
			({ text }) => text,
		),
		["Chars 0–5 of 10", "Next offset 5"],
	);
});

await test("history read summaries report structured image ranges, priority continuations, and attachment folding", () => {
	const summary = (
		display: Extract<PosthorseDisplay, { readonly kind: "history-read" }>,
		imageCount = 0,
		showImages = true,
	) => displaySummary(display, { imageCount, showImages });
	const texts = (display: Extract<PosthorseDisplay, { readonly kind: "history-read" }>) =>
		summary(display).lines.map(({ text }) => text);

	const paged = summary(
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
		3,
		false,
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

	assert.deepEqual(
		texts({
			kind: "history-read",
			headerLength: 10,
			offset: 0,
			end: 100,
			total: 100,
			imageOffset: 0,
			imageEnd: 3,
			imageTotal: 5,
		}),
		["Chars 0–100 of 100", "Images 1–3 of 5", "Next offset 100", "Image offset 3"],
	);
	assert.deepEqual(
		texts({
			kind: "history-read",
			headerLength: 10,
			offset: 0,
			end: 100,
			total: 300,
			imageOffset: 3,
			imageEnd: 5,
			imageTotal: 5,
		}),
		["Chars 0–100 of 300", "Images 4–5 of 5", "Next offset 100"],
	);
	assert.deepEqual(
		texts({
			kind: "history-read",
			headerLength: 10,
			offset: 100,
			end: 200,
			total: 500,
			imageOffset: 5,
			imageEnd: 5,
			imageTotal: 5,
		}),
		["Chars 100–200 of 500", "Next offset 200"],
	);
	assert.deepEqual(
		texts({
			kind: "history-read",
			headerLength: 10,
			offset: 0,
			end: 3,
			total: 3,
			imageOffset: 0,
			imageEnd: 1,
			imageTotal: 1,
		}),
		["3 chars · complete", "Images 1–1 of 1"],
	);
	assert.deepEqual(
		texts({
			kind: "history-read",
			headerLength: 10,
			offset: 0,
			end: 0,
			total: 0,
			imageOffset: 0,
			imageEnd: 1,
			imageTotal: 1,
		}),
		["No text", "Images 1–1 of 1"],
	);
	assert.deepEqual(
		texts({
			kind: "history-read",
			headerLength: 10,
			offset: 0,
			end: 0,
			total: 0,
			imageOffset: 0,
			imageEnd: 0,
			imageTotal: 0,
		}),
		["Empty entry"],
	);
	assert.deepEqual(
		texts({
			kind: "history-read",
			headerLength: 10,
			offset: 100,
			end: 300,
			total: 300,
			imageOffset: 0,
			imageEnd: 2,
			imageTotal: 2,
		}),
		["Chars 100–300 of 300 · final page", "Images 1–2 of 2"],
	);
	assert.equal(
		summary(
			{ kind: "history-read", headerLength: 10, offset: 0, end: 100, total: 300 },
			1,
			false,
		).coversAttachments,
		false,
	);
});

await test("notePreview and historySections slice verified spans without regexes", () => {
	const header = "File: page.md\n";
	const footer = "\n[chars 0-5 of 40; continue with offset 5]";
	assert.deepEqual(
		notePreview(`${header}alpha${footer}`, {
			kind: "note-read",
			headerLength: header.length,
			offset: 0,
			end: 5,
			total: 40,
		}),
		{ body: "alpha", trimmed: true },
	);
	// Legacy notes-search without skipped/warningCount keeps its header visible while trimming footer.
	const legacyNotice = "[Not searched: 1 note over 1 MiB.]\n";
	const match = "a.md:1: hit";
	const searchFooter = "\n[chars 0-11 of 40; continue with offset 11]";
	assert.deepEqual(
		notePreview(`${legacyNotice}${match}${searchFooter}`, {
			kind: "notes-search",
			count: 1,
			headerLength: legacyNotice.length,
			page: { offset: 0, end: match.length, total: 40 },
		}),
		{ body: `${legacyNotice}${match}`, trimmed: true },
	);
	// Mismatched spans fall back safely instead of cutting note content.
	assert.deepEqual(
		notePreview("untrimmed text", {
			kind: "note-read",
			headerLength: 0,
			offset: 0,
			end: 5,
			total: 40,
		}),
		{ body: "untrimmed text", trimmed: false },
	);

	const hHeader = "2026-09-06T17:43:46Z [window w] [e1] [chars 0-5 of 20] ";
	const hFooter = '\nMore remains; call history read with id "e1" and offset 5.';
	assert.deepEqual(
		historySections(`${hHeader}hello${hFooter}`, {
			kind: "history-read",
			headerLength: hHeader.length,
			footerLength: hFooter.length,
			offset: 0,
			end: 5,
			total: 20,
		}),
		[{ header: hHeader.trimEnd(), body: "hello" }],
	);
	assert.equal(
		historySections(`${hHeader}hello`, {
			kind: "history-read",
			headerLength: hHeader.length,
			footerLength: 999,
			offset: 0,
			end: 5,
			total: 20,
		}),
		undefined,
	);
});
