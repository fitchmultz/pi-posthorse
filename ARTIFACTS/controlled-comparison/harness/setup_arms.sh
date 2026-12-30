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
moved_arms=()
cleanup() {
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  if (( ${#moved_arms[@]} > 0 )); then
    for arm in "${moved_arms[@]}"; do
      rm -rf -- "$root/agents/$arm"
      if [[ -e "$staging/backup-$arm" ]]; then
        mv -- "$staging/backup-$arm" "$root/agents/$arm" 2>/dev/null || true
      fi
    done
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

for arm in A B; do
  if [[ -e "$root/agents/$arm" ]]; then
    mv -- "$root/agents/$arm" "$staging/backup-$arm"
  fi
  moved_arms+=("$arm")
  mv -- "$staging/$arm" "$root/agents/$arm"
done
moved_arms=()
