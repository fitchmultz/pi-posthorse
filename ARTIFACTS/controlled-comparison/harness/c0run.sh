#!/usr/bin/env bash
set -euo pipefail

# Usage: c0run.sh LIB ARM REP [c0.py run options]   (model: openai-codex/gpt-6.1-sol unless MODEL is set)
# One run can be listed in several batches that work side by side; a lock makes the others skip it while it runs.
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
mkdir -p locks
model="${MODEL:-openai-codex/gpt-6.1-sol}"
label=
options=("$@")
for ((i = 0; i < $#; i++)); do
  case "${options[i]}" in
    --l|--la|--lab|--labe|--label) label="${options[i+1]:-}"; i=$((i + 1));;
    --l=*|--la=*|--lab=*|--labe=*|--label=*) label="${options[i]#*=}";;
    --window|--wall-hours|--nudges|--thinking) i=$((i + 1));;
    --) break;;
  esac
done
lock_rep="$rep"
if [[ "$rep" =~ ^([+-]?)0*([0-9]+)$ ]]; then
  lock_rep="${BASH_REMATCH[2]}"
  if [[ "${BASH_REMATCH[1]}" == - && "$lock_rep" != 0 ]]; then
    lock_rep="-$lock_rep"
  fi
fi
digest() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi
}
lock=$(printf '%s\0' "$model" "$lib" "$arm" "$lock_rep" "$label" | digest)
lock="${lock%% *}"
exec 9> "locks/$lock.lock"
flock -n -E 75 9 || {
  status=$?
  if (( status != 75 )); then exit "$status"; fi
  echo "$lib-$arm-r$rep is running in another batch; skipped here"
  exit 0
}

child=
cleanup() {
  trap '' INT TERM HUP
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
set -m

# Keep stdout live and filter only warnings from stderr. Own the whole pipeline.
(
  commit0/.venv/bin/python "$here/c0.py" run "$lib" "$arm" "$rep" "$model" "$@" 2>&1 1>&3 |
    awk 'tolower($0) !~ /warning/ {print; fflush()}' >&2
) 3>&1 &
child=$!
wait "$child"
child=
