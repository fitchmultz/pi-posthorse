# Posthorse reference

This page covers rollover behavior, tool details, settings, and storage guarantees.
For a quick start, see the [README](../README.md).

## Install

Posthorse requires Node.js `^24.22.3 || >=26.13.1` and Pi `>=1.9.0`. macOS and Linux are qualified in CI; Android/Termux and Windows are supported on a best-effort basis (file an issue or PR for Windows bugs). Update an older host before you install Posthorse.

```bash
pi install npm:pi-posthorse                        # from npm
pi install git:github.com/fitchmultz/pi-posthorse    # from Git
pi -e npm:pi-posthorse                             # try it for one run without installing
```

Update Posthorse with `pi update npm:pi-posthorse` or `pi update --extensions`. Uninstall with `pi remove` followed by the source you installed. Removing the package leaves notes and Pi's session history in place.

Restart Pi after installing or updating Posthorse to load the new extension code.

Keep exactly one copy loaded. `pi list` shows every package source; if a second source or a local checkout is listed, `pi remove` it, otherwise two copies register the same tools and compete for the same rollover hook.

## Official Pi and the fork

Both hosts get the same tools, guidance, reminders, notes, history, and recovery records. Automatic rollover is a public compaction entry with a bounded recovery record as its summary and a safe recent-message tail selected using Pi's effective `compaction.keepRecentTokens`. By default, no model summarizes the work. Explicit `new_context` remains a retain-none clean reset. Automatic rollover handles `session_before_compact`; manual `/compact` stays Pi's own summarization.

`new_context` commits at turn end only after Posthorse's own callback succeeds and every foreground tool succeeds, including nested calls through `codemode` or `ctx.executeTool()`. A caught nested tool failure still prevents the reset. Requests follow native call ancestry to their foreground receipt; bounded nested-call summaries are not authorization. Multiple requests select the first foreground receipt in assistant order, then its first accepted handoff. An accepted request can settle while detached work continues. A later background call cannot request a reset from an already-finished foreground batch. A foreign tool with the same name cannot authorize a rollover.

- **Automatic eligibility on both hosts:** Pi's compaction preparation must succeed before the automatic hook runs. Posthorse's custom compaction result bypasses the default summarizer and its credential lookup. In fresh compaction windows without a subsequent projected turn-start input, Posthorse owns threshold rollover at completed turn end when known usage reaches the enabled, supported threshold; it preserves normal continuation and never requests another response after a final answer. Other threshold spans and overflow/truncated-response recovery stay Pi-owned. Tiny overflow/truncated responses can still miss native recovery, and oversized initial input can reach the provider before recovery.
- **Policy:** guidance, reminders and budget reports use Pi's live effective settings, including runtime and per-model compaction overrides, defaults and validation; the turn-end threshold fallback uses this same policy reader, while the native automatic hook uses the live settings in its event. Manual settings-file edits take effect when Pi refreshes its live settings, just like Pi's own compaction, not on Posthorse's next evaluation. SDK hosts can inject policy with `createPosthorse(getPolicy)`. Handoffs appear as compaction-summary messages. Background work owned outside the foreground batch is not serialized or stopped by Posthorse.
- **Provider summary block (fork only):** when `@earendil-works/pi-ai` exports `supportsProviderSummary` and that function accepts the session's model, Posthorse adds `providerSummary` with its instructions to the automatic compaction result and to the turn-end threshold draft. It does so only when the rollover retains a recent tail, and not at an overflow. The retained tail then starts at a completed assistant reply and gets 100 tokens less room, which covers the block. Pi sends the request, stores the block or the reason on the compaction entry, and orders the context. The timeout is 30 seconds for supported Anthropic Messages models and 120 seconds for supported OpenAI Responses routes (including Codex and Azure). Posthorse skips personal Sign in with ChatGPT on OpenAI Responses. Official Pi has no such export, so Posthorse sends the same compaction result as before. See [Claude reasoning in the retained tail](context-recovery.md#claude-reasoning-in-the-retained-tail).
- **Idle custom wakeups:** supported official Pi and the maintained fork refresh Posthorse's run-local prompt options and check compaction before delivery, preserving the new custom input separately from the bounded recovery record. Settled forced-prompt options never carry into a later run.

### `/rollover [message]`

Use `/rollover` while idle to keep recent messages and a local recovery record without waiting for the automatic threshold. For example, `/rollover continue debugging` rolls over and then sends `continue debugging` as a new user message. The rollover itself makes **zero model calls** on both hosts: it never asks for a provider summary block or falls back to Pi's summarizer. Later automatic rollovers can still trace the original mission, instructions and note history through this boundary.

Posthorse uses the active model's `compaction.keepRecentTokens` and can shrink the tail to fit safely. Zero retains no conversation. If the window is fresh, no new conversation has arrived since the last compaction, or the cut would discard nothing, Posthorse skips the boundary and checks any message against the **current** window. With `compaction.enabled: false`, `/rollover` still works and sizes against the full context window. With automatic compaction enabled it requires at least 10,000 usable tokens after the reserve. Insufficient room for recovery and the optional message stops the command without sending anything.

### `/new-context [message]`

Use `/new-context` to clear prior messages from the active window in the same session. Posthorse keeps a short checkpoint with pointers to task notes touched across the active branch, including earlier windows. Notes and the original journal remain available through `notes` and `history`. An empty window or an explicit checkpoint with no conversation skips another reset and can still send a message. Ordinary summaries and rollover recovery records are not clean checkpoints.

### How both idle commands work

