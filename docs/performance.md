# Performance

Historical benchmark workloads, medians, and caveats referenced by [`CHANGELOG.md`](../CHANGELOG.md).

## Project archive search, 2026-12-17 (PPH-231)

The persisted SQLite index reduced median search time on a snapshot of 2,500 real journals in
317 directories (6.24 GB total; 25 eligible journals, 244.8 MB). **Only the warm median met
the 15 ms target.** The first search with no database took 17.29 s to populate it on a miss.
That one-time build is excluded from the table. The resulting contentless index occupied 97 MiB.

| Process state                   | p50, ms | p95, ms | p99, ms | Range of run medians, ms |
| ------------------------------- | ------: | ------: | ------: | -----------------------: |
| Fresh, before                   |   82.96 |  298.94 |  324.03 |             74.11–119.19 |
| Fresh, persisted index          |   25.26 |  107.37 |  168.34 |              23.97–35.21 |
| Repeated query, before          |   18.68 |  164.54 |  189.17 |              18.47–22.11 |
| Repeated query, persisted index |   14.64 |   87.44 |  149.07 |              13.82–19.98 |

On Apple Silicon macOS (APFS, Node 26.15.0), eight runs of 25 queries alternated the order
of the base (`d31e2b3`) and indexed versions. Each pair started two fresh processes and repeated
the same query once in each. Timings include project discovery, search and first-page rendering
with an empty active projection, not Node startup or module loading. All 400 paired page
comparisons matched byte for byte. Percentiles are nearest ranks across 200 requests per row;
p99 has only two observations above it. File-system caches were not flushed. This was a shared
machine, not an isolated latency test.

Checking unrelated files for in-place fork changes still costs one stat per journal. In a separate
probe, stat alone took 80–91 ms across 21,264 files on a larger live tree. An unchanged directory
does not establish an unchanged header. Common fragments also select many lines for exact
verification. Neither warm nor fresh timing here predicts a sub-15 ms search on that larger tree.

## Active-history search, 2026-10-24

Registered `history` avoids re-converting unrelated active entries: on a generated 37.2 MB v3 session (12,290 entries, 5 alternating process pairs on Linux x64, Node 24.22.1, official Pi 1.4.0), median executor times dropped from `284.27` → `158.57` ms (no match), `211.49` → `126.12` ms (first matching page), and `210.13` → `116.77` ms (second matching page), with no-match live-heap growth at return dropping from `90.6` → `50.4` MB ([final evidence `32230f5`](https://github.com/fitchmultz/pi-posthorse/blob/32230f506403a6b17732e5f9d78fb661523ea17b/.evidence/issue-102-final-measurements.tar.gz), [initial evidence `1ac8258`](https://github.com/fitchmultz/pi-posthorse/blob/1ac82580b08b91cbee16113dda44cede9b76687b/.evidence/issue-102-measurements.tar.gz)). Branch scanning remains linear without a persistent cache, and synthetic Linux numbers do not predict macOS or private-journal timings.

## Notes listing responsiveness, 2026-10-29

Notes `list`, folder reads, and `search` switched from synchronous filesystem walks and single-step row formatting to async Node `fs` batches (up to 64 `stat`s per subfolder segment) and event-loop-yielded row formatting so cancellation stops mid-walk and large trees stop freezing Pi. Measured on a generated 212,751-note tree (~100 short notes/folder) on Apple M5 Pro (18 cores, macOS 27.0.1 APFS, Node 24.22.1, official Pi 1.3.0, shared host load 27–30; 3 alternating runs each):

| Call                      | Before total, ms     | Before CPU, ms       | Before longest pause | After total, ms      | After CPU, ms        | After longest pause |
| ------------------------- | -------------------- | -------------------- | -------------------- | -------------------- | -------------------- | ------------------- |
| `list`, 212,751 notes     | 4,326 [3,229, 6,126] | 3,145 [3,029, 3,785] | whole call           | 2,913 [2,899, 3,071] | 7,288 [7,104, 7,335] | 16–18 ms            |
| Folder read, 10,000 notes | 170 [137, 193]       | 188 [159, 209]       | whole call           | 140 [85, 145]        | 375 [199, 380]       | 8–9 ms              |

Caveats: the gain is responsiveness rather than proven wall-clock speedup on a loaded host, and worker-thread `fs` calls used ~2× total CPU (`7.1–7.3` s vs `3.0–3.8` s for `list`). Synthetic small-file runs do not measure real 44 GB `search` workloads, sorting 212,751 entries newest-first remains one `35–40` ms synchronous step, and filesystems reporting unknown `Dirent` types trigger unbatched Node `lstat` calls where concurrent deletion can surface `ENOENT`.

## Historical optimization pass (0.9.2)

Measured medians on Apple M5 Pro (18 cores), Node 24.21.0, and Pi 1.1.0 against real session archives:

### All-session history search

| Archive               | Query                                          | Before                   | After                |
| --------------------- | ---------------------------------------------- | ------------------------ | -------------------- |
| 1.7 GB, 917 files     | `posthorse` / `the` / `context`                | 188 / 174 / 131 ms       | 92 / 86 / 74 ms      |
|                       | `createAgentSession(`                          | 460 ms                   | 176 ms               |
|                       | `zzqx: no such text`                           | 5,777 ms                 | 128 ms               |
|                       | missing bare ID (`read`)                       | 225 ms                   | 176 ms               |
| 18.5 GB, 12,214 files | `posthorse` / `kitty` / `deploy`               | 3,900 / 9,454 / 1,799 ms | 794 / 3,462 / 629 ms |
|                       | `status: done`                                 | 20.6 s                   | 14.3 s               |
|                       | `zzqx-no-such-text` / missing bare ID (`read`) | 1,839 / 2,405 ms         | 1,108 / 2,010 ms     |

Caveats: small-archive early-exit queries (153 MB) pay one `rg` spawn (`25–38` ms vs `21–42` ms), and dotted capital `İ` queries now match an unfiltered scan instead of being skipped by the prior `rg` prefilter. Collapsed `history read` (40K chars) and `notes read` (60K chars) resize/theme redraws dropped from `0.79–2.36` ms to `0.13–0.20` ms per card.
