#!/bin/bash
# Runs scripts/check.ts (its top says what it checks) with bun at its pin in versions.json: the bun on PATH if it
# is that one, else the one scripts/fetch.sh keeps in its cache, fetched and checked by hash the first time.
# Usage: scripts/check.sh [--affected [--base REF]] [--no-tests] [--list] [--on MAC] [FILE...]
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
pin=$(/usr/bin/plutil -extract bun.version raw -o - "$repo/versions.json")
bun=$(command -v bun || echo none)
if [ "$bun" = none ] || [ "$("$bun" --version)" != "$pin" ]; then
  bun="$("$repo/scripts/fetch.sh" bun)/bun-darwin-aarch64/bun"
fi
# Some tests start bun by name.
PATH="$(dirname "$bun"):$PATH"
export PATH
exec "$bun" "$repo/scripts/check.ts" "$@"
