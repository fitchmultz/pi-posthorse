#!/usr/bin/env bash
set -euo pipefail

# Usage: c0run.sh LIB ARM REP [c0.py run options]   (model: openai-codex/gpt-6.1-sol unless MODEL is set)
# c0.py holds the run lock. Its exit 75 is an expected skip.
if (( $# < 3 )); then
  echo "Usage: c0run.sh LIB ARM REP [c0.py run options]" >&2
  exit 2
fi
lib="$1"; arm="$2"; rep="$3"; shift 3
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
if command -v mise >/dev/null 2>&1 && node_root=$(mise where node); then
  export PATH="$node_root/bin:$PATH"
fi
model="${MODEL:-openai-codex/gpt-6.1-sol}"

filtered_err=$(mktemp)
child=
cleanup() {
  trap '' INT TERM HUP
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  rm -f -- "$filtered_err"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
set -m

# Keep stdout live and filter only warnings from stderr. Own the whole pipeline.
(
  commit0/.venv/bin/python "$here/c0.py" run "$lib" "$arm" "$rep" "$model" "$@" 2>&1 1>&3 3>&- |
    awk -v filtered="$filtered_err" 'tolower($0) ~ /warning/ { print > filtered; fflush(); next } { print; fflush() }' 3>&- >&2
) 3>&1 &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 && status != 75 )); then
  if [[ -s "$filtered_err" ]]; then
    cat "$filtered_err" >&2
  fi
  exit "$status"
fi