Select a model and wait for Pi to be idle. Only one `/new-context` or `/rollover` can run at a time in a session. A bare command stays idle. Optional text counts against the available capacity, stays outside the checkpoint, and goes to Pi as a user message (`deliverAs: "followUp"`) after a verified commit or an intentional no-op. In print mode pass the command and follow-up as separate prompts, for example `pi -p "/rollover" "continue"`, because Pi dispatches inline follow-ups asynchronously.

Both hosts use Pi's public manual compaction hook. Pi can refuse a short window or a compaction leaf before the hook runs; a refusal sends no message. A later handler can replace the draft, so keep only one compaction policy loaded. These commands are separate from the model's `new_context` tool. Ordinary `/compact` still runs Pi's native summarizer.

## How it works

1. **Stable guidance.** Each request gets a native system-prompt section stating the best available native context capacity and, when automatic rollover is supported and enabled, its token threshold from the available Pi settings. Posthorse populates `systemPromptOptions.sections.posthorse` in `before_agent_start` (and refreshes `context_with_system`) so extensions that inspect the prompt regardless of load order see `<posthorse>` from cold start and turn 1. The guidance says the context window is not a deadline, asks for one concise current-state note per task, distinguishes context capacity from response-token limits and reasoning budgets, and leaves unknown usage as unknown. Sentences that name `new_context` or `get_context_remaining` appear when that tool is active or reachable as a deferred/codemode tool (via active `tool_search` or `codemode`, marked `(deferred)`) at the start of the window, and activating a tool mid-window does not rewrite the leading system prompt. When guidance is first delivered for a model/compaction budget in a window, Posthorse saves the rendered text in a `posthorse-window-guidance` metadata entry (not a transcript message) and reuses those exact bytes across restarts and package updates until a rollover starts a new prompt prefix; a rollover with a provider summary block keeps the earlier window's leading guidance so the block and retained reasoning stay valid. Switching to a different model or reserve inside a window computes guidance for that budget, including routed limits from a virtual model's physical response, and switching back reuses the saved text; once a completed assistant reply has locked the window's leading system prompt, budget changes keep the leading `posthorse` section immutable and emit anchored mid-conversation system-section updates instead so cached prefixes and reasoning stay valid. There is no per-request meter or routine budget check. When an extension forces an opaque full prompt, Posthorse preserves it and supplies guidance as a request-local conversation message, because official Pi applies forced text after system-context hooks.
2. **One best-effort task-note reminder.** While Pi compaction is enabled, one reminder may arrive at the end of a working turn inside the checkpoint band before Pi's rollover line, never on a turn that ends the run. It cannot wake a finished agent or replace its final answer. The reminder is one line with no remaining-token countdown: update the task's current-state note if it is stale, or write one if the task has none, then continue with the next step in the same run. The system guidance already explains rollover, so the reminder does not repeat it. `new_context` is not required. A large turn, overflow, restart, or smaller model can reach rollover without the reminder. Reminders are fingerprinted by window, context size, and reserve, so switching to a different context size gets a fresh reminder. Reminders from an ended window (unless held under a provider summary block) and unsent trailing reminders left after a budget change or disabling compaction are filtered from model input while remaining in history; reminders already sent before a subsequent assistant turn stay in place so the prompt prefix stays append-only. [Reminder timing](reminder-timing.md) explains the band and its relationship to retention.
3. **`get_context_remaining`.** Reports the best available native estimate of tokens until Pi's automatic rollover line and until the configured context limit. That configured limit is not a measured provider rejection boundary. Pi's value is an estimate until the active model reports usage. Check before claiming a remaining-token count or changing plans because of context limits. The notes reminder is not a reset deadline; routine budget checks are unnecessary.
4. **`new_context`.** Optionally requests a deliberate atomic retain-none rollover once the current foreground tool batch succeeds. An optional handoff becomes the first state of the fresh window. Failed sibling writes, aborted turns, or a handoff that no longer fits after queued input prevent commitment. The request card is not proof that the boundary committed. Own successful callback IDs and admitted handoffs are consumed once at settlement; transcript names alone cannot request a reset.
5. **Automatic rollover without a generated progress summary by default.** When Pi reaches the public automatic hook with a supported budget, Posthorse builds a bounded recovery record and retains a projected recent tail using the native safe cut and effective `compaction.keepRecentTokens`. Zero explicitly retains none. Tool calls and results stay together; orphan or incomplete groups are not retained. Native retention is approximate, so Posthorse measures the projected tail and advances the cut past whole groups until it fits alongside the record. If no safe tail fits, it retains only an invisible boundary sentinel. When a recent tail is retained, Posthorse orders the retained tail before the automatic compaction recovery record in `context_with_system` (matching the TUI order, with a leading `custom` user-role anchor when the retained tail begins with an assistant turn) so the model reads the retained pre-rollover tail first and the rollover recovery record at the exact boundary where rollover occurred. When Pi stored a provider summary block, Pi itself sends the retained tail before the record, and every message before the record must reach the provider exactly as it last saw them: Posthorse adds no anchor, changes no message before the record, and leaves a stale reminder among the retained messages in model input, because the provider drops the reasoning of every reply after a changed message. It matches retained messages against the journal projection in order by envelope metadata, tool-call linkage, and outcome, tolerating in-place media resizing or notice rewrites from earlier `context` handlers. Custom messages presented as empty system-section patches must preserve the journal timestamp and order. Posthorse also recognizes timestamped `pi-change-working-dir` user messages that carry the same directory and notice. Timestamps correlate these presentations; they are not globally unique message IDs. Other interleaved messages are skipped. If a projected tail cannot be matched, Posthorse leaves its order unchanged. Only hosts without a session projection use position counting, which requires preceding handlers to preserve the retained message count and order. Cancellation or recovery construction failure leaves active context intact rather than silently invoking a summarizer. Unsupported small-model budgets retain Pi's native fallback. Manual `/compact` is unchanged. Native eligibility limits are listed above.
6. **Bounded recovery record.** The automatic handoff quotes the window's first request, its latest instruction (an owner request, an `ask_question` answer or a parent-agent assignment), and its latest un-superseded input of any kind, including visible coordination messages. Assignments keep the same priority and previews as owner requests without adding extra quotes. They are labeled `parent task`, not direct user intent. The two labels have the same length, so marking a task as delegated does not change which earlier requests fit. Posthorse follows Pi's saved `delegation_role` system section in branch order: earlier inherited requests keep their original source, subsequent user-role prompts (including continuations) are delegated until Pi removes the section, and edits keep the original source. A visible coordination notice (`background-command-complete`, `agent-escalation`, or `agent-completion`) whose structured job IDs or run ID are superseded by a strictly later active event for that same ID — such as a later notice, a top-level targeted single-job terminal `background_command` `status`/`cancel` result, a targeted single-job `background_command` `status`/`cancel` call recorded inside a non-errored `codemode` result's `nestedCalls` (never a list-form `status` without `id`), or a resolving `agent_runs` result (top-level or in `nestedCalls`) — is listed as an index line naming its superseder instead of being quoted as the latest input. It also summarizes active task notes written or read in the current automatic rollover chain (across `notes`, file-editing tools on note paths, and nested `codemode` calls), distinguishing notes whose latest full write is already visible in the retained tail from notes compacted before `firstKeptEntryId` or only partially edited in the retained tail. A complete `notes read` result retained after a write can also supply that note's text. Posthorse checks the direct, unnamespaced call, the file header, the page range, and the full text in the projected result. The read must be the only recorded operation on that file since the call was issued. Parallel or later changes disqualify the read even when their messages were removed from context. Partial pages and nested call metadata do not establish that the current text is visible. In the notes section, the newest written note keeps the imperative cue (`read this note now` when not fully retained), while earlier written notes in the chain use the softened cue (`only if still relevant`), with notes last written in earlier windows labeled `Earlier note (written)`. Across consecutive automatic boundaries, the record also carries the most recent owner inputs and delegated assignments from earlier windows, newest first, labeled as earlier, possibly already handled, and not current progress. They get the room of one input (4,000 characters, or a fifth of a smaller record), and owner or assignment text the current window already holds, in the record or in the recent tail, counts against that room. A short follow-up such as "Continue." therefore keeps the task before it in every later record, and a long new request stands alone. The walk ends when the room is used or at an explicit/native compaction checkpoint; context edits still omit or replace carried inputs, and `ask_question` answers keep the same provenance checks. A non-automatic checkpoint the walk reaches replaces nested automatic text. The record omits that checkpoint when its notes section names an active task note written in the current automatic rollover chain, because that note was written after everything the checkpoint describes; a note that the chain only read, or wrote and then cleared, does not count. A record too small for that notes section keeps the checkpoint. History pointers name the automatic record ids back to the nearest earlier window with an owner input or assignment. Carried inputs share the existing payload budget, where short inputs leave their room to long ones; earlier automatic tool evidence is never nested. It adds tool result evidence: tool names and namespaces, call ids, requested and admitted execution arguments when available, result excerpts of up to 1,500 characters, and entry ids to recover the rest. The working set counts file lines as Pi does: a final newline ends the last line without adding an empty one. Inputs and tool evidence retained in the recent tail are not duplicated in the record; eligibility and call provenance still use the complete projection. The index lists other discarded current-window inputs in order, keeping the newest lines that fit. Each line names the source, time, and entry ID. Owner inputs and parent tasks start with a one-line preview of up to 120 characters. After reserving the index, evidence, working set, and history pointers, Posthorse shares any remaining space among clipped inputs, up to 4,000 characters per line. A longer preview shows the beginning and end with an ellipsis where text is missing. Coordination lines and quoted context do not expand. Owner answers require a successful unnamespaced `ask_question` call and its effective unnamespaced registration. Direct blocking tools can return an answer as structured data or bare text. For questions asked inside Codemode or another tool, Posthorse uses Fitch Kit's structured `fitch-kit-nested-question` entry, even when the outer tool never returns the answer. A deferred `fitch-kit-question-reply` must match the request ID on a pending direct or nested receipt on this branch. Pending, cancelled, dismissed, timed-out and failed requests never count as answers. Legacy ID-only replies remain visible coordination history. Only structured answers count for deferred replies; their display text never establishes an answer. For a selected direct owner reply or one at the start of the retained tail, any spare space after evidence can hold a `history read` pointer to the preceding completed assistant turn if it was discarded. The pointer supplies context, not owner authority. Legacy async results still visible in a projected journal remain eligible even across later complete assistant responses; this is history compatibility, not a new native-async execution path. A result Pi still projects is also eligible when its call was edited out or predates the window, without attributing it to another call. These results may already have been received or handled; they are not proof of current progress. Synchronous results with projected call provenance are kept only from the trailing batch without a later complete response. Pi context edits also apply to these inputs and results: omitted entries stay out, and replacements supersede their original content. When the record includes the older checkpoint, it comes last, clearly labeled as possibly stale. Older assistant prose is not treated as current state. Newly submitted input stays separate and is saved after the boundary, not copied into the handoff.
7. **`notes` and `history`.** `notes` and project-wide `history` operations (`all: true` searches and cross-session reads) resolve the active working directory through `pi-change-working-dir:resolve-execution-cwd` when available (failing closed if the active directory was removed) before falling back to the session's launch directory. Current-session `history search` (`all: false` or omitted) and `history read` of the currently open journal do not require that destination directory, so they keep working after a selected worktree is removed. The notes store is shared across linked worktrees, at the main checkout for conventional Git layouts or inside the common Git directory when metadata is stored separately. Writable forks get private scopes inside that store, while read-only delegated fork children (`readOnly: true`) read inherited notes in place without copying `.pi/notes/.forks/` snapshots onto disk. History searches normalized transcript text, skips entries whose full text the model already sees in its active context (and says how many), and returns stored images for a requested entry. Edited-away originals and checkpoint reminders stay searchable. Tool calls and results retain names, namespaces, and call ids; admitted execution arguments are labeled separately from requested arguments when present. When a handoff carries edited content, its entry ID points to the replacement; `history read` of that ID returns the replacement's normalized text and supported images. Reading the original entry ID returns the original entry's normalized text and supported images, subject to history's scope and exclusions.

