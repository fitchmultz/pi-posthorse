#!/usr/bin/env bash
set -euo pipefail

# Usage: c0run.sh LIB ARM REP [c0.py run options]   (model: openai-codex/gpt-6.1-sol unless MODEL is set)
# One run can be listed in several batches that work side by side; a lock makes the others skip it while it runs.
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
node_root=$(mise where node)
export PATH="$node_root/bin:$PATH"
mkdir -p locks
model="${MODEL:-openai-codex/gpt-6.1-sol}"
lock=$(printf '%s' "$model $*" | tr -c 'A-Za-z0-9._-' '_')
exec 9> "locks/$lock.lock"
flock -n -E 75 9 || {
  status=$?
  if (( status != 75 )); then exit "$status"; fi
  echo "$1-$2-r$3 is running in another batch; skipped here"
  exit 0
}

lib="$1"; arm="$2"; rep="$3"; shift 3
child=
cleanup() {
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

# Keep stdout live and filter only warnings from stderr. Own the whole pipeline.
(
  commit0/.venv/bin/python "$here/c0.py" run "$lib" "$arm" "$rep" "$model" "$@" 2>&1 1>&3 |
    awk 'tolower($0) !~ /warning/ {print; fflush()}' >&2
) 3>&1 &
child=$!
wait "$child"
child=
