import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { DescriptionIcon, thingPage, useMessages } from "@earendil-works/pi-roam/v1/web";
import {
	entryRenderer,
	SessionParts,
	sidePart,
	toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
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
	if (!isRecord(data) || typeof data.text !== "string") {
		return undefined;
	}
	const text = data.text.trim().replace(/^\[posthorse\]\s*/u, "");
	return text === "" ? undefined : text;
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
	entryRenderer(self, posthorse.entry("reminder"), function CheckpointReminder({ entry }) {
		const { t } = useMessages(messages);
		const data: unknown = entry.data;
		return (
			<aside className={styles.reminder} data-selectable="">
				<header className={styles.receipt}>
					<strong>{t("checkpoint")}</strong>
					{isRecord(data) &&
						typeof data.tokens === "number" &&
						typeof data.contextWindow === "number" &&
						data.contextWindow > 0 && (
							<span className={styles.meta}>
								{t("usage", data.tokens / data.contextWindow)}
							</span>
						)}
				</header>
				<span>{reminderText(data) ?? t("checkpointDetail")}</span>
			</aside>
		);
	});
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
