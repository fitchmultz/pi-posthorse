/** Coding-agent extensions register synchronously on this event. */
export const NOTES_ARCHIVE_RESOLVE_EVENT = "pi-posthorse:resolve-notes-archive";
/** Short name under Roam's "posthorse" plugin namespace, version 1. */
export const NOTES_ARCHIVE_REGISTRY_KEY = "notes-archive";

export type NotesArchiveHit = {
	scope: string;
	path: string;
	project?: string;
	device?: string;
	snippet: string;
	updatedAt?: string;
	sizeBytes?: number;
	readOnly?: boolean;
	provenance?: string;
	/** Absolute path to the same file on this device, when known. */
	localPath?: string;
};

export type NotesArchiveSearchResult = {
	hits: NotesArchiveHit[];
	total?: number;
	truncated?: boolean;
	notice?: string;
};

export type NotesArchiveReadResult = {
	content: string;
	totalChars?: number;
	nextOffset?: number;
	header?: string;
	scope: string;
	path: string;
};

/** Supply a non-empty scope prefix (including its delimiter) or a matching predicate. */
export type NotesArchiveProvider = {
	search: (params: {
		query: string;
		limit: number;
		/** Absolute notes storage root in the coding agent; unavailable in Durable and Roam. */
		localRoot?: string;
		scope?: string;
		signal?: AbortSignal;
	}) => Promise<NotesArchiveSearchResult>;
	/** Read a page, with offsets and limits in UTF-16 code units. */
	read: (params: {
		scope: string;
		path: string;
		offset?: number;
		limit?: number;
		signal?: AbortSignal;
	}) => Promise<NotesArchiveReadResult | null>;
	list?: (params: {
		scope?: string;
		path?: string;
		limit?: number;
		offset?: number;
		signal?: AbortSignal;
	}) => Promise<{ text: string } | null>;
} & (
	| { scheme: string; handlesScope?: (scope: string) => boolean }
	| { scheme?: string; handlesScope: (scope: string) => boolean }
);

export type NotesArchiveResolveRequest = {
	register: (provider: NotesArchiveProvider) => void;
};
