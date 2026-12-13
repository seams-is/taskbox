#!/bin/sh
# Approvals on a Mac with no Touch ID: release/selftest-person.sh [IMAGE], from a checkout, on a Mac with Tart.
# In a fresh macOS VM (it has no Touch ID), Workshop.app's own PersonKey.swift makes the approval key, then signs
# a yes: macOS asks for the login password, which this types into the dialog as a person would (the image's
# known password, PASSWORD, admin by default), through ssh and System Events, which the image allows. The
# signature is then checked by a real agent (selftest-person.ts), which also refuses its own socket's bare
# word. Cancelling the dialog must sign nothing. The VM is always deleted. Prints "selftest person: passed".
# IMAGE defaults to the macOS image versions.json pins, the one jobs run.
set -u
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(dirname "$HERE")
IMAGE=${1:-$(/usr/bin/plutil -extract images.macos.image raw -o - "$REPO/versions.json")}
NAME=${NAME:-workshop-person-$(/bin/date +%s)-$$}
PASSWORD=${PASSWORD:-admin}
TART=${TART:-$(command -v tart || echo "$HOME/.tart/bin/tart.app/Contents/MacOS/tart")}
WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/workshop-person.XXXXXX")
fail() { echo "failed: $*"; echo "selftest person: failed"; exit 1; }
cleanup() {
  "$TART" stop "$NAME" --timeout 20 > /dev/null 2>&1
  "$TART" delete "$NAME" > /dev/null 2>&1
  /bin/rm -rf "$WORK"
}
trap cleanup EXIT INT TERM HUP
[ -x "$TART" ] || fail "Tart isn't at $TART: set TART"

echo "building the probe from app/Sources ..."
/bin/cp "$HERE/person-probe.swift" "$WORK/main.swift" # top-level code lives in main.swift
/usr/bin/xcrun swiftc -O -swift-version 6 -target arm64-apple-macos26.0 -o "$WORK/probe" "$WORK/main.swift" \
  "$REPO/app/Sources/PersonKey.swift" "$REPO/app/Sources/SSHSig.swift" "$REPO/app/Sources/Agent.swift" "$REPO/app/Sources/Models.swift" "$REPO/app/Sources/Placement.swift" "$REPO/app/Sources/Plain.swift" > "$WORK/build.log" 2>&1 \
  || { /bin/cat "$WORK/build.log"; fail "the probe didn't build"; }
/usr/bin/codesign -s - -f "$WORK/probe" > /dev/null 2>&1

echo "starting $NAME from $IMAGE ..."
"$TART" clone "$IMAGE" "$NAME" || fail "couldn't clone $IMAGE"
"$TART" run --no-graphics "$NAME" > "$WORK/run.log" 2>&1 &
IP=$("$TART" ip "$NAME" --wait 180) || fail "the VM didn't get an address"
vm() { "$TART" exec "$NAME" /bin/sh -c "$1"; }
for _ in $(seq 60); do vm true > /dev/null 2>&1 && break; sleep 2; done
VMUID=$(vm 'stat -f %u /dev/console')
vm '/usr/bin/bioutil -r -s' 2>&1 | /usr/bin/grep -q -i "failed to obtain touch id" || fail "this VM seems to have Touch ID; the test needs a Mac without it"
echo "  no Touch ID here, as on a Mac mini or Mac Studio"

/usr/bin/ssh-keygen -q -t ed25519 -N "" -f "$WORK/key"
"$TART" exec -i "$NAME" /bin/sh -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys' < "$WORK/key.pub"
"$TART" exec -i "$NAME" /bin/sh -c 'rm -rf /tmp/tbx && mkdir -p /tmp/tbx && cat > /tmp/tbx/probe && chmod 755 /tmp/tbx/probe' < "$WORK/probe"
AS="launchctl asuser $VMUID /usr/bin/env WORKSHOP_SOCKET=/tmp/tbx/state/agent.sock WORKSHOP_PERSON_KEY=enclave /tmp/tbx/probe"
# keys KEYS...: AppleScript lines for System Events, sent from the VM's GUI session as a person types.
keys() {
  /usr/bin/ssh -i "$WORK/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o LogLevel=ERROR "admin@$IP" \
    "/usr/bin/osascript $(for k in "$@"; do printf -- "-e '%s' " "tell application \"System Events\" to $k"; done)"
}
# sign AT: starts a signature of the proof text for AT; it waits on the dialog.
sign() {
  (cd "$REPO" && bun release/selftest-person.ts text "$1") | "$TART" exec -i "$NAME" /bin/sh -c 'cat > /tmp/tbx/text'
  vm "rm -f /tmp/tbx/code /tmp/tbx/sig; ($AS sign < /tmp/tbx/text > /tmp/tbx/sig 2> /tmp/tbx/err; echo \$? > /tmp/tbx/code) > /dev/null 2>&1 &"
  for _ in $(seq 30); do vm 'pgrep -x coreautha' > /dev/null 2>&1 && break; sleep 1; done
  sleep 3
}
signed() {
  for _ in $(seq 30); do [ -n "$(vm 'cat /tmp/tbx/code 2>/dev/null')" ] && break; sleep 1; done
  vm 'cat /tmp/tbx/code'
}

echo "making the approval key ..."
PUB=$(vm "$AS ensure") || fail "the key wasn't made"
case "$PUB" in sk-ecdsa-sha2-nistp256@openssh.com\ *) echo "  made: ${PUB%"${PUB#????????????????????????????????????????????????????????????}"}..." ;; *) fail "not a key line: $PUB" ;; esac

echo "cancelling the password dialog signs nothing ..."
sign "$(($(/bin/date +%s) * 1000))"
keys 'key code 53' > /dev/null || fail "couldn't press Escape in the VM"
[ "$(signed)" = 1 ] || fail "a cancelled dialog still signed"
echo "  the app said: $(vm 'cat /tmp/tbx/err')"

echo "approving with the login password ..."
AT=$(($(/bin/date +%s) * 1000))
sign "$AT"
keys "keystroke \"$PASSWORD\"" 'delay 0.3' 'key code 36' > /dev/null || fail "couldn't type into the VM"
[ "$(signed)" = 0 ] || fail "the signature wasn't made: $(vm 'cat /tmp/tbx/err')"
vm 'cat /tmp/tbx/sig' > "$WORK/sig"
(cd "$REPO" && bun release/selftest-person.ts check "$AT" "$PUB" "$WORK/sig") || fail "the agent didn't take it"
echo "selftest person: passed"
