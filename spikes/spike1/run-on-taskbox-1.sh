#!/bin/bash
# Spike 1 driver. DO NOT RUN without the owner's approval; run on taskbox-1 only, as an admin, in a
# `ssh -t` session. Needs: tart + softnet installed, one free VM slot (stop the queue first), and an
# existing local image in SRC_TART_HOME to APFS-clone (no extra disk, no pull).
# Usage: run-on-taskbox-1.sh SRC_TART_HOME IMAGE_NAME [TART_DIR]
# Runs variants A, B (and B2 = B with SessionCreate) one after another: about 4 minutes each, 15 in all.
# Ends with the cleanup, always (trap).
set -euo pipefail
SRC=${1:?src tart home}; IMG=${2:?image}; TART_DIR=${3:-$(dirname "$(command -v tart)")}
U=tbspike1; L=is.seams.taskbox.spike-loop; D=/Library/LaunchDaemons/$L.plist
here=$(cd "$(dirname "$0")" && pwd)
cleanup() {
  set +e
  launchctl bootout system/$L 2>/dev/null; rm -f $D
  pkill -u $U tart 2>/dev/null; sleep 2
  rm -f /etc/sudoers.d/spike1
  sysadminctl -deleteUser $U -secure 2>/dev/null
  rm -rf /Users/$U /usr/local/spike1 /var/log/spike1
  echo "cleanup: user=$(id $U 2>&1 | head -c 40) plist=$(ls $D 2>&1 | head -c 40) home=$(ls -d /Users/$U 2>&1 | head -c 40)"
}
trap cleanup EXIT
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
# 1. Throwaway account: hidden, not an admin, random password (kept in memory only), no autologin.
pw=$(uuidgen); sysadminctl -addUser $U -fullName "taskbox spike" -password "$pw" -home /Users/$U 2>&1 | tail -1
dscl . create /Users/$U IsHidden 1
echo "gui session for $U: $(launchctl print gui/$(id -u $U) 2>&1 | head -1)   (expect: Could not find service / no domain)"
# 2. Clone the image APFS-cheaply into the account's own TART_HOME.
mkdir -p /Users/$U/.tart/vms; cp -c -R "$SRC/vms/$IMG" /Users/$U/.tart/vms/spike1-vm; chown -R $U:staff /Users/$U
# 3. Softnet privilege: passwordless sudo for softnet only (the README's second option).
sn=$(command -v softnet); echo "$U ALL=(root) NOPASSWD: $sn" > /etc/sudoers.d/spike1; chmod 440 /etc/sudoers.d/spike1; visudo -cf /etc/sudoers.d/spike1
# 4. The loop script and log folder.
mkdir -p /usr/local/spike1 /var/log/spike1; cp "$here/loop-under-test.sh" /usr/local/spike1/; chown -R $U:staff /var/log/spike1
for v in A B B2; do
  script_variant=${v%2}
  sed -e "s/__SPIKE_USER__/$U/g" -e "s|__TART_DIR__|$TART_DIR|" -e "s/__VARIANT__/$script_variant/" "$here/is.seams.taskbox.spike-loop.plist" > $D
  [ "$v" = B2 ] && sed -i '' 's|<!-- B2 only: <key>SessionCreate</key><true/> -->|<key>SessionCreate</key><true/>|' $D
  chown root:wheel $D; chmod 644 $D; plutil -lint $D
  : > /var/log/spike1/loop.out; : > /var/log/spike1/loop.err; chown $U /var/log/spike1/*
  launchctl bootstrap system $D
  for i in $(seq 1 60); do launchctl print system/$L 2>/dev/null | grep -q "state = running" || break; sleep 5; done
  echo "================ variant $v"; cat /var/log/spike1/loop.out /var/log/spike1/loop.err
  launchctl bootout system/$L 2>/dev/null || true
done
