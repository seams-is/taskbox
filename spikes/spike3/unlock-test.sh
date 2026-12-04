#!/bin/bash
# Spike 3, step 2 (run from a second Mac on the same LAN as taskbox-1, after the owner has restarted
# taskbox-1 and is NOT typing the FileVault password at its screen). Nothing here runs by itself:
# it needs the FileVault user's password, typed at the prompt, never stored.
# Usage: unlock-test.sh FV_USER HOST_OR_IP
set -u
user=${1:?fv user}; host=${2:?host or ip}
echo "1. Is the box up, with sshd answering before unlock?  (any banner = yes)"
nc -z -w3 "$host" 22 && echo "port 22 open" || { echo "port 22 closed: no network or no Remote Login before unlock"; exit 1; }
echo "2. Offer ONLY a password. Keys can't work: ~/.ssh and sshd_config are on the locked volume."
start=$(date +%s)
ssh -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive \
    -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 "$user@$host" true
echo "ssh exit=$? (the man page says: no shell now; the connection is dropped while the volume mounts)"
echo "3. Poll until a normal key login works, to time the unlock."
for i in $(seq 1 60); do
  if ssh -o BatchMode=yes -o ConnectTimeout=5 "$user@$host" 'echo up; fdesetup status; uptime' 2>/dev/null; then
    echo "key login worked after $(( $(date +%s) - start )) s"; exit 0; fi
  sleep 5
done
echo "no key login within 5 minutes"; exit 1
