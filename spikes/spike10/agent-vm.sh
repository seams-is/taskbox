#!/bin/bash
# Spike 10: does a per-user LaunchAgent start and stop a Tart VM with no terminal attached?
# Changes: clones one VM (tbspike10) from a cached image and loads one LaunchAgent
# (is.seams.taskbox.spike10) from a temp folder, never ~/Library/LaunchAgents. Both are removed
# on every exit (trap). No sudo, no settings, no Softnet (that needs its setuid install).
# Usage: agent-vm.sh TART [IMAGE]   e.g. agent-vm.sh ~/.tart/bin/tart.app/Contents/MacOS/tart ghcr.io/cirruslabs/ubuntu:latest
set -uo pipefail
tart=${1:?path to tart}; image=${2:-ghcr.io/cirruslabs/ubuntu:latest}
vm=tbspike10; label=is.seams.taskbox.spike10; dom=gui/$(id -u)
tmp=$(mktemp -d); plist=$tmp/$label.plist
say() { echo "$(date +%H:%M:%S) $*"; }
cleanup() {
  /bin/launchctl bootout "$dom/$label" 2>/dev/null
  "$tart" stop "$vm" >/dev/null 2>&1; "$tart" delete "$vm" >/dev/null 2>&1
  rm -rf "$tmp"
  say "cleanup: agent $(/bin/launchctl print "$dom/$label" >/dev/null 2>&1 && echo STILL LOADED || echo gone)," \
      "vm $("$tart" list -q 2>/dev/null | grep -qx "$vm" && echo STILL THERE || echo gone)"
}
trap cleanup EXIT

"$tart" clone "$image" "$vm" || exit 1
cat > "$plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>$tart</string><string>run</string><string>--no-graphics</string><string>$vm</string></array>
<key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>$tmp/out.log</string>
<key>StandardErrorPath</key><string>$tmp/out.log</string>
</dict></plist>
PL
for round in 1 2; do
  say "round $round: start through launchd"
  if [ $round = 1 ]; then /bin/launchctl bootstrap "$dom" "$plist" || exit 1; else /bin/launchctl kickstart "$dom/$label" || exit 1; fi
  ip=$("$tart" ip --wait 180 "$vm") && say "VM up, ip=$ip" || { say "FAIL: no IP"; cat "$tmp/out.log"; exit 1; }
  pid=$(/bin/launchctl print "$dom/$label" | /usr/bin/awk '/^\tpid =/{print $3}')
  say "tart pid=$pid ppid=$(ps -o ppid= -p "$pid" | tr -d ' ') tty=$(ps -o tty= -p "$pid" | tr -d ' ')  (ppid 1 and tty ?? = launchd, no terminal)"
  /usr/bin/nc -z -w5 "$ip" 22 && say "guest sshd answers on $ip:22" || say "guest port 22 not open"
  "$tart" exec "$vm" uname -sr 2>/dev/null && say "tart exec in guest ok" || say "(tart exec unavailable in this image)"
  t0=$(date +%s)
  if [ $round = 1 ]; then say "stop: launchctl kill TERM (the agent's own stop)"; /bin/launchctl kill TERM "$dom/$label"
  else say "stop: tart stop"; "$tart" stop "$vm" >/dev/null; fi
  for i in $(seq 1 60); do s=$("$tart" list | /usr/bin/awk -v v="$vm" '$2==v{print $NF}'); [ "$s" = stopped ] && break; sleep 1; done
  say "VM state=$s after $(( $(date +%s) - t0 )) s; agent pid now: $(/bin/launchctl print "$dom/$label" | /usr/bin/awk '/^\tpid =/{print $3}')"
done
say "PASS"
