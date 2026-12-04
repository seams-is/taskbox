#!/bin/bash
# Spike 1: can Tart + Softnet start a macOS VM from a LaunchDaemon (UserName) with no login session?
# A throwaway experiment, not product code. Run at the box (Terminal, or Screen Sharing), as the admin:
#   curl -fsSL https://raw.githubusercontent.com/seams-is/taskbox/<commit-sha>/spikes/spike1/run.sh | sudo bash
# It changes nothing until every check passes. It pauses taskbox's queue (only if the queue is active),
# waits until the box is quiet, makes a hidden account, runs three variants (a few minutes each), and on
# EVERY exit (success, failure, ^C, closed window) removes the account, its home, the daemon, the spike's
# Softnet copy and the sudoers line, and resumes the queue if this script paused it.
# Full log: /var/log/taskbox-spike1.log
# Optional, if more than one macOS image is found:  ... | sudo SRC_VM=/Users/x/.tart/vms/NAME bash

LOG=/var/log/taskbox-spike1.log     # root's folder: a log in /Users/Shared could be a planted symlink
U=tbspike1
LABEL=is.seams.taskbox.spike-loop
PLIST=/Library/LaunchDaemons/$LABEL.plist
SUDOERS=/etc/sudoers.d/taskbox-spike1
WORK=/opt/taskbox-spike1
SNCOPY=$WORK/bin/softnet             # the spike's own Softnet copy: the only file the sudoers line names
VLOG=/var/log/taskbox-spike1
MARK="taskbox spike1 (delete me)"
CTRL=/opt/taskbox-state/control.json

say() { printf '%s\n' "$*"; }
fail() { say "FAILED: $1"; [ -n "${2:-}" ] && say "  To fix: $2"; exit 1; }
step() { say ""; say "== $* ($(date +%H:%M:%S))"; }
# Processes of other accounts only: the spike's own are never counted against it.
others() { local n=0 p u; for p in $(pgrep "$@" 2>/dev/null); do u=$(ps -o user= -p "$p" 2>/dev/null | tr -d ' '); [ -z "$u" ] || [ "$u" = "$U" ] || n=$((n + 1)); done; echo $n; }
vms_running() { others -f '(^|/)tart run '; }
tarts_running() { others -x tart; }
# Softnet processes of the spike's own copy, by executable path: never the box's own Softnet.
spike_softnets() { ps -axo pid=,comm= 2>/dev/null | awk -v p="$SNCOPY" '$2 == p {print $1}'; }
queue_state() { grep -o '"availability" *: *"[a-z]*"' "$CTRL" 2>/dev/null | head -1 | sed 's/.*: *"//; s/"//'; }
# Only the account this script made: its full name carries the mark.
is_ours() { dscl . -read /Users/$U RealName 2>/dev/null | grep -qF "$MARK"; }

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
  rm -f "$kc"   # fresh each time: one an earlier variant left would have an unknown password
  security create-keychain -p '' "$kc" 2>&1
  security unlock-keychain -p '' "$kc" 2>&1
  security login-keychain -s "$kc" 2>&1
  security list-keychains -s "$kc" 2>&1
  echo "keychain: $(security show-keychain-info "$kc" 2>&1)"
fi
tart run --no-graphics --net-softnet "$vm" > "$out/vm.log" 2>&1 &
pid=$!
ip=$(tart ip --wait 180 "$vm" 2>&1 | tail -1); echo "SPIKE_IP=$ip"
case "$ip" in [0-9]*.[0-9]*.[0-9]*.[0-9]*)
  if kill -0 $pid 2>/dev/null; then echo "SPIKE_ALIVE=yes"; else echo "SPIKE_ALIVE=no (tart run had already exited)"; fi
  if g=$(tart exec "$vm" sw_vers 2>&1); then echo "SPIKE_GUEST=ok"; echo "$g"; else echo "SPIKE_GUEST=unavailable ($(echo "$g" | head -1))"; fi;;
esac
tart stop "$vm" 2>&1; wait $pid; echo "tart exit=$?"
echo "--- vm.log (last 8 lines)"; tail -8 "$out/vm.log"
LOOP
}

