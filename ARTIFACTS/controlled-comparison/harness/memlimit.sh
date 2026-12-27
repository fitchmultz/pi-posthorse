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
  squeezed=""
  while true; do
    if ! ids=$(docker ps -q --no-trunc --filter name=^c0-); then
      sleep 10
      continue
    fi
    while IFS= read -r id; do
      [[ -n "$id" ]] || continue
      line=$(docker inspect --format '{{.Name}} {{.HostConfig.Memory}}' "$id" 2>/dev/null) || continue
      read -r name memory <<< "$line"
      name="${name#/}"
      if [[ "$memory" != "$bytes" && "$name" != "$squeezed" ]]; then
        docker update --memory "$limit" --memory-swap "$limit" "$id" >/dev/null 2>&1 || log "could not set $limit on $name"
      fi
    done <<< "$ids"
    squeezed=""
    available=$(awk '$1=="MemAvailable:"{print int($2/1024)}' /proc/meminfo)
    if (( available < low )); then
      peak=$((2 * 1024 * 1024 * 1024))
      while IFS= read -r id; do
        [[ -n "$id" ]] || continue
        usage="/sys/fs/cgroup/system.slice/docker-$id.scope/memory.current"
        [[ -r "$usage" ]] || continue
        read -r current < "$usage" || continue
        if (( current > peak )); then
          peak=$current
          squeezed="$id"
        fi
      done <<< "$ids"
      if [[ -n "$squeezed" ]]; then
        if name=$(docker inspect --format '{{.Name}}' "$squeezed") &&
          docker update --memory 2g --memory-swap 2g "$squeezed" >/dev/null; then
          squeezed="${name#/}"
          log "machine short of memory ($available MB available): $squeezed uses $((peak / 1048576)) MB and gets a 2g limit for one round"
        else
          log "could not set 2g on $squeezed"
          squeezed=""
        fi
      fi
    fi
    sleep 10
  done
) &
child=$!
wait "$child"
child=
