# Ownership and lifetimes

Posthorse owns recovery policy and note provenance. Pi owns the agent loop, tool execution,
session journal, context projection, and file-tool mutation queues. These boundaries apply to
official Pi and to the maintained fork.

## Runtime and request state

Pi creates an extension instance for one session runtime. New, resumed, forked, and reloaded
sessions get new instances. Pi owns teardown and releases the old instance's notes store,
captured calls, reset requests, page reservations, caches, and prompt options with the runtime.
Posthorse does not clear them at `session_shutdown`: the maintained fork can dispatch that
event while an interrupted turn is still settling and saving its final tool receipts.
Captured calls remain available through `tool_execution_end`, including during shutdown.
Shutdown does not delete journal entries or notes.

| State               | Owner and validity                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reset requests      | The current foreground tool batch. A request from a background call that outlives the batch is rejected.                                                                                                                                         |
| Idle commands       | `/new-context` and `/rollover` share one in-flight request per session manager. The manual hook claims its token once. Completion or refusal releases the request.                                                                               |
| Page reservations   | One model turn. They track output not yet reflected in Pi's usage, not a durable entitlement to future capacity. A late background result is admitted using the current usage and current turn's reservations.                                   |
| Prompt options      | One agent run, from `before_agent_start` through `agent_settled`. A run may include several model turns. Pi fires `turn_start` after `before_agent_start`; a turn boundary must not clear these options.                                         |
| Captured note calls | From `tool_call` through `tool_execution_end`, including their captured scope and working directory. If initialization failed before capture, later successful notes calls can record their own call ID but cannot reconstruct missing ancestry. |
| Session notes       | The binding, owned paths, parent snapshot, and known scopes belong to the whole session, not a selected branch. `/tree` does not undo filesystem writes.                                                                                         |
| Epoch cache         | One manager, session ID, journal path, and leaf entry object. Pi's `getEntry` returns stored entries; object identity certifies an unchanged leaf or append-only ancestry.                                                                       |
| Policy snapshot     | One synchronous evaluation. After filesystem or process awaits, callers take a fresh snapshot rather than reuse old settings or usage.                                                                                                           |
| Note digests        | A discovery instance. A digest is reused only while the file identity and session revision still match.                                                                                                                                          |
| Card expansion      | Only if the host does not pass a boolean `options.compactView`: a `WeakMap` holds expansion state for each saved message object. Replacing the message starts fresh click state.                                                                 |

The provider-summary capability is fixed by the loaded host packages. Posthorse probes it at
import without comparing version strings. The package loader must resolve Posthorse's SDK imports
to the host SDK. In particular, sharing `withFileMutationQueue` requires sharing that module
instance, not installing a second copy with the same version.

The `context_with_system` handler edits a request's cloned message array and system sections.
It must never edit the session journal's message objects. Pi passes those edits to later handlers
and returns the resulting messages to the provider. Forced prompts are handled separately by
request-local guidance because the host applies forced text after that hook.

Paged output uses `PageAccess.deliver`: it reconciles usage, calls a synchronous page builder,
and reserves the returned text and images before returning. Callers finish their asynchronous
reads before entering this operation. Page sizing is private, so a caller cannot hold an
unreserved size across an await or forget to reserve the completed result.
Tool-only hosts have no local model turn, so independent requests size pages without sharing
reservations.

Session discovery caches immediate directory listings and parsed journal headers separately.
Every search checks each nested directory and file again: a new grandchild or an in-place
header rewrite does not update the top-level directory timestamp. Membership and sorting
share file metadata only inside that search. Detached `background-commands` job trees and
`.pi-agent-browser-artifacts` captures are not journal directories.

