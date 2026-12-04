#!/bin/bash
# Spike 1: can Tart + Softnet start a macOS VM from a LaunchDaemon (UserName) with no login session?
# A throwaway experiment, not product code. Run at the box (Terminal, or Screen Sharing), as the admin:
#   curl -fsSL https://raw.githubusercontent.com/seams-is/taskbox/<commit-sha>/spikes/spike1/run.sh | sudo bash
# It changes nothing until every check passes. It pauses taskbox's queue (only if the queue is active),
# waits for running jobs, makes a hidden account, runs three variants (a few minutes each), and on
# EVERY exit (success, failure, ^C, closed window) removes the account, its home, the daemon and the
# sudoers line, and resumes the queue if this script paused it. Full log: /Users/Shared/taskbox-spike1.log
# Optional, if more than one macOS image is found:  ... | sudo SRC_VM=/Users/x/.tart/vms/NAME bash

LOG=/Users/Shared/taskbox-spike1.log
U=tbspike1
LABEL=is.seams.taskbox.spike-loop
PLIST=/Library/LaunchDaemons/$LABEL.plist
SUDOERS=/etc/sudoers.d/taskbox-spike1
WORK=/usr/local/taskbox-spike1
VLOG=/var/log/taskbox-spike1
MARK="taskbox spike1 (delete me)"
CTRL=/opt/taskbox-state/control.json

say() { printf '%s\n' "$*"; }
fail() { say "FAILED: $1"; [ -n "${2:-}" ] && say "  To fix: $2"; exit 1; }
step() { say ""; say "== $* ($(date +%H:%M:%S))"; }
vms_running() { pgrep -f '(^|/)tart run ' 2>/dev/null | wc -l | tr -d ' '; }

# The loop the daemon runs as the service account. $1 = A (no keychain handling) or B (creates and unlocks
# an empty-password login keychain first: the Tart FAQ's second workaround).
write_loop() {
  cat <<'LOOP'
#!/bin/bash
variant=$1; vm=spike1-vm; out=/var/log/taskbox-spike1
echo "variant=$variant uid=$(id -u) user=$(id -un) HOME=$HOME"
echo "GUI domain for this uid: $(launchctl print gui/$(id -u) 2>&1 | head -1)"
echo "keychains before: $(security list-keychains 2>&1 | tr '\n' ' ')"
if [ "$variant" = B ]; then
  kc="$HOME/Library/Keychains/login.keychain-db"; mkdir -p "$HOME/Library/Keychains"
  [ -e "$kc" ] || security create-keychain -p '' "$kc" 2>&1
  security unlock-keychain -p '' "$kc" 2>&1
  security login-keychain -s "$kc" 2>&1
  security list-keychains -s "$kc" 2>&1
  echo "keychain: $(security show-keychain-info "$kc" 2>&1)"
fi
tart run --no-graphics --net-softnet "$vm" > "$out/vm.log" 2>&1 &
pid=$!
ip=$(tart ip --wait 180 "$vm" 2>&1 | tail -1); echo "SPIKE_IP=$ip"
case "$ip" in [0-9]*.[0-9]*.[0-9]*.[0-9]*)
  if g=$(tart exec "$vm" sw_vers 2>&1); then echo "SPIKE_GUEST=ok"; echo "$g"; else echo "SPIKE_GUEST=unavailable ($(echo "$g" | head -1))"; fi;;
esac
tart stop "$vm" 2>&1; wait $pid; echo "tart exit=$?"
echo "--- vm.log (last 8 lines)"; tail -8 "$out/vm.log"
LOOP
}

write_plist() {  # $1 = loop variant (A or B), $2 = "session" to add SessionCreate
  sed -e "s|__U__|$U|g" -e "s|__LABEL__|$LABEL|" -e "s|__PATH__|$TARTDIR:$SNDIR:/usr/bin:/bin:/usr/sbin:/sbin|" -e "s|__V__|$1|" -e "s|__SESSION__|${2:+<key>SessionCreate</key><true/>}|" <<'PL'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>__LABEL__</string>
<key>UserName</key><string>__U__</string>
<key>GroupName</key><string>staff</string>
<key>WorkingDirectory</key><string>/Users/__U__</string>
<key>EnvironmentVariables</key><dict>
<key>HOME</key><string>/Users/__U__</string>
<key>TART_HOME</key><string>/Users/__U__/.tart</string>
<key>PATH</key><string>__PATH__</string></dict>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>/usr/local/taskbox-spike1/loop.sh</string><string>__V__</string></array>
__SESSION__
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>StandardOutPath</key><string>/var/log/taskbox-spike1/loop.out</string>
<key>StandardErrorPath</key><string>/var/log/taskbox-spike1/loop.err</string>
</dict></plist>
PL
}

