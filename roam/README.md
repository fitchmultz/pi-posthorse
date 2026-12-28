# Posthorse

Deterministic context rollover, durable conversation-scoped task notes, and cross-boundary recovery for Pi Roam.

## Configure rollover

Roam reads an optional `posthorse.json` from the Pi’s config folder. Find the folder with `pi-roam paths --json` (`config`). For the default Pi it is usually `~/.config/pi/server/default/`. Create or edit `posthorse.json` there. Roam applies valid changes live, without a restart. `pi-roam config` shows the settings layers and applied entries; `pi-roam config check` validates the file.

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 64000,
    "keepRecentTokens": 30000,
    "backgroundTokens": 0,
    "providerSummary": "auto",
    "softReminder": {
      "threshold": 0.9
    }
  }
}
```

- `enabled` turns automatic rollover and task-note reminders on or off. Manual compaction is unchanged.
- `reserveTokens` is the room kept free for the reply. The usable budget is the context window minus this reserve.
- `keepRecentTokens` is the recent context kept verbatim after rollover.
- `backgroundTokens` starts background compaction that far before rollover. Durable defaults it to 32,768 when omitted; `0` turns it off. Background compaction can roll over before the usable budget is full.
- `providerSummary` is `off`, `prefix`, `window`, or `auto` on hosts that support provider summaries. `auto` lets the model choose; a provider summary can make an extra model request. Hosts without provider-summary support ignore it.
- `softReminder.threshold` sets when the task-note reminder fires as a fraction of the usable budget.

Omitted files or fields keep the host defaults. Official Pi 1.12 applies the token settings and `enabled` only.

## Inspect rollover and notes

Ask the agent to check the context budget. Its run steps show a **Context budget** card with:

- **Usable budget**, **Remaining budget**, and **Used**: your budget after the reply reserve, how much of it is left, and current usage.
- **Provider summary**: what rollover requests, in plain terms.
- **Automatic rollover**: whether rollover is enabled. Background compaction can start rollover before the remaining budget runs out.

Open **Notes** from a session’s **Add a view** menu to read or copy the current task note. Notes update live and are read-only in Roam. On a phone or in a narrow pane, use **Back to notes** to return to the list. A note path in a run’s steps opens its current version in **Notes**. Each conversation, including a fork, has its own notes.

## What it provides

- **Automatic rollover** saves a bounded recovery record and a recent-message tail without a model call by default. Manual compaction is unchanged.
- **Task-note reminder** prompts the agent to refresh its current-state note near rollover on hosts with soft reminders. The reminder appears in the transcript.
- **Conversation-scoped `notes`** stores rewindable, `asOf`-forkable task notes with atomic idempotency receipts.
- **`get_context_remaining`** reports the model-resolved context window, active usage, effective budget, rollover point, and remaining tokens.
- **The `posthorse` prompt section** adapts to the available tools and delegates handoff and history retrieval to Pi Roam without duplicating its `history` section.
