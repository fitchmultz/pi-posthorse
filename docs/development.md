# Developing Posthorse

Maintainer commands, host qualification, and release procedures. Everyday usage is in the [README](../README.md).

## Local checks

```bash
npm ci --ignore-scripts
BASH_ENV=/dev/null npm exec --yes --package="$(node -p 'require("./package.json").packageManager')" -- npm run verify
npm run check:compat
```

- `npm run verify` verifies the invoking Node (24 or 26) and exact `packageManager` npm binary via `scripts/toolchain-policy.ts`, then runs `quality:policy`, `quality:config`, `lint:oxlint`, `format:check`, `check` (`tsc --noEmit`), `test`, and `build` (`npm pack --dry-run`) without stopping early on the first failure.
- `test:native` exercises real-SDK loading, prompt composition, automatic and explicit no-summary rollover, owner-provenance safety, notes, and history against the selected host graph (`PI_COMPAT_HOST`, `PI_HOST_INDEX`, `PI_COMPAT_EXPECTED_PACKAGE_DIR`, `PI_COMPAT_EXPECTED_VERSION`). Native fixtures must run offline in an isolated `HOME`/agent directory and short `TMPDIR` outside real-home ancestry without provider credentials.
- Update `typebox` alongside the locked `@earendil-works/*` development cohort so declarations match the host's companion version.

## Host qualification and automatic npm releases

CI verifies the locked development cohort (`npm run verify` plus `scripts/release-quality-controls.sh` when scoped by `scripts/release-quality-scope.ts`). It also qualifies the [minimum supported Pi version](reference.md#requirements), latest stable official Pi, and Fitch Pi `main` in isolated environments.

Merged user-facing changes on `main` publish automatically through the [shared release workflow](https://github.com/fitchmultz/.github/blob/main/docs/npm-releases.md) after full CI and retained-candidate qualification pass; CI/test/tooling-only merges ship with the next package change. Set `NPM_RELEASE_ENABLED` away from `true` to pause new release plans.
