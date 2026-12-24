# pi-posthorse

## Overview

Install `pi-posthorse` from npm or Git on official Pi or Fitch Pi ≥1.9.0. Apple Silicon macOS and Linux are tested; Android/Termux and Windows are best-effort.

- Posthorse owns no-progress-summary rollover policy, task-note provenance, and bounded recovery records; Pi owns the agent loop, tool execution, session journal, context projection, and file mutation queues across official Pi and Fitch Pi (see [`docs/ownership.md`](docs/ownership.md)).

## Architecture and code map

- `index.ts#createPosthorse` registers hooks, guidance, notes, and history. `src/rollover.ts#registerRollover` manages automatic boundaries and reset requests.
- Follow `src/budget.ts` and `src/reminders.ts` for timing, `src/retained-tail.ts` and `src/recovery.ts` for the next window, and `src/provider-summary.ts` for optional host requests.
- `src/handoff.ts` coordinates the opt-in verbatim-anchored handoff prototype (`src/handoff-config.ts`, `src/handoff-anchors.ts`, `src/handoff-store.ts`, `src/handoff-writer.ts`, `src/handoff-ui.ts`).
- `src/notes.ts` → `src/note-store.ts` for durable files; `src/history.ts` → `src/history-search.ts` and `src/history-pages.ts` for journal retrieval. `src/new-context-command.ts` owns the shared idle `/new-context` and `/rollover` commands.

## Documentation map

- Human: [README.md](README.md) for installation and first use. `docs/reference.md`, `docs/context-recovery.md`, and `docs/reminder-timing.md` cover behavior. `docs/field-study.md` and `docs/controlled-comparison.md` separate observations from experiments.
- Agent (contributor/explorer): `docs/ownership.md`, `docs/performance.md`, `docs/development.md`, and `docs/quality.md` cover lifetimes, measurements, gates, and policy.
- Agent (runtime): `src/guidance.ts` supplies instructions directly; no packaged skills or prompt templates.

## Invariants and gotchas

- Keep the complete public official-Pi path working and probe fork-only capabilities (such as `supportsProviderSummary` and background `codemode`) from the loaded host SDK rather than inferring from version strings.
- Both idle commands use Pi's manual compaction hook. Claim only their one-shot tokens, never request a provider summary or delegate a claimed command to native summarization, and leave `/compact` alone.
- Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) ([adoption record and local profiles](docs/quality.md)). Keep lint, compiler and formatter suppressions out of maintained source, including bulk lint baselines. Only dedicated negative type tests under `test/` may describe an expected compiler error.

## Verification

- Docs: `npm run format:check`. Host checks: `npm run check:compat` (typecheck and tests).
- Run `npm ci --ignore-scripts` and invoke `npm run verify` with Node 24 or 26 and the exact npm version declared in `package.json#packageManager` (`scripts/toolchain-policy.ts` rejects mismatched invoking npm binaries):
  ```bash
  BASH_ENV=/dev/null npm exec --yes --package="$(node -p 'require("./package.json").packageManager')" -- npm run verify
  ```
- Keep `TypeBox` aligned with the locked Pi development cohort rather than upgrading it independently; `scripts/config-policy.ts` enforces coherent Pi dev baselines, optional `"*"` peers and shared workflow `@main` contracts.
- Host qualification and release details live in [`docs/development.md`](docs/development.md).
