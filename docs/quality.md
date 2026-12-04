# Code quality and acceptance

## Appendix B: Adoption record

`fitchmultz/pi-posthorse` adopts the [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md). The [v5.8 upgrade pull request and checks](https://github.com/fitchmultz/pi-posthorse/pulls?q=is%3Apr+head%3Achore%2Foxlint-oxfmt-v5-8) record the verified revision, commands, and hosted results.

Acceptance uses Node 24 or 26 and the npm version in `package.json` (npm 12.2.0). The lockfile pins Oxlint 1.96.0, tsrs 7.1.0-beta.tsrs8, Oxfmt 0.81.0, and TypeScript 7.0.2. Oxlint discovers `tsrs-lint` for type-aware lint. The separate `tsc --noEmit` gate uses the canonical compiler.

Runtime support remains Node `>=24.22.3 <25 || >=26.13.1` and Pi `>=1.8.0`. Local acceptance and the strict quality CI job use the locked official Pi 1.8.0 development graph. Separate CI lanes qualify the latest official Pi and Fitch Pi using each host's actual SDK and companion packages.

## Source coverage and profiles

- `.oxlintrc.json` applies Appendix A with the native Node plugin. Test-only helpers under `test/` share the test profile. The declaration and dedicated negative-type-test overrides apply by suffix. Existing `node:test` registrations await completion without a safe-call allowlist. Normal Promise checks also apply inside test bodies.
- `tsconfig.json` is the only compiler project. It targets ES2025 with the ES2025 library and Node types, checks the JavaScript host test, and enforces erasable syntax and explicit type imports for TypeScript Node executes directly. There are no handwritten declarations. If you add one, give it a checked `skipLibCheck: false` project and run that project in acceptance.
- `.oxfmtrc.json` retains tabs of width four for code and two spaces for Markdown and YAML. Oxfmt sorts `package.json`, leaves import order intact, and checks maintained files. npm owns the lockfile. Illustrations retain their existing bytes, and no executable generated source is committed. The extension ships source, so the build gate is a package dry run.
- `scripts/quality-policy.ts` compares the filesystem inventory with native Oxlint file selection and the TypeScript program. A maintained source file must be linted and checked by the canonical compiler. Compiler-resolved production imports cannot depend on test-only support. Policy guards the root lint and format scope, checks selected required lint options and commands, and uses `oxlint --print-config` to resolve JSONC. The committed native configuration owns individual lint rules.
- `.vscode/` recommends the Oxc extension. It inherits type awareness and unused-disable reporting from Oxlint and applies lint fixes on explicit saves.

## Stricter local checks and exceptions

- Production keeps `max-params: 4`; tests use `6`. The tighter production limit keeps local call sites short. The fixed Pi SDK callbacks keep their existing positional contract through contextual tuple destructuring, with no lint allowance or adapter. Production uses the v5.8 limits of 800 effective lines, complexity 10, and depth 3.
- The native `node` plugin keeps its category coverage, including `node/no-exports-assign`, which catches reassignments that do not update a CommonJS module's exports.
- Posthorse prohibits lint and formatter suppressions in maintained source. The existing Oxc comment parser also finds checked-language suppressions in actual comments without mistaking literal examples for directives. Native checks still reject unused lint disables and enforce the negative-type-test profile. Posthorse has no authorized inline exceptions and does not need a plugin for `QX-*` directive formatting.
- The release checks require the actual invoking npm version and Node 24. Configuration policy checks shared workflow refs, optional wildcard Pi peers, and the coherent locked Pi support floor. [Correction safeguards](corrections.md) records the failures these checks prevent.

There are no repository-specific lint exceptions. Oxlint checks static import cycles, including type-only edges. It does not inspect dynamic imports or traverse packages under `node_modules`. This is the published behavior described in Section 5.4, previously tracked here as QX-011; no separate rule waiver is needed.

## Commands

Select the npm version declared by the repository as described in [Development](development.md).
Run `npm ci --ignore-scripts`, then `npm run verify`.

| Command                  | Purpose                                                                         |
| ------------------------ | ------------------------------------------------------------------------------- |
| `npm run verify`         | Verify tool provenance, then run the seven independent gates                    |
| `npm run quality:policy` | Check source scope, compiler ownership, directive policy, and required commands |
| `npm run quality:config` | Check workflow refs, Pi peer declarations, and the support floor                |
| `npm run quality:probes` | Run repository-owned quality control tests                                      |
| `npm run lint`           | Run both policy gates and native type-aware lint                                |
| `npm run lint:agent`     | Run the same gates with compact lint diagnostics                                |
| `npm run lint:fix`       | Run the same scope with safe native fixes                                       |
| `npm run format`         | Write maintained files with Oxfmt                                               |
| `npm run format:check`   | Check formatting without writing files                                          |
| `npm run check`          | Run the canonical TypeScript checker                                            |
| `npm run check:compat`   | Run the compiler and complete tests against the installed host                  |
| `npm run test:native`    | Exercise lifecycle and provider behavior through the installed SDK              |
| `npm test`               | Run unit, renderer, archive, quality, and real-host tests                       |
| `npm run build`          | Preview the contents of the npm package                                         |

`scripts/verify.ts` runs each child through the same npm, preserves output, and fails if any gate fails. A failure does not stop later independent gates. `prepublishOnly` also requires acceptance. To inspect the native lint setup, run `node_modules/.bin/oxlint --print-config` and `node_modules/.bin/oxlint --debug=files .`. For an override, check the matching files directly as `--print-config` shows its declaration, not per-file results.

## Release evidence

`scripts/release-quality-controls.sh` runs in a clean disposable worktree of the candidate commit. It verifies that failures in native lint, semantic lint, the compiler, formatting, assertions, and repository policy surface through `npm run verify` without hiding later gates. Safe lint fixes and formatting must converge on a second run. `scripts/release-quality-scope.ts` uses the merge-base diff to select quality-machinery changes on pull requests. Other events run the controls unconditionally.

The `strict-quality-fixtures` artifact records the candidate commit and tree in `release-controls/source.txt` when controls run. The `host-qualification-official` and `host-qualification-fork` artifacts record the exact independently qualified hosts. Local checks do not qualify the hosted lanes or release candidate.
