#!/usr/bin/env bash
set -euo pipefail

# Run detached on the machine that holds the runs. Gives every harness container (agent and grading, both sides) the same memory limit,
# so one runaway test process cannot take the whole machine. The kernel then ends the largest process inside that
# container only. Added during the main run at 22:14Z Nov 10 after a test process in one run reached 34 GB.
# Usage: nohup setsid bash harness/memguard.sh >/dev/null 2>&1 &     (log: logs/memguard.log)
limit="${MEMGUARD_LIMIT:-8g}"
cd "$(dirname "$0")/.." || exit 1
mkdir -p logs locks
exec 9> locks/memguard.lock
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
  echo "$(date -u +%FT%TZ) memguard started, limit $limit per container" >> logs/memguard.log
  while true; do
    if ! ids=$(docker ps -q --no-trunc --filter name=^c0-); then
      sleep 10
      continue
    fi
    for seen_file in locks/memguard-kills-*; do
      [[ -f "$seen_file" ]] || continue
      if ! grep -Fxq -- "${seen_file#locks/memguard-kills-}" <<< "$ids"; then
        rm -f -- "$seen_file"
      fi
    done
    while IFS= read -r id; do
      [[ -n "$id" ]] || continue
      line=$(docker inspect --format '{{.Name}} {{.HostConfig.Memory}}' "$id" 2>/dev/null) || continue
      read -r name bytes <<< "$line"
      name="${name#/}"
      if [[ "$bytes" == 0 ]]; then
        if docker update --memory "$limit" --memory-swap "$limit" "$id" >/dev/null 2>&1; then
          echo "$(date -u +%FT%TZ) limit $limit set on $name" >> logs/memguard.log
        else
          echo "$(date -u +%FT%TZ) could not set the limit on $name" >> logs/memguard.log
        fi
      fi
      events="/sys/fs/cgroup/system.slice/docker-$id.scope/memory.events"
      [[ -r "$events" ]] || continue
      kills=$(awk '$1=="oom_kill"{print $2}' "$events") || continue
      [[ "$kills" =~ ^[0-9]+$ ]] || continue
      seen_file="locks/memguard-kills-$id"
      seen=0
      if [[ -f "$seen_file" ]]; then read -r seen < "$seen_file" || seen=0; fi
      [[ "$seen" =~ ^[0-9]+$ ]] || seen=0
      if (( 10#$kills > 10#$seen )); then
        echo "$(date -u +%FT%TZ) memory limit reached in $name: $kills processes ended so far" >> logs/memguard.log
        echo "$kills" > "$seen_file"
      fi
    done <<< "$ids"
    sleep 10
  done
) &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then exit "$status"; fi
