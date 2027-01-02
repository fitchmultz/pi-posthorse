# Developing Posthorse

Maintainer commands, host qualification, and release procedures. Everyday usage is in the [README](../README.md).

## Local checks

```bash
npm ci --ignore-scripts
BASH_ENV=/dev/null npm exec --yes --package="$(node -p 'require("./package.json").packageManager')" -- npm run verify
npm run check:compat
```

- `npm run verify` verifies the invoking Node (26) and exact `packageManager` npm binary via `scripts/toolchain-policy.ts`, then runs `quality:policy`, `quality:config`, `check:size`, `check:waivers` (validating [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json)), `lint:oxlint`, `format:check`, `check` (`tsc --noEmit` across both the root `tsconfig.json` and `roam/tsconfig.json`), `test`, and `build` without stopping early on the first failure.
- `npm run check:audit` runs the dependency audit gate executed in CI.
- Set `PI_ROAM_BROWSER_TESTS=1` when running tests to include the Chromium Roam UI browser tests.
- `npm run build` bundles `dist/index.js`, `dist/durable.js`, and `dist/contract.js` with shared and lazy-loaded chunks, then checks the tarball with `npm pack --dry-run --ignore-scripts`. Rebuild before loading a source checkout in Pi. Git installs run `prepare`: if local esbuild is absent, `npm ci` in a temporary directory verifies the compiler and its platform binary against the committed lockfile. npm releases already contain the bundle.
- Put `*.test.ts` files in `test/static/` for host-independent tests, `test/quality/` for quality probes, `test/runtime/` for SDK or platform tests, or `test/native/` for real-host tests. `test:static` includes quality probes and `test:runtime` includes native tests. The runner discovers tests recursively, runs files in parallel isolated processes with per-process host SDK verification (`test/pi-loader.ts`), and starts heavy quality/Roam suites and larger files first. Shared helpers stay in `test/`.
- To split one host's runtime tests across two machines, run `node --import ./test/pi-loader.ts --test --test-shard=1/2 'test/{runtime,native}/**/*.test.ts'` on one and `--test-shard=2/2` on the other. Use the same checkout and host dependencies on both. [Node assigns whole files to shards](https://nodejs.org/api/cli.html#--test-shard).
- `test:native` exercises real-SDK loading, prompt composition, automatic and explicit no-summary rollover, owner-provenance safety, notes, and history against the selected host graph (`PI_COMPAT_HOST`, `PI_HOST_INDEX`, `PI_COMPAT_EXPECTED_PACKAGE_DIR`, `PI_COMPAT_EXPECTED_VERSION`). Native fixtures must run offline in an isolated `HOME`/agent directory and short `TMPDIR` outside real-home ancestry without provider credentials.
- Update `typebox` alongside the locked `@earendil-works/*` development cohort so declarations match the host's companion version.

## Host qualification and automatic npm releases

CI runs `npm run check:static` once on the locked cohort for policy, config, file-size and waiver checks (`.fitchhub/standards-record.json`), lint, formatting, and host-independent tests, alongside `npm run check:audit`. Changes to quality machinery exercise the actual verification commands against a small disposable project. On Apple Silicon macOS, `npm run check:runtime` runs the compiler and SDK/platform tests on the locked cohort. Ubuntu runs `qualify.mjs --runtime-only` for the [Pi 1.9.0 coding-agent floor](reference.md#install), the latest official Pi release, and Fitch Pi `main`. The full local commands still run both sets of tests.

The fork lane also checks the published types. To reproduce it, run `npm run check:consumer -- /path/to/fork-package /path/to/pi-posthorse.tgz` with the verified directory from the shared fork packer and the tarball from the same qualification run. The check installs the package outside the checkout and compiles all three public entry points with full library checking. See [host project constraints](quality.md#host-projects) for the separate official SDK checks.

The Durable and Roam compatibility suites require Pi 1.12.0 or later. Roam also requires Node.js 26.15.1 or later. CI tracks current Node.js 26.x releases rather than pinning the 26.13.1 coding-agent floor. The package allows Node.js 24 installs without qualifying that runtime or guaranteeing support.

The [shared release workflow](https://github.com/fitchmultz/.github/blob/main/docs/npm-releases.md) checks the version bump against the successful PR's tested tree, selected hosts, automation revision, and lanes. Update all shared workflow calls together to one reviewed commit. The resolution and planning jobs supply that revision to the remaining stages. A mismatch or unavailable receipt reruns CI with the prepared fork and package. Every release checks the actual tarball through both Pi CLIs and binds their results to publication. CI/test/tooling-only merges ship with the next package change. Set `NPM_RELEASE_ENABLED` away from `true` to pause new release plans.

## Connecting a notes archive

Import `NotesArchiveProvider` from `pi-posthorse/contract`. Implement `search` and `read`, and
optionally `list`. A provider must supply a non-empty `scheme` prefix such as `"archive:"` or a
`handlesScope(scope)` predicate. There is no default scheme. A predicate takes precedence if
both are supplied. A search hit must return the scope and path accepted by `read`. Respect a
requested search scope and hit limit. Use `localPath` only for the corresponding absolute file
path on the running device; Posthorse uses it to avoid repeating local search hits. Read offsets
and limits count UTF-16 code units. For partial reads, return `nextOffset`. Honor the supplied
abort signal so cancelled or timed-out work can stop.

Reject `search` on failure or cancellation rather than returning an empty hit list or a
formatted error. Posthorse keeps local results and adds one outage notice for unscoped search.
An explicit archive-scoped search returns a tool error (`isError: true`) instead.

- **Coding agent:** Listen for `NOTES_ARCHIVE_RESOLVE_EVENT` and call
  `(request as NotesArchiveResolveRequest).register(provider)` synchronously. If several
  listeners register, the first provider wins.
- **Durable:** Pass `{ archiveProvider: provider }` to `createPosthorseDurableExtension`.
- **Roam:** In a worker facet, contribute the provider to `PosthorseNotesArchive` from
  `roam/contract.ts`. An independent plugin can declare the same token with
  `plugin("posthorse").registry<NotesArchiveProvider, NotesArchiveProvider | undefined>(NOTES_ARCHIVE_REGISTRY_KEY, { version: 1 })`.
  The key is exported by `pi-posthorse/contract`. Posthorse serves the registry, using the first
  contribution in Chord's plugin order and never waiting for a provider.
