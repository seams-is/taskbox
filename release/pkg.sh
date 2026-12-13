#!/bin/bash
# Workshop's installer: release/pkg.sh APP OUT [--notarize]. One pkg, one Installer approval, holding
#   /Applications/Workshop.app                               APP as built by app/build.sh (the postinstall gives it to
#                                                           the person at the screen, so it updates itself, and moves
#                                                           it to their ~/Applications if they can't write /Applications)
#   /Library/Application Support/Workshop/network/softnet    Softnet at the pin in versions.json, root's and setuid, in a
#                                                           folder of root's that the postinstall lets one account open
#   /usr/local/bin/workshop                                  a link to the engine in the app (the CLI)
# with src/shell/setup/preinstall (the move from taskbox v3) and postinstall (the account record).
# Signing, from the keychain, only if set:
#   IDENTITY   a "Developer ID Application" identity (name or SHA-1): signs Softnet. Else ad hoc.
#   INSTALLER  a "Developer ID Installer" identity: signs the pkg. Else it is left unsigned.
# --notarize sends the signed pkg to Apple with the App Store Connect API key in NOTARY_KEY_FILE, NOTARY_KEY_ID and
# NOTARY_ISSUER, staples the ticket and prints Gatekeeper's verdict. SOFTNET_DIR: a folder holding softnet and its LICENSE,
# instead of the pinned download (tests).
set -euo pipefail
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
. "$(dirname "$0")/../scripts/lib.sh"
# No AppleDouble (._) files for extended attributes in the payload.
COPYFILE_DISABLE=1
export COPYFILE_DISABLE
APP=${1:-} OUT=${2:-} NOTARIZE=${3:-}
[ -d "$APP" ] && [ -n "$OUT" ] || { echo "usage: release/pkg.sh APP OUT [--notarize]"; exit 2; }
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(dirname "$HERE")
VERSION=$(plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist")
case "$VERSION" in *[!0-9A-Za-z.-]* | "") fail "$APP has no version (CFBundleShortVersionString): build it with app/build.sh." ;; esac
mkdir -p "$OUT"
OUT=$(CDPATH= cd -- "$OUT" && pwd -P)
PKG="$OUT/Workshop-v$VERSION.pkg"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/workshop-pkg.XXXXXX")
remove_at_exit "$WORK"

# Softnet at its pin (scripts/fetch.sh: checked by hash, kept in the cache).
SN=${SOFTNET_DIR:-$("$REPO/scripts/fetch.sh" softnet)}

step "laying out the pkg's files"

ROOT="$WORK/root"
SNDIR="$ROOT/Library/Application Support/Workshop/network"
mkdir -p "$ROOT/Applications" "$SNDIR" "$ROOT/usr/local/bin" "$WORK/scripts"
# ditto without resource forks, extended attributes or ACLs, so nothing but the files reaches the payload.
ditto --norsrc --noextattr --noacl "$APP" "$ROOT/Applications/Workshop.app"
ditto --norsrc --noextattr --noacl "$SN/softnet" "$SNDIR/softnet"
ditto --norsrc --noextattr --noacl "$SN/LICENSE" "$SNDIR/LICENSE"
if [ -n "${IDENTITY:-}" ]; then
  codesign --force --timestamp --options runtime --sign "$IDENTITY" "$SNDIR/softnet"
else
  codesign --force --options runtime --sign - "$SNDIR/softnet"
fi
# After codesign, which writes a new file and so drops the setuid bit.
chmod 4755 "$SNDIR/softnet"
chmod 644 "$SNDIR/LICENSE"
chmod 700 "$SNDIR"
ln -s /Applications/Workshop.app/Contents/Helpers/workshop "$ROOT/usr/local/bin/workshop"
xattr -crs "$ROOT" 2> /dev/null || true
codesign --verify --deep --strict "$ROOT/Applications/Workshop.app"
for f in preinstall postinstall; do ditto --norsrc --noextattr --noacl "$REPO/src/shell/setup/$f" "$WORK/scripts/$f"; done
chmod 755 "$WORK/scripts/preinstall" "$WORK/scripts/postinstall"