run_variant() {  # $1 = A, B or B2
  label=$1; sv=${1%2}; sess=
  [ "$label" = B2 ] && sess=session
  step "Variant $label"
  if [ "$(vms_running)" -ne 0 ]; then
    say "a VM started meanwhile (not from the queue, which is paused); skipping $label."
    eval "RES_$label='not run: another VM was running'"; return
  fi
  write_plist "$sv" "$sess" > $PLIST
  chown root:wheel $PLIST; chmod 644 $PLIST
  if ! plutil -lint $PLIST >/dev/null; then eval "RES_$label='fails: plist invalid (a bug in the spike)'"; return; fi
  : > $VLOG/loop.out; : > $VLOG/loop.err; : > $VLOG/vm.log; chown $U $VLOG/loop.out $VLOG/loop.err $VLOG/vm.log
  DAEMON=1
  if ! launchctl bootstrap system $PLIST 2>&1; then eval "RES_$label='fails: launchctl would not load the daemon'"; DAEMON=0; return; fi
  say "daemon started as $U; waiting (up to 6 minutes) for it to finish."
  sleep 3; t=0
  while launchctl print system/$LABEL 2>/dev/null | grep -q "state = running"; do
    [ $((t % 30)) -eq 0 ] && say "waiting: the VM is starting or running ($t s)"
    if [ "$t" -ge 360 ]; then say "took longer than 6 minutes; stopping it."; break; fi
    sleep 5; t=$((t + 5))
  done
  launchctl bootout system/$LABEL 2>/dev/null; DAEMON=0
  pkill -u $U tart 2>/dev/null; sleep 2
  say "--- variant $label output"; cat $VLOG/loop.out $VLOG/loop.err; say "--- end"
  ip=$(grep -o 'SPIKE_IP=[0-9.]*' $VLOG/loop.out | head -1 | cut -d= -f2)
  guest=$(grep -o 'SPIKE_GUEST=[a-z]*' $VLOG/loop.out | head -1 | cut -d= -f2)
  if [ -n "$ip" ]; then
    r="works: the VM booted headless behind Softnet and got $ip; command in the guest: ${guest:-not tried}"
  else
    all=$(cat $VLOG/loop.out $VLOG/loop.err 2>/dev/null)
    case "$all" in
      *"Failed to generate keypair"*|*"Interaction is not allowed"*) why="the keychain error (Failed to generate keypair / Interaction is not allowed with the Security Server)";;
      *"default keychain could not be found"*) why="no login keychain could be made or found";;
      *oftnet*|*sudo*) why="Softnet or sudo refused: $(grep -i -m1 -E 'softnet|sudo' $VLOG/loop.out $VLOG/loop.err | cut -c1-140)";;
      *) why="no IP and no known error; last vm.log line: $(tail -1 $VLOG/vm.log 2>/dev/null | cut -c1-140)";;
    esac
    r="fails: $why"
  fi
  eval "RES_$label=\$r"
  say "variant $label: $r"
}

cleanup_account() {
  launchctl bootout system/$LABEL 2>/dev/null
  rm -f $PLIST $SUDOERS
  pkill -9 -u $U 2>/dev/null; sleep 1
  sysadminctl -deleteUser $U >/dev/null 2>&1
  if dscl . -read /Users/$U >/dev/null 2>&1; then dscl . -delete /Users/$U 2>/dev/null; fi
  rm -rf /Users/$U $WORK $VLOG
}

cleanup() {
  trap '' INT TERM HUP               # a second ^C must not stop the cleanup
  set +e; set +u
  echo ""; echo "== Putting everything back ($(date +%H:%M:%S))"
  if [ "$CREATED" = 1 ] || [ "$DAEMON" = 1 ] || [ -e "$PLIST" ]; then cleanup_account; fi
  left=""
  dscl . -read /Users/$U >/dev/null 2>&1 && left="$left account"
  [ -e /Users/$U ] && left="$left home"
  [ -e $PLIST ] && left="$left daemon-plist"
  [ -e $SUDOERS ] && left="$left sudoers-line"
  launchctl print system/$LABEL >/dev/null 2>&1 && left="$left loaded-daemon"
  if [ -n "$left" ]; then
    echo "LEFT BEHIND:$left. Remove with: sudo launchctl bootout system/$LABEL; sudo rm -f $PLIST $SUDOERS; sudo sysadminctl -deleteUser $U; sudo rm -rf /Users/$U"
  else
    echo "Removed: account, home, daemon, sudoers line. Nothing of the spike is left."
  fi
  cl=clean; [ -n "$left" ] && cl="LEFT BEHIND:$left"
  resumed="queue not touched"
  if [ "$PAUSED_BY_US" = 1 ]; then
    if "$TB" resume; then resumed="queue resumed"; else resumed="QUEUE STILL PAUSED: run 'sudo taskbox resume'"; fi
  fi
  echo "$resumed"
  echo ""
  echo "================ SUMMARY (spike 1) ================"
  echo "A  bare daemon, no keychain handling:        $RES_A"
  echo "B  daemon creates+unlocks a login keychain:  $RES_B"
  echo "B2 same, with SessionCreate:                 $RES_B2"
  echo "Cleanup: $cl; $resumed"
  echo "Full log: $LOG    (tell me it is done, or send it)"
  echo "==================================================="
}

