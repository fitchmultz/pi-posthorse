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

while IFS= read -r line || [[ -n "$line" ]]; do
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  if [[ -z "$line" || "$line" == \#* ]]; then
    continue
  fi
  printf '%s\0' "$line"
done < "$list_file" > "$jobs_file"

status=0
{
  echo "batch $list_arg started $(date -u +%FT%TZ) with $parallel side by side"
  if [[ -s "$jobs_file" ]]; then
    xargs -0 -P "$parallel" -n 1 python3 -c '
import os, sys

def _quotes_balanced(s: str) -> bool:
    quote = ""
    i = 0
    n = len(s)
    while i < n:
        c = s[i]
        if quote == "\x27":
            if c == "\x27":
                quote = ""
            i += 1
        elif quote == "\"":
            if c == "\\" and i + 1 < n:
                i += 2
            elif c == "\"":
                quote = ""
                i += 1
            else:
                i += 1
        else:
            if c == "\\" and i + 1 < n:
                i += 2
            elif c in ("\"", "\x27"):
                quote = c
                i += 1
            else:
                i += 1
    return quote == ""

def split_manifest_line(line: str) -> list[str]:
    args: list[str] = []
    buf: list[str] = []
    in_token = False
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if ch.isspace():
            if in_token:
                args.append("".join(buf))
                buf = []
                in_token = False
            i += 1
        elif ch == "\\" and i + 1 < n:
            buf.append(line[i + 1])
            in_token = True
            i += 2
        elif ch == "\"":
            end = i + 1
            parts: list[str] = []
            closed = False
            while end < n:
                c = line[end]
                if c == "\\" and end + 1 < n and line[end + 1] in ("\"", "\\", "$", "`"):
                    parts.append(line[end + 1])
                    end += 2
                elif c == "\"":
                    closed = True
                    end += 1
                    break
                else:
                    parts.append(c)
                    end += 1
            if closed:
                buf.extend(parts)
                in_token = True
                i = end
            else:
                buf.append(ch)
                in_token = True
                i += 1
        elif ch == "\x27":
            end = line.find("\x27", i + 1)
            mid_word = (
                i > 0
                and i + 1 < n
                and line[i - 1].isalnum()
                and line[i + 1].isalnum()
            )
            inner = line[i + 1 : end] if end != -1 else ""
            literal_apostrophe = mid_word and (
                end == -1
                or not any(c.isspace() for c in inner)
                or not _quotes_balanced(line[end + 1 :])
            )
            if literal_apostrophe or end == -1:
                buf.append(ch)
                in_token = True
                i += 1
            else:
                buf.append(inner)
                in_token = True
                i = end + 1
        else:
            buf.append(ch)
            in_token = True
            i += 1
    if in_token:
        args.append("".join(buf))
    return args

c0run, line = sys.argv[1], sys.argv[2]
os.execvp("bash", ["bash", c0run, *split_manifest_line(line)])
' "$here/c0run.sh" < "$jobs_file" 2>&1 &
    child=$!
    wait "$child" || status=$?
    child=
  fi
  echo "batch $list_arg finished $(date -u +%FT%TZ) exit $status"
} >> logs/c0batch.log
if (( status != 0 )); then exit "$status"; fi
