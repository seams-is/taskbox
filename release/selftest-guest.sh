#!/bin/sh
# The VM self-test, inside a fresh macOS VM: sh selftest-guest.sh fresh|upgrade, from the kit's folder
# (selftest-kit.ts built it; selftest-box.sh copied it in). It runs as the image's user, which needs sudo
# without a password, and does everything a person would do as a new admin user it makes, in a real
# terminal (expect(1)), typing each answer one key at a time only once its prompt shows.
#   fresh:   1 install, 4 commands, 5 prompts, 6 environment
#   upgrade: the app release below the candidate installed from its pkg, set up, then 2 the update to the
#            candidate's app, 4 commands, 3 rollback. All as the image's user, with no sudo: the updater
#            needs no admin. Only the first install uses sudo, standing in for the person who opens the pkg.
# Every step prints done or failed; a failed step prints what to do and the end of its log. The last line
# is "selftest MODE: passed" or "selftest MODE: failed".
set -u

# Shims for tools people install their own copies of, first on the new user's PATH, as Homebrew's are.
# taskbox calls tools by full path, so none of these may ever run during taskbox's own steps.
SHIMS="ssh scp sftp ssh-keygen ssh-add git gh curl tar bun tart node python3 security"
# Check rows a VM fails by its nature: no FileVault, Tailscale, SIP, GitHub App or logged-in service.
# A FAIL row is allowed only if its name holds one of these; each is printed, so the list stays honest.
VM_ROWS="FileVault|Tailscale|System Integrity|Sharing services|SSD health|Free disk|GitHub|App key|Runner App|runners|logged in|heartbeat|beat"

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
as_user() { /usr/bin/sudo -n /usr/bin/su -l "$TUSER" -c "$1"; }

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

# Scenario 1's checks, after any install, update or rollback: nothing taskbox placed is left owned by the
# person who installed it, by no account or by nogroup; every launchd file is valid, root's, and names
# programs and folders that exist.
placed_right() {
  bad=$(/usr/bin/sudo -n /usr/bin/find /opt/taskbox* /Library/LaunchDaemons/local.taskbox.* /Library/LaunchAgents/local.taskbox.* \
    \( -nouser -o -nogroup -o -user "$TUSER" -o -group nogroup \) -print 2>/dev/null | /usr/bin/head -n 20)
  [ -z "$bad" ] || { echo "owned by $TUSER, by no account or by nogroup:"; echo "$bad"; return 1; }
  n=0
  for f in /Library/LaunchDaemons/local.taskbox.* /Library/LaunchAgents/local.taskbox.*; do
    [ -e "$f" ] || continue
    n=$((n + 1))
    /usr/bin/plutil -lint "$f" || return 1
    [ "$(/usr/bin/stat -f '%Su:%Sg %Lp' "$f")" = "root:wheel 644" ] || { echo "$f is $(/usr/bin/stat -f '%Su:%Sg %Lp' "$f"), not root:wheel 644"; return 1; }
    prog=$(/usr/bin/plutil -extract ProgramArguments.0 raw -o - "$f" 2>/dev/null || /usr/bin/plutil -extract Program raw -o - "$f")
    [ -x "$prog" ] || { echo "$f runs $prog, which isn't there"; return 1; }
    for k in StandardOutPath StandardErrorPath WorkingDirectory; do
      p=$(/usr/bin/plutil -extract "$k" raw -o - "$f" 2>/dev/null) || continue
      [ "$p" = /dev/null ] && continue
      [ "$k" = WorkingDirectory ] || p=$(/usr/bin/dirname "$p")
      [ -d "$p" ] || { echo "$f names $p ($k), which isn't there"; return 1; }
    done
  done
  [ $n -gt 0 ] || { echo "no launchd files named local.taskbox.* are installed"; return 1; }
  echo "$n launchd files: valid, root's, and what they name is there"
}

