# Context recovery: guarantees and limits

Posthorse is a no-summary rollover policy plus tools for recovering earlier work. It is useful when
exact evidence and explicit task notes matter more than an automatically written narrative of the
conversation. Recovery is available to the model, not guaranteed recall by the model.

This guide describes the source revision you are reading. Safe recent-tail retention on automatic
rollover and the notes-only reminder belong to the [0.10.0 changes](../CHANGELOG.md#0100). For an
installed package, consult the changelog for that version. Default-branch documentation can describe
changes not yet published; a source version or changelog heading alone does not confirm npm
availability.

## What changes compared with official Pi?

Official Pi already preserves the session journal when it compacts. Its normal compaction combines a
model-generated summary with a recent-message tail, selected using `compaction.keepRecentTokens`.
Posthorse does not introduce transcript persistence, and stock compaction does not simply erase
all recent messages.

With Posthorse loaded:

| Path                               | What the next context receives                                                        | Summary-model call                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Supported automatic rollover       | A bounded recovery record and a safe recent-message tail, reduced if necessary to fit | No progress summary. Fitch Pi may request a [provider-specific block](#provider-summary-blocks). |
| Idle `/rollover`                   | A safe recent tail followed by the same kind of recovery record                       | No, including on Fitch Pi                                                                        |
| Idle `/new-context`                | A clean checkpoint with pointers to task notes, without prior conversation            | No                                                                                               |
| Explicit `new_context`             | Optional handoff, with no prior messages retained                                     | No                                                                                               |
| Manual `/compact`                  | Pi's normal summary and retained tail                                                 | Pi's normal summarization                                                                        |
| Unsupported small automatic budget | Pi's native compaction fallback                                                       | May use Pi's summarizer                                                                          |

The practical additions are project-wide `notes` with private fork scopes, model-callable `history` search/read, context guidance,
and a best-effort checkpoint nudge. The automatic record is assembled from selected inputs, tool
evidence and history pointers; it is **not an automatic narrative summary of completed work**.
The model still needs to read notes or history and check live state. There is no universal claim
that this policy is better than stock compaction for every task. The [field study](field-study.md)
reports how agents used the notes, the history tool and the record in one user's sessions. The
[controlled comparison](controlled-comparison.md) runs the same long coding tasks with stock
compaction and with Posthorse on two models.

See the [reference](reference.md#how-it-works) for record selection, provenance and budget details,
and Pi's [compaction reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)
for the stock algorithm.

## Provider summary blocks

At an automatic threshold rollover, Fitch Pi can ask eligible Anthropic Messages and OpenAI
Responses models (including Codex and Azure) for a block. This is an extra paid call. Official Pi
and overflow recovery skip it. Posthorse also skips it for OAuth `openai` on `openai-responses`
when `baseUrl` is unset or `https://api.openai.com/v1`, and OAuth `chatgpt-secondary` on
`openai-responses`. For `chatgpt-rotate`, it skips the call when the last completed reply from that
provider used `openai-responses`, even if the model is not marked OAuth. The host and provider
determine what the block covers. Keep using notes for exact task state.

### GPT-6.3 Astra on OpenAI Responses

On Fitch Pi builds with [full-window compaction](https://github.com/fitchmultz/pi/blob/main/packages/coding-agent/docs/compaction.md#provider-summary-block),
Pi sends the entire active window, including recent reasoning, to OpenAI before changing the
prefix. The next request carries the retained messages and tool results, then the encrypted block,
then the recovery record. The retained messages can start with a user message. Pi can still
request the block when no messages fit or `compaction.keepRecentTokens` is zero.

The block can carry conclusions from recent reasoning but is lossy. Pi keeps the original
reasoning items in the journal rather than replaying them under a changed prefix, where OpenAI
can reject them. Older Fitch Pi builds use the prefix behavior described below.

When no messages are held by a provider summary block (`held === 0`), Posthorse strips
`thinkingSignature` from retained assistant thinking blocks for `openai-responses`,
`openai-codex-responses`, and `azure-openai-responses`. It drops a signed block if its thinking text
is empty and leaves the journal unchanged.

### Claude reasoning in the retained tail

A Claude model accepts the reasoning of an earlier reply only while every message before that reply
is unchanged. A rollover replaces the older messages, so Claude drops the reasoning in every
retained reply. The replies, the tool calls and the tool results stay.

Pi can prevent that drop with a [prefix summary block](https://github.com/fitchmultz/pi/pull/443).
The provider writes the block, which stands where the older messages stood. Posthorse requests it
only when the retained messages start with a completed assistant reply.

A rollover with a block differs in these ways:

1. Pi sends one more request to the session's model, with the session's login. Posthorse asks for
   one line of at most 20 words that names the active request, points to the latest note and says to
   read it if relevant and continue the active request. The note may belong to an earlier task.
   Without a note, it says to continue the active request using the retained context. It states no
   progress and no next step: the note, the record and the retained messages hold the task state.
2. The next request starts with the block. The retained messages follow as the model last saw them,
   and the recovery record follows the retained messages.
3. Posthorse adds no marker before the retained reply and changes no message before the record.
   A task-note reminder among the retained messages stays in model input. The leading system
   guidance stays locked to the text the block was signed under. On the tested Claude route,
   preserving the prefix kept the retained reasoning valid.

The request adds time and cost to the rollover. With `claude-fable-5-2` and windows of 112,000 to
326,000 tokens, the request took 3 to 9 seconds and cost 2 to 7 US cents. The provider's prompt
cache held the window in those measurements. When the cache has expired, the request reads the
whole window at the uncached input price. That case was not measured. Pi waits up to 30 seconds for
Anthropic Messages and 120 seconds for OpenAI Responses.

Pi continues the rollover without a block in these cases, and Claude then drops the retained
reasoning as before:

- The rollover follows a context overflow.
- An extension replaced the system prompt of the run.
- The rollover retains no recent message.
- The request fails, is refused, or exceeds the provider's timeout.

Pi writes the block, or the reason for its absence, to `providerSummary` on the compaction entry in
the session file. Only the model that wrote a block can read it. After a switch to another model, Pi
sends the line as text, and the retained reasoning is dropped.

Another extension can undo the effect. Claude drops the retained reasoning again when an extension
changes, removes or inserts a message before the recovery record. A `pi-change-working-dir`
checkout older than its commit `6e034f8` does that in a session that changed directory: it inserts
its directory update after the leading system messages. `pi update --extensions` installs the
corrected package.

A 20-minute session on `claude-fable-5-2` made two rollovers with a block. The first request after
each rollover sent 4 and 3 retained reasoning blocks, and Claude dropped none. In two sessions on
the same task without a block, the first requests after four rollovers sent 11 retained reasoning
blocks, and Claude dropped all of them. No test has measured whether the retained reasoning changes
the quality of the work.

## Available evidence is not guaranteed recall

Automatic rollover and `/rollover` keep safely paired recent messages according to Pi's effective
`compaction.keepRecentTokens`. The budget is approximate: Posthorse can shrink the tail past whole
groups or retain none if no safe group fits. Setting it to zero drops consumed history.
Before a request, automatic rollover sets aside room for new media and the rest of its turn,
including paired tool calls and results. If that turn cannot fit even without older messages,
Posthorse cancels rollover and suggests a smaller attachment. After the model replies, reported
prompt growth helps size the media so that replaying it cannot immediately fill the new window.

The recovery record is also bounded, with selected inputs, short tool-result excerpts and entry
IDs rather than the full discarded conversation. When room remains after the evidence and
pointers, the index shows more of the other owner inputs and parent assignments. If one is still
clipped, an ellipsis marks the gap. Use its entry ID to read the original in history.
When Pi records a sender, recovery and history use it even if several inputs arrived together or
share the same text. Only direct human input and verified owner answers count as owner decisions.
Parent assignments and other senders keep separate labels. Older journals retain their existing
source markers.
Later rollovers can trace the original task,
carried instructions and task notes through `/rollover`. Both `/new-context` and `new_context`
end that chain and deliberately keep no recent tail.

If the most recent compaction was an automatic rollover fewer than 20 assistant turns ago, the
next automatic handoff includes [advice on narrowing tool output and saving findings](reference.md#how-it-works)
when there is room.

When Pi recognizes an expanded skill, the recovery record shows `/skill:name` and the caller's
arguments. The expanded skill text remains available through `history read` using the same entry ID.

When Pi provides `parseReplyBlock`, the recovery record puts your reply first and labels the
selected passage as context only. If Pi returns separate parts for a message, matching numbers
link each answer to its passage, even if one answer is blank. Your introduction stays first.
The record uses the latest edit and skips the link to the immediately
preceding assistant message, which may be unrelated. History keeps the original entry and its
edits. On hosts without the parser, the whole message remains ordinary text.

Earlier material remains recoverable from the saved journal, subject to the tool's scope and
normalization. That does not mean all of it is in the next request, will be searched for, will match
the chosen query, or will be interpreted correctly. A carried owner request may already be handled;
a tool receipt or old note is evidence of a past event, not proof of current state. The model is
instructed to restore task state and verify it before taking stateful or external action, but those
instructions are not an enforcement mechanism for every downstream action.

### Search is literal and scoped

- `history search` and `notes search` use case-insensitive text matching, not semantic retrieval.
  Try exact paths, tool names, distinctive phrases or call IDs; synonyms alone may not match.
- History searches normalized entry text, not arbitrary files or the visual contents of images.
  Use `history read` to retrieve an entry's stored images and remaining text. If the host cannot
  load a separately stored image, the page identifies the unavailable attachment.
- By default, history searches the active branch and skips entries whose full text is already in
  active context. `all: true` adds eligible session files in the project's Pi session directory whose
  saved working directory matches the launch directory when `change_dir` is inactive or stays in the
  same project. When you switch projects, history uses the destination Git worktree root, or the
  selected directory outside Git and still searches your active journal for entries outside the
  active context. The scope also includes project subagent
  runs under sibling `agent-runs/<session-id>/` directories (and nested subdirectories). It is not a
  search of every project, every worktree or every session directory on the machine.
- Follow the returned search cursor, text offset and image offset. A page or excerpt is not the
  complete result. Pages share the remaining context budget; near the rollover line they shrink to a
  1,000-character minimum body and Pi's rollover handles the overshoot, so keep paging with the
  returned cursor or offset. All-session hits have file-qualified IDs; keep the complete ID for reads.
- Notes search skips binary files and files larger than 1 MiB. Search results are live, not an
  immutable snapshot; external edits or session-file reordering can change later pages.

The [tool reference](reference.md#tools) covers ordering, pagination and exact archive scope.

## Checkpoints and lifecycle boundaries

The notes reminder is a best-effort nudge during a working run, not a successful note write or a
transactional checkpoint. It does not wake a finished agent or require a reset. A large turn,
overflow, restart or model change can reach rollover without the reminder; the model can also fail
to update the note. Save important decisions and constraints as you work, rather than waiting for
the nudge.

`new_context` is admitted only after its own successful callback and successful foreground sibling
tools; errors, aborted turns or a handoff that no longer fits can prevent commitment. Its request
card is not confirmation. Look for Pi's committed compaction card. Posthorse's automatic and
explicit rollovers neither stop nor serialize background work outside that foreground batch;
inspect its actual status before repeating an operation. The idle commands and `/compact` use
Pi's manual compaction lifecycle. Pi owns how that lifecycle handles background work.

Use [`/rollover [message]`](reference.md#rollover-message) to reduce context while idle without
replaying the discarded conversation to a summarizer. If no new conversation has arrived or
the entire conversation fits the recent tail, Posthorse skips the boundary. Optional text still
starts a normal model request if it fits the active window.

Idle time and provider-cache expiry do not trigger a Posthorse rollover. Below-threshold idle
sessions keep their context, so a cold resume can still send a large request. See
[idle sessions and cache expiry](reference.md#idle-sessions-and-cache-expiry) for the scheduling
limitation and the supported explicit alternatives.

Cancellation is not a rollback guarantee. In official Pi 1.9.0, explicit resets and the eager
turn-end threshold fallback return boundary drafts before later handlers finish. The host commits
the final drafts without another abort check, so a late abort after Posthorse's checks need not
prevent that boundary from being saved. This is distinct from native automatic compaction, which
checks its compaction abort signal after `session_before_compact` handlers and before appending.
Do not assume `ctx.abort()` retracts persisted boundaries or other completed side effects.

Automatic rollover is not a guarantee that every provider request fits:

- Pi must successfully prepare compaction before the automatic hook runs. Posthorse additionally
  handles a supported threshold case at completed turn end in fresh windows without a subsequent
  projected turn-start input; it does not replace Pi's entire recovery scheduler.
- Overflow and truncated-response recovery remain host-owned. Some tiny responses can miss native
  recovery, and oversized initial input can reach the provider first. The configured context limit
  and `get_context_remaining` are capacity estimates, not measured provider acceptance boundaries.
- The native automatic hook cannot inspect not-yet-drained queued message bodies. Recovery headroom
  is not a strict bound on arbitrary later input. The host and custom transports own physical request
  sizing and output clamping.
- Keep one Posthorse copy and one automatic compaction policy loaded. Other projection-editing
  handlers can affect the eager turn-end fallback; handler ordering matters. See the
  [settings reference](reference.md#settings) before combining lifecycle extensions.

These boundaries depend on the exact host version. See [host compatibility](reference.md#official-pi-and-the-fork).

## Context edits are not deletion or a privacy boundary

Recovery construction respects Pi's projected context: omitted entries stay out and replacements
supersede their originals there. The underlying journal is still append-only. Edited-away originals
remain searchable; reading an original entry ID returns the original entry's normalized text and
supported images, subject to history's scope and exclusions. Reading a replacement ID returns the
replacement's normalized text and supported images under the same limits. Removing text from active
context therefore does not erase it from
storage or prevent later retrieval.

Posthorse makes no network requests, but notes and retrieved history become input to the selected
model and provider. History can include thinking, tool arguments, failures and images. Notes are
plaintext, shared across linked Git worktrees, and may be committed unless ignored. Uninstalling
Posthorse does not remove notes or Pi history. Use the actual paths reported by the tools and your
storage/provider policies for sensitive data; do not treat a rollover or context edit as redaction.
See [storage and privacy](reference.md#data-and-privacy).

## Fork notes and concurrent work

A fork copies the notes used on its selected branch into its own writable scope. The parent and
child can edit the same relative note name independently. The copy uses current source bytes,
not the contents at an earlier conversation entry. Resuming or navigating with `/tree` does not
restore old file versions.

Project-wide lists and searches include completed fork scopes, with selectors for read-only
comparisons. Unchanged inherited copies collapse into one row with references to the other
scopes. A note found on another inherited branch can be read as a live reference. An edit of
its private path copies it first and then applies there. Append adopts without discarding the
inherited text. A deleted child-owned note stays deleted rather than falling back
to its parent.

Nested note writes remain recoverable even when Pi omits their arguments from a compact script
receipt. Posthorse records verified effects and follows the launch branch, not the physical
position of a late metadata entry. This does not change native cancellation or background
completion delivery. Compact metadata never proves that full note content is visible; recovery
asks the model to read the note. See [fork notes](reference.md#forks-references-and-discovery).

Use concise current-state notes recording constraints, decisions, exact evidence locations and next
steps. For concurrent agents, use separate per-agent/task files or an explicit single-writer handoff.
Prefer targeted file edits for small changes instead of repeatedly sending an entire note, but only
when that writer owns the note. Use the editable path from a current-scope `notes read` rather
than assuming that a worktree-local `.pi/notes/` is the storage location. Read-only references use
scope selectors instead. Unrelated nonfork sessions still share the original project scope.

The notes tool orders writes and appends to the same note within one Pi process. Across processes,
full-file replacements do not merge concurrent edits or appends; a later replacement can overwrite
another writer's work. Do not replace or edit a note while another process appends to it. External
file-editing tools can also perform read/modify/write operations that overwrite concurrent changes.
The notes tool's replacement uses atomic publication: readers see the old or new file, not a partly
written replacement. That is not a cross-process transaction or a promise of power-loss durability,
ACL or extended-attribute preservation. These guarantees do not extend automatically to external
editors.

## Cost and a practical recovery routine

Skipping the automatic summary call does not guarantee lower total cost. Large retained contexts,
repeated note/history reads, image retrieval, model-driven checkpoint work and multiple agents all
contribute to later requests. Cached input can still be billable. Posthorse neither launches agents
nor warms provider caches; the host and other extensions may have their own behavior.

Compare the same workload with Posthorse loaded and unloaded, with automatic compaction enabled in
both (disabling `compaction.enabled` is not a stock-compaction baseline). Measure request counts,
input/cache/output tokens, billed cost, latency, and completion quality. The
[field study](field-study.md#what-a-rollover-costs) reports what note upkeep cost in one user's
sessions without comparing total spend against stock compaction.

For everyday work:

1. Record important state while it is current, including what is uncertain or still running.
   For multi-part work, keep each requested outcome, its status and evidence in the task note or
   link to the tracker that already holds them.
2. After rollover, match the notes and retained evidence to the current request. The most recent
   note may belong to a different task. Search for missing details with exact terms and follow
   pagination as needed.
3. Check the live files, job status or external receipts before repeating consequential work.
4. Keep the note concise and current. Use an explicit reset when a clean context is useful, not as
   a substitute for verifying that the handoff and state changes succeeded.
