#!/bin/bash
# Builds Taskbox.app in BUILD (default app/build.noindex, which Spotlight doesn't index): the Swift menu-bar app, the bun-compiled engine (the CLI and the background
# process) and taskbox-host (the helper host jobs run through, app/Host) in Contents/Helpers, Sparkle (pinned in
# versions.json) in Contents/Frameworks, and the LaunchAgent and the helper's LaunchDaemon that SMAppService registers. With IDENTITY (a Developer ID Application identity in the keychain) it signs with the hardened runtime and a
# secure timestamp, else ad hoc. A dev build without IDENTITY is signed with an Apple Development certificate if the
# keychain has one, else ad hoc (see below). Notarizing is release/build.sh's.
# KIND=release builds the app as it ships (is.seams.taskbox, updated by Sparkle); KIND=dev, the default without IDENTITY,
# builds a separate app (is.seams.taskbox.dev, its own agent and folders: src/shell/dev.ts) with no update feed, so a dev
# build never registers over the installed app, is found in its place, or updates itself to a release.
# A signed release also needs PROFILE, its Developer ID provisioning profile (below).
# Usage: [IDENTITY=SHA1 [PROFILE=file]] [KIND=release|dev] [BUN=path] [BUILD=dir] [ENGINE=file] app/build.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
out="${BUILD:-$here/build.noindex}"
app="$out/Taskbox.app"
bun=${BUN:-bun}
version=$(sed -n 's/^export const SHELL_VERSION = "\(.*\)";$/\1/p' "$repo/src/shell/service.ts")
pin=$(/usr/bin/plutil -extract bun.version raw -o - "$repo/versions.json")
[ "$("$bun" --version)" = "$pin" ] || echo "note: bun $("$bun" --version) builds this engine; releases use the pinned bun $pin" >&2
# Sparkle compares CFBundleVersion and reads nothing after a "-", so it is numeric: X.Y.Z.N for X.Y.Z-rc.N, and
# X.Y.Z.10000 for the release X.Y.Z, after every one of its candidates.
bundle_version=$(printf '%s\n' "$version" | sed -E -e 's/^([0-9]+\.[0-9]+\.[0-9]+)-rc\.([0-9]+)$/\1.\2/' -e 's/^([0-9]+\.[0-9]+\.[0-9]+)$/\1.10000/')
[[ "$bundle_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "SHELL_VERSION $version isn't X.Y.Z or X.Y.Z-rc.N" >&2; exit 2; }

# Sparkle at its pin in versions.json, checked by hash, kept in a cache between builds.
sparkle=$("$repo/scripts/fetch.sh" sparkle) # Sparkle.framework and bin/, checked by SHA-256

if [ -n "${IDENTITY:-}" ]; then kind=${KIND:-release}; else kind=${KIND:-dev}; fi
case "$kind" in
  release) id=is.seams.taskbox name=Taskbox define=() ;;
  dev) id=is.seams.taskbox.dev name="Taskbox Dev" define=(--define TASKBOX_DEV=true) ;;
  *) echo "KIND is release or dev, not $kind" >&2; exit 2 ;;
esac
# Before anything is built: a signed release needs its provisioning profile (below).
if [ -n "${IDENTITY:-}" ] && [ "$kind" = release ] && [ ! -f "${PROFILE:-}" ]; then
  echo "failed: a signed release needs its Developer ID provisioning profile with Keychain Sharing, in PROFILE. The release run takes it from the DEVELOPER_ID_PROFILE secret: add it with release/setup-github.sh" >&2
  exit 1
fi

