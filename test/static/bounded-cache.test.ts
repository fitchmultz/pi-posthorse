import assert from "node:assert/strict";
import { test } from "node:test";
import { BoundedCache, type FileStatFingerprint, StatCache } from "../../src/bounded-cache.ts";

function fakeStat(overrides: Partial<FileStatFingerprint> = {}): FileStatFingerprint {
	return {
		dev: 1,
		ino: 100,
		size: 512,
		mtimeMs: 1_000,
		ctimeMs: 1_000,
		...overrides,
	};
}

await test("BoundedCache enforces FIFO and LRU eviction caps", () => {
	const fifo = new BoundedCache<string, number>({ maxEntries: 2 });
	fifo.set("a", 1);
	fifo.set("b", 2);
	assert.equal(fifo.get("a"), 1);
	fifo.set("c", 3);
	assert.equal(fifo.get("a"), undefined, "FIFO evicts oldest insertion even after read");
	assert.equal(fifo.get("b"), 2);
	assert.equal(fifo.get("c"), 3);

	const lru = new BoundedCache<string, number>({ maxEntries: 2, touchOnGet: true });
	lru.set("a", 1);
	lru.set("b", 2);
	assert.equal(lru.get("a"), 1);
	lru.set("c", 3);
	assert.equal(lru.get("a"), 1, "LRU keeps recently read entry");
	assert.equal(lru.get("b"), undefined, "LRU evicts least recently used entry");
	assert.equal(lru.get("c"), 3);
	assert.equal(lru.size, 2);

	const nullableKeys = new BoundedCache<string | undefined, number>({ maxEntries: 1 });
	nullableKeys.set(undefined, 10);
	nullableKeys.set("next", 20);
	assert.equal(nullableKeys.size, 1);
	assert.equal(nullableKeys.get(undefined), undefined);
	assert.equal(nullableKeys.get("next"), 20);
});

await test("BoundedCache expires entries using injected monotonic clock", () => {
	let clock = 100;
	const cache = new BoundedCache<string, string>({
		maxEntries: 4,
		ttlMs: 50,
		now: () => clock,
	});
	cache.set("k", "v1");
	assert.equal(cache.get("k"), "v1");
	clock = 149;
	assert.equal(cache.get("k"), "v1");
	clock = 150;
	assert.equal(cache.get("k"), undefined);
	assert.equal(cache.size, 0);
});

await test("StatCache validates file metadata, preserves cached undefined, and evicts LRU", () => {
	const cache = new StatCache<string | undefined>(2);
	const statA = fakeStat({ ino: 1, size: 10 });
	const statB = fakeStat({ ino: 2, size: 20 });
	const statC = fakeStat({ ino: 3, size: 30 });

	cache.set("a", statA, undefined);
	cache.set("b", statB, "B");
	assert.deepEqual(cache.get("a", statA), { value: undefined });
	// Reading "a" refreshed it, so inserting "c" evicts "b".
	cache.set("c", statC, "C");
	assert.equal(cache.get("b", statB), undefined);
	assert.deepEqual(cache.get("a", statA), { value: undefined });
	assert.deepEqual(cache.get("c", statC), { value: "C" });
	// Changing size invalidates the cached entry.
	assert.equal(cache.get("c", fakeStat({ ino: 3, size: 31 })), undefined);
});

await test("BoundedCache and StatCache enforce weighted capacity", () => {
	const weighted = new BoundedCache<string, number>({
		maxEntries: 10,
		maxWeight: 5,
		weight: (value) => value,
		touchOnGet: true,
	});
	weighted.set("a", 2);
	weighted.set("b", 3);
	assert.equal(weighted.get("a"), 2);
	weighted.set("c", 1);
	assert.equal(weighted.get("b"), undefined, "weight eviction removes the LRU entry");
	assert.equal(weighted.get("a"), 2);
	assert.equal(weighted.get("c"), 1);
	weighted.set("oversized", 6);
	assert.equal(weighted.get("oversized"), undefined);
	assert.equal(weighted.get("a"), 2);
	assert.equal(weighted.get("c"), 1);
	weighted.delete("a");
	weighted.set("d", 4);
	assert.equal(weighted.get("c"), 1);
	assert.equal(weighted.get("d"), 4);
	weighted.clear();
	weighted.set("e", 5);
	assert.equal(weighted.get("e"), 5);

	const stats = new StatCache<number>({ maxEntries: 10, maxWeight: 5, weight: (value) => value });
	const statA = fakeStat({ ino: 1 });
	const statB = fakeStat({ ino: 2 });
	const statC = fakeStat({ ino: 3 });
	stats.set("a", statA, 2);
	stats.set("b", statB, 3);
	assert.deepEqual(stats.get("a", statA), { value: 2 });
	stats.set("c", statC, 1);
	assert.equal(stats.get("b", statB), undefined);
	assert.deepEqual(stats.get("a", statA), { value: 2 });
	assert.deepEqual(stats.get("c", statC), { value: 1 });
});

