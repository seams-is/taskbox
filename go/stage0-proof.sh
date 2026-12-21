#!/bin/bash
# go/stage0-proof.sh BIN [--notarize]: stage 0 of the Go port, proved on the binary go/build.sh makes. BIN is signed
# as app/build.sh signs the engine (hardened runtime; with IDENTITY a Developer ID and a secure timestamp, else ad
# hoc), but with no entitlement, as Go needs no JIT; codesign --verify --strict must take it. Then its caller check
# (the Security framework through cgo) runs on each architecture this Mac can run: signed with IDENTITY, taskbox's
# team requirement must pass; ad hoc, it must be refused with errSecCSReqFailed and its own identifier pass.
# The same again in a minimal app around a copy of BIN, for Gatekeeper. --notarize sends BIN and that app to Apple
# (NOTARY_KEY_FILE, NOTARY_KEY_ID and NOTARY_ISSUER, as release/build.sh), staples the app, and needs spctl to accept
# the app and codesign's online check to find BIN's ticket. Signs BIN in place; prints what it proved, one a line.
set -euo pipefail
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
. "$(dirname "$0")/../scripts/lib.sh"
BIN=${1:-} NOTARIZE=${2:-}
[ -f "$BIN" ] || { echo "usage: go/stage0-proof.sh BIN [--notarize]"; exit 2; }
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
TEAM=$(sed -n 's/^const Team = "\([A-Z0-9]\{10\}\)"$/\1/p' "$HERE/internal/security/security.go")
[ -n "$TEAM" ] || fail "go/internal/security/security.go pins no team. Fix it by PR."
proved() { echo "proved: $*"; }

step "checking it is universal"
[ "$(lipo -archs "$BIN")" = "x86_64 arm64" ] || fail "$BIN is $(lipo -archs "$BIN"), not x86_64 and arm64."
proved "universal: $(lipo -archs "$BIN"), $(stat -f %z "$BIN") bytes"

step "signing it"
if [ -n "${IDENTITY:-}" ]; then sign=(--timestamp --sign "$IDENTITY"); else sign=(--sign -); fi
codesign --force --options runtime "${sign[@]}" "$BIN"
codesign --verify --strict --verbose=2 "$BIN"
info=$(codesign --display --verbose=4 "$BIN" 2>&1)
grep -q '^CodeDirectory .*flags=0x[0-9a-f]*([a-z,]*runtime' <<<"$info" || fail "the signature has no hardened runtime: $info"
[ -z "$(codesign --display --entitlements - --xml "$BIN" 2>/dev/null)" ] || fail "the signature carries entitlements; Go needs none."
if [ -n "${IDENTITY:-}" ]; then
  grep -q "^Authority=Developer ID Application: .*($TEAM)\$" <<<"$info" || fail "it isn't signed with team $TEAM's Developer ID: $info"
  grep -q '^Timestamp=' <<<"$info" || fail "the signature has no secure timestamp: $info"
  proved "signed: Developer ID of team $TEAM, hardened runtime, secure timestamp, no entitlements; codesign --verify --strict takes it"
else
  proved "signed: ad hoc, hardened runtime, no entitlements; codesign --verify --strict takes it"
fi

# The requirement the notarized check uses, compiled by csreq first, so a typo fails here and not after Apple.
csreq -r "=notarized" -t > /dev/null

# Each architecture this Mac runs: arm64, and x86_64 under Rosetta where it is installed.
archs=(arm64)
if arch -x86_64 /usr/bin/true 2> /dev/null; then archs+=(x86_64); else echo "::warning::Rosetta isn't installed here, so the x86_64 slice wasn't run."; fi
check_caller() { # BIN ARCH: the caller check run on itself, as the signature says it should go
  if [ -n "${IDENTITY:-}" ]; then
    arch "-$2" "$1" self-test caller team
  else
    local out
    if out=$(arch "-$2" "$1" self-test caller team 2>&1); then fail "an ad hoc build met taskbox's team requirement: $out"; fi
    grep -q 'OSStatus -67050' <<<"$out" || fail "the team requirement was refused, but not as errSecCSReqFailed: $out"
    echo "refused as it should be: $out"
    arch "-$2" "$1" self-test caller "=identifier \"$(codesign --display --verbose=1 "$1" 2>&1 | sed -n 's/^Identifier=//p')\""
  fi
}
for a in "${archs[@]}"; do
  step "running its caller check on $a"
  check_caller "$BIN" "$a"
