#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || $1 != macos ]]; then
  echo 'Usage: scripts/ci-mac.sh macos' >&2
  exit 2
fi

export CHROMIUM_BIN="${CHROMIUM_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
if ! command -v "$CHROMIUM_BIN" >/dev/null; then
  printf 'Chrome is not executable: %s (set CHROMIUM_BIN to override)\n' "$CHROMIUM_BIN" >&2
  exit 1
fi

missing=()
command -v fd >/dev/null || missing+=(fd)
command -v rg >/dev/null || missing+=(ripgrep)
if (( ${#missing[@]} > 0 )); then
  brew install "${missing[@]}"
fi

npm ci --ignore-scripts --no-audit
PI_ROAM_BROWSER_TESTS=1 npm run check:runtime
