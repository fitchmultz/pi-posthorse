# Posthorse

Deterministic context rollover, durable conversation-scoped task notes, and cross-boundary recovery for Pi Roam.

## Reading task notes

Open **Notes** from the session’s **Add a view** menu. Choose a note to read or copy its latest text. The list and reader update as the agent saves changes. On a phone or in a narrow pane, use **Back to notes** to return to the list.

Open a run’s steps to see the notes the agent read or changed and the context budget at that point. A note’s path opens its current version in **Notes**. Each conversation, including a fork, has its own notes.

## What it provides

- **Automatic rollover**: saves a bounded recovery record without a model call by default. When Fitch Pi explicitly requests a supported provider summary, Roam generates and stores that summary instead. Manual compactions remain untouched.
- **Checkpoint reminder**: on hosts with soft reminders, the agent is prompted to refresh task notes once per context window, by default at 90% of the rollover line. A reminder appears in the transcript.
- **Conversation-scoped `notes` tool**: stores rewindable, `asOf`-forkable task notes with exact-once per-key idempotency receipts committed atomically alongside note writes and appends.
- **`get_context_remaining` tool**: reports configured context capacity and rollover threshold without guessing active occupancy from response-token limits.
- **Dynamic `posthorse` prompt section**: adapts to the active conversation's available tools and delegates `handoff` and history retrieval (`pi__context__tools__search` / `pi__context__tools__read`) to `pi.context` without duplicating Roam's `history` section.

## Optional compaction settings

Roam watches `posthorse.json` in the server configuration directory, usually `~/.config/pi/server/default/`. Omit the file or individual fields to keep host defaults and the usual Posthorse reminder. For example, to roll over at 400,001 tokens on a model with a 464,000-token window:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 64000,
    "keepRecentTokens": 30000,
    "backgroundTokens": 0,
    "providerSummary": "auto",
    "softReminder": {
      "band": { "maxTokens": 32000, "fraction": 0.1 },
      "threshold": 0.9
    }
  }
}
```

`backgroundTokens: 0` turns off early background compaction. On supporting Fitch Pi builds, `providerSummary` can be `off`, `prefix`, `window`, or `auto` (let the model determine the mode). A provider summary can incur an extra model request. Official Pi 1.12 applies the token settings and `enabled` only.

The reminder band covers the last `fraction` of the usable budget, capped at `maxTokens`. In this example it starts at 368,001 tokens and ends just before rollover. Without a band, or on older reminder-capable hosts, `threshold` sets the fraction of the budget used before the reminder. Run `pi-roam config check` to validate changes.
