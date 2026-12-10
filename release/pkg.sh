#!/bin/sh
# taskbox's installer: release/pkg.sh APP OUT [--notarize]. One pkg, one Installer approval, holding
#   /Applications/Taskbox.app                               APP as built by app/build.sh (the postinstall gives it to
#                                                           the person at the screen, so it updates itself, and moves
#                                                           it to their ~/Applications if they can't write /Applications)
#   /Library/Application Support/Taskbox/network/softnet    Softnet at the pin in versions.json, root's and setuid, in a
#                                                           folder of root's that the postinstall lets one account open
#   /usr/local/bin/taskbox                                  a link to the engine in the app (the CLI)
# with src/shell/setup/preinstall (the move from taskbox v3) and postinstall (the account record).
# Signing, from the keychain, only if set:
#   IDENTITY   a "Developer ID Application" identity (name or SHA-1): signs Softnet. Else ad hoc.
#   INSTALLER  a "Developer ID Installer" identity: signs the pkg. Else it is left unsigned.
# --notarize sends the signed pkg to Apple with the App Store Connect API key in NOTARY_KEY_FILE, NOTARY_KEY_ID and
# NOTARY_ISSUER, staples the ticket and prints Gatekeeper's verdict. SOFTNET_DIR: a folder holding softnet and its LICENSE,
# instead of the pinned download (tests).
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
# No AppleDouble (._) files for extended attributes in the payload.
COPYFILE_DISABLE=1
export COPYFILE_DISABLE
APP=${1:-} OUT=${2:-} NOTARIZE=${3:-}
[ -d "$APP" ] && [ -n "$OUT" ] || { echo "usage: release/pkg.sh APP OUT [--notarize]"; exit 2; }
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(dirname "$HERE")
VERSION=$(plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist")
case "$VERSION" in *[!0-9A-Za-z.-]* | "") echo "failed: $APP has no version"; exit 1 ;; esac
mkdir -p "$OUT"
OUT=$(CDPATH= cd -- "$OUT" && pwd -P)
PKG="$OUT/Taskbox-v$VERSION.pkg"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/taskbox-pkg.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

# Softnet at its pin, checked by hash, kept in a cache between builds.
if [ -n "${SOFTNET_DIR:-}" ]; then
  SN=$SOFTNET_DIR
else
  url=$(plutil -extract softnet.url raw -o - "$REPO/versions.json")
  want=$(plutil -extract softnet.sha256 raw -o - "$REPO/versions.json")
  cache="${XDG_CACHE_HOME:-$HOME/Library/Caches}/taskbox-build"
  tgz="$cache/softnet-$want.tar.gz"
  mkdir -p "$cache"
  if [ ! -f "$tgz" ] || [ "$(shasum -a 256 "$tgz" | cut -c1-64)" != "$want" ]; then
    echo "downloading Softnet from $url ..."
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$tgz.part" "$url"
    [ "$(shasum -a 256 "$tgz.part" | cut -c1-64)" = "$want" ] || { rm -f "$tgz.part"; echo "failed: the Softnet download doesn't match its pin in versions.json"; exit 1; }
    mv -f "$tgz.part" "$tgz"
  fi
  SN="$WORK/softnet-src"
  mkdir -p "$SN"
  tar -xzf "$tgz" -C "$SN" softnet LICENSE
fi

ROOT="$WORK/root"
SNDIR="$ROOT/Library/Application Support/Taskbox/network"
mkdir -p "$ROOT/Applications" "$SNDIR" "$ROOT/usr/local/bin" "$WORK/scripts"
# ditto without resource forks, extended attributes or ACLs, so nothing but the files reaches the payload.
ditto --norsrc --noextattr --noacl "$APP" "$ROOT/Applications/Taskbox.app"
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
ln -s /Applications/Taskbox.app/Contents/Helpers/taskbox "$ROOT/usr/local/bin/taskbox"
xattr -crs "$ROOT" 2> /dev/null || true
codesign --verify --deep --strict "$ROOT/Applications/Taskbox.app"
for f in preinstall postinstall; do ditto --norsrc --noextattr --noacl "$REPO/src/shell/setup/$f" "$WORK/scripts/$f"; done
chmod 755 "$WORK/scripts/preinstall" "$WORK/scripts/postinstall"

