#!/bin/sh
# The VM self-test, on the Mac: sh selftest-mac.sh IMAGE, from the kit's folder, as a host job there (release/selftest.sh
# sends the kit with taskbox run --kind host), so as the account that runs the Mac's VMs, with its Tart and images.
# Nothing is installed on the Mac but the image's SIP-on copy (selftest-sip.sh). Each scenario's logs, and what its VM
# knew about taskbox, are copied out of the VM before it is deleted, into out/ (the job's outputs). MODES picks some
# of fresh, upgrade, helper and person (all by default); TART names a Tart other than taskbox's own.
#
# The slot: macOS runs two macOS VMs at once, and the Mac's jobs use them. The self-test pauses the Mac
# (taskbox pause), so no new job starts, waits until fewer than two macOS VMs run, and resumes the Mac at
# the end. A running job is never stopped. A Mac already paused is left alone: the self-test waits.
#
# The lease: each VM is named taskbox-selftest-START-PID-MODE. Every exit, cancel or time limit stops and
# deletes it and resumes the Mac. If even that can't run (the Mac lost power), the next self-test deletes
# any self-test VM older than LEASE_S; the pause it left is the person's to lift (taskbox resume).
set -u
LEASE_S=10800

# lease NAME NOW: whether a VM is a self-test's, and if so whether it is past its lease. --lease-test runs it.
lease() {
  case "$1" in taskbox-selftest-*-*-*) ;; *) echo "not ours"; return ;; esac
  s=${1#taskbox-selftest-}
  s=${s%%-*}
  if [ $(($2 - s)) -gt $LEASE_S ]; then echo past; else echo held; fi
}
if [ "${1:-}" = --lease-test ]; then lease "$2" "$3"; exit 0; fi

IMAGE=${1:?usage: sh selftest-mac.sh IMAGE}
# Taskbox's own Tart (src/shell/setup/tart.ts), the newest if it keeps more than one.
[ -n "${TART:-}" ] || TART=$(/bin/ls -d "$HOME/Library/Application Support/taskbox/tools"/tart-*/tart.app/Contents/MacOS/tart 2>/dev/null | /usr/bin/sort -V | /usr/bin/tail -n 1)
# Tart finds Softnet on PATH, and taskbox's pkg keeps it in its own folder (src/shell/work/tart.ts does the same).
PATH="$(/usr/bin/dirname "${TART:-/}"):/Library/Application Support/Taskbox/network:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH
KIT=$(pwd -P)
OUT="$KIT/out"
MODES=${MODES:-fresh upgrade helper person}
TASKBOX=$(command -v taskbox) || { echo "failed: taskbox isn't on this account's PATH. Run the self-test with release/selftest.sh, as a host job on the Mac."; exit 1; }
[ -n "$TART" ] && [ -x "$TART" ] || { echo "failed: no Tart of taskbox's on this Mac (${TART:-none found}). Run a VM job on it once, so taskbox sets Tart up."; exit 1; }
[ -x "$(command -v softnet)" ] || { echo "failed: no Softnet on this Mac. Install taskbox's pkg on it again."; exit 1; }
[ -x /usr/bin/jq ] || { echo "failed: this Mac has no /usr/bin/jq (macOS 15 or later has it)."; exit 1; }

