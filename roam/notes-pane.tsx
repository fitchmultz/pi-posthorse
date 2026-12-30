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
import { type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactElement, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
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
		const [first, ...rest] = segments;
		const marked = first?.startsWith(CONVERSATION_MARKER) === true;
		const conversation = marked ? first.slice(CONVERSATION_MARKER.length) : undefined;
		if (conversation !== undefined && !isConversationKey(conversation)) {
			return { value: undefined, inner: [] };
		}
		const path = (marked ? rest : segments).filter((part) => part.length > 0).join("/");
		const note = validateRelativeNotePath(path);
		if (conversation !== undefined) {
			return {
				value: note.ok ? { conversation, path: note.path } : { conversation },
				inner: [],
			};
		}
		return { value: note.ok ? { path: note.path } : undefined, inner: [] };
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
			<List.Item className={styles.task} dir="auto" id={id}>
				<span
					role="checkbox"
					aria-labelledby={id}
					aria-readonly="true"
					aria-checked={task.checked}
					className={styles.tick}
				>
					{task.checked && <CheckIcon />}
				</span>
				{children}
			</List.Item>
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
		<div className={styles.text} data-selectable="">
			{path === undefined || /\.(?:md|markdown)$/iu.test(path) ? (
				<MarkdownEnginesProvider engines={{}}>
					<Markdown text={text} components={components} breaks />
				</MarkdownEnginesProvider>
			) : (
				<div className={styles.plain}>{text}</div>
			)}
		</div>
	);
}