# Not relocatable: Installer must place the app in /Applications, never "update" a copy it finds elsewhere.
pkgbuild --analyze --root "$ROOT" "$WORK/component.plist" > /dev/null
i=0
while plutil -extract "$i" xml1 -o /dev/null "$WORK/component.plist" 2> /dev/null; do
  plutil -replace "$i.BundleIsRelocatable" -bool NO "$WORK/component.plist"
  i=$((i + 1))
done
# A component pkg inside a product archive, which productbuild signs (Developer ID Installer).
pkgbuild --root "$ROOT" --component-plist "$WORK/component.plist" --scripts "$WORK/scripts" --identifier is.seams.taskbox \
  --version "$VERSION" --install-location / --ownership recommended "$WORK/taskbox.pkg" > /dev/null
# pkgbuild stores each file's extended attributes as an AppleDouble (._) entry, and macOS may tag every new
# file with one nobody can remove (com.apple.provenance). So the payload and its BOM are made again from the
# files alone: a cpio archive without metadata, everything root's, and pkgbuild's BOM less the ._ entries.
pkgutil --expand "$WORK/taskbox.pkg" "$WORK/component"
(cd "$ROOT" && tar -c -f - --format cpio --no-mac-metadata --no-xattrs --no-acls --no-fflags --uid 0 --gid 0 .) | gzip -n -9 > "$WORK/component/Payload"
lsbom "$WORK/component/Bom" | grep -v -E '(^|/)\._' > "$WORK/bom.txt"
rm -f "$WORK/component/Bom" "$WORK/taskbox.pkg"
mkbom -i "$WORK/bom.txt" "$WORK/component/Bom"
files=$(lsbom -s "$WORK/component/Bom" | wc -l | tr -d ' ')
sed -i '' -E "s/numberOfFiles=\"[0-9]+\"/numberOfFiles=\"$files\"/" "$WORK/component/PackageInfo"
pkgutil --flatten "$WORK/component" "$WORK/taskbox.pkg"
rm -f "$PKG"
if [ -n "${INSTALLER:-}" ]; then
  productbuild --package "$WORK/taskbox.pkg" --sign "$INSTALLER" --timestamp "$PKG" > /dev/null
else
  productbuild --package "$WORK/taskbox.pkg" "$PKG" > /dev/null
fi

# What Installer will place: Softnet root's and setuid, everything root's, no AppleDouble files.
pkgutil --expand "$PKG" "$WORK/expanded"
bom=$(lsbom "$WORK/expanded/taskbox.pkg/Bom")
printf '%s\n' "$bom" | grep -q -E "^\./Library/Application Support/Taskbox/network/softnet	104755	0/0" || { echo "failed: Softnet isn't root's and setuid in the pkg"; exit 1; }
if printf '%s\n' "$bom" | awk -F'\t' '$3 != "0/0"' | grep -q .; then echo "failed: the pkg places files not owned by root"; exit 1; fi
# No AppleDouble (._) files, Finder or Spotlight leftovers.
stray=$(pkgutil --payload-files "$PKG" | grep -E '(^|/)(\._|\.DS_Store$|__MACOSX|\.Spotlight-V100|\.fseventsd)' || true)
[ -z "$stray" ] || { echo "failed: the payload holds stray metadata:"; printf '%s\n' "$stray"; exit 1; }
echo "built $PKG (v$VERSION)"

if [ "$NOTARIZE" = --notarize ]; then
  [ -n "${INSTALLER:-}" ] && [ -n "${IDENTITY:-}" ] || { echo "failed: --notarize needs IDENTITY and INSTALLER"; exit 1; }
  xcrun notarytool submit "$PKG" --key "$NOTARY_KEY_FILE" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" --wait | tee "$WORK/notary.txt"
  grep -q "status: Accepted" "$WORK/notary.txt" || { echo "failed: Apple didn't accept the pkg for notarization (above); xcrun notarytool log ID says why"; exit 1; }
  xcrun stapler staple "$PKG"
  xcrun stapler validate "$PKG"
  spctl -a -vv -t install "$PKG"
  pkgutil --check-signature "$PKG"
fi
