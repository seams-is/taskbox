#!/bin/bash
# Runs scripts/check.ts (its top says what it checks) with bun at its pin in versions.json: the bun on PATH if it
# is that one, else the one release/build.sh keeps in its cache, fetched and checked by hash the first time.
# Usage: scripts/check.sh [--affected [--base REF]] [--no-tests] [--list] [--on MAC] [FILE...]
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
pin=$(/usr/bin/plutil -extract bun.version raw -o - "$repo/versions.json")
bun=$(command -v bun || true)
if [ -z "$bun" ] || [ "$("$bun" --version)" != "$pin" ]; then
  url=$(/usr/bin/plutil -extract bun.url raw -o - "$repo/versions.json")
  sha=$(/usr/bin/plutil -extract bun.sha256 raw -o - "$repo/versions.json")
  cache="${XDG_CACHE_HOME:-$HOME/Library/Caches}/taskbox-build/bun-$sha"
  bun="$cache/bun-darwin-aarch64/bun"
  if [ ! -x "$bun" ]; then
    echo "check: fetching bun $pin ..." >&2
    mkdir -p "$cache"
    /usr/bin/curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$cache/bun.zip" "$url"
    [ "$(/usr/bin/shasum -a 256 "$cache/bun.zip" | cut -c1-64)" = "$sha" ] || { rm -f "$cache/bun.zip"; echo "check: the bun download doesn't match its pin in versions.json" >&2; exit 1; }
    /usr/bin/ditto -x -k "$cache/bun.zip" "$cache"
    rm -f "$cache/bun.zip"
  fi
fi
# Some tests start bun by name.
PATH="$(dirname "$bun"):$PATH"
export PATH
exec "$bun" "$repo/scripts/check.ts" "$@"
