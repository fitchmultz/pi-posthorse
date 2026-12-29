import { type FacetSelf, uuidv7 } from "@earendil-works/pi-roam/v1";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Command,
	command,
	PublishedWithChangesIcon,
	RestartAltIcon,
	type Result,
	useAction,
	useCommand,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import {
	CommandGroup,
	CommandItem,
	useCommandMenuQuery,
} from "@earendil-works/pi-roam/v1/web/commands";
import type { SideCommandsProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactElement, useCallback } from "react";
import { messages } from "./messages.ts";
import type { NotesRoute } from "./notes-pane.tsx";
import { PosthorseContextControl } from "./own.ts";
import { posthorse } from "./plugin.ts";

const NO_READ = [] as const;

export const NewContextCommand: Command = {
	id: posthorse.id("new-context"),
	title: messages.message("newContextCommand"),
	searchTerms: [
		messages.message("newContextSearchSlash"),
		messages.message("newContextSearchFresh"),
		messages.message("newContextSearchReset"),
	],
	icon: RestartAltIcon,
};

export const RolloverCommand: Command = {
	id: posthorse.id("rollover"),
	title: messages.message("rolloverCommand"),
	searchTerms: [
		messages.message("rolloverSearchSlash"),
		messages.message("rolloverSearchRollover"),
	],
	icon: PublishedWithChangesIcon,
};

export function registerContextCommands(self: FacetSelf): void {
	command(self, NewContextCommand);
	command(self, RolloverCommand);
}

export function NewContextPage({
	canSend,
	onRun,
}: {
	readonly canSend: boolean;
	readonly onRun: (followUp: string) => Promise<Result<unknown>>;
}): ReactElement {
	const { t } = useMessages(messages);
	const query = useCommandMenuQuery().trim();
	const followUp = canSend ? query : "";
	return (
		<CommandGroup
			title={messages.message(canSend ? "newContextTitle" : "newContextTitleNoSend")}
		>
			<CommandItem
				hint={followUp === "" ? t("newContextHint") : undefined}
				icon={RestartAltIcon}
				onPick={() => onRun(followUp)}
				title={followUp === "" ? t("newContextNow") : t("newContextWith", followUp)}
			/>
		</CommandGroup>
	);
}

export function RolloverPage({
	canSend,
	onRun,
}: {
	readonly canSend: boolean;
	readonly onRun: (followUp: string) => Promise<Result<unknown>>;
}): ReactElement {
	const { t } = useMessages(messages);
	const query = useCommandMenuQuery().trim();
	const followUp = canSend ? query : "";
	return (
		<CommandGroup title={messages.message(canSend ? "rolloverTitle" : "rolloverTitleNoSend")}>
			<CommandItem
				hint={followUp === "" ? t("rolloverHint") : undefined}
				icon={PublishedWithChangesIcon}
				onPick={() => onRun(followUp)}
				title={followUp === "" ? t("rolloverNow") : t("rolloverWith", followUp)}
			/>
		</CommandGroup>
	);
}

export function PosthorseSessionCommands({
	session,
	conversation,
}: SideCommandsProps<NotesRoute>): null {
	const { t } = useMessages(messages);
	const controlHold = useHeld(PosthorseContextControl, { session, conversation }, NO_READ);
	const feedHold = useHeld(AgentConversation, { session, conversation }, NO_READ);
	const configure = controlHold.kind === "ready" ? controlHold.held.can.configure : undefined;
	const sender = feedHold.kind === "ready" ? feedHold.held.can.send : undefined;
	const contextAction = useAction(configure);
	const sendAction = useAction(sender);

	const triggerNewContext = useCallback(
		async (followUp: string): Promise<Result<unknown>> => {
			if (configure === undefined) {
				return { kind: "busy" };
			}
			const result = await contextAction.overlap((ctx) => configure.newContext({}, ctx));
			if (result.kind !== "done") {
				return result;
			}
			if (followUp === "") {
				return result.value === "already-fresh"
					? { kind: "failed", error: t("contextAlreadyFresh") }
					: result;
			}
			if (sender === undefined) {
				return result;
			}
			return sendAction.overlap((ctx) =>
				sender.submit(
					{
						parts: [followUp],
						whenBusy: "followUp",
						requestId: uuidv7(),
					},
					ctx,
				),
			);
		},
		[configure, contextAction, sender, sendAction, t],
	);

	const triggerRollover = useCallback(
		async (followUp: string): Promise<Result<unknown>> => {
			if (configure === undefined) {
				return { kind: "busy" };
			}
			const result = await contextAction.overlap((ctx) => configure.rollover({}, ctx));
			if (result.kind !== "done" || result.value !== "rolled-over") {
				return result;
			}
			if (followUp === "" || sender === undefined) {
				return result;
			}
			return sendAction.overlap((ctx) =>
				sender.submit(
					{
						parts: [followUp],
						whenBusy: "followUp",
						requestId: uuidv7(),
					},
					ctx,
				),
			);
		},
		[configure, contextAction, sender, sendAction],
	);

	const canSend = sender !== undefined;
	useCommand(
		NewContextCommand,
		configure === undefined
			? undefined
			: () => ({
					page: <NewContextPage canSend={canSend} onRun={triggerNewContext} />,
				}),
	);
	useCommand(
		RolloverCommand,
		configure === undefined
			? undefined
			: () => ({
					page: <RolloverPage canSend={canSend} onRun={triggerRollover} />,
				}),
	);
	return null;
}
