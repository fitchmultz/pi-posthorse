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
	readonly agentDir?: string | undefined;
	/** Raw-text needles; files without any of them are skipped. */
	readonly needles?: readonly string[] | undefined;
};

export type SessionListing = { readonly dirs: string[]; readonly files: string[] };