Automatic rollover keeps receipts that fit in its safe recent tail. Discarded receipts have bounded recovery excerpts and history IDs; complete raw or edited receipts remain recoverable from the append-only journal. Explicit retain-none resets remove all prior receipts from active input. Posthorse no longer registers a native receipt-bounding hook. The host owns physical request sizing and output clamping; custom transports and raw payload replacements remain responsible for their request sizes.

Each synchronous safety evaluation lazily reads native usage and settings at most once, sharing them through guidance and page sizing. Requests, sibling tools, and final handoff admission each get a fresh snapshot; snapshots never survive an await. Official Pi still performs one uncached native usage acquisition when an evaluation needs it. Routed limits come only from that native reading, not a guessed virtual-model declaration.

Reminder lookup follows by-id ancestry to the latest Posthorse boundary and the entire native compaction kept range. It reuses certified append-only state, including negative results, and rebuilds on navigation, session changes, or changed entry identity. No history is capped or dropped. Below-band turns and reminder-free input skip that lookup; legacy window markers can identify the window directly. Automatic recovery reuses the branch supplied by Pi's compaction event. Complete history remains available through unchanged paged searches and reads.

Automatic recovery is an emergency input record, not proof of progress. The fresh model is told to restore notes and todo state, inspect history when needed, and verify live state before taking stateful or external action.