await test("BoundedCache purges expired entries before evicting live ones and rejects non-finite weights", () => {
	let clock = 100;
	const ttlByCount = new BoundedCache<string, string>({
		maxEntries: 2,
		ttlMs: 50,
		touchOnGet: true,
		now: () => clock,
	});
	ttlByCount.set("first", "v1");
	clock = 120;
	ttlByCount.set("second", "v2");
	// Touch "first" so it is newer in LRU order than "second", yet "first" expires first at t=150.
	assert.equal(ttlByCount.get("first"), "v1");
	clock = 160;
	// At t=160, "first" (expiresAt=150) is expired while "second" (expiresAt=170) is still live.
	ttlByCount.set("third", "v3");
	assert.equal(
		ttlByCount.get("second"),
		"v2",
		"live entry must survive when an expired entry can be purged",
	);
	assert.equal(ttlByCount.get("third"), "v3");
	assert.equal(ttlByCount.size, 2);

	clock = 100;
	const ttlByWeight = new BoundedCache<string, number>({
		maxEntries: 10,
		maxWeight: 5,
		weight: (value) => value,
		ttlMs: 50,
		now: () => clock,
	});
	ttlByWeight.set("expired", 3);
	clock = 130;
	ttlByWeight.set("live", 2);
	clock = 160;
	ttlByWeight.set("incoming", 3);
	assert.equal(ttlByWeight.get("live"), 2);
	assert.equal(ttlByWeight.get("incoming"), 3);
	assert.equal(ttlByWeight.size, 2);

	const weighted = new BoundedCache<string, number>({
		maxEntries: 4,
		maxWeight: 10,
		weight: (value) => value,
	});
	weighted.set("valid", 3);
	weighted.set("inf", Number.POSITIVE_INFINITY);
	weighted.set("ninf", Number.NEGATIVE_INFINITY);
	weighted.set("nan", Number.NaN);
	assert.equal(weighted.get("valid"), 3);
	assert.equal(weighted.get("inf"), undefined);
	assert.equal(weighted.get("ninf"), undefined);
	assert.equal(weighted.get("nan"), undefined);
	assert.equal(weighted.size, 1);

	const unweightedCap = new BoundedCache<string, number>({
		maxEntries: 4,
		weight: (value) => value,
	});
	unweightedCap.set("nan", Number.NaN);
	unweightedCap.set("inf", Number.POSITIVE_INFINITY);
	unweightedCap.set("ok", 0);
	assert.equal(unweightedCap.size, 1);
	assert.equal(unweightedCap.get("ok"), 0);
});

await test("BoundedCache preserves existing entries on rejected replacements and enforces zero/TTL/finite bounds", () => {
	const preserve = new BoundedCache<string, number>({
		maxEntries: 2,
		maxWeight: 5,
		weight: (value) => value,
	});
	preserve.set("a", 2);
	preserve.set("b", 3);
	preserve.set("a", Number.NaN);
	preserve.set("a", Number.POSITIVE_INFINITY);
	preserve.set("a", 6);
	assert.equal(preserve.size, 2);
	assert.equal(preserve.get("a"), 2);
	assert.equal(preserve.get("b"), 3);

	const zeroCap = new BoundedCache<string, number>({ maxEntries: 0 });
	zeroCap.set("a", 1);
	zeroCap.set("b", 2);
	assert.equal(zeroCap.size, 0);
	assert.equal(zeroCap.get("a"), undefined);
	assert.equal(zeroCap.get("b"), undefined);

	for (const ttlMs of [0, -10]) {
		const immediateExpiry = new BoundedCache<string, number>({
			maxEntries: 2,
			ttlMs,
			now: () => 100,
		});
		immediateExpiry.set("a", 1);
		assert.equal(immediateExpiry.size, 0);
		assert.equal(immediateExpiry.get("a"), undefined);
	}

	for (const invalid of [
		{ maxEntries: Number.NaN },
		{ maxEntries: Number.POSITIVE_INFINITY },
		{ maxEntries: -1 },
		{ maxEntries: 2, maxWeight: Number.NaN },
		{ maxEntries: 2, maxWeight: Number.POSITIVE_INFINITY },
		{ maxEntries: 2, maxWeight: -1 },
		{ maxEntries: 2, ttlMs: Number.NaN },
		{ maxEntries: 2, ttlMs: Number.POSITIVE_INFINITY },
		{ maxEntries: 2, ttlMs: Number.NEGATIVE_INFINITY },
	]) {
		assert.throws(() => new BoundedCache<string, number>(invalid), RangeError);
	}
});
