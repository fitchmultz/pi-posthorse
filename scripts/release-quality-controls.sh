#!/usr/bin/env bash
set -euo pipefail

source_root="$(git rev-parse --show-toplevel)"
source_sha="$(git rev-parse --verify 'HEAD^{commit}')"
scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/posthorse-release-quality.XXXXXX")"
child=
cleanup() {
  trap '' INT TERM
  local targets=()
  if [[ -n "$child" ]]; then
    targets+=("$child")
  else
    local job_pid
    while IFS= read -r job_pid; do
      [[ -n "$job_pid" ]] && targets+=("$job_pid")
    done < <(jobs -p)
  fi
  local pgid waited
  for pgid in "${targets[@]}"; do
    kill -TERM -- "-$pgid" 2>/dev/null || true
    waited=0
    while kill -0 -- "-$pgid" 2>/dev/null && (( waited < 20 )); do
      sleep 0.05
      waited=$(( waited + 1 ))
    done
    if kill -0 -- "-$pgid" 2>/dev/null; then
      kill -KILL -- "-$pgid" 2>/dev/null || true
      waited=0
      while kill -0 -- "-$pgid" 2>/dev/null && (( waited < 20 )); do
        sleep 0.05
        waited=$(( waited + 1 ))
      done
    fi
    wait "$pgid" 2>/dev/null || true
  done
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Give npm and all its gates their own process group so cancellation reaches both.
set -m
run_npm() {
  local status=0
  npm "$@" &
  child=$!
  wait "$child" || status=$?
  child=
  return "$status"
}

worktree="$scratch/checkout"
evidence="${PI_RELEASE_QUALITY_EVIDENCE:-$scratch/evidence}"
mkdir -p "$evidence"
evidence="$(cd "$evidence" && pwd -P)"

# Use the candidate's real verify pipeline, with one product module and one test.
# A failed gate must not hide failures (or successes) from the remaining gates.
mkdir -p "$worktree/src" "$worktree/test/static" "$worktree/.github" "$worktree/roam"
cp .gitignore .oxlintrc.json .oxfmtrc.json package.json package-lock.json tsconfig.json "$worktree/"
cp roam/package.json roam/plugin.json roam/tsconfig.json "$worktree/roam/"
printf '%s\n' 'export const roamControl = 1;' > "$worktree/roam/control.ts"
node --input-type=module - "$worktree/package.json" <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const manifest = JSON.parse(readFileSync(path, "utf8"));
if (manifest.exports && typeof manifest.exports === "object") {
	delete manifest.exports["./durable"];
	delete manifest.exports["./contract"];
}
writeFileSync(path, `${JSON.stringify(manifest, null, "\t")}\n`);
NODE
cp -R scripts "$worktree/"
cp -R .github/workflows "$worktree/.github/"
cp src/core-contracts.ts src/contracts.ts src/boundary.ts "$worktree/src/"
printf '%s\n' 'export * from "./src/boundary.ts";' > "$worktree/index.ts"
cp test/pi-loader.ts "$worktree/test/"
cp test/static/boundary.test.ts "$worktree/test/static/"
source_tree="$(git rev-parse 'HEAD^{tree}')"
source_dirty=false
if [[ -n "$(git -C "$source_root" status --porcelain --untracked-files=normal)" ]]; then
  source_dirty=true
fi
cd "$worktree"
git init --quiet
git add -- .gitignore .oxlintrc.json .oxfmtrc.json package.json package-lock.json tsconfig.json index.ts scripts .github/workflows roam src test
ln -s "$source_root/node_modules" node_modules
{
  printf 'source=%s\ntree=%s\ndirty=%s\n' "$source_sha" "$source_tree" "$source_dirty"
  node --version
  run_npm --version
  run_npm ls --depth=0
} > "$evidence/source.txt"
cat "$evidence/source.txt"
if [[ -n "${PI_RELEASE_QUALITY_EVIDENCE:-}" ]]; then
  printf 'Evidence: %s\n' "$evidence"
fi

run_command() {
  local name=$1 script=$2 status=0
  printf '\n--- %s: npm run %s ---\n' "$name" "$script"
  run_npm run "$script" > "$evidence/$name.raw.log" 2>&1 || status=$?
  if ! node --input-type=module - "$evidence/$name.raw.log" "$evidence/$name.log" <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
const output = stripVTControlCharacters(readFileSync(process.argv[2], "utf8"));
writeFileSync(process.argv[3], output);
process.stdout.write(output);
NODE
  then
    printf 'Could not retain %s output.\n' "$name" >&2
    return 255
  fi
  return "$status"
}

expect_success() {
  if ! run_command "$1" "$2"; then
    printf '%s: expected success.\n' "$1" >&2
    exit 1
  fi
}

expect_rejection() {
  local name=$1 script=$2 status expected
  shift 2
  if run_command "$name" "$script"; then
    printf '%s: expected rejection.\n' "$name" >&2
    exit 1
  else
    status=$?
  fi
  if (( status >= 128 )); then
    printf '%s: command terminated or could not retain output.\n' "$name" >&2
    exit 1
  fi
  for expected in "$@"; do
    if ! grep -Fq -- "$expected" "$evidence/$name.log"; then
      printf '%s: missing expected diagnostic: %s\n' "$name" "$expected" >&2
      exit 1
    fi
  done
}

expect_gates() {
  local name=$1 failed=$2 gate status
  for gate in quality:policy quality:config lint:oxlint format:check check test build; do
    status=0
    if [[ ",$failed," == *",$gate,"* ]]; then
      # TypeScript 7.1 reports a failed type check with exit 2.
      if [[ "$gate" == check ]]; then
        status=2
      else
        status=1
      fi
    fi
    if ! grep -Fxq "Gate $gate: exit $status" "$evidence/$name.log"; then
      printf '%s: %s did not run with expected exit %s.\n' "$name" "$gate" "$status" >&2
      exit 1
    fi
  done
}

expect_verify_rejection() {
  local name=$1 failed=$2
  shift 2
  expect_rejection "$name" verify "$@"
  expect_gates "$name" "$failed"
}

restore_controls() {
  git restore -- src/boundary.ts test/static/boundary.test.ts .github/workflows/npm-version.yml package.json
}

inject() {
  restore_controls
  printf '\n%s\n' "$1" >> src/boundary.ts
  control_line="$(wc -l < src/boundary.ts | tr -d '[:space:]')"
}

expect_success baseline verify
expect_gates baseline ''

inject 'debugger;'
expect_verify_rejection lint lint:oxlint "src/boundary.ts:$control_line:" 'eslint(no-debugger)'

inject 'Promise.resolve(1);'
expect_verify_rejection semantic lint:oxlint "src/boundary.ts:$control_line:" \
  'promise(catch-or-return)' 'typescript(no-floating-promises)'

inject 'export const releaseGateNumber: number = "not a number";'
expect_verify_rejection compiler check "src/boundary.ts($control_line,14): error TS2322:"

inject 'export const releaseGateFormat=1;'
expect_verify_rejection format format:check 'src/boundary.ts' \
  'Format issues found in above 1 files.'

restore_controls
printf '\n%s\n' $'await test("release quality control: failed assertion", () => {\n\tassert.equal(1, 2);\n});' >> test/static/boundary.test.ts
assertion_line=$(( $(wc -l < test/static/boundary.test.ts) - 1 ))
expect_verify_rejection assertion test 'release quality control: failed assertion' \
  'ERR_ASSERTION' "test/static/boundary.test.ts:$assertion_line:"

inject $'// prettier-ignore\nexport const releaseGateSuppression = 1;'
expect_verify_rejection policy 'quality:policy' \
  "src/boundary.ts:$(( control_line - 1 )): formatting suppressions require a recorded byte or readability contract"

restore_controls
node --input-type=module - .github/workflows/npm-version.yml <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const text = readFileSync(path, "utf8");
const mutated = text.replace("  queue: max\n", "  queue: min\n");
if (mutated === text) {
	throw new Error("Could not mutate npm-version.yml concurrency queue");
}
writeFileSync(path, mutated);
NODE
expect_verify_rejection config 'quality:config' \
  '.github/workflows/npm-version.yml:concurrency.queue: expected "max", got "min"'

restore_controls
node --input-type=module - package.json <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const manifest = JSON.parse(readFileSync(path, "utf8"));
manifest.exports["./broken"] = {
	types: "./src/missing-entry.ts",
	import: "./dist/broken.js",
};
writeFileSync(path, `${JSON.stringify(manifest, null, "\t")}\n`);
NODE
expect_verify_rejection build 'build' \
  'Export ./broken requires missing source entry ./src/missing-entry.ts'

inject $'var releaseGateValue=1;\nexport const releaseGateFix=releaseGateValue;'
expect_success lint-fix-first lint:fix
expect_success format-first format
if grep -Fq 'var releaseGateValue' src/boundary.ts; then
  printf '%s\n' 'Safe lint fix did not change the input.' >&2
  exit 1
fi
if [[ "$(git diff --no-ext-diff --name-only)" != 'src/boundary.ts' ]]; then
  printf '%s\n' 'Safe fixes changed files outside the control.' >&2
  exit 1
fi
git diff --no-ext-diff --binary > "$evidence/fix-first.diff"
expect_success lint-fix-second lint:fix
expect_success format-second format
git diff --no-ext-diff --binary > "$evidence/fix-second.diff"
if ! cmp -s "$evidence/fix-first.diff" "$evidence/fix-second.diff"; then
  printf '%s\n' 'Safe lint and formatting did not converge.' >&2
  exit 1
fi
expect_success converged verify
expect_gates converged ''
restore_controls
if ! git diff --no-ext-diff --quiet; then
  printf '%s\n' 'Disposable fixture was not restored cleanly.' >&2
  exit 1
fi
printf '\n%s\n' 'Release quality controls passed.'
