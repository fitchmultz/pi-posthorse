import type { Stats } from "node:fs";

type BoundedCacheOptions<Value = unknown> = {
	readonly maxEntries: number;
	readonly maxWeight?: number | undefined;
	readonly weight?: ((value: Value) => number) | undefined;
	readonly ttlMs?: number | undefined;
	readonly touchOnGet?: boolean | undefined;
	readonly now?: (() => number) | undefined;
};

type TimedEntry<Value> = {
	readonly value: Value;
	readonly expiresAt: number | undefined;
	readonly weight: number;
};

/**
 * Zero-dependency bounded Map cache supporting FIFO or LRU (`touchOnGet`) eviction and
 * optional monotonic TTL expiration and weighted capacity.
 */
export class BoundedCache<Key, Value> {
	readonly #entries = new Map<Key, TimedEntry<Value>>();
	readonly #maxEntries: number;
	readonly #maxWeight: number | undefined;
	readonly #weight: ((value: Value) => number) | undefined;
	readonly #ttlMs: number | undefined;
	readonly #touchOnGet: boolean;
	readonly #now: () => number;
	#totalWeight = 0;

	constructor(options: BoundedCacheOptions<Value>) {
		if (!Number.isFinite(options.maxEntries) || options.maxEntries < 0) {
			throw new RangeError("maxEntries must be a finite non-negative number.");
		}
		if (
			options.maxWeight !== undefined &&
			(!Number.isFinite(options.maxWeight) || options.maxWeight < 0)
		) {
			throw new RangeError("maxWeight must be a finite non-negative number.");
		}
		if (options.ttlMs !== undefined && !Number.isFinite(options.ttlMs)) {
			throw new RangeError("ttlMs must be a finite number.");
		}
		this.#maxEntries = Math.floor(options.maxEntries);
		this.#maxWeight = options.maxWeight;
		this.#weight = options.weight;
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
			this.#deleteEntry(key);
			return;
		}
		if (this.#touchOnGet) {
			this.#entries.delete(key);
			this.#entries.set(key, entry);
		}
		return entry.value;
	}

	set(key: Key, value: Value): void {
		if (this.#maxEntries === 0 || (this.#ttlMs !== undefined && this.#ttlMs <= 0)) {
			this.#deleteEntry(key);
			return;
		}
		const weight = this.#entryWeight(value);
		if (
			!Number.isFinite(weight) ||
			(this.#maxWeight !== undefined && weight > this.#maxWeight)
		) {
			return;
		}
		this.#deleteEntry(key);
		const now = this.#ttlMs === undefined ? undefined : this.#now();
		if (now !== undefined && this.#exceedsCapacity(weight)) {
			this.#purgeExpired(now);
		}
		while (this.#exceedsCapacity(weight)) {
			const oldest = this.#entries.keys().next();
			if (oldest.done === true) {
				break;
			}
			this.#deleteEntry(oldest.value);
		}
		this.#entries.set(key, {
			value,
			expiresAt:
				now === undefined || this.#ttlMs === undefined ? undefined : now + this.#ttlMs,
			weight,
		});
		this.#totalWeight += weight;
	}

	delete(key: Key): boolean {
		return this.#deleteEntry(key);
	}

	clear(): void {
		this.#entries.clear();
		this.#totalWeight = 0;
	}

	#exceedsCapacity(weight: number): boolean {
		return (
			this.#entries.size >= this.#maxEntries ||
			(this.#maxWeight !== undefined && this.#totalWeight + weight > this.#maxWeight)
		);
	}

	#purgeExpired(now: number): void {
		for (const [existingKey, entry] of this.#entries) {
			if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
				this.#deleteEntry(existingKey);
			}
		}
	}

	#entryWeight(value: Value): number {
		if (this.#weight === undefined) {
			return 1;
		}
		const weight = Math.ceil(this.#weight(value));
		if (!Number.isFinite(weight)) {
			return Infinity;
		}
		return weight > 0 ? weight : 1;
	}

	#deleteEntry(key: Key): boolean {
		const entry = this.#entries.get(key);
		if (entry === undefined) {
			return false;
		}
		this.#entries.delete(key);
		this.#totalWeight -= entry.weight;
		return true;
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

	constructor(
		options:
			| number
			| {
					readonly maxEntries: number;
					readonly maxWeight?: number | undefined;
					readonly weight?: ((value: Value) => number) | undefined;
			  },
	) {
		const settings = typeof options === "number" ? { maxEntries: options } : options;
		const weight = typeof options === "number" ? undefined : options.weight;
		this.#cache = new BoundedCache<string, StatEntry<Value>>({
			maxEntries: settings.maxEntries,
			maxWeight: typeof options === "number" ? undefined : options.maxWeight,
			weight: weight === undefined ? undefined : (entry) => weight(entry.value),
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
