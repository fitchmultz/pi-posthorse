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
import { type ReactElement, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { handleNewContextResult, handleRolloverResult } from "./context-command-actions.ts";
import { messages } from "./messages.ts";
import type { NotesRoute } from "./notes-pane.tsx";
import { PosthorseContextControl } from "./own.ts";
import { posthorse } from "./plugin.ts";

const NO_READ = [] as const;

const NewContextCommand: Command = {
	id: posthorse.id("new-context"),
	title: messages.message("newContextCommand"),
	searchTerms: [
		messages.message("newContextSearchSlash"),
		messages.message("newContextSearchFresh"),
		messages.message("newContextSearchReset"),
	],
	icon: RestartAltIcon,
};

const RolloverCommand: Command = {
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

type Target = Pick<SideCommandsProps<NotesRoute>, "session" | "conversation">;
type ContextOperation = "newContext" | "rollover";

function targetKey({ session, conversation }: Target): string {
	return `${session}/${conversation}`;
}

// Roam stores the page element and closes it before running its choice. Share only the
// current target and the in-flight operation across page mounts, not captured capabilities.
function commandScope() {
	const listeners = new Set<() => void>();
	const running = new Set<string>();
	let snapshot: { readonly target: Target | undefined; readonly pending: boolean } = {
		target: undefined,
		pending: false,
	};
	const update = (target: Target | undefined) => {
		snapshot = { target, pending: target !== undefined && running.has(targetKey(target)) };
		for (const listener of listeners) {
			listener();
		}
	};
	return {
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		read: () => snapshot,
		update,
		begin(target: Target) {
			const key = targetKey(target);
			if (snapshot.target !== target || running.has(key)) {
				return;
			}
			running.add(key);
			update(target);
			return () => {
				running.delete(key);
				update(snapshot.target);
			};
		},
	};
}

type CommandScope = ReturnType<typeof commandScope>;

function ContextPage({
	scope,
	operation,
}: {
	readonly scope: CommandScope;
	readonly operation: ContextOperation;
}): ReactElement | null {
	const { target, pending } = useSyncExternalStore(scope.subscribe, scope.read, scope.read);
	return target === undefined ? null : (
		<ContextChoices scope={scope} operation={operation} target={target} pending={pending} />
	);
}

function ContextChoices({
	target,
	scope,
	operation,
	pending: inFlight,
}: {
	readonly target: Target;
	readonly scope: CommandScope;
	readonly operation: ContextOperation;
	readonly pending: boolean;
}): ReactElement {
	const { t } = useMessages(messages);
	const query = useCommandMenuQuery().trim();
	const action = useContextOperation(scope, target, operation);
	const pending = inFlight || action.pending;
	const blockedFollowUp = !action.canSend && query !== "";
	const disabled = pending || !action.canConfigure || blockedFollowUp;
	const copy = MENU_COPY[operation];
	let hint: string | undefined;
	if (pending) {
		hint = t("contextOpInProgress");
	} else if (blockedFollowUp) {
		hint = `${t(copy.title)}: ${t("notSupportedOnHost")}`;
	} else if (!action.canConfigure) {
		hint = t("notSupportedOnHost");
	} else if (query === "") {
		hint = t(copy.hint);
	}

	return (
		<CommandGroup title={messages.message(action.canSend ? copy.title : copy.blockedTitle)}>
			<CommandItem
				disabled={disabled}
				hint={hint}
				icon={copy.icon}
				onPick={() => action.run(query)}
				title={query === "" || blockedFollowUp ? t(copy.now) : t(copy.with, query)}
			/>
		</CommandGroup>
	);
}

const MENU_COPY = {
	newContext: {
		title: "newContextTitle",
		blockedTitle: "newContextTitleNoSend",
		hint: "newContextHint",
		now: "newContextNow",
		with: "newContextWith",
		icon: RestartAltIcon,
	},
	rollover: {
		title: "rolloverTitle",
		blockedTitle: "rolloverTitleNoSend",
		hint: "rolloverHint",
		now: "rolloverNow",
		with: "rolloverWith",
		icon: PublishedWithChangesIcon,
	},
} as const;

function useContextOperation(scope: CommandScope, target: Target, operation: ContextOperation) {
	const { t } = useMessages(messages);
	const controlHold = useHeld(PosthorseContextControl, target, NO_READ);
	const feedHold = useHeld(AgentConversation, target, NO_READ);
	const configure = controlHold.kind === "ready" ? controlHold.held.can.configure : undefined;
	const sender = feedHold.kind === "ready" ? feedHold.held.can.send : undefined;
	const contextAction = useAction(configure);
	const sendAction = useAction(sender);
	const run = async (query: string): Promise<Result<unknown>> => {
		if (configure === undefined || (sender === undefined && query !== "")) {
			return { kind: "busy" };
		}
		const finish = scope.begin(target);
		if (finish === undefined) {
			return { kind: "busy" };
		}
		try {
			const sendFollowUp =
				sender === undefined
					? undefined
					: (text: string) =>
							sendAction.run((ctx) =>
								sender.submit(
									{ parts: [text], whenBusy: "followUp", requestId: uuidv7() },
									ctx,
								),
							);
			const options = {
				followUp: query,
				sendFollowUp,
				t,
			};
			return operation === "newContext"
				? await handleNewContextResult(
						await contextAction.run((ctx) => configure.newContext({}, ctx)),
						options,
					)
				: await handleRolloverResult(
						await contextAction.run((ctx) => configure.rollover({}, ctx)),
						options,
					);
		} finally {
			finish();
		}
	};

	return {
		canConfigure: configure !== undefined,
		canSend: sender !== undefined,
		pending: contextAction.pending || sendAction.pending,
		run,
	};
}

export function PosthorseSessionCommands({
	session,
	conversation,
}: SideCommandsProps<NotesRoute>): null {
	const [scope] = useState(commandScope);
	useLayoutEffect(() => {
		scope.update({ session, conversation });
		return () => scope.update(undefined);
	}, [scope, session, conversation]);
	const controlHold = useHeld(PosthorseContextControl, { session, conversation }, NO_READ);
	const configure = controlHold.kind === "ready" ? controlHold.held.can.configure : undefined;

	useCommand(
		NewContextCommand,
		configure === undefined
			? undefined
			: () => ({
					page: <ContextPage scope={scope} operation="newContext" />,
				}),
	);
	useCommand(
		RolloverCommand,
		configure === undefined
			? undefined
			: () => ({
					page: <ContextPage scope={scope} operation="rollover" />,
				}),
	);
	return null;
}