# Scenario 4: the basic commands, as the new user. Each must end as it should, print nothing that reads
# as a crash, and a check row may fail only for a reason a VM can't avoid.
CRASH='TypeError|ReferenceError|SyntaxError|RangeError|is not a function|undefined|NaN|\[object |^ *at .*\.ts:[0-9]|agents fix it|Segmentation fault|panic:'
commands_work() {
  ok=0
  for c in "taskbox status" "taskbox check" "taskbox help" "taskbox status --json" "taskbox check --json"; do
    out=$(as_user "$c" 2>&1)
    code=$?
    echo "\$ $c  (exit $code)"
    echo "$out"
    case "$c" in *check*) [ $code -le 1 ] || { echo "FAILED: $c ended with $code"; ok=1; } ;; *) [ $code -eq 0 ] || { echo "FAILED: $c ended with $code"; ok=1; } ;; esac
    hit=$(printf '%s\n' "$out" | /usr/bin/grep -E -- "$CRASH" | /usr/bin/head -n 3)
    [ -z "$hit" ] || { echo "FAILED: $c printed: $hit"; ok=1; }
    case "$c" in *--json) printf '%s' "$out" | /usr/bin/jq -e '.final == true' > /dev/null || { echo "FAILED: $c didn't print one final JSON answer"; ok=1; } ;; esac
  done
  fails=$(as_user "taskbox check --json" 2>/dev/null | /usr/bin/jq -r '(.result.checks // .v3.checks // [])[] | select(.status == "FAIL") | .name')
  printf '%s\n' "$fails" | while IFS= read -r row; do
    [ -n "$row" ] || continue
    if printf '%s' "$row" | /usr/bin/grep -q -E -- "$VM_ROWS"; then echo "allowed in a VM: check row '$row' fails"
    else echo "FAILED: check row '$row' fails"; echo x >> "$LOGS/rows.failed"; fi
  done
  [ ! -e "$LOGS/rows.failed" ] || { /bin/rm -f "$LOGS/rows.failed"; ok=1; }
  return $ok
}

# Scenario 6: the new user's environment is as it was, and no shim ran.
env_same() {
  as_user "/bin/sh '$KIT/selftest-guest.sh' --env-snapshot" > "$LOGS/env.after" 2>&1
  if ! /usr/bin/diff "$LOGS/env.before" "$LOGS/env.after"; then echo "the environment changed (< before, > after)"; return 1; fi
  if [ -s "/Users/$TUSER/shim-calls.log" ]; then echo "taskbox ran tools by name, not by full path:"; /bin/cat "/Users/$TUSER/shim-calls.log"; return 1; fi
  echo "PATH, which ssh and the rest, ~/.ssh and the shell files are as they were; no shim ran"
}

# The new admin user, with a password sudo asks for, and the shims first on its PATH.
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
  for r in candidate lastgood; do
    /usr/bin/sudo -n /bin/mkdir -p "$home/$r"
    /usr/bin/sudo -n /bin/cp "$KIT/$r/"* "$home/$r/"
    /usr/bin/sudo -n /usr/bin/tar -xzf "$home/$r/"taskbox-v*.tar.gz -C "$home/$r"
  done
  /usr/bin/sudo -n /usr/sbin/chown -R "$TUSER:staff" "$home"
  echo "made the admin user $TUSER, with shims for: $SHIMS"
}

# install.sh as a person types it, the password typed into sudo's prompt.
install_release() {
  r=$1
  repo=$(/bin/cat "$KIT/$r/settings-repo")
  pty_run "$LOGS/$r-install.tty" "cd ~/$r && sh taskbox/install.sh --settings $repo --guest-test" "Password for|$TPASS
Type yes to|yes" || return 1
  /usr/bin/grep -q 'Installed .* as a guest test' "$LOGS/$r-install.tty" || { echo "install.sh ended without saying the release was installed"; return 1; }
}

