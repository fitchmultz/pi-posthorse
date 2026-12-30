import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	CustomMessageComponent,
	SessionManager,
	type Theme,
	type ToolDefinition,
	initTheme,
	keyHint,
	keyText,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
	MouseRegion,
	Text,
	stripTerminalSequences,
	visibleWidth,
	TuiMainScreen,
	ProcessTerminal,
	type Component,
	type Keybinding,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { createPosthorse } from "../../index.ts";
import { clean as cleanText, hint, leadingRows, textBlock } from "../../src/ui/text.ts";
import {
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	record,
	requireValue,
} from "../harness.ts";
import { fixtureDisplay } from "../results.ts";

initTheme("dark");

async function setup() {
	const loaded = await loadFixture(createPosthorse(fixturePolicy));
	const tools = new Map(
		[...loaded.extension.tools].map(([name, registration]) => [name, registration.definition]),
	);
	loaded.runtime.appendEntry = () => {
		/* Rendering fixtures do not test journal persistence. */
	};
	loaded.runtime.getActiveTools = () => [...tools.keys()];
	loaded.runtime.getAllTools = () =>
		[...loaded.extension.tools.values()].map(({ definition, sourceInfo }) => ({
			name: definition.name,
			parameters: definition.parameters,
			description: definition.description,
			exposure: "direct",
			sourceInfo,
		}));
	return {
		extension: loaded.extension,
		tools,
		messages: loaded.extension.messageRenderers,
	};
}

const renderers = await setup();

class RenderOnlyTUI extends TuiMainScreen {
	constructor() {
		super(new ProcessTerminal());
	}
	override requestRender(): void {
		// The fixture renders synchronously and never starts a terminal event loop.
	}
}

function card(name: string, args: unknown = {}) {
	const definition = requireValue(renderers.tools.get(name));
	return new ToolExecutionComponent(
		name,
		"tool-1",
		args,
		{},
		definition,
		new RenderOnlyTUI(),
		tmpdir(),
	);
}

function lines(component: Pick<Component, "render">, width = 80) {
	const rendered = component.render(width);
	for (const line of rendered) {
		assert.ok(visibleWidth(line) <= width, `row exceeds ${width} columns`);
	}
	return rendered.map((line) => stripTerminalSequences(line).trimEnd());
}
const text = (component: Pick<Component, "render">, width = 80) =>
	lines(component, width).join("\n");
const result = (value: string, details?: unknown, isError = false) => ({
	content: [{ type: "text" as const, text: value }],
	details,
	isError,
});
function click(
	component: {
		readonly handleMouse: (
			event: Readonly<TuiMouseEvent>,
		) => { readonly handled?: boolean } | undefined;
	},
	width: number,
	y: number,
) {
	return component.handleMouse({
		type: "click",
		button: "left",
		x: 2,
		y,
		screenX: 2,
		screenY: y,
		width,
		height: 100,
		shift: false,
		alt: false,
		ctrl: false,
	});
}

function context(cwd: string, branch: readonly unknown[] = []) {
	const manager = SessionManager.inMemory(cwd);
	return {
		cwd,
		model: { contextWindow: 100_000 },
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
		getSystemPrompt: () => "test",
		sessionManager: {
			getHeader: () => manager.getHeader(),
			getSessionId: () => manager.getSessionId(),
			getLeafId: () => {
				const leaf = branch.at(-1);
				const id = leaf === undefined ? undefined : record(leaf)["id"];
				return typeof id === "string" ? id : null;
			},
			getEntry: (id: string) => branch.find((entry) => record(entry)["id"] === id),
			getEntries: () => branch,
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: () => ({ entries: [], messages: [] }),
			getBranch: () => branch,
			getSessionDir: () => cwd,
		},
	};
}
async function execute(
	name: string,
	args: Readonly<Record<string, unknown>>,
	ctx: Readonly<Omit<ReturnType<typeof context>, "model" | "sessionManager">> & {
		readonly model: Readonly<ReturnType<typeof context>["model"]>;
		readonly sessionManager: Readonly<ReturnType<typeof context>["sessionManager"]>;
	},
) {
	const loaded = await setup();
	return executeFixtureTool(loaded.extension, name, args, ctx, { id: "tool-1" });
}

function captureTheme(): Theme {
	let captured: Theme | undefined;
	new CustomMessageComponent(
		{
			role: "custom",
			customType: "posthorse-reminder",
			display: true,
			timestamp: 0,
			content: "probe",
		},
		(_message, _options, theme) => {
			captured = theme;
			return new Text("ok", 0, 0);
		},
		undefined,
		0,
	).render(80);
	return requireValue(captured, "captured Pi theme");
}

function spyForeground(
	theme: Theme,
	observe: (color: Parameters<Theme["fg"]>[0], value: string) => void,
): Theme {
	return new Proxy(theme, {
		get(target, property) {
			if (property === "fg") {
				return (color: Parameters<Theme["fg"]>[0], value: string) => {
					observe(color, value);
					return target.fg(color, value);
				};
			}
			if (property === "bg") {
				return (color: Parameters<Theme["bg"]>[0], value: string) =>
					target.bg(color, value);
			}
			if (property === "bold") {
				return (value: string) => target.bold(value);
			}
			throw new Error(`unexpected theme property ${String(property)}`);
		},
	});
}

function resultContext(
	args: unknown,
	theme: Theme,
): Parameters<NonNullable<ToolDefinition["renderResult"]>>[3] {
	return {
		args,
		toolCallId: "tool-1",
		invalidate: () => {
			/* Render fixture invalidation is a no-op. */
		},
		lastComponent: undefined,
		state: {},
		cwd: tmpdir(),
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: true,
		isError: false,
		durationMs: 5,
		outputPad: 0,
		keyText: () => "ctrl+o",
		keyHint: (_id, description) =>
			`${theme.fg("dim", "ctrl+o")}${theme.fg("muted", ` ${description}`)}`,
	};
}

await test("all four native cards render static clean calls, reuse lastComponent, and tolerate malformed streamed arguments", async () => {
	const theme = captureTheme();
	await Promise.all(
		(
			[
				[
					"notes",
					{ op: "read", path: "plan.md", offset: 120 },
					/▸ Notes · read · plan\.md/,
					/Offset: 120/,
				],
				[
					"history",
					{ op: "search", query: "relay", all: true },
					/▸ History · search · “relay”/,
					/Scope: all project sessions/,
				],
				[
					"history",
					{ operation: "search", query: "relay", all: true },
					/▸ History · search · “relay”/,
					/Scope: all project sessions/,
				],
				[
					"history",
					{ operation: "read", id: "1a2f07de" },
					/▸ History · read · 1a2f07de/,
					null,
				],
				["get_context_remaining", {}, /▸ Context budget/, null],
				["new_context", { handoff: "next station" }, /▸ New context · request/, null],
			] as const
		).map(async ([name, args, expected, expandedDetail]) => {
			const definition = requireValue(renderers.tools.get(name));
			assert.equal(
				typeof definition.renderCall,
				"function",
				`${name} needs its native call renderer`,
			);
			assert.equal(
				typeof definition.renderResult,
				"function",
				`${name} needs its native result renderer`,
			);
			assert.notEqual(definition.renderShell, "self", "Pi owns the card shell and expansion");
			const component = card(name, args);
			component.markExecutionStarted();
			assert.match(text(component), expected);
			assert.doesNotMatch(text(component), /running|preparing|error/i);
			const renderCall = requireValue(definition.renderCall);
			type CallRenderCtx = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
			const makeCtx = (overrides: Partial<CallRenderCtx>): CallRenderCtx => ({
				args,
				toolCallId: "tool-1",
				invalidate: () => {
					/* Render fixture invalidation is a no-op. */
				},
				lastComponent: undefined,
				state: {},
				cwd: tmpdir(),
				executionStarted: false,
				argsComplete: false,
				isPartial: true,
				expanded: false,
				showImages: true,
				isError: false,
				durationMs: undefined,
				outputPad: 0,
				keyText,
				keyHint,
				...overrides,
			});
			const initial = renderCall(
				args,
				theme,
				makeCtx({ isPartial: true, executionStarted: false }),
			);
			const running = renderCall(
				args,
				theme,
				makeCtx({ isPartial: true, executionStarted: true, lastComponent: initial }),
			);
			const errored = renderCall(
				args,
				theme,
				makeCtx({ isPartial: false, isError: true, lastComponent: running }),
			);
			assert.equal(
				running,
				initial,
				`${name} reuses lastComponent when static state matches`,
			);
			assert.equal(errored, initial, `${name} keeps the same static call component on error`);
			assert.deepEqual(
				errored.render(80),
				initial.render(80),
				`${name} call rendering ignores live isPartial/executionStarted/isError`,
			);
			const expanded = renderCall(
				args,
				theme,
				makeCtx({ expanded: true, lastComponent: errored }),
			);
			assert.equal(expanded, initial, `${name} reuses lastComponent across collapse/expand`);
			const expandedText = lines(expanded, 80).join("\n");
			assert.match(expandedText, /▾ /);
			if (expandedDetail !== null) {
				assert.match(expandedText, expandedDetail);
			}
			const foreign = new Text("foreign", 0, 0);
			assert.notEqual(
				renderCall(args, theme, makeCtx({ lastComponent: foreign })),
				foreign,
				`${name} replaces foreign lastComponent instances`,
			);
			for (const malformed of [
				undefined,
				null,
				{ op: 3, path: {} },
				{ query: ["bad"], id: false },
			]) {
				component.updateArgs(malformed);
				assert.ok(lines(component, 24).length <= 6);
			}
		}),
	);
});

