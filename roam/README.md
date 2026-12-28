# Posthorse

Deterministic context rollover, durable conversation-scoped task notes, and cross-boundary recovery for Pi Roam.

## Reading task notes

Open **Notes** from the session’s **Add a view** menu. Choose a note to read or copy its latest text. The list and reader update as the agent saves changes. On a phone or in a narrow pane, use **Back to notes** to return to the list.

Open a run’s steps to see the notes the agent read or changed and the context budget at that point. A note’s path opens its current version in **Notes**. Each conversation, including a fork, has its own notes.

## What it provides

- **No-summary rollover hook**: handles automatic threshold and overflow compactions with a bounded, memoized recovery record instead of an LLM summary call. Ordinary manual compactions remain untouched.
- **Conversation-scoped `notes` tool**: stores rewindable, `asOf`-forkable task notes with exact-once per-key idempotency receipts committed atomically alongside note writes and appends.
- **`get_context_remaining` tool**: reports configured context capacity and rollover threshold without guessing active occupancy from response-token limits.
- **Dynamic `posthorse` prompt section**: adapts to the active conversation's available tools and delegates `handoff` and history retrieval (`pi__context__tools__search` / `pi__context__tools__read`) to `pi.context` without duplicating Roam's `history` section.
