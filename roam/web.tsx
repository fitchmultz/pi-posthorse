import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { DescriptionIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import {
	entryRenderer,
	SessionParts,
	sidePart,
	toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { isRecord } from "../src/core-contracts.ts";
import { messages } from "./messages.ts";
import { NotesPane, notesPane } from "./notes-pane.tsx";
import { posthorse } from "./plugin.ts";
import styles from "./posthorse.module.css";
import { budgetCard, historyCard, newContextCard, notesCard } from "./tool-cards.tsx";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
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
				<span>{t("checkpointDetail")}</span>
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
			route: {
				parse: (parts) => {
					const names = parts.filter((part) => part.length > 0);
					return { value: names.length === 0 ? undefined : names.join("/"), inner: [] };
				},
				format: (path) => (path === undefined ? [] : path.split("/")),
			},
		}),
	]);
});