step "building the pkg"
# Not relocatable: Installer must place the app in /Applications, never "update" a copy it finds elsewhere.
pkgbuild --analyze --root "$ROOT" "$WORK/component.plist" > /dev/null
i=0
while plutil -extract "$i" xml1 -o /dev/null "$WORK/component.plist" 2> /dev/null; do
  plutil -replace "$i.BundleIsRelocatable" -bool NO "$WORK/component.plist"
  i=$((i + 1))
done
# A component pkg inside a product archive, which productbuild signs (Developer ID Installer).
pkgbuild --root "$ROOT" --component-plist "$WORK/component.plist" --scripts "$WORK/scripts" --identifier is.seams.workshop \
  --version "$VERSION" --install-location / --ownership recommended "$WORK/workshop.pkg" > /dev/null
# pkgbuild stores each file's extended attributes as an AppleDouble (._) entry, and macOS may tag every new
# file with one nobody can remove (com.apple.provenance). So the payload and its BOM are made again from the
# files alone: a cpio archive without metadata, everything root's, and pkgbuild's BOM less the ._ entries.
pkgutil --expand "$WORK/workshop.pkg" "$WORK/component"
(cd "$ROOT" && tar -c -f - --format cpio --no-mac-metadata --no-xattrs --no-acls --no-fflags --uid 0 --gid 0 .) | gzip -n -9 > "$WORK/component/Payload"
lsbom "$WORK/component/Bom" | grep -v -E '(^|/)\._' > "$WORK/bom.txt"
rm -f "$WORK/component/Bom" "$WORK/workshop.pkg"
mkbom -i "$WORK/bom.txt" "$WORK/component/Bom"
files=$(lsbom -s "$WORK/component/Bom" | wc -l | tr -d ' ')
sed -i '' -E "s/numberOfFiles=\"[0-9]+\"/numberOfFiles=\"$files\"/" "$WORK/component/PackageInfo"
pkgutil --flatten "$WORK/component" "$WORK/workshop.pkg"
rm -f "$PKG"
if [ -n "${INSTALLER:-}" ]; then
  productbuild --package "$WORK/workshop.pkg" --sign "$INSTALLER" --timestamp "$PKG" > /dev/null
else
  productbuild --package "$WORK/workshop.pkg" "$PKG" > /dev/null
fi

step "checking what Installer will place" "This is a bug in release/pkg.sh: report it with the lines above."
# What Installer will place: Softnet root's and setuid, everything root's, no AppleDouble files. Here-strings, not
# pipes into grep -q: with pipefail, grep -q leaving early would fail the pipe it ends.
pkgutil --expand "$PKG" "$WORK/expanded"
bom=$(lsbom "$WORK/expanded/workshop.pkg/Bom")
grep -q -E "^\./Library/Application Support/Workshop/network/softnet	104755	0/0" <<< "$bom" || fail "Softnet isn't root's and setuid in the pkg. This is a bug in release/pkg.sh: report it."
notroot=$(awk -F'\t' '$3 != "0/0"' <<< "$bom")
[ -z "$notroot" ] || fail "the pkg places files not owned by root: $notroot. This is a bug in release/pkg.sh: report it."
# No AppleDouble (._) files, Finder or Spotlight leftovers.
payload=$(pkgutil --payload-files "$PKG")
stray=$(grep -E '(^|/)(\._|\.DS_Store$|__MACOSX|\.Spotlight-V100|\.fseventsd)' <<< "$payload" || true)
[ -z "$stray" ] || fail "the payload holds stray metadata: $stray. This is a bug in release/pkg.sh: report it."
echo "built $PKG (v$VERSION)"

if [ "$NOTARIZE" = --notarize ]; then
  [ -n "${INSTALLER:-}" ] && [ -n "${IDENTITY:-}" ] || fail "--notarize needs IDENTITY and INSTALLER (the release run sets them from release/ci-keychain.sh)."
  step "notarizing the pkg" "xcrun notarytool log ID says why Apple refused it."
  xcrun notarytool submit "$PKG" --key "$NOTARY_KEY_FILE" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" --wait | tee "$WORK/notary.txt"
  grep -q "status: Accepted" "$WORK/notary.txt" || fail "Apple didn't accept the pkg for notarization (above): xcrun notarytool log ID says why."
  step "stapling and checking the pkg"
  xcrun stapler staple "$PKG"
  xcrun stapler validate "$PKG"
  spctl -a -vv -t install "$PKG"
  pkgutil --check-signature "$PKG"
fi
