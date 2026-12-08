#!/bin/sh
# A release's build, the same in the release run and on the signing Mac: release/build.sh OUT [--notarize].
# With bun at its pin in versions.json (checked by hash, kept in a cache between builds) it writes
#   OUT/engine               the engine, compiled and unsigned: the bytes the signer compares with the release run's
#   OUT/Taskbox-vX.pkg       Taskbox.app (app/build.sh) in the installer pkg (release/pkg.sh)
# and nothing else: the app is built in a temp folder and deleted, so no copy is left to open outside Applications.
# IDENTITY, INSTALLER and --notarize are as release/pkg.sh takes them; without them the app is signed ad hoc and
# the pkg is unsigned.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
OUT=${1:-} NOTARIZE=${2:-}
[ -n "$OUT" ] || { echo "usage: release/build.sh OUT [--notarize]"; exit 2; }
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(dirname "$HERE")
mkdir -p "$OUT"
OUT=$(CDPATH= cd -- "$OUT" && pwd -P)

url=$(plutil -extract bun.url raw -o - "$REPO/versions.json")
want=$(plutil -extract bun.sha256 raw -o - "$REPO/versions.json")
cache="${XDG_CACHE_HOME:-$HOME/Library/Caches}/taskbox-build/bun-$want"
BUN="$cache/bun-darwin-aarch64/bun"
if [ ! -x "$BUN" ]; then
  echo "downloading bun from $url ..."
  mkdir -p "$cache"
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$cache/bun.zip" "$url"
  [ "$(shasum -a 256 "$cache/bun.zip" | cut -c1-64)" = "$want" ] || { rm -f "$cache/bun.zip"; echo "failed: the bun download doesn't match its pin in versions.json"; exit 1; }
  ditto -x -k "$cache/bun.zip" "$cache"
  rm -f "$cache/bun.zip"
fi

rm -f "$OUT/engine"
(cd "$REPO" && "$BUN" build --compile src/shell/bin.ts --outfile "$OUT/engine" > /dev/null)
echo "engine $(shasum -a 256 "$OUT/engine" | cut -c1-64)"
APPDIR=$(mktemp -d "${TMPDIR:-/tmp}/taskbox-app.XXXXXX")
trap 'rm -rf "$APPDIR"' EXIT
KIND=release BUILD="$APPDIR/build.noindex" BUN=$BUN /bin/bash "$REPO/app/build.sh"
# An ad hoc build's engine runs from anywhere, and reads nothing beside itself.
[ -n "${IDENTITY:-}" ] || (cd / && "$APPDIR/build.noindex/Taskbox.app/Contents/Helpers/taskbox" help < /dev/null > /dev/null)
/bin/sh "$HERE/pkg.sh" "$APPDIR/build.noindex/Taskbox.app" "$OUT" $NOTARIZE
