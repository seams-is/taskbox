#!/bin/sh
# The VM self-test, inside a fresh macOS VM: sh selftest-guest.sh fresh|upgrade|move, from the kit's folder
# (selftest-kit.ts built it; selftest-mac.sh copied it in). It runs as the image's user, the one logged in at
# the VM's screen, which needs sudo without a password. sudo installer stands in for the person who opens the
# pkg and approves it in Installer.app; nothing after that uses sudo.
#   fresh:   1 the candidate's pkg on a fresh Mac, 4 commands, 6 the user's environment, 7 Remove
#   upgrade: the app release below the candidate installed from its pkg and set up, then 2 the candidate's pkg
#            over it, the agent restarting on the new app by itself, 4 commands
#   move:    taskbox v3 (the last good release) installed with its install.sh, then 5 the candidate's pkg
#            removes v3's root parts, says what it removed, and leaves a person's things alone
# Every step prints done or failed; a failed step prints what to do and the end of its log. The last line
# is "selftest MODE: passed" or "selftest MODE: failed".
set -u

# Shims for tools people install their own copies of, first on the new user's PATH, as Homebrew's are.
# Workshop calls tools by full path, so none of these may ever run during Workshop's own steps.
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

# A real terminal: expect(1) runs CMD as the new user under a pty. answers holds "prompt|text" lines; each
# time a prompt shows, its text is typed one key every 50 ms, then Return, as a person types. Typed text
# that sudo doesn't echo never reaches the log.
pty_run() {
  log=$1 cmd=$2 answers=$3 limit=${4:-2400}
  : > "$log"
  TTY_CMD=$cmd TTY_ANSWERS=$answers /usr/bin/expect -f - "$log" "$limit" $TTY_AS <<'EXPECT'
set log [lindex $argv 0]
set limit [lindex $argv 1]
set as [lrange $argv 2 end]
log_user 0
log_file -a $log
set timeout $limit
set send_slow {1 .05}
set body {}
foreach line [split $env(TTY_ANSWERS) "\n"] {
  set i [string first "|" $line]
  if {$i < 1} continue
  set p [string range $line 0 [expr {$i - 1}]]
  set t [string range $line [expr {$i + 1}] end]
  lappend body -ex $p "send -s -- [list "$t\r"]; exp_continue"
}
lappend body eof {} timeout {send_user "(the command didn't end within $limit s)\n"; exit 124}
eval spawn -noecho $as [list $env(TTY_CMD)]
expect {*}$body
lassign [wait] pid spawnid oserr code
exit $code
EXPECT
  code=$?
  /bin/cat "$log"
  return $code
}

# --pty-test KIT LOG CMD ANSWERS: the terminal as this user, for the unit test.
if [ "${1:-}" = --pty-test ]; then KIT=$2 TTY_AS="/bin/sh -c"; pty_run "$3" "$4" "$5" 20; exit $?; fi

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
  if [ -s "$HOME/shim-calls.log" ]; then echo "Workshop ran tools by name, not by full path:"; /bin/cat "$HOME/shim-calls.log"; return 1; fi
  echo "PATH, which ssh and the rest, ~/.ssh and the shell files are as they were; no shim ran"
}

