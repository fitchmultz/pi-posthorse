# Changelog

## Unreleased

- `notes` can search and read an external notes archive when a provider is connected. Use `scope: "local"` to search without the archive.

## 0.10.121 - 2027-01-01

<!-- npm-release:unreleased:start -->

- Opening a fork or finding an inherited note skips unrelated journal history and still respects deletions in earlier forks.
- Cancelling a note write now stops a pending owner check. Concurrent writers recheck the claim before reporting a timeout.
- Cloudflare Workers can now bundle `pi-posthorse/durable` from Git with install scripts disabled.
- Rollover no longer lists a child run as outstanding when its completion notice arrives after the run was continued.
- Forked sessions no longer re-read the parent session journal on every inherited note lookup as the parent continues running.
- Forks can save and copy notes on Android/Termux even when hard links are denied (PIF-490).
- Concurrent note writes keep waiting while other publishers make progress and still time out if a publisher stalls (PIF-491).

<!-- npm-release:unreleased:end -->

- Let Cloudflare Workers bundle the Durable entry point from Git without install scripts (#381) ([77a9177](https://github.com/fitchmultz/pi-posthorse/commit/77a917700d3757f432b4b5c7f108f6eb7a4d091a))

### What's Changed

- Let Cloudflare Workers bundle Posthorse from Git without install scripts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/381
- Use the published build layout for npm version checks by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/382
- Consolidate regression coverage and split isolated Posthorse test suites by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/383
- Keep continued child reports off the outstanding list after rollover by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/384
- Ignore aborted and errored partial tool calls during retained-tail pairing by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/385
- Avoid rescanning active parent sessions for inherited notes by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/386
- Keep concurrent note writes intact and support Android forks without hard links by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/387
- Keep inherited notes fast and concurrent writes reliable by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/389
- Keep recent context and complete tool pairs across interrupted turns by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/388
- Retire the unused full-history note reader by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/390
- Preserve who sent each message across rollover and history by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/391

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.120...v0.10.121

## 0.10.120 - 2026-12-31

<!-- npm-release:unreleased:start -->

- In Roam, screen readers announce a note’s reading area once and identify tables even when the note has no table caption.

<!-- npm-release:unreleased:end -->

- Verify packed Posthorse types and pin release workflows under FitchHub v1.9 (#380) ([92e5657](https://github.com/fitchmultz/pi-posthorse/commit/92e56571b645b917b04e92a5deca741720dc12da))

### What's Changed

- Verify packed Posthorse types and pin release workflows under FitchHub v1.9 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/380

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.119...v0.10.120

## 0.10.119 - 2026-12-31

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.10.118 from bbdb27e143e6b64dc20e6486c70ef2d86681c8a5. Includes all changes since v0.10.117; the original release records remain unchanged.

- test: check page pricing against the loaded host's tool declarations (#379) ([c5492da](https://github.com/fitchmultz/pi-posthorse/commit/c5492dae8f8910e40f6924356d59510aa6e82469))

### What's Changed

- Report available steering room when Posthorse rolls over again by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/377
- Bind rollover and context estimates to the request they describe by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/378
- Check page pricing against the loaded host’s tool declarations by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/379

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.117...v0.10.119

## 0.10.118 - 2026-12-31

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Report available steering room when Posthorse rolls over again (#377) ([b90700d](https://github.com/fitchmultz/pi-posthorse/commit/b90700df1b00edf34d853c9eef25de314eb80673))

### What's Changed

- Report available steering room when Posthorse rolls over again by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/377
- Bind rollover and context estimates to the request they describe by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/378

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.117...v0.10.118

## 0.10.117 - 2026-12-31

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

<!-- npm-release:carried:start -->

- Roam counts audio, video, and document attachments in context usage and shows handoff and history details for Posthorse tool calls.
- Paginated note and history reads use the same character ranges in Roam and Durable while keeping continuation offsets unchanged.

<!-- npm-release:carried:end -->

- Supersedes unpublished 0.10.116 from c3eac5147a5fc1048deaa32225b8c0290190093c. Includes all changes since v0.10.114; the original release records remain unchanged.

- Fix the WebSocket dependency blocking Posthorse releases (#376) ([ef16540](https://github.com/fitchmultz/pi-posthorse/commit/ef16540a6095dd2cf0c6870e24af40f5ab209ecb))

### What's Changed

- fix(roam): media token accounting, structured pagination, EN/DE history & handoff cards, and plugin requires by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/343
- Test rendered Roam history translations by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/344
- feat(roam): add /new-context and /rollover commands and opt-in proactiveNewContext by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/345
- perf: reuse projection cache and deduplicate startup journal reads by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/346
- fix(roam): evolve Posthorse settings contracts to v2 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/347
- docs: align reference, ownership, and maintainer docs with live contracts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/348
- fix: harden contracts, paging boundaries, and TUI renderers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/349
- test: harden test fixtures, native isolation, and bundle purity checks by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/350
- chore(quality): tighten build, prepare, toolchain, and workflow policy gates by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/352
- fix(harness): harden controlled-comparison lifecycle, parsing, and shell guards by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/351
- fix: harden recovery extraction, retention cost, and linear tail pairing by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/355
- fix: harden history search, archive scanning, session scoping, and caches by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/356
- fix(roam): harden rollover scheduling, config merging, media estimation, and web UI by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/358
- fix: harden rollover, budget, guidance, and boundary handling by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/353
- fix: harden notes storage, forks, locks, paging, and cross-session scopes by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/354
- fix(durable): harden parity, recovery packing, cache isolation, and bundle purity by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/357
- test(docs): isolate native test environments, harden harnesses, and align compatibility docs by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/361
- fix(guidance): harden section stripping, placement clamping, host probes, and boundary adapters by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/363
- fix(archive): harden SQLite cache self-healing, ripgrep prefilter, and session scope discovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/362
- fix(notes): harden note storage durability, atomic claims, and mutation guards by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/359
- fix(durable): harden reminder edits, request-hook caching, occupancy parity, and bundle purity by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/365
- fix(contracts,ui): harden terminal sanitization, paging boundaries, caches, UNC paths, and Immutable tuples by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/366
- fix(retention): harden media cut guards, coordination parsing, working-set paths, and note touch dedup by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/364
- fix(roam): harden Notes pane focus/routing, live commands, tool cards, settings state, and container layouts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/367
- fix(history): harden visibility dedup, pagination, lookup, and normalization by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/360
- fix(rollover): harden prefix-summary reminders, budget scanning, capability announcements, and reset requests by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/368
- fix(recovery): harden record identity, budget packing, child reports, results, and owner answers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/369
- chore(standards): adopt FitchHub engineering standards v1.8, Oxlint-Oxfmt v6.4, and Python v1.6 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/373
- Fix lint exemptions and abandoned note claim recovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/375
- Fix the WebSocket dependency blocking Posthorse releases by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/376

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.114...v0.10.117

## 0.10.116 - 2026-12-31

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

<!-- npm-release:carried:start -->

- Roam counts audio, video, and document attachments in context usage and shows handoff and history details for Posthorse tool calls.
- Paginated note and history reads use the same character ranges in Roam and Durable while keeping continuation offsets unchanged.

<!-- npm-release:carried:end -->

- Supersedes unpublished 0.10.115 from 99f9e2b01ca7c8864035e3da37d30f3068bfac58. Includes all changes since v0.10.114; the original release records remain unchanged.

- Fix lint exemptions and abandoned note claim recovery (#375) ([04684d4](https://github.com/fitchmultz/pi-posthorse/commit/04684d4a601fbd02ad3bed4891c646b454346891))

### What's Changed

- fix(roam): media token accounting, structured pagination, EN/DE history & handoff cards, and plugin requires by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/343
- Test rendered Roam history translations by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/344
- feat(roam): add /new-context and /rollover commands and opt-in proactiveNewContext by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/345
- perf: reuse projection cache and deduplicate startup journal reads by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/346
- fix(roam): evolve Posthorse settings contracts to v2 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/347
- docs: align reference, ownership, and maintainer docs with live contracts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/348
- fix: harden contracts, paging boundaries, and TUI renderers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/349
- test: harden test fixtures, native isolation, and bundle purity checks by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/350
- chore(quality): tighten build, prepare, toolchain, and workflow policy gates by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/352
- fix(harness): harden controlled-comparison lifecycle, parsing, and shell guards by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/351
- fix: harden recovery extraction, retention cost, and linear tail pairing by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/355
- fix: harden history search, archive scanning, session scoping, and caches by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/356
- fix(roam): harden rollover scheduling, config merging, media estimation, and web UI by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/358
- fix: harden rollover, budget, guidance, and boundary handling by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/353
- fix: harden notes storage, forks, locks, paging, and cross-session scopes by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/354
- fix(durable): harden parity, recovery packing, cache isolation, and bundle purity by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/357
- test(docs): isolate native test environments, harden harnesses, and align compatibility docs by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/361
- fix(guidance): harden section stripping, placement clamping, host probes, and boundary adapters by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/363
- fix(archive): harden SQLite cache self-healing, ripgrep prefilter, and session scope discovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/362
- fix(notes): harden note storage durability, atomic claims, and mutation guards by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/359
- fix(durable): harden reminder edits, request-hook caching, occupancy parity, and bundle purity by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/365
- fix(contracts,ui): harden terminal sanitization, paging boundaries, caches, UNC paths, and Immutable tuples by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/366
- fix(retention): harden media cut guards, coordination parsing, working-set paths, and note touch dedup by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/364
- fix(roam): harden Notes pane focus/routing, live commands, tool cards, settings state, and container layouts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/367
- fix(history): harden visibility dedup, pagination, lookup, and normalization by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/360
- fix(rollover): harden prefix-summary reminders, budget scanning, capability announcements, and reset requests by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/368
- fix(recovery): harden record identity, budget packing, child reports, results, and owner answers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/369
- chore(standards): adopt FitchHub engineering standards v1.8, Oxlint-Oxfmt v6.4, and Python v1.6 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/373
- Fix lint exemptions and abandoned note claim recovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/375

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.114...v0.10.116

## 0.10.115 - 2026-12-30

<!-- npm-release:unreleased:start -->

- Roam counts audio, video, and document attachments in context usage and shows handoff and history details for Posthorse tool calls.
- Paginated note and history reads use the same character ranges in Roam and Durable while keeping continuation offsets unchanged.

<!-- npm-release:unreleased:end -->

- fix(roam): media token accounting, structured pagination, EN/DE history & handoff cards, and plugin requires (#343) ([df7935c](https://github.com/fitchmultz/pi-posthorse/commit/df7935ce55a604b0751aad108028c259095e0fd3))

### What's Changed

- fix(roam): media token accounting, structured pagination, EN/DE history & handoff cards, and plugin requires by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/343
- Test rendered Roam history translations by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/344
- feat(roam): add /new-context and /rollover commands and opt-in proactiveNewContext by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/345
- perf: reuse projection cache and deduplicate startup journal reads by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/346
- fix(roam): evolve Posthorse settings contracts to v2 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/347
- docs: align reference, ownership, and maintainer docs with live contracts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/348
- fix: harden contracts, paging boundaries, and TUI renderers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/349
- test: harden test fixtures, native isolation, and bundle purity checks by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/350
- chore(quality): tighten build, prepare, toolchain, and workflow policy gates by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/352
- fix(harness): harden controlled-comparison lifecycle, parsing, and shell guards by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/351
- fix: harden recovery extraction, retention cost, and linear tail pairing by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/355
- fix: harden history search, archive scanning, session scoping, and caches by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/356
- fix(roam): harden rollover scheduling, config merging, media estimation, and web UI by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/358
- fix: harden rollover, budget, guidance, and boundary handling by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/353
- fix: harden notes storage, forks, locks, paging, and cross-session scopes by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/354
- fix(durable): harden parity, recovery packing, cache isolation, and bundle purity by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/357
- test(docs): isolate native test environments, harden harnesses, and align compatibility docs by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/361
- fix(guidance): harden section stripping, placement clamping, host probes, and boundary adapters by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/363
- fix(archive): harden SQLite cache self-healing, ripgrep prefilter, and session scope discovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/362
- fix(notes): harden note storage durability, atomic claims, and mutation guards by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/359
- fix(durable): harden reminder edits, request-hook caching, occupancy parity, and bundle purity by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/365
- fix(contracts,ui): harden terminal sanitization, paging boundaries, caches, UNC paths, and Immutable tuples by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/366
- fix(retention): harden media cut guards, coordination parsing, working-set paths, and note touch dedup by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/364
- fix(roam): harden Notes pane focus/routing, live commands, tool cards, settings state, and container layouts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/367
- fix(history): harden visibility dedup, pagination, lookup, and normalization by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/360
- fix(rollover): harden prefix-summary reminders, budget scanning, capability announcements, and reset requests by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/368
- fix(recovery): harden record identity, budget packing, child reports, results, and owner answers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/369

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.114...v0.10.115

## 0.10.114 - 2026-12-29

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: adopt baseline 1.5, Oxlint and Oxfmt 6.2, and Python 1.4 (#328) ([3d252e1](https://github.com/fitchmultz/pi-posthorse/commit/3d252e1da3e656a2a948bcdd543a8de22c360aee))

### What's Changed

- feat(roam): add first-party Roam UI, live Notes pane, and overflow fallback recovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/330
- feat(durable,roam): feature-detect Fitch Pi Track 3 policy, estimators, provider summary, and soft reminders by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/331
- fix(durable,roam): gate soft-reminder prompt on notes availability and support Track 4 PersistedMessage by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/332
- fix: resolve end-to-end audit findings across recovery, notes, history, Durable, and Roam by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/334
- feat(roam): configure compaction and align rollover budgets with Pi by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/333
- fix(durable): align handoff sizing with native usable budget by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/335
- feat(roam): clarify rollover budgets and plugin setup by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/336
- feat!: require Node 26.13.1 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/337
- test(durable): exercise unknown context window with zero-width model by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/338
- fix: allow Node 24 installs without support guarantee by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/339
- Add native Pi Roam Global Settings for Posthorse by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/340
- feat(durable,roam): preserve Posthorse recovery with provider summaries and freeze guidance by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/341
- chore(roam): polish Posthorse Roam settings copy in EN and DE by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/342

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.112...v0.10.114

## 0.10.113 - 2026-12-28

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: adopt baseline 1.5, Oxlint and Oxfmt 6.2, and Python 1.4 (#328) ([3d252e1](https://github.com/fitchmultz/pi-posthorse/commit/3d252e1da3e656a2a948bcdd543a8de22c360aee))

### What's Changed

- feat(roam): add first-party Roam UI, live Notes pane, and overflow fallback recovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/330
- feat(durable,roam): feature-detect Fitch Pi Track 3 policy, estimators, provider summary, and soft reminders by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/331
- fix(durable,roam): gate soft-reminder prompt on notes availability and support Track 4 PersistedMessage by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/332
- fix: resolve end-to-end audit findings across recovery, notes, history, Durable, and Roam by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/334
- feat(roam): configure compaction and align rollover budgets with Pi by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/333
- fix(durable): align handoff sizing with native usable budget by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/335
- feat(roam): clarify rollover budgets and plugin setup by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/336
- feat!: require Node 26.13.1 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/337

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.112...v0.10.113

## 0.10.112 - 2026-12-28

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: adopt baseline 1.5, Oxlint and Oxfmt 6.2, and Python 1.4 (#328) ([3d252e1](https://github.com/fitchmultz/pi-posthorse/commit/3d252e1da3e656a2a948bcdd543a8de22c360aee))

### What's Changed

- chore: migrate to FitchHub standards v1.5 / v6.2 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/328
- feat: add Pi Durable extension, Pi Roam plugin, and tool-host isolation by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/329

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.111...v0.10.112

## 0.10.111 - 2026-12-27

<!-- npm-release:unreleased:start -->

- Notes for Git packages in Fitch Pi stay with the package across updates, including in linked worktrees. (PIF-450)
- Pi can show Posthorse update notes for npm installs. (PIF-450)

<!-- npm-release:unreleased:end -->

- Keep Git package notes across Fitch Pi updates and ship npm update notes (PIF-450) (#322) ([d139849](https://github.com/fitchmultz/pi-posthorse/commit/d139849cf4589feed6723b07ea5daf9765cd0a59))

### What's Changed

- Keep Git package notes across Fitch Pi updates and ship npm update notes (PIF-450) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/322
- fix: harden rollover lifetimes, concurrent ENOENT/manifest races, and baseline config (PIF-454) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/323
- perf: eliminate archive snapshots and hot-path redundant work by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/324
- Harden note guards and manifest claim recovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/326
- Speed up child history lookup and harden SQLite archive headers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/325
- Document archive header caching and manifest claims by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/327

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.110...v0.10.111

## 0.10.110 - 2026-12-26

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: bump Pi development dependencies to 1.12.0 (PIF-447) (#319) ([0062a9e](https://github.com/fitchmultz/pi-posthorse/commit/0062a9e4809a7556d6b5ac005d6be0ab9ece3745))

### What's Changed

- chore: bump Pi development dependencies to 1.12.0 (PIF-447) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/319
- Clean up the temporary Git checkout after the fork notes test by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/321

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.109...v0.10.110

## 0.10.109 - 2026-12-25

<!-- npm-release:unreleased:start -->

- Automatic rollover keeps new attachments with their request until the model sees them. Large videos no longer fill the next window again after the model has reviewed them.

<!-- npm-release:unreleased:end -->

- Keep new attachments through rollover and retire expensive media after review (#320) ([e3c6cdb](https://github.com/fitchmultz/pi-posthorse/commit/e3c6cdb30d4d9b9ecdb8e888d5702b58e83ec932))

### What's Changed

- Keep new attachments through rollover and retire expensive media after review by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/320

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.108...v0.10.109

## 0.10.108 - 2026-12-25

<!-- npm-release:unreleased:start -->

- On supported Fitch Pi builds, GPT-6.3 Astra can carry a full-window summary across automatic rollover even when no recent messages fit.
- Claude can continue without a task note and keeps its retained replies free of extra markers that invalidate thinking.

<!-- npm-release:unreleased:end -->

- Support full-window summaries and preserve Claude thinking across rollovers (#318) ([ad2f735](https://github.com/fitchmultz/pi-posthorse/commit/ad2f7357f912ac307a7ea7c2c20a6c633ed0d84d))

### What's Changed

- Support full-window summaries and preserve Claude thinking across rollovers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/318

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.107...v0.10.108

## 0.10.107 - 2026-12-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: fix rollover typo and scope reasoning claim to tested Claude route (#317) ([492bd12](https://github.com/fitchmultz/pi-posthorse/commit/492bd12144a00e89833c9e2db17c843464ab561e))

### What's Changed

- docs: fix rollover typo and scope retained-reasoning claim to tested Claude route by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/317

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.106...v0.10.107

## 0.10.106 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Posthorse asks the model to check each requested outcome before reporting completion and to follow the current request when the latest note belongs to another task.

<!-- npm-release:unreleased:end -->

- Keep each requested outcome in view across Posthorse rollovers (#316) ([0737c84](https://github.com/fitchmultz/pi-posthorse/commit/0737c844e2fe0b538b194e3b343f257ae365ac14))

### What's Changed

- Keep each requested outcome in view across Posthorse rollovers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/316

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.105...v0.10.106

## 0.10.105 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Automatic rollover and `/rollover` keep a compact pointer to outstanding child reports from `pi-subagents`, without replaying their contents.

<!-- npm-release:unreleased:end -->

- Keep outstanding child report references across automatic rollovers (#315) ([a1603b6](https://github.com/fitchmultz/pi-posthorse/commit/a1603b65b8212af8ae719282dfcd53236db6cc5f))

### What's Changed

- Preserve outstanding child reports through rollovers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/315

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.104...v0.10.105

## 0.10.104 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Rollovers now keep earlier corrections and confirmed answers by default. Extensions can add brief evidence to automatic rollovers. The experimental `/posthorse-handoff` command has been removed.

<!-- npm-release:unreleased:end -->

- Preserve chain corrections by default and add recovery-evidence hook (#314) ([e73fbaa](https://github.com/fitchmultz/pi-posthorse/commit/e73fbaafff240bb9bb5f02e796c69d0c3964abc3))

### What's Changed

- Preserve chain corrections by default and add recovery-evidence hook by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/314

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.103...v0.10.104

## 0.10.103 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Active handoffs now warn when the default writer cannot generate a digest. Short requests count as instructions, and handoffs track edits across directory changes and background runs.

<!-- npm-release:unreleased:end -->

- Warn on deterministic active handoffs, classify short prompts as instructions, and reuse recovery helpers (#313) ([0c0e07f](https://github.com/fitchmultz/pi-posthorse/commit/0c0e07f59e6ff38abf7beaa6280ba212ea6d1114))

### What's Changed

- Warn on deterministic active handoffs, classify short prompts as instructions, and reuse recovery helpers by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/313

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.102...v0.10.103

## 0.10.102 - 2026-12-24

<!-- npm-release:unreleased:start -->

- You can opt in with `/posthorse-handoff` to keep a local copy of your exact instructions and optionally add a short progress digest at rollover.

<!-- npm-release:unreleased:end -->

- Add opt-in local-first verbatim-anchored handoff prototype (#312) ([e64a130](https://github.com/fitchmultz/pi-posthorse/commit/e64a130dcd1d67f1590769af7988400fb8963a26))

### What's Changed

- Add opt-in local-first verbatim-anchored handoff prototype by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/312

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.101...v0.10.102

## 0.10.101 - 2026-12-21

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: track literal note paths on official Pi 1.11 and Fitch Pi (#311) ([1b75fef](https://github.com/fitchmultz/pi-posthorse/commit/1b75fef895c8ea4aecae0c4cc9701178979afe3c))

### What's Changed

- Track literal note paths on official Pi 1.11 and Fitch Pi by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/311

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.100...v0.10.101

## 0.10.100 - 2026-12-21

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: parallelize official/floor checks, enable npm caches, and forward automation-ref (#309) ([8ba938a](https://github.com/fitchmultz/pi-posthorse/commit/8ba938a7195e609c1ce5d13457b7446bb75c4015))

### What's Changed

- ci: parallelize official/floor checks, enable npm caches, and forward automation-ref by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/309
- fix: handle audio, video, and document media blocks across budget, visibility, and recovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/310

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.99...v0.10.100

## 0.10.99 - 2026-12-20

<!-- npm-release:unreleased:start -->

- Posthorse starts from prebuilt JavaScript, loads history search on demand and avoids copying unchanged transcripts on hosts that support read-only hooks.

<!-- npm-release:unreleased:end -->

- Speed up Posthorse startup and avoid copying unchanged transcripts (#308) ([cd24ff7](https://github.com/fitchmultz/pi-posthorse/commit/cd24ff7ee6d515867437dded3daaca9ee5b8a804))

### What's Changed

- Speed up Posthorse startup and avoid copying unchanged transcripts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/308

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.98...v0.10.99

## 0.10.98 - 2026-12-19

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep Posthorse compatible with async session cleanup on Fitch Pi (#307) ([11b3be2](https://github.com/fitchmultz/pi-posthorse/commit/11b3be2e619bc2e9a5a10241c480460e959f4cfb))

### What's Changed

- Keep Posthorse compatible with async session cleanup on Fitch Pi by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/307

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.97...v0.10.98

## 0.10.97 - 2026-12-18

<!-- npm-release:unreleased:start -->

- After rollover, the working set lists attachments and omitted images as read without counting their captions as file lines.

<!-- npm-release:unreleased:end -->

- Keep attachment captions out of file line counts after rollover (#306) ([0f29ed5](https://github.com/fitchmultz/pi-posthorse/commit/0f29ed5cfb11754f4553a333e3ced9d5ffc05974))

### What's Changed

- Keep attachment captions out of file line counts after rollover by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/306

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.96...v0.10.97

## 0.10.96 - 2026-12-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep Posthorse compatible with live steering (#305) ([664be1d](https://github.com/fitchmultz/pi-posthorse/commit/664be1dfcf108b94f798c372301b24c20e55f967))

### What's Changed

- Keep Posthorse compatible with live steering by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/305

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.95...v0.10.96

## 0.10.95 - 2026-12-18

<!-- npm-release:unreleased:start -->

- Rollover keeps answers to questions asked inside Codemode when Fitch Kit records them, even if the script leaves them out of its output. Search history or read the entry ID to recover a clipped answer (PIF-401).

<!-- npm-release:unreleased:end -->

- Recover answers from nested questions and keep history links usable across directories (#304) ([87fc41f](https://github.com/fitchmultz/pi-posthorse/commit/87fc41faaa0323554e11e067f27131b340a5793a))

### What's Changed

- Recover answers from nested questions and keep history links usable across directories by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/304

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.94...v0.10.95

## 0.10.94 - 2026-12-18

<!-- npm-release:unreleased:start -->

- Rollover keeps the `/skill:name` command and its arguments instead of attributing skill instructions to the caller. History still shows the full skill text (PIF-400).

<!-- npm-release:unreleased:end -->

- Recover skill commands without attributing skill text to the caller (PIF-400) (#303) ([90578fc](https://github.com/fitchmultz/pi-posthorse/commit/90578fca0db011428452a5ef317637f7ca4e2d00))

### What's Changed

- Recover skill commands without attributing skill text to the caller (PIF-400) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/303

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.93...v0.10.94

## 0.10.93 - 2026-12-18

<!-- npm-release:unreleased:start -->

- History distinguishes parent-agent assignments from user messages and keeps the speaker visible in excerpts and on later pages (PIF-400).

<!-- npm-release:unreleased:end -->

- Keep parent assignments and speakers visible in history (PIF-400) (#302) ([224fb0d](https://github.com/fitchmultz/pi-posthorse/commit/224fb0d1bdc73fde631cb1039f8398f3074e3834))

### What's Changed

- Keep parent assignments and speakers visible in history (PIF-400) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/302

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.92...v0.10.93

## 0.10.92 - 2026-12-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep more of indexed instructions when rollover has room (PIF-400) (#301) ([600c42c](https://github.com/fitchmultz/pi-posthorse/commit/600c42c75cb330827ee1b6100f0c6bc10ceba1e9))

### What's Changed

- Keep later instructions visible when rollover has room (PIF-400) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/301

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.91...v0.10.92

## 0.10.91 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep sequential replies paired with their quoted passages across rollover (PIF-399) (#299) ([4e4160b](https://github.com/fitchmultz/pi-posthorse/commit/4e4160b6cc481b0b0cf8bf685b85fa6eb4b9e2e3))

### What's Changed

- Keep each reply paired with its selection across rollover (PIF-399) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/299

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.90...v0.10.91

## 0.10.90 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Adopt strict Oxlint and Oxfmt v6 and TypeScript 7.1 (PPH-232) (#300) ([b1d1fa9](https://github.com/fitchmultz/pi-posthorse/commit/b1d1fa90117eb6fe24f68ebd3c70c74fdd0ca99c))

### What's Changed

- Adopt strict Oxlint and Oxfmt v6 and TypeScript 7.1 (PPH-232) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/300

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.89...v0.10.90

## 0.10.89 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep the owner’s reply ahead of quoted context across rollover (PIF-398) (#298) ([122f050](https://github.com/fitchmultz/pi-posthorse/commit/122f0503fd42d30bea59a75964b40a890ecb2962))

### What's Changed

- Keep the owner’s reply ahead of quoted context across rollover (PIF-398) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/298

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.88...v0.10.89

## 0.10.88 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Recover completed owner answers and link replies to discarded assistant context (#297) ([c0b9b9c](https://github.com/fitchmultz/pi-posthorse/commit/c0b9b9ce10c284e51c230366f19f3c6ff8bafddd))

### What's Changed

- Recover completed owner answers and link replies to discarded assistant context by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/297

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.87...v0.10.88

## 0.10.87 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Use native literal regex search for ASCII notes (#296) ([e6cb8c4](https://github.com/fitchmultz/pi-posthorse/commit/e6cb8c4cf322f30f46dd4b539e8ecf170017fe1f))

### What's Changed

- Use native literal regex search for ASCII notes by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/296

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.86...v0.10.87

## 0.10.86 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep Posthorse tests out of the caller’s Pi cache (#294) ([e4ba3a8](https://github.com/fitchmultz/pi-posthorse/commit/e4ba3a8655395210754216b81fbbe7a23ad08f18))

### What's Changed

- Keep Posthorse tests out of the caller’s Pi cache by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/294
- perf(notes): incremental directory inventory, O(1) append probe, and raw-buffer ASCII search pre-filter by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/295

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.85...v0.10.86

## 0.10.85 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf(history): cache session headers and directory listings across processes (#293) ([07b7b4d](https://github.com/fitchmultz/pi-posthorse/commit/07b7b4d42e752c734b84df4b1042c4cb96dd83d1))

### What's Changed

- perf(history): cache session headers and directory listings across processes by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/293

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.84...v0.10.85

## 0.10.84 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: reuse validated journal and note inventories and page listings lazily (#292) ([f8b0000](https://github.com/fitchmultz/pi-posthorse/commit/f8b00009da22b7ebe8a5866b69adf333c0879518))

### What's Changed

- perf: reuse validated journal and note inventories and page listings lazily by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/292

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.83...v0.10.84

## 0.10.83 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf(history): index archived JSONL byte offsets for instant search (#291) ([f55849c](https://github.com/fitchmultz/pi-posthorse/commit/f55849cc72f3c599e91bbd84b378987012db9ead))

### What's Changed

- perf(history): index archive byte offsets for newest-first search by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/291

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.82...v0.10.83

## 0.10.82 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(history): normalize operation alias to op at tool boundary (#290) ([da7eccb](https://github.com/fitchmultz/pi-posthorse/commit/da7eccbd5f4a5f636f11ac2e373774da155bbcfb))

### What's Changed

- fix(history): normalize operation alias to op at tool boundary by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/290

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.81...v0.10.82

## 0.10.81 - 2026-12-16

<!-- npm-release:unreleased:start -->

- Notes written by older sessions after a package's notes have moved now join the relocated store without overwriting existing notes.

<!-- npm-release:unreleased:end -->

- Recover package notes written after migration and discover tests by lane (#289) ([a2d2e16](https://github.com/fitchmultz/pi-posthorse/commit/a2d2e16895e29cdb71b3f53d3c9d267f42f261d6))

### What's Changed

- Recover package notes written after migration and discover tests by lane by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/289

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.80...v0.10.81

## 0.10.80 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: retire old journal formats and reuse verified Posthorse CI (#288) ([01968d9](https://github.com/fitchmultz/pi-posthorse/commit/01968d9e2d7288a388b8c737ced191117df59e33))

### What's Changed

- refactor: retire pre-0.10.79 shims, split CI lanes with release coverage reuse, and speed up tests by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/288

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.79...v0.10.80

## 0.10.79 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat: add /rollover command and unify idle context commands (#287) ([cee5a90](https://github.com/fitchmultz/pi-posthorse/commit/cee5a901bcbcc9d239a7895fbdf5b697db0f0157))

### What's Changed

- feat: add /rollover command and unify idle context commands by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/287

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.78...v0.10.79

## 0.10.78 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: clarify context recovery and provider summary calls (#286) ([5875254](https://github.com/fitchmultz/pi-posthorse/commit/5875254b52b89dc2922da7344d92968db2e06226))

### What's Changed

- docs: clarify Posthorse README, fix provider-summary docs, and standardize AGENTS.md by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/286

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.77...v0.10.78

## 0.10.77 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: align notes, history, and rollover wording with runtime contracts (#285) ([182201a](https://github.com/fitchmultz/pi-posthorse/commit/182201af2aa267211584e6933e08312f0f6c189a))

### What's Changed

- fix: align notes, history, and rollover wording with runtime contracts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/285

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.76...v0.10.77

## 0.10.76 - 2026-12-15

<!-- npm-release:unreleased:start -->

- History now finds earlier messages in non-persisting sessions, keeps replaced screenshots searchable even when the caption and format match, and retrieves separately stored images on supported Fitch Pi hosts. Unavailable attachments are labeled.
- Notes follow Git directory and symlink changes immediately. After a project switch, rollover points to the original note by its full path and requests a reread after edits through file aliases.
- Forks keep parent notes read-only during rollover, even immediately after resuming or changing projects. Only a fork's own writes replace its earlier checkpoint.
- Rollover now accounts for successful background codemode file operations, reconstructs read ranges from coerced arguments, and recognizes directory updates presented as user messages. A batch of terminating tools no longer triggers an extra reminder turn.
- Notes and history pages keep emoji intact. Notes now explain when a relative path is required, and the recovery guide covers provider summary support and timeouts for Anthropic and OpenAI.

<!-- npm-release:unreleased:end -->

- fix: recover archived media, note destinations and tool effects across rollovers (PPH-219–229) (#284) ([6f0a828](https://github.com/fitchmultz/pi-posthorse/commit/6f0a828049e9f644e5c01134f1dae1b3e104512b))

### What's Changed

- fix: recover archived media, note destinations and tool effects across rollovers (PPH-219–229) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/284

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.75...v0.10.76

## 0.10.75 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: consolidate bounded and stat caches into shared helper (#283) ([7a95acc](https://github.com/fitchmultz/pi-posthorse/commit/7a95accaf36f2e5dd13b3de8866c92315ce56ae1))

### What's Changed

- refactor: consolidate bounded and stat caches into shared helper by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/283

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.74...v0.10.75

## 0.10.74 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: cache notesDir/scopes on file tools, share per-leaf projections, avoid per-turn JSON.stringify, and bound header caches (#282) ([616128c](https://github.com/fitchmultz/pi-posthorse/commit/616128c616e2cf35048c8284b5133dc6e9a7e7b9))

### What's Changed

- perf: cache notesDir/scopes on file tools, share per-leaf projections, avoid per-turn JSON.stringify, and bound header caches by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/282

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.73...v0.10.74

## 0.10.73 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: track literal Pi file targets without reinterpreting historical paths (#281) ([245e76a](https://github.com/fitchmultz/pi-posthorse/commit/245e76a4f44039df65bb16e7754cc7ab72fbea35))

### What's Changed

- fix: track literal Pi file targets without reinterpreting historical paths by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/281

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.72...v0.10.73

## 0.10.72 - 2026-12-14

<!-- npm-release:unreleased:start -->

- Rollover points to a complete task note already visible in a retained read instead of asking the agent to read it again.
- Rollover reports the last line actually read, without counting a final newline as an extra line.

<!-- npm-release:unreleased:end -->

- Use retained note text and report exact read ranges at rollover (PIF-360) (#280) ([1558341](https://github.com/fitchmultz/pi-posthorse/commit/1558341e35bf0d7fcea83345ee3127d524d2acbe))

### What's Changed

- Use retained note text and report exact read ranges at rollover (PIF-360) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/280

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.71...v0.10.72

## 0.10.71 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep delegated assignments distinct from direct user intent at rollover (PIF-358) (#278) ([f50ed8f](https://github.com/fitchmultz/pi-posthorse/commit/f50ed8f3c005b95e3c228f8992aadbc654fc4174))

### What's Changed

- Keep delegated assignments distinct from direct user intent at rollover (PIF-358) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/278

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.70...v0.10.71

## 0.10.70 - 2026-12-14

<!-- npm-release:unreleased:start -->

- Notes lists and searches count only results, show discovery warnings separately, and ignore Finder’s `.DS_Store` file in `.forks/`.

<!-- npm-release:unreleased:end -->

- Keep discovery warnings out of note counts and search results (#277) ([0bb782b](https://github.com/fitchmultz/pi-posthorse/commit/0bb782be5174fac24b046305a8de7030bb3c0e0b))

### What's Changed

- Keep discovery warnings out of note counts and search results by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/277

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.69...v0.10.70

## 0.10.69 - 2026-12-14

<!-- npm-release:unreleased:start -->

- History and notes searches no longer split a Unicode code point at either edge of a result preview.

<!-- npm-release:unreleased:end -->

- Keep Unicode code points intact in history and notes search excerpts (PIF-358) (#279) ([2f63a2c](https://github.com/fitchmultz/pi-posthorse/commit/2f63a2ca26ddf49cb3527589191df3e7f5cac897))

### What's Changed

- Keep Unicode characters intact in search excerpts (PIF-358) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/279

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.68...v0.10.69

## 0.10.68 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: compaction retention sizing, dead signature stripping, and recovery fidelity (#275) ([70c75cf](https://github.com/fitchmultz/pi-posthorse/commit/70c75cf15671a11794e9d4cf57fd95b15fc6d1f3))

### What's Changed

- fix: compaction retention sizing, dead signature stripping, and recovery fidelity by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/275

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.67...v0.10.68

## 0.10.67 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Honor page limits on note lookups instead of rejecting the call (#276) ([3439d67](https://github.com/fitchmultz/pi-posthorse/commit/3439d67b3d1203bcc0643bbb86c20df8ad491bd6))

### What's Changed

- Honor page limits on note lookups instead of rejecting the call by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/276

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.66...v0.10.67

## 0.10.66 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Sync Pi development dependencies to 1.10.0 (PEA-246) (#273) ([f15ea26](https://github.com/fitchmultz/pi-posthorse/commit/f15ea26884aff0474745bcc551b61b52eba66cf0))

### What's Changed

- Sync Pi development dependencies to 1.10.0 (PEA-246) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/273
- Keep complete characters at rollover preview boundaries by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/274

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.65...v0.10.66

## 0.10.65 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: upgrade dev dependencies to latest and remove unused lfLines helper (#272) ([65bd1ce](https://github.com/fitchmultz/pi-posthorse/commit/65bd1cebf92a0ec887159ffa118902b601a29bec))

### What's Changed

- chore: upgrade dev dependencies and remove dead lfLines wrapper by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/272

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.64...v0.10.65

## 0.10.64 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Update pinned GitHub Actions (#269) ([170976e](https://github.com/fitchmultz/pi-posthorse/commit/170976e5353e89c4870c5eba4fd5663d2cf643a0))

### What's Changed

- Update pinned GitHub Actions by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/269
- chore: upgrade Pi devDependencies to 1.9.1 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/270
- fix: canonicalize APFS case aliases, classify write_files receipts, and surface system sections in history by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/271

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.63...v0.10.64

## 0.10.63 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Fix tilde note adoption and missing-path guidance (#268) ([14c0955](https://github.com/fitchmultz/pi-posthorse/commit/14c09558db1ee9fef8dd249779654a78e10e686f))

### What's Changed

- Fix tilde note adoption and missing-path guidance by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/268

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.62...v0.10.63

## 0.10.62 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: omit OS allowlist from package metadata (PPH-217) (#267) ([8fe702a](https://github.com/fitchmultz/pi-posthorse/commit/8fe702a7aa688b77f17a759c231fd9aebfca0fbe))

### What's Changed

- chore: omit OS allowlist from package metadata (PPH-217) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/267

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.61...v0.10.62

## 0.10.61 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: restore best-effort Windows support (PPH-217) (#266) ([d43c789](https://github.com/fitchmultz/pi-posthorse/commit/d43c7897ed6c5ea377c677e9218e09cd9a117bb2))

### What's Changed

- fix: restore best-effort Windows support (PPH-217) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/266

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.60...v0.10.61

## 0.10.60 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(guidance): restore explicit rollover continuity guardrails in <posthorse> (PPH-216) (#264) ([7529664](https://github.com/fitchmultz/pi-posthorse/commit/7529664e067178ae54450e412aa60c5999e598b8))

### What's Changed

- fix(guidance): restore explicit rollover continuity guardrails in <posthorse> by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/264
- Close get_context_remaining input schema against unknown properties (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/265

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.59...v0.10.60

## 0.10.59 - 2026-12-09

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Declare OS targets and derive SessionHost scalar methods from ExtensionContext (PEA-243) (#263) ([92fa9f6](https://github.com/fitchmultz/pi-posthorse/commit/92fa9f6973eda2abc1f83a5a4a01a7578bc3926e))

### What's Changed

- Declare OS targets and derive SessionHost scalar methods from ExtensionContext (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/263

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.58...v0.10.59

## 0.10.58 - 2026-12-09

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(guidance): trim every-turn <posthorse> prompt prose and duplicated history ID wording (PPH-215) (#262) ([93aedff](https://github.com/fitchmultz/pi-posthorse/commit/93aedffacfada9355a84c9b3178566c28aa54a4d))

### What's Changed

- chore(guidance): trim every-turn <posthorse> prompt prose and duplicated history ID wording by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/262

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.57...v0.10.58

## 0.10.57 - 2026-12-09

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.9.0 (#261) ([bab9a2b](https://github.com/fitchmultz/pi-posthorse/commit/bab9a2baadc9dd04aa0177821418c215f2e3966a))

### What's Changed

- Use native Pi 1.9.0 session projections directly (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/261

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.56...v0.10.57

## 0.10.56 - 2026-12-08

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat: add /new-context slash command (#260) ([5bae03a](https://github.com/fitchmultz/pi-posthorse/commit/5bae03a576232bafb8d0658d26bc7ca73f1c5672))

### What's Changed

- feat: add /new-context slash command by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/260

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.55...v0.10.56

## 0.10.55 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: reserve unannotated direct tools on codemode prompt-section hosts (#259) ([3456965](https://github.com/fitchmultz/pi-posthorse/commit/345696587219ecf51470ae09dea86e55d2e66bae))

### What's Changed

- fix: reserve unannotated direct tools on codemode prompt-section hosts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/259

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.54...v0.10.55

## 0.10.54 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(deps): override transitive minimatch to 11.0.10 (#258) ([0af17c8](https://github.com/fitchmultz/pi-posthorse/commit/0af17c8542bcf1ecf5e69a64e8c632abdcd8cffe))

### What's Changed

- chore(deps): override transitive minimatch to 11.0.10 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/258

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.53...v0.10.54

## 0.10.53 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(docs): audit, enforce, and ablate unstructured agent docs (#257) ([ea792ce](https://github.com/fitchmultz/pi-posthorse/commit/ea792cee20c47ba7fb4c1a626ad2b9bc59151db8))

### What's Changed

- chore(docs): audit, enforce, and ablate unstructured agent docs by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/257

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.52...v0.10.53

## 0.10.52 - 2026-12-06

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(recovery): add compact working-set index and rapid-rollover guidance (PPH-213) (#256) ([560ad6b](https://github.com/fitchmultz/pi-posthorse/commit/560ad6b93cf558db790f4b0b12af89a9f5f558ee))

### What's Changed

- feat(recovery): add compact working-set index and rapid-rollover guidance (PPH-213) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/256

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.51...v0.10.52

## 0.10.51 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(history): allow current-session search and read when change_dir cwd is unavailable (#254) ([8eaa00b](https://github.com/fitchmultz/pi-posthorse/commit/8eaa00b4356f3dd42f45262a346c88ee5b75acad))

### What's Changed

- fix(history): allow current-session search and read when change_dir cwd is unavailable by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/254

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.50...v0.10.51

## 0.10.50 - 2026-12-04

<!-- npm-release:unreleased:start -->

- Scope all-session `history` searches to destination-project peers plus the active journal when a fork or child run changes repositories, without launch-project ancestors or peers.
- Keep rollover records after retained screenshots and codemode receipts when unrelated notices or receipts share their timestamps, including Fitch Pi per-axis image resize notes.
- Save structured `<posthorse>` guidance on the first unforced turn after starting with a forced system prompt.
- Keep the `new_context` handoff budget tied to model-visible declarations when codemode-only tools are activated mid-run.

<!-- npm-release:unreleased:end -->

- fix: harden cross-repo fork history scope, retained-tail matching, and forced-start guidance (PPH-211) (#253) ([12ef493](https://github.com/fitchmultz/pi-posthorse/commit/12ef49337ca1bec8223511f620fc203f3cd49036))

### What's Changed

- fix: harden cross-repo fork history scope, retained-tail matching, and forced-start guidance (PPH-211) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/253

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.49...v0.10.50

## 0.10.49 - 2026-12-04

<!-- npm-release:unreleased:start -->

- Keep retained pre-rollover messages ordered before the rollover recovery record when `context` handlers resize images or rewrite media notices.
- Mention `new_context` and `get_context_remaining` as `(deferred)` in `<posthorse>` guidance when reachable through `tool_search` or `codemode`, and populate `sections.posthorse` in `before_agent_start` regardless of extension load order.
- Scope `notes` and `history` to the active `change_dir` working directory and skip `.pi/notes/.forks/` disk snapshots for read-only forked child runs.

<!-- npm-release:unreleased:end -->

- fix: preserve retained-tail order across media rewrites, surface deferred guidance, and honor change_dir cwd (PPH-211, PPH-212, PCI-203) (#252) ([f510f92](https://github.com/fitchmultz/pi-posthorse/commit/f510f928aec3132977e5f756c1a45de0fc41cdf4))

### What's Changed

- fix: preserve retained-tail order across media rewrites, surface deferred guidance, and honor change_dir cwd (PPH-211, PPH-212, PCI-203) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/252

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.48...v0.10.49

## 0.10.48 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: avoid hydrating archived session images during startup and history search (#251) ([74ee8a4](https://github.com/fitchmultz/pi-posthorse/commit/74ee8a4eb7945adc0be2abbeff6196001751a47b))

### What's Changed

- perf: avoid hydrating archived session images during startup and history search by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/251

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.47...v0.10.48

## 0.10.47 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: standardize fleet automation refs and Node 24/26 tooling (#250) ([23f80ce](https://github.com/fitchmultz/pi-posthorse/commit/23f80cecf22a7175bfd4ce28c307816e1c9dad74))

### What's Changed

- ci: standardize fleet automation refs and Node 24/26 tooling by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/250

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.46...v0.10.47

## 0.10.46 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf(history): bound cross-directory fork discovery to stat-cached 4 KiB header reads (#249) ([43d76fa](https://github.com/fitchmultz/pi-posthorse/commit/43d76faa23a1253074d63cf931cfd32f4a15b635))

### What's Changed

- perf(history): bound cross-directory fork discovery to stat-cached 4 KiB header reads by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/249

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.45...v0.10.46

## 0.10.45 - 2026-12-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: honor change_dir note guards, codemode coordination supersession, and cross-worktree history (PPH-209, PPH-210) (#248) ([18852bd](https://github.com/fitchmultz/pi-posthorse/commit/18852bd4eec58d39a049f7b90059a77bb98cb4de))

### What's Changed

- fix: honor change_dir note guards, codemode coordination supersession, and cross-worktree history (PPH-209, PPH-210) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/248

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.44...v0.10.45

## 0.10.44 - 2026-12-03

<!-- npm-release:unreleased:start -->

- Find parent-project and sibling history when a saved child session is reopened with `pi --session`.

<!-- npm-release:unreleased:end -->

- chore: bump Pi floor to 1.8.0 (PEA-241) (#247) ([7992997](https://github.com/fitchmultz/pi-posthorse/commit/799299751dfe9548be1de9631ebd5fab5b94a4b7))

### What's Changed

- chore: bump Pi floor to 1.8.0 (PEA-241) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/247

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.43...v0.10.44

## 0.10.43 - 2026-12-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor(history): drop private session filename and dir-encoding helpers (PPH-208) (#246) ([0e8aabd](https://github.com/fitchmultz/pi-posthorse/commit/0e8aabd3df495da3cef82782194ffef468967385))

### What's Changed

- refactor(history): drop private session filename and dir-encoding helpers (PPH-208) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/246

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.42...v0.10.43

## 0.10.42 - 2026-12-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(history): use native SessionHeader lineage, launch cwd, and project agent-runs (PPH-208) (#245) ([9611388](https://github.com/fitchmultz/pi-posthorse/commit/961138836dafa97e2697640eb3edc2f0b0e9da5c))

### What's Changed

- fix(history): use native SessionHeader lineage, launch cwd, and project agent-runs (PPH-208) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/245

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.41...v0.10.42

## 0.10.41 - 2026-12-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: adopt Oxlint and Oxfmt engineering standard v5.8 (#243) ([57ecb55](https://github.com/fitchmultz/pi-posthorse/commit/57ecb554ed773e514ea8e2bc1de7d133da92e64d))

### What's Changed

- Adopt Oxlint and Oxfmt engineering standard v5.8 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/243
- fix: refresh incomplete ancestor note scope cache after parent journals are restored by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/244

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.40...v0.10.41

## 0.10.40 - 2026-12-02

<!-- npm-release:unreleased:start -->

- Require Pi 1.7.0 or later (PEA-240).

<!-- npm-release:unreleased:end -->

- docs(agents): remove stale live-runtime activation hold from AGENTS.md (#237) ([4acb1d7](https://github.com/fitchmultz/pi-posthorse/commit/4acb1d7dcad5028dfce1b5574df94906fa6dfae2))

### What's Changed

- docs(agents): remove stale live-runtime activation hold from AGENTS.md by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/237
- chore: enforce 2-day npm min-release-age cooldown by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/238
- chore: raise Pi floor to 1.6.1 (PEA-238) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/239
- chore: raise Pi floor to 1.7.0 (PEA-240) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/240
- chore: remove retired PI_TELEMETRY switches after Pi 1.7.0 bump (PEA-240) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/241
- Defer ancestor scans and bound note reads (PPH-207) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/242

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.39...v0.10.40

## 0.10.39 - 2026-11-22

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: use official Pi instead of stock Pi (PPH-206) (#236) ([00cfd62](https://github.com/fitchmultz/pi-posthorse/commit/00cfd62128409e3d4812318b22b8bb67779f2fcc))

### What's Changed

- docs: use official Pi instead of stock Pi (PPH-206) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/236

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.38...v0.10.39

## 0.10.38 - 2026-11-22

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: refresh the shared automation pin to 1f78bd6 (PEA-225) (#233) ([63c575f](https://github.com/fitchmultz/pi-posthorse/commit/63c575f1a8e0bb769813bf2c3005ef83dc1b2bbf))

### What's Changed

- ci: refresh the shared automation pin to 1f78bd6 (PEA-225) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/233
- ci: pin shared automation to 788061a and wire RELEASE_APP_PRIVATE_KEY by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/234
- fix: preserve prompt prefix stability across reminder and guidance updates (PPH-205) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/235

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.37...v0.10.38

## 0.10.37 - 2026-11-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(deps): raise Pi floor to 1.6.0 and standardize wildcard Pi peers (PEA-222) (#232) ([de476d5](https://github.com/fitchmultz/pi-posthorse/commit/de476d598b488a666e7bad06f299ab454c7e222c))

### What's Changed

- chore: bump Pi floor to 1.6.0 and standardize wildcard Pi peers (PEA-222) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/232

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.36...v0.10.37

## 0.10.36 - 2026-11-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(recovery): improve rollover preamble, secondary note cues, and superseded coordination events (PPH-204) (#231) ([3f34f35](https://github.com/fitchmultz/pi-posthorse/commit/3f34f3522b4a583b98c23f9ee75fe67af2de2a3e))

### What's Changed

- feat(recovery): improve rollover preamble, secondary note cues, and superseded coordination events (PPH-204) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/231

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.35...v0.10.36

## 0.10.35 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(ui): accept readonly Component.render rows (PIF-212) (#230) ([391c790](https://github.com/fitchmultz/pi-posthorse/commit/391c7905365b62cd56a04e4ac83e20d62650c142))

### What's Changed

- Accept readonly Component.render rows (PIF-212) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/230

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.34...v0.10.35

## 0.10.34 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(quality): adopt tsrs@7.1.0-beta.tsrs2 and bump oxlint/oxfmt (#228) ([82b2156](https://github.com/fitchmultz/pi-posthorse/commit/82b21564db1fe778432811dc19149899ad0bd0b5))

### What's Changed

- chore(quality): adopt tsrs@7.1.0-beta.tsrs2 and bump oxlint/oxfmt by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/228
- Explain history read and search paging (PPH-202) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/229

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.33...v0.10.34

## 0.10.33 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: release through direct signed version commits (PEA-211) (#226) ([2767ab0](https://github.com/fitchmultz/pi-posthorse/commit/2767ab02a056c91dbf1a013a7baa5b9e9c57626c))

### What's Changed

- ci: release through direct signed version commits (PEA-211) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/226
- fix(ui,tools,ci): native Pi primitives, soft past-end offsets, and cached fork CI by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/227

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.32...v0.10.33

## 0.10.32 - 2026-11-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: omit the older checkpoint when the rollover chain has a written task note (PPH-201) (#224) ([d0f29bd](https://github.com/fitchmultz/pi-posthorse/commit/d0f29bdffc64cf3a4a8029648443a80736efedb6))

### What's Changed

- fix: omit the older checkpoint when the rollover chain has a written task note (PPH-201) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/224

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.31...v0.10.32

## 0.10.31 - 2026-11-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.5.2 (#222) ([5ba6200](https://github.com/fitchmultz/pi-posthorse/commit/5ba62001358af02daaeb9f6a04d927f80ca7fdaf))

### What's Changed

- Raise the Pi floor to 1.5.2 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/222

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.30...v0.10.31

## 0.10.30 - 2026-11-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: use native language, Node, TypeBox, and Pi SDK primitives (#220) ([16b7f33](https://github.com/fitchmultz/pi-posthorse/commit/16b7f33d4169855d28b5f82951aaea8abfbc6b38))

### What's Changed

- refactor: use native language, Node, TypeBox, and Pi SDK primitives by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/220

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.29...v0.10.30

## 0.10.29 - 2026-11-13

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- contracts: derive display and tool types from single schemas (1/4) (#214) ([04955f6](https://github.com/fitchmultz/pi-posthorse/commit/04955f6a3552437da9508256c73da1a47197657f))

### What's Changed

- contracts: derive display and tool types from single schemas (1/4) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/214
- runtime: remove duplicate scans, dead platform branches, and unused exports (2/4) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/215
- test: unify unit extension harness and remove reflection ceremony (3/4) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/217
- test: consolidate host session fixtures and transcript helpers (4/4) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/218

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.28...v0.10.29

## 0.10.28 - 2026-11-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: require patched Node security releases (#212) ([65518ab](https://github.com/fitchmultz/pi-posthorse/commit/65518ab0f7cac2f56096d047d805a4e15e7efa35))

### What's Changed

- fix: require patched Node security releases by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/212

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.27...v0.10.28

## 0.10.27 - 2026-11-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- notes: normalize durable ownership paths (1/4) (#205) ([3262f0e](https://github.com/fitchmultz/pi-posthorse/commit/3262f0e2a51298bd34e76d50ea4a07a16a6dc382))

### What's Changed

- notes: normalize durable ownership paths (1/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/205
- paging: size and reserve output in one synchronous operation (2/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/206
- recovery: reconcile completed note effects by call and file (3/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/208
- contracts: bind parallel note results to their sources (4/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/209
- recovery: share normalized note identity across evidence and replay (5/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/210

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.26...v0.10.27

## 0.10.26 - 2026-11-12

<!-- npm-release:unreleased:start -->

- Keep recovery after the retained journal tail when another extension interleaves messages, without confusing identical output from different tool calls.
- Hide reserved atomic-publication temporary files from notes list and search without deleting leftover data.

<!-- npm-release:unreleased:end -->

- contracts: own the journal vocabulary (#198) ([5c0b4a9](https://github.com/fitchmultz/pi-posthorse/commit/5c0b4a9fa67855f930ddf7999381c7ff654647da))

### What's Changed

- contracts: own the journal vocabulary (1/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/198
- recovery: match the retained tail by journal identity (2/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/199
- guidance: certify delivery durability and trim retired epochs (3/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/201
- lifetime: preserve final receipts and specify runtime ownership (4/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/202
- notes: hide publication temporaries and specify storage ownership (5/5) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/203

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.25...v0.10.26

## 0.10.25 - 2026-11-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: derive one budget state for rollover gates (#183) ([95cdf54](https://github.com/fitchmultz/pi-posthorse/commit/95cdf54a13c9928994a79f38c3b640e3b95f187b))

### What's Changed

- refactor: derive one budget state for rollover gates (1/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/183
- refactor: probe host capabilities once per member (2/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/184
- refactor: share one leaf-certified epoch cache (3/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/188
- refactor: classify a context boundary in one place (4/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/186
- refactor: thread one retained-tail fact through a rollover (5/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/187
- refactor: own the reminder lifecycle in one module (6/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/190
- refactor: settle a turn's reset batch through one outcome (7/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/191
- refactor: name the page accounting phase (8/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/192
- refactor: own the search cursor and per-file feed (9/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/193
- refactor: classify note access in one place (10/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/194
- refactor: validate display facts with one schema (11/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/195
- refactor: name the measurement mode and the empty-argument convention (12/12) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/196

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.24...v0.10.25

## 0.10.24 - 2026-11-11

<!-- npm-release:unreleased:start -->

- Accept an absolute path in `notes read` when it resolves inside the session's own notes directory (#175). Recovery records and provider summary blocks cite a note's absolute path, and passing that path to `notes read` failed with a relative-path error before a retry. Out-of-scope absolute paths, `scope`-qualified reads, and writes still require a relative path.

<!-- npm-release:unreleased:end -->

<!-- npm-release:carried:start -->

- Keep the `<posthorse>` guidance section byte-identical for the life of a context window across package updates, restarts, and mid-window deferred-tool loads (#162, #172). Posthorse now records each window's rendered guidance once per model/compaction budget (`posthorse-window-guidance`), omits the `new_context` and `get_context_remaining` sentences when those tools are not active at the start of the window, and carries the saved guidance across rollovers that use a provider summary block until a new prompt prefix begins.

<!-- npm-release:carried:end -->

- Supersedes unpublished 0.10.23 from f05ded14ba8cb65a0412ccdb13a0f926b4c84130. Includes all changes since v0.10.22; the original release records remain unchanged.

- ci: align shared automation pins and wire release supersession inputs (#177) ([9b5a33a](https://github.com/fitchmultz/pi-posthorse/commit/9b5a33af147b512824219878bf7b1b34672ca298))

### What's Changed

- fix(guidance): lock window guidance and omit inactive context tools by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/179
- chore(release): 0.10.23 by @pi-durable[bot] in https://github.com/fitchmultz/pi-posthorse/pull/180
- fix(notes): accept in-scope absolute paths in notes read by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/178
- feat: scope release quality controls to machinery changes on pull requests by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/181
- ci: align shared automation pins and wire release supersession inputs by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/177

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.22...v0.10.24

## 0.10.23 - 2026-11-11

<!-- npm-release:unreleased:start -->

- Keep the `<posthorse>` guidance section byte-identical for the life of a context window across package updates, restarts, and mid-window deferred-tool loads (#162, #172). Posthorse now records each window's rendered guidance once per model/compaction budget (`posthorse-window-guidance`), omits the `new_context` and `get_context_remaining` sentences when those tools are not active at the start of the window, and carries the saved guidance across rollovers that use a provider summary block until a new prompt prefix begins.

<!-- npm-release:unreleased:end -->

- fix(guidance): lock window guidance and omit inactive context tools (#179) ([7dec1a1](https://github.com/fitchmultz/pi-posthorse/commit/7dec1a14ed3ff5ea66454e73fa70211a48ff684e))

### What's Changed

- fix(guidance): lock window guidance and omit inactive context tools by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/179

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.22...v0.10.23

## 0.10.22 - 2026-11-11

<!-- npm-release:unreleased:start -->

- Keep Claude's reasoning in the retained replies across an automatic rollover on [fitchmultz/pi](https://github.com/fitchmultz/pi). Claude drops that reasoning when the messages before it change, and every rollover changes them. Posthorse now asks the fork for a provider summary block: one more request to the session's model, answered with one line that points to the task note. The block stands where the older messages stood, so the retained replies keep their reasoning. The notes, the recovery record and the retained messages still hold the task state, and the block holds none. This applies to Claude models of the `anthropic` and `cloudflare-ai-gateway` providers. Official Pi and other models send no request and are unchanged. See [Claude reasoning in the retained tail](docs/context-recovery.md#claude-reasoning-in-the-retained-tail).

<!-- npm-release:unreleased:end -->

- feat: keep Claude's reasoning across an automatic rollover on the Pi fork (#174) ([e1f269e](https://github.com/fitchmultz/pi-posthorse/commit/e1f269e10349cc8d440b78429447c3e06eadf034))

### What's Changed

- feat: keep Claude's reasoning across an automatic rollover on the Pi fork by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/174

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.21...v0.10.22

## 0.10.21 - 2026-11-11

<!-- npm-release:unreleased:start -->

- Add a [controlled comparison](docs/controlled-comparison.md) of Posthorse and stock Pi compaction: 144 unattended two-hour coding sessions on two models, scored for tests passing, stops with work left, kept rules, wait time, and cost. The harness, the tables, and the stop labels are under `ARTIFACTS/controlled-comparison/` (#140).

<!-- npm-release:unreleased:end -->

- Wake the version workflow only for release events (#170) ([6618510](https://github.com/fitchmultz/pi-posthorse/commit/6618510e89a15dfbb88cda8ba9479a7b24712f48))

### What's Changed

- Wake the version workflow only for release events by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/170
- docs: add controlled comparison with stock compaction by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/169

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.20...v0.10.21

## 0.10.20 - 2026-11-11

<!-- npm-release:unreleased:start -->

- With a forced system prompt, the hidden guidance message now follows every leading system message. It stood at index 1, between the prompt and the tool update that the Pi fork keeps as a second leading system message after a compaction.

<!-- npm-release:unreleased:end -->

- fix: put forced-prompt guidance after every leading system message (#167) ([5229911](https://github.com/fitchmultz/pi-posthorse/commit/522991124286e8d60ce1bc66d0b89ff541e2a7f6))

### What's Changed

- fix: put forced-prompt guidance after every leading system message by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/167

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.19...v0.10.20

## 0.10.19 - 2026-11-11

<!-- npm-release:unreleased:start -->

- Keep the task in the recovery record after a short owner follow-up. A record took inputs from earlier windows only when its own window had no owner input, and only from the nearest earlier window that had one. After one "Continue." every later record held that word, or no owner input, and the task with its rules was gone from the model's context (#163). A record now carries the owner's most recent inputs from earlier windows, newest first, until they fill the room of one input (4,000 characters); owner text of the current window counts against that room, so a long new request still stands alone. Short inputs also leave their unused room in the record to long ones.

<!-- npm-release:unreleased:end -->

- fix: keep the task in the recovery record after a short owner follow-up (#164) ([6bf67f7](https://github.com/fitchmultz/pi-posthorse/commit/6bf67f70e9dbdd373091195827954b08a2325ecb))

### What's Changed

- fix: keep the task in the recovery record after a short owner follow-up by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/164

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.18...v0.10.19

## 0.10.18 - 2026-11-10

<!-- npm-release:unreleased:start -->

- Store a note address as its root, scope and path. In a forked session each note record and each inherited note also held a full copy of the fork's notes binding, and that copy multiplied with every fork of a fork: single journal records reached 57 MB and one session journal 1.5 GB. The data was never sent to the model; it cost disk, and time and memory whenever the session was opened, resumed or forked (#159). New records are about 800 bytes. Journals written by 0.10.4 through 0.10.17 load as before and keep their size; a new fork of one no longer copies the oversized addresses into its own records.

<!-- npm-release:unreleased:end -->

- fix: store note addresses as root, scope and path (#160) ([33e98d3](https://github.com/fitchmultz/pi-posthorse/commit/33e98d3618c33646f6dd808046fc09d9b6a19145))

### What's Changed

- fix: store note addresses as root, scope and path by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/160

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.17...v0.10.18

## 0.10.17 - 2026-11-10

<!-- npm-release:unreleased:start -->

- Ask for a task note when the task has none. The reminder said only to update a stale note, so a session that had never written one saved nothing before rollover (#151).
- Treat an empty `scope` in a `notes` call as omitted. Models that fill every optional argument were refused with `Unknown notes scope` on reads and with a scope error on writes (#150). The unknown-scope error now quotes the value and says to omit `scope` for the session's own notes.
- Name every task note that lives outside the session's own notes by its file path in the recovery record, and tell the agent to read it on that path. Previously only the closing instruction did. A fork that listed a note from its parent project by bare name got `No note at ...` from `notes read`, or read its private copy instead (#149).

<!-- npm-release:unreleased:end -->

- fix: name out-of-scope notes by path on every recovery record line (#153) ([6fc04d9](https://github.com/fitchmultz/pi-posthorse/commit/6fc04d9b8c865c9b4d3026cbf25dccfacf9ffc48))

### What's Changed

- fix: name out-of-scope notes by path on every recovery record line by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/153

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.16...v0.10.17

## 0.10.16 - 2026-11-10

<!-- npm-release:unreleased:start -->

- Add a [field study](docs/field-study.md) of how agents used notes, history and the recovery record around 24,940 context boundaries, with wait time, repeated work and note upkeep cost. The study is observational.

<!-- npm-release:unreleased:end -->

- docs: add field study of rollover behavior in daily use (#152) ([9f769e6](https://github.com/fitchmultz/pi-posthorse/commit/9f769e6ab2ad26609ddf66e2ccd8ca8860902912))

### What's Changed

- docs: add field study of rollover behavior in daily use by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/152

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.15...v0.10.16

## 0.10.15 - 2026-11-09

<!-- npm-release:unreleased:start -->

- Keep the recovery record directly after the retained tail when an earlier extension presents a retained message as a system patch, such as a `pi-change-working-dir` directory snapshot. Previously the record could land between the next tool call and its results, and Anthropic rejected every later request in that session.

<!-- npm-release:unreleased:end -->

- fix: keep rollover recovery after a retained system patch (#147) ([9a0cc33](https://github.com/fitchmultz/pi-posthorse/commit/9a0cc332b5cafb993de23c6e3529a31858eb2de6))

### What's Changed

- fix: keep rollover recovery after a retained system patch by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/147

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.14...v0.10.15

## 0.10.14 - 2026-11-08

<!-- npm-release:unreleased:start -->

- Return a minimum notes or history page near the rollover line instead of refusing it, so reading keeps making progress. Shorten the system guidance and send the task-note reminder as one line instead of repeating that guidance.

<!-- npm-release:unreleased:end -->

- fix: return minimum pages instead of refusing and shorten Posthorse guidance (2/2) (#145) ([1a7f350](https://github.com/fitchmultz/pi-posthorse/commit/1a7f35038250864a049d5f9bfea31514eabf3e63))

### What's Changed

- fix: return minimum pages instead of refusing and shorten Posthorse guidance (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/145

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.13...v0.10.14

## 0.10.13 - 2026-11-08

<!-- npm-release:unreleased:start -->

- Stop blocking file tools on notes in other scopes and managed metadata. An edit of an inherited note at a fork's private path copies it and applies in the same call. Forks start when a source note is missing or legacy provenance is ambiguous, recovery ignores relative file-tool note paths whose working directory is unknown, and recovery keeps this session's own writes in other scopes as writes and names them by their path.

<!-- npm-release:unreleased:end -->

- fix: stop blocking note file access and fork startup on missing notes (1/2) (#143) ([650012d](https://github.com/fitchmultz/pi-posthorse/commit/650012dbd268095bb0d21043370f5544db13f3d6))

### What's Changed

- fix: stop blocking note file access and fork startup on missing notes (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/143

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.12...v0.10.13

## 0.10.12 - 2026-11-06

<!-- npm-release:unreleased:start -->

- Preserve incremental tool declarations after retained-tail rollover so later tool discovery keeps the earlier request prefix intact. Keep retained conversation order and reminder filtering in Pi's full-transcript context hook.

<!-- npm-release:unreleased:end -->

- fix: preserve incremental tool declarations after rollover (#141) ([1bc78ae](https://github.com/fitchmultz/pi-posthorse/commit/1bc78ae55d322bb5821a1211fe70979cfa71c258))

### What's Changed

- fix: preserve cached prefixes after rollover (1/3) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/141

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.11...v0.10.12

## 0.10.11 - 2026-11-06

<!-- npm-release:unreleased:start -->

- Honor `new_context` requests made through foreground tool composition. Keep native call provenance, reject resets after caught nested tool failures, and consume each request only with its foreground receipt.
- Preserve ownership of private copies after failed adoption verification. Report the destination for a fresh read, and keep deleted private notes from falling back to their source. Keep initialization and adoption outcomes explicit, and associate patch moves only with their update header.

<!-- npm-release:unreleased:end -->

- Fix composed context reset settlement (1/6) (#132) ([379fb7e](https://github.com/fitchmultz/pi-posthorse/commit/379fb7e27e4b01b8016bb322476532034646b7bb))

### What's Changed

- Fix composed context reset settlement (1/6) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/132
- Model note recovery content proof explicitly (2/6) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/133
- refactor: separate package notes migration phases (4/6) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/137
- refactor: make history cursor progress explicit (5/6) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/136
- refactor: make rollover and reminder decisions explicit (6/6) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/138
- fix: preserve ownership after partial note adoption (3/6) by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/135

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.10...v0.10.11

## 0.10.10 - 2026-11-05

<!-- npm-release:unreleased:start -->

- Adopt engineering standard 5.2 with current published Oxlint and Oxfmt tools. Remove inline lint suppressions and their site allowlist, reject hidden formatting suppressions, and keep full compiler and host qualification coverage.

<!-- npm-release:unreleased:end -->

- Adopt engineering standard 5.2 with zero lint exceptions (#130) ([2437544](https://github.com/fitchmultz/pi-posthorse/commit/24375447ddb2e3d21fd6e2ca928a1e5c0c63a5ff))

### What's Changed

- Adopt engineering standard 5.2 with zero lint exceptions by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/130

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.9...v0.10.10

## 0.10.9 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: keep task-note reminders focused on continued work (#128) ([3d11a60](https://github.com/fitchmultz/pi-posthorse/commit/3d11a6062149ecf7fca8750dc51ad6e67080e575))

### What's Changed

- Keep task-note reminders focused on continued work by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/128

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.8...v0.10.9

## 0.10.8 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Skip no-op releases and restate malformed remediation dispositions (#126) ([66c7949](https://github.com/fitchmultz/pi-posthorse/commit/66c79491304cd6fc64477a4c4cc0b517c5950540))

### What's Changed

- Skip no-op releases and restate malformed remediation dispositions by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/126

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.7...v0.10.8

## 0.10.7 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Recheck unreported Cursor reviews in automatic releases (#123) ([4c8d314](https://github.com/fitchmultz/pi-posthorse/commit/4c8d31489f9dbb7e9a4525e8a98c9548d930d4f7))

### What's Changed

- Recheck unreported Cursor reviews in automatic releases by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/123

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.6...v0.10.7

## 0.10.6 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf(notes): parallelize independent hot-path awaits across discovery, guards, provenance, and snapshots (#121) ([8dd1336](https://github.com/fitchmultz/pi-posthorse/commit/8dd1336ed7050d47433b5f3300cd868dde76966c))

### What's Changed

- perf(notes): parallelize independent hot-path awaits across discovery, guards, provenance, and snapshots by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/121

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.5...v0.10.6

## 0.10.5 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.5.0 (#119) ([651172e](https://github.com/fitchmultz/pi-posthorse/commit/651172ed45a8d829615a7ec0dd1fe0a2003d5e9f))

### What's Changed

- Raise the Pi floor to 1.5.0 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/119

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.4...v0.10.5

## 0.10.4 - 2026-11-02

<!-- npm-release:unreleased:start -->

- Require Pi 1.4.0 or later and update the locked development cohort to 1.4.0. Qualify the latest
  official release and maintained fork against their own SDK and CLI graphs.
- Isolate fork checkpoints under a session-owned `.forks` scope. Copy only selected-branch notes,
  preserve their modification times, and restore the same scope on resume or tree navigation.
- Keep project-wide note discovery with scope selectors, read-only comparisons, and verified
  duplicate collapse. Adopt unowned references before edits or appends without changing parent files.
- Protect private notes and management data from supported native and batch file tools, including
  calls made through codemode. Preserve confirmed partial effects and ownership after deletion.
- Recover verified nested note writes even when outer receipts omit arguments or background work
  finishes after tree navigation. Respect omitted receipts without treating metadata as full text.

<!-- npm-release:unreleased:end -->

- Isolate forked session notes and preserve recovery provenance (#117) ([4363bf7](https://github.com/fitchmultz/pi-posthorse/commit/4363bf74a67a73badd24805d07d528e23bb2fef2))

### What's Changed

- Isolate forked session notes and preserve recovery provenance by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/117

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.3...v0.10.4

## 0.10.3 - 2026-11-01

<!-- npm-release:unreleased:start -->

- Adopt the strict Oxlint and Oxfmt engineering standard 5.1.2 with published quality tools,
  complete source and compiler coverage, operation-bound exceptions, and independent acceptance
  gates. Replace custom native checker patches with the standard's baseline and explicit evidence.
- Keep Node test registration timing while checking the real host suites as TypeScript. Preserve
  SDK callback contracts and extract recovery-note responsibilities without changing public tools.
- Disclose the published import checker's external and awaited-dynamic cycle detection limits.
  Static and type-only cycle checks remain enabled.

<!-- npm-release:unreleased:end -->

- Adopt strict engineering standard 5.1.2 (#115) ([1389a68](https://github.com/fitchmultz/pi-posthorse/commit/1389a68bddc1ea35f2f109cadfa031b086b6d8e7))

### What's Changed

- Adopt strict engineering standard 5.1.2 by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/115

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.2...v0.10.3

## 0.10.2 - 2026-11-01

<!-- npm-release:unreleased:start -->

- Let the corrected Go quality engine finish building on slower hosts instead of stopping it after
  ten minutes.

<!-- npm-release:unreleased:end -->

- Automate reviewed npm releases (#112) ([4e8863c](https://github.com/fitchmultz/pi-posthorse/commit/4e8863c7a5bd463295d901e788e7ab94d76920bc))

### What's Changed

- Automate release quality qualification by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/110
- Let the quality engine finish building on slower hosts by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/111
- Order retained rollover tail chronologically and surface task notes in recovery by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/113
- Automate reviewed npm releases by @fitchmultz in https://github.com/fitchmultz/pi-posthorse/pull/112

**Full Changelog**: https://github.com/fitchmultz/pi-posthorse/compare/v0.10.1...v0.10.2

## 0.10.1

- Keep Pi responsive while notes `list`, folder reads and `search` walk a large notes tree. The
  walk now uses asynchronous filesystem calls and listings format rows in batches, so a
  212,751-note listing no longer freezes the interface for seconds. Cancelling now stops these
  calls mid-walk. Output, order and paging are unchanged. Measured listing times did not rise, but
  the walk used about twice the CPU time. See [performance](docs/performance.md).
- Prefilter large archive records in bounded segments and normalize active-context messages only
  for history search candidates. Defer page-tool estimates when Pi reports native usage.
- Clarify idle rollover and manual `/compact` boundaries (#99): the proposed cache-expiry
  scheduler is not implemented, below-threshold cold resumes remain unresolved, and native manual
  compaction can abort background work unlike Posthorse's automatic and explicit rollover paths.
  No runtime behavior or settings change.

## 0.10.0

- Require official Pi 1.3.0 or later, or the maintained `fitchmultz/pi` fork with the same
  public contracts. Lock the development Pi cohort to 1.3.0 and declare that floor in optional
  Pi peers. Native tests now require custom-run preparation and pre-delivery compaction;
  the skipped custom-run preflight documented for official 1.1.0 is historical.
- Avoid duplicating retained, context-edited asynchronous tool receipts in automatic recovery.
  Retention follows the original source-entry ID; discarded edited evidence still links to its
  effective replacement entry for history reads.
- Relocate project-local Pi Git package notes outside `.pi/git` before update cleanup, preserve
  migration collisions, and isolate newly relocated project-package note stores with flat full
  SHA-256 keys, including generic Git URL paths that prefix another package path. See the
  storage reference for migration timing, supported linked paths, and cross-process limits.
- Honor Pi's effective `compaction.keepRecentTokens` on automatic threshold and overflow rollover,
  without calling a summarization model. Retain a safely paired projected tail beside the bounded
  recovery record; shrink or drop whole groups when the fresh context budget is too small, and
  avoid repeating retained inputs and evidence in recovery.
- Make the pre-rollover reminder a notes-only nudge: update the current-state note, then continue
  working and let automatic rollover happen. `new_context` remains an optional deliberate clean
  reset with no retained messages; manual `/compact` remains native summarization.
- Document practical context-recovery guarantees and limits: stock Pi's existing journal and tail,
  literal retrieval scope, best-effort checkpoints, lifecycle and privacy boundaries, shared-note
  concurrency, and cost measurement. Clearly distinguish historical investigation claims from
  current source behavior.

## 0.9.3 — 2026-10-12

- Keep notes for the Git packages Pi installs in `~/.pi/agent/git/` under
  `~/.pi/agent/notes/<host>/<path>`. `pi update` deletes untracked files in those checkouts, which
  removed notes kept in their `.pi/notes`. Notes found in a checkout move there, and the old path
  links to the new one for sessions still running an earlier Posthorse.

## 0.9.2 — 2026-10-12

- Search all-session history faster with the same results. Ripgrep prefilters the newest session
  files first and older ones only when needed, queries with quotes, brackets, colons or label
  words keep a prefilter, and lines that cannot match skip JSON parsing. On real archives, common
  searches take 0.6–3.5 s instead of 1.8–9.5 s at 18.5 GB, and a query with a colon takes 0.13 s
  instead of 5.8 s at 1.7 GB. See [performance](docs/performance.md).
- Fix all-session search skipping session files whose matching text has a dotted capital I (`İ`)
  or an unpaired surrogate when ripgrep is available.
- Wrap only the rows collapsed tool cards and reminders show. Resizing or re-theming long note and
  history results costs 0.1–0.2 ms per card instead of up to 2.4 ms, with identical previews.
- Run independent lint probes and test files concurrently (local `npm run verify` 33 s → 13 s).
  CI caches the verified native checkers and qualifies both hosts in parallel, so warm
  pull-request checks take about 2 minutes instead of 17–19.

## 0.9.1 — 2026-10-12

- Discard forced-prompt options when a run settles so idle custom wakeups on official Pi do not
  reuse the previous user run's guidance-delivery mode.
- Qualify idle custom wakeups, forced/unforced prompt transitions, and over-budget recovery on
  both host contracts. Newer hosts compact before custom runs; official 1.1.0 can send oversized
  history first and recover afterward, without a Posthorse summary-model request.

## 0.9.0 — 2026-10-10

- Skip checkpoint reminders on turns that end the run, preserving final answers without waking
  finished agents; truncated answers keep Pi's native recovery without a reminder. Working turns
  and queued continuations still receive one reminder per window, including when a previous
  reminder is still queued for delivery.

- Read guidance, reminder and budget policy from Pi's live effective settings, preserving runtime
  and per-model overrides, defaults and validation. Malformed settings files no longer break
  continuing-session guidance or reminders. Manual file edits take effect when Pi refreshes its
  live settings, matching Pi's own compaction; SDK policy injection remains available.
- Own threshold rollover in fresh compaction windows without new projected turn-start input,
  at completed turn end when known usage reaches the enabled, supported threshold.
  Preserve explicit resets, final-answer settlement, and native overflow/truncated-response recovery.
  Defer for earlier context-edit drafts and document the eager recovery record's later-editor contract.
  Carry edited owner anchors and the newest reachable explicit/native checkpoint through automatic
  rollover chains, with bounded history pointers instead of nested automatic tool evidence.

## 0.8.2 — 2026-10-09

- Extract history content lazily: newest-first branch searches stop normalization once a page and
  lookahead are decided, and known-ID reads normalize only the selected entry, including journal
  reads from other sessions or abandoned branches. Window
  ancestry, original-before-recovery ranking, active-context exclusions, full archive searches,
  abandoned branches, images and continuations remain available without an index or global cache.

## 0.8.1 — 2026-10-08

- Enforce strict type-aware Oxlint, Oxfmt, compiler diagnostics, suppression policy, and
  declaration-isolation probes through local acceptance and CI.
- Reproducibly correct native checker declaration isolation, readonly data exposure, and literal
  dynamic/external import-cycle detection for both the CLI and editor.
- Separate extension lifecycle, recovery, notes, history, page accounting, and renderer
  responsibilities while preserving the public tools and rollover contracts.
- Make application inputs readonly-compatible and validate serialized renderer metadata before
  using it. Preserve native SDK handles through declaration-qualified allowances.
- Retain the lifecycle suites and their behavioral assertions while replacing unsafe fixture
  contracts.
- Keep notes search bounded when `.pi/notes` holds large evidence trees. Search stops reading once
  the requested page is decided and then reports that more matches follow instead of a total. It
  skips files over 1 MiB and says how many, reads 16 notes at a time, and pages end before offset
  1,000,000. Before, it read every file and kept every match, and a broad query over a 44 GB
  notes tree exhausted Pi's memory.

## 0.8.0 — 2026-10-01

- Support Pi 1.0.0 and later using the official public retain-none compaction path; checkpoint and legacy fork-window APIs are not required. Keep development TypeBox aligned with the exact host cohort.
- Reuse one lazy native usage/settings snapshot per synchronous safety evaluation, including page budgets and final handoff admission. Never guess routed context capacity from a virtual model declaration.
- Bound reminder lookups by the latest Posthorse boundary and complete kept range, reusing leaf-certified append-only and negative state without losing history. Reuse compaction event branch entries for recovery.
- State the active model's configured context capacity and available rollover threshold in every fresh window, and require a budget lookup before reporting remaining tokens or changing plans because of context limits.
- Prefer incremental edits of concise current-state notes at checkpoints, leaving already-current notes unchanged and retaining full writes as a fallback.
- Show absolute shared storage locations in notes reads and listings, with path headers included in page budgets but excluded from content offsets and compact previews.
- Upgrade the development Pi cohort to 1.0.0 and host TypeBox 1.3.27 without changing optional runtime peers or the Node floor.
- Use public retain-none compaction on both hosts; remove retired native-window, early-auto-compaction and receipt-bounding hooks. Preserve legacy journal history and current notes/recovery tools.
- Require positively identified projected `ask_question` calls and an effective registered unnamespaced definition for owner answers, including providers that omit call namespaces. Namespaced, unregistered or orphaned results stay tool evidence.
- Bind explicit rollover to Posthorse's own successful callback and admitted handoff, not a foreign same-name tool result. Consume requests once at settlement and preserve failed/aborted batches.
- Qualify native early/after-reset eligibility on the official 1.0 baseline for both targets; remove retired fork-checkpoint tests and distribution heuristics. Preserve legacy journal recovery, not unsupported runtime APIs.
- Remove the obsolete source-copying fork integration suite and script after migrating distinct protections to the current public real-SDK owners.
- Correct official automatic-hook credential ordering and identify the native compaction card as the current reset-success indicator; context-window cards are historical.

## 0.7.0

### Changed

- `history search` skips entries whose full text the model already sees in its active context and reports how many it skipped, instead of repeating what the model can already see. Edited-away originals and checkpoint reminders stay searchable.
- All-session history hits carry a 10-character file key instead of the session file path and a 43-character hash, and hits from nested subagent runs are tagged `[subagent]`. Full-length keys from earlier releases still read. Reads that resolve a bare ID in another session file print its qualified ID.
- All-session search and bare-ID history reads use ripgrep (Pi's managed copy, then `PATH`) to skip session files that cannot match. Without ripgrep, and for queries that could match escaped or label-only text (quotes, backslashes, brackets, parentheses, braces, colons, `$`, edge spaces, or phrases such as "Call ID" and "No handoff"), every file is scanned as before; image-count and comma queries also search every file with an image block. Results always match a full scan.
- `notes list` shows notes newest first with size and modification time, and takes an optional folder `path`. `notes read` of a folder returns its listing.
- Notes and history pages hold up to 40,000 characters, up from 20,000, when the window has room. Handoffs stay capped at 20,000.
- Automatic recovery records cap each tool-result excerpt at 1,500 characters and index the remaining current-window inputs by entry ID, with a one-line preview for owner inputs, instead of quoting them until the record fills.
- Shorter guidance, reminder, and tool descriptions. The reminder asks for rewriting one current-state note in place, the guidance asks for readable prose in handoffs and notes, and `get_context_remaining` is no longer promoted for routine checks.

### Fixed

- On the fork, a checkpoint reminder sent after Pi compacted inside a Posthorse window was removed from model input, leaving the model an extra request with nothing new and no checkpoint prompt.
- `notes search` skips binary files and streams text notes asynchronously; before, one search could block Pi for seconds and load hundreds of megabytes of databases or archives as text. `notes read` of a binary file now says so instead of returning decoded bytes.
- `history read` errors explain what a valid entry ID looks like and point to `history search`.

### Removed

- The experimental Codex prototype (`adapters/codex-posthorse`) and its CI workflow. It was never part of the Pi package.

## 0.6.0

### Breaking Changes

- Requires Node `>=24.12.0`.
- Removes pi-headroom compatibility: `headroom-reminder` entries are no longer recognized, and checkout-local notes are no longer imported into the shared notes directory.

### Added

- Runs on official Pi. Rollover there is a compaction entry that keeps no earlier conversation and carries the handoff as its summary, with no summary model call. `new_context` commits at turn end once every tool in the batch succeeds; automatic threshold and overflow rollover answers `session_before_compact`. The fork keeps native context windows. The host is detected when Posthorse loads.
- `createPosthorse(getPolicy)` lets SDK hosts on official Pi supply their live compaction settings.

### Changed

- Note writes use Posthorse's own same-directory replacement instead of the fork-only `publishLocalFile`, and writes and appends to one note run in order within a Pi process.
- Development baseline: Pi 0.87.1, TypeScript 7, typebox 1.3.34, npm 12. The Codex prototype uses MCP SDK v2 and is tested against Codex 0.157.1.

### Fixed

- Active tool size estimates count tools on official Pi, which reports tool names but not fork tool ids.
- After Pi's own `/compact`, automatic recovery records start at the compaction's kept tail and carry its summary as the prior checkpoint instead of re-listing summarized inputs, and a reminder the compaction summarized away no longer suppresses the next one.
- On the fork, bound oversized retained native receipts before fresh-window dispatch, including results completed during rollover preparation, through the synchronous `registerContextWindowHook`; excerpts share model capacity and preserve complete history or replacement recovery references.
- Align rollover guidance and request cards with native background work continuing across context resets, while foreground tools must succeed before an explicit rollover commits.
- Retain native async receipts across later complete responses during rollover, labeled as evidence that may already have been received or handled.
- Skip circular directory links and missing targets during note listing and search while preserving ordinary linked notes.
- Preserve completed asynchronous tool results during rollover when the response that started them fails or is interrupted.
- Keep namespaced `ask_question` results as ordinary tool evidence instead of treating them as owner answers during rollover.
- Read large history records without repeatedly copying and scanning their unfinished lines.
- Honor Pi context edits and native projection in automatic recovery handoffs, including assistant checkpoints and omitted asynchronous results. Still-visible results remain in the handoff even when their call was edited out or predates the window, without borrowing another call's identity or arguments. Edited handoff references recover replacement text and images through `history read`.
- Keep `history` searches and reads within the current project's session files and their nested subagents, even when distinct projects share a session directory.
- Qualify all-session history IDs by source file so search, pagination, and read distinguish entries that reuse a native ID. Fork copies now appear once per file rather than hiding unrelated matches.
- Count active namespaced tools when sizing handoffs and recovery pages.
- Paginate stored images in history reads so large image messages remain recoverable after a context reset. Continuations carry both text and image offsets.

## 0.5.0

- Requires a fork build exposing native `publishLocalFile`. Note replacements now preserve the previous content when publication fails; note locations and append behavior are unchanged.
- Shares the remaining context budget across notes list/search, history search, and read pages, including continuation metadata and no-match responses. Notes use character offsets; history search uses a query-bound cursor that progresses despite newly appended lookup echoes.
- Uses native system-prompt sections while preserving custom prompts and earlier full-prompt overrides.
- Removes checkpoint reminders from active input when compaction is disabled, while retaining their history entries.
- Labels carried tool results as a trailing batch without a later complete response; interrupted requests may already have received them.
- Describes the configured context limit accurately instead of claiming it is a measured provider hard limit.

## 0.4.6

- Preserves Unicode line and paragraph separators in archived Pi history and Codex prototype checkpoints instead of treating them as JSONL record boundaries.
- Shares the remaining context budget across parallel note and history reads, including returned images, paging metadata, and refusal text, without double-counting results already accounted for by Pi.
- Shares notes automatically when Git metadata is stored separately, including symlinked `.git` directories. Those repositories use the common Git directory; conventional repositories keep their existing location. Old local notes are imported without overwriting shared files or deleting originals.
- Preserves assistant failure status and provider error messages in searchable history.

## 0.4.5

- Adds native expandable cards for context budgets, notes, history, and context requests, with compact previews, result counts, and visible page ranges and continuation offsets.
- Keeps committed context-window handoffs and checkpoint reminders compact until expanded. Model-visible tool text, prompts, context policy, and stored note/history content are unchanged.
- Corrects update instructions to require restarting Pi to load new extension code.

## 0.4.4

- Skips full-branch lookups outside the checkpoint reminder band and when model input contains no checkpoint reminders.

## 0.4.3

Documentation correction; runtime behavior is unchanged.

- Clarifies npm installation and the reload step after package updates.
- Qualifies automatic rollover's compaction fallback and makes the README diagram link absolute.

## 0.4.2

- Shows current-window inputs and unconsumed tool results before the older checkpoint in automatic recovery records.
- Prioritizes original history matches over recovery notes, handoffs, and previous lookups without removing searchable entries or changing full reads.
- Reads each session file's modification time once when sorting, instead of repeatedly during comparisons.

## 0.4.1

Compatibility update for Pi 0.85.0; runtime behavior is unchanged.

- Updates the Pi development dependency and integration CI to the tested 0.85.0 fork.
- Clarifies that linked Pi installations must be rebuilt after updating their source.

## 0.4.0

Renamed to Posthorse (`pi-posthorse`). Requires the `fitchmultz/pi` fork at the revision pinned in the README.

- Claims Pi's automatic threshold and overflow trigger through the fork's new `session_before_auto_compact` hook, before summarization credentials or a summary region are required. A single oversized first turn, an oversized tool result, and a missing summarization login now all roll over.
- Carries the trailing tool batch that no model has consumed yet in the automatic handoff: call arguments, bounded result text, and the entry ids needed to recover the rest. Consumed batches and older assistant prose are still left out. Newly submitted input survives preflight rollover separately instead of being copied into the handoff.
- Returns stored images from `history read`, summarizes images as `[N images: type]` in search results and handoffs, and never embeds base64 in handoff text.
- Reports context as a best available native estimate; `get_context_remaining` shows tokens until Pi's rollover line and until the hard limit, or only the hard limit when compaction is disabled.
- Detects unsupported small-context configurations (fewer than 10,000 usable tokens) with an actionable message instead of rolling over every turn; explicit and automatic handoffs plus unknown-usage read pages leave half the fresh capacity after prompt/tool overhead and pending input free, while known-usage pages budget returned images, shrink to the remaining space, and preserve the offset when refused.
- Reads Pi's effective compaction settings through `ctx.getCompactionSettings()`, so untrusted project settings are ignored exactly as Pi ignores them.
- Fingerprints reminders by window, context size, and reserve; switching to a different context size gets a fresh reminder and stale ones are filtered. Legacy `headroom-reminder` entries remain recognized. The reminder band uses usable context rather than the full model window, avoiding immediate checkpoint loops with a large reserve.
- Notes resolve the repository root from nested directories and linked worktrees (absolute or relative `gitdir`), page long reads with `offset`, allow an empty write to clear a note, append one atomic newline-terminated record per call, and center search excerpts on the match.
- History flattens `bashExecution` entries (placeholder only when Pi marked them `excludeFromContext`), reports fork-copied entries once, and documents all-session ordering as newest-modified sessions first.
- Adds CI (Node 22.19 and 24), `prepublishOnly`, and `scripts/integration.sh`, which loads the real extension into the fork's test harness without API keys.

## 0.3.1

- Resolves `notes` to the main checkout when Pi runs inside a linked git worktree, so every worktree of a repository shares one notebook and notes outlive the worktree.

## 0.3.0

- Rebuilds automatic handoffs as bounded recovery records that retain direct user inputs, `ask_question` outcomes, visible coordination, and a clearly stale older checkpoint without inferring state from assistant prose.
- Lets Pi's enabled automatic compaction lifecycle own threshold, overflow, and restart rollovers; disabling compaction now disables automatic headroom behavior while leaving `new_context` available.
- Makes the checkpoint reminder imperative and best-effort, aligns its cutoff with Pi's first actual trigger token, and filters wrong-window reminders from model input.
- Searches nested session files and returns newest history matches first while keeping reads streaming and bounded.

## 0.2.2

- Keeps active work running across automatic rollovers without starting another response after completed work.
- Carries the current window's user requests and constraints into automatic handoffs.

## 0.2.1

- Streams archived history and stops at the requested entry or result limit, preventing heap exhaustion in large session directories and parallel reads.

## 0.2.0

- Replaces extension-only context slicing with Pi's native, persisted `context_window` boundary.
- Makes `new_context` atomic after the full tool batch and adds an optional persisted handoff.
- Replaces the per-request meter with stable guidance, one checkpoint reminder, and `get_context_remaining`.
- Converts automatic summary compaction into a no-summary rollover.
- Makes history search normalized and window-aware, with paginated reads for complete recovery.

## 0.1.3

- Follows the pi package contract: `typebox` and `@earendil-works/pi-coding-agent` are optional peer dependencies (pi provides them at runtime); the pinned copies moved to `devDependencies` for local validation only.
- Adds MIT license and package-gallery metadata.

## 0.1.2

- Declares `pi.extensions` in `package.json` so `pi install` actually discovers and loads the extension.

## 0.1.1

- `new_context` cuts persist across process restarts via a `headroom-cut` session entry (`firstKeptEntryId`); resume slices from the same point instead of reloading the full transcript.
- Guidance reads the user's real compaction settings and states the actual auto-compaction threshold; warns when compaction is disabled.

## 0.1.0

Initial release: live `[headroom]` context meter, `new_context` hard cutover tool, persistent notes in `.pi/notes/`, transcript history search.
