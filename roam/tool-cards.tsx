import { Meter } from "@earendil-works/elanor-react";
import { formatNumber } from "@earendil-works/pi-roam/v1";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import type {
	CardCall,
	Label,
	ToolCall,
	ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./messages.ts";
import { NotePath, NoteText } from "./notes-pane.tsx";
import styles from "./posthorse.module.css";

function argument(call: CardCall, name: string): string | undefined {
	const value = call.args.kind === "object" ? call.args.value[name] : undefined;
	return typeof value === "string" ? value : undefined;
}

function noteLabel(call: CardCall, running: boolean): Label {
	switch (argument(call, "op") ?? "list") {
		case "read":
			return { kind: "read", verb: messages.message(running ? "reading" : "read") };
		case "search":
			return { kind: "search", verb: messages.message(running ? "searching" : "searched") };
		case "append":
			return { kind: "edit", verb: messages.message(running ? "appending" : "appended") };
		case "write":
			return {
				kind: "edit",
				verb:
					argument(call, "content") === ""
						? messages.message(running ? "clearing" : "cleared")
						: messages.message(running ? "saving" : "saved"),
			};
		default:
			return { kind: "read", verb: messages.message(running ? "listing" : "listed") };
	}
}

function PlainOutput({ call }: { call: ToolCall }) {
	return call.output === "" ? null : (
		<div className={styles.plain} data-selectable="">
			{call.output}
		</div>
	);
}

function count(value: string): number {
	return Number(value.replaceAll(",", ""));
}

/** The Durable tool returns a versioned receipt or file header and the same suffix on list rows. */
function revision(line: string) {
	const [, path, version, bytes] = /^(.*) \(v(\d+), ([\d,]+) bytes\)$/u.exec(line) ?? [];
	return path === undefined || version === undefined || bytes === undefined
		? undefined
		: { path, version: Number(version), bytes: count(bytes) };
}

function NoteRows({ call, search }: { call: ToolCall; search: boolean }) {
	const { t } = useMessages(messages);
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
					<NotePath path={path} />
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
				<NotePath path={row.path} metadata={t("revision", row.version, row.bytes)} />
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

function NoteToolDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	if (call.status !== "done") {
		return <PlainOutput call={call} />;
	}
	const op = argument(call, "op");
	if (op === "search" || op === "list") {
		return <NoteRows call={call} search={op === "search"} />;
	}
	const path = argument(call, "path");
	if (path === undefined) {
		return <PlainOutput call={call} />;
	}
	const header = revision(call.output.split("\n", 1)[0] ?? "");
	const text = argument(call, "content");
	const cleared = op === "write" && text === "";
	const saved = op === "append" ? "appendReceipt" : "saveReceipt";
	const action = op === "read" ? undefined : t(cleared ? "clearReceipt" : saved);
	return (
		<div className={styles.detail} data-selectable="">
			<div className={styles.receipt}>
				{cleared ? <span className={styles.path}>{path}</span> : <NotePath path={path} />}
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

export const notesCard: ToolCard = {
	describe: (call) => noteLabel(call, false),
	running: (call) => noteLabel(call, true),
	description: (call) => argument(call, argument(call, "op") === "search" ? "query" : "path"),
	summary: (n, place) => ({ message: messages.message("uses", n, place), count: n }),
	input: () => null,
	detail: NoteToolDetail,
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
	return {
		used,
		capacity,
		share:
			used !== undefined && capacity !== undefined && capacity > 0
				? used / capacity
				: undefined,
		remaining: values.get("Remaining until rollover"),
		remainingCapacity: values.get("Remaining tokens"),
		sessionTotal: values.get("Cumulative session tokens (not active occupancy)"),
		line: values.get("Rollover line"),
		reserve: values.get("Reserve"),
		disabled: output.includes("Automatic rollover: disabled"),
		providerSummary: /^Provider summary: (auto|prefix|window)$/mu.exec(output)?.[1],
	};
}

function meterTone(share: number) {
	if (share < 0.8) {
		return "neutral";
	}
	return share < 0.95 ? "warning" : "negative";
}

function BudgetToolDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	if (call.status !== "done" || call.output === "") {
		return <PlainOutput call={call} />;
	}
	const {
		share,
		disabled,
		used,
		capacity,
		remaining,
		remainingCapacity,
		sessionTotal,
		line,
		reserve,
		providerSummary,
	} = budget(call.output);
	const tokens = (value: number | undefined) =>
		value === undefined ? t("unknown") : t("tokens", value);
	const metric = (label: string, value: string) => (
		<div>
			<dt className={styles.meta}>{label}</dt>
			<dd>{value}</dd>
		</div>
	);
	return (
		<div className={styles.detail} data-selectable="">
			{share !== undefined && (
				<Meter.Root
					aria-label={t("used")}
					value={Math.min(share, 1) * 100}
					semantic={meterTone(share)}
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
											width={`${Math.min(share, 1) * 100}%`}
											height="100%"
										/>
									)}
								/>
							</Meter.Track>
						</div>
					)}
				/>
			)}
			<dl className={styles.metrics}>
				{!disabled && metric(t("remaining"), tokens(remaining))}
				{!disabled && metric(t("line"), tokens(line))}
				{metric(t("used"), tokens(used))}
				{!disabled && metric(t("reserve"), tokens(reserve))}
				{remainingCapacity !== undefined &&
					metric(t("remainingCapacity"), tokens(remainingCapacity))}
				{metric(t("capacity"), tokens(capacity))}
				{sessionTotal !== undefined && metric(t("sessionTotal"), tokens(sessionTotal))}
				{metric(t("automatic"), t(disabled ? "disabled" : "enabled"))}
				{providerSummary !== undefined && metric(t("providerSummary"), providerSummary)}
			</dl>
		</div>
	);
}

export const budgetCard: ToolCard = {
	summary: (n, place) => ({ message: messages.message("checks", n, place), count: n }),
	describe: () => ({ kind: "agent", verb: messages.message("checked") }),
	running: () => ({ kind: "agent", verb: messages.message("checking") }),
	description(call) {
		const { share, remaining, remainingCapacity, disabled } = budget(call.output);
		if (disabled) {
			return messages.message("off", remainingCapacity ?? null);
		}
		if (remaining !== undefined) {
			return messages.message("headline", remaining, share ?? null);
		}
		return share === undefined ? undefined : messages.message("usage", share);
	},
	input: () => null,
	detail: BudgetToolDetail,
};

export const newContextCard: ToolCard = {
	summary: (n, place) => ({ message: messages.message("starts", n, place), count: n }),
	describe: () => ({ kind: "agent", verb: messages.message("started") }),
	running: () => ({ kind: "agent", verb: messages.message("starting") }),
	input: () => null,
	detail: ({ call }) => {
		const handoff = argument(call, "handoff");
		return handoff !== undefined && call.status !== "error" ? (
			<NoteText text={handoff} />
		) : (
			<PlainOutput call={call} />
		);
	},
};

export const historyCard: ToolCard = {
	summary: (n, place) => ({ message: messages.message("history", n, place), count: n }),
	describe: (call) =>
		argument(call, "op") === "search"
			? { kind: "search", verb: messages.message("searchedHistory") }
			: { kind: "read", verb: messages.message("readHistory") },
	running: (call) =>
		argument(call, "op") === "search"
			? { kind: "search", verb: messages.message("searchingHistory") }
			: { kind: "read", verb: messages.message("readingHistory") },
	description: (call) => argument(call, "query"),
	input: () => null,
};
