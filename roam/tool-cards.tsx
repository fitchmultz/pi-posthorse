import { Meter } from "@earendil-works/elanor-react";
import { formatNumber } from "@earendil-works/pi-roam/v1";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import type {
	CardCall,
	Label,
	ToolCall,
	ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { NOTE_RECEIPT } from "../src/core-contracts.ts";
import { messages } from "./messages.ts";
import { NotePath, NoteText, isConversationKey } from "./notes-pane.tsx";
import styles from "./posthorse.module.css";

function argument(call: CardCall, name: string): string | undefined {
	const kept = call.subject?.[name];
	if (typeof kept === "string") {
		return kept;
	}
	const value = call.args.kind === "object" ? call.args.value[name] : undefined;
	return typeof value === "string" ? value : undefined;
}

function noteConversation({ details, subject }: ToolCall) {
	if (
		typeof details === "object" &&
		details !== null &&
		"conversation" in details &&
		isConversationKey(details.conversation)
	) {
		return details.conversation;
	}
	return isConversationKey(subject?.conversation) ? subject.conversation : undefined;
}

function noteOp(call: CardCall): string | undefined {
	const op = argument(call, "op");
	if (op !== undefined) {
		return op;
	}
	return call.args.kind === "object" ? "list" : undefined;
}

function noteLabel(call: CardCall, running: boolean): Label {
	const op = noteOp(call);
	if (op === undefined) {
		return { kind: "tool", verb: messages.message(running ? "usingNotes" : "usedNotes") };
	}
	const object = argument(call, op === "search" ? "query" : "path");
	const label = (kind: Label["kind"], verb: Label["verb"]): Label =>
		object === undefined ? { kind, verb } : { kind, verb, object };
	switch (op) {
		case "read":
			return label("read", messages.message(running ? "reading" : "read"));
		case "search":
			return label("search", messages.message(running ? "searching" : "searched"));
		case "append":
			return label("edit", messages.message(running ? "appending" : "appended"));
		case "write":
			return label(
				"edit",
				argument(call, "content") === ""
					? messages.message(running ? "clearing" : "cleared")
					: messages.message(running ? "saving" : "saved"),
			);
		default:
			return label("read", messages.message(running ? "listing" : "listed"));
	}
}

function PlainOutput({ call }: { call: ToolCall }) {
	const output =
		call.output === ""
			? call.diagnostics
					.filter((each) => each.severity === "error")
					.map((each) => each.message)
					.join("\n")
			: call.output;
	if (output === "") {
		return null;
	}
	const failed = call.status === "error" || call.status === "interrupted";
	return (
		<div className={styles.plain} data-selectable="" role={failed ? "alert" : undefined}>
			{output}
		</div>
	);
}

function count(value: string): number {
	return Number(value.replaceAll(",", ""));
}

function rolloverStatus(output: string, hasLine: boolean): "disabled" | "enabled" | "unknown" {
	const status = /^Automatic rollover: (disabled|enabled|unknown)\b/mu.exec(output)?.[1];
	if (status === "disabled" || status === "unknown") {
		return status;
	}
	return status === "enabled" || hasLine ? "enabled" : "unknown";
}

function providerSummaryMode(output: string): "auto" | "prefix" | "window" | undefined {
	const mode = /^Provider summary: (auto|prefix|window)$/mu.exec(output)?.[1];
	return mode === "auto" || mode === "prefix" || mode === "window" ? mode : undefined;
}

/** The Durable tool returns a versioned receipt or file header and the same suffix on list rows. */
function revision(line: string) {
	const [, path, version, bytes] = /^(.*) \(v(\d+), ([\d,]+) bytes?\)$/u.exec(line) ?? [];
	return path === undefined || version === undefined || bytes === undefined
		? undefined
		: { path, version: Number(version), bytes: count(bytes) };
}

function NoteRows({ call, search }: { call: ToolCall; search: boolean }) {
	const { t } = useMessages(messages);
	const conversation = noteConversation(call);
	const lines = call.output.split("\n");
	const rows = lines.map((line) => {
		if (!line.startsWith("- ")) {
			return null;
		}
		if (search) {
			const [, path, excerpt] = /^- (.+?) \(v\d+\): (.*)$/u.exec(line) ?? [];
			if (path === undefined) {
				return null;
			}
			return (
				<li key={path}>
					<NotePath path={path} conversation={conversation} />
					<div className={styles.excerpt}>{excerpt}</div>
				</li>
			);
		}
		const row = revision(line.slice(2));
		if (!row) {
			return null;
		}
		return (
			<li key={row.path}>
				<NotePath
					path={row.path}
					conversation={conversation}
					metadata={t("revision", row.version, row.bytes)}
				/>
			</li>
		);
	});
	if (!rows.some(Boolean)) {
		if (/^No (?:notes under |(?:notes|matches) at offset )/u.test(call.output)) {
			return <PlainOutput call={call} />;
		}
		return <span className={styles.meta}>{t(search ? "noMatches" : "noNotes")}</span>;
	}
	return (
		<div data-selectable="">
			<ul className={styles.rows}>{rows}</ul>
			{lines.at(-1)?.startsWith("[") === true && (
				<span className={styles.meta}>{t("more")}</span>
			)}
		</div>
	);
}

function readOffset(call: CardCall): number {
	const offset = call.args.kind === "object" ? call.args.value.offset : undefined;
	return typeof offset === "number" ? offset : 0;
}

function ReadPage({ output, path, offset }: { output: string; path: string; offset: number }) {
	const { t } = useMessages(messages);
	const page = output.slice(output.indexOf("\n") + 1);
	const footer =
		/\n\[Showing chars ([\d,]+)-([\d,]+) of ([\d,]+)\. Pass offset=\d+ to continue\.\]$/u.exec(
			page,
		);
	const [, start, end, total] = footer ?? [];
	let caption: string | undefined;
	if (start !== undefined && end !== undefined && total !== undefined) {
		const first = count(start);
		caption = t("partial", count(end) > first ? formatNumber(first + 1) : start, end, total);
	} else if (offset > 0 && page.length > 0) {
		caption = t("tail", offset + 1, offset + page.length);
	}
	return (
		<>
			<NoteText text={page.slice(0, footer?.index)} path={path} />
			{caption !== undefined && <footer className={styles.meta}>{caption}</footer>}
		</>
	);
}

type OpKey = "opAppend" | "opList" | "opRead" | "opSearch" | "opWrite";

function opWord(op: string | undefined): OpKey | null {
	switch (op) {
		case "list":
			return "opList";
		case "read":
			return "opRead";
		case "search":
			return "opSearch";
		case "write":
			return "opWrite";
		case "append":
			return "opAppend";
		case undefined:
			return null;
		default:
			return null;
	}
}

function ScriptNoteInputs({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	const op = opWord(noteOp(call));
	const path = argument(call, "path");
	const query = argument(call, "query");
	const content =
		call.args.kind === "object" && typeof call.args.value.content === "string"
			? call.args.value.content
			: undefined;
	return (
		<>
			{op !== null && <div className={styles.meta}>{t(op)}</div>}
			{query !== undefined && <div className={styles.meta}>{t("queryInput", query)}</div>}
			{path !== undefined && (
				<div className={styles.receipt}>
					<NotePath path={path} conversation={noteConversation(call)} />
				</div>
			)}
			{content !== undefined && content !== "" && <NoteText text={content} path={path} />}
		</>
	);
}

function CutNoteDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	return (
		<div className={styles.detail} data-selectable="">
			<ScriptNoteInputs call={call} />
			<p className={styles.meta} role="status">
				{t("cutArguments")}
			</p>
			{call.status === "done" && call.output === "" && (
				<p className={styles.meta} role="status">
					{t("resultNotKept")}
				</p>
			)}
			{(call.output !== "" || call.status !== "done") && <PlainOutput call={call} />}
		</div>
	);
}

function EmptyNoteDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	return (
		<div className={styles.detail} data-selectable="">
			<ScriptNoteInputs call={call} />
			<p className={styles.meta} role="status">
				{t("resultNotKept")}
			</p>
		</div>
	);
}

