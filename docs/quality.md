# Posthorse quality checks

[The repository record](../.fitchhub/standards-record.json) pins [Agentic Engineering Baseline v1.9](https://fitchhub.com/standards/agent-baseline/v1.9.md), [Strict Oxlint and Oxfmt v6.5](https://fitchhub.com/standards/oxlint-oxfmt/v6.5.md), and [Python v1.6.2](https://fitchhub.com/standards/python/v1.6.2.md). There are no standing waivers or file-size overrides. Run the [development checks](development.md) from the repository root. CI receipts record the actual versions, inputs, and results.

## What ships

Pi loads the ESM bundle built from the TypeScript entry points in [package.json](../package.json). The Git installer uses the committed npm lock to install only the compiler and its platform binary if the local compiler is absent. Production installs do not bundle the host SDK. Node 26 is the verification target. The install range admits Node 24 without qualifying it.

The [fork lane](../.github/workflows/ci.yml) installs the qualified Posthorse tarball in an external npm project with the same verified fork package overrides. [The consumer](../test/packed-consumer.mts) checks the coding-agent factory, Durable extension, and peer contract through the package exports with strict TypeScript, `exactOptionalPropertyTypes: true`, and `skipLibCheck: false`. It uses no source aliases or ambient stubs. Runtime qualification runs separately against both official Pi and Fitch Pi.

## Host projects

[Root](../tsconfig.json) checks the implementation, Roam UI, tests, and tools, including checked JavaScript. [Roam](../roam/tsconfig.json) also checks the plugin without Node ambient globals. Both use the Roam plugin config and its CSS declarations. The root sets `skipLibCheck: true` and the plugin inherits it. No Posthorse declaration files are skipped: [source policy](../scripts/quality-source.ts) rejects maintained declarations in a project with this setting. The shipped `types` entries are TypeScript source, not declaration files.

Recheck each project on SDK updates with `tsc -p <project> --noEmit --skipLibCheck false`, and turn on library checking as each clears. Against published Pi 1.12.0 with Node 26 declarations:

- Both projects encounter `TS2344` in Chord `dist/contracts/evolve.d.ts` and Roam `dist/plugins/environments/contract.server.d.ts` (optional `keyed` and `signIn` include `undefined`), `TS2305` in `pi-env/dist/remote-env.d.ts` (`PlatformPath`), and `TS7016` in Chord `dist/node/http/router.d.ts` and Roam `dist/src/api/v1/server.d.ts` (missing `ws` declarations).
- The root also encounters `TS2694` in `pi-coding-agent/dist/core/tools/find.d.ts` (`path.PlatformPath`). A strict external consumer of all three exports reproduces that diagnostic and the Chord `keyed` errors with the published SDK. The packed check uses the repaired Fitch SDK.

## Source and tooling

- [Oxlint](../.oxlintrc.json) uses type-aware checks, the Node plugin, and React and accessibility rules in `roam/`. The [comment plugin](../scripts/compiler-comments.mjs) checks compiler directives that native lint misses, rejects attempts to disable either check, and enforces the repository’s lint and format comment policy. Only described negative type tests under `test/` can use `@ts-expect-error`. The note reader’s single `tabIndex` exception keeps keyboard scrolling and focus recovery available, including in short notes and notes with links. Chromium exercises those interactions.
- [Oxfmt](../.oxfmtrc.json) preserves tabs for code and two spaces for Markdown and YAML. npm owns its lockfile. [Search ignores](../.ignore) and [Git attributes](../.gitattributes) identify frozen experiment data by path and suffix, not the harness or future source files. JSON receipts still receive formatting checks. The [size gate](../scripts/check-size.sh) checks raw bytes and physical lines alongside Oxlint’s source limits.
- The Linux [comparison harness](../ARTIFACTS/controlled-comparison/README.md) targets Python 3.12 and ships no Python distribution. [Ruff](../ruff.toml) allows CLI output, deterministic sampling, and environment-resolved tools only in the scripts that need them. Dynamic subprocess arguments and bubblewrap’s private `/tmp` mount have operation-specific reasons. [ty](../ty.toml) treats unsound assignments and unused ignores as errors. Commit0 and SWE-bench imports belong to the external benchmark environments, not the lint environment.
- ShellCheck covers the shell scripts and runs inside actionlint. [The actionlint configuration](../.github/actionlint.yaml) accounts for two unsupported GitHub features: the Ubuntu 26.04 label and the version workflow’s queue key. [Configuration policy](../scripts/config-policy.ts) checks those scalar runners, the non-cancelling queue, full action pins, and a single shared automation revision across qualification, versioning, and publication. Local workflow calls resolve at the caller commit.