Only project-wide `history` searches populate the SQLite cache in the host agent directory's
`cache/posthorse`. Each sessions root has its own database with two tables: immediate directory
listings and session headers, including sibling fork edges. A parsed header shared by several
launch roots is persisted separately in each archive. The 16 most recently used archives track
committed headers weakly. Unchanged database and WAL files let warm searches skip SQLite;
SQLite's schema version distinguishes in-place rebuilds. A changed directory
listing also prunes deleted files and vanished subtrees. The cache contains private paths and
session identifiers; it can be discarded between searches. Turns, compactions and archive reads
never maintain it. A qualified read can look up a child run journal's file key in memory or
via the read-only header index. The path is a hint: current project ownership and journal
headers still determine membership. Without an index entry, lookup walks run directories
until a filename matches.

Discovery writes run in a short transaction while the ripgrep prefilter scans the eligible
files. If the database is unavailable, corrupt or busy beyond a short timeout, discovery
proceeds from the filesystem. Ripgrep remains the sole full-text prefilter. No journal bodies,
search terms or line offsets are persisted.

Session notes share directory entries between full and folder listings. Each lookup rechecks
directory and file identities and resolves aliases in the requested tree. A recorded write
invalidates its leaf; unchanged records retain their search misses, UTF-16 row lengths and
copy comparisons. Whole listings are reused only without warnings or live ancestor references.
The page builder formats just the window it can deliver.

## Journal ownership

Pi alone appends, reparents, and persists session entries. Posthorse appends custom entries through
the extension API; it never rewrites a journal file.

- A notes snapshot is published before its binding entry. Initialization recognizes the same
  manifest owner after a failure between those operations.
- Note-touch entries can precede their receipts. Recovery uses them only when the corresponding
  root receipt is visible; a touch without a visible receipt is not evidence delivered to the model.
- Note-touch paths are normalized before ownership is updated or journaled. Readers normalize
  accepted relative aliases from older journals too, so deleting a private `./task.md` does not
  restore an inherited `task.md`.
- Each tool call can record adoption and then its completed effects for several files. Recovery
  keeps the last effect per owner, receipt, call, and path, in final-effect order. Verified effects
  determine clear and delete state. Compatible receipt content can still prove a retained full
  write or partial edit; an inferred edit cannot override a verified clear.
- Evidence reconciliation and note-state replay share a lexical path key. Dot segments and
  separator spelling do not split a file's effects into different notes. This key does not resolve
  old journal paths against the current filesystem.
- Reminders belong to a window and budget. Ended-window reminders and unsent trailing reminders
  leave model input, except inside the unchanged prefix protected by a provider summary block.
  Already-sent current-window reminders stay in place so the sent prompt prefix remains
  append-only. When an unsent trailing current-window reminder is filtered out, a durable
  `posthorse-suppressed-reminder` custom entry records its journal entry ID so later replies or
  setting changes never re-insert it mid-history.
- A cancelled compaction can leave an inert `posthorse-boundary` marker. Only the compaction entry
  establishes a boundary.
- `/new-context` retains only a checkpoint with bounded note pointers. `/rollover` uses the same
  recovery and safe tail as automatic rollover but never requests a provider block. Its boundary
  continues the recovery chain and starts fresh guidance without counting as an automatic rollover
  for rapid-rollover advice.
- Both commands use Pi's public manual compaction hook. A claimed command supplies a draft or
  cancels; ordinary `/compact` stays Pi-owned. Optional text stays outside the record. Posthorse
  sends it only after verifying the kept entry, summary, marker and reason returned by Pi, or
  after verifying it fits the unchanged window when no boundary is needed.
- Entry types, version markers, and receipt wording are storage formats. Changing their producers
  requires preserving readers for journals written by previous releases.

Guidance delivered by the request hook is journaled before that request is sent. On the fork,
the provider-summary request can run the hook during compaction; its entries remain in the
journal. A summary block keeps the previous guidance anchor and its exact delivered bytes.
Without that retained anchor, a new epoch retires the old in-memory delivery state. Tree
navigation resets the cache and reconstructs the selected branch from the journal.

