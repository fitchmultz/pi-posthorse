import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { DescriptionIcon, thingPage, useMessages } from "@earendil-works/pi-roam/v1/web";
import {
	entryRenderer,
	SessionParts,
	sidePart,
	toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactElement, useId } from "react";
import { isRecord } from "../src/core-contracts.ts";
import { PosthorseSessionCommands, registerContextCommands } from "./context-commands.tsx";
import { messages } from "./messages.ts";
import { NotesPane, notesPane, notesRoute } from "./notes-pane.tsx";
import { PosthorseSettingsKind, SETTINGS_READ } from "./own.ts";
import { posthorse } from "./plugin.ts";
import styles from "./posthorse.module.css";
import { PosthorseSettingsMake, PosthorseSettingsView } from "./settings-ui.tsx";
import { budgetCard, historyCard, newContextCard, notesCard } from "./tool-cards.tsx";

function reminderText(data: unknown): string | undefined {
	if (!isRecord(data) || typeof data["text"] !== "string") {
		return undefined;
	}
	const text = data["text"].trim().replace(/^\[posthorse\]\s*/u, "");
	return text === "" ? undefined : text;
}

export function CheckpointReminder({
	entry,
}: {
	readonly entry: { readonly data: unknown };
}): ReactElement {
	const { t } = useMessages(messages);
	const titleId = useId();
	const data = entry.data;
	const tokens = isRecord(data) ? data["tokens"] : undefined;
	const contextWindow = isRecord(data) ? data["contextWindow"] : undefined;
	const share =
		typeof tokens === "number" &&
		Number.isFinite(tokens) &&
		tokens >= 0 &&
		typeof contextWindow === "number" &&
		Number.isFinite(contextWindow) &&
		contextWindow > 0
			? tokens / contextWindow
			: NaN;
	return (
		<aside
			className={styles["reminder"]}
			data-selectable=""
			role="note"
			aria-labelledby={titleId}
		>
			<header className={styles["receipt"]}>
				<strong id={titleId}>{t("checkpoint")}</strong>
				{Number.isFinite(share * 100) && (
					<span className={styles["meta"]}>{t("usage", share)}</span>
				)}
			</header>
			<span>{reminderText(data) ?? t("checkpointDetail")}</span>
		</aside>
	);
}

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	registerContextCommands(self);
	thingPage(self, PosthorseSettingsKind, {
		title: messages.message("kindTitle"),
		icon: DescriptionIcon,
		views: [],
		configuration: true,
		make: { component: PosthorseSettingsMake },
		settings: { component: PosthorseSettingsView, read: SETTINGS_READ },
	});
	entryRenderer(self, posthorse.entry("reminder"), CheckpointReminder);
	toolCard(self, "notes", notesCard);
	toolCard(self, "get_context_remaining", budgetCard);
	toolCard(self, "new_context", newContextCard);
	toolCard(self, "history", historyCard);
	self.contribute(SessionParts, [
		sidePart({
			token: notesPane,
			title: messages.message("notes"),
			icon: DescriptionIcon,
			component: NotesPane,
			keepMounted: true,
			route: notesRoute,
			commands: PosthorseSessionCommands,
		}),
	]);
});
