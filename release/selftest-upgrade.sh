#!/bin/sh
# The upgrade test: taskbox installed over a running older taskbox, in throwaway macOS VMs. From a checkout, on a
# Mac that runs VMs with Tart (a box; not inside a VM):
#   release/selftest-upgrade.sh [--old PKG|VERSION] [--new PKG] [--self-update DIR|VERSION] [--image IMAGE] [--tart PATH] [--dry-run]
#   --old   the release installed first: a pkg, or a published version (default: the newest published app release),
#           downloaded from GitHub and checked as the updater checks it (selftest-upgrade.ts)
#   --new   the pkg installed over it (default: the --self-update release's pkg; else one built from this checkout
#           with release/build.sh, signed ad hoc)
#   --self-update DIR|VERSION  also run scenario 3: a signed release, which the old install updates itself to with
#           no pkg. DIR: a folder of the four files the signer publishes (statement.json, its signature, the revoke
#           list, Taskbox-vVERSION.pkg); VERSION: a published release, downloaded from GitHub and checked as --old is.
#           rc.N to rc.N+1 with no build: --old 4.0.0-rc.N --self-update 4.0.0-rc.N+1
#   --dry-run  print the plan and stop: nothing is downloaded, built or started
# Scenarios, each in a fresh VM from IMAGE (its user admin, with sudo without a password, logged in at the screen):
#   1 running: the old release set up, a host job running; the new pkg installed over it. The job isn't cut; once
#     it ends the background process restarts on the new version; no setup step runs again; offers and pairing
#     are kept; the CLI says nothing about another version afterwards.
#   2 stuck:   the old release left mid-setup (waiting on the person); after the new pkg the background process is
#     the new version, setup kept what was done, and finishes on the new version.
#   3 self-update (with --self-update): as 1, but the old install updates itself.
# It uses Tart directly, with VMs named taskbox-upgrade-*, and nothing else of this Mac's: not its taskbox, its
# agent, its other VMs or its Tailscale. Every exit deletes its VM. One runs at a time (a second refuses, naming the
# first's pid). Logs: ~/Library/Logs/taskbox-selftest/upgrade-*, all it says in output.log there too.
# TART: Tart's path (default: tart on PATH). DISK_GB: each VM's disk (default 120: host work needs 50 GB free).
set -u
PATH=/usr/bin:/bin:/usr/sbin:/sbin:$PATH
export PATH
USAGE="usage: release/selftest-upgrade.sh [--old PKG|VERSION] [--new PKG] [--self-update DIR|VERSION] [--image IMAGE] [--tart PATH] [--dry-run]"
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(dirname "$HERE")
PREFIX=taskbox-upgrade
JOB=upgrade-job
OLD="" NEW="" SELF="" DRY=0
IMAGE=${IMAGE:-ghcr.io/cirruslabs/macos-tahoe-base:latest}
TART=${TART:-$(command -v tart || true)}
DISK_GB=${DISK_GB:-120}
while [ $# -gt 0 ]; do
  case "$1" in
    --old | --new | --self-update | --image | --tart)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "$1 needs a value. $USAGE"; exit 2; }
      case "$1" in --old) OLD=$2 ;; --new) NEW=$2 ;; --self-update) SELF=$2 ;; --image) IMAGE=$2 ;; --tart) TART=$2 ;; esac
      shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h | --help) echo "$USAGE"; exit 0 ;;
    *) echo "taskbox's upgrade test doesn't take \"$1\". $USAGE"; exit 2 ;;
  esac