# The move from v3: a new admin user, with a password sudo asks for, who installs v3 as v3's install.sh asks.
make_user() {
  /usr/bin/sudo -n /usr/bin/true || { echo "the image's user needs sudo without a password"; return 1; }
  TUSER="tbtest$(/usr/bin/od -An -N3 -tu4 /dev/urandom | /usr/bin/tr -d ' ')"
  TPASS="$(/usr/bin/head -c 32 /dev/urandom | /usr/bin/base64 | /usr/bin/tr -dc 'A-Za-z0-9' | /usr/bin/cut -c1-16)Aa1"
  /usr/bin/sudo -n /usr/sbin/sysadminctl -addUser "$TUSER" -password "$TPASS" -admin || return 1
  /usr/bin/sudo -n /usr/sbin/createhomedir -c -u "$TUSER" > /dev/null || return 1
  TTY_AS="/usr/bin/sudo -n /usr/bin/su -l $TUSER -c"
  home="/Users/$TUSER"
  /usr/bin/sudo -n /bin/mkdir -p "$home/shims"
  for s in $SHIMS; do
    printf '#!/bin/sh\necho "%s $*" >> "%s/shim-calls.log"\n[ -x "/usr/bin/%s" ] && exec "/usr/bin/%s" "$@"\nexit 127\n' "$s" "$home" "$s" "$s" | /usr/bin/sudo -n /usr/bin/tee "$home/shims/$s" > /dev/null
    /usr/bin/sudo -n /bin/chmod 755 "$home/shims/$s"
  done
  printf 'export PATH="$HOME/shims:$PATH"\n' | /usr/bin/sudo -n /usr/bin/tee "$home/.zprofile" > /dev/null
  for r in lastgood; do
    /usr/bin/sudo -n /bin/mkdir -p "$home/$r"
    /usr/bin/sudo -n /bin/cp "$KIT/$r/"* "$home/$r/"
    /usr/bin/sudo -n /usr/bin/tar -xzf "$home/$r/"workshop-v*.tar.gz -C "$home/$r"
  done
  /usr/bin/sudo -n /usr/sbin/chown -R "$TUSER:staff" "$home"
  echo "made the admin user $TUSER, with shims for: $SHIMS"
}

# install.sh as a person types it, the password typed into sudo's prompt.
install_release() {
  r=$1
  repo=$(/bin/cat "$KIT/$r/settings-repo")
  pty_run "$LOGS/$r-install.tty" "cd ~/$r && sh workshop/install.sh --settings $repo --guest-test" "Password for|$TPASS
Type yes to|yes" || return 1
  /usr/bin/grep -q 'Installed .* as a guest test' "$LOGS/$r-install.tty" || { echo "install.sh ended without saying the release was installed"; return 1; }
}

