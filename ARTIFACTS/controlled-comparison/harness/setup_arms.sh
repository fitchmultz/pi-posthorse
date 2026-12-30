#!/usr/bin/env bash
set -euo pipefail

# Usage: setup_arms.sh POSTHORSE_VERSION
# Creates the two Pi config directories. Arm A is official Pi alone. Arm B adds one package: Posthorse.
# Both use Pi's default compaction settings, written out so the run records them.
root="$(cd "$(dirname "$0")/.." && pwd)"
version="${1:?usage: setup_arms.sh POSTHORSE_VERSION}"
pi="$root/pi-official/node_modules/.bin/pi"
mkdir -p "$root/agents"
staging=$(mktemp -d "$root/agents/.setup.XXXXXXXX")
child=
staging_complete=0
committed=0
cleanup() {
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  local restore_failed=0
  if (( ! committed )); then
    for arm in A B; do
      if [[ -e "$staging/backup-$arm" ]]; then
        if [[ -e "$root/agents/$arm" ]] && ! rm -rf -- "$root/agents/$arm"; then
          restore_failed=1
          continue
        fi
        if ! mv -- "$staging/backup-$arm" "$root/agents/$arm"; then
          restore_failed=1
        fi
      elif (( staging_complete )) && [[ ! -e "$staging/$arm" && -e "$root/agents/$arm" ]]; then
        if ! rm -rf -- "$root/agents/$arm"; then
          restore_failed=1
        fi
      fi
    done
  fi
  if (( restore_failed )); then
    echo "setup_arms.sh: rollback failed; backup preserved in $staging" >&2
    return
  fi
  rm -rf -- "$staging"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
set -m

for arm in A B; do
  mkdir "$staging/$arm"
  printf '%s\n' '{ "compaction": { "enabled": true, "reserveTokens": 16384, "keepRecentTokens": 20000 } }' > "$staging/$arm/settings.json"
done
(
  export PI_CODING_AGENT_DIR="$staging/B" PI_SKIP_VERSION_CHECK=1
  "$pi" install "npm:pi-posthorse@$version"
  "$pi" list
) &
child=$!
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then exit "$status"; fi

staging_complete=1
for arm in A B; do
  if [[ -e "$root/agents/$arm" ]]; then
    mv -- "$root/agents/$arm" "$staging/backup-$arm"
  fi
  mv -- "$staging/$arm" "$root/agents/$arm"
done
committed=1
