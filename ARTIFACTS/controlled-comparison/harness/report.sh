#!/usr/bin/env bash
set -euo pipefail

# Usage: report.sh MODEL_TAG [ARMS]     (run on the machine that holds the runs, from any directory)
# Writes every table of one model to ROOT/results/MODEL_TAG/: per-run rows, side-by-side summaries for each pair of
# sides, the planted rule, the boundary mechanics, the rules carried across boundaries, the audit leads and the
# agent's last message at every stop. ARMS is the list of sides present, first the baseline (default: A,B).
[ "$#" -ge 1 ] || { echo "Usage: report.sh MODEL_TAG [ARMS]" >&2; exit 2; }
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
tag="$1"; arms="${2:-A,B}"
results="results/$tag"
mkdir -p "$results"
out=
child=
cleanup() {
  trap - EXIT
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  if [[ -n "$out" ]]; then
    rm -rf -- "$out"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

out=$(mktemp -d "$results/.report.XXXXXXXX")
(
  name() { case "$1" in A) echo stock;; B) echo Posthorse;; G) echo "stock + paragraph";; *) echo "$1";; esac; }
  # Two generators write part of the report to stderr. Replay that stream if they fail.
  capture_stderr() {
    local log=$1 status
    shift
    "$@" 2> "$log" || {
      status=$?
      cat "$log" >&2
      return "$status"
    }
  }
  capture_stderr "$out/runs.txt" python3 "$here/c0table.py" "c0runs/$tag" > "$out/runs.jsonl"
  python3 "$here/c0carried.py" "c0runs/$tag" > "$out/rules-carried.txt"
  python3 "$here/c0carried.py" "c0runs/$tag" --lines > "$out/rule2-lines.txt"
  python3 "$here/c0audit.py" "c0runs/$tag" > "$out/audit.txt"
  python3 "$here/c0stops.py" "c0runs/$tag" --chars 1500 > "$out/stops.txt"
  python3 "$here/c0stops.py" "c0runs/$tag" --json > "$out/stops.jsonl"

  IFS=, read -ra list <<< "$arms"
  if (( ${#list[@]} > 1 )); then
    python3 "$here/c0rules.py" "c0runs/$tag" > "$out/rules.jsonl"
    python3 "$here/c0mech.py" "c0runs/$tag" > "$out/mech.jsonl"
    for ((i = 0; i < ${#list[@]}; i++)); do
      for ((j = i + 1; j < ${#list[@]}; j++)); do
        a="${list[i]}"; b="${list[j]}"; pair="$a-$b"; names="$(name "$a"),$(name "$b")"
        python3 "$here/c0summary.py" --arms "$a,$b" --names "$names" < "$out/runs.jsonl" > "$out/summary-$pair.txt"
        python3 "$here/c0summary.py" --arms "$a,$b" --names "$names" --once < "$out/runs.jsonl" > "$out/summary-$pair-once.txt"
        python3 "$here/c0summary.py" --arms "$a,$b" --names "$names" --json < "$out/runs.jsonl" > "$out/summary-$pair.jsonl"
        python3 "$here/c0rulesum.py" --arms "$a,$b" --names "$names" < "$out/rules.jsonl" > "$out/rule3-$pair.txt"
        python3 "$here/c0mechsum.py" --arms "$a,$b" --names "$names" < "$out/mech.jsonl" > "$out/boundaries-$pair.txt"
        python3 "$here/c0quitrate.py" "c0runs/$tag" --arms "$a,$b" --names "$names" > "$out/quit-rate-$pair.txt"
        python3 "$here/c0crossed.py" "$out" --arms "$a,$b" --names "$names" > "$out/crossed-$pair.txt"
      done
    done
    rm -- "$out/rules.jsonl" "$out/mech.jsonl"
  fi

  rounds=()
  for round in labels/"${tag##*-}"-*/; do
    [[ -f "$round/labels.tsv" ]] && rounds+=("$round")
  done
  if (( ${#rounds[@]} > 0 )); then
    capture_stderr "$out/stop-labels-counts.txt" python3 "$here/stoplabels.py" join "${rounds[@]}" < "$out/stops.jsonl" > "$out/stop-labels.tsv"
  fi
  labels=()
  if [[ -f "$out/stop-labels.tsv" ]]; then
    labels=(--labels "$out/stop-labels.tsv")
  elif [[ -f "$results/stop-labels.tsv" ]]; then
    labels=(--labels "$results/stop-labels.tsv")
  fi
  python3 "$here/c0endcond.py" "c0runs/$tag" "${labels[@]}" --lines > "$out/end-condition.txt"
) &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then exit "$status"; fi

mv -- "$out"/* "$results/"
for file in "$results"/*; do
  [[ -f "$file" ]] || continue
  size=$(wc -c < "$file")
  printf '%d %s\n' "$size" "${file##*/}"
done
