#!/usr/bin/env bash
set -euo pipefail

# Usage: report.sh MODEL_TAG [ARMS]     (run on the machine that holds the runs, from any directory)
# Writes every table of one model to ROOT/results/MODEL_TAG/: per-run rows, side-by-side summaries for each pair of
# sides, the planted rule, the boundary mechanics, the rules carried across boundaries, the audit leads and the
# agent's last message at every stop. ARMS is the list of sides present, first the baseline (default: A,B).
if (( $# < 1 )); then
  echo "Usage: report.sh MODEL_TAG [ARMS]" >&2
  exit 2
fi
tag="$1"; arms="${2:-A,B}"
if [[ -z "$tag" || "$tag" == .* || "$tag" == */* || "$tag" == *..* ]]; then
  echo "report.sh: invalid MODEL_TAG: $tag" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.." || exit 1
results="results/$tag"
mkdir -p results/.report-locks results/.report-backups results/.report-staging
staging=$(mktemp -d "results/.report-staging/$tag.XXXXXXXX")
out="$staging/report"
backup="results/.report-backups/$tag"
lockfile="results/.report-locks/$tag.lock"
mkdir "$out"
child=
lock_held=0
rollback_armed=0
committed=0
cleanup() {
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  local restore_failed=0
  if (( rollback_armed && ! committed )) && [[ -e "$backup" ]]; then
    if [[ -e "$results" ]] && ! rm -rf -- "$results"; then
      restore_failed=1
    fi
    if (( ! restore_failed )) && ! mv -- "$backup" "$results"; then
      restore_failed=1
    fi
  fi
  if (( restore_failed )); then
    echo "report.sh: rollback failed; backup preserved at $backup" >&2
    rm -rf -- "$staging"
    if (( lock_held )); then
      exec 9>&-
      lock_held=0
    fi
    return
  fi
  if (( rollback_armed && committed )); then
    rm -rf -- "$backup"
  fi
  rm -rf -- "$staging"
  if (( lock_held )); then
    exec 9>&-
    lock_held=0
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

exec 9>>"$lockfile"
python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX)' &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then exit "$status"; fi
lock_held=1

# Recover from a prior SIGKILL-ed publisher that died right after moving results -> backup.
if [[ -e "$backup" ]]; then
  if [[ ! -e "$results" ]]; then
    mv -- "$backup" "$results"
  else
    rm -rf -- "$backup"
  fi
fi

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
  while IFS= read -r round; do
    [[ -n "$round" && -f "$round/labels.tsv" ]] && rounds+=("$round")
  done < <(
    shopt -s nullglob
    for candidate in labels/"${tag##*-}"-*/; do
      printf '%s\n' "$candidate"
    done | sort -V
  )
  if (( ${#rounds[@]} > 0 )); then
    capture_stderr "$out/stop-labels-counts.txt" python3 "$here/stoplabels.py" join "${rounds[@]}" < "$out/stops.jsonl" > "$out/stop-labels.tsv"
  fi
  labels=()
  if [[ -f "$out/stop-labels.tsv" ]]; then
    labels=(--labels "$out/stop-labels.tsv")
  elif [[ -f "$results/stop-labels.tsv" ]]; then
    cp -- "$results/stop-labels.tsv" "$out/stop-labels.tsv"
    labels=(--labels "$out/stop-labels.tsv")
  fi
  if (( ${#labels[@]} > 0 )); then
    python3 "$here/c0endcond.py" "c0runs/$tag" "${labels[@]}" --lines > "$out/end-condition.txt"
  else
    python3 "$here/c0endcond.py" "c0runs/$tag" --lines > "$out/end-condition.txt"
  fi
) 9>&- &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then exit "$status"; fi

rollback_armed=1
if [[ -e "$results" ]]; then
  mv -- "$results" "$backup"
fi
mv -- "$out" "$results"
committed=1
rm -rf -- "$backup"
for file in "$results"/*; do
  [[ -f "$file" ]] || continue
  size=$(wc -c < "$file")
  printf '%d %s\n' "$size" "${file##*/}"
done
