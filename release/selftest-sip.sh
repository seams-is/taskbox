#!/bin/bash
# The host helper's VM for the self-test: bash selftest-sip.sh IMAGE TART, on the Mac, from the kit's folder (as
# selftest-mac.sh). The pinned image comes with SIP off, and macOS enforces a launch constraint only with SIP on, so
# this keeps a copy of IMAGE with SIP on as a local VM, taskbox-sip-DIGEST, and prints its name. It turns SIP on
# the way the image's makers turn it off: Recovery, Terminal, csrutil, typed through Tart's VNC server
# (selftest-keys.swift), with the image's published default account. Built once per pinned image; a copy for an
# older pin is deleted. Nothing else on the Mac changes.
set -euo pipefail
IMAGE=${1:?usage: bash selftest-sip.sh IMAGE TART}
TART=${2:?usage: bash selftest-sip.sh IMAGE TART}
KIT=$(pwd -P)
digest=${IMAGE##*@sha256:}
NAME="taskbox-sip-${digest:0:12}"
names() { "$TART" list --format json | /usr/bin/jq -r '.[].Name'; }
for v in $(names | /usr/bin/grep '^taskbox-sip-' || true); do
  [ "$v" = "$NAME" ] || { "$TART" delete "$v" > /dev/null && echo "done: deleted $v, the SIP-on copy of an older image" >&2; }
done
if names | /usr/bin/grep -qx "$NAME"; then echo "$NAME"; exit 0; fi

echo "making $NAME: $IMAGE with SIP on (once per pinned image)" >&2
/usr/bin/xcrun swiftc -O -o "$KIT/keys" "$KIT/selftest-keys.swift" >&2 || { echo "failed: selftest-keys.swift didn't build: this Mac needs Xcode or its command line tools" >&2; exit 1; }
"$TART" clone "$IMAGE" "$NAME.new"
RUN=""
done_ok=0
cleanup() {
  [ -n "$RUN" ] && kill "$RUN" 2> /dev/null
  "$TART" stop "$NAME.new" --timeout 10 > /dev/null 2>&1 || true
  [ $done_ok -eq 1 ] || "$TART" delete "$NAME.new" > /dev/null 2>&1 || true
}
trap cleanup EXIT
# --no-graphics: no window on the Mac; Tart prints the VNC address instead of opening it.
"$TART" run "$NAME.new" --recovery --no-graphics --vnc-experimental --no-audio --no-clipboard > "$KIT/sip-run.log" 2>&1 &
RUN=$!
for _ in $(seq 60); do /usr/bin/grep -q 'vnc://' "$KIT/sip-run.log" && break; sleep 1; done
url=$(/usr/bin/grep -o 'vnc://[^ ]*' "$KIT/sip-run.log" | /usr/bin/head -n 1)
[ -n "$url" ] || { echo "failed: Tart gave no VNC address for Recovery:" >&2; /usr/bin/tail -n 20 "$KIT/sip-run.log" >&2; exit 1; }
# The startup options (Options, then Continue), Recovery's Terminal (Option-Shift-T), then csrutil with the
# image's own account (admin, password admin) and halt.
/bin/cat > "$KIT/sip-keys.txt" << 'KEYS'
wait 60
key right
key right
key return
wait 25
combo alt shift T
wait 8
type csrutil enable
key return
wait 10
type y
key return
wait 10
type admin
key return
wait 10
type admin
key return
wait 20
type csrutil status
key return
wait 5
shot sip-recovery
type halt
key return
KEYS
"$KIT/keys" "$url" "$KIT/sip-keys.txt" "$KIT" >&2
for _ in $(seq 90); do kill -0 "$RUN" 2> /dev/null || break; sleep 2; done
if kill -0 "$RUN" 2> /dev/null; then echo "failed: the VM didn't halt after csrutil; its screen is in $KIT/sip-recovery.png" >&2; exit 1; fi
RUN=""

# Checked in the VM itself, booted as the self-test boots it.
"$TART" run "$NAME.new" --no-graphics --no-audio --no-clipboard > "$KIT/sip-check.log" 2>&1 &
RUN=$!
t=0
until "$TART" exec "$NAME.new" /usr/bin/true > /dev/null 2>&1; do
  t=$((t + 5))
  [ $t -le 600 ] || { echo "failed: the SIP-on VM didn't start within 10 minutes" >&2; exit 1; }
  sleep 5
done
status=$("$TART" exec "$NAME.new" /usr/bin/csrutil status)
"$TART" stop "$NAME.new" --timeout 60 > /dev/null 2>&1 || true
wait "$RUN" 2> /dev/null || true
RUN=""
case "$status" in *enabled*) ;; *) echo "failed: after csrutil enable the VM says: $status" >&2; exit 1 ;; esac
"$TART" rename "$NAME.new" "$NAME"
done_ok=1
echo "done: $NAME has SIP on" >&2
echo "$NAME"