function SavedNoteDetail({ call, op }: { call: ToolCall; op: string | undefined }) {
	const { t } = useMessages(messages);
	const path = argument(call, "path");
	if (path === undefined || (op === "read" && !call.output.startsWith(NOTE_RECEIPT.file))) {
		return <PlainOutput call={call} />;
	}
	const header = revision(call.output.split("\n", 1)[0] ?? "");
	const text = argument(call, "content");
	const cleared = op === "write" && text === "";
	const saved: "appendReceipt" | "saveReceipt" =
		op === "append" ? "appendReceipt" : "saveReceipt";
	let action: string | undefined;
	if (op !== "read") {
		const actionKey: "appendReceipt" | "clearReceipt" | "saveReceipt" = cleared
			? "clearReceipt"
			: saved;
		action = t(actionKey);
	}
	return (
		<div className={styles.detail} data-selectable="">
			<div className={styles.receipt}>
				{cleared ? (
					<span className={styles.path}>{path}</span>
				) : (
					<NotePath path={path} conversation={noteConversation(call)} />
				)}
				<span className={styles.meta}>
					{[action, header && t("revision", header.version, header.bytes)]
						.filter(Boolean)
						.join(" · ")}
				</span>
			</div>
			{op === "read" ? (
				<ReadPage output={call.output} path={path} offset={readOffset(call)} />
			) : (
				text !== undefined && !cleared && <NoteText text={text} path={path} />
			)}
		</div>
	);
}