done
proved "caller check (Security framework through cgo) in the signed binary on ${archs[*]}"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/taskbox-go.XXXXXX")
remove_at_exit "$WORK"
step "making a minimal app around a copy, for Gatekeeper"
app="$WORK/send/TaskboxGo.app"
mkdir -p "$app/Contents/MacOS"
cp "$BIN" "$app/Contents/MacOS/taskbox"
plist="$app/Contents/Info.plist"
plutil -create xml1 "$plist"
for kv in CFBundleExecutable=taskbox CFBundleIdentifier=is.seams.taskbox.go-stage0 CFBundleName=TaskboxGo CFBundlePackageType=APPL CFBundleShortVersionString=0.0.0 CFBundleVersion=0 LSMinimumSystemVersion=26.0; do
  plutil -insert "${kv%%=*}" -string "${kv#*=}" "$plist"
done
codesign --force --options runtime "${sign[@]}" "$app"
codesign --verify --strict --verbose=2 "$app"
for a in "${archs[@]}"; do check_caller "$app/Contents/MacOS/taskbox" "$a"; done
proved "the same in a minimal app around it, signed the same way"
# The notarization check below is not vacuous: it refuses a build Apple hasn't seen. Asked of the app, which is
# stapled later, never of BIN: BIN's online lookup comes once, after Apple has its ticket, so no earlier answer for
# it can stand in for that one.
if codesign --verify --strict --check-notarization -R "=notarized" "$app" 2> /dev/null; then fail "codesign's notarization check took a build that was never notarized."; fi
proved "codesign --check-notarization -R=notarized refuses this build, not yet notarized"

[ "$NOTARIZE" = --notarize ] || exit 0
[ -n "${IDENTITY:-}" ] && [ -n "${NOTARY_KEY_FILE:-}" ] && [ -n "${NOTARY_KEY_ID:-}" ] && [ -n "${NOTARY_ISSUER:-}" ] || fail "--notarize needs IDENTITY, NOTARY_KEY_FILE, NOTARY_KEY_ID and NOTARY_ISSUER."
cp "$BIN" "$WORK/send/taskbox"

step "notarizing" "xcrun notarytool log ID says why Apple refused it."
ditto -c -k --keepParent "$WORK/send" "$WORK/send.zip"
xcrun notarytool submit "$WORK/send.zip" --key "$NOTARY_KEY_FILE" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" --wait | tee "$WORK/notary.txt"
id=$(sed -n 's/^ *id: \([0-9a-f-]\{36\}\)$/\1/p' "$WORK/notary.txt" | head -1)
[ -z "$id" ] || xcrun notarytool log "$id" --key "$NOTARY_KEY_FILE" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" || true
grep -q "status: Accepted" "$WORK/notary.txt" || fail "Apple didn't accept it for notarization (above)."
proved "notarized: Apple accepted the binary and the app around it (submission $id)"

step "stapling the app and asking Gatekeeper"
xcrun stapler staple "$app"
xcrun stapler validate "$app"
gk=$(spctl --assess --type execute -vv "$app" 2>&1) || fail "spctl refused the app: $gk"
echo "$gk"
grep -q "source=Notarized Developer ID" <<<"$gk" || fail "spctl took the app, but not as notarized Developer ID: $gk"
proved "Gatekeeper: spctl accepts the stapled app ($(grep -o 'source=.*' <<<"$gk"))"
# Apple's online record of a new ticket can lag its "Accepted": asked again for up to two minutes.
for i in 1 2 3 4 5 6 7 8 9; do
  codesign --verify --strict --check-notarization -R "=notarized" --verbose=2 "$BIN" && break
  [ "$i" -lt 9 ] || fail "codesign's online check found no ticket for $BIN in two minutes, though Apple accepted it (above)."
  sleep 15
done
proved "codesign --verify --strict --check-notarization -R=notarized takes the bare binary (ticket found online)"
for a in "${archs[@]}"; do check_caller "$app/Contents/MacOS/taskbox" "$a"; done
proved "caller check in the notarized, stapled app on ${archs[*]}"
