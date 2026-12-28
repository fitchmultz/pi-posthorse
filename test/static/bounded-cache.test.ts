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