rm -rf "$out"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Helpers" "$app/Contents/Library/LaunchAgents" "$app/Contents/Library/LaunchDaemons" "$app/Contents/Frameworks"
# ENGINE: one already compiled from this tree for a release (release/build.sh's), used as it is.
if [ -n "${ENGINE:-}" ] && [ "$kind" = release ]; then cp "$ENGINE" "$app/Contents/Helpers/taskbox"
else (cd "$repo" && "$bun" build --compile ${define[@]+"${define[@]}"} src/shell/bin.ts --outfile "$app/Contents/Helpers/taskbox" >/dev/null); fi
# The engine's own fixed Mach-O UUID in place of stock bun's, before it is signed (scripts/engine-uuid.ts): macOS's
# Local Network privacy and firewall decisions for it are then its own, kept across updates.
"$bun" "$repo/scripts/engine-uuid.ts" "$app/Contents/Helpers/taskbox"
# Sparkle without its XPC services: taskbox isn't sandboxed, and they are only for sandboxed apps.
/usr/bin/ditto "$sparkle/Sparkle.framework" "$app/Contents/Frameworks/Sparkle.framework"
rm -rf "$app/Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices" "$app/Contents/Frameworks/Sparkle.framework/XPCServices"
# Copy.swift, the copy table's words for the app, isn't committed: it is made from src/copy here (scripts/copy.ts).
(cd "$repo" && "$bun" scripts/copy.ts --swift >/dev/null)
# An unsigned build's Swift binary is kept by the hash of all it is built from (swiftc and the SDK, the flags,
# Sparkle and each source), so a build with nothing changed there doesn't compile again; unused for a week, it goes.
# A signed build always compiles.
swift_flags=(-O -parse-as-library -swift-version 6 -target arm64-apple-macos26.0 -F "$sparkle" -framework Sparkle -Xlinker -rpath -Xlinker @executable_path/../Frameworks)
compile() { /usr/bin/xcrun swiftc "${swift_flags[@]}" -o "$1" "$here"/Sources/*.swift; }
if [ -n "${IDENTITY:-}" ]; then
  compile "$app/Contents/MacOS/Taskbox"
else
  builds="${XDG_CACHE_HOME:-$HOME/Library/Caches}/taskbox-build"
  key=$({ /usr/bin/xcrun swiftc --version 2>&1; /usr/bin/xcrun --show-sdk-version; printf '%s\n' "${swift_flags[@]}"
    for f in "$here"/Sources/*.swift; do echo "${f##*/} $(/usr/bin/shasum -a 256 < "$f")"; done; } | /usr/bin/shasum -a 256 | cut -c1-64)
  kept="$builds/app-$key"
  if [ ! -x "$kept/Taskbox" ]; then
    rm -rf "$kept.part.$$" && mkdir -p "$kept.part.$$"
    compile "$kept.part.$$/Taskbox"
    rm -rf "$kept" && mv "$kept.part.$$" "$kept"
  fi
  touch "$kept"
  find "$builds" -maxdepth 1 -name 'app-*' -mtime +7 -exec rm -rf {} +
  cp "$kept/Taskbox" "$app/Contents/MacOS/Taskbox"
fi
# The helper, always compiled: small, and root's, so never taken from a cache. It knows its own version, so an older
# signed copy can't be swapped in (app/Host/main.swift), and a dev build's its own label and socket.
host_flags=(-O -swift-version 6 -target arm64-apple-macos26.0)
[ "$kind" = dev ] && host_flags+=(-D TASKBOX_DEV)
mkdir -p "$out/host"
printf 'let helperVersion = "%s"\n' "$bundle_version" > "$out/host/Version.swift"
cp "$here/Host/main.swift" "$out/host/main.swift"
/usr/bin/xcrun swiftc "${host_flags[@]}" -o "$app/Contents/Helpers/taskbox-host" "$out/host/main.swift" "$out/host/Version.swift"
rm -rf "$out/host"
sed -e "s/<string>VERSION</<string>$version</" -e "/CFBundleVersion/s/<string>$version</<string>$bundle_version</" -e "s/<string>is\.seams\.taskbox</<string>$id</" -e "/CFBundle\(Display\)\{0,1\}Name/s/<string>Taskbox</<string>$name</" \
  "$here/Info.plist" > "$app/Contents/Info.plist"
# A dev build has no feed: Updates.swift starts Sparkle only in an app that names one.
[ "$kind" = release ] || /usr/bin/plutil -remove SUFeedURL "$app/Contents/Info.plist"
sed -e "s/is\.seams\.taskbox\.agent/$id.agent/" -e "s/<string>is\.seams\.taskbox</<string>$id</" \
  "$here/is.seams.taskbox.agent.plist" > "$app/Contents/Library/LaunchAgents/$id.agent.plist"
/usr/bin/xattr -cr "$app"

# A dev build is signed with this Mac's Apple Development certificate when the keychain has one. macOS lets a
# background item start only with the signature it was first registered with, and renews that only for a signer
# with a Team ID: an ad hoc dev build's agent is killed at each start after a rebuild changes its code.
if [ -z "${IDENTITY:-}" ] && [ "$kind" = dev ]; then
  dev_identity=$(/usr/bin/security find-identity -v -p codesigning | sed -n 's/^ *[0-9]*) \([0-9A-F]\{40\}\) "Apple Development: .*/\1/p' | head -1)
  [ -n "$dev_identity" ] || echo "note: no Apple Development certificate in the keychain, so this dev build is signed ad hoc; after a rebuild macOS may stop its background process until Taskbox Dev registers it again" >&2
fi

