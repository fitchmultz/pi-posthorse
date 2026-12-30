#!/usr/bin/env bash
set -euo pipefail

# Usage: c0batch.sh LIST_FILE PARALLEL
# LIST_FILE has one run per line: LIB ARM REP [c0.py run options]. Finished runs are skipped, cut-off runs start again.
# Output goes to logs/c0batch.log. Start it detached: nohup setsid harness/c0batch.sh LIST 4 >/dev/null 2>&1 &
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
mkdir -p logs
export C0_PARALLEL="${C0_PARALLEL:-$2}"  # set beforehand for batches running side by side
jobs_file=$(mktemp)
child=
cleanup() {
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  rm -f -- "$jobs_file"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

awk '!/^[[:space:]]*(#|$)/' "$1" > "$jobs_file"
{
  echo "batch $1 started $(date -u +%FT%TZ) with $2 side by side"
  if [[ -s "$jobs_file" ]]; then
    # A run locked by another batch is an expected skip.
    xargs -P "$2" -L 1 bash -c '
      bash "$@" || { status=$?; (( status == 75 )) || exit "$status"; }
    ' bash "$here/c0run.sh" < "$jobs_file" 2>&1 &
    child=$!
    wait "$child"
    child=
  fi
  echo "batch $1 finished $(date -u +%FT%TZ)"
} >> logs/c0batch.log
