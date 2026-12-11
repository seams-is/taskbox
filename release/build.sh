#!/bin/sh
# A release's build, the same in the release run and in CI: release/build.sh OUT [--notarize].
# With bun at its pin in versions.json (checked by hash, kept in a cache between builds) it writes
#   OUT/engine               the engine, compiled and unsigned
#   OUT/Taskbox-vX.zip       Taskbox.app (app/build.sh), as Sparkle takes an update: signed, notarized and stapled
#   OUT/Taskbox-vX.pkg       the same app in the installer pkg (release/pkg.sh), for a first install
# and nothing else: the app is built in a temp folder and deleted, so no copy is left to open outside Applications.
# IDENTITY and INSTALLER are as release/pkg.sh takes them; without them the app is signed ad hoc and the pkg is
# unsigned. With IDENTITY, PROFILE (the app's Developer ID provisioning profile) is needed too (app/build.sh). --notarize sends the app, then the pkg, to Apple with the App Store Connect API key in NOTARY_KEY_FILE
# (its .p8), NOTARY_KEY_ID and NOTARY_ISSUER, and staples each ticket.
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
KIND=release BUILD="$APPDIR/build.noindex" BUN=$BUN ENGINE="$OUT/engine" /bin/bash "$REPO/app/build.sh"
APP="$APPDIR/build.noindex/Taskbox.app"
VERSION=$(plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist")
# An ad hoc build's engine runs from anywhere, and reads nothing beside itself.
[ -n "${IDENTITY:-}" ] || (cd / && "$APP/Contents/Helpers/taskbox" help < /dev/null > /dev/null)

zipped() { rm -f "$2" && ditto -c -k --sequesterRsrc --keepParent "$1" "$2"; }
if [ "$NOTARIZE" = --notarize ]; then
  [ -n "${IDENTITY:-}" ] && [ -n "${NOTARY_KEY_FILE:-}" ] && [ -n "${NOTARY_KEY_ID:-}" ] && [ -n "${NOTARY_ISSUER:-}" ] || { echo "failed: --notarize needs IDENTITY, NOTARY_KEY_FILE, NOTARY_KEY_ID and NOTARY_ISSUER"; exit 1; }
  zipped "$APP" "$APPDIR/notarize.zip"
  xcrun notarytool submit "$APPDIR/notarize.zip" --key "$NOTARY_KEY_FILE" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" --wait | tee "$APPDIR/notary.txt"
  grep -q "status: Accepted" "$APPDIR/notary.txt" || { echo "failed: Apple didn't accept the app for notarization (above); xcrun notarytool log ID says why"; exit 1; }
  xcrun stapler staple "$APP"
  spctl --assess --type execute -vv "$APP"
fi
zipped "$APP" "$OUT/Taskbox-v$VERSION.zip"
echo "built $OUT/Taskbox-v$VERSION.zip"
/bin/sh "$HERE/pkg.sh" "$APP" "$OUT" $NOTARIZE
