import type { Stats } from "node:fs";

export type BoundedCacheOptions = {
	readonly maxEntries: number;
	readonly ttlMs?: number | undefined;
	readonly touchOnGet?: boolean | undefined;
	readonly now?: (() => number) | undefined;
};

type TimedEntry<Value> = {
	readonly value: Value;
	readonly expiresAt: number | undefined;
};

/**
 * Zero-dependency bounded Map cache supporting FIFO or LRU (`touchOnGet`) eviction and
 * optional monotonic TTL expiration.
 */
export class BoundedCache<Key, Value> {
	readonly #entries = new Map<Key, TimedEntry<Value>>();
	readonly #maxEntries: number;
	readonly #ttlMs: number | undefined;
	readonly #touchOnGet: boolean;
	readonly #now: () => number;

	constructor(options: BoundedCacheOptions) {
		this.#maxEntries = Math.max(1, options.maxEntries);
		this.#ttlMs = options.ttlMs;
		this.#touchOnGet = options.touchOnGet === true;
		this.#now = options.now ?? (() => performance.now());
	}

	get size(): number {
		return this.#entries.size;
	}

	get(key: Key): Value | undefined {
		const entry = this.#entries.get(key);
		if (entry === undefined) {
			return;
		}
		if (entry.expiresAt !== undefined && entry.expiresAt <= this.#now()) {
			this.#entries.delete(key);
			return;
		}
		if (this.#touchOnGet) {
			this.#entries.delete(key);
			this.#entries.set(key, entry);
		}
		return entry.value;
	}

	set(key: Key, value: Value): void {
		this.#entries.delete(key);
		if (this.#entries.size >= this.#maxEntries) {
			const oldest = this.#entries.keys().next();
			if (oldest.done !== true) {
				this.#entries.delete(oldest.value);
			}
		}
		this.#entries.set(key, {
			value,
			expiresAt: this.#ttlMs === undefined ? undefined : this.#now() + this.#ttlMs,
		});
	}

	delete(key: Key): boolean {
		return this.#entries.delete(key);
	}

	clear(): void {
		this.#entries.clear();
	}
}

export type FileStatFingerprint = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;

type StatEntry<Value> = FileStatFingerprint & {
	readonly value: Value;
};

export function matchesStat(entry: FileStatFingerprint, info: FileStatFingerprint): boolean {
	return (
		entry.dev === info.dev &&
		entry.ino === info.ino &&
		entry.size === info.size &&
		entry.mtimeMs === info.mtimeMs &&
		entry.ctimeMs === info.ctimeMs
	);
}

/** Bounded LRU cache validating entries against file stat metadata (preserving cached `undefined`). */
export class StatCache<Value> {
	readonly #cache: BoundedCache<string, StatEntry<Value>>;

	constructor(maxEntries: number) {
		this.#cache = new BoundedCache<string, StatEntry<Value>>({
			maxEntries,
			touchOnGet: true,
		});
	}

	get(key: string, info: FileStatFingerprint): { readonly value: Value } | undefined {
		const entry = this.#cache.get(key);
		if (entry === undefined) {
			return;
		}
		if (matchesStat(entry, info)) {
			return { value: entry.value };
		}
		this.#cache.delete(key);
		return;
	}

	set(key: string, info: FileStatFingerprint, value: Value): void {
		this.#cache.set(key, {
			dev: info.dev,
			ino: info.ino,
			size: info.size,
			mtimeMs: info.mtimeMs,
			ctimeMs: info.ctimeMs,
			value,
		});
	}

	delete(key: string): boolean {
		return this.#cache.delete(key);
	}

	clear(): void {
		this.#cache.clear();
	}
}
