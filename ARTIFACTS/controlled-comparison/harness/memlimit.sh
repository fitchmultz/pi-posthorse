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
bytes=$(numfmt --from=iec "${limit^^}")
cd "$(dirname "$0")/.." || exit 1
mkdir -p logs locks
exec 9> locks/memlimit.lock
flock -n -E 75 9 || { status=$?; if (( status == 75 )); then exit 0; fi; exit "$status"; }
child=
cleanup() {
  trap - EXIT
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
  while true; do
    if ! ids=$(docker ps -q --no-trunc --filter name=^c0-); then
      sleep 10
      continue
    fi
    peak_id=""
    available=$(awk '$1=="MemAvailable:"{print int($2/1024)}' /proc/meminfo)
    if [[ "$available" =~ ^[0-9]+$ ]] && (( 10#$available < low )); then
      peak=$squeeze_bytes
      while IFS= read -r id; do
        [[ -n "$id" ]] || continue
        usage="/sys/fs/cgroup/system.slice/docker-$id.scope/memory.current"
        [[ -r "$usage" ]] || continue
        read -r current < "$usage" || continue
        [[ "$current" =~ ^[0-9]+$ ]] || continue
        if (( 10#$current > peak )); then
          peak=$((10#$current))
          peak_id="$id"
        fi
      done <<< "$ids"
    fi
    if [[ -n "$squeezed_id" && "$squeezed_id" != "$peak_id" ]]; then
      if ! grep -Fxq -- "$squeezed_id" <<< "$ids" ||
        docker update --memory "$limit" --memory-swap "$limit" "$squeezed_id" >/dev/null 2>&1; then
        squeezed_id=""
      else
        log "could not restore $limit on $squeezed_id"
      fi
    fi
    can_squeeze=true
    while IFS= read -r id; do
      [[ -n "$id" && "$id" != "$squeezed_id" ]] || continue
      line=$(docker inspect --format '{{.Name}} {{.HostConfig.Memory}}' "$id" 2>/dev/null) || continue
      read -r name memory <<< "$line"
      if [[ "$memory" != "$bytes" ]] &&
        ! docker update --memory "$limit" --memory-swap "$limit" "$id" >/dev/null 2>&1; then
        log "could not set $limit on ${name#/}"
        if [[ "$memory" == "$squeeze_bytes" ]]; then can_squeeze=false; fi
      fi
    done <<< "$ids"
    if [[ -z "$squeezed_id" && -n "$peak_id" && "$can_squeeze" == true ]]; then
      if name=$(docker inspect --format '{{.Name}}' "$peak_id") &&
        docker update --memory 2g --memory-swap 2g "$peak_id" >/dev/null; then
        squeezed_id="$peak_id"
        log "machine short of memory ($available MB available): ${name#/} uses $((peak / 1048576)) MB and gets a 2g limit for one round"
      else
        log "could not set 2g on $peak_id"
      fi
    fi
    sleep 10
  done
) &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then exit "$status"; fi