await test("native cards cap actual wrapped rows and expose complete legacy text by click or global expansion", async () => {
	const body = `START ${"界 👩🏽‍💻 é ".repeat(900)} END`;
	const component = card("notes", { op: "read", path: `${"長".repeat(100)}.md` });
	component.updateResult(result(body));
	for (const width of [24, 40, 80, 196]) {
		const collapsed = text(component, width);
		assert.ok(lines(component, width).length <= 10, `collapsed height is bounded at ${width}`);
		assert.match(collapsed, /START/);
		assert.doesNotMatch(collapsed, / END/);
	}
	assert.equal(click(component, 80, 2)?.handled, true);
	assert.match(text(component), / END/);
	component.setExpanded(false);
	assert.doesNotMatch(text(component), / END/);
	component.setExpanded(true);
	assert.match(text(component), / END/);
});

await test("collapsed previews show exactly the first rows of the expanded text", async () => {
	const renderer = renderers.messages.get("posthorse-reminder");
	const bodies = [
		`START ${"👩🏽‍💻".repeat(800)} END`,
		"👨‍👩‍👧‍👦 ".repeat(500),
		`${"e".padEnd(31, "\u0301")} `.repeat(200),
		`界 👩🏽‍💻 é ${"長".repeat(3000)}`,
		"x".repeat(6000),
		`one\ntwo\nthree\n${"four ".repeat(1500)}`,
		"a\tb ".repeat(1500),
		"one\ntwo\nthree",
	];
	const note = card("notes", { op: "read", path: "a.md" });
	for (const body of bodies) {
		note.updateResult(result(body));
		const reminder = new CustomMessageComponent(
			{
				role: "custom",
				customType: "posthorse-reminder",
				display: true,
				timestamp: 0,
				content: body,
			},
			renderer,
			undefined,
			0,
		);
		for (const component of [note, reminder] as const) {
			for (const width of [24, 40, 80, 196]) {
				component.setExpanded(true);
				const expanded = lines(component, width);
				component.setExpanded(false);
				const collapsed = lines(component, width);
				const heading = component === reminder ? "Checkpoint reminder" : "▸ Notes";
				const start = collapsed.findIndex((row) => row.includes(heading)) + 1;
				const hinted = collapsed.at(-2)?.includes("…") === true;
				const full = expanded.slice(start, -1);
				const label = `${body.slice(0, 12)} at ${width} columns`;
				assert.deepEqual(collapsed.slice(start, hinted ? -2 : -1), full.slice(0, 3), label);
				assert.equal(hinted, full.length > 3, label);
			}
		}
	}
});

