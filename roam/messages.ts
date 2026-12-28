import { formatNumber } from "@earendil-works/pi-roam/v1";
import { posthorse } from "./plugin.ts";

export const messages = posthorse.messages({
	en: {
		notes: "Notes",
		checkpoint: "Checkpoint reminder",
		checkpointDetail:
			"Context reached the pre-rollover checkpoint. Agents with task notes are reminded to refresh them before continuing.",
		noNotes: "No task notes yet",
		noMatches: "No matching notes",
		more: "More results available",
		partial: (start: string, end: string, total: string) =>
			`Partial read: characters ${start}–${end} of ${total}.`,
		tail: (start: number, end: number) =>
			`Partial read: characters ${formatNumber(start)}–${formatNumber(end)}.`,
		loading: "Loading notes…",
		unavailable: "Notes aren’t available",
		missing: "This note is no longer available",
		open: (path: string) => `Open ${path} in Notes`,
		back: "Back to notes",
		copy: "Copy note",
		copied: "Copied",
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
		remaining: "Remaining to rollover",
		line: "Rollover line",
		used: "Used",
		reserve: "Reserve",
		capacity: "Model capacity",
		remainingCapacity: "Remaining capacity",
		sessionTotal: "Session total",
		automatic: "Automatic rollover",
		providerSummary: "Provider summary",
		enabled: "Enabled",
		disabled: "Disabled",
		unknown: "Unknown",
		off: (remaining: number | null) =>
			remaining === null
				? "Automatic rollover disabled"
				: `${formatNumber(remaining)} ${remaining === 1 ? "token" : "tokens"} remaining · Automatic rollover disabled`,
		usage: (share: number) => `${formatNumber(share, { style: "percent" })} used`,
		headline: (tokens: number, share: number | null) =>
			`≈${formatNumber(tokens)} ${tokens === 1 ? "token" : "tokens"} to rollover${share === null ? "" : ` · ${formatNumber(share, { style: "percent" })} used`}`,
		tokens: (count: number) => `${formatNumber(count)} ${count === 1 ? "token" : "tokens"}`,
		starting: "Starting fresh context",
		started: "Started fresh context",
		starts: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Started" : "started"} ${n === 1 ? "fresh context" : `${formatNumber(n)} fresh contexts`}`,
		history: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Checked" : "checked"} conversation history${n === 1 ? "" : ` ${formatNumber(n)} times`}`,
		searchingHistory: "Searching conversation history",
		searchedHistory: "Searched conversation history",
		readingHistory: "Reading conversation history",
		readHistory: "Read conversation history",
	},
});
