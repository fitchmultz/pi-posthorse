import { FileCard, Meter } from "@earendil-works/elanor-react";
import { thingsMessages } from "@earendil-works/pi-roam/v1";
import { HistoryIcon, useMessages, useMessageText } from "@earendil-works/pi-roam/v1/web";
import type {
	CardCall,
	Label,
	NestedCall,
	ToolCall,
	ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import type { ReactNode } from "react";
import {
	DURABLE_RESET_REQUEST_RECEIPT,
	NOTE_RECEIPT,
	isRecord,
	noteDeleteReceipt,
	validateRelativeNotePath,
} from "../src/core-contracts.ts";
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
	if (typeof details === "object" && details !== null && "conversation" in details) {
		const conversation = details["conversation"];
		if (isConversationKey(conversation)) {
			return conversation;
		}
	}
	const subjectConversation = subject?.["conversation"];
	return isConversationKey(subjectConversation) ? subjectConversation : undefined;
}

function noteLabel(call: CardCall, running: boolean): Label {
	const op = argument(call, "op");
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
				// CardCall has no result; the step's description shows the actual receipt.
				argument(call, "content") === ""
					? messages.message(running ? "clearing" : "noteClear")
					: messages.message(running ? "saving" : "saved"),
			);
		case "list":
			return label("read", messages.message(running ? "listing" : "listed"));
		case undefined:
		default:
			return { kind: "tool", verb: messages.message(running ? "usingNotes" : "usedNotes") };
	}
}

function PlainOutput({ call }: { call: ToolCall }) {
	const { t } = useMessages(thingsMessages);
	const failed = call.status === "error" || call.status === "interrupted";
	const output =
		call.output.trim() === ""
			? call.diagnostics
					.filter(
						(each) =>
							(failed || each.severity === "error") && each.message.trim() !== "",
					)
					.map((each) => each.message)
					.join("\n")
			: call.output;
	if (output === "" && !failed) {
		return null;
	}
	return (
		<div className={styles["plain"]} data-selectable="" role={failed ? "alert" : undefined}>
			{output === "" ? t("unknownError") : output}
		</div>
	);
}

function count(value: string): number | undefined {
	const digits = value.replaceAll(",", "");
	const number = Number(digits);
	return digits !== "" && Number.isSafeInteger(number) ? number : undefined;
}

function rolloverStatus(
	output: string,
	hasLine: boolean,
): "disabled" | "unsupported" | "enabled" | "unknown" | undefined {
	const status = /^Automatic rollover: (disabled|unsupported|enabled|unknown)\b/mu.exec(
		output,
	)?.[1];
	if (status === "disabled" || status === "unsupported" || status === "unknown") {
		return status;
	}
	return status === "enabled" || hasLine ? "enabled" : undefined;
}

function providerSummaryMode(output: string): "auto" | "prefix" | "window" | undefined {
	const mode = /^Provider summary: (auto|prefix|window)$/mu.exec(output)?.[1];
	return mode === "auto" || mode === "prefix" || mode === "window" ? mode : undefined;
}

/** The Durable tool returns a versioned receipt or file header and the same suffix on list rows. */
function revision(line: string) {
	const [, path, version, bytes] = /^(.*) \(v(\d+), ([\d,]+) bytes?\)$/u.exec(line) ?? [];
	const parsedVersion = version === undefined ? undefined : count(version);
	const parsedBytes = bytes === undefined ? undefined : count(bytes);
	return path === undefined || parsedVersion === undefined || parsedBytes === undefined
		? undefined
		: { path, version: parsedVersion, bytes: parsedBytes };
}

