import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { DescriptionIcon } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, sidePart, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./messages.ts";
import { NotesPane, notesPane } from "./notes-pane.tsx";
import { budgetCard, historyCard, newContextCard, notesCard } from "./tool-cards.tsx";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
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
