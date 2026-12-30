#!/usr/bin/env bash
set -euo pipefail

# Grade every 5-minute snapshot of the main runs of one model, several runs side by side.
# usage: c0scoreall.sh MODEL_TAG PARALLEL [LABEL]     (run from ROOT; log: logs/c0score-MODEL_TAG.log)
[ "$#" -ge 2 ] || { echo "Usage: c0scoreall.sh MODEL_TAG PARALLEL [LABEL]" >&2; exit 2; }
tag="$1"; parallel="$2"; label="${3:-}"
suffix="${label:+-$label}"
mkdir -p logs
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
shopt -s nullglob
runs=()
for path in "c0runs/$tag"/*"$suffix"; do
  base="${path##*/}"
  base="${base%"$suffix"}"
  if [[ "$base" =~ -[A-Z]-r[0-9]+$ ]]; then
    runs+=("$path")
  fi
done
if [[ -z "${runs[0]:-}" ]]; then
  echo "No runs for $tag$suffix" >&2
  exit 1
fi
printf '%s\0' "${runs[@]##*/}" > "$jobs_file"
log="logs/c0score-$tag.log"
xargs -0 -P "$parallel" -I{} commit0/.venv/bin/python harness/c0.py score "$tag" {} --snapshots \
  < "$jobs_file" >> "$log" 2>&1 &
child=$!
status=0
wait "$child" || status=$?
child=
echo "score-all done $(date -u +%FT%TZ) exit $status" >> "$log"
if (( status != 0 )); then exit "$status"; fi