function NoteToolDetail({ call }: { call: ToolCall }) {
	if (call.args.kind === "cut") {
		return <CutNoteDetail call={call} />;
	}
	if (call.status !== "done") {
		return <PlainOutput call={call} />;
	}
	if (call.output === "") {
		return <EmptyNoteDetail call={call} />;
	}
	const op = noteOp(call);
	if (op === "search" || op === "list") {
		return <NoteRows call={call} search={op === "search"} />;
	}
	return <SavedNoteDetail call={call} op={op} />;
}

export const notesCard: ToolCard = {
	describe: (call) => noteLabel(call, false),
	running: (call) => noteLabel(call, true),
	summary: (n, place) => ({ message: messages.message("uses", n, place), count: n }),
	input: () => null,
	detail: NoteToolDetail,
	// Roam only reuses `detail` for whole arguments. A script's subject survives a cut.
	callDetail: ({ call }) => (
		<NoteToolDetail
			call={{ ...call, output: call.error ?? call.output ?? "", images: [], diagnostics: [] }}
		/>
	),
};

function budget(output: string) {
	const values = new Map<string, number>();
	for (const line of output.split("\n")) {
		const [, label, value] = /^([^:]+): ([\d,]+)(?: tokens)?$/u.exec(line) ?? [];
		if (label !== undefined && value !== undefined) {
			values.set(label, count(value));
		}
	}
	const used = values.get("Active context usage");
	const capacity = values.get("Context capacity");
	const line = values.get("Rollover line");
	const share =
		used !== undefined && capacity !== undefined && capacity > 0
			? Math.min(used / capacity, 1)
			: undefined;
	const automatic = rolloverStatus(output, line !== undefined);
	const rolloverShare =
		automatic === "enabled" && used !== undefined && line !== undefined && line > 0
			? Math.min(used / line, 1)
			: undefined;
	return {
		used,
		capacity,
		line,
		effectiveBudget: line === undefined ? undefined : Math.max(0, line - 1),
		share,
		progress: rolloverShare ?? share,
		remaining: values.get("Remaining until rollover"),
		remainingCapacity: values.get("Remaining tokens"),
		sessionTotal:
			values.get("Cumulative session tokens (not active context)") ??
			values.get("Cumulative session tokens (not active occupancy)"),
		reserve: values.get("Reserve"),
		automatic,
		providerSummary: providerSummaryMode(output),
	} as const;
}

function meterTone(
	used: number | undefined,
	share: number,
	line: number | undefined,
	disabled: boolean,
): "neutral" | "warning" | "negative" {
	if (!disabled && used !== undefined && line !== undefined && line > 0) {
		const ratio = used / line;
		if (ratio < 0.8) {
			return "neutral";
		}
		return ratio < 1 ? "warning" : "negative";
	}
	if (share < 0.8) {
		return "neutral";
	}
	return share < 0.95 ? "warning" : "negative";
}

