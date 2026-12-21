#!/bin/sh
# The VM self-test, inside a fresh macOS VM: sh selftest-guest.sh fresh|upgrade, from the kit's folder
# (selftest-kit.ts collected the release run's pkgs into it; selftest-mac.sh copied it in). It runs as the image's user, the one logged in at
# the VM's screen, which needs sudo without a password. sudo installer stands in for the person who opens the
# pkg and approves it in Installer.app; after that only scenario 8's own checks use sudo.
#   fresh:   1 the candidate's pkg on a fresh Mac, 4 commands, 6 the user's environment, 7 Remove
#   upgrade: the last published release installed from its pkg and set up, then 2 the candidate's pkg
#            over it, the agent restarting on the new app by itself, 4 commands
#   helper:  in a VM with SIP on (selftest-sip.sh), 8 the host helper: the candidate's pkg offering host jobs,
#            the helper allowed in Login Items and answering, then another binary in its place refused by
#            macOS (its spawn constraint), taskbox saying so, and the helper back once the pkg is installed again
# The pkgs are the release run's own, Developer ID signed and notarized; the guest checks that too.
# Each mode runs in a copy of the image with SIP on (selftest-sip.sh), as Macs in use have it.
# Every step prints done or failed; a failed step prints what to do and the end of its log. The last line
# is "selftest MODE: passed" or "selftest MODE: failed".
set -u

# Shims for tools people install their own copies of, first on the new user's PATH, as Homebrew's are.
# taskbox calls tools by full path, so none of these may ever run during taskbox's own steps.
SHIMS="ssh scp sftp ssh-keygen ssh-add git gh curl tar bun tart node python3 security"