Retained-tail matching compares the projected journal payload, including tool-call linkage and
outcome, in journal order. An opaque custom-message presentation as an empty system-section
patch must preserve its timestamp and order. A directory snapshot presented as a user message
must also match the recorded cwd and notice. Timestamps are correlation values, not globally
unique IDs; presenters must not replace one retained message with another message's patch.
If a projected tail cannot be matched, Posthorse leaves its order unchanged. A host without
session projection retains the positional contract: preceding handlers must preserve the
retained message count and order. Provider-summary-held prefixes are never reordered.

Turn-end boundary drafts see the preview available when their handler runs. Later editors must
replace or remove a draft if they change its evidence. The native compaction hook runs after
turn-end handlers; the eager threshold fallback does not.

On coding-agent hosts, `pi.events` channel `pi-posthorse:steering-budget` emits
`{ type: "ready", sessionId }` at `session_start`. Extensions subscribe in their factories and
match the current session ID. The ready notification also has a non-enumerable
`owns(sessionManager)` check to distinguish runtimes sharing a session ID without keeping their
managers alive. Posthorse then emits `{ type: "turn_end", sessionId }` once per
completed, non-aborted turn, synchronously after its decision and before Pi polls steering.
A prepared draft adds `boundary: "explicit"` for a retain-none `new_context` reset or
`boundary: "threshold"` for a fresh-window threshold rollover. Both estimate `remainingTokens`
from that draft, accounting for the prompt, tools, guidance, pending input, safety margin, and
the actual handoff. The threshold estimate also accounts for mandatory media, the selected tail,
and any provider summary reservation. If fresh capacity is unknown, the draft carries its
`boundary` without a count; an estimate for the previous projection does not apply. A deferred
reset or ordinary turn carries neither field. A prepared draft also carries a non-enumerable,
in-process `matches(summary, firstKeptEntryId)` method. It compares the original handoff and
retained-entry anchor without keeping a reference to the session. Pass `null` for a retain-none
draft, including when Pi records the committed compaction's own ID as its anchor. A match does
not certify other projection changes or a commit. The notification does not change Pi's steering
or cancellation rules.

Turn-end notifications also carry a non-enumerable `messageEntryId` to identify the producing
turn. When earlier handlers proposed model-visible changes, `withPreview(price)` lets a listener
price the native preview available to Posthorse during the synchronous notification. It does
nothing after the notification returns. Keep derived counts, not the borrowed turn or its messages.
Handlers that run later should prefer their own newer preview.

## Notes and filesystem resources

Project notes are shared across sessions and processes. The host file mutation queue serializes
same-file operations inside one process. It is not a cross-process lock or a multi-file transaction.
Replacement publishes atomically; append uses one `O_APPEND` write. Neither promises global
ordering among different processes.

A fork owns its published private scope. An inherited file is borrowed live from its source until
copy-on-first-edit through supported file tools. Shell commands and edits to the parent's own
path do not become private-copy operations. Bookkeeping cannot infer effects of arbitrary tools.
Notes remain user data when a session ends or its journal is removed. Journal absence alone is
not proof that a private scope can be deleted: other sessions and descendants may still reference
it, and its journal may live on another device.

The manifest records adopted files; the journal records later writes and deletions. Preserving
both preserves provenance. Removing a parent's journal can lose deletion evidence even when
its manifest survives.

Reference resolution checks disk, the fork manifest, and already-copied entries in the active
session's own journal before reading an ancestor journal. Ancestor scans for reference resolution
stop once the provenance chain reaches a terminal project scope (`scope === ""`), because a
project scope never relies on journal tombstones. A previously observed post-fork tombstone in an
intermediate fork journal is live-verified on disk by reading only its exact newline-delimited
JSONL byte range (and 4 KiB headers along intervening forks via `sessionLines`); if any file was
rewritten or shifted, verification falls back to a full scan. Nearer intermediate fork journal
scans are deferred while checking nearer scopes on disk first, so a deeper O(1) tombstone
terminates without streaming nearer journals, while any deeper candidate file or error still
evaluates every deferred nearer journal first. Proving the absence of a post-fork tombstone for
an untouched ancestor note in a changed intermediate fork journal still requires scanning that
intermediate journal, because filesystem `stat` metadata cannot prove that file growth was
append-only. Fork manifest and scope-inventory caches are bounded per session (128 entries, with
manifest weight caps), remain validated against live filesystem stats on every lookup, and use
scan-resistant pinned-front admission during full-project discovery so enumerating an unbounded
tail of older forks never evicts the resident working set.