await test("notes show page range and next offset even when the preview fills the compact card", async () => {
	const cwd = realpathSync(mkdtempSync(`${tmpdir()}/posthorse-render-`));
	try {
		const ctx = context(cwd);
		const body = `START ${"n".repeat(56_176)} END`;
		await execute("notes", { op: "write", path: "ledger.md", content: body }, ctx);
		const args = { op: "read", path: "ledger.md" };
		const output = await execute("notes", args, ctx);
		const snapshot = structuredClone(output);
		const component = card("notes", args);
		component.updateResult({ ...output, isError: false });
		const compact = text(component, 40);
		const end = 40_000 - `File: ${join(cwd, ".pi", "notes", "ledger.md")}\n`.length;
		assert.match(compact, new RegExp(`0[–-]${end.toLocaleString("en-US")}.*56,186`, "s"));
		assert.match(compact, new RegExp(`offset ${end.toLocaleString("en-US")}`));
		assert.match(compact, /START/);
		assert.doesNotMatch(
			compact,
			/File:/,
			"the path header must not displace the compact content preview",
		);
		assert.ok(lines(component, 40).length <= 10);
		assert.equal(click(component, 40, 4)?.handled, true, "the visible body also expands");
		assert.match(text(component), new RegExp(`continue with offset ${end}`));
		assert.ok(text(component, 196).includes(join(cwd, ".pi", "notes", "ledger.md")));
		assert.deepEqual(output, snapshot, "rendering must not mutate model-visible output");
		assert.ok(
			JSON.stringify(output.details).length < 200,
			"page metadata must not duplicate the note",
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

await test("empty notes, no matches, actual errors, and submitted content stay distinct", async () => {
	const empty = card("notes", { op: "read", path: "empty.md" });
	empty.updateResult(result(""));
	assert.match(text(empty), /Empty note/);
	const ok = card("notes", { op: "read", path: "missing.md" });
	ok.updateResult(result("No note at missing.md. Use list.", undefined, false));
	const error = card("notes", { op: "read", path: "missing.md" });
	error.updateResult(result("No note at missing.md. Use list.", undefined, true));
	assert.doesNotMatch(text(error), /· error/i);
	assert.match(text(error), /No note at missing\.md/);
	assert.notEqual(
		error.render(80).join("\n"),
		ok.render(80).join("\n"),
		"error results use error styling without altering the static call title",
	);
	const noMatches = card("history", { op: "search", query: "nothing" });
	noMatches.updateResult(result('No history matches "nothing".'));
	assert.match(text(noMatches), /No history matches/);
	const write = card("notes", {
		op: "write",
		path: "draft.md",
		content: "SUBMITTED TEXT",
	});
	write.updateResult(result("Wrote .pi/notes/draft.md"));
	write.setExpanded(true);
	assert.match(text(write), /SUBMITTED TEXT/);
});

await test("notes distinguish whitespace-only bodies from empty notes in legacy and structured results", () => {
	const raw = " \t\n  ";
	const header = "File: spaced.md\n";
	for (const output of [
		result(raw),
		result(header + raw, {
			kind: "note-read",
			headerLength: header.length,
			offset: 0,
			end: raw.length,
			total: raw.length,
		}),
	]) {
		const component = card("notes", { op: "read", path: "spaced.md" });
		component.updateResult(output);
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			const visible = text(component);
			assert.match(visible, /\(whitespace only\)/);
			assert.doesNotMatch(visible, /Empty note/);
			if (expanded && output.details !== undefined) {
				assert.match(visible, /File: spaced\.md/);
			}
		}
	}
});

await test("notes discovery warnings never replace empty results or count as rows on any page", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-notices-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const ctx = context(cwd);
	const root = join(cwd, ".pi", "notes");
	const forks = join(root, ".forks");
	mkdirSync(forks, { recursive: true });
	writeFileSync(join(forks, ".DS_Store"), "");
	for (const name of ["one.md", "two.md"]) {
		writeFileSync(join(root, name), "needle");
	}
	const page = async (args: Readonly<Record<string, unknown>>) => {
		const output = await execute("notes", args, ctx);
		const display = fixtureDisplay(output.details);
		assert.ok(display.kind === "notes-list" || display.kind === "notes-search");
		assert.ok(display.page);
		const component = card("notes", args);
		component.updateResult({ ...output, isError: false });
		const compact = text(component);
		component.setExpanded(true);
		const full = text(component, 196);
		assert.doesNotMatch(full, /\.DS_Store/);
		return {
			compact,
			full,
			count: display.count,
			end: display.page.end,
			total: display.page.total,
		};
	};
	const missing = { op: "search", query: "absent" };
	assert.equal((await page(missing)).count, 0);
	const clean = await page({ op: "list" });
	assert.equal(clean.count, 2);
	mkdirSync(join(forks, "incomplete"));
	const search = await page(missing);
	assert.equal(search.count, 0);
	assert.match(search.compact, /No matches · 1 warning/);
	assert.match(search.full, /No notes match "absent"/);
	const listing = await page({ op: "list", path: "missing" });
	assert.equal(listing.count, 0);
	assert.match(listing.compact, /No notes yet · 1 warning/);
	assert.match(listing.full, /no notes in missing/);
	for (const empty of [search, listing]) {
		assert.match(empty.full, /Not indexed:[\s\S]*incomplete\./);
		assert.doesNotMatch(empty.full, /continue with offset/);
	}
	for (const args of [{ op: "list" }, { op: "search", query: "needle" }]) {
		const all = await page(args);
		assert.equal(all.count, 2);
		assert.equal(
			all.total,
			args.op === "list" ? clean.total : "one.md:1: needle\ntwo.md:1: needle".length,
		);
		const first = await page({ ...args, limit: 1 });
		const last = await page({ ...args, limit: 1, offset: first.end });
		for (const single of [first, last]) {
			assert.equal(single.count, 1);
			assert.match(single.full, /Not indexed:[\s\S]*incomplete\./);
			assert.match(single.compact, /1 (?:note|match) returned · 1 warning/);
			assert.doesNotMatch(single.compact, /Not indexed/);
			assert.match(single.compact, /(?:one|two)\.md/);
		}
		assert.match(first.full, new RegExp(`continue with offset ${first.end}`));
		assert.equal(last.end, all.total);
		assert.doesNotMatch(last.full, /continue with offset/);
	}
	writeFileSync(join(root, "large.log"), "x".repeat(1024 * 1024 + 1));
	const mixed = await page({ op: "search", query: "needle" });
	assert.match(mixed.compact, /2 matches returned · 1 warning/);
	assert.match(mixed.compact, /Not searched: 1 note over 1 MiB/);
	assert.match(mixed.compact, /(?:one|two)\.md/);
	assert.doesNotMatch(mixed.compact, /Not indexed/);
	assert.match(mixed.full, /Not searched: 1 note over 1 MiB/);
	assert.match(mixed.full, /Not indexed:[\s\S]*incomplete\./);
	for (let i = 0; i < 20; i++) {
		mkdirSync(join(forks, `unknown-${i}`));
	}
	const crowded = await page(missing);
	assert.match(crowded.compact, /No matches · 21 warnings/);
	assert.match(crowded.compact, /Not searched: 1 note over 1 MiB/);
	assert.match(crowded.full, /Additional discovery warnings omitted: \d+/);
	assert.equal(crowded.total, search.total);
});

await test("empty history has one compact summary and keeps the returned text on expansion", async () => {
	const cwd = mkdtempSync(`${tmpdir()}/posthorse-empty-history-`);
	try {
		const args = { op: "search", query: "absent", all: true };
		const output = await execute("history", args, context(cwd));
		const component = card("history", args);
		component.updateResult({ ...output, isError: false });
		assert.match(text(component), /No matches · all sessions/);
		assert.doesNotMatch(text(component), /No history matches/);
		component.setExpanded(true);
		assert.match(text(component), /No history matches "absent"\./);
		assert.deepEqual(output.content, [{ type: "text", text: 'No history matches "absent".' }]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

await test("history searches lead with content and retain every entry and recovery identifier expanded", async () => {
	const branch = Array.from({ length: 30 }, (_, index) => ({
		type: "message",
		id: `entry-${index}`,
		timestamp: "2026-09-06T17:43:46.741Z",
		message: {
			role: "user",
			content: `Relay station ${index}: ${"route details ".repeat(20)}`,
		},
	}));
	const args = { op: "search", query: "Relay station", limit: 30 };
	const output = await execute("history", args, context(tmpdir(), branch));
	const component = card("history", args);
	component.updateResult({ ...output, isError: false });
	assert.match(text(component, 40), /30 matches/);
	assert.match(text(component, 40), /Relay station 29/);
	assert.match(text(component, 40), /Relay station 28/);
	assert.doesNotMatch(text(component, 40), /2026-09-06T17/);
	assert.ok(lines(component, 40).length <= 10);
	component.setExpanded(true);
	const expanded = text(component, 196);
	for (let index = 0; index < 30; index++) {
		assert.match(expanded, new RegExp(`\\[entry-${index}\\]`));
	}
	assert.ok(expanded.indexOf("Relay station 29") < expanded.indexOf("2026-09-06T17"));
	assert.ok(
		JSON.stringify(output.details).length < 2000,
		"search display data is numeric boundaries, not copied bodies",
	);
});

await test("paginated searches retain accurate counts, spans, identifiers and continuation in native cards", async () => {
	const branch = Array.from({ length: 60 }, (_, index) => ({
		type: "message",
		id: `entry-${index}`,
		timestamp: "2026-09-06T17:43:46.741Z",
		message: { role: "user", content: `needle station ${index} ${"r".repeat(500)}` },
	}));
	const args = { op: "search", query: "needle", limit: 50 };
	// Late in the window, the remaining budget rather than the result limit ends the page.
	const late = Object.assign(context(tmpdir(), branch), {
		getContextUsage: () => ({ tokens: 78_000, contextWindow: 100_000, percent: 78 }),
	});
	const output = await execute("history", args, late);
	const display = fixtureDisplay(output.details);
	assert.equal(display.kind, "history-search");

	assert.ok(display.entries.length < 50);
	assert.ok(display.footerLength !== undefined && display.footerLength > 0);
	const raw = output.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	assert.ok(raw.length <= 20_000);
	assert.equal(
		display.entries.reduce((sum, span) => sum + span.length + 1, -1),
		raw.length - display.footerLength,
	);
	const component = card("history", args);
	component.updateResult({ ...output, isError: false });
	assert.match(text(component), new RegExp(`${display.entries.length} matches`));
	assert.match(text(component), /More results; continue with cursor/);
	component.setExpanded(true);
	assert.match(text(component, 196), /\[entry-59\]/);
	assert.match(text(component, 196), /\[More results; continue with cursor/);
	assert.match(
		text(component, 196),
		new RegExp(
			requireValue(
				requireValue(raw.slice(-display.footerLength).match(/cursor "([^"]+)"/))[1],
			),
		),
	);

	const cwd = mkdtempSync(`${tmpdir()}/posthorse-list-render-`);
	try {
		const ctx = context(cwd);
		await execute(
			"notes",
			{
				op: "write",
				path: "ledger.md",
				content: Array.from(
					{ length: 30 },
					(_, index) => `needle ${index} ${"n".repeat(150)}`,
				).join("\n"),
			},
			ctx,
		);
		Object.assign(ctx, {
			getContextUsage: () => ({ tokens: 98_000, contextWindow: 100_000, percent: 98 }),
			getCompactionSettings: () => ({ enabled: false, reserveTokens: 16_384 }),
		});
		const searchResult = await execute("notes", { op: "search", query: "needle" }, ctx);
		const details = fixtureDisplay(searchResult.details);
		assert.equal(details.kind, "notes-search");

		assert.ok(details.page && details.page.end < details.page.total);
		const notes = card("notes", { op: "search", query: "needle" });
		notes.updateResult({ ...searchResult, isError: false });
		assert.match(text(notes), new RegExp(`${details.count} matches returned`));
		assert.match(text(notes), /Next offset/);
		notes.setExpanded(true);
		assert.match(text(notes), new RegExp(`continue with offset ${details.page.end}`));

		await execute(
			"notes",
			{
				op: "write",
				path: "more.md",
				content: Array.from(
					{ length: 300 },
					(_, index) => `needle ${index} ${"m".repeat(150)}`,
				).join("\n"),
			},
			ctx,
		);
		const partial = await execute("notes", { op: "search", query: "needle" }, ctx);
		const found = fixtureDisplay(partial.details);
		assert.ok(found.kind === "notes-search" && found.more === true && found.page);
		const partialCard = card("notes", { op: "search", query: "needle" });
		partialCard.updateResult({ ...partial, isError: false });
		assert.match(
			text(partialCard),
			new RegExp(`of ${found.page.total.toLocaleString("en-US")}\\+\\s+Next offset`),
			"a search that stopped early must not show its count so far as the total",
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

await test("context summaries preserve approximation and native disabled, unsupported, unknown states", async () => {
	await Promise.all(
		(
			[
				[1000, 100_000, true, /≈.*rollover/],
				[1000, 100_000, false, /disabled/i],
				[1000, 8192, true, /unsupported/i],
				[null, 100_000, true, /unknown|not known/i],
			] as const
		).map(async ([tokens, window, enabled, expected]) => {
			const ctx = context(tmpdir());
			Object.assign(ctx, {
				getContextUsage: () => ({ tokens, contextWindow: window, percent: null }),
				getCompactionSettings: () => ({ enabled, reserveTokens: 16_384 }),
			});
			const output = await execute("get_context_remaining", {}, ctx);
			const component = card("get_context_remaining");
			component.updateResult({ ...output, isError: false });
			assert.match(text(component, 80), expected);
			assert.doesNotMatch(text(component, 80), /0%|hard limit/);
			if (tokens !== null) {
				assert.match(text(component, 80), /configured context limit/);
			}
			component.setExpanded(true);
			assert.ok(/native\s+estimate/.test(text(component, 196)) || tokens === null);
		}),
	);
});

await test("new_context renders a conditional request without claiming a commit", async () => {
	const handoff = Array.from({ length: 60 }, (_, i) => `Handoff line ${i + 1}`).join("\n");
	const args = { handoff };
	const output = await execute("new_context", args, context(tmpdir()));
	assert.match(
		output.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
		/Requested.*foreground tools succeed.*Background work continues/s,
	);
	const component = card("new_context", args);
	component.updateResult({ ...output, isError: false });
	assert.match(text(component), /Requested.*foreground tools succeed/s);
	assert.match(text(component), /Background work continues/);
	assert.doesNotMatch(text(component), /committed|window started/i);
	component.setExpanded(true);
	assert.match(text(component), /Handoff line 60/);
});

await test("native rendering preserves theme changes and leaves drag selection to Pi", async () => {
	const component = card("notes", { op: "read", path: "theme.md" });
	component.updateResult(result("A readable note"));
	const before = component.render(80).join("\n");
	try {
		initTheme("light");
		component.invalidate();
		const after = component.render(80).join("\n");
		const withoutShellBackground = (value: string) =>
			value.replace(/\x1b\[(?:48;[0-9;]+|49)m/g, "");
		const noteRow = (value: string) =>
			requireValue(value.split("\n").find((line) => line.includes("A readable note")));
		assert.notEqual(
			withoutShellBackground(noteRow(after)),
			withoutShellBackground(noteRow(before)),
			"result colors update, not just Pi's shell or title",
		);
		assert.equal(stripTerminalSequences(after), stripTerminalSequences(before));
		assert.equal(
			component.handleMouse({
				type: "drag",
				button: "left",
				x: 4,
				y: 3,
				screenX: 4,
				screenY: 3,
				width: 80,
				height: 10,
				shift: false,
				alt: false,
				ctrl: false,
			}),
			undefined,
		);
	} finally {
		initTheme("dark");
	}
});

await test("partial and error results cannot inherit a success summary or terminal controls", async () => {
	const controls = "\x1b[2J\x1b]52;c;c2VjcmV0\x07\x1b_hidden\x1b\\\x00\r";
	const component = card("notes", {
		op: "write",
		path: `draft${controls}.md`,
		content: `saved${controls}`,
	});
	component.updateResult(result(`still running${controls}`, { kind: "note-write" }), true);
	assert.match(text(component), /still running/);
	assert.doesNotMatch(text(component), /Saved note/);
	component.updateResult(
		result(
			`ERROR HEAD ${"problem ".repeat(100)} ERROR TAIL${controls}`,
			{ kind: "note-write" },
			true,
		),
	);
	assert.match(text(component), /ERROR HEAD/);
	assert.doesNotMatch(text(component), /Saved note/);
	component.setExpanded(true);
	assert.match(text(component), /ERROR TAIL/);
	// Sanitization must reject terminal erase/clipboard controls and C0 bytes from results.
	assert.doesNotMatch(component.render(80).join("\n"), /\x1b\[2J|\x1b\]52|hidden|\x00|\r/);
});

await test("empty partial and error results show their own fallbacks", () => {
	const component = card("notes", { op: "read", path: "draft.md" });
	const details = { kind: "note-read", offset: 0, end: 0, total: 0 };
	component.updateResult(result("", details), true);
	assert.match(text(component), /Running…/);
	assert.doesNotMatch(text(component), /Empty note/);
	component.updateResult(result("", details, true));
	assert.match(text(component), /No error details returned\./);
	assert.doesNotMatch(text(component), /Empty note/);
});

await test("legacy result content can be text, missing, or an array with invalid blocks", () => {
	const renderResult = requireValue(renderers.tools.get("history")?.renderResult);
	const theme = captureTheme();
	const ctx = resultContext({ op: "read", id: "legacy" }, theme);
	for (const [content, expected] of [
		["Legacy result", "Legacy result"],
		[null, "No text returned."],
		[[null, { type: "text", text: "Saved text" }, { type: "image" }], "Saved text"],
	] as const) {
		const output: Parameters<typeof renderResult>[0] = { content: [], details: undefined };
		Object.defineProperty(output, "content", { value: content });
		const rendered = renderResult(output, { expanded: false, isPartial: false }, theme, ctx);
		assert.ok(text(rendered).includes(expected));
		if (Array.isArray(content)) {
			assert.match(text(rendered), /1 image attached/);
		}
	}
});

await test("an unsupported rollover budget is styled as a warning", () => {
	const foreground: string[] = [];
	const theme = spyForeground(captureTheme(), (color, value) => {
		if (value === "Automatic rollover unsupported") {
			foreground.push(color);
		}
	});
	const renderResult = requireValue(renderers.tools.get("get_context_remaining")?.renderResult);
	const rendered = renderResult(
		result("Native estimate", {
			kind: "context",
			rollover: "unsupported",
			usage: { tokens: 1000, contextWindow: 8192, percent: null },
		}),
		{ expanded: false, isPartial: false },
		theme,
		resultContext({}, theme),
	);
	assert.match(text(rendered), /Automatic rollover unsupported/);
	assert.deepEqual(foreground, ["warning"]);
});

await test("history pages keep paging, metadata, and native image attachments without copied bodies", async () => {
	const image = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	};
	const body = `ENTRY HEAD ${"route ".repeat(8000)} ENTRY TAIL`;
	const branch = [
		{
			type: "message",
			id: "picture-entry",
			timestamp: "2026-09-06T17:43:46Z",
			message: { role: "user", content: [{ type: "text", text: body }, image] },
		},
	];
	const args = { op: "read", id: "picture-entry" };
	const output = await execute("history", args, context(tmpdir(), branch));
	const component = card("history", args);
	component.updateResult({ ...output, isError: false });
	component.setShowImages(false);
	assert.match(text(component, 40), /Next offset 40,000/);
	assert.match(text(component, 40), /Images 1–1 of 1 \(hidden\)/);
	assert.doesNotMatch(text(component, 40), /images? attached/);
	assert.doesNotMatch(text(component, 40), /Image offset|imageOffset/);
	assert.ok(lines(component, 40).filter((row) => row.trim().length > 0).length <= 8);
	assert.deepEqual(output.content.slice(1), [image]);
	assert.ok(JSON.stringify(output.details).length < 200);
	component.setExpanded(true);
	const expanded = text(component, 196);
	assert.ok(expanded.indexOf("ENTRY HEAD") < expanded.indexOf("2026-09-06T17"));
	assert.match(expanded, /\[picture-entry\]/);
	assert.match(expanded, /More remains; call history read/);
	const continuation = await execute(
		"history",
		{ ...args, offset: 40_000 },
		context(tmpdir(), branch),
	);
	assert.equal(continuation.content.length, 1);

	const manyImages = [
		{
			...branch[0],
			message: {
				role: "user",
				content: [{ type: "text", text: body }, ...Array.from({ length: 13 }, () => image)],
			},
		},
	];
	const imagePage = await execute("history", args, context(tmpdir(), manyImages));
	const imageDetails = fixtureDisplay(imagePage.details);
	assert.equal(imageDetails.kind, "history-read");
	assert.notEqual(imageDetails.imageEnd, undefined);
	component.setExpanded(false);
	component.updateResult({ ...imagePage, isError: false });
	for (const width of [24, 100]) {
		const compact = text(component, width);
		assert.match(
			compact,
			new RegExp(
				`Chars 0–${imageDetails.end.toLocaleString("en-US")} of\\s+${imageDetails.total.toLocaleString("en-US")}`,
			),
		);
		assert.match(
			compact,
			new RegExp(`Next offset ${imageDetails.end.toLocaleString("en-US")}`),
		);
		assert.match(compact, new RegExp(`Image offset ${requireValue(imageDetails.imageEnd)}`));
		assert.doesNotMatch(compact, /imageOffset/);
		assert.match(
			compact,
			new RegExp(
				`Images ${(imageDetails.imageOffset ?? 0) + 1}–${requireValue(imageDetails.imageEnd)} of ${requireValue(imageDetails.imageTotal)}\\s+\\(hidden\\)`,
			),
		);
		assert.doesNotMatch(compact, /images attached/);
		assert.match(compact, /details hidden|to expand/, "hidden content keeps an expand cue");
		assert.equal(compact.match(/Next offset/g)?.length, 1);
		assert.ok(lines(component, width).filter((row) => row.trim().length > 0).length <= 8);
	}
	const narrowImageRows = lines(component, 24);
	assert.ok(narrowImageRows.some((row) => row.trim() === "Images 1–9 of 13"));
	assert.ok(narrowImageRows.some((row) => row.trim() === "(hidden)"));
	assert.ok(
		narrowImageRows.some(
			(row) => row.trim() === `Next offset ${imageDetails.end.toLocaleString("en-US")}`,
		),
	);
	assert.ok(
		narrowImageRows.some(
			(row) => row.trim() === `Image offset ${requireValue(imageDetails.imageEnd)}`,
		),
	);
	// Overflowing narrow (24-column) summaries keep priority paging offsets and the expand cue.
	const crowdedSearch = card("notes", { op: "search", query: "needle" });
	crowdedSearch.updateResult(
		result("note.md:1: needle", {
			kind: "notes-search",
			count: 20,
			warningCount: 12,
			skipped: 3,
			headerLength: 0,
			page: { offset: 0, end: 1200, total: 50_000 },
			more: true,
		}),
	);
	const narrowCrowded = text(crowdedSearch, 24);
	assert.match(narrowCrowded, /Next offset 1,200/);
	assert.match(narrowCrowded, /details hidden|to expand/);
	assert.ok(lines(crowdedSearch, 24).filter((row) => row.trim().length > 0).length <= 8);
	const wide = text(component, 80);
	assert.match(wide, /ENTRY HEAD/, "image-bearing history cards keep a preview row at width 80");
	assert.match(wide, /Images 1–9 of 13 \(hidden\)/);
	assert.doesNotMatch(wide, /images attached/);
	component.setShowImages(true);
	const shown = text(component, 80);
	assert.match(shown, /Images 1–9 of 13/);
	assert.doesNotMatch(shown, /\(hidden\)|images attached/);
	component.setExpanded(true);
	assert.match(
		text(component, 196),
		new RegExp(
			`and offset ${imageDetails.end} and imageOffset ${requireValue(imageDetails.imageEnd)}`,
		),
	);

	// Short history read with continuation + limit hint keeps footers out of the compact preview.
	const shortManyImages = [
		{
			...branch[0],
			message: {
				role: "user",
				content: [
					{ type: "text", text: "SHORT BODY" },
					...Array.from({ length: 13 }, () => image),
				],
			},
		},
	];
	const shortRead = await execute(
		"history",
		{ op: "read", id: "picture-entry", limit: 5 },
		context(tmpdir(), shortManyImages),
	);
	const shortCard = card("history", { op: "read", id: "picture-entry", limit: 5 });
	shortCard.updateResult({ ...shortRead, isError: false });
	const shortCompact = text(shortCard, 80);
	assert.match(shortCompact, /SHORT BODY/);
	assert.match(shortCompact, /Next offset/);
	assert.match(shortCompact, /Image offset/);
	assert.doesNotMatch(shortCompact, /More remains|Omit limit/);
	shortCard.setExpanded(true);
	const shortExpanded = text(shortCard, 196);
	assert.match(shortExpanded, /More remains; call history read/);
	assert.match(shortExpanded, /Omit limit for history read/);

	// Legacy history-read receipts without image range fields retain separate attachment lines.
	const legacy = card("history", { op: "read", id: "legacy-img" });
	const legacyHeader = "2026-09-06T17:43:46Z [window w] [legacy-img] [user] [chars 0-5 of 50] ";
	legacy.updateResult({
		content: [{ type: "text", text: `${legacyHeader}hello` }, image],
		details: {
			kind: "history-read",
			headerLength: legacyHeader.length,
			offset: 0,
			end: 5,
			total: 50,
		},
		isError: false,
	});
	legacy.setShowImages(false);
	const legacyText = text(legacy, 80);
	assert.match(legacyText, /1 image attached \(display hidden\)/);
	assert.doesNotMatch(legacyText, /Images /);
});

await test("legacy history and malformed display spans fall back to the complete returned text", async () => {
	const raw =
		"archive.jsonl 2026-09-06T17:43:46Z [window old] [owner-1] [user] Relay station is ready.\nSECOND LINE";
	await Promise.all(
		[
			undefined,
			{ kind: "history-search", entries: [{ headerLength: 99_999, length: 3 }] },
			{ kind: "history-search", entries: [null] },
			{
				kind: "context",
				usage: { tokens: "not-number", contextWindow: 100, percent: null },
			},
		].map(async (details) => {
			const component = card("history", { op: "search", query: "Relay station" });
			component.updateResult(result(raw, details));
			assert.match(text(component, 40), /Relay station/);
			assert.ok(lines(component, 40).length <= 10);
			component.setExpanded(true);
			assert.doesNotMatch(text(component), /NaN|tokens to rollover/);
			for (const line of raw.split("\n")) {
				assert.ok(text(component, 196).includes(line));
			}
		}),
	);
	const blankBlocks = card("history", { op: "read", id: "spaced" });
	blankBlocks.updateResult({
		content: [
			{ type: "text", text: "FIRST" },
			{ type: "text", text: "" },
			{ type: "text", text: "LAST" },
		],
		isError: false,
	});
	blankBlocks.setExpanded(true);
	assert.ok(
		/FIRST[ \t]*\n[ \t]*\n[ \t]*LAST/.test(text(blankBlocks)),
		"valid empty text blocks preserve intentional spacing",
	);
});

await test("legacy history read previews strip the paging header but keep body tags", () => {
	const component = card("history", { op: "read", id: "owner-1", offset: 4000 });
	const header = "2026-09-06T17:43:46Z [window old] [owner-1] ";
	for (const speaker of ["", "[user] "]) {
		const raw = `${header}${speaker}[chars 4000-8000 of 25007] [DONE] text\n[NEXT] line`;
		component.setExpanded(false);
		component.updateResult(result(raw));
		assert.match(text(component), /\[DONE\] text\n\s*\[NEXT\] line/);
		assert.doesNotMatch(text(component), /\[chars |\[user\]/);
		component.setExpanded(true);
		assert.ok(text(component, 196).includes(raw.split("\n")[0] ?? ""));
	}
	component.setExpanded(false);
	component.updateResult(result(`${header}[DONE] text`));
	assert.match(text(component), /\[DONE\] text/);

	// Only line 1's leading header is stripped on legacy history read; body lines stay intact.
	component.setExpanded(false);
	component.updateResult(
		result(
			"2026-09-06T17:43:46Z [window w] [e1] real first line\nquote: [window old] [e0] SECRET\nthird line",
		),
	);
	const readPreview = text(component);
	assert.match(readPreview, /real first line/);
	assert.match(readPreview, /quote: \[window old\] \[e0\] SECRET/);
	assert.match(readPreview, /third line/);
});

await test("terminal text drops control strings and formats while preserving readable Unicode", () => {
	const controls =
		"\x1b[?25l\x1b[2 q\x9b1;2 q" +
		"\x1b]osc-bell\x07\x1b]osc-st\x1b\\\x9dosc-c1\x9c" +
		"\x1bPdcs\x07continued\x1b\\\x90dcs-c1\x9c" +
		"\x1b^pm\x1b\\\x1bXsos\x1b\\\x1b_apc\x1b\\" +
		"\x9epm-c1\x9c\x98sos-c1\x9c\x9fapc-c1\x9c" +
		"\x00\r\x7f\x85\ufff9\ufffa\ufffb\u2028\u2029\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
	const body = "עברית العربية\t漢字 🚀\nsecond";
	assert.equal(cleanText(`\ud800${body}${controls}\udc00`), `�${body}�`);
	assert.equal(cleanText("الع\u061cرب\u200eي\u200fة"), "العربية");
	assert.equal(cleanText("start\x90-visible-\x1b]hidden\x07end"), "start-visible-end");
	assert.equal(cleanText("\x1b(0q\x1b(B"), "q");
	assert.equal(cleanText("a\x1b(Be"), "ae");
	assert.equal(cleanText("a\x1b7b\x1b8c"), "abc");
	assert.equal(cleanText("A\x1bcB"), "AB");
	assert.equal(cleanText("A\x1b#8B"), "AB");
	assert.equal(cleanText("A\x1b\\B"), "AB");
	assert.equal(cleanText("a\x1b]52;c;secret"), "a");
	assert.equal(cleanText("a\x1bPsecret"), "a");
	assert.equal(cleanText("a\x1b_secret"), "a");
	assert.equal(cleanText("a\x1bXsecret"), "a");
	assert.equal(cleanText("a\x1b^secret"), "a");
	assert.equal(cleanText("a\x1b]ok\x07b\x1b]secret"), "ab");
	assert.equal(cleanText("a\x1b]52;c;payload\x18visible"), "avisible");
	assert.equal(cleanText("a\x1bPpayload\x1avisible"), "avisible");
	assert.equal(cleanText("a\x1b]52;c;payload\x1b[31mvisible"), "avisible");
	assert.equal(cleanText("a\x1b]first\x1b]second\x07visible"), "avisible");
	assert.equal(cleanText("a\x1b]first\x1b]unterminated"), "a");
	assert.equal(cleanText("a\u200bb\ufeffc\u00add\u2060e\u034ff\u3164g"), "abcdefg");
	assert.equal(cleanText("👩🏽‍💻 👨‍👩‍👧‍👦 می‌خواهم 漢字 עברית العربية"), "👩🏽‍💻 👨‍👩‍👧‍👦 می‌خواهم 漢字 עברית العربية");
	const theme = captureTheme();
	assert.deepEqual(textBlock(controls, theme).render(80), []);
	assert.deepEqual(leadingRows(controls, theme, "toolOutput", 3)(80), []);
	for (const width of [0, -256, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
		assert.deepEqual(leadingRows("hello", theme, "toolOutput", 3)(width), []);
	}
	for (const count of [0, -1, Number.NaN]) {
		assert.deepEqual(leadingRows("hello", theme, "toolOutput", count)(80), []);
	}
});

await test("owned reminders are compact, expandable, and sanitize terminal control content", async () => {
	const customType = "posthorse-reminder";
	const renderer = renderers.messages.get(customType);
	assert.equal(typeof renderer, "function");
	const message = {
		role: "custom" as const,
		customType,
		display: true,
		timestamp: 0,
		content: `Checkpoint now\n${"remember\n".repeat(50)}LAST\x1b[2J\x1b]52;c;c2VjcmV0\x07\x00`,
	};
	const component = new CustomMessageComponent(message, renderer, undefined, 2);
	assert.ok(lines(component, 24).length <= 10);
	component.setExpanded(true);
	assert.match(text(component), /LAST/);
	const raw = component.render(80).join("\n");
	// Reminder rendering must reject terminal erase/clipboard controls and C0 bytes.
	assert.doesNotMatch(raw, /\x1b\[2J|\x1b\]52|\x00/);
	const blankBlocks = new CustomMessageComponent(
		{
			...message,
			content: [
				{ type: "text", text: "FIRST" },
				{ type: "text", text: "" },
				{ type: "text", text: "LAST" },
			],
		},
		renderer,
		undefined,
		0,
	);
	blankBlocks.setExpanded(true);
	assert.ok(
		/FIRST[ \t]*\n[ \t]*\n[ \t]*LAST/.test(text(blankBlocks)),
		"reminders preserve valid empty blocks",
	);
});

await test("expand hints format keyHint cleanly without doubling 'to expand' and degrade when unbound", () => {
	const theme = captureTheme();
	const boundKeyHint = `${theme.fg("dim", "ctrl+o")}${theme.fg("muted", " to expand")}`;
	const hintLine = hint(theme, 80, boundKeyHint);
	const plainHint = stripTerminalSequences(hintLine).trimEnd();
	assert.equal(plainHint, "… ctrl+o to expand");
	assert.doesNotMatch(plainHint, /to expand.*to expand/);
	const unbound = stripTerminalSequences(
		hint(theme, 80, keyHint("app.tools.expand", "to expand")),
	);
	assert.equal(unbound, "… details hidden");
	assert.equal(stripTerminalSequences(hint(theme, 80, "")), "… details hidden");
	const dirtyKeyHint = `${theme.fg("dim", "ctrl+o")}\x1b[?25l\x1bPdcs\x1b\\\r\n\x9b31m${theme.fg("muted", " to expand")}`;
	const sanitizedHint = hint(theme, 80, dirtyKeyHint);
	assert.equal(stripTerminalSequences(sanitizedHint).trimEnd(), "… ctrl+o to expand");
	assert.doesNotMatch(sanitizedHint, /\x1b\[\?25l|\x1bP|dcs|\r|\n|\x9b/);
	assert.match(sanitizedHint, /\x1b\[[\d;:]*m/);
	assert.equal(
		stripTerminalSequences(hint(theme, 80, "ctrl+o to expand\x1b]52;c;secret")).trimEnd(),
		"… ctrl+o to expand",
	);
	assert.equal(hint(theme, 0, boundKeyHint), "");
	assert.equal(hint(theme, -1, boundKeyHint), "");

	const component = card("notes", { op: "read", path: "long.md" });
	component.updateResult(result("line 1\nline 2\nline 3\nline 4\nline 5"));
	assert.match(text(component, 80), /… details hidden/);

	const renderResult = requireValue(renderers.tools.get("notes")?.renderResult);
	const rendered = renderResult(
		{
			content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\nline 5" }],
			details: undefined,
		},
		{ expanded: false, isPartial: false },
		theme,
		resultContext({ op: "read", path: "long.md" }, theme),
	);
	const collapsed = text(rendered, 80);
	assert.match(collapsed, /… ctrl\+o to expand/);
	assert.doesNotMatch(collapsed, /to expand.*to expand/);
});

await test("registerPosthorseMessages delegates clicks on compactView and keeps MouseRegion + invalidate on legacy hosts", () => {
	const theme = captureTheme();
	const renderer = requireValue(renderers.messages.get("posthorse-reminder"));
	const message = {
		role: "custom" as const,
		customType: "posthorse-reminder",
		display: true,
		timestamp: 0,
		content: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5",
	};
	const legacyOptions = {
		expanded: false,
		outputPad: 0,
		keyText: (_id: Keybinding) => "ctrl+o",
		keyHint: (_id: Keybinding, description: string) => `ctrl+o ${description}`,
	};
	const legacy = requireValue(renderer(message, legacyOptions, theme));
	if (!(legacy instanceof MouseRegion)) {
		assert.fail("legacy Pi wraps message in MouseRegion");
	}
	assert.match(text(legacy), /▸ Checkpoint reminder/);
	assert.doesNotMatch(text(legacy), /Line 5/);
	assert.match(text(legacy), /… ctrl\+o to expand/);
	assert.doesNotMatch(text(legacy), /to expand.*to expand/);
	const leftClick: TuiMouseEvent = {
		type: "click",
		button: "left",
		x: 2,
		y: 1,
		screenX: 2,
		screenY: 1,
		width: 80,
		height: 10,
		shift: false,
		alt: false,
		ctrl: false,
	};
	assert.equal(legacy.handleMouse({ ...leftClick, button: "right" }), undefined);
	assert.equal(legacy.handleMouse(leftClick)?.handled, true);
	assert.match(text(legacy), /▾ Checkpoint reminder/);
	assert.match(text(legacy), /Line 5/);
	assert.equal(legacy.handleMouse(leftClick)?.handled, true);
	assert.match(text(legacy), /▸ Checkpoint reminder/);
	assert.doesNotMatch(text(legacy), /Line 5/);

	for (const compactView of [false, true]) {
		const forkOptions = { ...legacyOptions, compactView };
		const direct = requireValue(renderer(message, forkOptions, theme));
		assert.equal(
			direct instanceof MouseRegion,
			false,
			`compactView=${compactView} must not wrap in MouseRegion`,
		);
		assert.equal(
			"handleMouse" in direct,
			false,
			`compactView=${compactView} lets clicks bubble to CustomMessageComponent`,
		);
		assert.match(text(direct), /▸ Checkpoint reminder/);
	}
});

await test("reminder cards omit expand cues when content fits and use custom message theme tokens", () => {
	const colors: string[] = [];
	const spyTheme = spyForeground(captureTheme(), (color) => {
		colors.push(color);
	});
	const renderer = requireValue(renderers.messages.get("posthorse-reminder"));
	const options = {
		expanded: false,
		outputPad: 0,
		keyText: (_id: Keybinding) => "ctrl+o",
		keyHint: (_id: Keybinding, description: string) => `ctrl+o ${description}`,
	};
	const message = {
		role: "custom" as const,
		customType: "posthorse-reminder",
		display: true,
		timestamp: 0,
		content: "Line 1\nLine 2\nLine 3",
	};
	const short = requireValue(renderer(message, options, spyTheme));
	const shortText = text(short, 80);
	assert.match(shortText, /Checkpoint reminder/);
	assert.doesNotMatch(shortText, /[▸▾] Checkpoint reminder/);
	assert.match(shortText, /Line 3/);
	assert.doesNotMatch(shortText, /details hidden|to expand/);
	if (!(short instanceof MouseRegion)) {
		assert.fail("legacy Pi wraps short reminder in MouseRegion");
	}
	assert.equal(
		click(short, 80, 1),
		undefined,
		"non-expandable legacy reminders do not swallow clicks",
	);
	assert.ok(colors.includes("customMessageLabel"));
	assert.ok(colors.includes("customMessageText"));
	assert.equal(colors.includes("warning"), false);

	let activeTag = "OLD";
	const mutableTheme = new Proxy(captureTheme(), {
		get(_target, property) {
			if (property === "fg") {
				return (_color: Parameters<Theme["fg"]>[0], value: string) =>
					`[${activeTag}:${value}]`;
			}
			if (property === "bg") {
				return (_color: Parameters<Theme["bg"]>[0], value: string) => value;
			}
			if (property === "bold") {
				return (value: string) => value;
			}
			throw new Error(`unexpected theme property ${String(property)}`);
		},
	});
	const themedReminder = requireValue(
		renderer({ ...message, content: "alpha\nbeta\ngamma\ndelta" }, options, mutableTheme),
	);
	const beforeRows = themedReminder.render(80).join("\n");
	assert.match(beforeRows, /\[OLD:alpha/);
	activeTag = "NEW";
	themedReminder.invalidate();
	const afterRows = themedReminder.render(80).join("\n");
	assert.match(afterRows, /\[NEW:alpha/);
	assert.doesNotMatch(afterRows, /\[OLD:/);

	colors.length = 0;
	const long = requireValue(
		renderer({ ...message, content: "Line 1\nLine 2\nLine 3\nLine 4" }, options, spyTheme),
	);
	if (!(long instanceof MouseRegion)) {
		assert.fail("legacy Pi wraps reminder in MouseRegion");
	}
	assert.match(text(long, 80), /▸ Checkpoint reminder/);
	assert.match(text(long, 80), /ctrl\+o to expand/);
	colors.length = 0;
	assert.equal(click(long, 80, 1)?.handled, true);
	assert.match(text(long, 80), /▾ Checkpoint reminder/);
	assert.match(text(long, 80), /Line 4/);
	assert.ok(colors.includes("customMessageText"));
	assert.ok(colors.includes("customMessageLabel"));

	colors.length = 0;
	const expanded = requireValue(
		renderer(
			{ ...message, content: "Line 1\nLine 2\nLine 3\nLine 4" },
			{ ...options, expanded: true },
			spyTheme,
		),
	);
	assert.match(text(expanded, 80), /▾ Checkpoint reminder[\s\S]*Line 4/);
	assert.equal(colors.filter((color) => color === "customMessageText").length, 1);
});

await test("collapsed note previews strip continuation footers from real tool output while expanded keeps them", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-note-footer-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const ctx = context(cwd);
	await execute(
		"notes",
		{ op: "write", path: "page.md", content: "alpha\n" + "z".repeat(40) },
		ctx,
	);
	const readOut = await execute("notes", { op: "read", path: "page.md", limit: 5 }, ctx);
	const readCard = card("notes", { op: "read", path: "page.md", limit: 5 });
	readCard.updateResult({ ...readOut, isError: false });
	const readCompact = text(readCard, 80);
	assert.match(readCompact, /Next offset 5/);
	assert.match(readCompact, /alpha/);
	assert.doesNotMatch(readCompact, /\[chars|continue with offset/);
	readCard.setExpanded(true);
	assert.match(text(readCard, 80), /\[chars 0-5 of 46; continue with offset 5\]/);

	await execute(
		"notes",
		{ op: "write", path: "more.md", content: "needle one\nneedle two\nneedle three" },
		ctx,
	);
	const searchOut = await execute("notes", { op: "search", query: "needle", limit: 1 }, ctx);
	const searchCard = card("notes", { op: "search", query: "needle", limit: 1 });
	searchCard.updateResult({ ...searchOut, isError: false });
	const searchCompact = text(searchCard, 80);
	assert.match(searchCompact, /1 match returned/);
	assert.match(searchCompact, /Next offset/);
	assert.match(searchCompact, /more\.md:1: needle one/);
	assert.doesNotMatch(searchCompact, /\[chars|continue with offset/);
	assert.match(
		searchCompact,
		/details hidden|to expand/,
		"trimmed continuation footer still signals expandable details",
	);
	searchCard.setExpanded(true);
	assert.match(text(searchCard, 80), /\[chars 0-\d+.*continue with offset \d+\]/);
});

await test("notes cards surface foreign scopes, read-only references, and clean whitespace list paths", () => {
	for (const args of [
		{ op: "read", path: "task.md", scope: "/repo/.pi/notes/.forks/abc/notes" },
		{ op: "list", scope: "/repo/.pi/notes/.forks/abc/notes" },
		{ op: "search", query: "plan", scope: "/repo/.pi/notes/.forks/abc/notes" },
	]) {
		const scoped = card("notes", args);
		scoped.markExecutionStarted();
		assert.doesNotMatch(text(scoped, 120), /Scope:/);
		scoped.setExpanded(true);
		assert.match(text(scoped, 120), /Scope: \/repo\/\.pi\/notes\/\.forks\/abc\/notes/);
	}
	const blankScope = card("notes", { op: "read", path: "task.md", scope: "   " });
	blankScope.markExecutionStarted();
	blankScope.setExpanded(true);
	assert.doesNotMatch(text(blankScope, 120), /Scope:/);

	for (const path of ["", "   ", "\t\n"]) {
		const list = card("notes", { op: "list", path });
		list.markExecutionStarted();
		const callLine = lines(list, 80).find((line) => line.includes("Notes · list"));
		assert.equal(callLine?.trim(), "▸ Notes · list");
	}
	const withPath = card("notes", { op: "list", path: "ledger" });
	withPath.markExecutionStarted();
	assert.match(text(withPath, 80), /▸ Notes · list · ledger/);

	const header =
		'Read-only live reference: notes read {"scope":"/repo/.pi/notes/.forks/abc/notes","path":"task.md"}\n';
	const raw = `${header}restored checkpoint`;
	const baseDisplay = {
		kind: "note-read" as const,
		headerLength: header.length,
		offset: 0,
		end: "restored checkpoint".length,
		total: "restored checkpoint".length,
	};
	for (const details of [{ ...baseDisplay, readOnly: true }, baseDisplay]) {
		const readCard = card("notes", { op: "read", path: "task.md" });
		readCard.updateResult(result(raw, details));
		const compact = text(readCard, 80);
		assert.match(compact, /Read-only reference/);
		assert.match(compact, /restored checkpoint/);
		assert.doesNotMatch(compact, /Read-only live reference/);
		readCard.setExpanded(true);
		assert.match(text(readCard, 120), /Read-only live reference:/);
	}
	// Pre-display legacy receipt without metadata still surfaces Read-only reference.
	const legacy = card("notes", { op: "read", path: "task.md" });
	legacy.updateResult(result(raw, undefined));
	assert.match(text(legacy, 80), /Read-only reference/);
});

await test("new_context trims handoffs and reports when none is supplied", () => {
	const trimmed = card("new_context", { handoff: "  next station  " });
	trimmed.updateResult(result("Requested fresh context.", { kind: "new-context" }));
	trimmed.setExpanded(true);
	const trimmedText = text(trimmed, 80);
	assert.match(trimmedText, /Handoff supplied:\s*\n\s*next station/);
	assert.doesNotMatch(trimmedText, /[ \t]{2}next station/);

	for (const args of [{ handoff: " \n\t " }, {}]) {
		const empty = card("new_context", args);
		empty.updateResult(result("Requested fresh context.", { kind: "new-context" }));
		empty.setExpanded(true);
		const emptyText = text(empty, 80);
		assert.match(emptyText, /No handoff supplied/);
		assert.doesNotMatch(emptyText, /Handoff supplied:/);
	}
});

await test("tool cards guard zero/negative widths, validate numeric call details, and keep non-empty zero-length note slices honest", () => {
	const theme = captureTheme();
	const notesDef = requireValue(renderers.tools.get("notes"));
	const renderCall = requireValue(notesDef.renderCall);
	const renderResult = requireValue(notesDef.renderResult);
	const callCtx = {
		args: { op: "read", path: "a.md", offset: Number.NaN, imageOffset: -1, limit: null },
		toolCallId: "tool-1",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: tmpdir(),
		executionStarted: false,
		argsComplete: true,
		isPartial: false,
		expanded: true,
		showImages: true,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		keyText,
		keyHint,
	};
	const invalidCall = renderCall(callCtx.args, theme, callCtx);
	const invalidCallText = lines(invalidCall, 100).join("\n");
	assert.match(invalidCallText, /Offset: \[invalid offset\]/);
	assert.match(invalidCallText, /Image offset: \[invalid imageOffset\]/);
	assert.doesNotMatch(invalidCallText, /Limit:/);

	const badFractional = renderCall(
		{ op: "read", path: "a.md", offset: 1.5, limit: 0, imageOffset: Number.POSITIVE_INFINITY },
		theme,
		callCtx,
	);
	const badFractionalText = lines(badFractional, 120).join("\n");
	assert.match(badFractionalText, /Offset: \[invalid offset\]/);
	assert.match(badFractionalText, /Image offset: \[invalid imageOffset\]/);
	assert.match(badFractionalText, /Limit: \[invalid limit\]/);

	const collapsed = renderResult(
		result("File: a.md\n\n[chars 0-0 of 5; continue with offset 0]", {
			kind: "note-read",
			headerLength: 11,
			offset: 0,
			end: 0,
			total: 5,
		}),
		{ expanded: false, isPartial: false },
		theme,
		resultContext({ op: "read", path: "a.md" }, theme),
	);
	const expanded = renderResult(
		result("File: a.md\n\n[chars 0-0 of 5; continue with offset 0]", {
			kind: "note-read",
			headerLength: 11,
			offset: 0,
			end: 0,
			total: 5,
		}),
		{ expanded: true, isPartial: false },
		theme,
		resultContext({ op: "read", path: "a.md" }, theme),
	);
	assert.doesNotMatch(text(collapsed, 80), /Empty note/);
	assert.doesNotMatch(text(expanded, 80), /Empty note/);

	for (const width of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.deepEqual(invalidCall.render(width), []);
		assert.deepEqual(collapsed.render(width), []);
		assert.deepEqual(expanded.render(width), []);
	}
});
