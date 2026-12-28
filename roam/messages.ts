import { formatNumber } from "@earendil-works/pi-roam/v1";
import { posthorse } from "./plugin.ts";

export const messages = posthorse.messages({
	en: {
		notes: "Notes",
		checkpoint: "Task-note reminder",
		checkpointDetail:
			"Update the task’s current-state note if it is stale, or write one if the task has none, then continue with the next step in this run.",
		noNotes: "No task notes yet",
		noMatches: "No matching notes",
		more: "More results available",
		partial: (start: string, end: string, total: string) =>
			`Partial read: characters ${start}–${end} of ${total}.`,
		tail: (start: number, end: number) =>
			`Partial read: characters ${formatNumber(start)}–${formatNumber(end)}.`,
		loading: "Loading notes…",
		unavailable: "Notes aren’t available",
		unavailableWhy: (why: string) => `Notes aren’t available: ${why}`,
		closing: "Notes are unavailable while this session is closing",
		missing: "This note is no longer available",
		notesFailed: (error: string) => `Notes couldn’t load: ${error}`,
		noteFailed: (error: string) => `This note couldn’t load: ${error}`,
		open: (path: string) => `Open ${path} in Notes`,
		back: "Back to notes",
		copy: "Copy note",
		copied: "Copied",
		copyFailed: "Couldn’t copy note",
		listing: "Listing task notes",
		listed: "Listed task notes",
		reading: "Reading task note",
		read: "Read task note",
		searching: "Searching task notes",
		searched: "Searched task notes",
		saving: "Saving task note",
		saved: "Saved task note",
		clearing: "Clearing task note",
		cleared: "Cleared task note",
		appending: "Appending to task note",
		appended: "Appended to task note",
		usingNotes: "Working with task notes",
		usedNotes: "Worked with task notes",
		cutArguments: "Arguments were truncated.",
		resultNotKept: "Result isn’t kept for script calls",
		opList: "List",
		opRead: "Read",
		opSearch: "Search",
		opWrite: "Write",
		opAppend: "Append",
		queryInput: (query: string) => `Query: ${query}`,
		uses: (count: number, place: "first" | "later") =>
			`${place === "first" ? "Used" : "used"} task notes${count === 1 ? "" : ` ${formatNumber(count)} times`}`,
		saveReceipt: "Saved",
		clearReceipt: "Cleared",
		appendReceipt: "Appended",
		revision: (version: number, bytes: number) =>
			`v${formatNumber(version)} · ${formatNumber(bytes)} ${bytes === 1 ? "byte" : "bytes"}`,
		checking: "Checking context budget",
		checked: "Checked context budget",
		checks: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Checked" : "checked"} context budget${n === 1 ? "" : ` ${formatNumber(n)} times`}`,
		remaining: "Until rollover",
		line: "Rolls over at",
		effectiveBudget: "Effective budget",
		used: "Used",
		reserve: "Reply reserve",
		capacity: "Context window",
		remainingCapacity: "Before context limit",
		sessionTotal: "Cumulative session tokens (not active context)",
		automatic: "Automatic rollover",
		providerSummary: "Provider summary",
		providerSummaryAuto: "Chosen by the model",
		providerSummaryPrefix: "Retained reply prefix",
		providerSummaryWindow: "Whole context window",
		enabled: "Enabled",
		disabled: "Disabled",
		unknown: "Unknown",
		off: (remaining: number | null) =>
			remaining === null
				? "Automatic rollover disabled"
				: `${formatNumber(remaining)} ${remaining === 1 ? "token" : "tokens"} remaining · Automatic rollover disabled`,
		usage: (share: number) =>
			`${formatNumber(share, { style: "percent" })} of context window used`,
		headline: (tokens: number, share: number | null) =>
			`≈${formatNumber(tokens)} ${tokens === 1 ? "token" : "tokens"} until rollover${share === null ? "" : ` · ${formatNumber(share, { style: "percent" })} used`}`,
		usedTokens: (count: number) =>
			`${formatNumber(count)} ${count === 1 ? "token" : "tokens"} used`,
		tokens: (count: number) => `${formatNumber(count)} ${count === 1 ? "token" : "tokens"}`,
	},
});
