#!/usr/bin/env bash
set -euo pipefail

# Grade every 5-minute snapshot of the main runs of one model, several runs side by side.
# usage: c0scoreall.sh MODEL_TAG PARALLEL [LABEL]     (run from ROOT; log: logs/c0score-MODEL_TAG.log)
if (( $# < 2 )); then
  echo "Usage: c0scoreall.sh MODEL_TAG PARALLEL [LABEL]" >&2
  exit 2
fi
tag="$1"; parallel="$2"; label="${3:-}"
if [[ -z "$tag" || "$tag" == */* || "$tag" == "." || "$tag" == ".." || "$tag" == *..* ]]; then
  echo "c0scoreall.sh: invalid MODEL_TAG: $tag" >&2
  exit 2
fi
if [[ ! "$parallel" =~ ^[0-9]+$ ]] || (( 10#$parallel < 1 )); then
  echo "c0scoreall.sh: PARALLEL must be a positive integer, got: $parallel" >&2
  exit 2
fi
if [[ -n "$label" && ( "$label" == */* || "$label" == "." || "$label" == ".." || "$label" == *..* ) ]]; then
  echo "c0scoreall.sh: invalid LABEL: $label" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
suffix="${label:+-$label}"
mkdir -p logs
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

shopt -s nullglob
runs=()
for path in "c0runs/$tag"/*"$suffix"; do
  [[ -d "$path" ]] || continue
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
log="logs/c0score-$tag$suffix.log"
xargs -0 -P "$parallel" -I{} commit0/.venv/bin/python "$here/c0.py" score "$tag" {} --snapshots \
  < "$jobs_file" >> "$log" 2>&1 &
child=$!
status=0
wait "$child" || status=$?
child=
echo "score-all done $(date -u +%FT%TZ) exit $status" >> "$log"
if (( status != 0 )); then exit "$status"; fi