VM=""
CUR=""
RUN_PID=""
PAUSED=0
NAP=""
cleanup() {
  trap - EXIT INT TERM HUP
  if [ -n "$VM" ]; then
    [ -n "$CUR" ] && keep_logs "$CUR"
    "$TART" stop "$VM" --timeout 30 > /dev/null 2>&1
    [ -n "$RUN_PID" ] && kill "$RUN_PID" 2>/dev/null
    "$TART" delete "$VM" > /dev/null 2>&1 && echo "done: deleted the VM $VM"
  fi
  if [ $PAUSED -eq 1 ]; then
    if "$TASKBOX" resume > /dev/null 2>&1; then echo "done: resumed the Mac"; else echo "failed: the Mac is still paused by the self-test. Type taskbox resume on the Mac."; fi
  fi
  [ -n "${WATCHDOG:-}" ] && kill "$WATCHDOG" 2>/dev/null
  [ -n "$NAP" ] && kill "$NAP" 2>/dev/null
}
trap cleanup EXIT
trap 'echo "failed: stopped before the end"; exit 1' INT TERM HUP
# A hard limit: past it the whole test stops, and cleanup still runs. Long steps run in the background
# and are waited for, since a shell acts on a signal only between commands. The watchdog's own sleep goes
# with it, and holds none of this script's output open, so nothing is left behind once the test ends.
( trap 'kill $s 2>/dev/null; exit 0' TERM; /bin/sleep "${LIMIT_S:-7200}" & s=$!; wait $s && kill -TERM $$ 2>/dev/null ) > /dev/null 2>&1 &
WATCHDOG=$!

ours() { "$TART" list --format json | /usr/bin/jq -r '.[].Name' | /usr/bin/grep '^taskbox-selftest-' || true; }
macos_running() {
  n=0
  for v in $("$TART" list --format json | /usr/bin/jq -r '.[] | select(.Running == true or .State == "running") | .Name'); do
    [ "$("$TART" get "$v" --format json 2>/dev/null | /usr/bin/jq -r '.OS // empty')" = darwin ] && n=$((n + 1))
  done
  echo $n
}
status_json() { "$TASKBOX" status --json 2>/dev/null; }

# 1. Leftovers from a self-test that couldn't clean up.
for v in $(ours); do
  case "$(lease "$v" "$(/bin/date +%s)")" in
    past) "$TART" stop "$v" --timeout 30 > /dev/null 2>&1; "$TART" delete "$v" > /dev/null 2>&1 && echo "done: deleted $v, left by a self-test that couldn't clean up" ;;
  esac
done

# 2. The slot.
said=""
while :; do
  if [ -n "$(ours)" ]; then w="another self-test is running ($(ours | /usr/bin/head -n 1)); this one starts when it ends"
  else
    st=$(status_json)
    word=$(printf '%s' "$st" | /usr/bin/jq -r '.view.self.word // empty')
    case "$word" in
      Paused)
        if [ $PAUSED -eq 1 ]; then w=""
        else w="the Mac is paused; the self-test doesn't use a paused Mac, and starts once it's resumed (taskbox resume)"; fi ;;
      "") w="taskbox status didn't answer; it's asked again in a minute" ;;
      *)
        if [ $PAUSED -eq 0 ]; then
          "$TASKBOX" pause > /dev/null 2>&1 || { echo "failed: taskbox pause refused. Run the self-test as the Mac's account."; exit 1; }
          PAUSED=1
          echo "done: paused the Mac (running jobs go on; no new job starts until the self-test ends)"
        fi
        w="" ;;
    esac
    if [ -z "$w" ] && [ "$PAUSED" -eq 1 ]; then
      n=$(macos_running)
      [ "$n" -lt 2 ] && break
      w="$n macOS VMs are running and macOS allows two; the self-test starts when a job ends"
    fi
  fi
  [ "$w" != "$said" ] && echo "waiting: $w"
  said=$w
  /bin/sleep 60 &
  NAP=$!
  wait $NAP
  NAP=""
done
echo "done: a macOS VM slot is free"

