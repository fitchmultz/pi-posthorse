#!/usr/bin/env bash
set -euo pipefail

# Usage: c0batch.sh LIST_FILE PARALLEL
# LIST_FILE has one run per line: LIB ARM REP [c0.py run options]. Finished runs are skipped, cut-off runs start again.
# Output goes to logs/c0batch.log. Start it detached: nohup setsid harness/c0batch.sh LIST 4 >/dev/null 2>&1 &
[ "$#" -ge 2 ] || { echo "Usage: c0batch.sh LIST_FILE PARALLEL" >&2; exit 2; }
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
mkdir -p logs
export C0_PARALLEL="${C0_PARALLEL:-$2}"  # set beforehand for batches running side by side
jobs_file=
child=
cleanup() {
  trap - EXIT
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  if [[ -n "$jobs_file" ]]; then
    rm -f -- "$jobs_file"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

jobs_file=$(mktemp)
awk '!/^[[:space:]]*(#|$)/' "$1" > "$jobs_file"
{
  echo "batch $1 started $(date -u +%FT%TZ) with $2 side by side"
  if [[ -s "$jobs_file" ]]; then
    xargs -P "$2" -L 1 bash "$here/c0run.sh" < "$jobs_file" 2>&1 &
    child=$!
    status=0
    wait "$child" || status=$?
    child=
    if (( status != 0 )); then exit "$status"; fi
  fi
  echo "batch $1 finished $(date -u +%FT%TZ)"
} >> logs/c0batch.log