# The app: the image's user is the one logged in, as a person who installs Workshop is.
TB=/usr/local/bin/workshop
# Where the pkg put the app: ~/Applications for a standard account, else /Applications (src/shell/setup/postinstall).
find_app() { APP=$HOME/Applications/Workshop.app; [ -d "$APP" ] || APP=/Applications/Workshop.app; }
find_app
SUPPORT="/Library/Application Support/Workshop"
CRASH='TypeError|ReferenceError|SyntaxError|RangeError|is not a function|undefined|NaN|\[object |^ *at .*\.ts:[0-9]|agents fix it|Segmentation fault|panic:'
app_version() { /usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist" 2>/dev/null; }
tb_view() { "$TB" status --json 2>/dev/null; }
# wait_for VERSION: until Workshop runs VERSION from the installed app and isn't updating (5 minutes at most).
wait_for() {
  end=$(($(/bin/date +%s) + 300))
  while :; do
    v=$(tb_view)
    got=$(printf '%s' "$v" | /usr/bin/jq -r '.version // empty' 2>/dev/null)
    st=$(printf '%s' "$v" | /usr/bin/jq -r '.install // empty' 2>/dev/null)
    [ "$got" = "$1" ] && [ "$st" = installed ] && [ "$(app_version)" = "$1" ] && { echo "Workshop runs v$1 from $APP"; return 0; }
    [ "$(/bin/date +%s)" -gt $end ] && { echo "after 5 minutes Workshop shows v${got:-?} ($st) and the app is v$(app_version), not v$1"; "$TB" status 2>&1 | /usr/bin/tail -n 30; /usr/bin/tail -n 40 "$HOME/Library/Logs/workshop/agent.log" 2>/dev/null; return 1; }
    /bin/sleep 5
  done
}
# pkg_install PKG: as the person does it, with Installer's one admin approval (here sudo installer).
pkg_install() {
  /usr/bin/sudo -n /usr/sbin/installer -pkg "$1" -target / || return 1
  find_app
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
  [ "$(/usr/bin/readlink "$TB")" = "$APP/Contents/Helpers/workshop" ] || { echo "$TB links to $(/usr/bin/readlink "$TB")"; ok=1; }
  for d in /._Applications /._Library /._usr; do [ ! -e "$d" ] || { echo "the pkg left $d"; ok=1; }; done
  [ ! -e "$HOME/Library/LaunchAgents/is.seams.workshop.agent.plist" ] || { echo "a plist of Workshop's own is in ~/Library/LaunchAgents: only the app registers the agent"; ok=1; }
  /usr/sbin/pkgutil --pkg-info is.seams.workshop || ok=1
  [ $ok -eq 0 ] && echo "the app is $me's, the account record root's, Softnet root's and setuid in root's folder that only $me may open, the CLI linked"
  return $ok
}
# The agent answers once the app has registered it: the postinstall opens the app, and the CLI does if not.
agent_answers() {
  end=$(($(/bin/date +%s) + 120))
  until tb_view > /dev/null; do [ "$(/bin/date +%s)" -gt $end ] && { echo "Workshop didn't answer within 2 minutes of the install"; /usr/bin/tail -n 40 "$HOME/Library/Logs/workshop/agent.log" 2>/dev/null; return 1; }; /bin/sleep 2; done
  /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.workshop.agent" > "$LOGS/agent.print" 2>&1 || { echo "launchd has no is.seams.workshop.agent"; return 1; }
  # SMAppService's record names the program inside the app's bundle, by bundle ID and relative path.
  { /usr/bin/grep -q "managed_by = com.apple.xpc.ServiceManagement" "$LOGS/agent.print" && /usr/bin/grep -q "program identifier = Contents/Helpers/workshop" "$LOGS/agent.print" &&
    /usr/bin/grep -q "parent bundle identifier = is.seams.workshop$" "$LOGS/agent.print"; } || { echo "the agent doesn't run from the app:"; /usr/bin/head -n 30 "$LOGS/agent.print"; return 1; }
  echo "the agent answers, registered by the app (it runs $APP/Contents/Helpers/workshop)"
}
# --later: the VM has no Tailscale, and no one to sign in to it.
set_up() { "$TB" setup --offer none --yes --later; }
app_commands() {
  want=$1 ok=0
  for c in "status" "help" "version" "status --json" "services"; do
    out=$(/bin/zsh -l -c "workshop $c" 2>&1)
    code=$?
    echo "\$ workshop $c  (exit $code)"
    echo "$out"
    [ $code -eq 0 ] || { echo "FAILED: workshop $c ended with $code"; ok=1; }
    hit=$(printf '%s\n' "$out" | /usr/bin/grep -E -- "$CRASH" | /usr/bin/head -n 3)
    [ -z "$hit" ] || { echo "FAILED: workshop $c printed: $hit"; ok=1; }
  done
  [ "$("$TB" version)" = "$want" ] || { echo "FAILED: workshop version isn't $want"; ok=1; }
  return $ok
}
# What an upgrade keeps: the app's owner, the CLI link, the account record, the agent.
app_snapshot() {
  echo "app $(/usr/bin/stat -f '%Su:%Sg' "$APP")"
  echo "link $(/usr/bin/readlink /usr/local/bin/workshop)"
  b="$SUPPORT/binding.json"
  echo "binding $(/usr/bin/stat -f '%Su:%Sg %Lp' "$b") $(/usr/bin/shasum -a 256 "$b" | /usr/bin/cut -c1-64)"
  /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.workshop.agent" > /dev/null 2>&1 && echo "loaded is.seams.workshop.agent"
}
app_install() {
  pkg_install "$(/bin/ls "$KIT"/app/lastgood/Workshop-v*.pkg)" && agent_answers && set_up && wait_for "$APPFROM"
}
# The candidate's pkg over the running release: the agent restarts on the new app by itself.
app_update() {
  pkg_install "$CAND_PKG" || return 1
  wait_for "$CANDIDATE" || return 1
  /usr/bin/codesign --verify --deep --strict "$APP" || { echo "after the update $APP's signature doesn't hold"; return 1; }
  app_snapshot > "$LOGS/app.after"
  /usr/bin/diff "$LOGS/app.before" "$LOGS/app.after" || { echo "the upgrade changed these (< before, > after)"; return 1; }
  echo "the app's owner, the CLI link, the account record and the agent are as before the upgrade"
}
# Scenario 7: Remove's last part, as the engine opens it (the app with --remove), with sudo standing in for
# macOS's admin prompt. Afterwards nothing Workshop placed is left, and the report says what went.
removed_all() {
  ok=0
  WORKSHOP_SELFTEST_SUDO=1 WORKSHOP_REMOVE_REPORT="$LOGS/removed.txt" "$APP/Contents/MacOS/Workshop" --remove || { echo "Workshop --remove ended with $?"; ok=1; }
  /bin/cat "$LOGS/removed.txt" 2>/dev/null || { echo "no report of what was removed"; return 1; }
  for p in "$TB" "$SUPPORT" "$APP" "$HOME/Library/Application Support/workshop" "$HOME/Library/Logs/workshop"; do
    if [ -e "$p" ] || [ -L "$p" ]; then echo "still here after Remove: $p"; ok=1; fi
  done
  /usr/sbin/pkgutil --pkg-info is.seams.workshop > /dev/null 2>&1 && { echo "the installer still records is.seams.workshop"; ok=1; }
  /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.workshop.agent" > /dev/null 2>&1 && { echo "launchd still has is.seams.workshop.agent"; ok=1; }
  /bin/ls "$HOME/.Trash" | /usr/bin/grep -q '^Workshop' || { echo "Workshop.app isn't in the Trash"; ok=1; }
  /usr/bin/grep -q '^- Softnet' "$LOGS/removed.txt" || { echo "the report doesn't name Softnet"; ok=1; }
  /usr/bin/grep -q '^Not removed' "$LOGS/removed.txt" && ok=1
  [ $ok -eq 0 ] && echo "Remove took away the app, the agent, the CLI link, Softnet, the account record, the receipt and this account's files"
  return $ok
}
# Scenario 5: v3 is on this Mac, as install.sh left it. What the candidate's pkg must take away.
v3_parts() {
  for f in /opt/taskbox /opt/taskbox-state /Library/LaunchDaemons/local.taskbox.* /Library/LaunchAgents/local.taskbox.* /etc/sudoers.d/taskbox* /etc/paths.d/taskbox; do
    [ -e "$f" ] && echo "$f"
  done
  for a in com.apple/250.taskbox com.apple/240.taskbox-ws; do
    [ -n "$(/usr/bin/sudo -n /sbin/pfctl -a "$a" -s rules 2>/dev/null)" ] && echo "pf rules in $a"
  done
  /bin/launchctl print system 2>/dev/null | /usr/bin/grep -o 'local\.workshop\.[a-z-]*' | /usr/bin/sort -u
}
v3_installed() {
  install_release lastgood || return 1
  v3_parts > "$LOGS/v3.parts"
  /bin/cat "$LOGS/v3.parts"
  [ -s "$LOGS/v3.parts" ] || { echo "install.sh placed nothing this test knows to look for"; return 1; }
  /usr/bin/dscl . -list /Users UniqueID | /usr/bin/awk '$2 >= 400 && $2 < 500' > "$LOGS/v3.accounts"
  echo "taskbox v3 is installed; its accounts:"; /bin/cat "$LOGS/v3.accounts"
  echo mine | /usr/bin/sudo -n /usr/bin/tee "/Users/$TUSER/mine.txt" > /dev/null
}
moved() {
  ok=0
  left=$(v3_parts)
  [ -z "$left" ] || { echo "v3's parts still here after the pkg:"; echo "$left"; ok=1; }
  r="$SUPPORT/moved-from-v3.txt"
  [ -s "$r" ] || { echo "no $r: the person isn't told what was removed"; return 1; }
  /bin/cat "$r"
  /usr/bin/grep -q '^Removed:' "$r" || { echo "$r doesn't say what was removed"; ok=1; }
  [ "$(/usr/bin/sudo -n /bin/cat "/Users/$TUSER/mine.txt")" = mine ] || { echo "a person's file in $TUSER's home changed"; ok=1; }
  /usr/bin/id "$TUSER" > /dev/null || { echo "the person $TUSER who installed v3 lost their account"; ok=1; }
  return $ok
}

MODE=${1:-}
case "$MODE" in fresh|upgrade|move) ;; *) echo "usage: sh selftest-guest.sh fresh|upgrade|move"; exit 2 ;; esac
KIT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
LOGS="$KIT/logs/$MODE"
/bin/mkdir -p "$LOGS"
read -r CANDIDATE LASTGOOD APPFROM < "$KIT/versions"
FAILED=0
FIX_BUG="This is a bug in the release: fix it and build a new candidate."
CAND_PKG=$(/bin/ls "$KIT"/app/candidate/Workshop-v*.pkg)
/usr/bin/sudo -n /usr/bin/true || { say "selftest $MODE: failed: the image's user needs sudo without a password"; exit 1; }

