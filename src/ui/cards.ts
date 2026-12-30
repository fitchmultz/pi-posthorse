import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { formatCount, isRecord } from "../core-contracts.ts";
import {
	displayOf,
	displaySummary,
	historySections,
	notePreview,
	summaryOnly,
	type HistorySection,
	type NotePreview,
	type PosthorseDisplay,
	type SummaryLine,
} from "./display.ts";
import {
	PREVIEW_ROWS,
	argsOf,
	argument,
	caret,
	clean,
	hint,
	leadingRows,
	textBlock,
	textOf,
	type OutputColor,
} from "./text.ts";

type ToolName = "notes" | "history" | "get_context_remaining" | "new_context";
const titles: Readonly<Record<ToolName, string>> = {
	notes: "Notes",
	history: "History",
	get_context_remaining: "Context budget",
	new_context: "New context",
};
const COMPACT_ROWS = 6;

function callTarget(name: ToolName, args: Readonly<Record<string, unknown>>): string {
	if (args["op"] === "search") {
		return ` · “${argument(args["query"], "query")}”`;
	}
	if (name === "notes") {
		if (
			args["op"] === "list" &&
			(args["path"] === undefined ||
				(typeof args["path"] === "string" && args["path"].trim().length === 0))
		) {
			return "";
		}
		return ` · ${argument(args["path"], "path")}`;
	}
	return name === "history" && args["op"] === "read" ? ` · ${argument(args["id"], "id")}` : "";
}

function notesScopeDetail(name: ToolName, args: Readonly<Record<string, unknown>>): string {
	if (
		name !== "notes" ||
		(args["op"] !== "read" && args["op"] !== "list" && args["op"] !== "search")
	) {
		return "";
	}
	if (args["scope"] === undefined || args["scope"] === null) {
		return "";
	}
	const scope =
		typeof args["scope"] === "string"
			? clean(args["scope"]).trim()
			: argument(args["scope"], "scope");
	return scope.length > 0 ? `Scope: ${scope}` : "";
}

function validWidth(width: number): boolean {
	return Number.isFinite(width) && width >= 1;
}

function validCountArg(key: string, value: unknown): value is number {
	return (
		typeof value === "number" && Number.isInteger(value) && value >= (key === "limit" ? 1 : 0)
	);
}

function callDetails(name: ToolName, args: Readonly<Record<string, unknown>>): string {
	const scope =
		name === "history" && args["op"] === "search"
			? `Scope: ${args["all"] === true ? "all project sessions" : "current branch"}`
			: notesScopeDetail(name, args);
	const labels: readonly (readonly [string, string])[] = [
		["offset", "Offset"],
		["imageOffset", "Image offset"],
		["limit", "Limit"],
	];
	const offsets = labels.map(([key, label]) => {
		const value = args[key];
		if (value === undefined || value === null) {
			return "";
		}
		return `${label}: ${validCountArg(key, value) ? formatCount(value) : `[invalid ${key}]`}`;
	});
	return [scope, ...offsets].filter((part) => part.length > 0).join(" · ");
}

class CallHeader implements Component {
	private heading = "";
	private details = "";
	private expanded = false;
	private cached: { readonly width: number; readonly lines: string[] } | undefined;

	update(heading: string, details: string, expanded: boolean): void {
		if (this.heading === heading && this.details === details && this.expanded === expanded) {
			return;
		}
		this.heading = heading;
		this.details = details;
		this.expanded = expanded;
		this.invalidate();
	}

	invalidate(): void {
		this.cached = undefined;
	}

	render(width: number): string[] {
		if (!validWidth(width)) {
			return [];
		}
		if (this.cached?.width === width) {
			return this.cached.lines;
		}
		const lines = this.expanded
			? [
					...new Text(this.heading, 0, 0).render(width),
					...(this.details.length > 0 ? new Text(this.details, 0, 0).render(width) : []),
				]
			: [truncateToWidth(this.heading.replace(/\s+/g, " "), width)];
		this.cached = { width, lines };
		return lines;
	}
}