# A signed release claims its own keychain access group, for the person key (PersonKey.swift), which only its
# Developer ID provisioning profile (Keychain Sharing) allows: macOS won't open an app that claims it without one,
# so without PROFILE the build stops here rather than make an app that can't open. Dev and ad hoc builds claim
# nothing, and their app uses the stand-in key.
app_ents=()
if [ -n "${IDENTITY:-}" ] && [ "$kind" = release ]; then
  team=$(sed -n 's/^export const TEAM = "\([A-Z0-9]\{10\}\)";$/\1/p' "$repo/src/shell/update/app.ts")
  /usr/bin/security cms -D -i "$PROFILE" > "$out/profile.plist" || { echo "failed: PROFILE isn't a provisioning profile macOS can read" >&2; exit 1; }
  got=$(/usr/libexec/PlistBuddy -c "Print :Entitlements:com.apple.application-identifier" "$out/profile.plist")
  [ "$got" = "$team.$id" ] || [ "$got" = "$team.*" ] || { echo "failed: the profile in PROFILE is for $got, not $team.$id: make a Developer ID profile for $id under team $team" >&2; exit 1; }
  rm -f "$out/profile.plist"
  cp "$PROFILE" "$app/Contents/embedded.provisionprofile"
  sed -e "s/TEAMID/$team/g" -e "s/BUNDLEID/$id/g" "$here/Taskbox.entitlements" > "$out/Taskbox.entitlements"
  app_ents=(--entitlements "$out/Taskbox.entitlements")
fi

# Inside out, never --deep: Sparkle's helpers and the framework, the engine with its one entitlement, then the app
# around them (Sparkle's sandboxing guide). The hardened runtime's library validation takes only a framework signed by
# the app's own team, so an ad hoc build's app runs without it.
if [ -n "${IDENTITY:-}" ]; then sign=(--timestamp --sign "$IDENTITY")
elif [ -n "${dev_identity:-}" ]; then sign=(--sign "$dev_identity")
else sign=(--sign -); fi
fw="$app/Contents/Frameworks/Sparkle.framework/Versions/B"
for f in "$fw/Autoupdate" "$fw/Updater.app" "$app/Contents/Frameworks/Sparkle.framework"; do
  /usr/bin/codesign --force --options runtime "${sign[@]}" "$f"
done
/usr/bin/codesign --force --options runtime "${sign[@]}" --entitlements "$here/engine.entitlements" "$app/Contents/Helpers/taskbox"
# The helper's identifier stays the same in every release: macOS lets only code with the registered helper's
# designated requirement (this identifier and the team) start as it.
/usr/bin/codesign --force --options runtime "${sign[@]}" --identifier "$id.host" "$app/Contents/Helpers/taskbox-host"
# Its plist, with the spawn constraint launchd checks before it starts the helper as root: this identifier and the
# signing team, so no other code put at the helper's path runs as root. An ad hoc build has no team, so its
# constraint names the helper's own code directory hash instead.
host_plist="$app/Contents/Library/LaunchDaemons/$id.host.plist"
sed -e "s/is\.seams\.taskbox\.host/$id.host/g" -e "s/<string>is\.seams\.taskbox</<string>$id</" "$here/is.seams.taskbox.host.plist" > "$host_plist"
host_sig=$(/usr/bin/codesign -dvvv "$app/Contents/Helpers/taskbox-host" 2>&1)
host_team=$(printf '%s\n' "$host_sig" | sed -n 's/^TeamIdentifier=\([A-Z0-9]\{10\}\)$/\1/p')
/usr/bin/plutil -insert SpawnConstraint -dictionary "$host_plist"
/usr/bin/plutil -insert SpawnConstraint.signing-identifier -string "$id.host" "$host_plist"
if [ -n "$host_team" ]; then
  /usr/bin/plutil -insert SpawnConstraint.team-identifier -string "$host_team" "$host_plist"
else
  host_cdhash=$(printf '%s\n' "$host_sig" | sed -n 's/^CDHash=\([0-9a-f]\{40\}\)$/\1/p')
  [ -n "$host_cdhash" ] || { echo "failed: codesign gave no CDHash for taskbox-host" >&2; exit 1; }
  /usr/bin/plutil -insert SpawnConstraint.cdhash -data "$(printf '%s' "$host_cdhash" | /usr/bin/xxd -r -p | /usr/bin/base64)" "$host_plist"
fi
if [ "${sign[*]}" = "--sign -" ]; then /usr/bin/codesign --force "${sign[@]}" "$app"
else /usr/bin/codesign --force --options runtime "${sign[@]}" ${app_ents[@]+"${app_ents[@]}"} "$app"; fi
/usr/bin/codesign --verify --deep --strict "$app"
echo "built $app ($version, $kind: $id)"
