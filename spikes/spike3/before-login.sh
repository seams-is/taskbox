#!/bin/bash
# Spike 3: after a reboot, before anyone logs in at the box, what can the other Macs see?
# Read-only: it only looks (Tailscale status, tailscale ping, TCP probes); it changes nothing anywhere.
#   box                  run ON the box, logged in, before the reboot: which Tailscale it has, and how it starts
#   watch HOST LAN_IP    run on ANOTHER Mac, and leave running while the box reboots and sits at the login window
# The watch log answers: is the box's Tailscale online before login, and what differs between
# "Offline" (powered off / no network) and "Waiting for login" (up, at the login window)?
set -u
ts=/Applications/Tailscale.app/Contents/MacOS/Tailscale
case "${1:-}" in
box)
  echo "macOS $(sw_vers -productVersion); FileVault: $(/usr/bin/fdesetup status)"
  ls -d /Applications/Tailscale.app 2>/dev/null && /usr/bin/defaults read /Applications/Tailscale.app/Contents/Info CFBundleIdentifier
  /usr/bin/codesign -dv /Applications/Tailscale.app 2>&1 | grep -E 'TeamIdentifier|Identifier='
  /usr/bin/systemextensionsctl list 2>/dev/null | grep -i tailscale || echo "no Tailscale system extension"
  /bin/launchctl print system 2>/dev/null | grep -i tailscale || echo "no Tailscale job in the system domain (runs only in a user session?)"
  ls /Library/LaunchDaemons 2>/dev/null | grep -i tailscale
  "$ts" status --self --peers=false 2>&1 | head -3
  echo "Remote Login: $(/usr/bin/nc -z -G2 -w2 127.0.0.1 22 && echo on || echo off); Screen Sharing: $(/usr/bin/nc -z -G2 -w2 127.0.0.1 5900 && echo on || echo off)"
  ;;
watch)
  host=${2:?tailscale name of the box}; ip=${3:?LAN IP of the box}
  log=$HOME/taskbox-spike3-$(date +%Y%m%d-%H%M).log
  echo "logging to $log; Ctrl-C to stop"
  while true; do
    j=$("$ts" status --json 2>/dev/null)
    online=$(/usr/bin/osascript -l JavaScript -e "function run(a){var s=JSON.parse(a[0]);for(var k in s.Peer){var p=s.Peer[k];if(p.HostName=='$host'||(p.DNSName||'').indexOf('$host.')==0)return 'online='+p.Online+' lastSeen='+p.LastSeen;}return 'peer not found'}" "$j" 2>/dev/null)
    tsping=$(/usr/bin/timeout 6 "$ts" ping -c 1 "$host" 2>&1 | tail -1 | cut -c1-60)
    lan=$(/sbin/ping -c1 -t2 "$ip" >/dev/null 2>&1 && echo up || echo down)
    ssh=$(/usr/bin/nc -z -G2 -w2 "$ip" 22 >/dev/null 2>&1 && echo open || echo closed)
    vnc=$(/usr/bin/nc -z -G2 -w2 "$ip" 5900 >/dev/null 2>&1 && echo open || echo closed)
    echo "$(date +%H:%M:%S) tailscale[$online] ping[$tsping] lan=$lan ssh22=$ssh vnc5900=$vnc" | tee -a "$log"
    sleep 10
  done ;;
*) sed -n '2,8p' "$0"; exit 2 ;;
esac