done
is_version() { printf '%s' "$1" | grep -q -E '^v?[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'; }
case "$OLD" in "" | *.pkg) ;; *) is_version "$OLD" || { echo "--old takes a pkg or a version such as 4.0.0-rc.3, not $OLD"; exit 2; } ;; esac
case "$OLD" in *.pkg) [ -f "$OLD" ] || { echo "--old $OLD: there's no such pkg"; exit 2; } ;; esac
[ -z "$NEW" ] || [ -f "$NEW" ] || { echo "--new $NEW: there's no such pkg"; exit 2; }
if [ -n "$SELF" ] && ! is_version "$SELF"; then
  [ -d "$SELF" ] || { echo "--self-update takes a release folder or a version such as 4.0.0-rc.5, not $SELF"; exit 2; }
  for f in statement.json statement.json.sig signers-revokes.json; do
    [ -f "$SELF/$f" ] || { echo "--self-update $SELF: not a release folder (it has no $f). Download the release's four files into it: gh release download vVERSION --repo seams-is/taskbox --pattern 'statement.json*' --pattern signers-revokes.json --pattern 'Taskbox-v*.pkg'"; exit 2; }
  done
  ls "$SELF"/Taskbox-v*.pkg > /dev/null 2>&1 || { echo "--self-update $SELF: not a release folder (it has no Taskbox-vVERSION.pkg)"; exit 2; }
fi
case "$DISK_GB" in "" | *[!0-9]*) echo "DISK_GB must be a number of GB"; exit 2 ;; esac

# One upgrade test at a time on a Mac: a second would fight the first over its VMs. The lock says which runs.
# All it says also goes to output.log in its log folder: no shell redirect of a second run can cut it.
VM="" RUN_PID="" SAMPLER="" WATCHDOG="" WORK="" LOCK="" LOGS=""
vm_down() {
  [ -n "$SAMPLER" ] && kill "$SAMPLER" 2>/dev/null
  SAMPLER=""
  [ -n "$VM" ] || return 0
  "$TART" stop "$VM" --timeout 30 > /dev/null 2>&1
  [ -n "$RUN_PID" ] && kill "$RUN_PID" 2>/dev/null
  "$TART" delete "$VM" > /dev/null 2>&1 && echo "  done: deleted the VM $VM"
  VM="" RUN_PID=""
}
cleanup() {
  trap - EXIT INT TERM HUP
  vm_down
  [ -n "$WATCHDOG" ] && kill "$WATCHDOG" 2>/dev/null
  [ -z "$WORK" ] || rm -rf "$WORK"
  [ -z "$LOCK" ] || rm -rf "$LOCK"
  [ -z "$LOGS" ] || echo "The logs: $LOGS"
}
if [ $DRY -eq 0 ]; then
  ROOT="$HOME/Library/Logs/taskbox-selftest"
  mkdir -p "$ROOT" || { echo "failed: $ROOT couldn't be made"; exit 1; }
  if ! mkdir "$ROOT/upgrade.lock" 2>/dev/null; then
    pid=$(cat "$ROOT/upgrade.lock/pid" 2>/dev/null) out=$(cat "$ROOT/upgrade.lock/output" 2>/dev/null)
    if [ -z "$pid" ]; then
      echo "failed: another upgrade test is starting on this Mac, or one stopped before it said its pid. If none is running (pgrep -fl selftest-upgrade), delete $ROOT/upgrade.lock and start again."
      exit 1
    elif kill -0 "$pid" 2>/dev/null; then
      echo "failed: another upgrade test is running on this Mac (pid $pid${out:+; it writes to $out}). Wait for it to end: two at once fight over the VMs."
      exit 1
    fi
    # Its test is gone, killed before it could clean up: the lock is taken over.
    rm -rf "$ROOT/upgrade.lock"
    mkdir "$ROOT/upgrade.lock" 2>/dev/null || { echo "failed: another upgrade test started at the same moment: wait for it to end"; exit 1; }
  fi
  LOCK="$ROOT/upgrade.lock"
  echo $$ > "$LOCK/pid"
  trap cleanup EXIT
  trap 'echo "failed: stopped before the end"; exit 1' INT TERM HUP
  LOGS="$ROOT/upgrade-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$LOGS" && mkfifo "$LOGS/.output" || { echo "failed: $LOGS couldn't be made"; exit 1; }
  echo "$LOGS/output.log" > "$LOCK/output"
  # tee ignores the signals that stop the test, so it still writes what cleanup says.
  ( trap '' INT TERM HUP; exec tee "$LOGS/output.log" < "$LOGS/.output" ) &
  exec > "$LOGS/.output" 2>&1
  rm -f "$LOGS/.output"
fi

