# Posthorse

When a long task fills [Pi](https://pi.dev)’s context window, Posthorse starts a fresh window with recent messages and pointers to task notes and earlier work. Instead of relying on a model to summarize progress, Pi can look up the original conversation, including tool results and images.

![A Pi conversation rolls into a fresh context window. Task notes and the complete session transcript remain available.](https://raw.githubusercontent.com/fitchmultz/pi-posthorse/main/.github/readme/context-rollover.png)

## Install and try it

For the coding agent, use official Pi or [Fitch Pi](https://github.com/fitchmultz/pi) 1.9.0 or later on Node.js 26.13.1+. Node.js 24 installs are allowed, but Node 24 has no support guarantee and is not tested in CI. Run in your shell:

```sh
pi install npm:pi-posthorse
pi
```

`pi-posthorse` also ships a Worker-safe [Pi Durable](https://pi.dev) extension entrypoint (`pi-posthorse/durable`), a versioned peer capability contract (`pi-posthorse/contract`), and a [Pi Roam](https://pi.dev) plugin (`roam/plugin.json`). The Durable and Roam integrations require Pi 1.12.0 or later, and Roam requires Node.js 26.15.1 or later.

In a long debugging session, ask:

> Save the failing test, what we’ve ruled out, and the next thing to try in a task note.

When Pi is idle, try this in the editor:

> /rollover Read the task note, check the current diff, and continue debugging.

This keeps recent messages and a short recovery record, then sends your message. The rollover itself makes no model call. If the conversation already fits in the recent tail, Pi just sends your message. Use `/rollover` alone to stay idle.

## How it works

- **Automatic rollover** keeps as many recent messages as fit safely, plus a short record of earlier inputs and tool results. Pi may remind the model to update its note first. No action is required from you.
- **Find earlier work.** Ask Pi to read a note or search the original history for an error, decision, or screenshot. Saved history is available to look up, not automatically remembered.
- **Clear all prior messages.** Use `/new-context [message]` instead of `/rollover [message]`, or ask Pi to use `new_context` with a handoff. The original conversation stays in history. Pi can refuse to reset a short window. Use `/compact` if you want Pi’s usual summary instead.

## Limits, costs, and privacy

Posthorse uses Pi’s [compaction settings](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/reference.md#settings). Keep only one compaction extension active. With too little usable context, automatic rollover falls back to Pi’s normal compaction and `/rollover` reports the problem instead.

On Fitch Pi, an automatic rollover can trigger an extra paid request for a [provider summary block](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/context-recovery.md#provider-summary-blocks). Claude can use a one-line pointer to preserve recent thinking. On builds with full-window compaction, GPT-6.3 Astra can carry an encrypted summary into the next window even when no recent messages fit. Neither replaces the note or recovery record. Official Pi and personal ChatGPT sign-in on OpenAI Responses skip that request.

Notes are plaintext, usually in `.pi/notes/`. Linked worktrees share notes; forks get private copies. Retrieved content goes to your model provider. See [storage and privacy](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/reference.md#data-and-privacy) before committing notes or updating a Git-installed package.

macOS and Linux are tested on current Node.js 26.x releases. Android/Termux and Windows support is best-effort; please file an issue or PR for bugs.

## More docs

- [Tools, installation, and updates](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/reference.md) · [Reminder timing](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/reminder-timing.md)
- [What can be recovered](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/context-recovery.md) · [Field study](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/field-study.md) · [Controlled comparison](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/controlled-comparison.md)
- [Development](https://github.com/fitchmultz/pi-posthorse/blob/main/docs/development.md) · [Changelog](https://github.com/fitchmultz/pi-posthorse/blob/main/CHANGELOG.md)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-posthorse/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands.

## License

[MIT](https://github.com/fitchmultz/pi-posthorse/blob/main/LICENSE).
