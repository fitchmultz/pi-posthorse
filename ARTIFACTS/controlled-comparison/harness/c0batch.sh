#!/usr/bin/env bash
set -euo pipefail

# Usage: c0batch.sh LIST_FILE PARALLEL
# LIST_FILE has one run per line: LIB ARM REP [c0.py run options]. Finished runs are skipped, cut-off runs start again.
# Output goes to logs/c0batch.log. Start it detached: nohup setsid harness/c0batch.sh LIST 4 >/dev/null 2>&1 &
if (( $# != 2 )); then
  echo "Usage: c0batch.sh LIST_FILE PARALLEL" >&2
  exit 2
fi
list_arg="$1"
parallel="$2"
if [[ ! "$parallel" =~ ^[0-9]+$ ]] || (( 10#$parallel < 1 )); then
  echo "c0batch.sh: PARALLEL must be a positive integer, got: $parallel" >&2
  exit 2
fi
if [[ ! -f "$list_arg" ]]; then
  echo "c0batch.sh: list file not found: $list_arg" >&2
  exit 2
fi
list_dir="$(cd "$(dirname "$list_arg")" && pwd)"
list_file="$list_dir/$(basename "$list_arg")"
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
mkdir -p logs
export C0_PARALLEL="${C0_PARALLEL:-$parallel}"  # set beforehand for batches running side by side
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

python3 - "$list_file" "$jobs_file" <<'PY'
import shlex, sys

list_path, jobs_path = sys.argv[1], sys.argv[2]
entries: list[str] = []
with open(list_path, encoding="utf-8") as handle:
    for lineno, raw in enumerate(handle, 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        try:
            args = shlex.split(line, posix=True)
        except ValueError as exc:
            sys.exit(
                f"c0batch.sh: {list_path}:{lineno}: invalid quoting ({exc}); "
                'use double quotes around literal apostrophes (e.g. "O\'Brien\'s")'
            )
        if args:
            entries.append(line)
with open(jobs_path, "wb") as out:
    for entry in entries:
        out.write(entry.encode("utf-8") + b"\0")
PY

status=0
{
  echo "batch $list_arg started $(date -u +%FT%TZ) with $parallel side by side"
  if [[ -s "$jobs_file" ]]; then
    xargs -0 -P "$parallel" -n 1 python3 -c '
import os, shlex, sys
os.execvp("bash", ["bash", sys.argv[1], *shlex.split(sys.argv[2], posix=True)])
' "$here/c0run.sh" < "$jobs_file" 2>&1 &
    child=$!
    wait "$child" || status=$?
    child=
  fi
  echo "batch $list_arg finished $(date -u +%FT%TZ) exit $status"
} >> logs/c0batch.log
if (( status != 0 )); then exit "$status"; fi