function Path({ path }: { path: string }) {
	const start = path.lastIndexOf("/") + 1;
	return (
		<span className={styles.path}>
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
			<span className={styles.receipt}>
				<Path path={path} />
				<span className={styles.meta} id={metaId}>
					{metadata}
				</span>
			</span>
		);
	return side === undefined || !link || !validateRelativeNotePath(path).ok ? (
		label
	) : (
		<button
			type="button"
			className={styles.open}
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

function notesOwnFocus(
	pane: HTMLElement | null,
	active: Element | null,
	focused: boolean,
): boolean {
	return (
		(pane !== null && active !== null && pane.contains(active)) ||
		(focused && (active === null || active === document.body))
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
	onBack,
}: {
	session: PaneProps["session"];
	conversation: PaneProps["conversation"];
	path: string;
	external: boolean;
	list: RefObject<HTMLElement | null>;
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
	useLayoutEffect(() => {
		// Focus follows navigation to a note, never a later live update of the same note.
		const button = back.current;
		const listShown = list.current !== null && list.current.getClientRects().length > 0;
		if (button !== null && button.getClientRects().length > 0) {
			button.focus();
		} else if (external || !listShown) {
			scroll.current?.focus();
		}
	}, [path, conversation, external, list]);
	return (
		<section className={styles.reader} aria-labelledby={titleId}>
			<header className={styles.header}>
				<IconButton
					ref={back}
					className={styles.back}
					aria-label={t("back")}
					onClick={onBack}
				>
					<ArrowBackIcon />
				</IconButton>
				<h2 id={titleId} className={styles.title} dir="auto">
					<Path path={path} />
					{note && (
						<span className={styles.meta}>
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
			<div ref={scroll} className={styles.scroll} tabIndex={0} aria-labelledby={titleId}>
				{note ? (
					<NoteText text={note.content} path={path} />
				) : (
					<div
						className={styles.meta}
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
		<header className={[styles.header, styles.foreignNotes].join(" ")}>
			<span>{t("otherConversationNotes")}</span>
			<Button onClick={onReturn}>{t("returnToOwnNotes")}</Button>
		</header>
	);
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
	const liveIndex = index !== null;
	const entries = index?.entries.toSorted(compareNoteIndexEntries) ?? [];
	const pane = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLElement>(null);
	const empty = useRef<HTMLDivElement>(null);
	const rows = useRef(new Map<string, HTMLButtonElement>());
	const previousPath = useRef<string | undefined>(undefined);
	const restoreFocus = useRef(false);
	const paneFocused = useRef(false);
	const selectedKey = selected === undefined ? undefined : `${conversation}/${selected}`;
	const seen = useRef<string | undefined>(undefined);
	const reading = useRef(false);
	const [openedFromList, setOpenedFromList] = useState<string | null>(null);
	const listed = entries.some((entry) => entry.path === selected);
	useLayoutEffect(() => {
		// Return only when a listed note disappears from a live index. A historical link
		// may already be missing, and closing replaces the index without deleting the note.
		if (liveIndex) {
			if (selectedKey !== undefined && seen.current === selectedKey && !listed) {
				const active = document.activeElement;
				restoreFocus.current = notesOwnFocus(pane.current, active, paneFocused.current);
				route.replace(conversation === ownConversation ? undefined : { conversation });
			}
			seen.current = listed ? selectedKey : undefined;
		}
	}, [liveIndex, selectedKey, listed, route, conversation, ownConversation]);
	useLayoutEffect(() => {
		if (selected !== undefined) {
			previousPath.current = selected;
		}
	}, [selected]);
	useLayoutEffect(() => {
		if (openedFromList !== null && openedFromList !== selectedKey) {
			setOpenedFromList(null);
		}
	}, [openedFromList, selectedKey]);
	useLayoutEffect(() => {
		const wasReading = reading.current;
		if ((wasReading || restoreFocus.current) && selected === undefined) {
			const owned = notesOwnFocus(pane.current, document.activeElement, paneFocused.current);
			if (restoreFocus.current || owned) {
				focusNoteList(previousPath.current, rows.current, empty.current, list.current);
			}
			restoreFocus.current = false;
		}
		reading.current = selected !== undefined;
	}, [selected, conversation]);
	const backToList = () => {
		restoreFocus.current = true;
		route.replace(conversation === ownConversation ? undefined : { conversation });
	};
	return (
		<div
			className={styles.pane}
			ref={pane}
			onFocusCapture={() => {
				paneFocused.current = true;
			}}
			onBlurCapture={(event) => {
				paneFocused.current =
					event.relatedTarget instanceof Node &&
					event.currentTarget.contains(event.relatedTarget);
			}}
			onKeyDown={(event) => {
				if (selected === undefined || event.key !== "Escape" || event.defaultPrevented) {
					return;
				}
				event.preventDefault();
				backToList();
			}}
		>
			<OtherConversationBanner
				visible={conversation !== ownConversation}
				onReturn={() => {
					restoreFocus.current = true;
					previousPath.current = undefined;
					route.replace(undefined);
				}}
			/>
			<div className={styles.layout} data-reading={selected !== undefined}>
				<nav ref={list} tabIndex={-1} className={styles.list} aria-label={t("notes")}>
					{entries.length === 0 && (
						<div
							ref={empty}
							tabIndex={-1}
							className={styles.empty}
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
							className={styles.row}
							aria-current={path === selected ? "true" : undefined}
							ref={(element) => {
								if (element === null) {
									rows.current.delete(path);
								} else {
									rows.current.set(path, element);
								}
							}}
							onClick={() => {
								setOpenedFromList(`${conversation}/${path}`);
								route.go({ conversation, path });
							}}
						>
							<DescriptionIcon />
							<span className={styles.title}>
								<Path path={path} />
								<span className={styles.meta}>{t("revision", version, bytes)}</span>
							</span>
						</button>
					))}
				</nav>
				{selected !== undefined && (
					<Reader
						session={session}
						conversation={conversation}
						key={`${conversation}/${selected}`}
						path={selected}
						external={openedFromList !== selectedKey}
						list={list}
						onBack={backToList}
					/>
				)}
			</div>
		</div>
	);
}

function focusNoteList(
	path: string | undefined,
	rows: ReadonlyMap<string, HTMLButtonElement>,
	empty: HTMLDivElement | null,
	list: HTMLElement | null,
): void {
	const row = path === undefined ? undefined : rows.get(path);
	const target =
		row?.isConnected === true ? row : (empty ?? list?.querySelector("button") ?? list);
	target?.focus();
}
