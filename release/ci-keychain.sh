#!/bin/bash
# The release run's signing keychain: release/ci-keychain.sh KEYCHAIN TEAM. Reads DEVELOPER_ID_P12 (the base64 of a
# .p12 holding the Developer ID Application and Developer ID Installer identities) and DEVELOPER_ID_P12_PASSWORD from
# the environment, imports them into a new keychain only codesign and productbuild may use, and prints
#   IDENTITY=<SHA-1 of Developer ID Application>
#   INSTALLER=<SHA-1 of Developer ID Installer>
# for GITHUB_ENV. Each must be TEAM's, the team the app pins (src/shell/update/app.ts TEAM): a certificate of any other
# team fails here, before anything is built. The runner is thrown away after the run, keychain and all.
set -euo pipefail
PATH=/usr/bin:/bin:/usr/sbin:/sbin
KC=${1:?usage: release/ci-keychain.sh KEYCHAIN TEAM} TEAM=${2:?usage: release/ci-keychain.sh KEYCHAIN TEAM}
: "${DEVELOPER_ID_P12:?the release environment has no DEVELOPER_ID_P12 secret}" "${DEVELOPER_ID_P12_PASSWORD:?the release environment has no DEVELOPER_ID_P12_PASSWORD secret}"
pass=$(openssl rand -hex 24)
p12=$(mktemp "${RUNNER_TEMP:-/tmp}/id.XXXXXX")
trap 'rm -f "$p12"' EXIT
printf '%s' "$DEVELOPER_ID_P12" | base64 -D > "$p12"
security create-keychain -p "$pass" "$KC" >&2
security set-keychain-settings -lut 7200 "$KC" >&2
security unlock-keychain -p "$pass" "$KC" >&2
security import "$p12" -k "$KC" -f pkcs12 -P "$DEVELOPER_ID_P12_PASSWORD" -T /usr/bin/codesign -T /usr/bin/productbuild >&2
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" "$KC" > /dev/null
# The run's keychain first, then the runner's own, so codesign and productbuild find the identities.
security list-keychains -d user -s "$KC" $(security list-keychains -d user | tr -d '"')
pick() { security find-identity -v ${2:+-p "$2"} "$KC" | sed -n "s/^ *[0-9]*) \([0-9A-F]\{40\}\) \"$1: .* ($TEAM)\"\$/\1/p" | head -1; }
app=$(pick "Developer ID Application" codesigning)
installer=$(pick "Developer ID Installer" "")
[ -n "$app" ] || { echo "::error::DEVELOPER_ID_P12 holds no Developer ID Application identity of team $TEAM" >&2; exit 1; }
[ -n "$installer" ] || { echo "::error::DEVELOPER_ID_P12 holds no Developer ID Installer identity of team $TEAM" >&2; exit 1; }
echo "IDENTITY=$app"
echo "INSTALLER=$installer"