Each notes binding belongs to one session and absolute root. A directory-owner reply selects
that project's root. `notes` resolves the Git layout and directory aliases on every operation;
only ordinary file tracking can reuse a short-lived lookup. Without a directory owner, resuming
away from the saved binding preserves its location. Recovery uses the destination to decide
whether a relative name is usable; it never initializes a fork snapshot or relocates old touches.
Fork ownership survives a resume or a directory change. A snapshot copies a note's bytes, not
the parent's authorship: only the fork's own writes can supersede its earlier checkpoint. Until
the destination has a matching private binding, recovery uses absolute paths for those writes.

Snapshot creation owns its `.staging-*` folder until publication and cleans it on a handled
failure. Discovery ignores staging folders, including crash leftovers. Atomic note publication
reserves filenames `.posthorse-<lowercase UUID v4>.tmp`, and keyed note mutations reserve
`.posthorse-append-*` metadata in the notes directory:

- `.posthorse-append-claim-<targetHash>` is the per-note mutation claim directory and
  `.posthorse-append-key-<sha256>` is the per-key claim directory. Each holds one owner marker
  (`<pid>-<uuid>` with process start metadata). Acquisition stages the marker in a sibling
  directory and renames the whole directory into place. Release renames the claim directory
  to `.posthorse-<uuid>.tmp` and removes it.
- `.posthorse-append-intent-<targetHash>-<sha256>.json` records a keyed mutation's identity,
  canonical target, idempotency key, and pre/post digests before applying it.
- `.posthorse-append-receipt-<sha256>.json` records the settled `committed` (`appliedAt`) or
  `conflict` (`message`) receipt for an idempotency key and is retained for future replays and
  conflicts.

A dead marked claim owner is recovered on the next mutation under the same one-second wait
budget as manifest claims. Observing a different owner marker renews the wait and resets retry
backoff. Aborting a note tool or guarded edit stops its claim wait without disturbing the current
publisher. An unmarked legacy claim directory is preserved and reported busy.
Intents are removed when a mutation settles or recovery proves no bytes were applied; an
externally changed target settles as a conflict receipt. Receipts are never removed
automatically.

Standalone notes list and search omit publication temporaries (`.posthorse-<uuid>.tmp`
with a lowercase version 4 UUID) and append metadata (`.posthorse-append-*`, case-insensitive),
including directly selected paths and symlink aliases. Other names, such as `.posthorse-plan.md`
and `.posthorse-user.tmp`, remain ordinary notes. Explicit reads can inspect a leftover
publication temporary. Reads and writes reject append metadata names as reserved. Durable
relative note paths reject any `.posthorse-*` segment. Inventory, session shutdown, journal
removal, and age-based sweeps never delete publication temporaries or append metadata.

Adoption is performed while holding the destination file's native mutation queue. It does not
acquire that queue recursively. Manifest updates acquire a different queue after the note queue;
no path acquires those locks in reverse order.

Fallback manifest publication, used on filesystems without hard links, claims the destination with
a directory containing a unique marker, PID and process start time. A dead or recycled PID
releases the claim; a slow live publisher keeps it, and a live PID without a verified start time
keeps its claim too. A successful self-identity lookup is reused for that process. Waiters check
PID liveness without a subprocess and use native `/proc` start times on Linux and Android. Where
start times require a subprocess, a waiter reuses its last matching process identity across
handoffs and checks again if ownership stalls. A different process or recorded start time gets
a fresh lookup. Aborting stops the wait and cancels a probe that no other waiter needs. Retries
and subprocess probes share a one-second wait budget while ownership makes no progress. A final
check can observe a release or handoff that raced the deadline and still record the native `/proc`
identity if it acquires the claim. Automatic recovery takes over only a verified abandoned marker.
An unmarked legacy claim directory is never removed automatically; publication fails with the path
to remove after confirming no other Pi process is publishing that manifest. While holding the claim,
the publisher checks again for a completed manifest and renames the staged file only when the
destination is still absent.

