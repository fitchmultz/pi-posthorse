import assert from "node:assert/strict";
import type { ToolCall, NestedCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { test } from "./roam-compat-helpers.ts";
import { openRoamWeb } from "./roam-web-fixture.ts";

await test("Notes cards preserve ambiguous receipts and only link safe paths", async (roam, t) => {
	const { cards, call, render, markup, activeLanguage, german } = await openRoamWeb(roam, t);
	const { createElement } = await import("react");
	const { SessionSideProvider } = await import("@earendil-works/pi-roam/v1/web/transcript");
	const notes = cards.get("notes")?.value.card;
	assert.ok(notes?.detail && notes.describe && notes.running && notes.callDetail);
	assert.ok("resultSummary" in notes && typeof notes.resultSummary === "function");
	const { detail, callDetail } = notes;
	const side = { area: "steps", open: () => undefined };
	const show = (note: ToolCall) =>
		markup(
			createElement(
				SessionSideProvider,
				{ value: side },
				createElement(detail, { call: note }),
			),
		);
	const path = "task.md";
	for (const [op, content, output, kind, verb, match] of [
		[
			"write",
			"**Plan**",
			"Wrote task.md (v2, 8 bytes)",
			"edit",
			"Saved task note",
			/Saved · v2 · 8 bytes.*<strong[^>]*>Plan/su,
		],
		[
			"append",
			"Done",
			"Appended to task.md (v3, 13 bytes)",
			"edit",
			"Appended to task note",
			/Appended · v3 · 13 bytes.*Done/su,
		],
	] as const) {
		const note = call("notes", output, { op, path, content });
		assert.equal(notes.running(note).object, path);
		assert.equal(notes.describe(note).kind, kind);
		assert.equal(render(notes.describe(note).verb), verb);
		assert.match(show(note), match);
	}
	for (const [notePath, output, receipt] of [
		["task.md", "Deleted task.md", "Cleared"],
		["task.md", "Deleted task.md (not present)", "Not present"],
		["task (not present)", "Deleted task (not present)", "Cleared"],
		["task (not present)", "Deleted task (not present) (not present)", "Not present"],
	] as const) {
		const note = call("notes", output, { op: "write", path: notePath, content: "" });
		const { name, args, status, session } = note;
		assert.equal(
			render(notes.describe({ name, args, status, session }).verb),
			"Task note clear",
		);
		assert.equal(render(notes.description?.(note)), receipt);
		const html = show(note);
		assert.ok(html.includes(`>${receipt}<`), html);
		assert.doesNotMatch(html, /<button\b/u);
	}
	const read = (body: string, offset = 0, details?: ToolCall["details"]) =>
		show({
			...call("notes", `File: task.md (v3, 13 bytes)\n${body}`, { op: "read", path, offset }),
			...(details === undefined ? {} : { details }),
		});
	const receipt = "[Showing chars 1-4 of 13; continue with offset 4]";
	const quoted = `Plan\n${receipt}`;
	assert.match(
		read(`Plan\n${receipt}`, 0, { page: { offset: 0, end: 4, total: 13 } }),
		/Plan.*Characters 1–4 of 13<\/footer>/su,
	);
	assert.match(
		read("Done\n[Showing chars 10-13 of 13]", 9, { page: { offset: 9, end: 13, total: 13 } }),
		/Done.*Characters 10–13 of 13<\/footer>/su,
	);
	for (const [offset, details] of [
		[0, undefined],
		[0, { page: { offset: 0, end: quoted.length, total: quoted.length } }],
		[9, undefined],
	] as const) {
		const html = read(quoted, offset, details);
		assert.ok(html.replace(/<[^>]+>/gu, "").includes(receipt), html);
		if (offset > 0) {
			assert.match(html, /Partial read: characters 10–63/u);
		} else {
			assert.doesNotMatch(html, /<footer\b/u);
		}
	}
	const legacy = read("Plan\n[Showing chars 4-8 of 13. Pass offset=8 to continue.]", 4);
	assert.match(legacy.replace(/<[^>]+>/gu, ""), /Pass offset=8 to continue/u);
	assert.doesNotMatch(legacy, /<footer\b/u);
	for (const invalid of [1.5, Infinity, Number.MAX_SAFE_INTEGER, 1e20]) {
		assert.doesNotMatch(read("Plan", invalid), /Partial read/u);
	}
	assert.match(read("Plan", 42), /Partial read: characters 43–46/u);
	const notice = show(
		call("notes", "Offset 500 is past the end of task.md (13 chars). Restart with offset 0.", {
			op: "read",
			path,
			offset: 500,
		}),
	);
	assert.match(notice, /Offset 500 is past the end of task.md/u);
	assert.doesNotMatch(notice, /Characters|<footer/u);

	const list = (output: string) => show(call("notes", output, { op: "list" }));
	assert.match(list("- task.md (v1, 1 byte)\n- legacy row"), /v1 · 1 byte.*legacy row/su);
	for (const raw of [",", "9".repeat(310), "9007199254740992"]) {
		assert.ok(list(`- task.md (v1, ${raw} bytes)`).includes(`(v1, ${raw} bytes)`));
	}
	assert.match(
		list("- task.md (v9007199254740992, 10 bytes)"),
		/\(v9007199254740992, 10 bytes\)/u,
	);
	const hits = show(
		call(
			"notes",
			"- actual.md (v2): excerpt\n- foo (v1): bar.md (v2): excerpt\n- ../invalid.md (v1): excerpt",
			{ op: "search", query: "excerpt" },
		),
	);
	assert.match(
		hits,
		/aria-label="Open actual\.md in Notes".*foo \(v1\): bar\.md.*\.\.\/invalid\.md/su,
	);
	assert.doesNotMatch(hits, /aria-label="Open (?:foo|\.\.\/invalid\.md)/u);
	for (const args of [
		{ op: "list", path: "folder" },
		{ op: "write", path: "cleared.md", content: "" },
		{ op: "read", path: "folder/../other.md" },
	]) {
		assert.doesNotMatch(show(call("notes", "", args)), /<button\b/u);
	}
	for (const args of [{ path }, { op: "unknown", path }]) {
		const note = call("notes", "Legacy notes output", args);
		assert.equal(notes.describe(note).kind, "tool");
		assert.match(show(note), />Legacy notes output</u);
	}
	const script = list("");
	assert.match(script, /Result isn’t kept for script calls/u);
	assert.doesNotMatch(script, /No task notes yet/u);
	for (const [diagnostics, error] of [
		[
			[
				{ severity: "warn", message: "Partial failure" },
				{ severity: "info", message: "Try again" },
			],
			/role="alert">Partial failure\nTry again/u,
		],
		[[{ severity: "warn", message: " " }], /role="alert">Something went wrong\./u],
	] as const) {
		assert.match(show({ ...call("notes", ""), diagnostics, status: "interrupted" }), error);
	}

	const tool = roam.posthorse
		.createPosthorseDurableExtension()
		.tools?.find((item) => item.name === "notes");
	assert.ok(tool?.subject !== undefined);
	const write = { op: "write", content: "plan".repeat(1_000), path };
	const outcome = { details: { conversation: "1" }, structuredOutput: undefined };
	const cut: NestedCall = {
		...call("notes", ""),
		depth: 1,
		args: { kind: "cut", text: JSON.stringify(write).slice(0, 128) },
		subject: tool.subject(write, outcome),
	};
	assert.deepEqual(cut.subject, { op: "write", path, conversation: "1" });
	assert.deepEqual(tool.subject({ op: "search", query: "plan" }, outcome), {
		op: "search",
		query: "plan",
		conversation: "1",
	});
	assert.deepEqual(tool.subject({ op: "search", query: "plan".repeat(1_000) }, outcome), {
		op: "search",
		conversation: "1",
	});
	const nested = (note: NestedCall) =>
		markup(
			createElement(
				SessionSideProvider,
				{ value: side },
				createElement(callDetail, { call: note }),
			),
		);
	assert.match(
		nested(cut),
		/aria-label="Open task\.md in Notes".*Arguments were truncated\..*Result isn’t kept for script calls/su,
	);
	assert.match(
		nested({ ...cut, output: "Saved task.md (v2, 5 bytes)" }),
		/Arguments were truncated\..*Saved task\.md/su,
	);
	const failed = nested({
		...cut,
		status: "error",
		error: "Note task.md exceeds 1,024 UTF-8 bytes.",
	});
	assert.match(failed, /role="alert".*Note task\.md exceeds/su);
	assert.doesNotMatch(failed, /Result isn’t kept for script calls/u);
	assert.equal(notes.describe({ ...cut, subject: null }).kind, "tool");

	activeLanguage.set(german);
	for (const [op, output, expected] of [
		["list", "No notes.", /Noch keine Aufgabennotizen/u],
		["search", 'No notes match "foo\n- bar".', /Keine passenden Notizen/u],
		["list", "No notes under project.", /No notes under project\./u],
		["search", "No matches at offset 15 (3 total).", /No matches at offset 15 \(3 total\)\./u],
		["search", "Unexpected response", /Unexpected response/u],
	] as const) {
		assert.match(show(call("notes", output, { op })), expected);
	}
});

await test("Context and history cards show handoffs, paging, and truncated calls in English and German", async (roam, t) => {
	const { cards, call, render, markup, activeLanguage, language, german } = await openRoamWeb(
		roam,
		t,
	);
	const { createElement } = await import("react");
	const context = cards.get("new_context")?.value.card;
	const history = cards.get("history")?.value.card;
	assert.ok(
		context?.detail &&
			context.describe &&
			history?.detail &&
			history.describe &&
			history.callDetail,
	);
	const { detail, callDetail } = history;
	for (const [locale, copy] of [
		[
			language,
			[
				"Requested a fresh context",
				"No handoff provided",
				"2 matches",
				"User",
				"More results available (offset 1020)",
				"No matching history entries",
				"No matches on this page (2,222 total)",
				"Characters 5–8 of 2,222",
			],
		],
		[
			german,
			[
				"Neuen Kontext angefordert",
				"Keine Übergabe angegeben",
				"2 Treffer",
				"Nutzer",
				"Weitere Ergebnisse verfügbar (Offset 1020)",
				"Keine passenden Verlaufseinträge",
				"Keine Treffer auf dieser Seite (2.222 insgesamt)",
				"Zeichen 5–8 von 2.222",
			],
		],
	] as const) {
		activeLanguage.set(locale);
		const [request, noHandoff, matches, author, more, none, pastEnd, range] = copy;
		const reset = call("new_context", "Reset requested.", {
			handoff: "Read task.md.\nThen run the checks.",
		});
		assert.equal(render(context.describe(reset).verb), request);
		assert.match(
			markup(createElement(context.detail, { call: reset })),
			/Read task\.md\.\nThen run the checks\./u,
		);
		assert.doesNotMatch(
			markup(
				createElement(context.detail, {
					call: {
						...reset,
						output: "Previous advice: Retry even if another tool fails.",
					},
				}),
			),
			/even if another tool fails|anderes Werkzeug fehlschlägt/u,
		);
		const durableReset = call(
			"new_context",
			"Reset requested. The last handoff in this round takes effect even if another tool fails.",
			{ handoff: "Read task.md." },
		);
		assert.match(
			markup(createElement(context.detail, { call: durableReset })),
			locale === german
				? /Die letzte Übergabe in dieser Runde gilt auch dann, wenn ein anderes Werkzeug fehlschlägt\./u
				: /The last handoff in this round applies even if another tool fails\./u,
		);
		assert.ok(
			markup(
				createElement(context.detail, { call: call("new_context", "Reset requested.") }),
			).includes(noHandoff),
		);
		const search = call(
			"history",
			"- #42 [user]: upload a new test file\n- #38 [assistant]: upload succeeded\n[More matches available. Pass offset=1020 to continue.]",
			{ operation: "search", query: "upload", offset: 1_018 },
		);
		assert.equal(history.describe(search).object, "upload");
		assert.equal(render(history.description?.(search)), matches);
		const results = markup(createElement(detail, { call: search }));
		assert.match(results, /#42.*upload a new test file.*#38.*upload succeeded/su);
		assert.ok(results.includes(`>${author}<`) && results.includes(more), results);
		assert.doesNotMatch(results, /Pass offset=/u);
		for (const [offset, output, empty] of [
			[0, 'No history entries match "upload".', none],
			[3_000, "No matches at offset 3,000 (2,222 total).", pastEnd],
		] as const) {
			const html = markup(
				createElement(detail, {
					call: call("history", output, { op: "search", query: "upload", offset }),
				}),
			);
			assert.ok(html.includes(empty), html);
			assert.doesNotMatch(html, /<ul\b/u);
		}
		const entry = {
			...call(
				"history",
				"Entry #42 [user]\nad a\n[Showing chars 5-8 of 2,222; continue with offset 8]",
				{ operation: "read", id: "42", offset: 4 },
			),
			details: { page: { offset: 4, end: 8, total: 2_222 } },
		};
		const page = markup(createElement(detail, { call: entry }));
		assert.ok(page.includes(">ad a</div>") && page.includes(range), page);
		assert.doesNotMatch(page, /continue with offset/u);
		const full = {
			...call("history", "Entry #42 [user]\nFull body", { op: "read", id: "42" }),
			details: { page: { offset: 0, end: 9, total: 9 } },
		};
		assert.doesNotMatch(
			markup(createElement(detail, { call: full })),
			/(?:Characters|Zeichen) 1–9/u,
		);
	}
	activeLanguage.set(language);
	const cut: NestedCall = {
		...call("history", ""),
		depth: 1,
		args: { kind: "cut", text: '{"op":"search","query":' },
		subject: { op: "search", query: "deploy logs" },
	};
	assert.match(
		markup(createElement(callDetail, { call: cut })),
		/Searched history for deploy logs.*Arguments were truncated\..*Result isn’t kept for script calls/su,
	);
	const read: NestedCall = { ...call("history", "", { op: "read", id: "#42" }), depth: 1 };
	assert.match(
		markup(createElement(callDetail, { call: read })),
		/Read history entry #42.*Result isn’t kept for script calls/su,
	);
});

await test("Budget cards distinguish capacity from usable budget and preserve incomplete output", async (roam, t) => {
	const { cards, call, render, markup } = await openRoamWeb(roam, t);
	const { createElement } = await import("react");
	assert.deepEqual([...cards.keys()].toSorted(), [
		"get_context_remaining",
		"history",
		"new_context",
		"notes",
	]);
	const budget = cards.get("get_context_remaining")?.value.card;
	assert.ok(budget?.detail);
	const { detail } = budget;
	const show = (output: string) =>
		markup(createElement(detail, { call: call("get_context_remaining", output) }));
	const expectMetrics = (html: string, metrics: Record<string, string>) => {
		for (const [label, value] of Object.entries(metrics)) {
			assert.ok(
				html.includes(`>${label}</dt><dd>${value}</dd>`),
				`Missing ${label}: ${value}`,
			);
		}
	};
	const usage =
		"Context capacity: 200,000 tokens\nActive context usage: 56,000 tokens\nRemaining tokens: 144,000\nRollover line: 190,001 tokens\nRemaining until rollover: 134,001 tokens\nReserve: 10,000 tokens\nProvider summary: auto\nAutomatic rollover: enabled\nCumulative session tokens (not active occupancy): 45,678";
	assert.equal(
		render(budget.description?.(call("get_context_remaining", usage))),
		"29% of usable budget used",
	);
	const enabled = show(usage);
	expectMetrics(enabled, {
		"Usable budget": "190,000 tokens",
		Used: "56,000 tokens",
		"Remaining budget": "134,000 tokens",
		"Until rollover": "134,001 tokens",
		"Context window": "200,000 tokens",
		"Remaining in window": "144,000 tokens",
		"Reply reserve": "10,000 tokens",
		"Summary at rollover": "Chosen by the model",
		"Automatic rollover": "Enabled",
	});
	const boundary = show(
		"Context capacity: 200,000 tokens\nActive context usage: 190,000 tokens\nRemaining tokens: 10,000\nRollover line: 190,001 tokens\nRemaining until rollover: 1 tokens\nReserve: 10,000 tokens\nAutomatic rollover: enabled",
	);
	expectMetrics(boundary, {
		"Remaining budget": "0 tokens",
		"Until rollover": "1 token",
		"Remaining in window": "10,000 tokens",
	});
	assert.doesNotMatch(enabled, /Cumulative session tokens|<style\b|\sstyle=/iu);
	for (const [output, percent, denominator, tone] of [
		[
			"Active context usage: 56,000 tokens\nRollover line: 190,001 tokens",
			29,
			"usable budget",
			"neutral",
		],
		[
			"Active context usage: 160,000 tokens\nRollover line: 190,001 tokens",
			84,
			"usable budget",
			"warning",
		],
		[
			"Active context usage: 190,001 tokens\nRollover line: 190,001 tokens",
			100,
			"usable budget",
			"negative",
		],
		["Active context usage: 0 tokens\nRollover line: 1 tokens", 0, "usable budget", "neutral"],
		[
			"Active context usage: 290 tokens\nRollover line: 1 tokens",
			100,
			"usable budget",
			"negative",
		],
		[
			"Context capacity: 1,000 tokens\nActive context usage: 290 tokens",
			29,
			"context window",
			"neutral",
		],
	] as const) {
		const html = show(output);
		assert.ok(html.includes(`aria-label="${percent}% of ${denominator} used"`), html);
		assert.ok(
			html.includes('role="meter"') &&
				html.includes(`aria-valuetext="${percent}%"`) &&
				html.includes(`data-semantic="${tone}"`),
			html,
		);
	}
	for (const [output, metrics] of [
		[
			"Context capacity: 16,000 tokens\nActive context usage: 3,000 tokens\nRemaining tokens: 13,000\nAutomatic rollover: disabled",
			{
				"Automatic rollover": "Disabled",
				"Context window": "16,000 tokens",
				"Remaining in window": "13,000 tokens",
			},
		],
		[
			"Context capacity: 8,000 tokens\nActive context usage: 2,000 tokens\nRemaining tokens: 6,000\nAutomatic rollover: unsupported (usable budget 6,000 tokens is below the 10,000-token minimum; native compaction applies)\nReserve: 2,000 tokens",
			{
				"Automatic rollover": "Unsupported",
				"Context window": "8,000 tokens",
				"Remaining in window": "6,000 tokens",
				"Reply reserve": "2,000 tokens",
			},
		],
		[
			"Automatic rollover: unknown until the active model context window is known",
			{ "Automatic rollover": "Unknown" },
		],
		[
			"Context capacity: 200,000 tokens\nActive context usage: 20,000 tokens\nRemaining tokens: 180,000\nAutomatic rollover: enabled (rollover line unknown without resolved compaction settings)",
			{
				"Automatic rollover": "Enabled",
				"Context window": "200,000 tokens",
				"Remaining in window": "180,000 tokens",
			},
		],
	] as const) {
		const html = show(output);
		expectMetrics(html, metrics);
		assert.doesNotMatch(html, /(?:Usable budget|Remaining budget|Until rollover)<\/dt>/u);
		if (metrics["Automatic rollover"] === "Unsupported") {
			assert.match(html, /10,000 usable tokens/u);
		}
	}
	const unknown = show(
		"Context capacity: 200,000 tokens\nActive context usage: unknown\nRollover line: 183,617 tokens",
	);
	assert.match(unknown, /Used<\/dt><dd>Unknown<\/dd>/u);
	assert.match(unknown, /Usable budget<\/dt><dd>183,616 tokens<\/dd>/u);
	assert.doesNotMatch(unknown, /role="meter"/u);
	for (const [scope, label] of [
		["prefix", "Before the first reply carried over"],
		["window", "Everything in the current context"],
	] as const) {
		assert.ok(
			show(`Provider summary: ${scope}`).includes(
				`Summary at rollover</dt><dd>${label}</dd>`,
			),
		);
	}
	for (const raw of [",", "9".repeat(310), "9007199254740992"]) {
		assert.match(show(`Active context usage: ${raw}`), /Active context usage:/u);
	}
	for (const output of [
		"Remaining tokens: 6,000",
		"Context capacity: 1,000 tokens",
		"Context snapshot is still being restored.",
	]) {
		const html = show(output);
		assert.ok(html.includes(output), html);
		assert.doesNotMatch(html, /<dl\b|role="meter"/u);
	}
	assert.match(show(""), /Result isn’t kept for script calls/u);
	assert.equal(
		budget.description?.({
			...call("get_context_remaining", "Automatic rollover: disabled"),
			status: "error",
		}),
		undefined,
	);
});
