#!/bin/bash
# Builds Taskbox.app in BUILD (default app/build.noindex, which Spotlight doesn't index): the Swift menu-bar app, the bun-compiled engine (the CLI and the background
# process) in Contents/Helpers, and the LaunchAgent that SMAppService registers. With IDENTITY (a Developer ID
# Application SHA-1 from the keychain) it signs with the hardened runtime and a secure timestamp, else ad hoc.
# --notarize then submits it with the keychain profile taskbox-notary and staples the ticket. A dev build without
# IDENTITY is signed with an Apple Development certificate if the keychain has one, else ad hoc (see below).
# KIND=release builds the app as it ships (is.seams.taskbox); KIND=dev, the default without IDENTITY, builds a
# separate app (is.seams.taskbox.dev, its own agent and folders: src/shell/dev.ts), so a dev build never
# registers over the installed app or is found in its place.
# Usage: [IDENTITY=SHA1] [KIND=release|dev] [BUN=path] [BUILD=dir] app/build.sh [--notarize]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
out="${BUILD:-$here/build.noindex}"
app="$out/Taskbox.app"
bun=${BUN:-bun}
version=$(sed -n 's/^export const SHELL_VERSION = "\(.*\)";$/\1/p' "$repo/src/shell/service.ts")
pin=$(sed -n 's|.*bun-v\([0-9.]*\)/bun-darwin-aarch64.zip.*|\1|p' "$repo/versions.json")
[ "$("$bun" --version)" = "$pin" ] || echo "note: bun $("$bun" --version) builds this engine; releases use the pinned bun $pin" >&2

if [ -n "${IDENTITY:-}" ]; then kind=${KIND:-release}; else kind=${KIND:-dev}; fi
case "$kind" in
  release) id=is.seams.taskbox name=Taskbox define=() ;;
  dev) id=is.seams.taskbox.dev name="Taskbox Dev" define=(--define TASKBOX_DEV=true) ;;
  *) echo "KIND is release or dev, not $kind" >&2; exit 2 ;;
esac

rm -rf "$out"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Helpers" "$app/Contents/Library/LaunchAgents"
(cd "$repo" && "$bun" build --compile ${define[@]+"${define[@]}"} src/shell/bin.ts --outfile "$app/Contents/Helpers/taskbox" >/dev/null)
/usr/bin/xcrun swiftc -O -parse-as-library -swift-version 6 -target arm64-apple-macos26.0 \
  -o "$app/Contents/MacOS/Taskbox" "$here"/Sources/*.swift
sed -e "s/VERSION/$version/g" -e "s/<string>is\.seams\.taskbox</<string>$id</" -e "/CFBundle\(Display\)\{0,1\}Name/s/<string>Taskbox</<string>$name</" \
  "$here/Info.plist" > "$app/Contents/Info.plist"
sed -e "s/is\.seams\.taskbox\.agent/$id.agent/" -e "s/<string>is\.seams\.taskbox</<string>$id</" \
  "$here/is.seams.taskbox.agent.plist" > "$app/Contents/Library/LaunchAgents/$id.agent.plist"
# The release keys and the root key the engine pins, and a change of the release keys the root key signed, for the updater to check.
mkdir -p "$app/Contents/Resources/signers"
for f in allowed_signers root_key transition.json transition.json.sig; do
  [ ! -f "$repo/signers/$f" ] || cp "$repo/signers/$f" "$app/Contents/Resources/signers/"
done
# Remove's one admin step, sealed by the app's signature: it takes away what the pkg placed as root.
install -m 755 "$repo/src/shell/setup/uninstall" "$app/Contents/Resources/uninstall"
/usr/bin/xattr -cr "$app"

# A dev build is signed with this Mac's Apple Development certificate when the keychain has one. macOS lets a
# background item start only with the signature it was first registered with, and renews that only for a signer
# with a Team ID: an ad hoc dev build's agent is killed at each start after a rebuild changes its code.
if [ -z "${IDENTITY:-}" ] && [ "$kind" = dev ]; then
  dev_identity=$(/usr/bin/security find-identity -v -p codesigning | sed -n 's/^ *[0-9]*) \([0-9A-F]\{40\}\) "Apple Development: .*/\1/p' | head -1)
  [ -n "$dev_identity" ] || echo "note: no Apple Development certificate in the keychain, so this dev build is signed ad hoc; after a rebuild macOS may stop its background process until Taskbox Dev registers it again" >&2
fi

# Inside out: the engine with its one entitlement, then the app around it.
if [ -n "${IDENTITY:-}" ]; then sign=(--timestamp --sign "$IDENTITY")
elif [ -n "${dev_identity:-}" ]; then sign=(--sign "$dev_identity")
else sign=(--sign -); fi
/usr/bin/codesign --force --options runtime "${sign[@]}" --entitlements "$here/engine.entitlements" "$app/Contents/Helpers/taskbox"
/usr/bin/codesign --force --options runtime "${sign[@]}" "$app"
/usr/bin/codesign --verify --deep --strict "$app"

if [ "${1:-}" = --notarize ]; then
  /usr/bin/ditto -c -k --keepParent "$app" "$out/Taskbox.zip"
  /usr/bin/xcrun notarytool submit "$out/Taskbox.zip" --keychain-profile taskbox-notary --wait | tee "$out/notary.txt"
  grep -q "status: Accepted" "$out/notary.txt" || { echo "notarization wasn't accepted: see above" >&2; exit 1; }
  /usr/bin/xcrun stapler staple "$app"
  rm "$out/Taskbox.zip" "$out/notary.txt"
fi
echo "built $app ($version, $kind: $id)"
