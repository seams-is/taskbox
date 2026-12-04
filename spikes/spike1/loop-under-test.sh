#!/bin/bash
# What the daemon runs as the service account. $1 = variant:
#   A  no keychain handling         (expect: VM fails, "Failed to generate keypair")
#   B  create + unlock an empty-password login keychain, as the Tart FAQ's workaround 2
# Then: run the VM headless behind Softnet, wait for an IP, run a command in the guest, stop.
set -u
variant=$1; vm=spike1-vm
echo "== $(date -u +%FT%TZ) variant=$variant uid=$(id -u) user=$(id -un) HOME=$HOME"
echo "gui domain: $(launchctl print gui/$(id -u) 2>&1 | head -1)"
echo "keychains: $(security list-keychains 2>&1 | tr '\n' ' ')"
if [ "$variant" = B ]; then
  kc="$HOME/Library/Keychains/login.keychain-db"; mkdir -p "$HOME/Library/Keychains"
  [ -e "$kc" ] || security create-keychain -p '' "$kc"
  security unlock-keychain -p '' "$kc"
  security login-keychain -s "$kc"
  security list-keychains -s "$kc"
  echo "keychain after: $(security show-keychain-info "$kc" 2>&1)"
fi
tart --version
# Softnet: expects setuid softnet or sudoers (set up by run-on-taskbox-1.sh).
tart run --no-graphics --net-softnet "$vm" > /var/log/spike1/vm.log 2>&1 &
tartpid=$!
ip=$(tart ip --wait 180 "$vm" 2>&1); echo "ip=$ip"
if [[ $ip =~ ^[0-9.]+$ ]]; then
  # cirruslabs images: admin/admin. Guest has Remote Login on.
  sshpass -p admin ssh -o StrictHostKeyChecking=no -o ConnectTimeout=20 admin@"$ip" 'sw_vers; echo guest-ok' 2>&1 || \
    tart exec "$vm" sw_vers 2>&1
  echo "host reachable from guest (expect NO under softnet): $(sshpass -p admin ssh -o StrictHostKeyChecking=no admin@$ip 'nc -z -w3 192.168.64.1 22 && echo yes || echo no' 2>&1)"
fi
tart stop "$vm" 2>&1; wait $tartpid; echo "tart exit=$?"; echo "vm.log tail:"; tail -5 /var/log/spike1/vm.log