write_plist() {  # $1 = loop variant (A or B), $2 = "session" to add SessionCreate
  sed -e "s|__U__|$U|g" -e "s|__LABEL__|$LABEL|" -e "s|__PATH__|$WORK/bin:$TARTDIR:/usr/bin:/bin:/usr/sbin:/sbin|" -e "s|__V__|$1|" -e "s|__SESSION__|${2:+<key>SessionCreate</key><true/>}|" <<'PL'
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
<key>ProgramArguments</key><array><string>/bin/bash</string><string>/opt/taskbox-spike1/loop.sh</string><string>__V__</string></array>
__SESSION__
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>StandardOutPath</key><string>/var/log/taskbox-spike1/loop.out</string>
<key>StandardErrorPath</key><string>/var/log/taskbox-spike1/loop.err</string>
</dict></plist>
PL
}

# The daemon out and every process of the spike gone before anything else starts: the account's own
# (only if the account is the spike's), then the spike's Softnet copies, by their path only.
stop_spike_processes() {
  local t=0 p
  launchctl bootout system/$LABEL 2>/dev/null
  while launchctl print system/$LABEL >/dev/null 2>&1 && [ $t -lt 30 ]; do sleep 1; t=$((t + 1)); done
  DAEMON=0
  if is_ours; then
    pkill -u $U tart 2>/dev/null; t=0
    while pgrep -u $U >/dev/null 2>&1 && [ $t -lt 60 ]; do sleep 1; t=$((t + 1)); done
    pkill -9 -u $U 2>/dev/null
  fi
  for p in $(spike_softnets); do kill -9 "$p" 2>/dev/null; done
  sleep 1
}

run_variant() {  # $1 = A, B or B2
  label=$1; sv=${1%2}; sess=
  [ "$label" = B2 ] && sess=session
  step "Variant $label"
  if [ "$(queue_state)" = active ]; then
    say "the taskbox queue is active again (resumed by someone, or by an update); skipping $label so no job's VM is crowded out."
    eval "RES_$label='not run: the queue was resumed meanwhile'"; return
  fi
  if [ "$(vms_running)" -ne 0 ]; then
    say "a VM started meanwhile (not from the queue, which is paused); skipping $label."
    eval "RES_$label='not run: another VM was running'"; return
  fi
  write_plist "$sv" "$sess" > $PLIST
  chown root:wheel $PLIST; chmod 644 $PLIST
  if ! plutil -lint $PLIST >/dev/null; then eval "RES_$label='fails: plist invalid (a bug in the spike)'"; return; fi
  : > $VLOG/loop.out; : > $VLOG/loop.err; : > $VLOG/vm.log; chown $U $VLOG/loop.out $VLOG/loop.err $VLOG/vm.log
  DAEMON=1
  if ! launchctl bootstrap system $PLIST 2>&1; then eval "RES_$label='fails: launchctl would not load the daemon'"; stop_spike_processes; return; fi
  say "daemon started as $U; waiting (up to 6 minutes) for it to finish."
  sleep 3; t=0
  while launchctl print system/$LABEL 2>/dev/null | grep -q "state = running"; do
    [ $((t % 30)) -eq 0 ] && say "waiting: the VM is starting or running ($t s)"
    if [ "$t" -ge 360 ]; then say "took longer than 6 minutes; stopping it."; break; fi
    sleep 5; t=$((t + 5))
  done
  stop_spike_processes
  say "--- variant $label output"; cat $VLOG/loop.out $VLOG/loop.err; say "--- end"
  ip=$(grep -o 'SPIKE_IP=[0-9.]*' $VLOG/loop.out | head -1 | cut -d= -f2)
  alive=$(grep -o 'SPIKE_ALIVE=[a-z]*' $VLOG/loop.out | head -1 | cut -d= -f2)
  guest=$(grep -o 'SPIKE_GUEST=[a-z]*' $VLOG/loop.out | head -1 | cut -d= -f2)
  if [ -n "$ip" ] && [ "$alive" != yes ]; then
    r="fails: tart run had already exited when the IP ($ip) came back, so the IP proves nothing; last vm.log line: $(tail -1 $VLOG/vm.log 2>/dev/null | cut -c1-140)"
  elif [ -n "$ip" ]; then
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
  local ours=0
  if dscl . -read /Users/$U >/dev/null 2>&1; then is_ours && ours=1; elif [ "$CREATED" = 1 ]; then ours=1; fi
  stop_spike_processes
  rm -f $PLIST $SUDOERS "$SUDOERS.tmp"
  if [ "$ours" = 1 ]; then
    if dscl . -read /Users/$U >/dev/null 2>&1; then
      sysadminctl -deleteUser $U >/dev/null 2>&1
      if dscl . -read /Users/$U >/dev/null 2>&1; then dscl . -delete /Users/$U 2>/dev/null; fi
    fi
    rm -rf /Users/$U
  fi
  rm -rf $WORK $VLOG
}

