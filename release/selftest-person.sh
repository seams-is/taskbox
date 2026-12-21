#!/bin/sh
# Approvals on a Mac with no Touch ID: sh selftest-person.sh IMAGE TART, on the Mac, from the kit's folder (selftest-mac.sh
# runs it, as mode person). In a fresh macOS VM (it has no Touch ID), Taskbox.app's own PersonKey.swift (the probe
# release/selftest.sh built from app/Sources) makes the approval key, then signs a yes to the proof text selftest.sh
# made: macOS asks for the login password, which this types into the dialog as a person would (the image's known
# password, PASSWORD, admin by default), through ssh and System Events, which the image allows. Cancelling the
# dialog must sign nothing. The key and the signature go to OUT, for selftest.sh to have a real agent check them
# (selftest-person.ts). The VM, NAME, is always deleted. Prints "selftest person: done" once there is a signature.
set -u
KIT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
IMAGE=${1:?usage: sh selftest-person.sh IMAGE TART}
TART=${2:?usage: sh selftest-person.sh IMAGE TART}
NAME=${NAME:-taskbox-selftest-$(/bin/date +%s)-$$-person}
OUT=${OUT:-$KIT/out/person}
PASSWORD=${PASSWORD:-admin}
WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/taskbox-person.XXXXXX")
fail() { echo "failed: $*"; echo "selftest person: failed"; exit 1; }
cleanup() {
  "$TART" stop "$NAME" --timeout 20 > /dev/null 2>&1
  "$TART" delete "$NAME" > /dev/null 2>&1 && echo "done: deleted the VM $NAME"
  /bin/rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
[ -x "$KIT/person/probe" ] && [ -s "$KIT/person/text" ] || fail "the kit has no probe or proof text: run the self-test with release/selftest.sh"
/bin/mkdir -p "$OUT"
echo "selftest person: approvals with the login password, on a Mac with no Touch ID"

echo "starting $NAME from $IMAGE ..."
"$TART" clone "$IMAGE" "$NAME" || fail "couldn't clone $IMAGE"
"$TART" run --no-graphics --no-audio --no-clipboard "$NAME" > "$WORK/run.log" 2>&1 &
IP=$("$TART" ip "$NAME" --wait 180) || fail "the VM didn't get an address"
vm() { "$TART" exec "$NAME" /bin/sh -c "$1"; }
for _ in $(seq 60); do vm true > /dev/null 2>&1 && break; sleep 2; done
VMUID=$(vm 'stat -f %u /dev/console')
vm '/usr/bin/bioutil -r -s' 2>&1 | /usr/bin/grep -q -i "failed to obtain touch id" || fail "this VM seems to have Touch ID; the test needs a Mac without it"
echo "  no Touch ID here, as on a Mac mini or Mac Studio"

/usr/bin/ssh-keygen -q -t ed25519 -N "" -f "$WORK/key"
"$TART" exec -i "$NAME" /bin/sh -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys' < "$WORK/key.pub"
"$TART" exec -i "$NAME" /bin/sh -c 'rm -rf /tmp/tbx && mkdir -p /tmp/tbx && cat > /tmp/tbx/probe && chmod 755 /tmp/tbx/probe' < "$KIT/person/probe"
AS="launchctl asuser $VMUID /usr/bin/env TASKBOX_SOCKET=/tmp/tbx/state/agent.sock TASKBOX_PERSON_KEY=enclave /tmp/tbx/probe"
# keys KEYS...: AppleScript lines for System Events, sent from the VM's GUI session as a person types.
keys() {
  /usr/bin/ssh -i "$WORK/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o LogLevel=ERROR "admin@$IP" \
    "/usr/bin/osascript $(for k in "$@"; do printf -- "-e '%s' " "tell application \"System Events\" to $k"; done)"
}
# sign: starts a signature of the proof text; it waits on the dialog.
sign() {
  "$TART" exec -i "$NAME" /bin/sh -c 'cat > /tmp/tbx/text' < "$KIT/person/text"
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
sign
keys 'key code 53' > /dev/null || fail "couldn't press Escape in the VM"
[ "$(signed)" = 1 ] || fail "a cancelled dialog still signed"
echo "  the app said: $(vm 'cat /tmp/tbx/err')"

echo "approving with the login password ..."
sign
keys "keystroke \"$PASSWORD\"" 'delay 0.3' 'key code 36' > /dev/null || fail "couldn't type into the VM"
[ "$(signed)" = 0 ] || fail "the signature wasn't made: $(vm 'cat /tmp/tbx/err')"
printf '%s\n' "$PUB" > "$OUT/pub"
vm 'cat /tmp/tbx/sig' > "$OUT/sig"
[ -s "$OUT/sig" ] || fail "the signature came back empty"
echo "  signed; the agent's check runs back on the Mac that started the self-test"
echo "selftest person: done"
