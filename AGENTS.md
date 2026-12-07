# Agent instructions

## Architecture and ownership

- Posthorse owns no-summary rollover policy, task-note provenance, and bounded recovery records; Pi owns the agent loop, tool execution, session journal, context projection, and file mutation queues across official Pi and Fitch Pi (see [`docs/ownership.md`](docs/ownership.md)).
- Keep the complete public official-Pi path working and probe fork-only capabilities (such as `supportsProviderSummary` and background `codemode`) from the loaded host SDK rather than inferring from version strings.
- Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) (local Appendix B adoption record: [`docs/quality.md`](docs/quality.md)). Maintain zero inline lint, compiler, or formatter suppressions in maintained source (`scripts/quality-policy.ts` and `scripts/quality-directives.ts` enforce this).

## Verification

- Run `npm ci --ignore-scripts` and invoke `npm run verify` with Node 24 or 26 and the exact npm version declared in `package.json#packageManager` (`scripts/toolchain-policy.ts` rejects mismatched invoking npm binaries):
  ```bash
  BASH_ENV=/dev/null npm exec --yes --package="$(node -p 'require("./package.json").packageManager')" -- npm run verify
  ```
- Keep `TypeBox` aligned with the locked Pi development cohort rather than upgrading it independently; `scripts/config-policy.ts` enforces coherent Pi dev baselines, optional `"*"` peers, `renovate.json`, and shared workflow `@main` contracts.
- Host qualification and release details live in [`docs/development.md`](docs/development.md).