interface CallContext {
	readonly expanded: boolean;
	readonly lastComponent: Component | undefined;
}

function callComponent(
	name: ToolName,
	args: Readonly<Record<string, unknown>>,
	theme: Theme,
	context: CallContext,
): Component {
	let action = "";
	if (name === "notes" || name === "history") {
		action = ` · ${argument(args["op"], "op")}`;
	} else if (name === "new_context") {
		action = " · request";
	}
	const marker = caret(context.expanded);
	const label = `${marker} ${titles[name]}${action}${callTarget(name, args)}`;
	const heading = theme.fg("toolTitle", theme.bold(label));
	const detailsText = callDetails(name, args);
	const details = detailsText.length > 0 ? theme.fg("muted", clean(detailsText)) : "";
	const component =
		context.lastComponent instanceof CallHeader ? context.lastComponent : new CallHeader();
	component.update(heading, details, context.expanded);
	return component;
}

interface ResultFacts {
	readonly name: ToolName;
	readonly raw: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly display: PosthorseDisplay | undefined;
	readonly isError: boolean;
	readonly isPartial: boolean;
	readonly expanded: boolean;
	readonly imageCount: number;
	readonly showImages: boolean;
	readonly expandHint: string;
}

function submittedText(facts: ResultFacts): string {
	const { name, args } = facts;
	if (name === "new_context") {
		const handoff = typeof args["handoff"] === "string" ? args["handoff"].trim() : "";
		return handoff.length > 0 ? `Handoff supplied:\n${handoff}` : "No handoff supplied";
	}
	if (
		name === "notes" &&
		(args["op"] === "write" || args["op"] === "append") &&
		typeof args["content"] === "string"
	) {
		return `Submitted content:\n${args["content"].length > 0 ? args["content"] : "(empty)"}`;
	}
	return "";
}

function resultColor(facts: ResultFacts): OutputColor {
	if (facts.isError) {
		return "error";
	}
	const { display } = facts;
	if (facts.isPartial || display?.kind !== "context" || display.rollover !== "unsupported") {
		return "toolOutput";
	}
	const tokens = display.usage?.tokens;
	return tokens !== undefined && tokens !== null ? "warning" : "toolOutput";
}

function noteReadBody(body: string, total?: number): string {
	if (body.length === 0) {
		return total !== undefined && total > 0 ? "" : "Empty note";
	}
	return body.trim().length === 0 ? "(whitespace only)" : body;
}

function fullNoteRead(
	raw: string,
	display: Extract<PosthorseDisplay, { readonly kind: "note-read" }> | undefined,
): string {
	const preview = notePreview(raw, display);
	const body = preview?.body ?? raw;
	const shown = noteReadBody(body, display?.total);
	if (shown === body) {
		return raw;
	}
	const start = preview?.trimmed === true ? (display?.headerLength ?? 0) : 0;
	return raw.slice(0, start) + shown + raw.slice(start + body.length);
}

function resultBody(facts: ResultFacts): string {
	const { raw, display } = facts;
	if (facts.isError || facts.isPartial) {
		if (raw.trim().length > 0) {
			return raw;
		}
		return facts.isError ? "No error details returned." : "Running…";
	}
	const note = display?.kind === "note-read" ? display : undefined;
	if (note !== undefined || (facts.name === "notes" && facts.args["op"] === "read")) {
		return fullNoteRead(raw, note);
	}
	return raw.trim().length > 0 ? raw : "No text returned.";
}

function previewBody(
	facts: ResultFacts,
	sections: readonly HistorySection[] | undefined,
	trimmedNote: NotePreview | undefined,
): string {
	if (sections !== undefined) {
		return sections.map(({ body }) => body).join("\n");
	}
	if (trimmedNote !== undefined) {
		return facts.display?.kind === "note-read"
			? noteReadBody(trimmedNote.body, facts.display.total)
			: trimmedNote.body;
	}
	const body = resultBody(facts);
	// Old results have no spans. Only the preview sheds the known history prefix.
	if (facts.name !== "history" || facts.isError) {
		return body;
	}
	const prefix =
		facts.args["op"] === "read"
			? /^[^\n]*?\[window [^\]\n]+\] \[[^\]\n]+\] (?:(?:\[[^\]\n]+\] )?\[chars \d+-\d+ of \d+\] )?/u
			: /^[^\n]*?\[window [^\]\n]+\] \[[^\]\n]+\] (?:(?:\[[^\]\n]+\] )?\[chars \d+-\d+ of \d+\] )?/gmu;
	return body.replace(prefix, "");
}

