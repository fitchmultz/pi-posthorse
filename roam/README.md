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
      "threshold": 0.9,
      "band": { "maxTokens": 32000, "fraction": 0.1 }
    }
  }
}
```

- `enabled` turns automatic rollover and task-note reminders on or off. Manual compaction is unchanged.
- `reserveTokens` is the room kept free for the reply. Automatic rollover starts after the usable budget is used; a Context budget card shows the exact rollover point.
- `keepRecentTokens` is the recent context kept verbatim after rollover.
- `backgroundTokens` starts early background compaction that far below the rollover point; `0` turns it off.
- `providerSummary` is `off`, `prefix`, `window`, or `auto` on hosts that support provider summaries. `auto` lets the model choose; a provider summary can make an extra model request. Hosts without provider-summary support ignore it.
- `softReminder.threshold` sets when the task-note reminder fires as a fraction of the usable budget. `softReminder.band` can set the last part of the usable budget with `maxTokens` and `fraction`; hosts without band support use `threshold`.

Omitted files or fields keep the host defaults. Official Pi 1.12 applies the token settings and `enabled` only.

## Inspect rollover and notes

Ask the agent to check the context budget. Its run steps show a **Context budget** card with:

- **Until rollover**: tokens left before automatic rollover, from the tool’s model-resolved budget.
- **Rolls over at** and **Effective budget**: the usage that triggers rollover and the budget before it.
- **Used**, **Context window**, **Reply reserve**, and **Before context limit**: current usage, the model’s configured window, room kept for the reply, and tokens left before the context limit.
- **Provider summary**: what rollover requests, in plain terms.
- **Automatic rollover**: whether rollover is enabled for this conversation.

Open **Notes** from a session’s **Add a view** menu to read or copy the current task note. Notes update live and are read-only in Roam. On a phone or in a narrow pane, use **Back to notes** to return to the list. A note path in a run’s steps opens its current version in **Notes**. Each conversation, including a fork, has its own notes.

## What it provides

- **Automatic rollover** saves a bounded recovery record and a recent-message tail without a model call by default. Manual compaction is unchanged.
- **Task-note reminder** prompts the agent to refresh its current-state note near rollover on hosts with soft reminders. The reminder appears in the transcript.
- **Conversation-scoped `notes`** stores rewindable, `asOf`-forkable task notes with atomic idempotency receipts.
- **`get_context_remaining`** reports the model-resolved context window, active usage, effective budget, rollover point, and remaining tokens.
- **The `posthorse` prompt section** adapts to the available tools and delegates handoff and history retrieval to Pi Roam without duplicating its `history` section.
