# pi-posthorse

## Overview

Install `pi-posthorse` from npm or Git on official Pi or Fitch Pi ≥1.9.0. Apple Silicon macOS and Linux are tested; Android/Termux and Windows are best-effort.

- Posthorse owns no-progress-summary rollover policy, task-note provenance, and bounded recovery records; Pi owns the agent loop, tool execution, session journal, context projection, and file mutation queues across official Pi and Fitch Pi (see [`docs/ownership.md`](docs/ownership.md)).

## Architecture and code map

- `index.ts#createPosthorse` registers hooks, guidance, notes, and history. `src/rollover.ts#registerRollover` manages automatic boundaries and reset requests.
- Follow `src/budget.ts` and `src/reminders.ts` for timing, `src/retained-tail.ts` and `src/recovery.ts` for the next window, and `src/provider-summary.ts` for optional host requests.
- `src/notes.ts` → `src/note-store.ts` for filesystem notes; `src/history.ts` → `src/history-search.ts` and `src/history-pages.ts` for journal retrieval. `src/new-context-command.ts` owns the Pi coding agent's idle `/new-context` and `/rollover` commands.
- `src/durable/index.ts` is the Durable entry point, `src/peer-contract.ts` negotiates capabilities and tool ownership, and `roam/` contains the Roam plugin.

## Documentation map

- Human: [README.md](README.md) for installation and first use. `docs/reference.md`, `docs/context-recovery.md`, and `docs/reminder-timing.md` cover behavior. `docs/field-study.md` and `docs/controlled-comparison.md` separate observations from experiments.
- Agent (contributor/explorer): `docs/ownership.md`, `docs/performance.md`, `docs/development.md`, and `docs/quality.md` cover lifetimes, measurements, gates, and policy.
- Agent (runtime): `src/guidance.ts` supplies instructions directly; no packaged skills or prompt templates.

## Invariants and gotchas

- Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.
- Keep the complete public official-Pi path working. Probe the loaded host SDK for `supportsProviderSummary` rather than inferring from version strings. Recovery recognizes background `codemode` via journal entries with `customType: "codemode-background"`.
- On the Pi coding agent, both idle commands use the manual compaction hook. Claim only their one-shot tokens, never request a provider summary or delegate a claimed command to native summarization, and leave `/compact` alone. In Roam, `/new-context` uses `conversation.reset` and `/rollover` claims a Durable compaction task.
- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md), [Strict Oxlint and Oxfmt](https://fitchhub.com/standards/oxlint-oxfmt.md), and [Python](https://fitchhub.com/standards/python.md) standards ([adoption record and local profiles](docs/quality.md), machine-readable repository record in `.fitchhub/standards-record.json`). In JS/TS, narrow single-operation `// oxlint-disable-next-line <rule> -- <reason>` directives are permitted only where documented per Oxlint-Oxfmt v6.4 §2.4 (never blanket, range, file-wide, same-line, undocumented, `eslint-*`, `@ts-ignore`, or `@ts-nocheck` directives, and never bulk lint baselines). Only dedicated `*.test-d.{ts,tsx,mts,cts}` and `*.spec-d.{ts,tsx,mts,cts}` negative type tests under `test/` may use reasoned `@ts-expect-error`. Python tool exceptions must name the rule and explain the harness contract inline.

## Verification

- Docs: `npm run format:check`. Host checks: `npm run check:compat` (typecheck and tests). File-size and waiver gates: `npm run check:size` and `npm run check:waivers`. Dependency audit: `npm run check:audit`. Set `PI_ROAM_BROWSER_TESTS=1` to run the Chromium Roam UI tests.
- Run `npm run check:assets` with Ruff, ty, ShellCheck, and actionlint on `PATH` for the comparison harness, release script, and workflows. Use `ruff format --no-cache ARTIFACTS/controlled-comparison/harness` to format Python. Run `npm run quality:probes` after changing verification policy.
- Run `npm ci --ignore-scripts` and invoke `npm run verify` with Node 26 and the exact npm version declared in `package.json#packageManager` (`scripts/toolchain-policy.ts` rejects mismatched invoking npm binaries):
  ```bash
  BASH_ENV=/dev/null npm exec --yes --package="$(node -p 'require("./package.json").packageManager')" -- npm run verify
  ```
- Keep `TypeBox` aligned with the locked Pi development cohort rather than upgrading it independently; `scripts/config-policy.ts` enforces coherent Pi dev baselines, optional `"*"` peers, and shared workflow `@main` contracts.
- Host qualification and release details live in [`docs/development.md`](docs/development.md).
