#!/bin/bash
# Spikes 2, 6, 7: the steps that need the owner (credentials, an admin approval, or a person at the screen).
#   notarize OUT PROFILE  notarize and staple OUT/TaskboxSpike.pkg (built by build.sh, signed with a
#                         Developer ID Installer identity), then Gatekeeper-check it as a quarantined download
#   verify OUT            after installing the pkg by double-click (one Installer approval): check what it placed,
#                         run the setuid stand-in, and have the installed app replace itself with OUT2's v2
#   remove                print the admin command that removes everything the pkg placed
set -uo pipefail
pkg_app=/Applications/TaskboxSpike.app; sn="/Library/Application Support/TaskboxSpike/softnet"
case "${1:-}" in
notarize)
  out=${2:?out}; prof=${3:?keychain profile}
  /usr/sbin/pkgutil --check-signature "$out/TaskboxSpike.pkg" || exit 1
  /usr/bin/xcrun notarytool submit "$out/TaskboxSpike.pkg" --keychain-profile "$prof" --wait || exit 1
  /usr/bin/xcrun stapler staple "$out/TaskboxSpike.pkg" && /usr/bin/xcrun stapler validate "$out/TaskboxSpike.pkg"
  q=$(mktemp -d)/TaskboxSpike.pkg; cp "$out/TaskboxSpike.pkg" "$q"
  /usr/bin/xattr -w com.apple.quarantine "0081;$(printf %x "$(date +%s)");Safari;" "$q"
  /usr/sbin/spctl -a -vvv -t install "$q"; rm -rf "$(dirname "$q")" ;;
verify)
  out=${2:?out of a second build.sh run with VERSION 2.0}
  ls -ld "$pkg_app" "$(dirname "$sn")" "$sn" /usr/local/bin/taskbox-spike
  [ "$(stat -f %Su "$pkg_app")" = "$(id -un)" ] && echo "PASS app owned by $(id -un)" || echo "FAIL app not owned by you"
  "$sn" && echo "PASS setuid stand-in runs as root" || echo "FAIL setuid"
  /usr/local/bin/taskbox-spike && echo "PASS /usr/local/bin link runs the engine"
  /usr/sbin/spctl -a -vv -t exec "$pkg_app"
  log=$(mktemp); /usr/bin/open -W "$pkg_app" --args replace "$out/root/Applications/TaskboxSpike.app" --log="$log"; cat "$log"
  /usr/bin/open -W "$pkg_app" --args version --log="$log"; head -1 "$log"
  echo "Cross-team check: Terminal should now be refused by App Management unless it has that permission:"
  touch "$pkg_app/Contents/probe" 2>&1 && { echo "Terminal could write into the app"; rm "$pkg_app/Contents/probe"; } ;;
remove)
  echo "sudo rm -rf $pkg_app /Applications/.TaskboxSpike.prev.app '$(dirname "$sn")' /usr/local/bin/taskbox-spike && sudo pkgutil --forget is.seams.taskbox.spike.pkg" ;;
*) sed -n '2,8p' "$0"; exit 2 ;;
esac