case "$MODE" in
fresh)
  say "selftest fresh: v$CANDIDATE's pkg on a fresh Mac"
  step env-before "This is a bug in the self-test: report it." shims_for_me || { say "selftest fresh: failed"; exit 1; }
  say "scenario 1: a fresh install from the pkg"
  if step install "$FIX_BUG" pkg_install "$CAND_PKG" && step placed "$FIX_BUG" placed_right && step agent "$FIX_BUG" agent_answers && step setup "$FIX_BUG" set_up; then
    say "scenario 4: the basic commands"
    step commands "$FIX_BUG" app_commands "$CANDIDATE"
    say "scenario 6: the person's environment"
    step environment "$FIX_BUG Workshop must call tools by full path and leave PATH, ~/.ssh and shell files alone." env_same
    say "scenario 7: Remove"
    step remove "$FIX_BUG Remove must take away everything Workshop placed, and say what it removed." removed_all
  else
    say "scenarios 4 and 6: not run, since the install failed"
  fi ;;
upgrade)
  say "selftest upgrade: candidate v$CANDIDATE, from the app v$APPFROM"
  say "scenario 2: the candidate's pkg over v$APPFROM"
  if step install-app "v$APPFROM's pkg didn't install and set up in this VM: check the base image (its user must be logged in, with sudo without a password)." app_install; then
    app_snapshot > "$LOGS/app.before"
    if step update "$FIX_BUG" app_update; then
      say "scenario 4: the basic commands, after the update"
      step commands "$FIX_BUG" app_commands "$CANDIDATE"
    else
      say "scenario 4: not run, since the update failed"
    fi
  fi ;;
move)
  say "selftest move: v$LASTGOOD (taskbox v3) to v$CANDIDATE's pkg"
  step user "The base image must let its user run sudo without a password and make users: pick another image in the self-test settings." make_user || { say "selftest move: failed"; exit 1; }
  if step v3 "v$LASTGOOD's install.sh didn't finish in this VM: see its log." v3_installed; then
    say "scenario 5: the pkg moves the Mac from v3"
    step install "$FIX_BUG" pkg_install "$CAND_PKG" && step moved "$FIX_BUG The pkg must take v3's root parts away, say so, and leave a person's things." moved && step agent "$FIX_BUG" agent_answers
  fi ;;
esac
if [ $FAILED -eq 0 ]; then say "selftest $MODE: passed"; exit 0; fi
say "selftest $MODE: failed"
exit 1
