import { checkValue } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	Markdown,
	MarkdownEnginesProvider,
	imageLinks,
	type MarkdownComponents,
} from "@earendil-works/elanor-markdown/react";
import { Button, CopyButton, Heading, IconButton, List, Table } from "@earendil-works/elanor-react";
import {
	ArrowBackIcon,
	CheckIcon,
	DescriptionIcon,
	type RouteShape,
	type SidePartToken,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	type ReactElement,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { validateRelativeNotePath } from "../src/core-contracts.ts";
import { compareNoteIndexEntries } from "../src/durable/tool-support.ts";
import { PosthorseNotes } from "./contract.ts";
import { messages } from "./messages.ts";
import { posthorse } from "./plugin.ts";
import styles from "./posthorse.module.css";

type NotesView = {
	readonly conversation?: ConversationKey;
	readonly path?: string;
};
export type NotesRoute = NotesView | undefined;
type PaneProps = SidePartProps<NotesRoute>;
export const notesPane: SidePartToken<NotesRoute> = { part: posthorse.id("notes") };

const CONVERSATION_MARKER = ".posthorse-notes-";

export function isConversationKey(value: unknown): value is ConversationKey {
	return checkValue(ConversationKey, value) === undefined;
}

export const notesRoute: RouteShape<NotesRoute> = {
	parse: (segments) => {
		if (segments.some((part) => part.length === 0 || part.includes("/"))) {
			return;
		}
		const [first, ...rest] = segments;
		const marked = first?.startsWith(CONVERSATION_MARKER) === true;
		const conversation = marked ? first.slice(CONVERSATION_MARKER.length) : undefined;
		if (conversation !== undefined && !isConversationKey(conversation)) {
			return;
		}
		const parts = marked ? rest : segments;
		if (parts.length === 0) {
			return { value: conversation === undefined ? undefined : { conversation }, inner: [] };
		}
		const note = validateRelativeNotePath(parts.join("/"));
		if (!note.ok) {
			return;
		}
		return {
			value:
				conversation === undefined
					? { path: note.path }
					: { conversation, path: note.path },
			inner: [],
		};
	},
	format: (view) => {
		if (view === undefined) {
			return [];
		}
		const conversation: unknown = view.conversation;
		if (
			(conversation !== undefined && !isConversationKey(conversation)) ||
			(view.path !== undefined && !validateRelativeNotePath(view.path).ok)
		) {
			return [];
		}
		const path = view.path?.split("/") ?? [];
		return conversation === undefined
			? path
			: [`${CONVERSATION_MARKER}${conversation}`, ...path];
	},
};

// Use the transcript's heading scale inside a step or a narrow reader.
const levels = { 1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 6 } as const;
const sizes = { 1: 4, 2: 5, 3: 6, 4: 6, 5: 6, 6: 6 } as const;
const components: Partial<MarkdownComponents> = {
	...imageLinks,
	heading: ({ depth, children }) => (
		<Heading level={levels[depth]} size={sizes[depth]} dir="auto">
			{children}
		</Heading>
	),
	// Task notes are read-only. Elanor's editable checkboxes and measured table cells
	// insert inline styles, as do the page's optional syntax highlighting engines.
	listItem: function NoteItem({ task, children }) {
		const id = useId();
		return task === null ? (
			<List.Item dir="auto">{children}</List.Item>
		) : (
			<List.Item className={styles["task"]} dir="auto" id={id}>
				<span
					role="checkbox"
					aria-labelledby={id}
					aria-readonly="true"
					aria-checked={task.checked}
					className={styles["tick"]}
				>
					{task.checked && <CheckIcon />}
				</span>
				{children}
			</List.Item>
		);
	},
	table: function NoteTable({ head, body, caption }) {
		const { t } = useMessages(messages);
		const captionId = useId();
		const hasCaption = caption !== undefined && caption !== null;
		return (
			<Table.Container
				className={styles["table"]}
				fade
				tabIndex={0}
				role="group"
				aria-label={hasCaption ? undefined : t("noteTable")}
				aria-labelledby={hasCaption ? captionId : undefined}
			>
				<Table.Root data-reveal="with-next">
					{hasCaption ? <caption id={captionId}>{caption}</caption> : null}
					{head === null ? null : <Table.Head>{head}</Table.Head>}
					<Table.Body>{body}</Table.Body>
				</Table.Root>
			</Table.Container>
		);
	},
	tableCell: ({ head, align, colSpan, rowSpan, children }) =>
		head ? (
			<Table.HeaderCell
				scope="col"
				align={align ?? "start"}
				colSpan={colSpan}
				rowSpan={rowSpan}
			>
				{children}
			</Table.HeaderCell>
		) : (
			<Table.Cell align={align ?? "start"} colSpan={colSpan} rowSpan={rowSpan}>
				{children}
			</Table.Cell>
		),
};

export function NoteText({
	text,
	path,
}: {
	text: string;
	path?: string | undefined;
}): ReactElement {
	return (
		<div className={styles["text"]} data-selectable="">
			{path === undefined || /\.(?:md|markdown)$/iu.test(path) ? (
				<MarkdownEnginesProvider engines={{}}>
					<Markdown text={text} components={components} breaks />
				</MarkdownEnginesProvider>
			) : (
				<div className={styles["plain"]}>{text}</div>
			)}
		</div>
	);
}

function Path({ path }: { path: string }) {
	const start = path.lastIndexOf("/") + 1;
	return (
		<span className={styles["path"]}>
			{start > 0 && (
				<>
					{path.slice(0, start)}
					<wbr />
				</>
			)}
			{path.slice(start)}
		</span>
	);
}

/** A historical call shows the text at the time, and links to the current note. */
export function NotePath({
	path,
	conversation,
	metadata,
	link = true,
}: {
	path: string;
	conversation: ConversationKey | undefined;
	metadata?: string;
	link?: boolean;
}): ReactElement {
	const side = useSessionSide();
	const { t } = useMessages(messages);
	const metaId = useId();
	const label =
		metadata === undefined ? (
			<Path path={path} />
		) : (
			<span className={styles["receipt"]}>
				<Path path={path} />
				<span className={styles["meta"]} id={metaId}>
					{metadata}
				</span>
			</span>
		);
	return side === undefined || !link || !validateRelativeNotePath(path).ok ? (
		label
	) : (
		<button
			type="button"
			className={styles["open"]}
			aria-label={t("open", path)}
			aria-describedby={metadata === undefined ? undefined : metaId}
			onClick={() =>
				side.open(notesPane, conversation === undefined ? { path } : { conversation, path })
			}
		>
			<DescriptionIcon />
			{label}
		</button>
	);
}

function isDisplayed(element: Element | null): boolean {
	return element !== null && element.getClientRects().length > 0;
}

function notesOwnFocus(pane: Element | null, lastFocus: Element | null): boolean {
	const active = document.activeElement;
	return (
		pane?.contains(active) === true ||
		(active === document.body && lastFocus !== null && !isDisplayed(lastFocus))
	);
}

type HoldState =
	| { readonly kind: "loading" }
	| { readonly kind: "unavailable"; readonly why: string | undefined }
	| { readonly kind: "failed"; readonly error: string }
	| { readonly kind: "ready" };

function HoldMessage({
	hold,
	empty,
	closing,
	scope,
}: {
	hold: HoldState;
	empty: "missing" | "noNotes";
	closing: boolean;
	scope: "list" | "note";
}) {
	const { t } = useMessages(messages);
	switch (hold.kind) {
		case "loading":
			return t("loading");
		case "unavailable":
			return hold.why === undefined ? t("unavailable") : t("unavailableWhy", hold.why);
		case "failed":
			return scope === "note" ? t("noteFailed", hold.error) : t("notesFailed", hold.error);
		case "ready":
			if (closing) {
				return t("closing");
			}
			return t(empty === "noNotes" ? "noNotes" : "missing");
	}
}

function Reader({
	session,
	conversation,
	path,
	external,
	list,
	lastFocus,
	onBack,
}: {
	session: PaneProps["session"];
	conversation: PaneProps["conversation"];
	path: string;
	external: boolean;
	list: RefObject<HTMLElement | null>;
	lastFocus: RefObject<Element | null>;
	onBack: () => void;
}) {
	const { t } = useMessages(messages);
	const hold = useHeld(PosthorseNotes, { session, conversation: conversation, path }, ["note"]);
	const value = hold.kind === "ready" ? hold.held.data.note : null;
	const closing = value !== null && "closing" in value;
	const note = value !== null && "content" in value && value.exists ? value : undefined;
	const titleId = useId();
	const back = useRef<HTMLButtonElement>(null);
	const scroll = useRef<HTMLDivElement>(null);
	const shown = usePaneShown();
	const entered = useRef(false);
	const branch = useRef<"wide" | "narrow" | undefined>(undefined);
	useLayoutEffect(() => {
		const reader = scroll.current;
		const button = back.current;
		const pane = reader?.closest("[data-posthorse-notes-pane]");
		if (!shown || reader === null || button === null || pane === null || pane === undefined) {
			return;
		}
		const syncFocus = () => {
			if (!isDisplayed(reader)) {
				return;
			}
			const next = isDisplayed(button) ? "narrow" : "wide";
			if (!entered.current) {
				entered.current = true;
				if (next === "narrow") {
					button.focus();
				} else if (external || !isDisplayed(list.current)) {
					reader.focus();
				}
			} else if (
				branch.current !== next &&
				lastFocus.current !== null &&
				!isDisplayed(lastFocus.current) &&
				notesOwnFocus(pane, lastFocus.current)
			) {
				(next === "narrow" ? button : reader).focus();
			}
			branch.current = next;
		};
		syncFocus();
		const observer = new ResizeObserver(syncFocus);
		observer.observe(pane);
		return () => observer.disconnect();
	}, [external, lastFocus, list, shown]);
	return (
		<section className={styles["reader"]}>
			<header className={styles["header"]}>
				<IconButton
					ref={back}
					className={styles["back"]}
					aria-label={t("back")}
					onClick={onBack}
				>
					<ArrowBackIcon />
				</IconButton>
				<h2 id={titleId} className={styles["title"]} dir="auto">
					<Path path={path} />
					{note && (
						<span className={styles["meta"]}>
							{t("revision", note.version, note.bytes)}
						</span>
					)}
				</h2>
				{note && (
					<CopyButton
						value={note.content}
						aria-label={t("copy")}
						copiedLabel={t("copied")}
						errorLabel={t("copyFailed")}
						render={(props) => {
							const state =
								"data-copy-state" in props ? props["data-copy-state"] : undefined;
							let label = t("copy");
							if (state === "copied") {
								label = t("copied");
							} else if (state === "error") {
								label = t("copyFailed");
							}
							return <button {...props} aria-label={label} />;
						}}
					/>
				)}
			</header>
			<div
				ref={scroll}
				className={styles["scroll"]}
				role="region"
				// oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable note reader region must be keyboard-focusable for arrow and page scrolling (WCAG 2.2 SC 2.1.1).
				tabIndex={0}
				aria-labelledby={titleId}
			>
				{note ? (
					<NoteText text={note.content} path={path} />
				) : (
					<div
						className={styles["meta"]}
						role={hold.kind === "failed" ? "alert" : "status"}
						aria-live={hold.kind === "failed" ? undefined : "polite"}
					>
						<HoldMessage hold={hold} empty="missing" closing={closing} scope="note" />
					</div>
				)}
			</div>
		</section>
	);
}

function OtherConversationBanner({
	visible,
	onReturn,
}: {
	visible: boolean;
	onReturn: () => void;
}) {
	const { t } = useMessages(messages);
	if (!visible) {
		return null;
	}
	return (
		<header className={[styles["header"], styles["foreignNotes"]].join(" ")}>
			<span>{t("otherConversationNotes")}</span>
			<Button onClick={onReturn}>{t("returnToOwnNotes")}</Button>
		</header>
	);
}

type NoteTarget = Pick<PaneProps, "session" | "conversation"> & { readonly path: string };

function noteKey(session: PaneProps["session"], conversation: ConversationKey, path: string) {
	return `${session}/${conversation}/${path}`;
}

function returningRow(
	target: NoteTarget | undefined,
	session: PaneProps["session"],
	conversation: ConversationKey,
	seen: { key: string; paths: readonly string[] } | undefined,
	rows: ReadonlyMap<string, HTMLButtonElement>,
): HTMLButtonElement | undefined {
	if (target?.session !== session || target.conversation !== conversation) {
		return;
	}
	const key = noteKey(session, conversation, target.path);
	return nearestNoteRow(target.path, seen?.key === key ? seen.paths : [], rows);
}

export function NotesPane(props: PaneProps): ReactElement {
	const { session, conversation: ownConversation, route } = props;
	const { t } = useMessages(messages);
	const view = route.value;
	const selected = view?.path;
	const conversation = view?.conversation ?? ownConversation;
	const hold = useHeld(PosthorseNotes, { session, conversation, path: "" }, ["note"]);
	const value = hold.kind === "ready" ? hold.held.data.note : null;
	const closing = value !== null && "closing" in value;
	const index = value !== null && "entries" in value ? value : null;
	const entries = useMemo(() => index?.entries.toSorted(compareNoteIndexEntries) ?? [], [index]);
	const pane = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLElement>(null);
	const rows = useRef(new Map<string, HTMLButtonElement>());
	const previousTarget = useRef<NoteTarget | undefined>(undefined);
	const restoreFocus = useRef(false);
	const lastFocus = useRef<Element | null>(null);
	const selectedKey =
		selected === undefined ? undefined : noteKey(session, conversation, selected);
	const seen = useRef<{ key: string; paths: readonly string[] } | undefined>(undefined);
	const [openedFromListKey, setOpenedFromListKey] = useOpenedFromList(selectedKey);
	useLayoutEffect(() => {
		if (selected !== undefined && selectedKey !== undefined) {
			previousTarget.current = { session, conversation, path: selected };
			if (seen.current?.key !== selectedKey) {
				seen.current = undefined;
			}
			if (entries.some(({ path }) => path === selected)) {
				seen.current = { key: selectedKey, paths: entries.map(({ path }) => path) };
			} else if (index !== null && seen.current?.key === selectedKey) {
				// Historical links can open missing notes; a closing hold is not a deletion.
				restoreFocus.current = notesOwnFocus(pane.current, lastFocus.current);
				route.replace(conversation === ownConversation ? undefined : { conversation });
			}
			return;
		}
		const target = previousTarget.current;
		if (restoreFocus.current || shouldReturnFocus(target, pane.current, lastFocus.current)) {
			const row = returningRow(target, session, conversation, seen.current, rows.current);
			// The navigation element survives both the loading placeholder and the loaded rows.
			(row ?? list.current)?.focus();
		}
		previousTarget.current = undefined;
		seen.current = undefined;
		restoreFocus.current = false;
	}, [conversation, entries, index, ownConversation, route, selected, selectedKey, session]);
	const backToList = useCallback(() => {
		restoreFocus.current = true;
		route.replace(conversation === ownConversation ? undefined : { conversation });
	}, [conversation, ownConversation, route]);
	useEscapeKey(pane, selected !== undefined, backToList);
	return (
		<div
			className={styles["pane"]}
			data-posthorse-notes-pane=""
			ref={pane}
			onFocusCapture={(event) => {
				lastFocus.current = event.target;
			}}
			onBlurCapture={(event) => {
				if (
					event.relatedTarget instanceof Node &&
					event.relatedTarget !== document.body &&
					!event.currentTarget.contains(event.relatedTarget)
				) {
					lastFocus.current = null;
				}
			}}
		>
			<OtherConversationBanner
				visible={conversation !== ownConversation}
				onReturn={() => {
					restoreFocus.current = true;
					route.replace(undefined);
				}}
			/>
			<div className={styles["layout"]} data-reading={selected !== undefined}>
				<nav ref={list} tabIndex={-1} className={styles["list"]} aria-label={t("notes")}>
					{entries.length === 0 && (
						<div
							className={styles["empty"]}
							role={hold.kind === "failed" ? "alert" : "status"}
							aria-live={hold.kind === "failed" ? undefined : "polite"}
						>
							<HoldMessage
								hold={hold}
								empty="noNotes"
								closing={closing}
								scope="list"
							/>
						</div>
					)}
					{entries.map(({ path, version, bytes }) => (
						<button
							key={path}
							type="button"
							className={styles["row"]}
							aria-current={path === selected ? "true" : undefined}
							ref={(element) => {
								if (element === null) {
									rows.current.delete(path);
								} else {
									rows.current.set(path, element);
								}
							}}
							onClick={() => {
								setOpenedFromListKey(noteKey(session, conversation, path));
								route.go({ conversation, path });
							}}
						>
							<DescriptionIcon />
							<span className={styles["title"]}>
								<Path path={path} />
								<span className={styles["meta"]}>
									{t("revision", version, bytes)}
								</span>
							</span>
						</button>
					))}
				</nav>
				{selected !== undefined && selectedKey !== undefined && (
					<Reader
						session={session}
						conversation={conversation}
						key={selectedKey}
						path={selected}
						external={openedFromListKey !== selectedKey}
						list={list}
						lastFocus={lastFocus}
						onBack={backToList}
					/>
				)}
			</div>
		</div>
	);
}

function nearestNoteRow(
	path: string,
	previous: readonly string[],
	rows: ReadonlyMap<string, HTMLButtonElement>,
): HTMLButtonElement | undefined {
	const current = rows.get(path);
	const position = previous.indexOf(path);
	if (current !== undefined || position < 0) {
		return current;
	}
	for (let distance = 1; distance < previous.length; distance += 1) {
		const after = previous[position + distance];
		const before = previous[position - distance];
		const row =
			(after === undefined ? undefined : rows.get(after)) ??
			(before === undefined ? undefined : rows.get(before));
		if (row !== undefined) {
			return row;
		}
	}
	return undefined;
}

function shouldReturnFocus(
	target: NoteTarget | undefined,
	pane: Element | null,
	lastFocus: Element | null,
): boolean {
	return target !== undefined && notesOwnFocus(pane, lastFocus);
}

function useOpenedFromList(
	selectedKey: string | undefined,
): readonly [string | undefined, (key: string) => void] {
	const [openedKey, setOpenedKey] = useState<string | undefined>(undefined);
	const [trackedKey, setTrackedKey] = useState<string | undefined>(selectedKey);
	if (trackedKey !== selectedKey) {
		setTrackedKey(selectedKey);
		if (openedKey !== selectedKey) {
			setOpenedKey(undefined);
		}
	}
	return [openedKey, setOpenedKey];
}

function useEscapeKey(
	target: RefObject<HTMLElement | null>,
	active: boolean,
	onEscape: () => void,
): void {
	useEffect(() => {
		const element = target.current;
		if (element === null || !active) {
			return;
		}
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) {
				return;
			}
			event.preventDefault();
			onEscape();
		};
		element.addEventListener("keydown", handleKeyDown);
		return () => element.removeEventListener("keydown", handleKeyDown);
	}, [active, onEscape, target]);
}