cleanup() {
  trap '' INT TERM HUP PIPE          # a second ^C, or a closed window, must not stop the cleanup
  set +e; set +u
  echo ""; echo "== Putting everything back ($(date +%H:%M:%S))"
  if [ "$CREATED" = 1 ] || [ "$DAEMON" = 1 ] || [ -e "$PLIST" ] || [ -e "$SUDOERS.tmp" ] || [ -e "$WORK" ]; then cleanup_account; fi
  left=""
  if [ "$CREATED" = 1 ]; then
    dscl . -read /Users/$U >/dev/null 2>&1 && left="$left account"
    [ -e /Users/$U ] && left="$left home"
  fi
  [ -e $PLIST ] && left="$left daemon-plist"
  [ "$CREATED" = 1 ] && [ -e $SUDOERS ] && left="$left sudoers-line"
  [ -n "$(spike_softnets)" ] && left="$left softnet-process"
  launchctl print system/$LABEL >/dev/null 2>&1 && left="$left loaded-daemon"
  if [ -n "$left" ]; then
    echo "LEFT BEHIND:$left. Remove with: sudo launchctl bootout system/$LABEL; sudo pkill -9 -f $SNCOPY; sudo rm -f $PLIST $SUDOERS; sudo sysadminctl -deleteUser $U; sudo rm -rf /Users/$U $WORK"
  else
    echo "Removed: account, home, daemon, Softnet copy, sudoers line. Nothing of the spike is left."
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
  trap '' PIPE                       # if the log's tee goes, a write fails instead of killing this shell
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

  # taskbox's own first: the jobs' Tart and Softnet. Softnet is copied for the spike (its folder is root's
  # and the service's only), so the sudoers line names the spike's file, never the box's setuid one.
  TART=; SOFTNET=
  for t in /opt/taskbox/bin/tart.app/Contents/MacOS/tart /opt/homebrew/bin/tart /usr/local/bin/tart; do
    if [ -z "$TART" ] && [ -x "$t" ]; then TART=$t; fi
  done
  for t in /opt/taskbox/softnet/softnet /opt/taskbox/bin/softnet /opt/homebrew/bin/softnet /usr/local/bin/softnet; do
    if [ -z "$SOFTNET" ] && [ -f "$t" ]; then SOFTNET=$t; fi
  done
  [ -x "${TART:-}" ] || fail "tart isn't in /opt/taskbox/bin, /opt/homebrew/bin or /usr/local/bin." "tell me where it is: the spike must use the tart the box's jobs use."
  [ -f "${SOFTNET:-}" ] || fail "softnet isn't in /opt/taskbox, /opt/homebrew/bin or /usr/local/bin." "tell me where it is."
  TARTDIR=$(dirname "$TART")
  say "tart: $TART ($("$TART" --version 2>&1 | head -1))"; say "softnet: $SOFTNET (copied to $SNCOPY for the spike)"

  if dscl . -read /Users/$U >/dev/null 2>&1; then
    if is_ours; then
      say "A $U account from an earlier run is still here. It is marked as ours, so it is removed first."
      cleanup_account
    else
      fail "an account called $U exists and is not from this spike." "ask the owner; this script won't delete an account it didn't make."
    fi
  fi
  [ -e /Users/$U ] && fail "/Users/$U exists with no account behind it." "look at it, and remove it by hand if it is an old spike's: this script won't delete a folder it didn't make."
  [ -e "$SUDOERS" ] && fail "$SUDOERS exists already." "look at it, and remove it by hand if it is an old spike's."

  # An existing macOS image to clone: nothing is pulled.
  CANDS=$(for v in /Users/*/.tart/vms/*; do if [ -f "$v/config.json" ] && grep -q '"os" *: *"darwin"' "$v/config.json"; then echo "$v"; fi; done 2>/dev/null)
  if [ -n "${SRC_VM:-}" ]; then
    SRC=$SRC_VM
  else
    n=$(printf '%s' "$CANDS" | grep -c . || true)
    [ "$n" -ge 1 ] || fail "no local macOS image found under /Users/*/.tart/vms." "pass one with SRC_VM=<path> (a folder with config.json and disk.img, such as one in the service's ~/.tart/cache/OCIs); the spike clones, it doesn't download."
    if [ "$n" -ne 1 ]; then say "Several macOS images found:"; say "$CANDS"; fail "I won't guess which one." "run again with: ... | sudo SRC_VM=<one of the paths above> bash"; fi
    SRC=$CANDS
  fi
  { [ -f "$SRC/config.json" ] && [ -f "$SRC/disk.img" ]; } || fail "$SRC is not a Tart VM folder (config.json and disk.img)." "check the path."
  say "image to clone: $SRC ($(du -sh "$SRC" 2>/dev/null | cut -f1) on disk)"
  [ "$(stat -f %d "$SRC")" = "$(stat -f %d /Users)" ] || fail "the image and /Users are on different volumes, so it can't be cloned for free." "tell me; the spike would need a real copy."
  free_gb=$(df -g /Users | awk 'NR==2{print $4}'); [ "${free_gb:-0}" -ge 20 ] || fail "only ${free_gb}GB free; the clone's changes need room." "free up 20GB."

  ctl=$(queue_state)
  [ -n "$ctl" ] || fail "can't read the queue state from $CTRL." "run 'sudo taskbox status' and fix what it says first."
  say "queue state: $ctl"
  say "All checks passed."

  # ---------------------------------------------------------------- pause the queue, wait for jobs
  step "Pausing the taskbox queue"
  if [ "$ctl" = active ]; then
    PAUSED_BY_US=1                    # set first: if interrupted mid-pause, cleanup resumes
    if ! "$TB" pause --reason "spike 1, Tart test, back soon"; then
      [ "$(queue_state)" = active ] && PAUSED_BY_US=0   # it didn't pause, so it is never resumed on the way out
      fail "taskbox pause failed." "read what it said above; nothing else was changed."
    fi
  else
    say "The queue is already '$ctl', so it takes no new jobs. I leave it as it is and won't resume it."
  fi
  # Quiet means: no Tart process of any account (a job between its clone and its VM runs tart too) for a
  # full minute and, where the loop reports it, every slot has reached the pause (controlEmpty = control's gen).
  waited=0; quiet=0
  while :; do
    n=$(vms_running); t=$(tarts_running)
    gen=$(grep -o '"gen" *: *[0-9]*' "$CTRL" 2>/dev/null | head -1 | grep -o '[0-9]*$')
    slots=paused
    for f in /Users/*/.taskbox/*/loop-state.json; do
      [ -f "$f" ] || continue
      e=$(grep -o '"controlEmpty" *: *[0-9]*' "$f" 2>/dev/null | head -1 | grep -o '[0-9]*$')
      if [ -n "$e" ] && [ "$e" != "${gen:-none}" ]; then slots=busy; fi
    done
    if [ "$n" -eq 0 ] && [ "$t" -eq 0 ] && [ "$slots" = paused ]; then quiet=$((quiet + 5)); else quiet=0; fi
    [ "$quiet" -ge 60 ] && break
    [ $((waited % 30)) -eq 0 ] && say "waiting: $n VM(s), $t tart process(es), slots $slots (jobs finishing); no new ones start. ^C stops and puts everything back."
    [ "$waited" -ge 1800 ] && fail "the box wasn't quiet for a minute within 30 minutes." "run 'taskbox status' to see which job; run this again when it is done."
    sleep 5; waited=$((waited + 5))
  done
  say "done: no VMs or tart processes for a minute, so both macOS VM slots are free."

  # ---------------------------------------------------------------- the throwaway account
  step "Making the throwaway account $U"
  pw=$(uuidgen)
  CREATED=1
  sysadminctl -addUser $U -fullName "$MARK" -password "$pw" -home /Users/$U >/dev/null 2>&1
  dscl . -read /Users/$U >/dev/null 2>&1 || fail "couldn't make the account." "nothing else was changed; read the log."
  is_ours || fail "the new account doesn't carry the spike's mark." "read the log."
  dscl . -create /Users/$U IsHidden 1
  mkdir -p /Users/$U/.tart/vms; chown $U:staff /Users/$U /Users/$U/.tart /Users/$U/.tart/vms
  chmod 700 /Users/$U                # the clone holds what the image holds: no other account reads it
  sudo -n -u $U /bin/test -x "$TART" || fail "$U can't run $TART." "tell me; the spike needs a tart every account can run."
  say "account: $(id $U)  (hidden, not an admin, never logged in)"
  say "GUI session for $U: $(launchctl print gui/$(id -u $U) 2>&1 | head -1)"
  step "Cloning the image (copy-on-write, no extra disk)"
  cp -c -R "$SRC" /Users/$U/.tart/vms/spike1-vm || fail "clone failed." "read the log; the account is removed automatically."
  # A new MAC address: the copy has the image's, and an old DHCP lease for it would let 'tart ip' answer for a VM that never booted.
  TART_HOME=/Users/$U/.tart "$TART" set spike1-vm --random-mac || fail "tart set --random-mac failed." "read the log; everything is removed automatically."
  chown -R $U:staff /Users/$U/.tart
  # Softnet needs root: passwordless sudo for one root-owned copy and this one account (Softnet's README, option 2).
  mkdir -p $WORK/bin $VLOG; chown root:wheel $WORK $WORK/bin; chmod 755 $WORK $WORK/bin; chown $U:staff $VLOG
  install -o root -g wheel -m 755 "$SOFTNET" "$SNCOPY" || fail "couldn't copy softnet." "removed automatically."
  # Checked before it goes live: a sudoers.d file that doesn't parse breaks sudo for every account. sudo never reads a name with a '.'.
  echo "$U ALL=(root) NOPASSWD: $SNCOPY" > "$SUDOERS.tmp"
  visudo -cf "$SUDOERS.tmp" >/dev/null || fail "the sudoers line is invalid." "removed automatically."
  chown root:wheel "$SUDOERS.tmp"; chmod 440 "$SUDOERS.tmp"
  mv -f "$SUDOERS.tmp" "$SUDOERS" || fail "couldn't put the sudoers line in place." "removed automatically."
  write_loop > $WORK/loop.sh; chown root:wheel $WORK/loop.sh; chmod 755 $WORK/loop.sh
  say "done: account, clone, Softnet copy, sudoers line and loop in place."

  # ---------------------------------------------------------------- the three variants
  for v in A B B2; do run_variant $v; done

  step "Finished"
  exit 0
}

# tee ignores ^C and a closed window (HUP), so it keeps writing the log while main, which gets the
# signal, cleans up. A log that is a symlink is refused.
[ -L "$LOG" ] && { echo "FAILED: $LOG is a symlink. To fix: remove it."; exit 1; }
{ : >> "$LOG" && chmod 644 "$LOG"; } || { echo "FAILED: can't write $LOG. To fix: run it with sudo."; exit 1; }
echo "---- run $(date) ----" >> "$LOG"
main 2>&1 | (trap '' INT HUP; exec tee -a "$LOG")
exit "${PIPESTATUS[0]}"