# Scenario 5: in every terminal so far (install, update, rollback), sudo asked and took the password as
# typed the first time: no key went to anything else reading the terminal.
keys_reach_sudo() {
  asked=0
  for t in "$LOGS"/*.tty; do
    [ -e "$t" ] || continue
    /usr/bin/grep -q 'Password for' "$t" && asked=$((asked + 1))
    if /usr/bin/grep -q -E 'Sorry, try again|incorrect password attempt' "$t"; then echo "$(/usr/bin/basename "$t" .tty): sudo didn't get the password as typed, so keys went elsewhere"; return 1; fi
  done
  [ $asked -gt 0 ] || { echo "sudo never asked for the password, so the prompt wasn't tested"; return 1; }
  echo "sudo asked in $asked terminal(s) and took the password as typed, key by key, each time"
}


# The app upgrade: the image's user is the one logged in, as a person who installs taskbox is.
TB=/usr/local/bin/taskbox
APP=/Applications/Taskbox.app
app_version() { /usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist" 2>/dev/null; }
tb_view() { "$TB" status --json 2>/dev/null; }
# wait_for VERSION: until taskbox runs VERSION from the installed app and isn't updating (5 minutes at most).
wait_for() {
  t=0
  while :; do
    v=$(tb_view)
    got=$(printf '%s' "$v" | /usr/bin/jq -r '.version // empty' 2>/dev/null)
    st=$(printf '%s' "$v" | /usr/bin/jq -r '.install // empty' 2>/dev/null)
    [ "$got" = "$1" ] && [ "$st" = installed ] && [ "$(app_version)" = "$1" ] && { echo "taskbox runs v$1 from $APP"; return 0; }
    t=$((t + 5))
    [ $t -gt 300 ] && { echo "after 5 minutes taskbox shows v${got:-?} ($st) and the app is v$(app_version), not v$1"; "$TB" status 2>&1 | /usr/bin/tail -n 30; /usr/bin/tail -n 40 "$HOME/Library/Application Support/taskbox/agent.log" 2>/dev/null; return 1; }
    /bin/sleep 5
  done
}
app_install() {
  pkg=$(/bin/ls "$KIT"/app/lastgood/Taskbox-v*.pkg) || return 1
  /usr/bin/sudo -n /usr/sbin/installer -pkg "$pkg" -target / || return 1
  [ "$(/usr/bin/stat -f %Su "$APP")" = "$(/usr/bin/id -un)" ] || { echo "$APP is $(/usr/bin/stat -f %Su "$APP")'s, not this user's, so it couldn't update itself"; return 1; }
  b="/Library/Application Support/Taskbox/binding.json"
  [ "$(/usr/bin/stat -f '%Su:%Sg %Lp' "$b")" = "root:wheel 644" ] || { echo "$b is $(/usr/bin/stat -f '%Su:%Sg %Lp' "$b" 2>&1), not root:wheel 644"; return 1; }
  [ "$(/usr/bin/jq -r .uid "$b")" = "$(/usr/bin/id -u)" ] || { echo "$b names uid $(/usr/bin/jq -r .uid "$b"), not this user's"; return 1; }
  "$TB" agent install || return 1
  t=0
  until tb_view > /dev/null; do t=$((t + 2)); [ $t -gt 60 ] && { echo "taskbox didn't answer within a minute of taskbox agent install"; return 1; }; /bin/sleep 2; done
  "$TB" setup --offer none --yes || return 1
  wait_for "$APPFROM"
}
# What a rollback must put back: the app's owner and version, the CLI link, the account record, the agent.
app_snapshot() {
  echo "app $(/usr/bin/stat -f '%Su:%Sg' "$APP") v$(app_version)"
  echo "link $(/usr/bin/readlink /usr/local/bin/taskbox)"
  b="/Library/Application Support/Taskbox/binding.json"
  echo "binding $(/usr/bin/stat -f '%Su:%Sg %Lp' "$b") $(/usr/bin/shasum -a 256 "$b" | /usr/bin/cut -c1-64)"
  p="$HOME/Library/LaunchAgents/is.seams.taskbox.agent.plist"
  echo "agent $(/usr/bin/shasum -a 256 "$p" | /usr/bin/cut -c1-64)"
  /bin/launchctl print "gui/$(/usr/bin/id -u)/is.seams.taskbox.agent" > /dev/null 2>&1 && echo "loaded is.seams.taskbox.agent"
}
app_update() {
  "$TB" update --from "$KIT/app/candidate" || return 1
  wait_for "$CANDIDATE" || return 1
  /usr/bin/codesign --verify --deep --strict "$APP" || { echo "after the update $APP's signature doesn't hold"; return 1; }
  [ ! -e "$HOME/Library/Application Support/taskbox/updating.json" ] || { echo "the update marker is still there after the update was proved"; return 1; }
}
app_commands() {
  ok=0
  for c in "status" "help" "version" "status --json"; do
    out=$("$TB" $c 2>&1)
    code=$?
    echo "\$ taskbox $c  (exit $code)"
    echo "$out"
    [ $code -eq 0 ] || { echo "FAILED: taskbox $c ended with $code"; ok=1; }
    hit=$(printf '%s\n' "$out" | /usr/bin/grep -E -- "$CRASH" | /usr/bin/head -n 3)
    [ -z "$hit" ] || { echo "FAILED: taskbox $c printed: $hit"; ok=1; }
  done
  [ "$("$TB" version)" = "$CANDIDATE" ] || { echo "FAILED: taskbox version isn't $CANDIDATE"; ok=1; }
  return $ok
}
app_rollback() {
  "$TB" rollback || return 1
  wait_for "$APPFROM" || return 1
  app_snapshot > "$LOGS/app.after"
  /usr/bin/diff "$LOGS/app.before" "$LOGS/app.after" || { echo "the rollback didn't put these back as they were (< before, > after)"; return 1; }
  echo "the app, its owner, the CLI link, the account record and the agent are as before the update"
}

MODE=${1:-}
case "$MODE" in fresh|upgrade) ;; *) echo "usage: sh selftest-guest.sh fresh|upgrade"; exit 2 ;; esac
KIT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
LOGS="$KIT/logs/$MODE"
/bin/mkdir -p "$LOGS"
read -r CANDIDATE LASTGOOD APPFROM < "$KIT/versions"
FAILED=0

FIX_BUG="This is a bug in the release: fix it and build a new candidate."
if [ "$MODE" = upgrade ]; then
  say "selftest upgrade: candidate v$CANDIDATE, from the app v$APPFROM"
  say "scenario 2: an update from v$APPFROM, with no admin"
  if step install-app "v$APPFROM's pkg didn't install and set up in this VM: check the base image (its user must be logged in, with sudo without a password)." app_install; then
    app_snapshot > "$LOGS/app.before"
    if step update "$FIX_BUG" app_update; then
      say "scenario 4: the basic commands, after the update"
      step commands "$FIX_BUG" app_commands
      say "scenario 3: a rollback to v$APPFROM"
      step rollback "$FIX_BUG The rollback must put back the app as it was." app_rollback
    else
      say "scenario 3: not run, since the update failed"
    fi
  fi
else
  say "selftest $MODE: candidate v$CANDIDATE, last good v$LASTGOOD"
  step user "The base image must let its user run sudo without a password and make users: pick another image in the self-test settings." make_user || { say "selftest $MODE: failed"; exit 1; }
  env_before() { as_user "/bin/sh '$KIT/selftest-guest.sh' --env-snapshot" > "$LOGS/env.before" && /bin/cat "$LOGS/env.before"; }
  step env-before "This is a bug in the self-test: report it." env_before || { say "selftest $MODE: failed"; exit 1; }

  say "scenario 1: a fresh install of v$CANDIDATE"
  if step install "$FIX_BUG" install_release candidate && step placed "$FIX_BUG" placed_right; then
    say "scenario 5: the password typed into sudo's prompt"
    step prompts "$FIX_BUG Keys typed at a prompt must all reach sudo." keys_reach_sudo
    say "scenario 4: the basic commands"
    step commands "$FIX_BUG" commands_work
    say "scenario 6: the user's environment"
    step environment "$FIX_BUG taskbox must call tools by full path and leave PATH, ~/.ssh and shell files alone." env_same
  else
    say "scenarios 4, 5 and 6: not run, since the install failed"
  fi
fi
if [ $FAILED -eq 0 ]; then say "selftest $MODE: passed"; exit 0; fi
say "selftest $MODE: failed"
exit 1
