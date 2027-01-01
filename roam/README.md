# Posthorse

Deterministic context rollover, durable conversation-scoped task notes, and cross-boundary recovery for Pi Roam.

## Configure rollover

Open **Global Settings -> Tools and plugins -> Posthorse settings** to inspect and edit Posthorse rollover settings in Roam. Changes apply live to running sessions without a restart.

- **Workspace overrides**: add or override **Posthorse settings** in a workspace to customize sessions in that workspace and its subfolders. A closer workspace’s settings take precedence.
- **Unset fields**: leaving a field blank or choosing its default uses the [settings file](#file-fallback-posthorsejson) when it has a value, or the built-in default where one exists. The reminder window has no built-in values and only takes effect when both the token limit and the budget share are set.
- **Device policy (`pi.json`)**: set `kinds["posthorse.settings"].value` in `pi.json` to push defaults to the seeded settings, and `"lock": true` to prevent edits from the UI.

Settings fields:

- **Automatic rollover** (`enabled`): turns automatic rollover and task-note reminders on or off. Manual compaction is unchanged.
- **Proactive fresh context** (`proactiveNewContext`): lets the agent call `new_context` on its own for a clean reset. Off by default so Roam’s `handoff` tool stays user-requested only.
- **Summary at rollover** (`providerSummary`): `off`, `prefix` (before the first reply carried over), `window` (everything in the current context), or `auto` (chosen by the model). Available in supported versions of Pi. A summary can add an extra model call.
- **Reply reserve** (`reserveTokens`): room kept free for the reply. The usable budget is the context window minus this reserve. Durable defaults it to 16,384 when omitted.
- **Retained tail** (`keepRecentTokens`): recent context kept verbatim after rollover. Durable defaults it to 20,000 when omitted.
- **Background compaction lead** (`backgroundTokens`): starts background compaction that far before rollover. Durable defaults it to 32,768 when omitted; `0` turns it off. Background compaction can roll over before the usable budget is full.
- **Reminder threshold** (`softReminderThreshold`): share of the usable budget that must be used before the task-note reminder can appear (greater than 0 and less than 1; defaults to 0.9). Applies when no reminder window is set.
- **Reminder window limit (tokens)** and **Reminder window (share of budget)** (`softReminderBandMaxTokens`, `softReminderBandFraction`): set both to choose how early the reminder can appear before rollover. Roam uses the smaller of the token limit and the number of tokens in that share of the budget.

### File fallback (`posthorse.json`)

Roam also reads an optional `posthorse.json` from the Pi’s config folder as a live fallback for any field left unset in **Posthorse settings**. The file accepts JSON with comments (JSONC). An optional admin layer can override values from the Pi’s file. Find the Pi’s folder with `pi-roam paths --json` (`config`). For the default Pi it is usually `~/.config/pi/server/default/`. `pi-roam config` shows the settings layers and applied entries; `pi-roam config check` validates the file.

```json
{
  "proactiveNewContext": false,
  "compaction": {
    "enabled": true,
    "reserveTokens": 64000,
    "keepRecentTokens": 30000,
    "backgroundTokens": 0,
    "providerSummary": "auto",
    "softReminder": {
      "threshold": 0.9,
      "band": {
        "maxTokens": 32000,
        "fraction": 0.1
      }
    }
  }
}
```

Omitted files or fields keep any built-in defaults. Official Pi 1.12 applies the token settings, `enabled`, and `proactiveNewContext`.

## Context commands

Open the command menu (`Cmd+K` / `Ctrl+K`) inside a session to trigger Posthorse context actions (requires Configure access; optional follow-up text requires Send access):

- **New context…** (search `/new-context`): starts a clean fresh context window while preserving active task-note pointers and full conversation history, with an optional follow-up message.
- **Roll over context…** (search `/rollover`): runs Posthorse’s zero-LLM deterministic rollover (keeping recent messages and a bounded recovery record without summarizing or requesting a provider summary), with an optional follow-up message. Ordinary `/compact` stays native.

## Inspect rollover and notes

Ask the agent to check the context budget. Its run steps show a **Context budget** card with:

- **Used**: current context usage.
- **Usable budget**, **Remaining budget**, and **Until rollover**: the budget after the reply reserve, how much usable budget remains, and how many tokens remain before crossing the rollover line. These rows appear when automatic rollover is enabled and the rollover line is known.
- **Context window**, **Remaining in window**, and **Reply reserve**: the model context window, remaining window capacity, and reply reserve whenever reported, including when automatic rollover is disabled or unsupported.
- **Summary at rollover**: how the model will be asked to summarize, when the host reports a summary mode.
- **Automatic rollover**: whether rollover is enabled. Background compaction can start rollover before the remaining budget runs out.

The transcript also has cards for **History** tool searches and reads (`history`) and for the handoff supplied with a fresh-context request (`new_context`).

Open **Notes** from a session’s **Add a view** menu to read or copy the current task note. Notes update live and are read-only in Roam. Press **Escape** while focused in Notes to return to the list, or use **Back to notes** in a narrow pane. A note path in a run’s steps opens its current version in **Notes**. Each conversation, including a fork, has its own notes.

## What it provides

- **Automatic rollover** saves a bounded recovery record and a recent-message tail without a model call by default. Manual compaction is unchanged.
- **Task-note reminder** prompts the agent to refresh its current-state note near rollover in supported versions of Pi. The reminder appears in the transcript.
- **Conversation-scoped `notes`** stores rewindable, `asOf`-forkable task notes with atomic idempotency receipts.
- **`get_context_remaining`** reports the model-resolved context window, active usage, effective budget, rollover point, and remaining tokens.
- **The `posthorse` prompt section** adapts to the available tools and leaves history retrieval to Pi Roam’s `history` section. Handoffs go through Roam’s user-requested `handoff` tool by default. Turning on `proactiveNewContext` also lets the agent request a fresh context with `new_context`.