function attachmentSummary(facts: ResultFacts): string {
	if (facts.imageCount === 0) {
		return "";
	}
	return `${facts.imageCount} image${facts.imageCount === 1 ? "" : "s"} attached${facts.showImages ? "" : " (display hidden)"}`;
}

function fullBody(
	facts: ResultFacts,
	sections: readonly HistorySection[] | undefined,
	theme: Theme,
): Component {
	if (sections === undefined) {
		return textBlock(resultBody(facts), theme, resultColor(facts));
	}
	return new Text(
		sections
			.map(
				({ body, header }) =>
					`${theme.fg("toolOutput", clean(body))}\n${theme.fg("dim", clean(header))}`,
			)
			.join("\n\n"),
		0,
		0,
	);
}

function searchPreviews(
	facts: ResultFacts,
	sections: readonly HistorySection[] | undefined,
	theme: Theme,
): readonly string[] | undefined {
	return sections !== undefined && facts.display?.kind === "history-search"
		? sections
				.slice(0, 3)
				.map(({ body }) => theme.fg("toolOutput", clean(body).replace(/\s+/g, " ")))
		: undefined;
}

type RowView = (width: number) => string[];

function expandedView(
	facts: ResultFacts,
	sections: readonly HistorySection[] | undefined,
	theme: Theme,
): RowView {
	const full = fullBody(facts, sections, theme);
	const attachment = textBlock(attachmentSummary(facts), theme, "muted");
	const { display } = facts;
	const footerLength =
		display?.kind === "history-search" || display?.kind === "history-read"
			? (display.footerLength ?? 0)
			: 0;
	const footer = textBlock(
		sections !== undefined && footerLength > 0 ? facts.raw.slice(-footerLength) : "",
		theme,
		"muted",
	);
	const submission = submittedText(facts);
	const submitted = textBlock(submission, theme);
	return (width) => {
		if (!validWidth(width)) {
			return [];
		}
		return [
			...full.render(width),
			...attachment.render(width),
			...footer.render(width),
			...(submission.length > 0 ? ["", ...submitted.render(width)] : []),
		];
	};
}

function previewSource(
	facts: ResultFacts,
	sections: readonly HistorySection[] | undefined,
	trimmedNote: NotePreview | undefined,
	theme: Theme,
): (width: number) => readonly string[] {
	if (summaryOnly(facts.display) && !facts.isError && !facts.isPartial) {
		return () => [];
	}
	const searches = searchPreviews(facts, sections, theme);
	if (searches !== undefined) {
		return (width) => searches.map((line) => truncateToWidth(line, width));
	}
	return leadingRows(
		previewBody(facts, sections, trimmedNote),
		theme,
		resultColor(facts),
		PREVIEW_ROWS,
	);
}

function fitSummaryRows(
	lines: readonly SummaryLine[],
	theme: Theme,
	color: OutputColor,
	width: number,
	limit: number,
): { readonly rows: readonly string[]; readonly truncated: boolean } {
	if (!validWidth(width)) {
		return { rows: [], truncated: lines.length > 0 };
	}
	const entries = lines.map((line) => ({
		priority: line.priority === true,
		rows: textBlock(line.text, theme, color).render(width),
	}));
	const cap = Math.max(0, limit);
	const total = entries.reduce((sum, entry) => sum + entry.rows.length, 0);
	if (total <= cap) {
		return { rows: entries.flatMap(({ rows }) => rows), truncated: false };
	}
	const selected = new Set<number>();
	let used = 0;
	for (const priority of [true, false]) {
		for (const [index, entry] of entries.entries()) {
			if (entry.priority === priority && used + entry.rows.length <= cap) {
				selected.add(index);
				used += entry.rows.length;
			}
		}
	}
	const rows =
		selected.size > 0
			? entries.flatMap((entry, index) => (selected.has(index) ? entry.rows : []))
			: (entries[0]?.rows.slice(0, cap) ?? []);
	return { rows, truncated: true };
}

