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
		usableBudget: "Usable budget",
		used: "Used",
		remainingBudget: "Remaining budget",
		automatic: "Automatic rollover",
		providerSummary: "Provider summary",
		providerSummaryOff: "Off",
		providerSummaryAuto: "Chosen by the model",
		providerSummaryPrefix: "Retained reply prefix",
		providerSummaryWindow: "Whole context window",
		enabled: "Enabled",
		disabled: "Disabled",
		unsupported: "Unsupported",
		unknown: "Unknown",
		off: (remaining: number | null) =>
			remaining === null
				? "Automatic rollover disabled"
				: `${formatNumber(remaining)} ${remaining === 1 ? "token" : "tokens"} remaining · Automatic rollover disabled`,
		unsupportedSummary: (remaining: number | null) =>
			remaining === null
				? "Automatic rollover unsupported"
				: `${formatNumber(remaining)} ${remaining === 1 ? "token" : "tokens"} remaining · Automatic rollover unsupported`,
		usage: (share: number) =>
			`${formatNumber(share, { style: "percent" })} of context window used`,
		usableUsage: (share: number) =>
			`${formatNumber(share, { style: "percent" })} of usable budget used`,
		tokens: (count: number) => `${formatNumber(count)} ${count === 1 ? "token" : "tokens"}`,
		kindTitle: "Posthorse settings",
		tickRead: "Read",
		tickEdit: "Edit",
		settingsHelp:
			"These settings apply to sessions in this workspace and its subfolders. A closer workspace’s settings take precedence. Blank fields fall back to posthorse.json and then host defaults.",
		settingsHelpWithFile:
			"These settings apply to sessions in this workspace and its subfolders. A closer workspace’s settings take precedence. Blank fields use the active posthorse.json fallbacks shown below, then host defaults.",
		groupRollover: "Rollover",
		groupBudgets: "Token budgets",
		groupReminders: "Task-note reminders",
		enabledDescription:
			"Turns automatic rollover and task-note reminders on or off. Manual compaction is unchanged.",
		providerSummaryDescription:
			"Optional summary requested on rollover on hosts that support provider summaries. Hosts without support ignore it.",
		providerSummaryUnsupportedDescription:
			"Not supported on this host. Values saved here take effect on hosts with provider-summary support.",
		providerSummaryAutoUnsupported: "Chosen by the model (unsupported on this host)",
		defaultOption: "Default",
		defaultHostOption: "Default (Host default)",
		defaultUnsupportedOption: "Default (Not supported on this host)",
		defaultHostValueOption: (value: string) => `Default (Host default: ${value})`,
		defaultFileOption: (value: string) => `Default (posthorse.json: ${value})`,
		reserveTokens: "Reply reserve (tokens)",
		reserveTokensDescription:
			"Room kept free for the reply. Usable budget is the context window minus this reserve.",
		keepRecentTokens: "Retained tail (tokens)",
		keepRecentTokensDescription: "Recent context kept verbatim after rollover.",
		backgroundTokens: "Background compaction lead (tokens)",
		backgroundTokensDescription:
			"Starts background compaction this many tokens before rollover. Use 0 to disable.",
		softReminderThreshold: "Reminder threshold",
		softReminderThresholdDescription:
			"Fraction of the usable budget where the task-note reminder fires (between 0 and 1).",
		softReminderBandMaxTokens: "Reminder band cap (tokens)",
		softReminderBandMaxTokensDescription:
			"Maximum width of the reminder band before rollover. Requires reminder band fraction.",
		softReminderBandFraction: "Reminder band fraction",
		softReminderBandFractionDescription:
			"Share of the usable budget for the reminder band (greater than 0, up to 1). Requires reminder band cap.",
		incompleteBandNote:
			"Set both reminder band cap and reminder band fraction to activate a reminder band.",
		remindersUnsupportedNote:
			"This host ignores task-note reminder settings. Values saved here take effect on hosts with soft-reminder support.",
		hostDefault: "Host default",
		hostDefaultTokens: (count: number) => `Host default (${formatNumber(count)})`,
		hostDefaultFraction: (value: number) =>
			`Host default (${formatNumber(value, { maximumFractionDigits: 10 })})`,
		fromFileTokens: (count: number) => `posthorse.json: ${formatNumber(count)}`,
		fromFileFraction: (value: number) =>
			`posthorse.json: ${formatNumber(value, { maximumFractionDigits: 10 })}`,
		fraction: (value: number) => formatNumber(value, { maximumFractionDigits: 10 }),
		unset: "Unset",
		notSupportedOnHost: "Not supported on this host",
		save: "Save",
		resetAll: "Reset all overrides to defaults",
		invalidNonNegativeInt: "Enter a whole number 0 or greater, or leave blank for default.",
		invalidPositiveInt: "Enter a whole number 1 or greater, or leave blank for default.",
		invalidThreshold:
			"Enter a number greater than 0 and less than 1, or leave blank for default.",
		invalidBandFraction:
			"Enter a number greater than 0 and up to 1, or leave blank for default.",
	},
	de: {
		notes: "Notizen",
		checkpoint: "Hinweis zur Aufgabennotiz",
		checkpointDetail:
			"Aktualisiere die Statusnotiz der Aufgabe, wenn sie veraltet ist, oder lege eine an, falls noch keine besteht, und fahre dann im selben Lauf mit dem nächsten Schritt fort.",
		noNotes: "Noch keine Aufgabennotizen",
		noMatches: "Keine passenden Notizen",
		more: "Weitere Ergebnisse verfügbar",
		partial: (start: string, end: string, total: string) =>
			`Teilweise gelesen: Zeichen ${start}–${end} von ${total}.`,
		tail: (start: number, end: number) =>
			`Teilweise gelesen: Zeichen ${formatNumber(start)}–${formatNumber(end)}.`,
		loading: "Notizen werden geladen…",
		unavailable: "Notizen sind nicht verfügbar",
		unavailableWhy: (why: string) => `Notizen sind nicht verfügbar: ${why}`,
		closing: "Notizen sind nicht verfügbar, während diese Sitzung geschlossen wird",
		missing: "Diese Notiz ist nicht mehr verfügbar",
		notesFailed: (error: string) => `Notizen konnten nicht geladen werden: ${error}`,
		noteFailed: (error: string) => `Diese Notiz konnte nicht geladen werden: ${error}`,
		open: (path: string) => `${path} in Notizen öffnen`,
		back: "Zurück zu den Notizen",
		copy: "Notiz kopieren",
		copied: "Kopiert",
		copyFailed: "Notiz konnte nicht kopiert werden",
		listing: "Aufgabennotizen werden aufgelistet",
		listed: "Aufgabennotizen aufgelistet",
		reading: "Aufgabennotiz wird gelesen",
		read: "Aufgabennotiz gelesen",
		searching: "Aufgabennotizen werden durchsucht",
		searched: "Aufgabennotizen durchsucht",
		saving: "Aufgabennotiz wird gespeichert",
		saved: "Aufgabennotiz gespeichert",
		clearing: "Aufgabennotiz wird geleert",
		cleared: "Aufgabennotiz geleert",
		appending: "An Aufgabennotiz wird angehängt",
		appended: "An Aufgabennotiz angehängt",
		usingNotes: "Arbeitet mit Aufgabennotizen",
		usedNotes: "Mit Aufgabennotizen gearbeitet",
		cutArguments: "Argumente wurden gekürzt.",
		resultNotKept: "Ergebnis wird für Skriptaufrufe nicht gespeichert",
		opList: "Auflisten",
		opRead: "Lesen",
		opSearch: "Suchen",
		opWrite: "Schreiben",
		opAppend: "Anhängen",
		queryInput: (query: string) => `Suche: ${query}`,
		uses: (count: number, place: "first" | "later") =>
			`${place === "first" ? "Aufgabennotizen" : "aufgabennotizen"} ${count === 1 ? "verwendet" : `${formatNumber(count)}-mal verwendet`}`,
		saveReceipt: "Gespeichert",
		clearReceipt: "Geleert",
		appendReceipt: "Angehängt",
		revision: (version: number, bytes: number) =>
			`v${formatNumber(version)} · ${formatNumber(bytes)} ${bytes === 1 ? "Byte" : "Bytes"}`,
		checking: "Kontextbudget wird geprüft",
		checked: "Kontextbudget geprüft",
		checks: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Kontextbudget" : "kontextbudget"} ${n === 1 ? "geprüft" : `${formatNumber(n)}-mal geprüft`}`,
		usableBudget: "Nutzbares Budget",
		used: "Verwendet",
		remainingBudget: "Verbleibendes Budget",
		automatic: "Automatischer Wechsel",
		providerSummary: "Anbieter-Zusammenfassung",
		providerSummaryOff: "Aus",
		providerSummaryAuto: "Vom Modell gewählt",
		providerSummaryPrefix: "Behaltener Antwort-Präfix",
		providerSummaryWindow: "Gesamtes Kontextfenster",
		enabled: "Aktiviert",
		disabled: "Deaktiviert",
		unsupported: "Nicht unterstützt",
		unknown: "Unbekannt",
		off: (remaining: number | null) =>
			remaining === null
				? "Automatischer Wechsel deaktiviert"
				: `${formatNumber(remaining)} ${remaining === 1 ? "Token" : "Tokens"} verbleibend · Automatischer Wechsel deaktiviert`,
		unsupportedSummary: (remaining: number | null) =>
			remaining === null
				? "Automatischer Wechsel nicht unterstützt"
				: `${formatNumber(remaining)} ${remaining === 1 ? "Token" : "Tokens"} verbleibend · Automatischer Wechsel nicht unterstützt`,
		usage: (share: number) =>
			`${formatNumber(share, { style: "percent" })} des Kontextfensters verwendet`,
		usableUsage: (share: number) =>
			`${formatNumber(share, { style: "percent" })} des nutzbaren Budgets verwendet`,
		tokens: (count: number) => `${formatNumber(count)} ${count === 1 ? "Token" : "Tokens"}`,
		kindTitle: "Posthorse-Einstellungen",
		tickRead: "Lesen",
		tickEdit: "Bearbeiten",
		settingsHelp:
			"Diese Einstellungen gelten für Sitzungen in diesem Arbeitsbereich und seinen Unterordnern. Einstellungen in näheren Arbeitsbereichen haben Vorrang. Leere Felder fallen auf posthorse.json und danach auf Host-Standardwerte zurück.",
		settingsHelpWithFile:
			"Diese Einstellungen gelten für Sitzungen in diesem Arbeitsbereich und seinen Unterordnern. Einstellungen in näheren Arbeitsbereichen haben Vorrang. Leere Felder nutzen die unten gezeigten Rückfallwerte aus posthorse.json und danach Host-Standardwerte.",
		groupRollover: "Kontextwechsel",
		groupBudgets: "Token-Budgets",
		groupReminders: "Hinweise für Aufgabennotizen",
		enabledDescription:
			"Schaltet automatischen Kontextwechsel und Hinweise für Aufgabennotizen ein oder aus. Manuelle Komprimierung bleibt unverändert.",
		providerSummaryDescription:
			"Optionale Zusammenfassung beim Kontextwechsel auf Hosts mit Unterstützung für Anbieter-Zusammenfassungen. Nicht unterstützte Hosts ignorieren diese Einstellung.",
		providerSummaryUnsupportedDescription:
			"Auf diesem Host nicht unterstützt. Hier gespeicherte Werte greifen auf Hosts mit Unterstützung für Anbieter-Zusammenfassungen.",
		providerSummaryAutoUnsupported: "Vom Modell gewählt (auf diesem Host nicht unterstützt)",
		defaultOption: "Standard",
		defaultHostOption: "Standard (Host-Standard)",
		defaultUnsupportedOption: "Standard (Auf diesem Host nicht unterstützt)",
		defaultHostValueOption: (value: string) => `Standard (Host-Standard: ${value})`,
		defaultFileOption: (value: string) => `Standard (posthorse.json: ${value})`,
		reserveTokens: "Antwort-Reserve (Tokens)",
		reserveTokensDescription:
			"Platz, der für die Antwort freigehalten wird. Das nutzbare Budget ist das Kontextfenster minus diese Reserve.",
		keepRecentTokens: "Behaltener Verlauf (Tokens)",
		keepRecentTokensDescription:
			"Jüngster Kontext, der nach einem Kontextwechsel wortgetreu erhalten bleibt.",
		backgroundTokens: "Vorlauf für Hintergrundkomprimierung (Tokens)",
		backgroundTokensDescription:
			"Startet die Hintergrundkomprimierung so viele Tokens vor dem Wechsel. Mit 0 deaktivieren.",
		softReminderThreshold: "Hinweisschwelle",
		softReminderThresholdDescription:
			"Anteil des nutzbaren Budgets, ab dem der Hinweis zur Aufgabennotiz erscheint (zwischen 0 und 1).",
		softReminderBandMaxTokens: "Obergrenze des Hinweisbands (Tokens)",
		softReminderBandMaxTokensDescription:
			"Maximale Breite des Hinweisbands vor dem Wechsel. Erfordert einen Hinweisband-Anteil.",
		softReminderBandFraction: "Anteil des Hinweisbands",
		softReminderBandFractionDescription:
			"Anteil des nutzbaren Budgets für das Hinweisband (größer als 0, bis 1). Erfordert eine Obergrenze.",
		incompleteBandNote:
			"Lege sowohl die Obergrenze als auch den Anteil fest, um das Hinweisband zu aktivieren.",
		remindersUnsupportedNote:
			"Dieser Host ignoriert Einstellungen für Aufgabennotiz-Hinweise. Hier gespeicherte Werte greifen auf Hosts mit Unterstützung für weiche Hinweise.",
		hostDefault: "Host-Standard",
		hostDefaultTokens: (count: number) => `Host-Standard (${formatNumber(count)})`,
		hostDefaultFraction: (value: number) =>
			`Host-Standard (${formatNumber(value, { maximumFractionDigits: 10 })})`,
		fromFileTokens: (count: number) => `posthorse.json: ${formatNumber(count)}`,
		fromFileFraction: (value: number) =>
			`posthorse.json: ${formatNumber(value, { maximumFractionDigits: 10 })}`,
		fraction: (value: number) => formatNumber(value, { maximumFractionDigits: 10 }),
		unset: "Nicht festgelegt",
		notSupportedOnHost: "Auf diesem Host nicht unterstützt",
		save: "Speichern",
		resetAll: "Alle Überschreibungen auf Standard zurücksetzen",
		invalidNonNegativeInt:
			"Gib eine ganze Zahl ab 0 ein oder lasse das Feld für den Standard leer.",
		invalidPositiveInt:
			"Gib eine ganze Zahl ab 1 ein oder lasse das Feld für den Standard leer.",
		invalidThreshold:
			"Gib eine Zahl größer als 0 und kleiner als 1 ein oder lasse das Feld für den Standard leer.",
		invalidBandFraction:
			"Gib eine Zahl größer als 0 und höchstens 1 ein oder lasse das Feld für den Standard leer.",
	},
});
