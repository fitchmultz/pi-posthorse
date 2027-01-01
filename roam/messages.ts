import { formatNumber } from "@earendil-works/pi-roam/v1";
import { MIN_USABLE_TOKENS } from "../src/core-contracts.ts";
import { posthorse } from "./plugin.ts";

const historyRoles = new Map<string, { en: string; de: string }>([
	["user", { en: "User", de: "Nutzer" }],
	["assistant", { en: "Assistant", de: "Assistent" }],
	["toolResult", { en: "Tool result", de: "Werkzeugergebnis" }],
	["compaction", { en: "Compaction", de: "Komprimierung" }],
	["reset", { en: "Context reset", de: "Kontextwechsel" }],
	["system", { en: "System", de: "System" }],
]);

export const messages = posthorse.messages({
	en: {
		notes: "Notes",
		noteTable: "Note table",
		otherConversationNotes: "Notes from another conversation",
		returnToOwnNotes: "Back to this conversation’s notes",
		checkpoint: "Task-note reminder",
		checkpointDetail:
			"Update the task’s current-state note if it is stale, or write one if the task has none, then continue with the next step in this run.",
		noNotes: "No task notes yet",
		noMatches: "No matching notes",
		more: "More results available",
		pageRange: (start: number, end: number, total: number) =>
			`Characters ${formatNumber(start)}–${formatNumber(end)} of ${formatNumber(total)}`,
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
		noteClear: "Task note clear",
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
		notPresentReceipt: "Not present",
		appendReceipt: "Appended",
		revision: (version: number, bytes: number) =>
			`v${formatNumber(version)} · ${formatNumber(bytes)} ${bytes === 1 ? "byte" : "bytes"}`,
		checking: "Checking context budget",
		checked: "Checked context budget",
		checks: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Checked" : "checked"} context budget${n === 1 ? "" : ` ${formatNumber(n)} times`}`,
		requestingContext: "Requesting a fresh context",
		requestedContext: "Requested a fresh context",
		contextRequests: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Requested" : "requested"} a fresh context${n === 1 ? "" : ` ${formatNumber(n)} times`}`,
		handoffHeading: "Handoff",
		noHandoff: "No handoff provided",
		newContextCommitNote: "The last handoff in this round applies even if another tool fails.",
		showMore: "Show more",
		showLess: "Show less",
		usingHistory: "Checking history",
		usedHistory: "Checked history",
		historyChecks: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Checked" : "checked"} history${n === 1 ? "" : ` ${formatNumber(n)} times`}`,
		searchingHistory: (query: string) =>
			query === "" ? "Searching history" : `Searching history for ${query}`,
		searchedHistory: (query: string) =>
			query === "" ? "Searched history" : `Searched history for ${query}`,
		readingHistory: (id: string) =>
			id === "" ? "Reading history entry" : `Reading history entry ${id}`,
		readHistory: (id: string) =>
			id === "" ? "Read history entry" : `Read history entry ${id}`,
		historyMatches: (n: number) => `${formatNumber(n)} ${n === 1 ? "match" : "matches"}`,
		historyResults: "History search results",
		moreHistoryMatches: (offset: string) => `More results available (offset ${offset})`,
		noHistoryMatches: "No matching history entries",
		noHistoryMatchesOnPage: (n: number) => `No matches on this page (${formatNumber(n)} total)`,
		historyRole: (role: string) => historyRoles.get(role)?.en ?? role,
		historyEntryTitle: (id: string, role: string) => `Entry ${id} · ${role}`,
		emptyHistoryEntry: "No text in this entry",
		usableBudget: "Usable budget",
		used: "Used",
		remainingBudget: "Remaining budget",
		remainingUntilRollover: "Until rollover",
		contextWindow: "Context window",
		remainingInWindow: "Remaining in window",
		replyReserve: "Reply reserve",
		unsupportedBudgetNote: () =>
			`Needs at least ${formatNumber(MIN_USABLE_TOKENS)} usable tokens after the reply reserve; native compaction applies.`,
		automatic: "Automatic rollover",
		providerSummary: "Summary at rollover",
		providerSummaryOff: "Off",
		providerSummaryAuto: "Chosen by the model",
		providerSummaryPrefix: "Before the first reply carried over",
		providerSummaryWindow: "Everything in the current context",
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
			"These settings apply to sessions in this workspace and its subfolders. A subfolder’s own settings take precedence. Blank fields and default choices use values from the settings file when available, or the built-in defaults.",
		settingsHelpWithFile:
			"These settings apply to sessions in this workspace and its subfolders. A subfolder’s own settings take precedence. Blank fields and default choices use the settings file values shown below. Where the file has no value, the built-in default applies.",
		groupRollover: "Rollover",
		groupBudgets: "Token budgets",
		groupReminders: "Task-note reminders",
		enabledDescription:
			"Turns automatic rollover and task-note reminders on or off. Manual compaction is unchanged.",
		proactiveNewContext: "Proactive fresh context",
		proactiveNewContextDescription:
			"Lets the agent call new_context on its own for a clean reset. Off by default so Roam’s handoff tool stays user-requested only.",
		providerSummaryDescription:
			"Ask the model for a summary when starting a fresh context, if your version of Pi supports it. This can add an extra model call.",
		providerSummaryUnsupportedDescription:
			"This version of Pi doesn’t support summaries at rollover. Saved settings take effect in versions that do.",
		providerSummaryAutoUnsupported: "Chosen by the model (not available here)",
		defaultOption: "Default",
		defaultHostOption: "Built-in default",
		defaultUnsupportedOption: "Default (not available here)",
		defaultHostValueOption: (value: string) => `Built-in default (${value})`,
		defaultFileOption: (value: string) => `Default (settings file: ${value})`,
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
			"Share of the usable budget that must be used before the reminder can appear (greater than 0 and less than 1). Applies when no reminder window is set.",
		softReminderBandMaxTokens: "Reminder window limit (tokens)",
		softReminderBandMaxTokensDescription:
			"The most tokens that can remain before rollover when the reminder appears. Set the budget share too.",
		softReminderBandFraction: "Reminder window (share of budget)",
		softReminderBandFractionDescription:
			"The share of the usable budget that can remain before rollover when the reminder appears (greater than 0 and up to 1). Set the token limit too.",
		incompleteBandNote:
			"Set both the token limit and the budget share to control how early the reminder can appear before rollover.",
		remindersUnsupportedNote:
			"This version of Pi doesn’t support task-note reminders. Saved settings take effect in versions that do.",
		hostDefault: "Built-in default",
		hostDefaultTokens: (count: number) => `Built-in default (${formatNumber(count)})`,
		hostDefaultFraction: (value: number) =>
			`Built-in default (${formatNumber(value, { maximumFractionDigits: 10 })})`,
		fromFileTokens: (count: number) => `Settings file: ${formatNumber(count)}`,
		fromFileFraction: (value: number) =>
			`Settings file: ${formatNumber(value, { maximumFractionDigits: 10 })}`,
		fraction: (value: number) => formatNumber(value, { maximumFractionDigits: 10 }),
		unset: "Unset",
		notSupportedOnHost: "Not available here",
		save: "Save",
		resetAll: "Reset all overrides to defaults",
		invalidNonNegativeInt: "Enter a whole number 0 or greater, or leave blank for default.",
		invalidPositiveInt: "Enter a whole number 1 or greater, or leave blank for default.",
		invalidThreshold:
			"Enter a number greater than 0 and less than 1, or leave blank for default.",
		invalidBandFraction:
			"Enter a number greater than 0 and up to 1, or leave blank for default.",
		newContextCommand: "New context…",
		newContextSearchSlash: "/new-context",
		newContextSearchFresh: "Fresh context",
		newContextSearchReset: "Reset context",
		newContextTitle: "Follow-up message for the fresh context (optional)",
		newContextTitleNoSend: "Start a fresh context window",
		newContextNow: "Start fresh context",
		newContextHint: "Clears earlier messages from context while keeping notes and history",
		newContextWith: (text: string) => `Start fresh context and send: ${text}`,
		rolloverCommand: "Roll over context…",
		rolloverSearchSlash: "/rollover",
		rolloverSearchRollover: "Rollover",
		rolloverTitle: "Follow-up message after rollover (optional)",
		rolloverTitleNoSend: "Roll over into a fresh context window",
		rolloverNow: "Roll over now",
		rolloverHint: "Keeps recent messages and a recovery record without summarizing",
		rolloverWith: (text: string) => `Roll over and send: ${text}`,
		contextAlreadyFresh: "Context is already fresh.",
		contextOpInProgress:
			"A context reset or rollover is already in progress. Wait for it to finish, then try again.",
		contextOpBusy: "Wait for the current turn or compaction to finish, then try again.",
		contextClosing: "Context actions aren’t available while this session is closing.",
		noConversation: "This conversation is no longer available.",
		resetFollowUpNotSent: (reason: string) =>
			`Context was reset, but your message wasn’t sent.${reason === "" ? "" : ` ${reason}`}`,
		freshFollowUpNotSent: (reason: string) =>
			`Context was already fresh, but your message wasn’t sent.${reason === "" ? "" : ` ${reason}`}`,
		rolloverFollowUpNotSent: (reason: string) =>
			`Context rollover finished, but your message wasn’t sent.${reason === "" ? "" : ` ${reason}`}`,
		rolloverNoModel: "Select a model before rolling over context.",
		rolloverNoNewMessages:
			"No new messages follow the last checkpoint. Send a message first, then roll over again.",
		nothingToRollover:
			"Nothing to roll over yet: current messages fit within the retained tail. Send more messages, lower Retained tail in Posthorse settings, or use /new-context for a clean reset.",
		rolloverUnsupported: () =>
			`Rollover requires at least ${formatNumber(MIN_USABLE_TOKENS)} usable tokens after the reply reserve. Lower Reply reserve in Posthorse settings or choose a model with a larger context window.`,
		rolloverAborted: "Context rollover was cancelled before finishing.",
		rolloverAbortedFollowUpNotSent:
			"Context rollover was cancelled before finishing; your message was not sent.",
		rolloverFailed: (error: string) => `Rollover failed: ${error}`,
	},
	de: {
		notes: "Notizen",
		noteTable: "Tabelle in der Notiz",
		otherConversationNotes: "Notizen aus einer anderen Unterhaltung",
		returnToOwnNotes: "Zurück zu den Notizen dieser Unterhaltung",
		checkpoint: "Hinweis zur Aufgabennotiz",
		checkpointDetail:
			"Aktualisiere die Statusnotiz der Aufgabe, wenn sie veraltet ist, oder lege eine an, falls noch keine besteht, und fahre dann im selben Lauf mit dem nächsten Schritt fort.",
		noNotes: "Noch keine Aufgabennotizen",
		noMatches: "Keine passenden Notizen",
		more: "Weitere Ergebnisse verfügbar",
		pageRange: (start: number, end: number, total: number) =>
			`Zeichen ${formatNumber(start)}–${formatNumber(end)} von ${formatNumber(total)}`,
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
		noteClear: "Aufgabennotiz leeren",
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
		uses: (count: number) =>
			count === 1
				? "Aufgabennotizen verwendet"
				: `Aufgabennotizen ${formatNumber(count)}-mal verwendet`,
		saveReceipt: "Gespeichert",
		clearReceipt: "Geleert",
		notPresentReceipt: "Nicht vorhanden",
		appendReceipt: "Angehängt",
		revision: (version: number, bytes: number) =>
			`v${formatNumber(version)} · ${formatNumber(bytes)} ${bytes === 1 ? "Byte" : "Bytes"}`,
		checking: "Kontextbudget wird geprüft",
		checked: "Kontextbudget geprüft",
		checks: (n: number, _place: "first" | "later") =>
			n === 1 ? "Kontextbudget geprüft" : `Kontextbudget ${formatNumber(n)}-mal geprüft`,
		requestingContext: "Neuer Kontext wird angefordert",
		requestedContext: "Neuen Kontext angefordert",
		contextRequests: (n: number, place: "first" | "later") =>
			`${place === "first" ? "Neuen" : "neuen"} Kontext${n === 1 ? "" : ` ${formatNumber(n)}-mal`} angefordert`,
		handoffHeading: "Übergabe",
		noHandoff: "Keine Übergabe angegeben",
		newContextCommitNote:
			"Die letzte Übergabe in dieser Runde gilt auch dann, wenn ein anderes Werkzeug fehlschlägt.",
		showMore: "Mehr anzeigen",
		showLess: "Weniger anzeigen",
		usingHistory: "Verlauf wird geprüft",
		usedHistory: "Verlauf geprüft",
		historyChecks: (n: number, _place: "first" | "later") =>
			`Verlauf${n === 1 ? "" : ` ${formatNumber(n)}-mal`} geprüft`,
		searchingHistory: (query: string) =>
			query === "" ? "Verlauf wird durchsucht" : `Verlauf wird nach ${query} durchsucht`,
		searchedHistory: (query: string) =>
			query === "" ? "Verlauf durchsucht" : `Verlauf nach ${query} durchsucht`,
		readingHistory: (id: string) =>
			id === "" ? "Verlaufseintrag wird gelesen" : `Verlaufseintrag ${id} wird gelesen`,
		readHistory: (id: string) =>
			id === "" ? "Verlaufseintrag gelesen" : `Verlaufseintrag ${id} gelesen`,
		historyMatches: (n: number) => `${formatNumber(n)} Treffer`,
		historyResults: "Treffer im Verlauf",
		moreHistoryMatches: (offset: string) => `Weitere Ergebnisse verfügbar (Offset ${offset})`,
		noHistoryMatches: "Keine passenden Verlaufseinträge",
		noHistoryMatchesOnPage: (n: number) =>
			`Keine Treffer auf dieser Seite (${formatNumber(n)} insgesamt)`,
		historyRole: (role: string) => historyRoles.get(role)?.de ?? role,
		historyEntryTitle: (id: string, role: string) => `Eintrag ${id} · ${role}`,
		emptyHistoryEntry: "Dieser Eintrag enthält keinen Text",
		usableBudget: "Nutzbares Budget",
		used: "Verwendet",
		remainingBudget: "Verbleibendes Budget",
		remainingUntilRollover: "Bis zum Wechsel",
		contextWindow: "Kontextfenster",
		remainingInWindow: "Verbleibend im Fenster",
		replyReserve: "Antwort-Reserve",
		unsupportedBudgetNote: () =>
			`Erfordert mindestens ${formatNumber(MIN_USABLE_TOKENS)} nutzbare Tokens nach der Antwort-Reserve; native Komprimierung gilt.`,
		automatic: "Automatischer Wechsel",
		providerSummary: "Zusammenfassung beim Kontextwechsel",
		providerSummaryOff: "Aus",
		providerSummaryAuto: "Vom Modell gewählt",
		providerSummaryPrefix: "Alles vor der ersten Antwort, die erhalten bleibt",
		providerSummaryWindow: "Alles im aktuellen Kontext",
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
			"Diese Einstellungen gelten für Sitzungen in diesem Arbeitsbereich und seinen Unterordnern. Eigene Einstellungen eines Unterordners haben dort Vorrang. Wenn du ein Feld leer lässt oder die Standardoption wählst, gilt der Wert aus der Einstellungsdatei. Steht dort kein Wert, gilt die Voreinstellung.",
		settingsHelpWithFile:
			"Diese Einstellungen gelten für Sitzungen in diesem Arbeitsbereich und seinen Unterordnern. Eigene Einstellungen eines Unterordners haben dort Vorrang. Wenn du ein Feld leer lässt oder die Standardoption wählst, gilt der unten angezeigte Wert aus der Einstellungsdatei. Steht dort kein Wert, gilt die Voreinstellung.",
		groupRollover: "Kontextwechsel",
		groupBudgets: "Token-Budgets",
		groupReminders: "Erinnerungen an Aufgabennotizen",
		enabledDescription:
			"Schaltet den automatischen Kontextwechsel und die Erinnerungen an Aufgabennotizen ein oder aus. Die manuelle Komprimierung bleibt unverändert.",
		proactiveNewContext: "Proaktiver Kontextwechsel",
		proactiveNewContextDescription:
			"Erlaubt dem Agenten, selbstständig über new_context einen frischen Kontext zu starten. Standardmäßig deaktiviert, damit Roams Übergabewerkzeug nur auf Anfrage ausgelöst wird.",
		providerSummaryDescription:
			"Wenn deine Pi-Version diese Funktion unterstützt, kannst du beim Kontextwechsel eine Zusammenfassung anfordern. Dafür kann eine zusätzliche Anfrage an das Modell nötig sein.",
		providerSummaryUnsupportedDescription:
			"Diese Pi-Version unterstützt keine Zusammenfassungen beim Kontextwechsel. Gespeicherte Einstellungen gelten in Versionen, die das unterstützen.",
		providerSummaryAutoUnsupported: "Vom Modell gewählt (hier nicht verfügbar)",
		defaultOption: "Standard",
		defaultHostOption: "Voreinstellung",
		defaultUnsupportedOption: "Standard (hier nicht verfügbar)",
		defaultHostValueOption: (value: string) => `Voreinstellung (${value})`,
		defaultFileOption: (value: string) => `Standard (Einstellungsdatei: ${value})`,
		reserveTokens: "Antwort-Reserve (Tokens)",
		reserveTokensDescription:
			"Platz, der für die Antwort freigehalten wird. Das nutzbare Budget ist das Kontextfenster minus diese Reserve.",
		keepRecentTokens: "Behaltener Verlauf (Tokens)",
		keepRecentTokensDescription:
			"Jüngster Kontext, der nach einem Kontextwechsel wortgetreu erhalten bleibt.",
		backgroundTokens: "Vorlauf für Hintergrundkomprimierung (Tokens)",
		backgroundTokensDescription:
			"Startet die Hintergrundkomprimierung so viele Tokens vor dem Wechsel. Mit 0 deaktivieren.",
		softReminderThreshold: "Erinnerung ab (Budgetanteil)",
		softReminderThresholdDescription:
			"Anteil des nutzbaren Budgets, der verbraucht sein muss, bevor die Erinnerung erscheinen kann (größer als 0 und kleiner als 1). Gilt, wenn kein Abstand zum Kontextwechsel festgelegt ist.",
		softReminderBandMaxTokens: "Maximaler Abstand zum Wechsel (Tokens)",
		softReminderBandMaxTokensDescription:
			"So viele Tokens dürfen höchstens bis zum Kontextwechsel übrig sein, wenn die Erinnerung erscheint. Gib auch den Budgetanteil an.",
		softReminderBandFraction: "Abstand zum Wechsel (Budgetanteil)",
		softReminderBandFractionDescription:
			"Anteil des nutzbaren Budgets, der bis zum Kontextwechsel noch übrig sein darf, wenn die Erinnerung erscheint (größer als 0 und höchstens 1). Lege auch das Tokenlimit fest.",
		incompleteBandNote:
			"Lege das Tokenlimit und den Budgetanteil fest, um zu bestimmen, wie früh die Erinnerung vor dem Kontextwechsel erscheinen kann.",
		remindersUnsupportedNote:
			"Diese Pi-Version unterstützt keine Erinnerungen an Aufgabennotizen. Gespeicherte Einstellungen gelten in Versionen, die das unterstützen.",
		hostDefault: "Voreinstellung",
		hostDefaultTokens: (count: number) => `Voreinstellung (${formatNumber(count)})`,
		hostDefaultFraction: (value: number) =>
			`Voreinstellung (${formatNumber(value, { maximumFractionDigits: 10 })})`,
		fromFileTokens: (count: number) => `Einstellungsdatei: ${formatNumber(count)}`,
		fromFileFraction: (value: number) =>
			`Einstellungsdatei: ${formatNumber(value, { maximumFractionDigits: 10 })}`,
		fraction: (value: number) => formatNumber(value, { maximumFractionDigits: 10 }),
		unset: "Nicht festgelegt",
		notSupportedOnHost: "Hier nicht verfügbar",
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
		newContextCommand: "Neuer Kontext…",
		newContextSearchSlash: "/new-context",
		newContextSearchFresh: "Frischer Kontext",
		newContextSearchReset: "Kontext zurücksetzen",
		newContextTitle: "Nachricht für den neuen Kontext (optional)",
		newContextTitleNoSend: "Neuen Kontext starten",
		newContextNow: "Neuen Kontext starten",
		newContextHint:
			"Leert frühere Nachrichten aus dem Kontext und behält Notizen sowie Verlauf",
		newContextWith: (text: string) => `Neuen Kontext starten und senden: ${text}`,
		rolloverCommand: "Kontext wechseln…",
		rolloverSearchSlash: "/rollover",
		rolloverSearchRollover: "Rollover",
		rolloverTitle: "Nachricht nach dem Kontextwechsel (optional)",
		rolloverTitleNoSend: "In ein neues Kontextfenster wechseln",
		rolloverNow: "Jetzt wechseln",
		rolloverHint:
			"Behält aktuelle Nachrichten und einen Wiederherstellungseintrag ohne Zusammenfassung",
		rolloverWith: (text: string) => `Wechseln und senden: ${text}`,
		contextAlreadyFresh: "Der Kontext ist bereits frisch.",
		contextOpInProgress:
			"Der Kontext wird bereits zurückgesetzt oder gewechselt. Warte, bis der Vorgang abgeschlossen ist, und versuche es erneut.",
		contextOpBusy:
			"Warte, bis der aktuelle Durchgang oder die Komprimierung abgeschlossen ist, und versuche es erneut.",
		contextClosing:
			"Kontextaktionen sind nicht verfügbar, während diese Sitzung geschlossen wird.",
		noConversation: "Diese Unterhaltung ist nicht mehr verfügbar.",
		resetFollowUpNotSent: (reason: string) =>
			`Der Kontext wurde zurückgesetzt, aber deine Nachricht wurde nicht gesendet.${reason === "" ? "" : ` ${reason}`}`,
		freshFollowUpNotSent: (reason: string) =>
			`Der Kontext war bereits frisch, aber deine Nachricht wurde nicht gesendet.${reason === "" ? "" : ` ${reason}`}`,
		rolloverFollowUpNotSent: (reason: string) =>
			`Der Kontextwechsel ist abgeschlossen, aber deine Nachricht wurde nicht gesendet.${reason === "" ? "" : ` ${reason}`}`,
		rolloverNoModel: "Wähle ein Modell, bevor du den Kontext wechselst.",
		rolloverNoNewMessages:
			"Seit dem letzten Kontrollpunkt gibt es keine neuen Nachrichten. Sende zuerst eine Nachricht und wechsle dann erneut.",
		nothingToRollover:
			"Es gibt noch nichts zu wechseln: Die aktuellen Nachrichten passen noch in den behaltenen Verlauf. Sende weitere Nachrichten, verringere den behaltenen Verlauf in den Posthorse-Einstellungen oder nutze /new-context für einen frischen Kontext.",
		rolloverUnsupported: () =>
			`Für den Kontextwechsel sind mindestens ${formatNumber(MIN_USABLE_TOKENS)} nutzbare Tokens nach der Antwort-Reserve nötig. Verringere die Antwort-Reserve in den Posthorse-Einstellungen oder wähle ein Modell mit größerem Kontextfenster.`,
		rolloverAborted: "Der Kontextwechsel wurde abgebrochen, bevor er abgeschlossen war.",
		rolloverAbortedFollowUpNotSent:
			"Der Kontextwechsel wurde abgebrochen, bevor er abgeschlossen war; deine Nachricht wurde nicht gesendet.",
		rolloverFailed: (error: string) => `Kontextwechsel fehlgeschlagen: ${error}`,
	},
});