# keep_logs MODE: the mode's logs and what the VM knows about taskbox (selftest-guest.sh collect), into out/MODE.
keep_logs() {
  /bin/mkdir -p "$OUT/$1"
  /bin/cp "$KIT/$1-run.log" "$OUT/$1/tart-run.log" 2>/dev/null
  "$TART" exec "$VM" /bin/sh /tmp/kit/selftest-guest.sh collect "$1" > /dev/null 2>&1 &
  wait $!
  "$TART" exec "$VM" /usr/bin/tar -C "/tmp/kit/logs/$1" -cf - . 2>/dev/null | /usr/bin/tar -xf - -C "$OUT/$1" 2>/dev/null &
  wait $!
  echo "done: kept $1's logs, in out/$1"
}
gone() {
  "$TART" stop "$VM" --timeout 30 > /dev/null 2>&1
  kill "$RUN_PID" 2>/dev/null
  "$TART" delete "$VM" > /dev/null 2>&1 && echo "done: deleted the VM $VM"
  VM=""
  RUN_PID=""
}

# 3. One fresh VM per mode, from the pinned image's SIP-on copy (selftest-sip.sh): the image comes with SIP off, and
# Macs in use have it on.
# Each VM is deleted before the next. person makes its own from the image (selftest-person.sh), under the same lease.
result=0
SIP=""
for mode in $MODES; do
  if [ $mode = person ]; then
    VM="taskbox-selftest-$(/bin/date +%s)-$$-person"
    /bin/mkdir -p "$OUT/person"
    NAME=$VM OUT="$OUT/person" /bin/sh "$KIT/selftest-person.sh" "$IMAGE" "$TART" &
    wait $! || result=1
    VM=""
    continue
  fi
  [ -n "$SIP" ] || SIP=$(/bin/bash "$KIT/selftest-sip.sh" "$IMAGE" "$TART") || { echo "failed: the SIP-on copy of $IMAGE couldn't be made (above)"; exit 1; }
  from=$SIP
  VM="taskbox-selftest-$(/bin/date +%s)-$$-$mode"
  echo "$mode: cloning $from"
  "$TART" clone "$from" "$VM" || { echo "failed: Tart couldn't clone $from. Check that the Mac can pull it."; exit 1; }
  # The image leaves under 10 GB free, where taskbox stops offering work: the clone's disk grows to DISK_GB (sparse,
  # so only what is written takes space); macOS grows its container into it as the VM starts.
  "$TART" set "$VM" --disk-size "${DISK_GB:-100}" || { echo "failed: Tart couldn't grow $VM's disk"; exit 1; }
  "$TART" run "$VM" --no-graphics --no-audio --no-clipboard --net-softnet > "$KIT/$mode-run.log" 2>&1 &
  RUN_PID=$!
  t=0
  until "$TART" exec "$VM" /usr/bin/true > /dev/null 2>&1; do
    t=$((t + 5))
    if [ $t -gt 600 ] || ! kill -0 "$RUN_PID" 2>/dev/null; then echo "failed: the VM didn't start within 10 minutes. Tart said:"; /usr/bin/tail -n 20 "$KIT/$mode-run.log"; exit 1; fi
    [ $t -eq 30 ] && echo "waiting: the VM is starting"
    /bin/sleep 5
  done
  echo "done: $mode VM started"
  free=$("$TART" exec "$VM" /bin/df -g / | /usr/bin/awk 'NR==2{print $4}')
  [ "${free:-0}" -ge 20 ] || { echo "failed: the $mode VM has ${free:-no} GB free after its disk grew; taskbox needs 10"; exit 1; }
  echo "done: $mode VM has $free GB free"
  CUR=$mode
  /usr/bin/tar -C "$KIT" -cf - versions app selftest-guest.sh selftest-allow.swift | "$TART" exec -i "$VM" /bin/sh -c '/bin/rm -rf /tmp/kit && /bin/mkdir /tmp/kit && /usr/bin/tar -xf - -C /tmp/kit' || { echo "failed: the kit couldn't be copied into the VM"; exit 1; }
  # In the background and waited for, so a cancel or the time limit acts at once.
  "$TART" exec "$VM" /bin/sh /tmp/kit/selftest-guest.sh "$mode" &
  wait $! || result=1
  keep_logs "$mode"
  CUR=""
  gone
done
exit $result