`notesDir()` moves a checkout-local notes directory outside a Pi package on first use. If the directory reappears, missing files move into the existing store. Conflicting files stay in place and the relocated store takes precedence.

Notes read, list, and search offsets refer to live content, not a frozen snapshot. Each call
reads current data; edits between pages can shift content or ordering. Start again at offset
zero after a change when a consistent traversal matters. Independent callers do not share a
path-keyed paging lease.

Journal-line readers own their open handle until the async iteration finishes. `line.text()` uses
positioned reads, so advancing the iterator does not invalidate it; exhausting or returning from
the iterator closes the handle. Consume callbacks while that iterator remains open. File handles
and streams close when their owning operation exits. Archive search subprocesses receive the tool's abort
signal; cancellation and completion remain owned by the native process API. Archive prefilter
groups run up to four subprocesses at a time per search, with a 64 MiB output bound per
subprocess. If filtering fails without cancellation, the full candidate set remains
eligible for the regular history reader.

## Borrowed tool contracts

Tool names are not a sandbox or proof of authorship. Extensions execute with host trust.
On official Pi and Fitch Pi, Posthorse owns `notes`, `history`, `new_context`, and
`get_context_remaining`. Durable and Roam negotiate tool ownership: a host can own or rename
`notes` and provide its own history and reset tools. Integrations must respect the host's effective
registrations and namespace rules.

Owner-answer recovery requires an effective unnamespaced `ask_question` registration. A
registration is a host trust decision, not cryptographic proof of authorship. Direct results
must be successful and linked to a projected unnamespaced call. For a plain-text blocking tool,
success means the text is the answer. Report cancellations and timeouts as structured flags or errors.

For nested calls, Fitch Kit records the native parent and child call IDs and structured result
in a `fitch-kit-nested-question` custom entry. It projects no messages, even inside a retained
tail. Recovery uses that entry independently of the outer tool's text, bounded call list or
completion. With deferred delivery the pending direct or nested receipt and later visible
`fitch-kit-question-reply` share the request ID. Posthorse joins them in branch order across
automatic windows. Context edits cannot revive the original answer from stale details. A question
is context; only the answer is owner input.

On the first core file call, note tracking asks the loaded SDK's `ls` tool to list an in-memory
directory. Its first lookup reveals how Pi resolves a leading `@` and a Unicode space without
touching the filesystem. Official Pi 1.9 and 1.10 strip one leading `@` and fold Unicode spaces
before expansion. Official Pi 1.11 and current Fitch Pi keep both on writes. On those hosts,
reads and edits try the exact name and its macOS variants before trying ordinary spaces.
Only the argument varies, never the working directory or expanded home. If no private
spelling exists, an edit tries inherited notes in the same order before copying one into
the private scope. Batch editing tools keep their own literal path and committed-file
receipt contracts.

An absolute `workingTarget` on the receipt wins over `workingPath` and the preflight spelling.
Bare native tools do not report their target; nested calls retain arguments and status but no
result details. When a successful call would otherwise replay to a different file, Posthorse
records its absolute path in a `posthorse-file-target` entry keyed by tool call ID. Only a
matching receipt counts as evidence. Unmarked historical calls use the legacy spelling rules,
regardless of the host replaying them. Recovery never tests which spelling exists today:
deleting a file or creating a namesake cannot change the working set. Unknown results cannot
be treated as successful writes.

Optional SDK members are tested by capability presence. Missing fork enhancements must leave a
complete official-Pi path; version equality is not proof of capability or runtime qualification.