# The plan, said before anything is done.
if [ -z "$OLD" ]; then old_is="the newest published app release, downloaded from GitHub and checked as the updater checks it"
elif [ -f "$OLD" ]; then old_is="$OLD"
else old_is="v${OLD#v}, downloaded from GitHub and checked as the updater checks it"; fi
if [ -n "$NEW" ]; then new_is=$NEW
elif [ -n "$SELF" ]; then new_is="the --self-update release's pkg"
else new_is="built from this checkout ($REPO) with release/build.sh, signed ad hoc"; fi
echo "taskbox's upgrade test"
echo "  Tart:  ${TART:-not found}"
echo "  image: $IMAGE, its disk grown to $DISK_GB GB"
echo "  old:   $old_is"
echo "  new:   $new_is"
echo "  1 running: VM $PREFIX-running: old set up, a host job running, new installed over it"
echo "  2 stuck:   VM $PREFIX-stuck: old left mid-setup, new installed over it"
if [ -z "$SELF" ]; then echo "  3 self-update: skipped (give --self-update DIR|VERSION: a signed release)"
elif is_version "$SELF"; then echo "  3 self-update: VM $PREFIX-self: old set up, a host job running, it updates itself to v${SELF#v}, downloaded from GitHub and checked as the updater checks it"
else echo "  3 self-update: VM $PREFIX-self: old set up, a host job running, it updates itself to the release in $SELF"; fi
if [ $DRY -eq 1 ]; then echo "dry run: nothing was downloaded, built or started"; exit 0; fi

[ -n "$TART" ] && [ -x "$TART" ] || { echo "failed: Tart isn't on PATH. Give its path: --tart PATH"; exit 1; }
[ -x /usr/bin/jq ] || { echo "failed: this Mac has no /usr/bin/jq (macOS 15 or later has it)"; exit 1; }
ours=$("$TART" list --format json | /usr/bin/jq -r '.[].Name' | grep "^$PREFIX-" || true)
if [ -n "$ours" ]; then
  echo "failed: the VM $(echo "$ours" | head -n 1) exists: another upgrade test is running, or one couldn't clean up. If none is running, delete it (tart delete NAME) and start again."
  exit 1
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/taskbox-upgrade.XXXXXX")
# A hard limit: past it the test stops, and cleanup still runs.
( sleep "${LIMIT_S:-7200}"; kill -TERM $$ 2>/dev/null ) > /dev/null 2>&1 &
WATCHDOG=$!

say() { printf '%s\n' "$*"; }
FAILED=0
# step NAME FIX CMD...: CMD's output goes to the step's log; its last line is said with done, the log's end with failed.
step() {
  name=$1 fix=$2
  shift 2
  log="$LOGS/$SCEN-$name.log"
  say "  $name ..."
  if "$@" > "$log" 2>&1; then say "  done: $name: $(tail -n 1 "$log")"; return 0; fi
  FAILED=1
  say "  failed: $name. $fix"
  say "  --- the end of its log ($log) ---"
  tail -n 40 "$log" | sed 's/^/  | /'
  say "  ---"
  return 1
}
FIX_BUG="This is a bug in the new release: fix it and build it again."
FIX_TEST="The VM or the test isn't as it should be: the log says what; if it's the test's, fix the test."