function NoteRows({ call, search }: { call: ToolCall; search: boolean }) {
	const { t } = useMessages(messages);
	const emptyReceipt = search
		? /^No notes match "[\s\S]*"\.$/u.test(call.output)
		: call.output === "No notes.";
	if (emptyReceipt || call.output.trim() === "") {
		return <span className={styles["meta"]}>{t(search ? "noMatches" : "noNotes")}</span>;
	}
	const conversation = noteConversation(call);
	const lines = call.output.split("\n");
	const seenKeys = new Map<string, number>();
	const nextKey = (base: string): string => {
		const occurrence = seenKeys.get(base) ?? 0;
		seenKeys.set(base, occurrence + 1);
		return `${occurrence}:${base}`;
	};
	const rows = lines.map((line) => {
		if (!line.startsWith("- ")) {
			return search && line.includes(" [remote/archive") ? (
				<li key={nextKey(`archive:${line}`)} className={styles["plain"]}>
					{line}
				</li>
			) : null;
		}
		const plain = () => (
			<li key={nextKey(`plain:${line}`)} className={styles["plain"]}>
				{line.slice(2)}
			</li>
		);
		if (search) {
			const [, path, excerpt] = /^- (.+) \(v\d+\): (.*)$/u.exec(line) ?? [];
			// The plain-text receipt does not distinguish another separator in the path
			// from one in the excerpt. Preserve the row without guessing its destination.
			if (
				path === undefined ||
				!validateRelativeNotePath(path).ok ||
				/ \(v\d+\): /u.test(path)
			) {
				return plain();
			}
			return (
				<li key={nextKey(`search:${path}:${excerpt ?? ""}`)}>
					<NotePath path={path} conversation={conversation} />
					<div className={styles["excerpt"]}>{excerpt}</div>
				</li>
			);
		}
		const row = revision(line.slice(2));
		if (!row || !validateRelativeNotePath(row.path).ok) {
			return plain();
		}
		return (
			<li key={nextKey(`list:${row.path}:${row.version}:${row.bytes}`)}>
				<NotePath
					path={row.path}
					conversation={conversation}
					metadata={t("revision", row.version, row.bytes)}
				/>
			</li>
		);
	});
	if (!rows.some(Boolean)) {
		return <PlainOutput call={call} />;
	}
	return (
		<div data-selectable="">
			<ul className={styles["rows"]}>{rows}</ul>
			{lines
				.filter((line) => /^\[(?:Remote archive|More archive)/u.test(line))
				.map((line) => (
					<div key={line} className={styles["meta"]}>
						{line}
					</div>
				))}
			{lines.some((line) =>
				line.startsWith(search ? "[More matches available." : "[Showing "),
			) && <span className={styles["meta"]}>{t("more")}</span>}
		</div>
	);
}

function readPage(body: string, details: ToolCall["details"]) {
	if (!isRecord(details) || !isRecord(details["page"])) {
		return;
	}
	const { offset, end, total } = details["page"];
	if (
		typeof offset !== "number" ||
		typeof end !== "number" ||
		typeof total !== "number" ||
		!Number.isSafeInteger(offset) ||
		!Number.isSafeInteger(end) ||
		!Number.isSafeInteger(total) ||
		offset < 0 ||
		end < offset ||
		total < end ||
		body.length < end - offset
	) {
		return;
	}
	return { text: body.slice(0, end - offset), start: offset + 1, end, total };
}

function NoteReadPage({ call, path }: { call: ToolCall; path: string }) {
	const { t } = useMessages(messages);
	const newline = call.output.indexOf("\n");
	const body = newline < 0 ? "" : call.output.slice(newline + 1);
	const page = readPage(body, call.details);
	const text = page?.text ?? body;
	let caption: string | undefined;
	if (page !== undefined && text !== "" && (page.start > 1 || page.end < page.total)) {
		caption = t("pageRange", page.start, page.end, page.total);
	} else if (page === undefined && text !== "") {
		const offset = call.args.kind === "object" ? call.args.value["offset"] : undefined;
		const legacyContinuation =
			/(?:^|\n)\[Showing chars [\d,]+-[\d,]+ of [\d,]+\. Pass offset=\d+ to continue\.\]$/u;
		if (isTailOffset(offset, text.length) && !legacyContinuation.test(body)) {
			caption = t("tail", offset + 1, offset + text.length);
		}
	}
	return (
		<>
			<NoteText text={text} path={path} />
			{caption !== undefined && <footer className={styles["meta"]}>{caption}</footer>}
		</>
	);
}

function isTailOffset(offset: unknown, length: number): offset is number {
	return (
		typeof offset === "number" &&
		Number.isSafeInteger(offset) &&
		offset > 0 &&
		Number.isSafeInteger(offset + length)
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
	const op = argument(call, "op");
	const label = opWord(op);
	const path = argument(call, "path");
	const query = argument(call, "query");
	const content = argument(call, "content");
	return (
		<>
			{label !== null && <div className={styles["meta"]}>{t(label)}</div>}
			{query !== undefined && <div className={styles["meta"]}>{t("queryInput", query)}</div>}
			{path !== undefined && (
				<div className={styles["receipt"]}>
					<NotePath
						path={path}
						conversation={noteConversation(call)}
						link={
							!archiveSelector(call) &&
							op !== "list" &&
							(op !== "write" || content !== "")
						}
					/>
				</div>
			)}
			{content !== undefined && content !== "" && <NoteText text={content} path={path} />}
		</>
	);
}

function CutNoteDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	return (
		<div className={styles["detail"]} data-selectable="">
			<ScriptNoteInputs call={call} />
			<p className={styles["meta"]} role="status">
				{t("cutArguments")}
			</p>
			{call.status === "done" && call.output === "" && (
				<p className={styles["meta"]} role="status">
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
		<div className={styles["detail"]} data-selectable="">
			<ScriptNoteInputs call={call} />
			<p className={styles["meta"]} role="status">
				{t("resultNotKept")}
			</p>
		</div>
	);
}

function noteClearOutcome(output: string, path: string) {
	if (output === noteDeleteReceipt(path, true)) {
		return "clearReceipt";
	}
	return output === noteDeleteReceipt(path, false) ? "notPresentReceipt" : undefined;
}

function SavedNoteDetail({ call, op }: { call: ToolCall; op: "read" | "write" | "append" }) {
	const { t } = useMessages(messages);
	const path = argument(call, "path");
	if (path === undefined || (op === "read" && !call.output.startsWith(NOTE_RECEIPT.file))) {
		return <PlainOutput call={call} />;
	}
	const header = revision(call.output.split("\n", 1)[0] ?? "");
	const text = argument(call, "content");
	const cleared = op === "write" && text === "";
	let action: string | undefined;
	if (cleared) {
		const receipt = noteClearOutcome(call.output, path);
		if (receipt === undefined) {
			return <PlainOutput call={call} />;
		}
		action = t(receipt);
	} else if (op !== "read") {
		action = t(op === "append" ? "appendReceipt" : "saveReceipt");
	}
	return (
		<div className={styles["detail"]} data-selectable="">
			<div className={styles["receipt"]}>
				<NotePath path={path} conversation={noteConversation(call)} link={!cleared} />
				<span className={styles["meta"]}>
					{[action, header && t("revision", header.version, header.bytes)]
						.filter(Boolean)
						.join(" · ")}
				</span>
			</div>
			{op === "read" ? (
				<NoteReadPage call={call} path={path} />
			) : (
				text !== undefined && !cleared && <NoteText text={text} path={path} />
			)}
		</div>
	);
}

function archiveSelector(call: CardCall): boolean {
	const scope = argument(call, "scope");
	return scope !== undefined && scope !== "" && scope !== "local";
}

function NoteToolDetail({ call }: { call: ToolCall }) {
	if (call.args.kind === "cut") {
		return <CutNoteDetail call={call} />;
	}
	if (call.status !== "done") {
		return <PlainOutput call={call} />;
	}
	const op = argument(call, "op");
	if (op !== "search" && op !== "list" && op !== "read" && op !== "write" && op !== "append") {
		return <PlainOutput call={call} />;
	}
	if (call.output === "") {
		return <EmptyNoteDetail call={call} />;
	}
	if (archiveSelector(call)) {
		return <PlainOutput call={call} />;
	}
	if (op === "search" || op === "list") {
		return <NoteRows call={call} search={op === "search"} />;
	}
	return <SavedNoteDetail call={call} op={op} />;
}

const noteClearSummary: NonNullable<ToolCard["description"]> = (call) => {
	if (
		call.status !== "done" ||
		argument(call, "op") !== "write" ||
		argument(call, "content") !== ""
	) {
		return;
	}
	const path = argument(call, "path");
	const receipt = path === undefined ? undefined : noteClearOutcome(call.output, path);
	return receipt === undefined ? undefined : messages.message(receipt);
};

export const notesCard = {
	describe: (call) => noteLabel(call, false),
	running: (call) => noteLabel(call, true),
	description: noteClearSummary,
	// Fitch Roam uses resultSummary in collapsed titles. Official Roam uses description in Steps.
	resultSummary: noteClearSummary,
	summary: (n, place) => ({ message: messages.message("uses", n, place), count: n }),
	input: () => null,
	detail: NoteToolDetail,
	// Roam only reuses `detail` for whole arguments. A script's subject survives a cut.
	callDetail: ({ call }) => (
		<NoteToolDetail
			call={{ ...call, output: call.error ?? call.output ?? "", images: [], diagnostics: [] }}
		/>
	),
} satisfies ToolCard & { readonly resultSummary: typeof noteClearSummary };

function NewContextDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	if (call.status !== "done" || call.args.kind !== "object") {
		return <PlainOutput call={call} />;
	}
	const handoff = argument(call, "handoff")?.trim() ?? "";
	const card = (
		<FileCard.Root data-selectable="">
			<FileCard.Icon>
				<HistoryIcon />
			</FileCard.Icon>
			<FileCard.Title>{t("handoffHeading")}</FileCard.Title>
			{handoff !== "" ? (
				<FileCard.Media showMoreLabel={t("showMore")} showLessLabel={t("showLess")}>
					<div className={styles["plain"]}>{handoff}</div>
				</FileCard.Media>
			) : (
				<FileCard.Description>{t("noHandoff")}</FileCard.Description>
			)}
		</FileCard.Root>
	);
	if (call.output !== DURABLE_RESET_REQUEST_RECEIPT) {
		return card;
	}
	return (
		<div className={styles["detail"]} data-selectable="">
			{card}
			<p className={styles["meta"]}>{t("newContextCommitNote")}</p>
		</div>
	);
}

export const newContextCard: ToolCard = {
	describe: () => ({ kind: "agent", verb: messages.message("requestedContext") }),
	running: () => ({ kind: "agent", verb: messages.message("requestingContext") }),
	summary: (n, place) => ({ message: messages.message("contextRequests", n, place), count: n }),
	input: () => null,
	detail: NewContextDetail,
};

function historyOp(call: CardCall): string | undefined {
	return argument(call, "op") ?? argument(call, "operation");
}

function historyLabel(call: CardCall, running: boolean): Label {
	switch (historyOp(call)) {
		case "search": {
			const query = argument(call, "query")?.trim() ?? "";
			return {
				kind: "search",
				verb: messages.message(running ? "searchingHistory" : "searchedHistory", query),
				...(query === "" ? {} : { object: query }),
			};
		}
		case "read": {
			const id = argument(call, "id")?.trim().replace(/^#/u, "") ?? "";
			const object = id === "" ? "" : `#${id}`;
			return {
				kind: "read",
				verb: messages.message(running ? "readingHistory" : "readHistory", object),
				...(object === "" ? {} : { object }),
			};
		}
		case undefined:
		default:
			return {
				kind: "tool",
				verb: messages.message(running ? "usingHistory" : "usedHistory"),
			};
	}
}

function historySearchPage(output: string) {
	if (/^No history entries match "[\s\S]*"\.$/u.test(output)) {
		return { hits: [] };
	}
	const total = /^No matches at offset [\d,]+ \(([\d,]+) total\)\.$/u.exec(output)?.[1];
	if (total !== undefined) {
		const parsed = count(total);
		return parsed === undefined ? undefined : { hits: [], total: parsed };
	}
	const lines = output.split("\n");
	const nextOffset = /^\[More matches available\. Pass offset=(\d+) to continue\.\]$/u.exec(
		lines.at(-1) ?? "",
	)?.[1];
	if (nextOffset !== undefined) {
		lines.pop();
	}
	const hits = [];
	for (const line of lines) {
		const [, id, role, excerpt] = /^- (#\d+) \[([^\n]+?)\]: ([^\n]*)$/u.exec(line) ?? [];
		if (id === undefined || role === undefined || excerpt === undefined) {
			return;
		}
		hits.push({ id, role, excerpt });
	}
	return hits.length === 0 ? undefined : { hits, nextOffset };
}

function historyEntry(call: ToolCall) {
	const header = /^Entry (#\d+) \[([^\n]+)\](?:\n|$)/u.exec(call.output);
	const id = header?.[1];
	const role = header?.[2];
	if (header === null || id === undefined || role === undefined) {
		return;
	}
	const body = call.output.slice(header[0].length);
	const page = readPage(body, call.details);
	return { id, role, text: page?.text ?? body, page };
}

function HistoryFileCard({ title, children }: { title: string; children: ReactNode }) {
	const { t } = useMessages(messages);
	return (
		<FileCard.Root defaultExpanded data-selectable="">
			<FileCard.Icon>
				<HistoryIcon />
			</FileCard.Icon>
			<FileCard.Title>{title}</FileCard.Title>
			<FileCard.Media showMoreLabel={t("showMore")} showLessLabel={t("showLess")}>
				<div className={styles["detail"]}>{children}</div>
			</FileCard.Media>
		</FileCard.Root>
	);
}

function HistorySearchDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	const page = historySearchPage(call.output);
	if (page === undefined) {
		return <PlainOutput call={call} />;
	}
	return (
		<HistoryFileCard title={t("historyResults")}>
			{page.hits.length === 0 ? (
				<p className={styles["meta"]}>
					{page.total === undefined
						? t("noHistoryMatches")
						: t("noHistoryMatchesOnPage", page.total)}
				</p>
			) : (
				<ul className={styles["rows"]}>
					{page.hits.map(({ id, role, excerpt }) => (
						<li key={id}>
							<div className={styles["receipt"]}>
								<span className={styles["path"]}>{id}</span>
								<span className={styles["meta"]}>{t("historyRole", role)}</span>
							</div>
							<div className={styles["excerpt"]}>{excerpt}</div>
						</li>
					))}
				</ul>
			)}
			{page.nextOffset !== undefined && (
				<footer className={styles["meta"]}>
					{t("moreHistoryMatches", page.nextOffset)}
				</footer>
			)}
		</HistoryFileCard>
	);
}

function HistoryReadDetail({ call }: { call: ToolCall }) {
	const { t } = useMessages(messages);
	const entry = historyEntry(call);
	if (entry === undefined) {
		return <PlainOutput call={call} />;
	}
	const { id, role, text, page } = entry;
	return (
		<HistoryFileCard title={t("historyEntryTitle", id, t("historyRole", role))}>
			{text === "" ? (
				<p className={styles["meta"]}>{t("emptyHistoryEntry")}</p>
			) : (
				<div className={styles["plain"]}>{text}</div>
			)}
			{page !== undefined && text !== "" && (page.start > 1 || page.end < page.total) && (
				<footer className={styles["meta"]}>
					{t("pageRange", page.start, page.end, page.total)}
				</footer>
			)}
		</HistoryFileCard>
	);
}

function HistoryDetail({ call }: { call: ToolCall }) {
	if (call.status === "done") {
		const op = historyOp(call);
		if (op === "search") {
			return <HistorySearchDetail call={call} />;
		}
		if (op === "read") {
			return <HistoryReadDetail call={call} />;
		}
	}
	return <PlainOutput call={call} />;
}

function HistoryCallDetail({ call }: { call: NestedCall }) {
	const { t } = useMessages(messages);
	const text = useMessageText();
	const output = call.error ?? call.output ?? "";
	const cut = call.args.kind === "cut";
	const resultNotKept = call.status === "done" && output === "";
	const detail = <HistoryDetail call={{ ...call, output, images: [], diagnostics: [] }} />;
	if (!cut && !resultNotKept) {
		return detail;
	}
	return (
		<div className={styles["detail"]} data-selectable="">
			<p className={styles["meta"]}>
				{text(historyLabel(call, call.status === "running").verb)}
			</p>
			{cut && (
				<p className={styles["meta"]} role="status">
					{t("cutArguments")}
				</p>
			)}
			{resultNotKept ? (
				<p className={styles["meta"]} role="status">
					{t("resultNotKept")}
				</p>
			) : (
				detail
			)}
		</div>
	);
}

export const historyCard: ToolCard = {
	describe: (call) => historyLabel(call, false),
	running: (call) => historyLabel(call, true),
	summary: (n, place) => ({ message: messages.message("historyChecks", n, place), count: n }),
	description(call) {
		if (call.status !== "done") {
			return;
		}
		const op = historyOp(call);
		if (op === "search") {
			const page = historySearchPage(call.output);
			return page === undefined
				? undefined
				: messages.message("historyMatches", page.hits.length);
		}
		const page = op === "read" ? historyEntry(call)?.page : undefined;
		return page !== undefined && page.text !== "" && (page.start > 1 || page.end < page.total)
			? messages.message("pageRange", page.start, page.end, page.total)
			: undefined;
	},
	input: () => null,
	detail: HistoryDetail,
	callDetail: HistoryCallDetail,
};

function parseBudgetValues(output: string): Map<string, number> {
	const values = new Map<string, number>();
	for (const line of output.split("\n")) {
		const [, label, value] = /^([^:]+): ([\d,]+)(?: tokens?)?$/u.exec(line) ?? [];
		const parsed = value === undefined ? undefined : count(value);
		if (label !== undefined && parsed !== undefined) {
			values.set(label, parsed);
		}
	}
	return values;
}

function budget(output: string) {
	const values = parseBudgetValues(output);
	const used = values.get("Active context usage");
	const capacity = values.get("Context capacity");
	const line = values.get("Rollover line");
	const status = rolloverStatus(output, line !== undefined);
	const automatic = status ?? "unknown";
	const providerSummary = providerSummaryMode(output);
	const remainingCapacity = values.get("Remaining tokens");
	const remainingUntilRollover = values.get("Remaining until rollover");
	const reserve = values.get("Reserve");
	const usableBudget = line === undefined ? undefined : Math.max(0, line - 1);
	const share = shareOf(used, capacity);
	const enabled = automatic === "enabled";
	let usableShare: number | undefined;
	if (enabled && used !== undefined) {
		usableShare = usableBudget === 0 ? Number(used > 0) : shareOf(used, usableBudget);
	}
	const remainingBudget =
		enabled && used !== undefined && usableBudget !== undefined
			? Math.max(0, usableBudget - used)
			: undefined;
	return {
		used,
		capacity,
		usableBudget,
		remainingBudget,
		remainingUntilRollover: enabled ? remainingUntilRollover : undefined,
		reserve,
		share,
		usableShare,
		progress: usableShare ?? share,
		remainingCapacity,
		automatic,
		providerSummary,
		recognized: [used, status, providerSummary].some((value) => value !== undefined),
	} as const;
}

function shareOf(used: number | undefined, total: number | undefined): number | undefined {
	return used !== undefined && total !== undefined && total > 0
		? Math.min(used / total, 1)
		: undefined;
}

function meterTone(share: number): "neutral" | "warning" | "negative" {
	if (share < 0.8) {
		return "neutral";
	}
	return share < 1 ? "warning" : "negative";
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
	const { progress } = parsed;
	if (progress === undefined) {
		return null;
	}
	return (
		<Meter.Root
			aria-label={
				parsed.usableShare === undefined ? t("usage", progress) : t("usableUsage", progress)
			}
			value={progress * 100}
			semantic={meterTone(progress)}
			render={(props) => (
				<div {...props}>
					{/* Supply the track directly: Base UI adds an inline-styled spacer by default. */}
					<Meter.Track>
						{/* Base UI normally adds an inline width. SVG takes it as a presentation attribute. */}
						<Meter.Indicator
							render={({ className }) => (
								<svg
									aria-hidden="true"
									className={[className, styles["fill"]].join(" ")}
									width={`${progress * 100}%`}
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

function budgetRows(
	parsed: ParsedBudget,
	t: ReturnType<typeof messages.in>,
): readonly (readonly [string, string])[] {
	const tokens = (value: number | undefined) =>
		value === undefined ? t("unknown") : t("tokens", value);
	const rows: [string, string][] = [];
	if (parsed.automatic === "enabled" && parsed.usableBudget !== undefined) {
		rows.push([t("usableBudget"), tokens(parsed.usableBudget)]);
	}
	rows.push([t("used"), tokens(parsed.used)]);
	for (const [key, value] of [
		["remainingBudget", parsed.remainingBudget],
		["remainingUntilRollover", parsed.remainingUntilRollover],
		["contextWindow", parsed.capacity],
		["remainingInWindow", parsed.remainingCapacity],
		["replyReserve", parsed.reserve],
	] as const) {
		if (value !== undefined) {
			rows.push([t(key), tokens(value)]);
		}
	}
	if (parsed.providerSummary !== undefined) {
		rows.push([
			t("providerSummary"),
			providerSummaryLabel(
				parsed.providerSummary,
				t("providerSummaryAuto"),
				t("providerSummaryPrefix"),
				t("providerSummaryWindow"),
			),
		]);
	}
	rows.push([t("automatic"), t(parsed.automatic)]);
	return rows;
}

function BudgetMetrics({ parsed }: { parsed: ParsedBudget }) {
	const { t } = useMessages(messages);
	return (
		<dl className={styles["metrics"]}>
			{budgetRows(parsed, t).map(([label, value]) => (
				<div key={label}>
					<dt className={styles["meta"]}>{label}</dt>
					<dd>{value}</dd>
				</div>
			))}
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
			<div className={styles["detail"]} data-selectable="">
				<p className={styles["meta"]} role="status">
					{t("resultNotKept")}
				</p>
			</div>
		);
	}
	const parsed = budget(call.output);
	if (!parsed.recognized) {
		return <PlainOutput call={call} />;
	}
	return (
		<div className={styles["detail"]} data-selectable="">
			<BudgetMeter parsed={parsed} />
			<BudgetMetrics parsed={parsed} />
			{parsed.automatic === "unsupported" && (
				<p className={styles["meta"]}>{t("unsupportedBudgetNote")}</p>
			)}
		</div>
	);
}

export const budgetCard: ToolCard = {
	summary: (n, place) => ({ message: messages.message("checks", n, place), count: n }),
	describe: () => ({ kind: "agent", verb: messages.message("checked") }),
	running: () => ({ kind: "agent", verb: messages.message("checking") }),
	description(call) {
		if (call.status !== "done") {
			return;
		}
		const { share, usableShare, remainingCapacity, automatic } = budget(call.output);
		if (automatic === "disabled") {
			return messages.message("off", remainingCapacity ?? null);
		}
		if (automatic === "unsupported") {
			return messages.message("unsupportedSummary", remainingCapacity ?? null);
		}
		if (usableShare !== undefined) {
			return messages.message("usableUsage", usableShare);
		}
		return share === undefined ? undefined : messages.message("usage", share);
	},
	input: () => null,
	detail: BudgetToolDetail,
};