main() {
  exec </dev/null                    # never let a command eat the rest of a piped script
  set -u
  PAUSED_BY_US=0; CREATED=0; DAEMON=0; TB=; RES_A="not run"; RES_B="not run"; RES_B2="not run"
  trap cleanup EXIT
  trap 'echo; echo "Interrupted: cleaning up."; exit 130' INT TERM HUP

  say "taskbox spike 1: Tart + Softnet under a LaunchDaemon with no login session"
  say "Started $(date). Log: $LOG"

  # ---------------------------------------------------------------- checks (nothing is changed yet)
  step "Checking before changing anything"
  [ "$(id -u)" = 0 ] || fail "not running as root." "run the whole line again, with 'sudo bash' at the end."
  { [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; } || fail "no admin user behind sudo." "run it from your admin account with sudo, not from a root shell."
  [ -z "${SSH_CONNECTION:-}" ] || fail "this is an SSH session. taskbox pause is signed over SSH, so it would refuse." "run it in Terminal at the box (Screen Sharing is fine)."
  [ "$(uname -m)" = arm64 ] || fail "this is not an Apple silicon Mac." "run it on taskbox-1."
  major=$(sw_vers -productVersion | cut -d. -f1)
  [ "$major" -ge 26 ] || fail "macOS $(sw_vers -productVersion) is older than 26, which Softnet needs." "run it on a Mac with macOS 26 or later."

  TB=$(command -v taskbox || true); [ -x "${TB:-}" ] || TB=/usr/local/bin/taskbox
  [ -x "$TB" ] || fail "taskbox isn't installed (no $TB)." "this spike uses taskbox's own pause command: run it on the box, with taskbox installed."
  say "taskbox: $TB"

  TART=; SOFTNET=
  for d in /opt/homebrew/bin /usr/local/bin; do
    if [ -z "$TART" ] && [ -x "$d/tart" ]; then TART=$d/tart; fi
    if [ -z "$SOFTNET" ] && [ -x "$d/softnet" ]; then SOFTNET=$d/softnet; fi
  done
  [ -n "$TART" ] || TART=$(command -v tart || true)
  [ -n "$SOFTNET" ] || SOFTNET=$(command -v softnet || true)
  [ -x "${TART:-}" ] || fail "tart isn't in /opt/homebrew/bin or /usr/local/bin." "tell me where it is: the spike must use the tart the box's jobs use."
  [ -x "${SOFTNET:-}" ] || fail "softnet isn't in /opt/homebrew/bin or /usr/local/bin." "tell me where it is: Tart finds it on PATH."
  case "$TART$SOFTNET" in */Users/*) fail "tart or softnet is inside a home folder ($TART, $SOFTNET), which the throwaway account can't run." "install them system-wide, or tell me and I will change the spike.";; esac
  TARTDIR=$(dirname "$TART"); SNDIR=$(dirname "$SOFTNET")
  say "tart: $TART ($("$TART" --version 2>&1 | head -1))"; say "softnet: $SOFTNET"

  if dscl . -read /Users/$U >/dev/null 2>&1; then
    if dscl . -read /Users/$U RealName 2>/dev/null | grep -q "$MARK"; then
      say "A $U account from an earlier run is still here. It is marked as ours, so it is removed first."
      cleanup_account
    else
      fail "an account called $U exists and is not from this spike." "ask the owner; this script won't delete an account it didn't make."
    fi
  fi

  # An existing macOS image to clone: nothing is pulled.
  CANDS=$(for v in /Users/*/.tart/vms/*; do if [ -f "$v/config.json" ] && grep -q '"os" *: *"darwin"' "$v/config.json"; then echo "$v"; fi; done 2>/dev/null)
  if [ -n "${SRC_VM:-}" ]; then
    SRC=$SRC_VM
  else
    n=$(printf '%s' "$CANDS" | grep -c . || true)
    [ "$n" -ge 1 ] || fail "no local macOS image found under /Users/*/.tart/vms." "pull or build one as the service account first (the spike clones, it doesn't download)."
    if [ "$n" -ne 1 ]; then say "Several macOS images found:"; say "$CANDS"; fail "I won't guess which one." "run again with: ... | sudo SRC_VM=<one of the paths above> bash"; fi
    SRC=$CANDS
  fi
  { [ -f "$SRC/config.json" ] && [ -f "$SRC/disk.img" ]; } || fail "$SRC is not a Tart VM folder (config.json and disk.img)." "check the path."
  say "image to clone: $SRC ($(du -sh "$SRC" 2>/dev/null | cut -f1) on disk)"
  [ "$(stat -f %d "$SRC")" = "$(stat -f %d /Users)" ] || fail "the image and /Users are on different volumes, so it can't be cloned for free." "tell me; the spike would need a real copy."
  free_gb=$(df -g /Users | awk 'NR==2{print $4}'); [ "${free_gb:-0}" -ge 20 ] || fail "only ${free_gb}GB free; the clone's changes need room." "free up 20GB."

  ctl=$(grep -o '"availability" *: *"[a-z]*"' "$CTRL" 2>/dev/null | sed 's/.*: *"//; s/"//')
  [ -n "$ctl" ] || fail "can't read the queue state from $CTRL." "run 'sudo taskbox status' and fix what it says first."
  say "queue state: $ctl"
  say "All checks passed."

  # ---------------------------------------------------------------- pause the queue, wait for jobs
  step "Pausing the taskbox queue"
  if [ "$ctl" = active ]; then
    PAUSED_BY_US=1                    # set first: if interrupted mid-pause, cleanup resumes
    "$TB" pause --reason "spike 1, Tart test, back soon" || fail "taskbox pause failed." "read what it said above; nothing else was changed."
  else
    say "The queue is already '$ctl', so it takes no new jobs. I leave it as it is and won't resume it."
  fi
  waited=0
  while :; do
    n=$(vms_running)
    [ "$n" -eq 0 ] && break
    [ $((waited % 30)) -eq 0 ] && say "waiting: $n VM(s) running (jobs finishing); no new ones start. ^C stops and puts everything back."
    [ "$waited" -ge 1800 ] && fail "a VM is still running after 30 minutes." "run 'taskbox status' to see which job; run this again when it is done."
    sleep 5; waited=$((waited + 5))
  done
  say "done: no VMs running, both macOS VM slots are free."

  # ---------------------------------------------------------------- the throwaway account
  step "Making the throwaway account $U"
  pw=$(uuidgen)
  CREATED=1
  sysadminctl -addUser $U -fullName "$MARK" -password "$pw" -home /Users/$U >/dev/null 2>&1
  dscl . -read /Users/$U >/dev/null 2>&1 || fail "couldn't make the account." "nothing else was changed; read the log."
  dscl . -create /Users/$U IsHidden 1
  mkdir -p /Users/$U/.tart/vms; chown $U:staff /Users/$U /Users/$U/.tart /Users/$U/.tart/vms
  say "account: $(id $U)  (hidden, not an admin, never logged in)"
  say "GUI session for $U: $(launchctl print gui/$(id -u $U) 2>&1 | head -1)"
  step "Cloning the image (copy-on-write, no extra disk)"
  cp -c -R "$SRC" /Users/$U/.tart/vms/spike1-vm || fail "clone failed." "read the log; the account is removed automatically."
  chown -R $U:staff /Users/$U/.tart
  # Softnet needs root: passwordless sudo for this one binary and this one account (Softnet's README, option 2).
  echo "$U ALL=(root) NOPASSWD: $SOFTNET" > $SUDOERS; chmod 440 $SUDOERS
  visudo -cf $SUDOERS >/dev/null || fail "the sudoers line is invalid." "removed automatically."
  mkdir -p $WORK $VLOG; chown $U:staff $VLOG; chmod 755 $WORK
  write_loop > $WORK/loop.sh; chmod 755 $WORK/loop.sh
  say "done: account, clone, sudoers line and loop in place."

  # ---------------------------------------------------------------- the three variants
  for v in A B B2; do run_variant $v; done

  step "Finished"
  exit 0
}

# tee -i ignores ^C so the log survives; the subshell running main gets the signal and cleans up.
{ : >> "$LOG" && chmod 644 "$LOG"; } || { echo "FAILED: can't write $LOG. To fix: run it with sudo."; exit 1; }
echo "---- run $(date) ----" >> "$LOG"
main 2>&1 | tee -ia "$LOG"
exit "${PIPESTATUS[0]}"
