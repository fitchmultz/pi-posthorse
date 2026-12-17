import type { FileStatFingerprint } from "./bounded-cache.ts";
export type SessionFile = {
	readonly info: FileStatFingerprint;
	readonly file: string;
};

export type SessionHeaderInfo = {
	readonly id: string;
	readonly cwd?: string | undefined;
	readonly parentSession?: string | undefined;
};

export type SessionScope = {
	readonly dir: string;
	readonly cwd: string;
	readonly currentFile?: string | undefined;
	/** Scan this journal without using its location, parent or descendants to discover peers. */
	readonly detachedCurrentFile?: string | undefined;
	readonly currentSessionId?: string | undefined;
	readonly parentSession?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly fileKey?: string | undefined;
	/** Raw-text needles; files without any of them are skipped. */
	readonly needles?: readonly string[] | undefined;
};

export type SessionListing = { readonly dirs: string[]; readonly files: string[] };

export type ArchiveRow = {
	readonly start: number;
	readonly end: number;
	readonly window: string;
	readonly message: boolean;
	/** Edits may target a visible entry not named in their prefix. */
	readonly visibleId: string | undefined;
};
export type ArchiveOffsets = {
	readonly starts: readonly number[];
	readonly info: FileStatFingerprint;
	readonly rows?: ReadonlyMap<number, ArchiveRow>;
};
export type Candidates = Map<string, ArchiveOffsets | undefined>;

export type ArchiveCache = {
	readonly unchangedRoot: (file: string) => boolean;
	readonly header: (
		path: string,
		info: FileStatFingerprint,
	) => { value: SessionHeaderInfo | undefined } | undefined;
	readonly saveHeader: (
		path: string,
		info: FileStatFingerprint,
		header: SessionHeaderInfo | undefined,
	) => void;
	readonly listing: (path: string, info: FileStatFingerprint) => SessionListing | undefined;
	readonly saveListing: (
		path: string,
		info: FileStatFingerprint,
		listing: SessionListing,
	) => void;
	readonly finishDiscovery: () => void;
	readonly filter: (
		files: readonly SessionFile[],
		needles: readonly string[],
		signal?: AbortSignal,
	) => Promise<Candidates | undefined>;
	readonly close: () => void;
};