# The old and the new pkg.
pkg_version() {
  rm -rf "$WORK/x"
  pkgutil --expand "$1" "$WORK/x" > /dev/null 2>&1 || return 1
  info=$(find "$WORK/x" -name PackageInfo | head -n 1)
  [ -n "$info" ] && xmllint --xpath 'string(/pkg-info/@version)' "$info" 2>/dev/null
}
bun_path() {
  command -v bun && return 0
  want=$(plutil -extract bun.sha256 raw -o - "$REPO/versions.json")
  b="${XDG_CACHE_HOME:-$HOME/Library/Caches}/taskbox-build/bun-$want/bun-darwin-aarch64/bun"
  [ -x "$b" ] && echo "$b"
}
echo "preparing the releases"
# fetch VERSION OUT: a published release downloaded and checked as the updater checks it; says its pkg.
fetch() {
  BUN=$(bun_path) || { echo "failed: fetching a release needs bun: run release/build.sh once (it downloads the pinned bun), or give a pkg or folder" >&2; return 1; }
  line=$(cd "$REPO" && "$BUN" --no-install "$HERE/selftest-upgrade.ts" old ${1:+"$1"} "$2" 2> "$LOGS/fetch-$(basename "$2").log" | tail -n 1)
  pkg=${line#* }
  [ -n "$line" ] && [ -f "$pkg" ] || { cat "$LOGS/fetch-$(basename "$2").log" >&2; echo "failed: the release couldn't be downloaded and checked (above)" >&2; return 1; }
  echo "$pkg"
}
if [ -n "$SELF" ] && is_version "$SELF"; then
  echo "  downloading v${SELF#v} for the self-update and checking it as the updater does ..."
  pkg=$(fetch "$SELF" "$WORK/self") || exit 1
  SELF=$(dirname "$pkg")
fi
[ -n "$NEW" ] || [ -z "$SELF" ] || NEW=$(ls "$SELF"/Taskbox-v*.pkg | head -n 1)
if [ -z "$NEW" ]; then
  xcrun --find swiftc > /dev/null 2>&1 || { echo "failed: building the new release needs Xcode's swiftc. Build it on a Mac with Xcode (release/build.sh OUT) and give --new OUT/Taskbox-vX.pkg"; exit 1; }
  echo "  building the new release from $REPO ..."
  /bin/sh "$HERE/build.sh" "$WORK/new" > "$LOGS/build.log" 2>&1 || { tail -n 30 "$LOGS/build.log"; echo "failed: the new release didn't build (above; $LOGS/build.log)"; exit 1; }
  NEW=$(ls "$WORK"/new/Taskbox-v*.pkg)
fi
if [ -z "$OLD" ] || [ ! -f "$OLD" ]; then
  echo "  downloading the old release and checking it as the updater does ..."
  OLD=$(fetch "$OLD" "$WORK/old") || exit 1
fi
OLD_V=$(pkg_version "$OLD") || { echo "failed: $OLD isn't a pkg this test can read"; exit 1; }
NEW_V=$(pkg_version "$NEW") || { echo "failed: $NEW isn't a pkg this test can read"; exit 1; }
[ "$OLD_V" != "$NEW_V" ] || { echo "failed: the old and the new pkg are both v$NEW_V: the new one must be another version"; exit 1; }
echo "  done: old v$OLD_V ($OLD), new v$NEW_V ($NEW)"

# The VM. gsh: a script on stdin, run in the VM as its user. gx: one command line.
gsh() { "$TART" exec -i "$VM" /bin/sh -s -- "$@"; }
gx() { "$TART" exec "$VM" /bin/sh -c "$1"; }
status_json() { gx '/usr/local/bin/taskbox status --json' 2>/dev/null; }
field() { printf '%s' "$1" | /usr/bin/jq -r "$2 // empty" 2>/dev/null; }
item_state() { field "$(status_json)" ".items[]? | select(.id == \"$JOB\") | .state"; }
# The background process registered, and saved by macOS's background items store (it saves a few seconds later).
registered() { gx '/usr/bin/sudo -n /usr/bin/grep -q is.seams.taskbox.agent /private/var/db/com.apple.backgroundtaskmanagement/BackgroundItems-v*.btm' > /dev/null 2>&1; }
agent_pid() {
  gsh <<'EOF'
/bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.taskbox.agent" 2>/dev/null | /usr/bin/awk '$1 == "pid" && $2 == "=" { print $3; exit }'
EOF
}
# until SECONDS WHAT CMD...: CMD again every 3 s until it succeeds; else says WHAT didn't happen.
until_ok() {
  limit=$1 what=$2
  shift 2
  end=$(($(date +%s) + limit))
  until "$@"; do
    [ "$(date +%s)" -lt $end ] || { echo "$what didn't happen within $limit s"; return 1; }
    sleep 3
  done
}

# boot: the VM started, and its user logged in at the screen.
boot() {
  "$TART" run "$VM" --no-graphics --no-audio --no-clipboard >> "$LOGS/$VM-run.log" 2>&1 &
  RUN_PID=$!
  t=0
  until "$TART" exec "$VM" /usr/bin/true > /dev/null 2>&1; do
    t=$((t + 5))
    if [ $t -gt 600 ] || ! kill -0 "$RUN_PID" 2>/dev/null; then
      echo "the VM didn't start within 10 minutes. macOS runs at most two macOS VMs at once: if two run here, start the test when one ends. Tart said:"
      tail -n 20 "$LOGS/$VM-run.log"
      return 1
    fi
    sleep 5
  done
  console() { [ "$(gx '/usr/bin/stat -f %Su /dev/console')" = "$(gx '/usr/bin/id -un')" ]; }
  until_ok 180 "the image's user logging in at the screen" console
}
# restart: the VM shut down and started again; /var/tmp/upgrade is kept.
restart() {
  "$TART" stop "$VM" --timeout 60 > /dev/null 2>&1 || { echo "Tart couldn't stop $VM"; return 1; }
  wait "$RUN_PID" 2>/dev/null
  boot
}

vm_up() {
  VM="$PREFIX-$1"
  "$TART" clone "$IMAGE" "$VM" || { echo "Tart couldn't clone $IMAGE: check the name, and that this Mac can pull it"; return 1; }
  "$TART" set "$VM" --disk-size "$DISK_GB" || { echo "Tart couldn't grow $VM's disk to $DISK_GB GB"; return 1; }
  boot || return 1
  gx '/usr/bin/sudo -n /usr/bin/true' || { echo "the image's user needs sudo without a password"; return 1; }
  # The disk Tart grew, given to macOS's volume; then host work's 50 GB free.
  gsh <<'EOF' || { echo "the VM's disk couldn't be grown"; return 1; }
part=$(/usr/sbin/diskutil list disk0 | /usr/bin/awk '/ Apple_APFS / { print $NF; exit }')
yes | /usr/bin/sudo -n /usr/sbin/diskutil repairDisk disk0 > /dev/null 2>&1
# repairDisk sometimes grows the container itself: grown again it fails (-69743), so only free space is taken.
/usr/sbin/diskutil list disk0 | /usr/bin/grep -q '(free space)' || exit 0
/usr/bin/sudo -n /usr/sbin/diskutil apfs resizeContainer "$part" 0 > /dev/null
EOF
  free=$(gx "/bin/df -g / | /usr/bin/awk 'NR == 2 { print \$4 }'")
  [ "${free:-0}" -ge 55 ] || { echo "the VM has ${free:-?} GB free, and host work needs 50: give it a bigger disk (DISK_GB)"; return 1; }
  # No release reaches the VM but the two given: the old install can't update itself behind the test's back.
  gsh <<'EOF' || { echo "GitHub couldn't be blocked in the VM"; return 1; }
printf '0.0.0.0 github.com api.github.com objects.githubusercontent.com release-assets.githubusercontent.com\n' | /usr/bin/sudo -n /usr/bin/tee -a /etc/hosts > /dev/null
/usr/bin/sudo -n /usr/bin/dscacheutil -flushcache
/bin/rm -rf /var/tmp/upgrade && /bin/mkdir -p /var/tmp/upgrade
EOF
  "$TART" exec -i "$VM" /bin/sh -c 'cat > /var/tmp/upgrade/old.pkg' < "$OLD" && "$TART" exec -i "$VM" /bin/sh -c 'cat > /var/tmp/upgrade/new.pkg' < "$NEW" || { echo "the pkgs couldn't be copied into the VM"; return 1; }
  # The host job: it runs until the test releases it, so it straddles the install.
  gsh <<'EOF' || return 1
cat > /var/tmp/upgrade/job.sh <<'JOB'
echo "the job started"
n=0
while [ ! -e /var/tmp/upgrade/release ] && [ $n -lt 1800 ]; do sleep 1; n=$((n + 1)); done
[ -e /var/tmp/upgrade/release ] || { echo "the test didn't release the job within 30 minutes"; exit 1; }
echo "the job ran to its end"
JOB
EOF
  echo "$VM runs, $free GB free, GitHub blocked, the pkgs copied in"
}

# What a person's install does: the pkg with Installer's one admin approval (here sudo), then the app registers the agent.
install_pkg() {
  gx "/usr/bin/sudo -n /usr/sbin/installer -pkg /var/tmp/upgrade/$1.pkg -target /" || return 1
  # In Tart's macOS 26 image launchd can't start a background item first registered in this boot ("not a
  # bundle", exit 78) until macOS starts again, after the item is saved. Installs over a saved one need no restart.
  if [ "$1" = old ]; then
    until_ok 60 "Taskbox registering its background process" registered || return 1
    restart || return 1
  fi
  answers() { status_json > /dev/null; }
  until_ok 120 "taskbox answering after the install" answers || return 1
  echo "installed $1.pkg; taskbox answers"
}
set_up() {
  gx '/usr/local/bin/taskbox setup --offer host --yes --later' || return 1
  st=$(status_json)
  [ "$(field "$st" .install)" = installed ] || { echo "setup ended, but taskbox is $(field "$st" .install)"; return 1; }
  echo "set up, offering host jobs; taskbox is v$(field "$st" .version)"
}
# What must survive an install: the Mac's name, its offers, its peers and pairing.
kept() { field "$(status_json)" '{name, offers, peers: [.view.peers[]? | .name], pairing}'; }
start_job() {
  # Before v4.0.0-rc.4 host work from the Mac itself waited on a person's Touch ID, which a VM can't give; that
  # release kept a per-Mac "allow" with no CLI, set here on its socket. A later release refuses it: no harm.
  gsh "$(field "$(status_json)" .name)" <<'EOF'
printf '{"op":"command","event":{"type":"set-host-policy","mac":"%s","policy":"allow"}}\n' "$1" | /usr/bin/nc -U -w 5 "$HOME/Library/Application Support/taskbox/agent.sock"
EOF
  echo
  gx "cd /var/tmp/upgrade && /usr/local/bin/taskbox run --kind host --id $JOB --detach -- /bin/sh /var/tmp/upgrade/job.sh" || return 1
  running() { [ "$(item_state)" = running ]; }
  until_ok 120 "the job running" running || { echo "it is $(item_state)"; return 1; }
  echo "$JOB runs"
}
# Every 2 s, what taskbox says its install is: no setup step may run again.
sample() {
  ( while :; do field "$(status_json)" .install; sleep 2; done ) >> "$LOGS/$SCEN-install-states" 2>/dev/null &
  SAMPLER=$!
}
job_on() {
  pid=$1
  [ -n "$pid" ] || { echo "the background process's pid couldn't be read before the install"; return 1; }
  sleep 30 # a turn of the agent, and the new app opening
  st=$(status_json)
  s=$(field "$st" ".items[]? | select(.id == \"$JOB\") | .state")
  [ "$s" = running ] || { echo "after the install the job is ${s:-gone}, not running: the install cut it"; return 1; }
  [ "$(agent_pid)" = "$pid" ] || { echo "the background process restarted while the job ran (pid $pid, now $(agent_pid))"; return 1; }
  due=$(field "$st" .restartDue)
  [ -z "$due" ] || [ "$due" = "$NEW_V" ] || { echo "taskbox says it restarts on v$due, not v$NEW_V"; return 1; }
  echo "the job still runs, in the same background process (pid $pid)${due:+, which restarts on v$due when it ends}"
}
job_ends() {
  gx '/usr/bin/touch /var/tmp/upgrade/release' || return 1
  # Asked again while taskbox doesn't answer: it may restart as soon as the job ends.
  final() { case "$(item_state)" in done | failed | cancelled | denied) return 0 ;; *) return 1 ;; esac; }
  until_ok 120 "the job ending" final || { s=$(item_state); echo "it is ${s:-missing from the answer}"; return 1; }
  s=$(item_state)
  logs() { gx "/usr/local/bin/taskbox job logs $JOB" > "$LOGS/$SCEN-job.log" 2>&1; }
  until_ok 60 "the job's log being read" logs
  cat "$LOGS/$SCEN-job.log"
  [ "$s" = done ] || { echo "the job ended $s, not done"; return 1; }
  grep -q 'the job ran to its end' "$LOGS/$SCEN-job.log" || { echo "the job's log doesn't reach its end"; return 1; }
  echo "the job ran to its end"
}
# restarted PID SECONDS: the background process is a new one, and says it is the new version.
restarted() {
  pid=$1 limit=$2
  [ -n "$pid" ] || { echo "the background process's pid couldn't be read before the install"; return 1; }
  is_new() { p=$(agent_pid); [ -n "$p" ] && [ "$p" != "$pid" ] && [ "$(field "$(status_json)" .agent)" = "$NEW_V" ]; }
  until_ok "$limit" "the background process restarting on v$NEW_V" is_new && { echo "the background process restarted on v$NEW_V (pid $pid, now $(agent_pid))"; return 0; }
  p=$(agent_pid)
  a=$(field "$(status_json)" .agent)
  if [ "$p" = "$pid" ]; then echo "taskbox's background process is still the one from before the install (pid $pid): an install must restart it on v$NEW_V once no work runs (the version check, PR #108)"
  elif [ -z "$a" ]; then echo "taskbox's background process restarted (pid $pid, now $p) but doesn't say its version: it must answer with agent v$NEW_V (the version check, PR #108)"
  else echo "taskbox's background process restarted (pid $pid, now $p) but is v$a, not v$NEW_V"; fi
  return 1
}
no_skew() {
  out=$(gx '/usr/local/bin/taskbox status' 2>&1)
  echo "$out"
  if printf '%s\n' "$out" | grep -q "background process is"; then echo "the CLI still says the background process is another version"; return 1; fi
  echo "the CLI says nothing about another version"
}
after() {
  ok=0
  [ -n "$SAMPLER" ] && kill "$SAMPLER" 2>/dev/null
  SAMPLER=""
  seen=$(grep -v -x -E "$ALLOWED" "$LOGS/$SCEN-install-states" | sort -u)
  [ -z "$seen" ] || { echo "taskbox's install went through $(echo $seen) during the upgrade: a setup step ran again"; ok=1; }
  st=$(status_json)
  [ -z "$(field "$st" .steps)" ] || { echo "taskbox shows setup steps after the upgrade"; ok=1; }
  # An offer the new version adds (v4.0.0-rc.4's ask, off: pairing is the consent) isn't a change; one kept is.
  field "$(status_json)" '{name, offers, peers: [.view.peers[]? | .name], pairing}' |
    /usr/bin/jq --slurpfile b "$LOGS/$SCEN-kept.before" '.offers |= with_entries(select(.key as $k | $b[0].offers | has($k)))' > "$LOGS/$SCEN-kept.after"
  diff "$LOGS/$SCEN-kept.before" "$LOGS/$SCEN-kept.after" || { echo "the name, offers, peers or pairing changed (< before, > after)"; ok=1; }
  v=$(gx '/usr/local/bin/taskbox version')
  [ "$v" = "$NEW_V" ] || { echo "taskbox version says $v, not $NEW_V"; ok=1; }
  a=$(gx '/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/Taskbox.app/Contents/Info.plist')
  [ "$a" = "$NEW_V" ] || { echo "the app is v$a, not v$NEW_V"; ok=1; }
  no_skew > "$LOGS/$SCEN-status.txt" || { cat "$LOGS/$SCEN-status.txt"; ok=1; }
  [ $ok -eq 0 ] && echo "set up throughout; name, offers and pairing kept; v$NEW_V; the CLI says nothing about another version"
  return $ok
}
# Scenario 2: setup asked what the Mac offers and was told; it waits on the person's yes to the account.
stuck() {
  out=$(gx '/usr/local/bin/taskbox setup --offer host' 2>&1)
  echo "$out"
  st=$(status_json)
  [ "$(field "$st" .install)" = setting-up ] || { echo "taskbox is $(field "$st" .install), not setting up"; return 1; }
  field "$st" .steps > "$LOGS/$SCEN-steps.before"
  echo "taskbox v$OLD_V waits mid-setup: $(field "$st" '[.steps[] | "\(.step) \(.state)"] | join(", ")')"
}
resumed() {
  st=$(status_json)
  i=$(field "$st" .install)
  case "$i" in
    installed) echo "the new version came out set up" ;;
    setting-up)
      [ "$(field "$st" '.steps[] | select(.step == "offers") | .state')" = done ] || { echo "the offers step isn't done any more: the person would be asked again"; return 1; }
      [ "$(field "$st" .offers.host)" = true ] || { echo "the offers were lost: host isn't offered any more"; return 1; }
      gx '/usr/local/bin/taskbox setup --yes --later' || { echo "setup didn't finish on v$NEW_V"; return 1; }
      [ "$(field "$(status_json)" .install)" = installed ] || { echo "setup ended, but taskbox isn't set up"; return 1; }
      echo "setup kept what was done and finished on v$NEW_V" ;;
    *) echo "taskbox is $i after the install"; return 1 ;;
  esac
  no_skew > "$LOGS/$SCEN-status.txt" || { cat "$LOGS/$SCEN-status.txt"; return 1; }
  echo "set up on v$NEW_V; the CLI says nothing about another version"
}
self_update() {
  /usr/bin/tar -C "$SELF" -cf - . | "$TART" exec -i "$VM" /bin/sh -c '/bin/mkdir -p /var/tmp/upgrade/release-dir && /usr/bin/tar -xf - -C /var/tmp/upgrade/release-dir' || return 1
  gx '/usr/local/bin/taskbox update --from /var/tmp/upgrade/release-dir'
}