# --env-snapshot: what a user's environment looks like, for scenario 6 (and the unit test).
env_snapshot() {
  echo "PATH=$PATH"
  for c in $SHIMS sudo; do echo "which $c=$(command -v "$c" 2>/dev/null)"; done
  for f in "$HOME/.ssh" "$HOME/.ssh"/* "$HOME/.ssh"/.[!.]* "$HOME/.zshrc" "$HOME/.zprofile" "$HOME/.zshenv" "$HOME/.bash_profile" "$HOME/.profile" "$HOME/.gitconfig" \
    /etc/paths /etc/paths.d/* /etc/zshrc /etc/zprofile /etc/zshenv /etc/profile /etc/ssh/ssh_config /etc/ssh/ssh_config.d/*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    if [ -f "$f" ]; then echo "file $f $(/usr/bin/stat -f '%Su:%Sg %Lp' "$f") $(/usr/bin/shasum -a 256 "$f" | /usr/bin/cut -c1-64)"
    else echo "other $f $(/usr/bin/stat -f '%HT %Su:%Sg %Lp' "$f")"; fi
  done
}
if [ "${1:-}" = --env-snapshot ]; then env_snapshot; exit 0; fi
# --upgrade-diff BEFORE AFTER: the app's snapshots from before and after the upgrade (app_snapshot), compared; exit 0
# when they match. The one change allowed: the pkg's postinstall now sets binding.json's group to wheel, where an
# older pkg left its folder's group (admin). Its owner, mode and hash are still compared.
upgrade_diff() {
  was=$1
  if /usr/bin/grep -q '^binding [^: ]*:wheel ' "$2" && ! /usr/bin/grep -q '^binding [^: ]*:wheel ' "$1"; then
    /usr/bin/sed -E 's/^(binding [^: ]+):[^ ]+ /\1:wheel /' "$1" > "$1.wheel"
    echo "binding.json's group became wheel, as the pkg now sets it"
    was=$1.wheel
  fi
  /usr/bin/diff "$was" "$2"
}
if [ "${1:-}" = --upgrade-diff ]; then upgrade_diff "$2" "$3"; exit $?; fi

PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH

say() { printf '%s\n' "$*"; }
# step NAME FIX CMD...: runs CMD with its output in the step's log.
step() {
  name=$1 fix=$2
  shift 2
  say "  $name ..."
  if "$@" > "$LOGS/$name.log" 2>&1; then say "  done: $name"; return 0; fi
  FAILED=1
  say "  failed: $name. $fix"
  say "  --- the end of $name's log ($LOGS/$name.log) ---"
  /usr/bin/tail -n 60 "$LOGS/$name.log" | /usr/bin/sed 's/^/  | /'
  say "  ---"
  return 1
}

# Scenario 6: the person's environment is as it was, and no shim ran.
shims_for_me() {
  /bin/mkdir -p "$HOME/shims"
  for s in $SHIMS; do
    printf '#!/bin/sh\necho "%s $*" >> "%s/shim-calls.log"\n[ -x "/usr/bin/%s" ] && exec "/usr/bin/%s" "$@"\nexit 127\n' "$s" "$HOME" "$s" "$s" > "$HOME/shims/$s"
    /bin/chmod 755 "$HOME/shims/$s"
  done
  printf 'export PATH="$HOME/shims:$PATH"\n' >> "$HOME/.zprofile"
  /bin/zsh -l -c "/bin/sh '$KIT/selftest-guest.sh' --env-snapshot" > "$LOGS/env.before" 2>&1 && /bin/cat "$LOGS/env.before"
}
env_same() {
  /bin/zsh -l -c "/bin/sh '$KIT/selftest-guest.sh' --env-snapshot" > "$LOGS/env.after" 2>&1
  if ! /usr/bin/diff "$LOGS/env.before" "$LOGS/env.after"; then echo "the environment changed (< before, > after)"; return 1; fi
  if [ -s "$HOME/shim-calls.log" ]; then echo "taskbox ran tools by name, not by full path:"; /bin/cat "$HOME/shim-calls.log"; return 1; fi
  echo "PATH, which ssh and the rest, ~/.ssh and the shell files are as they were; no shim ran"
}

# The app: the image's user is the one logged in, as a person who installs taskbox is.
TB=/usr/local/bin/taskbox
# Where the pkg put the app: ~/Applications for a standard account, else /Applications (src/shell/setup/postinstall).
find_app() { APP=$HOME/Applications/Taskbox.app; [ -d "$APP" ] || APP=/Applications/Taskbox.app; }
find_app
SUPPORT="/Library/Application Support/Taskbox"
CRASH='TypeError|ReferenceError|SyntaxError|RangeError|is not a function|undefined|NaN|\[object |^ *at .*\.ts:[0-9]|agents fix it|Segmentation fault|panic:'
app_version() { /usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist" 2>/dev/null; }
tb_view() { "$TB" status --json 2>/dev/null; }
# wait_for VERSION: until taskbox runs VERSION from the installed app and isn't updating (5 minutes at most).
wait_for() {
  end=$(($(/bin/date +%s) + 300))
  while :; do
    v=$(tb_view)
    got=$(printf '%s' "$v" | /usr/bin/jq -r '.version // empty' 2>/dev/null)
    st=$(printf '%s' "$v" | /usr/bin/jq -r '.install // empty' 2>/dev/null)
    [ "$got" = "$1" ] && [ "$st" = installed ] && [ "$(app_version)" = "$1" ] && { echo "taskbox runs v$1 from $APP"; return 0; }
    [ "$(/bin/date +%s)" -gt $end ] && { echo "after 5 minutes taskbox shows v${got:-?} ($st) and the app is v$(app_version), not v$1"; "$TB" status 2>&1 | /usr/bin/tail -n 30; /usr/bin/tail -n 40 "$HOME/Library/Logs/taskbox/agent.log" 2>/dev/null; return 1; }
    /bin/sleep 5
  done
}
# pkg_install PKG: as the person does it, with Installer's one admin approval (here sudo installer).
pkg_install() {
  /usr/bin/sudo -n /usr/sbin/installer -pkg "$1" -target / || return 1
  find_app
}
# What Installer and Gatekeeper ask of the pkg: Developer ID Installer, notarized (the ticket stapled, so no network).
pkg_trusted() {
  /usr/sbin/pkgutil --check-signature "$1" || return 1
  /usr/sbin/spctl --assess --type install "$1" || { echo "Gatekeeper refuses $1"; return 1; }
}
# Scenario 1's checks: what the pkg placed, whose it is, and that the app alone registered the agent.
placed_right() {
  ok=0
  me=$(/usr/bin/id -un)
  [ "$(/usr/bin/stat -f %Su "$APP")" = "$me" ] || { echo "$APP is $(/usr/bin/stat -f %Su "$APP")'s, not $me's, so it couldn't update itself"; ok=1; }
  b="$SUPPORT/binding.json"
  [ "$(/usr/bin/stat -f '%Su:%Sg %Lp' "$b")" = "root:wheel 644" ] || { echo "$b is $(/usr/bin/stat -f '%Su:%Sg %Lp' "$b" 2>&1), not root:wheel 644"; ok=1; }
  [ "$(/usr/bin/jq -r .uid "$b")" = "$(/usr/bin/id -u)" ] || { echo "$b names uid $(/usr/bin/jq -r .uid "$b"), not this user's"; ok=1; }
  sn="$SUPPORT/network/softnet"
  [ "$(/usr/bin/sudo -n /usr/bin/stat -f '%Su:%Sg %Mp%Lp' "$sn")" = "root:wheel 4755" ] || { echo "$sn is $(/usr/bin/sudo -n /usr/bin/stat -f '%Su:%Sg %Mp%Lp' "$sn" 2>&1), not root:wheel 4755"; ok=1; }
  [ "$(/usr/bin/stat -f '%Su %Lp' "$SUPPORT/network")" = "root 700" ] || { echo "$SUPPORT/network is $(/usr/bin/stat -f '%Su %Lp' "$SUPPORT/network"), not root's at 700"; ok=1; }
  /bin/ls -led "$SUPPORT/network" | /usr/bin/grep -q " user:$me allow search\$" || { echo "$SUPPORT/network doesn't let $me (alone) open it: $(/bin/ls -led "$SUPPORT/network")"; ok=1; }
  [ ! -e "$SUPPORT/softnet" ] || { echo "the old Softnet folder, $SUPPORT/softnet, is still there"; ok=1; }
  [ -z "$(/usr/bin/sudo -n /bin/ls -A "$SUPPORT" | /usr/bin/grep '^held-app\.')" ] || { echo "the postinstall left a held copy of the app in $SUPPORT"; ok=1; }
  [ "$(/usr/bin/readlink "$TB")" = "$APP/Contents/Helpers/taskbox" ] || { echo "$TB links to $(/usr/bin/readlink "$TB")"; ok=1; }
  for d in /._Applications /._Library /._usr; do [ ! -e "$d" ] || { echo "the pkg left $d"; ok=1; }; done
  [ ! -e "$HOME/Library/LaunchAgents/is.seams.taskbox.agent.plist" ] || { echo "a plist of taskbox's own is in ~/Library/LaunchAgents: only the app registers the agent"; ok=1; }
  /usr/sbin/pkgutil --pkg-info is.seams.taskbox || ok=1
  [ $ok -eq 0 ] && echo "the app is $me's, the account record root's, Softnet root's and setuid in root's folder that only $me may open, the CLI linked"
  return $ok
}
# The agent answers once the app has registered it: the postinstall opens the app, and the CLI does if not.
# Running: status answers with a version. Stopped, it still exits 0, saying so ({"stopped":true}).
tb_running() { tb_view | /usr/bin/jq -e '.version // empty' > /dev/null 2>&1; }
agent_answers() {
  end=$(($(/bin/date +%s) + 120))
  until tb_running && /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.taskbox.agent" > "$LOGS/agent.print" 2>&1; do
    [ "$(/bin/date +%s)" -gt $end ] && { echo "taskbox didn't answer from launchd's is.seams.taskbox.agent within 2 minutes of the install"; tb_view; /bin/cat "$LOGS/agent.print"; /usr/bin/tail -n 40 "$HOME/Library/Logs/taskbox/agent.log" 2>/dev/null; return 1; }
    /bin/sleep 2
  done
  # SMAppService's record names the program inside the app's bundle, by bundle ID and relative path.
  { /usr/bin/grep -q "managed_by = com.apple.xpc.ServiceManagement" "$LOGS/agent.print" && /usr/bin/grep -q "program identifier = Contents/Helpers/taskbox" "$LOGS/agent.print" &&
    /usr/bin/grep -q "parent bundle identifier = is.seams.taskbox$" "$LOGS/agent.print"; } || { echo "the agent doesn't run from the app:"; /usr/bin/head -n 30 "$LOGS/agent.print"; return 1; }
  echo "the agent answers, registered by the app (it runs $APP/Contents/Helpers/taskbox)"
}
# --later: the VM has no Tailscale, and no one to sign in to it.
set_up() { "$TB" setup --offer none --yes --later; }
app_commands() {
  want=$1 ok=0
  for c in "status" "help" "version" "status --json" "services"; do
    out=$(/bin/zsh -l -c "taskbox $c" 2>&1)
    code=$?
    echo "\$ taskbox $c  (exit $code)"
    echo "$out"
    [ $code -eq 0 ] || { echo "FAILED: taskbox $c ended with $code"; ok=1; }
    hit=$(printf '%s\n' "$out" | /usr/bin/grep -E -- "$CRASH" | /usr/bin/head -n 3)
    [ -z "$hit" ] || { echo "FAILED: taskbox $c printed: $hit"; ok=1; }
  done
  [ "$("$TB" version)" = "$want" ] || { echo "FAILED: taskbox version isn't $want"; ok=1; }
  return $ok
}
# What an upgrade keeps: the app's owner, the CLI link, the account record, the agent.
app_snapshot() {
  echo "app $(/usr/bin/stat -f '%Su:%Sg' "$APP")"
  echo "link $(/usr/bin/readlink /usr/local/bin/taskbox)"
  b="$SUPPORT/binding.json"
  echo "binding $(/usr/bin/stat -f '%Su:%Sg %Lp' "$b") $(/usr/bin/shasum -a 256 "$b" | /usr/bin/cut -c1-64)"
  /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.taskbox.agent" > /dev/null 2>&1 && echo "loaded is.seams.taskbox.agent"
}
app_install() {
  pkg_install "$(/bin/ls "$KIT"/app/lastgood/Taskbox-v*.pkg)" && agent_answers && set_up && wait_for "$APPFROM"
}
# The candidate's pkg over the running release: the agent restarts on the new app by itself.
app_update() {
  pkg_install "$CAND_PKG" || return 1
  wait_for "$CANDIDATE" || return 1
  /usr/bin/codesign --verify --deep --strict "$APP" || { echo "after the update $APP's signature doesn't hold"; return 1; }
  app_snapshot > "$LOGS/app.after"
  upgrade_diff "$LOGS/app.before" "$LOGS/app.after" || { echo "the upgrade changed these (< before, > after)"; return 1; }
  echo "the app's owner, the CLI link, the account record and the agent are as before the upgrade"
}
# Scenario 7: Remove's last part, as the engine opens it (the app with --remove), with sudo standing in for
# macOS's admin prompt. A signed candidate has a real approval key, so Remove asks for Touch ID or the password
# (coreautha's sheet): the password is typed into it as a person types it. A local build's stand-in asks nothing.
# Remove gets 5 minutes; if it is still running then, where it waits is kept (remove-waiting.txt) and it is stopped.
# Afterwards nothing taskbox placed is left, and the report says what went.
REMOVE_LIMIT=300
removed_all() {
  ok=0
  person_tool || return 1
  TASKBOX_SELFTEST_SUDO=1 TASKBOX_REMOVE_REPORT="$LOGS/removed.txt" "$APP/Contents/MacOS/Taskbox" --remove & c=$!
  ( /bin/sleep $REMOVE_LIMIT
    kill -0 $c 2> /dev/null || exit 0
    { /bin/ps -axo user,pid,ppid,lstart,command; /usr/bin/sample $c 3; } > "$LOGS/remove-waiting.txt" 2>&1
    kill $c 2> /dev/null ) & w=$!
  t=0
  while [ $t -lt 60 ] && kill -0 $c 2> /dev/null; do
    if /usr/bin/pgrep -x coreautha > /dev/null; then
      echo "Remove asked for Touch ID or the password after ${t}s: typing the password"
      /bin/sleep 3
      printf '%s\n' "${PASSWORD:-admin}" | "$KIT/allow" type
      break
    fi
    t=$((t + 1)); /bin/sleep 1
  done
  wait $c; r=$?
  { kill $w; wait $w; } 2> /dev/null
  if [ $r -eq 143 ]; then
    echo "Taskbox --remove was still running after ${REMOVE_LIMIT}s, so it was stopped. Where it waited:"
    /usr/bin/grep -i -E 'coreautha|sc_auth|Taskbox' "$LOGS/remove-waiting.txt" | /usr/bin/head -n 20
    /usr/bin/sed -n '/Call graph:/,/Total number in stack/p' "$LOGS/remove-waiting.txt" | /usr/bin/head -n 60
    return 1
  fi
  [ $r -eq 0 ] || { echo "Taskbox --remove ended with $r"; ok=1; }
  /bin/cat "$LOGS/removed.txt" 2>/dev/null || { echo "no report of what was removed"; return 1; }
  for p in "$TB" "$SUPPORT" "$APP" "$HOME/Library/Application Support/taskbox" "$HOME/Library/Logs/taskbox"; do
    if [ -e "$p" ] || [ -L "$p" ]; then echo "still here after Remove: $p"; ok=1; fi
  done
  /usr/sbin/pkgutil --pkg-info is.seams.taskbox > /dev/null 2>&1 && { echo "the installer still records is.seams.taskbox"; ok=1; }
  /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.taskbox.agent" > /dev/null 2>&1 && { echo "launchd still has is.seams.taskbox.agent"; ok=1; }
  # With SIP on, macOS keeps the Trash from being listed (privacy), so the report's word stands for it then.
  if /bin/ls "$HOME/.Trash" > /dev/null 2>&1; then
    /bin/ls "$HOME/.Trash" | /usr/bin/grep -q '^Taskbox' || { echo "Taskbox.app isn't in the Trash"; ok=1; }
  else
    /usr/bin/grep -q '^- Taskbox.app (in the Trash)$' "$LOGS/removed.txt" || { echo "the report doesn't say Taskbox.app went to the Trash"; ok=1; }
  fi
  /usr/bin/grep -q '^- Softnet' "$LOGS/removed.txt" || { echo "the report doesn't name Softnet"; ok=1; }
  /usr/bin/grep -q '^Not removed' "$LOGS/removed.txt" && ok=1
  [ $ok -eq 0 ] && echo "Remove took away the app, the agent, the CLI link, Softnet, the account record, the receipt and this account's files"
  return $ok
}
# Scenario 8: the host helper runs as root only as itself. app/build.sh writes a spawn constraint into its plist
# (its signing identifier and team); macOS enforces launch constraints only with SIP on.
HELPER_LABEL=is.seams.taskbox.host
SWAPPED=/tmp/taskbox-selftest-swapped
sip_on() {
  /usr/bin/csrutil status
  /usr/bin/csrutil status | /usr/bin/grep -q 'status: enabled' || { echo "SIP is off in this VM, so macOS doesn't enforce launch constraints and scenario 8 would prove nothing"; return 1; }
}
# Offering host jobs asks for Touch ID or the password in Taskbox's dialog: the image's known password, PASSWORD
# (admin by default), typed as a person types it, as selftest-person.sh does.
# What a person does at the screen, by accessibility (selftest-allow.swift).
person_tool() { [ -x "$KIT/allow" ] || /usr/bin/xcrun swiftc -O -o "$KIT/allow" "$KIT/selftest-allow.swift"; }
# within SECONDS CMD...: CMD, stopped after SECONDS (exit 124), so a step that waits on something never hangs the run.
within() {
  t=$1; shift
  "$@" & c=$!
  ( /bin/sleep "$t"; kill $c 2> /dev/null ) & w=$!
  wait $c; r=$?
  { kill $w; wait $w; } 2> /dev/null
  [ $r -eq 143 ] && { echo "still waiting after ${t}s: stopped"; return 124; }
  return $r
}
# Host jobs need an account for whole-Mac work, never the person's own: a throwaway one, added in this VM as a
# bare directory record (dscl, which gives it its GeneratedUID), since sysadminctl -addUser can hang in a VM once it
# has assigned the UID.
set_up_host() {
  person_tool || return 1
  if ! /usr/bin/id tbwhole > /dev/null 2>&1; then
    echo "adding the account tbwhole, for whole-Mac work"
    u=/Users/tbwhole
    for kv in "UniqueID 599" "PrimaryGroupID 20" "UserShell /usr/bin/false" "NFSHomeDirectory /var/empty" "RealName taskbox-whole-Mac"; do
      # shellcheck disable=SC2086
      within 30 /usr/bin/sudo -n /usr/bin/dscl . -create $u $kv < /dev/null || { echo "couldn't add the account tbwhole ($kv)"; return 1; }
    done
    /usr/bin/id tbwhole || { echo "the account tbwhole isn't there after dscl"; return 1; }
  fi
  echo "taskbox setup --offer host --yes --later --whole-mac-account tbwhole"
  "$TB" setup --offer host --yes --later --whole-mac-account tbwhole < /dev/null & s=$!
  for _ in $(/usr/bin/seq 60); do /usr/bin/pgrep -x coreautha > /dev/null && break; /bin/sleep 1; done
  /bin/sleep 3
  printf '%s\n' "${PASSWORD:-admin}" | "$KIT/allow" type
  ( /bin/sleep 300; kill $s 2> /dev/null ) & w=$!
  wait $s; r=$?
  { kill $w; wait $w; } 2> /dev/null
  [ $r -eq 143 ] && { echo "taskbox setup was still waiting after 5 minutes, and said nothing more (above). Its status:"; "$TB" status 2>&1; }
  return $r
}
# helper_answers SECONDS: the helper's own client (a copy, so it works while the app's binary is swapped).
# The client, given at most 20 seconds (it gives up by itself after 15, exit 213, when macOS starts nothing).
helper_status() {
  "$KIT/helper.good" status & c=$!
  ( /bin/sleep 20; kill $c 2>/dev/null ) & w=$!
  wait $c; r=$?
  { kill $w; wait $w; } 2> /dev/null
  return $r
}
helper_answers() {
  end=$(($(/bin/date +%s) + $1))
  until helper_status; do [ "$(/bin/date +%s)" -gt $end ] && return 1; /bin/sleep 5; done
}
helper_constraint() {
  p="$APP/Contents/Library/LaunchDaemons/$HELPER_LABEL.plist"
  /usr/bin/plutil -p "$p" | /usr/bin/sed -n '/SpawnConstraint/,/}/p'
  [ "$(/usr/bin/plutil -extract SpawnConstraint.signing-identifier raw -o - "$p" 2>&1)" = "$HELPER_LABEL" ] || { echo "the helper's plist doesn't require the signing identifier $HELPER_LABEL"; return 1; }
  team=$(/usr/bin/codesign -dvv "$HELPER" 2>&1 | /usr/bin/sed -n 's/^TeamIdentifier=\([A-Z0-9]\{10\}\)$/\1/p')
  if [ -n "$team" ]; then
    [ "$(/usr/bin/plutil -extract SpawnConstraint.team-identifier raw -o - "$p" 2>&1)" = "$team" ] || { echo "the helper's plist doesn't require its team, $team"; return 1; }
  elif [ "$CANDIDATE_SIGNED" = 1 ]; then echo "the candidate's helper has no Team ID"; return 1; fi
  /bin/cp "$HELPER" "$KIT/helper.good"
}
# As a person allows it: Login Items, the switch for the app's row (its developer's name on macOS 26; the app's on 27, or when unsigned).
# The admin approval Login Items asks for is set to allow in this throwaway VM, as sudo installer stands in for Installer.
helper_allow() {
  for r in $(/usr/bin/sudo -n /usr/bin/sqlite3 /var/db/auth.db "select name from rules where name like 'com.apple.ServiceManagement.%' or name like 'com.apple.backgroundtaskmanagement.%' or name = 'system.preferences'"); do
    /usr/bin/sudo -n /usr/bin/security authorizationdb write "$r" allow > /dev/null 2>&1 || { echo "couldn't set $r"; return 1; }
  done
  row=$(/usr/bin/codesign -dvv "$APP" 2>&1 | /usr/bin/sed -n 's/^Authority=Developer ID Application: \(.*\) ([A-Z0-9]*)$/\1/p')
  [ -n "$row" ] || row=$(/usr/bin/basename "$APP" .app)
  person_tool || return 1
  # Login Items shows the helper once the app has registered it.
  t=0
  until /usr/bin/sudo -n /usr/bin/sfltool dumpbtm 2> /dev/null | /usr/bin/grep -q "$HELPER_LABEL"; do
    t=$((t + 2)); [ $t -le 60 ] || { echo "the app didn't register the helper within a minute of host jobs being offered"; return 1; }; /bin/sleep 2
  done
  /usr/bin/open "x-apple.systempreferences:com.apple.LoginItems-Settings.extension" || return 1
  "$KIT/allow" switch "$row" "$(/usr/bin/basename "$APP" .app)" || return 1
  helper_answers 120 || { echo "the helper didn't answer within 2 minutes of being allowed"; return 1; }
}
# Another binary, ad hoc signed with the helper's identifier, put where the helper was. While the helper runs, its
# copies come from root's own copy (app/Host/main.swift), so it still answers; once it has stopped, launchd mustn't
# start the other binary (the spawn constraint). Neither may ever run it.
swapped_refused() {
  printf '#include <stdio.h>\n#include <unistd.h>\nint main(void){FILE*f=fopen("%s","a");if(f)fprintf(f,"uid %%d\\n",getuid());return 0;}\n' "$SWAPPED" > "$KIT/swapped.c"
  /usr/bin/clang -o "$KIT/swapped" "$KIT/swapped.c" || return 1
  /usr/bin/codesign --force --sign - --identifier "$HELPER_LABEL" --options runtime "$KIT/swapped" || return 1
  helper_answers 10 > /dev/null || { echo "the helper wasn't running before the swap"; return 1; }
  # macOS's App Management (macOS 27) keeps every process, root included, from writing into a Developer ID app it
  # has opened (deleting still works): then no other binary can take the helper's place, and the swap ends there.
  if ! /bin/cp "$KIT/swapped" "$HELPER.swap" 2> "$KIT/swap.err"; then
    /bin/cat "$KIT/swap.err"
    /usr/bin/grep -q "Operation not permitted" "$KIT/swap.err" || return 1
    : > "$KIT/swap.refused"
    echo "macOS refused to write into the app (App Management), so no other binary can take the helper's place"
    return 0
  fi
  /bin/rm -f "$HELPER.swap" && /bin/rm -f "$HELPER" && /bin/cp "$KIT/swapped" "$HELPER" || return 1
  helper_answers 10 || { echo "with another binary in its place, the running helper stopped answering"; return 1; }
  [ ! -e "$SWAPPED" ] || { echo "the running helper ran the other binary: $(/bin/cat "$SWAPPED")"; return 1; }
  echo "while it runs, the helper runs only its own copy"
  since=$(/bin/date '+%Y-%m-%d %H:%M:%S')
  /usr/bin/sudo -n /usr/bin/pkill -9 -f "Contents/Helpers/taskbox-host\$" 2>/dev/null
  /bin/sleep 1
  helper_status; r=$?
  [ $r -ne 0 ] || { echo "launchd started the helper with another binary in its place"; return 1; }
  [ $r -eq 213 ] || { echo "the client said $r, not 213 (macOS started nothing)"; return 1; }
  [ ! -e "$SWAPPED" ] || { echo "launchd ran the other binary: $(/bin/cat "$SWAPPED")"; return 1; }
  /bin/sleep 2
  seen=$(/usr/bin/sudo -n /usr/bin/log show --style compact --start "$since" --predicate 'eventMessage CONTAINS "Launch Constraint Violation (enforcing)"' | /usr/bin/grep "taskbox-host")
  [ -n "$seen" ] || { echo "macOS logged no launch constraint violation for the helper"; return 1; }
  printf '%s\n' "$seen" | /usr/bin/tail -n 2
  echo "once stopped, macOS refused to start the other binary"
}
# Taskbox says so on the host row, and the fix is the one it names: install the pkg again (its postinstall boots
# the refused service out, and the app registers it again). Then the helper runs.
helper_back() {
  end=$(($(/bin/date +%s) + 90))
  until "$TB" check 2>&1 | /usr/bin/grep -q "refused to start Taskbox's helper"; do
    [ "$(/bin/date +%s)" -gt $end ] && { echo "taskbox check didn't say macOS refused the helper within 90 seconds:"; "$TB" check 2>&1 | /usr/bin/tail -n 20; return 1; }
    /bin/sleep 5
  done
  echo "taskbox check says macOS refused the helper"
  pkg_install "$CAND_PKG" || return 1
  helper_answers 240 || { echo "the helper didn't answer within 4 minutes of installing the pkg again"; return 1; }
  echo "installed again, the helper runs"
}
# collect MODE: what the VM knows about taskbox, into the mode's logs, which selftest-mac.sh copies out before it
# deletes the VM. Each part is cut short rather than let to fail the rest.
collect() {
  d="$LOGS/vm"
  /bin/mkdir -p "$d"
  { /usr/bin/id; /usr/bin/stat -f 'console: %Su' /dev/console; /usr/bin/env | /usr/bin/sort; } > "$d/who.txt" 2>&1
  { "$TB" status --json; echo; "$TB" check; } > "$d/status.txt" 2>&1
  /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.taskbox.agent" > "$d/agent.print" 2>&1
  /usr/bin/sudo -n /bin/launchctl print "system/$HELPER_LABEL" > "$d/helper.print" 2>&1
  /bin/ps -axo user,pid,ppid,lstart,command | /usr/bin/grep -i '[t]askbox' > "$d/ps.txt" 2>&1
  { /bin/ls -la "$HOME/Library/Application Support/taskbox" "$SUPPORT"; /bin/ls -lad "$APP" /usr/local/bin/taskbox; } > "$d/files.txt" 2>&1
  [ -d "$HOME/Library/Logs/taskbox" ] && /bin/cp -R "$HOME/Library/Logs/taskbox" "$d/taskbox-logs"
  /usr/bin/grep -i taskbox /var/log/install.log > "$d/install.log" 2>&1
  /usr/bin/sudo -n /usr/bin/sfltool dumpbtm > "$d/btm.txt" 2>&1
  /usr/bin/sudo -n /usr/bin/log show --last 30m --style compact --predicate 'eventMessage CONTAINS[c] "taskbox" OR process CONTAINS[c] "taskbox"' 2>&1 | /usr/bin/tail -n 3000 > "$d/system.log"
  for r in "$HOME/Library/Logs/DiagnosticReports" /Library/Logs/DiagnosticReports; do
    /usr/bin/find "$r" -maxdepth 1 -iname '*taskbox*' -exec /bin/cp {} "$d/" \; 2>/dev/null
  done
  /bin/chmod -R a+rX "$d"
}
MODE=${1:-}
[ "$MODE" = collect ] && MODE=collect-${2:-}
case "$MODE" in fresh|upgrade|helper|collect-fresh|collect-upgrade|collect-helper) ;; *) echo "usage: sh selftest-guest.sh fresh|upgrade|helper, or collect MODE"; exit 2 ;; esac
KIT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
case "$MODE" in collect-*) LOGS="$KIT/logs/${MODE#collect-}"; /bin/mkdir -p "$LOGS"; collect; exit 0 ;; esac
LOGS="$KIT/logs/$MODE"
/bin/mkdir -p "$LOGS"
read -r CANDIDATE APPFROM < "$KIT/versions"
FAILED=0
FIX_BUG="This is a bug in the release: fix it and build a new candidate."
CAND_PKG=$(/bin/ls "$KIT"/app/candidate/Taskbox-v*.pkg)
HELPER="$APP/Contents/Helpers/taskbox-host"
# A release candidate's pkg is signed; a local build's isn't (release/selftest.sh marks it, app/unsigned).
CANDIDATE_SIGNED=1
[ -e "$KIT/app/unsigned" ] && CANDIDATE_SIGNED=0
candidate_trusted() {
  if [ $CANDIDATE_SIGNED = 0 ]; then echo "a local build's pkg, unsigned: Developer ID and notarization are left to a candidate's run"; return 0; fi
  pkg_trusted "$CAND_PKG"
}
/usr/bin/sudo -n /usr/bin/true || { say "selftest $MODE: failed: the image's user needs sudo without a password"; exit 1; }

case "$MODE" in
fresh)
  say "selftest fresh: v$CANDIDATE's pkg on a fresh Mac"
  step env-before "This is a bug in the self-test: report it." shims_for_me || { say "selftest fresh: failed"; exit 1; }
  say "scenario 1: a fresh install from the pkg"
  if step signed "$FIX_BUG The release run must leave a Developer ID signed, notarized pkg." candidate_trusted && step install "$FIX_BUG" pkg_install "$CAND_PKG" && step placed "$FIX_BUG" placed_right && step agent "$FIX_BUG" agent_answers && step setup "$FIX_BUG" set_up; then
    say "scenario 4: the basic commands"
    step commands "$FIX_BUG" app_commands "$CANDIDATE"
    say "scenario 6: the person's environment"
    step environment "$FIX_BUG taskbox must call tools by full path and leave PATH, ~/.ssh and shell files alone." env_same
    say "scenario 7: Remove"
    step remove "$FIX_BUG Remove must take away everything taskbox placed, and say what it removed." removed_all
  else
    say "scenarios 4, 6 and 7: not run, since the pkg or its install failed"
  fi ;;
upgrade)
  say "selftest upgrade: candidate v$CANDIDATE, from the app v$APPFROM"
  say "scenario 2: the candidate's pkg over v$APPFROM"
  if step install-app "v$APPFROM's pkg didn't install and set up in this VM. What the VM knew about taskbox is kept with the self-test's logs (upgrade/vm)." app_install; then
    app_snapshot > "$LOGS/app.before"
    if step update "$FIX_BUG" app_update; then
      say "scenario 4: the basic commands, after the update"
      step commands "$FIX_BUG" app_commands "$CANDIDATE"
    else
      say "scenario 4: not run, since the update failed"
    fi
  fi ;;
helper)
  say "selftest helper: v$CANDIDATE's host helper, with SIP on"
  say "scenario 8: the host helper"
  if step sip "The VM must have SIP on: check selftest-sip.sh's image." sip_on && step install "$FIX_BUG" pkg_install "$CAND_PKG" && HELPER="$APP/Contents/Helpers/taskbox-host" && step agent "$FIX_BUG" agent_answers && step setup-host "$FIX_BUG" set_up_host && step constraint "$FIX_BUG The helper's plist must carry the spawn constraint app/build.sh writes." helper_constraint && step allow "$FIX_BUG" helper_allow; then
    step swapped "$FIX_BUG Another binary in the helper's place must never run as root." swapped_refused
    if [ -e "$KIT/swap.refused" ]; then say "  back: not needed, since macOS kept the helper's file from being changed"; else step back "$FIX_BUG" helper_back; fi
  else
    say "scenario 8: the swap not tried, since the helper isn't running"
  fi ;;
esac
if [ $FAILED -eq 0 ]; then say "selftest $MODE: passed"; exit 0; fi
say "selftest $MODE: failed"
exit 1
