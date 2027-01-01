import { strict as assert } from "node:assert";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
	CustomMessageComponent,
	type Theme,
	type ToolDefinition,
	initTheme,
	keyHint,
	keyText,
} from "@earendil-works/pi-coding-agent";
import { MouseRegion, Text, stripTerminalSequences, type Keybinding } from "@earendil-works/pi-tui";
import { clean as cleanText, hint, leadingRows, textBlock } from "../../src/ui/text.ts";
import { requireValue } from "../harness.ts";
import {
	clickAt,
	createCard,
	createToolContext,
	executeTool,
	renderedLines,
	renderedText,
	setupRenderers,
	textResult,
} from "./renderer-test-helpers.ts";

type CallRenderCtx = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type ResultRenderCtx = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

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

function makeCallContext(args: unknown, overrides: Partial<CallRenderCtx> = {}): CallRenderCtx {
	return {
		args,
		toolCallId: "tool-1",
		invalidate: () => {},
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
	};
}

function makeResultContext(args: unknown, theme: Theme): ResultRenderCtx {
	return {
		args,
		toolCallId: "tool-1",
		invalidate: () => {},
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

await test("all four native cards render static calls, reuse lastComponent, and tolerate malformed args", async () => {
	const renderers = await setupRenderers();
	const theme = captureTheme();
	for (const [name, args, expected, expandedDetail] of [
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
		["history", { operation: "read", id: "1a2f07de" }, /▸ History · read · 1a2f07de/, null],
		["get_context_remaining", {}, /▸ Context budget/, null],
		["new_context", { handoff: "next station" }, /▸ New context · request/, null],
	] as const) {
		const definition = requireValue(renderers.tools.get(name));
		assert.equal(typeof definition.renderCall, "function", `${name} needs renderCall`);
		assert.equal(typeof definition.renderResult, "function", `${name} needs renderResult`);
		assert.notEqual(definition.renderShell, "self", "Pi owns the card shell and expansion");

		const component = createCard(renderers, name, args);
		component.markExecutionStarted();
		assert.match(renderedText(component), expected);
		assert.doesNotMatch(renderedText(component), /running|preparing|error/i);

		const renderCall = requireValue(definition.renderCall);
		const initial = renderCall(
			args,
			theme,
			makeCallContext(args, { isPartial: true, executionStarted: false }),
		);
		const running = renderCall(
			args,
			theme,
			makeCallContext(args, {
				isPartial: true,
				executionStarted: true,
				lastComponent: initial,
			}),
		);
		const errored = renderCall(
			args,
			theme,
			makeCallContext(args, { isPartial: false, isError: true, lastComponent: running }),
		);
		assert.equal(running, initial, `${name} reuses lastComponent when static state matches`);
		assert.equal(errored, initial, `${name} keeps the same static call component on error`);
		assert.deepEqual(errored.render(80), initial.render(80));

		const expanded = renderCall(
			args,
			theme,
			makeCallContext(args, { expanded: true, lastComponent: errored }),
		);
		assert.equal(expanded, initial, `${name} reuses lastComponent across collapse/expand`);
		const expandedText = renderedLines(expanded, 80).join("\n");
		assert.match(expandedText, /▾ /);
		if (expandedDetail !== null) {
			assert.match(expandedText, expandedDetail);
		}

		const foreign = new Text("foreign", 0, 0);
		assert.notEqual(
			renderCall(args, theme, makeCallContext(args, { lastComponent: foreign })),
			foreign,
		);

		for (const malformed of [
			undefined,
			null,
			{ op: 3, path: {} },
			{ query: ["bad"], id: false },
		]) {
			component.updateArgs(malformed);
			assert.ok(renderedLines(component, 24).length <= 6);
		}
	}
});

await test("call details validate numeric arguments and cards guard non-positive widths", async () => {
	const renderers = await setupRenderers();
	const theme = captureTheme();
	const notesDef = requireValue(renderers.tools.get("notes"));
	const renderCall = requireValue(notesDef.renderCall);
	const renderResult = requireValue(notesDef.renderResult);

	const invalidArgs = {
		op: "read",
		path: "a.md",
		offset: Number.NaN,
		imageOffset: -1,
		limit: null,
	};
	const invalidCall = renderCall(
		invalidArgs,
		theme,
		makeCallContext(invalidArgs, { argsComplete: true, isPartial: false, expanded: true }),
	);
	const invalidText = renderedLines(invalidCall, 100).join("\n");
	assert.match(invalidText, /Offset: \[invalid offset\]/);
	assert.match(invalidText, /Image offset: \[invalid imageOffset\]/);
	assert.doesNotMatch(invalidText, /Limit:/);

	const badFractionalArgs = {
		op: "read",
		path: "a.md",
		offset: 1.5,
		limit: 0,
		imageOffset: Number.POSITIVE_INFINITY,
	};
	const badFractional = renderCall(
		badFractionalArgs,
		theme,
		makeCallContext(badFractionalArgs, {
			argsComplete: true,
			isPartial: false,
			expanded: true,
		}),
	);
	const badFractionalText = renderedLines(badFractional, 120).join("\n");
	assert.match(badFractionalText, /Offset: \[invalid offset\]/);
	assert.match(badFractionalText, /Image offset: \[invalid imageOffset\]/);
	assert.match(badFractionalText, /Limit: \[invalid limit\]/);

	const zeroSlice = textResult("File: a.md\n\n[chars 0-0 of 5; continue with offset 0]", {
		kind: "note-read",
		headerLength: 11,
		offset: 0,
		end: 0,
		total: 5,
	});
	const collapsed = renderResult(
		zeroSlice,
		{ expanded: false, isPartial: false },
		theme,
		makeResultContext({ op: "read", path: "a.md" }, theme),
	);
	const expanded = renderResult(
		zeroSlice,
		{ expanded: true, isPartial: false },
		theme,
		makeResultContext({ op: "read", path: "a.md" }, theme),
	);
	assert.doesNotMatch(renderedText(collapsed, 80), /Empty note/);
	assert.doesNotMatch(renderedText(expanded, 80), /Empty note/);

	for (const width of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.deepEqual(invalidCall.render(width), []);
		assert.deepEqual(collapsed.render(width), []);
		assert.deepEqual(expanded.render(width), []);
	}
});

await test("native cards cap wrapped grapheme rows and expose complete text by click or expansion", async () => {
	const renderers = await setupRenderers();
	const body = `START ${"界 👩🏽‍💻 é ".repeat(900)} END`;
	const component = createCard(renderers, "notes", {
		op: "read",
		path: `${"長".repeat(100)}.md`,
	});
	component.updateResult(textResult(body));
	for (const width of [24, 40, 80, 196]) {
		const compact = renderedText(component, width);
		assert.ok(
			renderedLines(component, width).length <= 10,
			`collapsed height bounded at ${width}`,
		);
		assert.match(compact, /START/);
		assert.doesNotMatch(compact, / END/);
	}
	assert.equal(clickAt(component, 80, 2)?.handled, true);
	assert.match(renderedText(component), / END/);
	component.setExpanded(false);
	assert.doesNotMatch(renderedText(component), / END/);
	component.setExpanded(true);
	assert.match(renderedText(component), / END/);
});

await test("collapsed previews show exactly the first rows of expanded text across Unicode corpora", async () => {
	const renderers = await setupRenderers();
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
	const note = createCard(renderers, "notes", { op: "read", path: "a.md" });
	for (const body of bodies) {
		note.updateResult(textResult(body));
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
				const expanded = renderedLines(component, width);
				component.setExpanded(false);
				const collapsed = renderedLines(component, width);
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

await test("context summaries preserve budget states and style unsupported rollover as warning", async () => {
	const fixture = await setupRenderers();
	for (const [tokens, window, enabled, expected] of [
		[1000, 100_000, true, /≈.*rollover/],
		[1000, 100_000, false, /disabled/i],
		[1000, 8192, true, /unsupported/i],
		[null, 100_000, true, /unknown|not known/i],
	] as const) {
		const ctx = createToolContext(tmpdir());
		ctx.getContextUsage = () => ({ tokens, contextWindow: window, percent: null });
		ctx.getCompactionSettings = () => ({ enabled, reserveTokens: 16_384 });
		const output = await executeTool(fixture, "get_context_remaining", {}, ctx);
		const component = createCard(fixture, "get_context_remaining");
		component.updateResult({ ...output, isError: false });
		assert.match(renderedText(component, 80), expected);
		assert.doesNotMatch(renderedText(component, 80), /0%|hard limit/);
		if (tokens !== null) {
			assert.match(renderedText(component, 80), /configured context limit/);
		}
		component.setExpanded(true);
		assert.ok(/native\s+estimate/.test(renderedText(component, 196)) || tokens === null);
	}

	const foreground: string[] = [];
	const theme = spyForeground(captureTheme(), (color, value) => {
		if (value === "Automatic rollover unsupported") {
			foreground.push(color);
		}
	});
	const renderResult = requireValue(fixture.tools.get("get_context_remaining")?.renderResult);
	const rendered = renderResult(
		textResult("Native estimate", {
			kind: "context",
			rollover: "unsupported",
			usage: { tokens: 1000, contextWindow: 8192, percent: null },
		}),
		{ expanded: false, isPartial: false },
		theme,
		makeResultContext({}, theme),
	);
	assert.match(renderedText(rendered), /Automatic rollover unsupported/);
	assert.deepEqual(foreground, ["warning"]);
});

await test("new_context renders a conditional request and trims or omits handoffs", async () => {
	const fixture = await setupRenderers();
	const handoff = Array.from({ length: 60 }, (_, i) => `Handoff line ${i + 1}`).join("\n");
	const args = { handoff };
	const output = await executeTool(fixture, "new_context", args, createToolContext(tmpdir()));
	assert.match(
		output.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
		/Requested.*foreground tools succeed.*Background work continues/s,
	);
	const component = createCard(fixture, "new_context", args);
	component.updateResult({ ...output, isError: false });
	assert.match(renderedText(component), /Requested.*foreground tools succeed/s);
	assert.match(renderedText(component), /Background work continues/);
	assert.doesNotMatch(renderedText(component), /committed|window started/i);
	component.setExpanded(true);
	assert.match(renderedText(component), /Handoff line 60/);

	const trimmed = createCard(fixture, "new_context", { handoff: "  next station  " });
	trimmed.updateResult(textResult("Requested fresh context.", { kind: "new-context" }));
	trimmed.setExpanded(true);
	const trimmedText = renderedText(trimmed, 80);
	assert.match(trimmedText, /Handoff supplied:\s*\n\s*next station/);
	assert.doesNotMatch(trimmedText, /[ \t]{2}next station/);

	for (const emptyArgs of [{ handoff: " \n\t " }, {}]) {
		const empty = createCard(fixture, "new_context", emptyArgs);
		empty.updateResult(textResult("Requested fresh context.", { kind: "new-context" }));
		empty.setExpanded(true);
		const emptyText = renderedText(empty, 80);
		assert.match(emptyText, /No handoff supplied/);
		assert.doesNotMatch(emptyText, /Handoff supplied:/);
	}
});

await test("native rendering preserves theme changes and leaves drag selection to Pi", async () => {
	const renderers = await setupRenderers();
	const component = createCard(renderers, "notes", { op: "read", path: "theme.md" });
	component.updateResult(textResult("A readable note"));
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

await test("partial, error, and legacy content results stay isolated and sanitize terminal controls", async () => {
	const renderers = await setupRenderers();
	const controls = "\x1b[2J\x1b]52;c;c2VjcmV0\x07\x1b_hidden\x1b\\\x00\r";
	const component = createCard(renderers, "notes", {
		op: "write",
		path: `draft${controls}.md`,
		content: `saved${controls}`,
	});
	component.updateResult(textResult(`still running${controls}`, { kind: "note-write" }), true);
	assert.match(renderedText(component), /still running/);
	assert.doesNotMatch(renderedText(component), /Saved note/);
	component.updateResult(
		textResult(
			`ERROR HEAD ${"problem ".repeat(100)} ERROR TAIL${controls}`,
			{ kind: "note-write" },
			true,
		),
	);
	assert.match(renderedText(component), /ERROR HEAD/);
	assert.doesNotMatch(renderedText(component), /Saved note/);
	component.setExpanded(true);
	assert.match(renderedText(component), /ERROR TAIL/);
	assert.doesNotMatch(component.render(80).join("\n"), /\x1b\[2J|\x1b\]52|hidden|\x00|\r/);

	const emptyFallback = createCard(renderers, "notes", { op: "read", path: "draft.md" });
	const emptyDetails = { kind: "note-read", offset: 0, end: 0, total: 0 };
	emptyFallback.updateResult(textResult("", emptyDetails), true);
	assert.match(renderedText(emptyFallback), /Running…/);
	assert.doesNotMatch(renderedText(emptyFallback), /Empty note/);
	emptyFallback.updateResult(textResult("", emptyDetails, true));
	assert.match(renderedText(emptyFallback), /No error details returned\./);
	assert.doesNotMatch(renderedText(emptyFallback), /Empty note/);

	const renderResult = requireValue(renderers.tools.get("history")?.renderResult);
	const theme = captureTheme();
	const ctx = makeResultContext({ op: "read", id: "legacy" }, theme);
	for (const [content, expected] of [
		["Legacy result", "Legacy result"],
		[null, "No text returned."],
		[[null, { type: "text", text: "Saved text" }, { type: "image" }], "Saved text"],
	] as const) {
		const output: Parameters<typeof renderResult>[0] = { content: [], details: undefined };
		Object.defineProperty(output, "content", { value: content });
		const rendered = renderResult(output, { expanded: false, isPartial: false }, theme, ctx);
		assert.ok(renderedText(rendered).includes(expected));
		if (Array.isArray(content)) {
			assert.match(renderedText(rendered), /1 image attached/);
		}
	}
});

await test("terminal text drops control strings and formats while preserving readable Unicode", () => {
	initTheme("dark");
	const controls =
		"\x1b[?25l\x1b[2 q\x9b1;2 q" +
		"\x1b]osc-bell\x07\x1b]osc-st\x1b\\\x9dosc-c1\x9c" +
		"\x1bPdcs\x07continued\x1b\\\x90dcs-c1\x9c" +
		"\x1b^pm\x1b\\\x1bXsos\x1b\\\x1b_apc\x1b\\" +
		"\x9epm-c1\x9c\x98sos-c1\x9c\x9fapc-c1\x9c" +
		"\x00\r\x7f\x85\ufff9\ufffa\ufffb\u2028\u2029\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
	const body = "עברית العربية\t漢字 🚀\nsecond";
	for (const [input, expected] of [
		[`\ud800${body}${controls}\udc00`, `\ufffd${body}\ufffd`],
		["الع\u061cرب\u200eي\u200fة", "العربية"],
		["start\x90-visible-\x1b]hidden\x07end", "start-visible-end"],
		["\x1b(0q\x1b(B", "q"],
		["a\x1b(Be", "ae"],
		["a\x1b7b\x1b8c", "abc"],
		["A\x1bcB", "AB"],
		["A\x1b#8B", "AB"],
		["A\x1b\\B", "AB"],
		["a\x1b]52;c;secret", "a"],
		["a\x1bPsecret", "a"],
		["a\x1b_secret", "a"],
		["a\x1bXsecret", "a"],
		["a\x1b^secret", "a"],
		["a\x1b]ok\x07b\x1b]secret", "ab"],
		["a\x1b]52;c;payload\x18visible", "avisible"],
		["a\x1bPpayload\x1avisible", "avisible"],
		["a\x1b]52;c;payload\x1b[31mvisible", "avisible"],
		["a\x1b]first\x1b]second\x07visible", "avisible"],
		["a\x1b]first\x1b]unterminated", "a"],
		["a\u200bb\ufeffc\u00add\u2060e\u034ff\u3164g", "abcdefg"],
		["👩🏽‍💻 👨‍👩‍👧‍👦 می‌خواهم 漢字 עברית العربية", "👩🏽‍💻 👨‍👩‍👧‍👦 می‌خواهم 漢字 עברית العربية"],
	] as const) {
		assert.equal(cleanText(input), expected, JSON.stringify(input));
	}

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

await test("expand hints format keyHint cleanly without doubling 'to expand' and degrade when unbound", async () => {
	const renderers = await setupRenderers();
	const theme = captureTheme();
	const boundKeyHint = `${theme.fg("dim", "ctrl+o")}${theme.fg("muted", " to expand")}`;
	const plainHint = stripTerminalSequences(hint(theme, 80, boundKeyHint)).trimEnd();
	assert.equal(plainHint, "… ctrl+o to expand");
	assert.doesNotMatch(plainHint, /to expand.*to expand/);
	assert.equal(
		stripTerminalSequences(hint(theme, 80, keyHint("app.tools.expand", "to expand"))),
		"… details hidden",
	);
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

	const component = createCard(renderers, "notes", { op: "read", path: "long.md" });
	component.updateResult(textResult("line 1\nline 2\nline 3\nline 4\nline 5"));
	assert.match(renderedText(component, 80), /… details hidden/);

	const renderResult = requireValue(renderers.tools.get("notes")?.renderResult);
	const rendered = renderResult(
		{
			content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\nline 5" }],
			details: undefined,
		},
		{ expanded: false, isPartial: false },
		theme,
		makeResultContext({ op: "read", path: "long.md" }, theme),
	);
	const collapsed = renderedText(rendered, 80);
	assert.match(collapsed, /… ctrl\+o to expand/);
	assert.doesNotMatch(collapsed, /to expand.*to expand/);
});

await test("owned reminders sanitize controls, delegate clicks on compactView, and respect theme tokens and invalidate", async () => {
	const renderers = await setupRenderers();
	const customType = "posthorse-reminder";
	const renderer = requireValue(renderers.messages.get(customType));
	const baseMessage = {
		role: "custom" as const,
		customType,
		display: true,
		timestamp: 0,
	};

	const sanitized = new CustomMessageComponent(
		{
			...baseMessage,
			content: `Checkpoint now\n${"remember\n".repeat(50)}LAST\x1b[2J\x1b]52;c;c2VjcmV0\x07\x00`,
		},
		renderer,
		undefined,
		2,
	);
	assert.ok(renderedLines(sanitized, 24).length <= 10);
	sanitized.setExpanded(true);
	assert.match(renderedText(sanitized), /LAST/);
	assert.doesNotMatch(sanitized.render(80).join("\n"), /\x1b\[2J|\x1b\]52|\x00/);

	const blankBlocks = new CustomMessageComponent(
		{
			...baseMessage,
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
	assert.ok(/FIRST[ \t]*\n[ \t]*\n[ \t]*LAST/.test(renderedText(blankBlocks)));

	const theme = captureTheme();
	const options = {
		expanded: false,
		outputPad: 0,
		keyText: (_id: Keybinding) => "ctrl+o",
		keyHint: (_id: Keybinding, description: string) => `ctrl+o ${description}`,
	};
	const longMessage = { ...baseMessage, content: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5" };
	const legacy = requireValue(renderer(longMessage, options, theme));
	if (!(legacy instanceof MouseRegion)) {
		assert.fail("legacy Pi wraps message in MouseRegion");
	}
	assert.match(renderedText(legacy), /▸ Checkpoint reminder/);
	assert.doesNotMatch(renderedText(legacy), /Line 5/);
	assert.match(renderedText(legacy), /… ctrl\+o to expand/);
	assert.doesNotMatch(renderedText(legacy), /to expand.*to expand/);
	assert.equal(clickAt(legacy, 80, 1, "right"), undefined);
	assert.equal(clickAt(legacy, 80, 1)?.handled, true);
	assert.match(renderedText(legacy), /▾ Checkpoint reminder/);
	assert.match(renderedText(legacy), /Line 5/);
	assert.equal(clickAt(legacy, 80, 1)?.handled, true);
	assert.match(renderedText(legacy), /▸ Checkpoint reminder/);
	assert.doesNotMatch(renderedText(legacy), /Line 5/);

	for (const compactView of [false, true]) {
		const forkOptions = { ...options, compactView };
		const direct = requireValue(renderer(longMessage, forkOptions, theme));
		assert.equal(direct instanceof MouseRegion, false);
		assert.equal("handleMouse" in direct, false);
		assert.match(renderedText(direct), /▸ Checkpoint reminder/);
	}

	const colors: string[] = [];
	const spyTheme = spyForeground(theme, (color) => {
		colors.push(color);
	});
	const short = requireValue(
		renderer({ ...baseMessage, content: "Line 1\nLine 2\nLine 3" }, options, spyTheme),
	);
	const shortText = renderedText(short, 80);
	assert.match(shortText, /Checkpoint reminder/);
	assert.doesNotMatch(shortText, /[▸▾] Checkpoint reminder/);
	assert.match(shortText, /Line 3/);
	assert.doesNotMatch(shortText, /details hidden|to expand/);
	if (!(short instanceof MouseRegion)) {
		assert.fail("legacy Pi wraps short reminder in MouseRegion");
	}
	assert.equal(
		clickAt(short, 80, 1),
		undefined,
		"non-expandable reminders do not swallow clicks",
	);
	assert.ok(colors.includes("customMessageLabel"));
	assert.ok(colors.includes("customMessageText"));
	assert.equal(colors.includes("warning"), false);

	let activeTag = "OLD";
	const mutableTheme = new Proxy(theme, {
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
		renderer({ ...baseMessage, content: "alpha\nbeta\ngamma\ndelta" }, options, mutableTheme),
	);
	assert.match(themedReminder.render(80).join("\n"), /\[OLD:alpha/);
	activeTag = "NEW";
	themedReminder.invalidate();
	const afterRows = themedReminder.render(80).join("\n");
	assert.match(afterRows, /\[NEW:alpha/);
	assert.doesNotMatch(afterRows, /\[OLD:/);

	const expanded = requireValue(renderer(longMessage, { ...options, expanded: true }, theme));
	const expandedText = renderedText(expanded, 80);
	assert.match(expandedText, /▾ Checkpoint reminder/);
	assert.equal(expandedText.match(/Line 5/g)?.length, 1);

	const deferredRenderer = requireValue(renderers.messages.get("posthorse-reset-deferred"));
	const deferredMessage = {
		role: "custom" as const,
		customType: "posthorse-reset-deferred",
		display: true,
		timestamp: 0,
		content:
			"Posthorse reset deferred: too little fresh context capacity.\nLine 2\nLine 3\nLine 4\x1b[2J",
	};
	const deferred = new CustomMessageComponent(deferredMessage, deferredRenderer, undefined, 1);
	const collapsedDeferred = renderedText(deferred, 80);
	assert.match(collapsedDeferred, /▸ Reset deferred/);
	assert.doesNotMatch(collapsedDeferred, /\[posthorse-reset-deferred\]/);
	assert.doesNotMatch(collapsedDeferred, /Line 4/);
	deferred.setExpanded(true);
	const expandedDeferred = renderedText(deferred, 80);
	assert.match(expandedDeferred, /▾ Reset deferred/);
	assert.match(expandedDeferred, /Line 4/);
	assert.doesNotMatch(deferred.render(80).join("\n"), /\x1b\[2J/);
});