RESULTS=""
result() { if [ $FAILED -eq 0 ]; then RESULTS="$RESULTS
  $1: passed"; else RESULTS="$RESULTS
  $1: failed"; fi; }

echo "scenario 1: v$NEW_V's pkg over v$OLD_V set up, with a host job running"
SCEN=running FAILED=0 ALLOWED=installed
if step vm "$FIX_TEST" vm_up running && step old "v$OLD_V didn't install: the log says why." install_pkg old && step setup "v$OLD_V didn't set up in the VM." set_up; then
  kept > "$LOGS/$SCEN-kept.before"
  if step job "A host job didn't start on v$OLD_V." start_job; then
    PID=$(agent_pid)
    sample
    step new "$FIX_BUG" install_pkg new &&
      step job-kept "$FIX_BUG An install must never cut running work." job_on "$PID" &&
      step job-ends "$FIX_BUG" job_ends &&
      step restart "$FIX_BUG" restarted "$PID" 180
    step after "$FIX_BUG" after
  fi
fi
vm_down
result "1 running"

echo "scenario 2: v$NEW_V's pkg over v$OLD_V left mid-setup"
SCEN=stuck FAILED=0 ALLOWED=installed
if step vm "$FIX_TEST" vm_up stuck && step old "v$OLD_V didn't install: the log says why." install_pkg old && step stuck "v$OLD_V's setup didn't stop where the test leaves it." stuck; then
  PID=$(agent_pid)
  step new "$FIX_BUG" install_pkg new && step restart "$FIX_BUG A Mac stuck in setup must still come to the new version." restarted "$PID" 180 && step resumed "$FIX_BUG" resumed
fi
vm_down
result "2 stuck"

if [ -n "$SELF" ]; then
  NEW_V=$(/usr/bin/jq -r .version "$SELF/statement.json")
  echo "scenario 3: v$OLD_V updates itself to v$NEW_V, with a host job running"
  SCEN=self FAILED=0 ALLOWED='installed|updating'
  if step vm "$FIX_TEST" vm_up self && step old "v$OLD_V didn't install: the log says why." install_pkg old && step setup "v$OLD_V didn't set up in the VM." set_up; then
    kept > "$LOGS/$SCEN-kept.before"
    if step job "A host job didn't start on v$OLD_V." start_job; then
      PID=$(agent_pid)
      sample
      step update "$FIX_BUG" self_update &&
        step job-kept "$FIX_BUG An update must never cut running work." job_on "$PID" &&
        step job-ends "$FIX_BUG" job_ends &&
        step restart "$FIX_BUG" restarted "$PID" 300
      step after "$FIX_BUG" after
    fi
  fi
  vm_down
  result "3 self-update"
else
  RESULTS="$RESULTS
  3 self-update: skipped (no --self-update DIR|VERSION)"
fi

echo "summary:$RESULTS"
case "$RESULTS" in *": failed"*) echo "selftest upgrade: failed"; exit 1 ;; esac
echo "selftest upgrade: passed"
exit 0