function providerSummaryLabel(
	mode: "auto" | "prefix" | "window",
	auto: string,
	prefix: string,
	window: string,
): string {
	if (mode === "auto") {
		return auto;
	}
	if (mode === "prefix") {
		return prefix;
	}
	return window;
}

type ParsedBudget = ReturnType<typeof budget>;

function BudgetMeter({ parsed }: { parsed: ParsedBudget }) {
	const { t } = useMessages(messages);
	const { share, progress, automatic, used, line } = parsed;
	if (share === undefined) {
		return null;
	}
	const disabled = automatic === "disabled";
	const value = progress ?? share;
	return (
		<Meter.Root
			aria-label={t("used")}
			value={value * 100}
			semantic={meterTone(used, value, line, disabled)}
			render={(props) => (
				<div {...props}>
					{/* Supply the track directly: Base UI adds an inline-styled spacer by default. */}
					<Meter.Track>
						{/* Base UI normally adds an inline width. SVG takes it as a presentation attribute. */}
						<Meter.Indicator
							render={({ className }) => (
								<svg
									aria-hidden="true"
									className={[className, styles.fill].join(" ")}
									width={`${value * 100}%`}
									height="100%"
								/>
							)}
						/>
					</Meter.Track>
				</div>
			)}
		/>
	);
}

function BudgetMetrics({ parsed }: { parsed: ParsedBudget }) {
	const { t } = useMessages(messages);
	const {
		automatic,
		used,
		capacity,
		remaining,
		remainingCapacity,
		sessionTotal,
		line,
		effectiveBudget,
		reserve,
		providerSummary,
	} = parsed;
	const disabled = automatic === "disabled";
	const tokens = (value: number | undefined) =>
		value === undefined ? t("unknown") : t("tokens", value);
	const metric = (label: string, value: string) => (
		<div>
			<dt className={styles.meta}>{label}</dt>
			<dd>{value}</dd>
		</div>
	);
	return (
		<dl className={styles.metrics}>
			{!disabled &&
				(remaining !== undefined || line !== undefined) &&
				metric(t("remaining"), tokens(remaining))}
			{!disabled && line !== undefined && metric(t("line"), t("usedTokens", line))}
			{!disabled &&
				line !== undefined &&
				metric(t("effectiveBudget"), tokens(effectiveBudget))}
			{metric(t("used"), tokens(used))}
			{metric(t("capacity"), tokens(capacity))}
			{!disabled && reserve !== undefined && metric(t("reserve"), tokens(reserve))}
			{remainingCapacity !== undefined &&
				metric(t("remainingCapacity"), tokens(remainingCapacity))}
			{providerSummary !== undefined &&
				metric(
					t("providerSummary"),
					providerSummaryLabel(
						providerSummary,
						t("providerSummaryAuto"),
						t("providerSummaryPrefix"),
						t("providerSummaryWindow"),
					),
				)}
			{metric(t("automatic"), t(automatic))}
			{sessionTotal !== undefined && metric(t("sessionTotal"), tokens(sessionTotal))}
		</dl>
	);
}

function BudgetToolDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	if (call.status !== "done") {
		return <PlainOutput call={call} />;
	}
	if (call.output === "") {
		return (
			<div className={styles.detail} data-selectable="">
				<p className={styles.meta} role="status">
					{t("resultNotKept")}
				</p>
			</div>
		);
	}
	const parsed = budget(call.output);
	return (
		<div className={styles.detail} data-selectable="">
			<BudgetMeter parsed={parsed} />
			<BudgetMetrics parsed={parsed} />
		</div>
	);
}

export const budgetCard: ToolCard = {
	summary: (n, place) => ({ message: messages.message("checks", n, place), count: n }),
	describe: () => ({ kind: "agent", verb: messages.message("checked") }),
	running: () => ({ kind: "agent", verb: messages.message("checking") }),
	description(call) {
		const { share, progress, remaining, remainingCapacity, automatic } = budget(call.output);
		if (automatic === "disabled") {
			return messages.message("off", remainingCapacity ?? null);
		}
		if (remaining !== undefined) {
			return messages.message("headline", remaining, progress ?? null);
		}
		return share === undefined ? undefined : messages.message("usage", share);
	},
	input: () => null,
	detail: BudgetToolDetail,
};