function collapsedView(
	facts: ResultFacts,
	sections: readonly HistorySection[] | undefined,
	theme: Theme,
): RowView {
	const color = resultColor(facts);
	const summary =
		facts.isError || facts.isPartial
			? { lines: [] }
			: displaySummary(facts.display, {
					toolName: facts.name,
					args: facts.args,
					validSections: sections !== undefined,
					raw: facts.raw,
					imageCount: facts.imageCount,
					showImages: facts.showImages,
				});
	const trimmedNote =
		!facts.isError && !facts.isPartial && facts.raw.trim().length > 0
			? notePreview(facts.raw, facts.display)
			: undefined;
	const attachment = summary.coversAttachments === true ? "" : attachmentSummary(facts);
	const previews = previewSource(facts, sections, trimmedNote, theme);
	const details =
		(!facts.isError && !facts.isPartial && summaryOnly(facts.display)) ||
		sections !== undefined ||
		submittedText(facts).length > 0 ||
		trimmedNote?.trimmed === true;
	const summaryBudget = COMPACT_ROWS - (attachment.length > 0 ? 1 : 0);
	let cached:
		| {
				readonly width: number;
				readonly summaryRows: readonly string[];
				readonly attachmentRows: readonly string[];
				readonly truncated: boolean;
		  }
		| undefined;
	return (width) => {
		if (!validWidth(width)) {
			return [];
		}
		if (cached?.width !== width) {
			const fitted = fitSummaryRows(summary.lines, theme, color, width, summaryBudget);
			cached = {
				width,
				summaryRows: fitted.rows,
				truncated: fitted.truncated,
				attachmentRows:
					attachment.length > 0
						? [truncateToWidth(theme.fg("muted", attachment), width)]
						: [],
			};
		}
		const remaining = Math.max(
			0,
			COMPACT_ROWS - cached.summaryRows.length - cached.attachmentRows.length,
		);
		const rows = previews(width);
		const shown = rows.slice(0, Math.min(PREVIEW_ROWS, remaining));
		const hidden = details || cached.truncated || rows.length > shown.length;
		return [
			...cached.summaryRows,
			...shown,
			...cached.attachmentRows,
			...(hidden ? [hint(theme, width, facts.expandHint)] : []),
		];
	};
}

function resultComponent(facts: ResultFacts, theme: Theme): Component {
	const sections =
		!facts.isError && !facts.isPartial ? historySections(facts.raw, facts.display) : undefined;
	const render = (facts.expanded ? expandedView : collapsedView)(facts, sections, theme);
	return {
		invalidate() {
			// Pi creates this presentation for each result, theme, and expansion update.
		},
		render,
	};
}

export function toolCards(
	name: ToolName,
	prepareArguments?: (args: unknown) => unknown,
): Pick<ToolDefinition, "renderCall" | "renderResult"> {
	const readArgs =
		prepareArguments === undefined
			? argsOf
			: (rawArgs: unknown) => argsOf(prepareArguments(rawArgs));
	return {
		renderCall(rawArgs, theme, context) {
			return callComponent(name, readArgs(rawArgs), theme, context);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const { content } = result;
			return resultComponent(
				{
					name,
					raw: textOf(content),
					args: readArgs(context.args),
					display: displayOf(result.details),
					isError: context.isError,
					isPartial,
					expanded,
					imageCount: Array.isArray(content)
						? content.filter(
								(part: unknown) => isRecord(part) && part["type"] === "image",
							).length
						: 0,
					showImages: context.showImages,
					expandHint: context.keyHint("app.tools.expand", "to expand"),
				},
				theme,
			);
		},
	};
}
