import {
	Markdown,
	MarkdownEnginesProvider,
	imageLinks,
	type MarkdownComponents,
} from "@earendil-works/elanor-markdown/react";
import {
	CopyButton,
	Heading,
	IconButton,
	List,
	Table,
	Tooltip,
} from "@earendil-works/elanor-react";
import {
	ArrowBackIcon,
	CheckIcon,
	DescriptionIcon,
	plugin,
	useHeld,
	useMessages,
	useNarrowViewport,
} from "@earendil-works/pi-roam/v1/web";
import { type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactElement, useId, useLayoutEffect, useRef } from "react";
import { PosthorseNotes } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./posthorse.module.css";

type PaneProps = SidePartProps<string | undefined>;
export const notesPane = plugin("posthorse").sidePart<string | undefined>("notes");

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
	tableCell: ({ head, align, children }) =>
		head ? (
			<Table.HeaderCell scope="col" align={align ?? "start"}>
				{children}
			</Table.HeaderCell>
		) : (
			<Table.Cell align={align ?? "start"}>{children}</Table.Cell>
		),
};

export function NoteText({ text, path }: { text: string; path?: string }): ReactElement {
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
export function NotePath({ path, metadata }: { path: string; metadata?: string }): ReactElement {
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
	return side === undefined ? (
		label
	) : (
		<button
			type="button"
			className={styles.open}
			aria-label={t("open", path)}
			aria-describedby={metadata === undefined ? undefined : metaId}
			onClick={() => side.open(notesPane, path)}
		>
			<DescriptionIcon />
			{label}
		</button>
	);
}

function ActionTip({ label, children }: { label: string; children: ReactElement }) {
	return (
		<Tooltip.Root disabled={useNarrowViewport()}>
			<Tooltip.Trigger render={children} />
			<Tooltip.Portal>
				<Tooltip.Positioner>
					<Tooltip.Popup>{label}</Tooltip.Popup>
				</Tooltip.Positioner>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

function emptyMessage(kind: string, empty: "missing" | "noNotes") {
	if (kind === "ready") {
		return empty;
	}
	return kind === "loading" ? "loading" : "unavailable";
}

function Reader({ session, conversation, route, path }: PaneProps & { path: string }) {
	const { t } = useMessages(messages);
	const hold = useHeld(PosthorseNotes, { session, conversation, path }, ["note"]);
	const value = hold.kind === "ready" ? hold.held.data.note : null;
	const note = value !== null && "content" in value && value.exists ? value : undefined;
	const back = useRef<HTMLButtonElement>(null);
	const scroll = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const button = back.current;
		if (button !== null && button.getClientRects().length > 0) {
			button.focus();
		} else {
			scroll.current?.focus();
		}
	}, []);
	return (
		<section className={styles.reader} aria-label={path}>
			<header className={styles.header}>
				<IconButton
					ref={back}
					className={styles.back}
					aria-label={t("back")}
					onClick={() => route.go(undefined)}
				>
					<ArrowBackIcon />
				</IconButton>
				<div className={styles.title} data-selectable="">
					<Path path={path} />
					{note && (
						<span className={styles.meta}>
							{t("revision", note.version, note.bytes)}
						</span>
					)}
				</div>
				{note && (
					<ActionTip label={t("copy")}>
						<CopyButton
							value={note.content}
							aria-label={t("copy")}
							copiedLabel={t("copied")}
							render={(props) => (
								<button
									{...props}
									aria-label={
										"data-copy-state" in props &&
										props["data-copy-state"] === "copied"
											? t("copied")
											: t("copy")
									}
								/>
							)}
						/>
					</ActionTip>
				)}
			</header>
			<div ref={scroll} className={styles.scroll} tabIndex={0}>
				{note ? (
					<NoteText text={note.content} path={path} />
				) : (
					<div className={styles.meta}>{t(emptyMessage(hold.kind, "missing"))}</div>
				)}
			</div>
		</section>
	);
}

export function NotesPane(props: PaneProps): ReactElement {
	const { session, conversation, route } = props;
	const { t } = useMessages(messages);
	const hold = useHeld(PosthorseNotes, { session, conversation, path: "" }, ["note"]);
	const index = hold.kind === "ready" ? hold.held.data.note : null;
	const entries =
		index !== null && "entries" in index
			? index.entries.toSorted((a, b) =>
					a.updatedAt === b.updatedAt
						? a.path.localeCompare(b.path)
						: b.updatedAt - a.updatedAt,
				)
			: [];
	const list = useRef<HTMLElement>(null);
	const last = useRef<HTMLButtonElement | null>(null);
	const selected = route.value;
	const reading = useRef(false);
	const seen = useRef<string | undefined>(undefined);
	const listed = entries.some((entry) => entry.path === selected);
	useLayoutEffect(() => {
		// Return only when a listed note disappears. A historical link may already
		// be missing. Wait for the list change so focus can't return to a stale row.
		if (hold.kind === "ready") {
			if (selected !== undefined && seen.current === selected && !listed) {
				route.replace(undefined);
			}
			seen.current = listed ? selected : undefined;
		}
	}, [hold.kind, selected, listed, route]);
	useLayoutEffect(() => {
		if (reading.current && selected === undefined) {
			const target =
				last.current?.isConnected === true
					? last.current
					: (list.current?.querySelector("button") ?? list.current);
			target?.focus();
			last.current = null;
		}
		reading.current = selected !== undefined;
	}, [selected]);
	return (
		<div className={styles.pane}>
			<div className={styles.layout} data-reading={selected !== undefined}>
				<nav ref={list} tabIndex={-1} className={styles.list} aria-label={t("notes")}>
					{entries.length === 0 && (
						<div className={styles.empty}>{t(emptyMessage(hold.kind, "noNotes"))}</div>
					)}
					{entries.map(({ path, version, bytes }) => (
						<button
							key={path}
							type="button"
							className={styles.row}
							aria-current={path === selected}
							onClick={(event) => {
								last.current = event.currentTarget;
								route.go(path);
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
				{selected !== undefined && <Reader {...props} key={selected} path={selected} />}
			</div>
		</div>
	);
}
