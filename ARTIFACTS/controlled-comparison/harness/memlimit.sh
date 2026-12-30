#!/usr/bin/env bash
set -euo pipefail

# Run detached on the machine that holds the runs, beside memguard.sh (which logs every process the kernel ends at a limit).
# Usage: nohup setsid bash harness/memlimit.sh >/dev/null 2>&1 &     (log: logs/memguard.log)
#
# Keeps every harness container (agent and grading, every side) at MEMLIMIT (default 4g), also the containers
# that c0.py starts with 8g. Added 01:32Z Nov 11: with 38 sessions side by side, four jinja runs of the terra
# batch each had a test process growing towards 8 GB at the same moment and the machine had 0.2 GB left.
# When the machine still runs short (less than MEMLOW_MB available), the container that uses the most memory
# gets a 2g limit for one round, which makes the kernel end its largest process.
limit="${MEMLIMIT:-4g}"; low="${MEMLOW_MB:-2000}"
if [[ ! "$low" =~ ^[0-9]+$ ]]; then
  echo "memlimit.sh: MEMLOW_MB must be a non-negative integer, got: $low" >&2
  exit 2
fi
parse_memory_limit() {
  local raw="$1" norm num unit mult
  norm=$(printf '%s' "$raw" | tr '[:lower:]' '[:upper:]')
  if [[ "$norm" =~ ^([0-9]+([.][0-9]+)?)(B|K|KB|KIB|M|MB|MIB|G|GB|GIB|T|TB|TIB)?$ ]]; then
    num="${BASH_REMATCH[1]}"
    unit="${BASH_REMATCH[3]:-B}"
    case "$unit" in
      B) mult=1 ;;
      K|KB|KIB) mult=1024 ;;
      M|MB|MIB) mult=$((1024 * 1024)) ;;
      G|GB|GIB) mult=$((1024 * 1024 * 1024)) ;;
      T|TB|TIB) mult=$((1024 * 1024 * 1024 * 1024)) ;;
    esac
    awk -v n="$num" -v m="$mult" 'BEGIN { printf "%.0f\n", n * m }'
  else
    echo "memlimit.sh: invalid MEMLIMIT: $raw" >&2
    return 2
  fi
}
normalize_docker_limit() {
  local raw="$1" norm num unit
  norm=$(printf '%s' "$raw" | tr '[:lower:]' '[:upper:]')
  if [[ "$norm" =~ ^([0-9]+)(B|K|KB|KIB|M|MB|MIB|G|GB|GIB)?$ ]]; then
    num="${BASH_REMATCH[1]}"
    unit="${BASH_REMATCH[2]:-B}"
    case "$unit" in
      B) printf '%sb\n' "$num" ;;
      K|KB|KIB) printf '%sk\n' "$num" ;;
      M|MB|MIB) printf '%sm\n' "$num" ;;
      G|GB|GIB) printf '%sg\n' "$num" ;;
    esac
  else
    printf '%s\n' "$bytes"
  fi
}
bytes=$(parse_memory_limit "$limit")
if [[ ! "$bytes" =~ ^[0-9]+$ ]] || (( 10#$bytes < 1 )); then
  echo "memlimit.sh: MEMLIMIT must be positive, got: $limit" >&2
  exit 2
fi
docker_limit=$(normalize_docker_limit "$limit")
cd "$(dirname "$0")/.." || exit 1
mkdir -p logs locks
exec 9> locks/memlimit.lock
flock -n -E 75 9 || { status=$?; if (( status == 75 )); then exit 0; fi; exit "$status"; }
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

(
  log() { echo "$(date -u +%FT%TZ) $*" >> logs/memguard.log; }
  log "memlimit started, $limit per container, squeeze below $low MB available"
  squeezed_id=""
  squeeze_bytes=$((2 * 1024 * 1024 * 1024))
  meminfo="${MEMLIMIT_MEMINFO:-/proc/meminfo}"
  cgroup_root="${MEMLIMIT_CGROUP_ROOT:-/sys/fs/cgroup/system.slice}"
  interval="${MEMLIMIT_INTERVAL:-10}"
  while true; do
    if ! ids=$(docker ps -q --no-trunc --filter name=^c0-); then
      sleep "$interval"
      continue
    fi
    prev_squeezed_id=""
    if [[ -n "$squeezed_id" ]]; then
      prev_squeezed_id="$squeezed_id"
      if ! grep -Fxq -- "$squeezed_id" <<< "$ids" ||
        docker update --memory "$docker_limit" --memory-swap "$docker_limit" "$squeezed_id" >/dev/null 2>&1; then
        squeezed_id=""
      else
        log "could not restore $limit on $squeezed_id"
      fi
    fi
    peak_id=""
    available=$(awk '$1=="MemAvailable:"{print int($2/1024)}' "$meminfo")
    if (( 10#$bytes > squeeze_bytes )) && [[ "$available" =~ ^[0-9]+$ ]] && (( 10#$available < 10#$low )); then
      peak=$squeeze_bytes
      while IFS= read -r id; do
        [[ -n "$id" && "$id" != "$prev_squeezed_id" ]] || continue
        usage="$cgroup_root/docker-$id.scope/memory.current"
        [[ -r "$usage" ]] || continue
        read -r current < "$usage" || continue
        [[ "$current" =~ ^[0-9]+$ ]] || continue
        if (( 10#$current > peak )); then
          peak=$((10#$current))
          peak_id="$id"
        fi
      done <<< "$ids"
    fi
    can_squeeze=true
    while IFS= read -r id; do
      [[ -n "$id" && "$id" != "$squeezed_id" ]] || continue
      line=$(docker inspect --format '{{.Name}} {{.HostConfig.Memory}}' "$id" 2>/dev/null) || continue
      read -r name memory <<< "$line"
      if [[ "$memory" != "$bytes" ]] &&
        ! docker update --memory "$docker_limit" --memory-swap "$docker_limit" "$id" >/dev/null 2>&1; then
        log "could not set $limit on ${name#/}"
        if [[ "$memory" == "$squeeze_bytes" ]]; then can_squeeze=false; fi
      fi
    done <<< "$ids"
    if (( 10#$bytes > squeeze_bytes )) && [[ -z "$squeezed_id" && -n "$peak_id" && "$can_squeeze" == true ]]; then
      if name=$(docker inspect --format '{{.Name}}' "$peak_id") &&
        docker update --memory 2g --memory-swap 2g "$peak_id" >/dev/null; then
        squeezed_id="$peak_id"
        log "machine short of memory ($available MB available): ${name#/} uses $((peak / 1048576)) MB and gets a 2g limit for one round"
      else
        log "could not set 2g on $peak_id"
      fi
    fi
    sleep "$interval"
  done
) &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then exit "$status"; fi