### Idle sessions and cache expiry

Posthorse has no idle timer, provider-cache deadline, or cache-expiry setting. The optional
[pre-expiry scheduler proposed in #99](https://github.com/fitchmultz/pi-posthorse/issues/99) is
not implemented. Pi's automatic compaction lifecycle remains the scheduling boundary for
normal no-summary rollover, alongside Posthorse's completed-turn threshold fallback.

An idle session below the ordinary threshold keeps its active context even after a provider cache
expires. Its next request can therefore resend that large context at cold-input prices.
Below-threshold cold resumes remain unresolved; this does not mean that earlier context reduction
cannot save money. A pre-expiry policy would need a safe scheduling boundary and evidence of an
advantage over a request-time decision: Posthorse's local rollover itself neither calls a model
nor refreshes the provider cache.

Use [`/rollover [message]`](#rollover-message) before a cold resume to keep a safe recent tail
without paying for a summary request. Use [`/new-context [message]`](#new-context-message)
to start clean. Both commands use Pi's manual compaction lifecycle, so Pi controls what happens
to background work. `ctx.isIdle()` does not cover prompts still awaiting asynchronous `input` hooks.
To have the model save state first, ask it to call `new_context` with a handoff. The tool retains
no prior messages and still waits for its foreground batch to succeed.
Use `/compact` when you want native summarization.

## Settings

See [Ownership and lifetimes](ownership.md) for runtime, journal, filesystem, and host-integration
contracts.

A custom reserve (for example a 64k reserve on a 335k window so rollover triggers at 271,001 tokens before a 272k long-context pricing tier) moves the trigger line, but the rollover threshold is a trigger rather than a hard request-size cap.

Posthorse follows Pi's effective `compaction` settings, including Pi's decision about whether project settings are trusted. Disabling `compaction.enabled` disables reminders and automatic rollover; `/rollover`, `/new-context` and `new_context` stay available. `keepRecentTokens` defaults to Pi's 20,000 tokens and supports runtime and per-model overrides. Existing injected policy readers that supply only `enabled` and `reserveTokens` remain compatible and use Pi's default retention on the turn-end fallback; the native hook always uses its resolved event settings.

The model's context window minus `compaction.reserveTokens` must leave at least 10,000 usable tokens. Below that (for example an 8K or 16K model with the default 16,384 reserve) Posthorse reports an unsupported configuration in the guidance and in `get_context_remaining`, turns automatic behavior off for that model, and leaves Pi's own compaction in place. Lower the reserve or use a larger model. The checkpoint reminder band is the last 10% of usable context, capped at 32,000 tokens, so a large reserve cannot trigger a reminder immediately in a fresh window.

Explicit handoffs are capped at 20,000 characters and half the native context limit's fresh operational capacity after prompt/tool overhead and any pending input, whichever is smaller. Automatic recovery records stay at 20,000 characters on contexts up to 200,000 tokens and scale conservatively with larger context windows up to 40,000 characters; the record and recent tail together share half the fresh operational capacity after prompt, guidance, active-tool overhead, the safety margin, and pending input visible in the turn-end preview. The record's full allowance is reserved before admitting a tail. The native automatic hook cannot inspect not-yet-drained queued message bodies, so its conservative headroom is not a strict bound on arbitrary later input; Pi preserves that input and owns scheduling and physical request sizing. Oversized explicit handoffs are rejected with an instruction to save fuller state in notes; automatic rollover cancels visibly when a supported configuration has no room for a safe recovery record. Notes and history pages are capped at 40,000 characters and shrink to the remaining budget, down to a 1,000-character minimum body; when usage is not known yet, they also leave half the fresh operational capacity free. Payload budgets reserve Posthorse's request-local guidance too, because native estimates can omit it.

Only one automatic compaction or rollover policy extension should be enabled at a time. Pi keeps the last non-cancel result from multiple handlers of the same hook, so load order would otherwise decide which policy wins.

The fresh-window threshold fallback builds its recovery record from the boundary preview when its `turn_end` handler runs. Earlier turn-start drafts keep compaction Pi-owned; earlier context-edit drafts defer the fallback until usage can be re-evaluated after commit. Unlike the native automatic hook (which runs after all turn-end handlers), the eager fallback cannot observe later handlers' edits. Later projection-editing handlers must explicitly replace/remove its drafted compaction if they change its source evidence; ordering an editor before Posthorse lets its drafts defer rollover safely. A host post-boundary hook would be needed to include arbitrary later same-phase edits automatically.

## Opt-in verbatim-anchored handoff

Use `/posthorse-handoff shadow` to try the prototype locally. It saves selected passages from your messages in your exact words, including the latest request and earlier corrections when they fit. These excerpts are the handoff's **anchors**. A separate, optional digest describes work in progress.

- **`off` (default):** The prototype writes nothing to disk, makes no extra model calls and changes neither prompts nor rollovers.
- **`shadow`:** Posthorse maintains a local snapshot and records metadata about updates. Prompts and rollovers stay unchanged.
- **`active`:** Posthorse also appends a saved digest, if available, using only space left in the rollover record. You need a model writer to generate a new digest. With the default `deterministic` writer, `active` and `status` warn you, but a digest already saved on this branch can still appear. Posthorse shortens or omits the digest rather than displacing verbatim instructions or task notes. The digest is advisory. Follow the original instructions and check live files if they disagree.

### `/posthorse-handoff`

Mode changes apply to the current session. Run `/posthorse-handoff` without arguments to toggle between `off` and `shadow`.

| Command                            | Effect                                                      |
| ---------------------------------- | ----------------------------------------------------------- |
| `/posthorse-handoff status`        | Check the current settings and update activity.             |
| `/posthorse-handoff off`           | Disable the prototype.                                      |
| `/posthorse-handoff shadow`        | Maintain a snapshot without changing rollovers.             |
| `/posthorse-handoff active`        | Allow a saved digest to appear at rollover.                 |
| `/posthorse-handoff show`          | View the current snapshot.                                  |
| `/posthorse-handoff update`        | Request a snapshot update now.                              |
| `/posthorse-handoff export [path]` | Export the snapshot, optionally specifying the destination. |

### Handoff settings

Set these keys in the `handoff` object in `<agentDir>/posthorse.json` or the trusted project file `<cwd>/<CONFIG_DIR_NAME>/posthorse.json` (usually `.pi/posthorse.json`). Posthorse ignores the project file unless Pi reports that the project is trusted. For example, `{"handoff":{"mode":"shadow"}}` enables local snapshots with the default writer.

| Key                   | Type                | Default           | Effect                                                                                                       |
| --------------------- | ------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `mode`                | string              | `"off"`           | Choose `off`, `shadow` or `active`.                                                                          |
| `writer`              | string              | `"deterministic"` | Keep snapshots local or select `active-model` or `<provider>/<model-id>` to generate a digest.               |
| `thinking`            | string              | `"high"`          | Request a reasoning level for the model writer: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. |
| `maxOwnerTurns`       | integer, 1–24       | `6`               | Limit how many of your messages supply anchors.                                                              |
| `maxAnchorChars`      | integer, 1000–24000 | `6000`            | Limit total anchor characters, giving your latest message priority.                                          |
| `maxDigestChars`      | integer, 400–8000   | `2400`            | Cap the generated digest in characters.                                                                      |
| `minIntervalRuns`     | integer, 0–50       | `1`               | Set the minimum number of runs between routine digest updates. Corrections bypass this interval.             |
| `updateOnFileChanges` | boolean             | `true`            | Let observed file or task-note changes trigger an update even without a new request.                         |

Precedence per key, lowest to highest: `default < global < project < env < session`. The environment variables `PI_POSTHORSE_HANDOFF`, `PI_POSTHORSE_HANDOFF_WRITER` and `PI_POSTHORSE_HANDOFF_THINKING` override `mode`, `writer` and `thinking`, respectively.

### Writers and local storage

The default `writer: "deterministic"` makes no model or network calls and generates no digest. In either enabled mode, `writer: "active-model"` uses the session's model, while `"<provider>/<model-id>"` selects a specific model. If that model is missing, Posthorse reports an error instead of falling back to another model.

Model writers make background requests directly through Pi's configured model registry. These requests can incur charges and send excerpts of the prior digest, your latest message and the latest assistant reply, plus file and note paths, to the provider.

- `<agentDir>/cache/posthorse/handoffs/<project-hash>/` holds each session's `.md` and `.json` snapshots. These contain original text, so review them before sharing.
- `<agentDir>/cache/posthorse/handoff-telemetry.jsonl` holds local metadata only, such as update decisions, counts, timing and reported token usage and cost. It contains no raw prompts or secrets.

## Tools

These examples show model-callable tools:

```js
notes({
  op: "write",
  path: "task.md",
  content: "Goal: fix sign-in. Next: run the regression test.",
});
history({ op: "search", query: "sign-in", all: true });
```

- `new_context({ handoff? })`
- `get_context_remaining()`
- `notes({ op, ... })`: `list`, `read`, and `search` are paged; continue with the returned character `offset`. Optional `limit` sets the maximum rows for `list` (default 100) or `search` (default 20), or body characters for a file `read`. The context budget can shorten any page. `list` shows the current writable notes directory, then note names newest first with size and modification time (UTC). It takes an optional folder `path`; `read` of a folder returns its listing. Without `scope`, `read` also accepts an absolute path inside this session's own notes directory. `write` and `append` always require a relative path, such as `task.md`. Default lists and searches include completed fork scopes in the same project store. An optional `scope` selector restricts reads, lists, or searches to one scope. Current-file reads show their editable absolute path; foreign reads show a read-only reference instead. Offsets refer to note content or listing rows, excluding path headers. `search` covers text notes, skipping binary files (a NUL byte in the first 8,000 bytes, as Git decides), and its excerpts center on the match. It also skips files over 1 MiB and says how many it skipped. Search stops reading once the requested page is decided, so a broad query reports that more matches follow instead of a total; its pages end before offset 1,000,000. `write` replaces content (empty content clears); `append` adds one newline-terminated record.
- `history({ op, ... })`: `search` skips content already visible in the active context, but earlier image-bearing versions remain searchable even when the text and image types match. Continue with the returned `cursor` and the same `query` and `all` scope. `limit` sets the maximum number of search results per page (1–50, default 10). For `read`, omit `limit`: the tool sizes each page automatically. To continue a read, use the same `id` and the returned character `offset` and `imageOffset`, if shown. An image-only continuation can use an `offset` equal to the text length. Search uses image metadata only. For images stored separately by Fitch Pi, `read` loads only the requested page and identifies unavailable attachments if the host lacks the blob reader or the image cannot be read. Results keep native entry and window ids.

In the TUI, tools use Pi's native expandable cards. Collapsed cards show the operation and target, a short content preview, and counts or page ranges with the next offset when more remains. Expand with Pi's tool-output shortcut (`Ctrl+O` by default), or click the card's header or body in fullscreen mode. Expanded cards show the complete returned page and its metadata, not content the tool has not fetched yet. Writes and context requests also show the submitted content or handoff.

The `new_context` tool card describes a request, not a completed reset. Pi's native compaction card (`Compacted from … tokens`) shows the committed current boundary and expands to its handoff. Context-window cards are historical fork boundaries only; checkpoint reminders remain compact, expandable cards too.

Note and history offsets count UTF-16 code units. Pages preserve whole code points, so a one-unit note read can return both units of an emoji. Use the returned offset to continue.

For expanded `/skill:name` commands, rollover records each invocation and its arguments under the original caller, including when Pi restores multiple queued prompts together. History keeps the expanded text. Search identifies matches in the skill source or arguments, and read pages show where the source and arguments begin.

Notes list/search and history search share the remaining context budget with read pages and returned images. Search/list headers, continuation text, no-match responses, and parallel sibling results count toward that budget; pages already counted by Pi are not counted twice. Before usage is known, pages reserve prompt/tool overhead and leave half the rest free. Near the rollover line, pages shrink to a 1,000-character minimum body instead of being refused, so reading always makes progress; Pi's rollover handles the overshoot. A large parallel batch of reads near the line can therefore pass the line, like any other large tool output.

`history search` puts matching original content before recovery material: handoffs, compaction and branch summaries, checkpoint reminders, and `notes`, `new_context`, and `history` calls/results. Ordinary prose or another tool call in the same assistant entry keeps its priority when that content matches. Every entry remains searchable; `history read` returns the complete normalized entry, including any recovery content omitted from a search excerpt.

Within each group, current-branch matches are newest first. With `all: true`, Posthorse searches matching files in the project's Pi session directory. It uses the launch directory saved in the session header (or `ctx.cwd` if no header is available) when `change_dir` is inactive or stays in the same project. When `change_dir` switches projects, history uses the destination Git worktree root, or the selected directory outside Git, to find peer sessions. History also searches the active session file without including its launch-project ancestors or peers. Cross-session reads use the same scope. Within the selected project, history also searches cross-worktree `parentSession` ancestors and descendants in sibling Pi session directories and their child runs under sibling `agent-runs/<session-id>/` directories (or nested subdirectories). Files without a valid session header or an attributable working directory are excluded; the active branch remains available. Within that scope, sessions are ordered newest-modified first and entries newest first; this is not a global timestamp sort. If the current session has no readable journal (including `--no-session`), its active branch is searched first within each priority group and uses bare entry IDs. Archive hits use a file-qualified ID (`native-id@file-key`, with a 10-character key); pass the complete ID to `history read`. Hits from child runs (`agent-runs` and nested child session directories, never sibling worktree main sessions) are tagged `[subagent]`. This identifies the journal, not the speaker. History labels a user-role message `[parent task]` while the branch's `delegation_role` system section is set. Inherited chat before delegation and messages after the section is cleared keep their original roles. Search excerpts and continued reads repeat the source label when the start of the entry is out of view. A read that resolves a bare ID in another session file prints that entry's qualified ID, so continuations reopen the same file. When ripgrep is available (Pi's managed copy, then `PATH`), all-session search and bare-ID reads skip session files that cannot contain the query or ID. Files are prefiltered newest first, so older archives are checked only when newer ones do not fill the page. Session files store quotes and backslashes escaped, and normalized entries add label text (brackets, parentheses, braces, colons, `$`, and phrases such as "Call ID" and "Execution arguments"), so the prefilter looks for the longest part of the query between those characters, plus the raw entries that render a matching label. Image summaries come only from entries with an image block, so image-count and comma queries also search every file that has one. A query made only of those characters reads every line. With or without ripgrep, ordinary nonmatching messages skip JSON parsing, but window boundaries and system patches still establish the source of later entries. Either way, results match a full scan. The per-page result limit applies after priority, so newer echoes cannot displace older original matches. Each included session file contributes its own matches, including fork copies, so unrelated entries sharing a native ID are never hidden. Search cursors advance past the previous entry, including partial headers or excerpts, so appending lookup calls and results does not keep pagination alive forever. Searches are live: external session edits or file reordering can change results; start a new search to include newer sources.

Notes live in `.pi/notes/` at the main checkout for conventional Git layouts, or the current directory outside Git. When Git metadata is stored separately, including in submodules, all checkouts use `.pi/notes/` inside Git's common directory instead; no configuration is needed. If that metadata is unavailable, notes stay local to the checkout. Reads, listings, and writes report the actual storage location.

For conventional Git checkouts, packages managed by Pi use storage outside their cleaned checkout tree:

| Package checkout                  | Notes directory                           |
| --------------------------------- | ----------------------------------------- |
| `<agent>/git/<host>/<path>`       | `<agent>/notes/<host>/<path>`             |
| `<project>/.pi/git/<host>/<path>` | `<project>/.pi/package-notes/<key>/notes` |

`<agent>` is Pi's configured agent directory (normally `~/.pi/agent`, respecting `PI_CODING_AGENT_DIR`). Project package notes are separate from the project's own `.pi/notes/` and from other projects' copies of the same package. `<key>` is the full lowercase hexadecimal SHA-256 digest of the checkout path relative to the selected outermost `.pi/git` directory, including the host and complete package path, with native path separators normalized to `/`. Each digest is one flat directory, so even generic Git URL prefix identities such as `host/acme/tool` and `host/acme/tool/notes` have separate note stores. No package-key database is maintained. Linked worktrees of a package share its relocated notes. If one project package contains another project package, storage is outside the outermost `.pi/git/` tree, keyed by the digest of the full path relative to that tree. All descendants of Pi's global Git install tree retain their existing `<agent>/notes/<full-relative-path>` mapping. Consequently, a project package nested inside a global package still shares the outer package's recursive notes namespace: outer listings/searches can include its notes. That inherited global-layout limitation is not changed by project-local relocation. Plain package-container folders, rather than checkouts, retain their ordinary notes location.

Whole-project symlinks and logical project-package paths through a linked `.pi/git` container or source host/repository segment are supported. If a session instead opens the external physical checkout path, or a linked worktree outside that project, Posthorse cannot infer the undiscoverable project alias: it falls back to the physical checkout's notes location. Such notes can still be deleted by package cleanup. Global detection supports a linked agent directory or whole `git` container, but not a source host/repository segment linked outside that container. These are not universal symlink-protection guarantees. Separately stored Git metadata retains the common-directory storage described above; it is safe from checkout cleanup only when that metadata is outside the cleaned checkout. No filesystem-wide ownership discovery is performed.

This follows the [official Pi 1.9.0 package manager](https://unpkg.com/@earendil-works/pi-coding-agent@1.9.0/dist/core/package-manager.js): `getGitInstallRoot` selects `<agent>/git` or `<cwd>/.pi/git`, `getGitInstallPath` appends the source host/path, and `ensureGitRef` resets changed commits before `cleanAndInstallGitDependencies` runs `git clean -fdx` inside the checkout. An unchanged commit normally repairs missing dependencies without cleaning, except when retrying an interrupted update.

On first use, Posthorse moves a checkout-local `.pi/notes/` directory outside the package. If an older session recreates the directory, Posthorse merges missing notes into the relocated store and removes empty checkout directories. Where paths conflict, the relocated note takes precedence and the checkout copy stays in place. Pi package updates can delete untracked files left in the checkout.

Migration is not coordinated across processes or with `pi update`; avoid running those operations concurrently. This relocation protects against package cleanup, not deletion of the containing project or agent directory. Add both `.pi/notes/` and `.pi/package-notes/` to the containing project's `.gitignore` when notes must not be committed.

### Forks, references, and discovery

A session records its notes root when Posthorse first resolves it. A fork gets a private writable
scope under that root in the destination project:

```text
<notes root>/.forks/<session timestamp>_<full session ID>/
  manifest.json
  notes/
    task.md
```

The timestamp uses the session header's ISO timestamp with colons and dots replaced by hyphens.
The manifest describes completed copies and their source files. Manifests, temporary snapshots,
and unrecognized management data are not notes. Lists and searches ignore Finder’s `.DS_Store`
file in `.forks/` and report incomplete or unrecognized data in a separate warning header.
Warnings never count as notes or matches, change result offsets, or replace an empty result.
Expand the tool card to see the warnings. Long warning lists show how many more were omitted.

The initial copy includes notes used on the selected branch, with inherited copy associations
that remain visible there. It does not copy the whole project store or abandoned branches.
The bytes come from the immediate parent's current files, not a historical filesystem version.
Copies preserve the source modification time. A missing source note is not copied; while its
source scope is known it stays a live reference and appears once restored. Ambiguous legacy
provenance starts the fork without a source scope, so it copies only notes in recorded scopes.

Resume restores the existing scope without copying again. `/tree` keeps the same scope and does
not roll files back. A CLI fork can contain other source branches. Notes found after navigating
to one of those branches remain references until the child adopts them.

An unowned note can be read through its recorded source scope. The result is labeled
`Read-only live reference`, because the source can change. A missing or deleted note already
owned by the child never falls back to an ancestor. Explicit comparisons use the selector
returned by a list or search:

```js
notes({ op: "list" });
notes({ op: "read", scope: "/repo/.pi/notes", path: "task.md" });
notes({
  op: "list",
  scope: "/repo/.pi/notes/.forks/<session key>/notes",
});
```

`scope` is valid only for `read`, `list`, and `search`. An empty `scope` counts as omitted. Default discovery includes the current
project's original notes and completed fork scopes. It collapses byte-identical copies of the
same inherited note before paging and retains selectors for every copy. Changed or uncertain
copies remain separate. An explicit scope shows all files in that scope without collapsing them.
Duplicate comparisons use snapshot digests and native file-change identity, reading changed or
unverified same-lineage candidates rather than hashing every note.

A fork created in another project stores its copies in that destination's notes root. The source
project does not discover those copies through a global index. Recorded source roots still allow
reads and adoption when an old worktree disappears but its shared notes store remains available.

Native `read`, `edit`, and `write`, plus `replace_text`, `write_files`, and `apply_patch`, work on
any notes path, called directly or through native tool composition; Posthorse records the notes
they touch for recovery, resolving relative paths against the active `change_dir` working directory
(or `ctx.cwd` when no directory owner responds). An existing-file edit of an unowned inherited note at the session's
private path first copies the current source bytes there, then applies the edit to that copy.
The source is not edited. A path in another scope is edited in place. Creation-only operations do
not pre-create a destination or change creation semantics. `notes append` adopts and appends
within one same-file queue admission, preserving the inherited prefix.

If adoption copies a note but cannot verify the copy or save its metadata, the requested edit does
not run and the error identifies the private destination; read it before retrying. The private
copy is recorded as owned, so deleting it cannot restore the parent reference. The source is not
edited. Initial fork snapshots instead discard their unpublished staging directory on verification
failure. Private notes cannot follow aliases outside their scope; original project notes retain
their existing alias behavior except into managed scopes.

Verified nested note effects have journal records independent of the outer tool's output.
Automatic recovery associates each effect with its causal call receipt or delivered background
completion, even when the effect record was appended after `/tree`. A cancelled run's launch
receipt alone is not evidence of a write. Explicit omission of the causal receipt suppresses
automatic recovery and fork selection; compaction alone does not. A touch record or compact
script receipt never counts as retained full note content. Recovery asks for a fresh read.

Keep concise current-state notes, preserving decisions and safety constraints and linking fuller evidence or history. Concurrent agents should use separate per-agent/task files or an explicit single-writer handoff. For an existing note owned by that writer, edit changed sections with an available file-editing tool (`apply_patch`, `replace_text`, or Pi's `edit`) rather than resending the whole file. Use the editable absolute path returned by a current-scope `notes read`. Foreign listing rows contain read-only scope selectors, not editable paths. A worktree's local `.pi/notes/` may not be the storage location. The notes tool's `path` argument remains relative to the selected scope. No Posthorse-specific editor is required, and failed sibling edits still prevent an explicit `new_context` reset.

`write` is a complete-file replacement in the note's directory: a failed write before publication leaves the previous note intact. It follows symlink targets and preserves ordinary permissions and ownership, or fails before publication. Hardlink aliases and already-open handles keep the previous file; ACLs, extended attributes, and power-loss durability are not guaranteed. Within one Pi process, writes and appends to the same note run in order; across processes, full replacements do not merge concurrent appends or other replacements. Do not replace or edit a note while another process appends to it: external file-editing tools can also overwrite concurrent changes through read/modify/write. Atomic publication gives readers the old or new file, not a partly written replacement; it is not a cross-process transaction. `append` retains one `O_APPEND` write per newline-terminated record.

## Data and privacy

- Posthorse makes no network requests by default. Only an enabled [handoff prototype](#opt-in-verbatim-anchored-handoff) with a model writer makes background digest requests. Pi handles its own provider summary requests separately.
- Notes are plaintext files under `.pi/notes`, the containing project's `.pi/package-notes` for project-local Git packages, or Pi's agent-directory `notes` for globally installed Git packages and their nested project packages. Relocated notes survive package removal, but not deletion of the containing project or agent directory, and may be committed unless ignored.
- `history` with `all: true` scans project-matching JSONL files in the project's Pi session directory, cross-worktree `parentSession` ancestors and descendants in sibling Pi session directories, and their child runs under sibling `agent-runs/<session-id>/` directories (or nested subdirectories), not unrelated projects' transcripts. It runs ripgrep locally over those files when available.
- History can return user text, assistant text and thinking, assistant failure status and error messages, tool arguments and results, handoffs, custom messages, and images. For Fitch Kit's nested question receipts, history shows only completed answers and their questions. Search for the answer or read the entry ID from rollover to recover the full text. Direct shell entries Pi marked `excludeFromContext` come back as a placeholder only.
- Returned history content enters the currently selected model and provider context.
- Removing Posthorse does not remove notes or Pi session history.

## The name

**Fresh context. Same journey.** (POST-horse)

A post-horse was swapped in at relay stations so the courier and the message could continue on fresh legs.
Posthorse does the same for a model: fresh context, same work, complete recoverable transcript.

Pi owns the persisted boundary. Posthorse owns the policy: stable window guidance, one best-effort
checkpoint reminder, `new_context`, `get_context_remaining`, durable `notes`, and window-aware
`history`. A rollover removes the old window from active model context while the JSONL transcript
stays append-only and complete.
