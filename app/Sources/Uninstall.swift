// Remove's one admin step (Remove.swift root), as the text of a shell script that root runs. It is here, inside the
// app's signed code, not a file in the bundle: the app is its account's to change, and root runs nothing the
// account could have changed. test/uninstall.test.ts runs it on a made-up Mac.
enum Uninstall {
  static let script = #"""
#!/bin/sh
# Remove's one admin step: the parts the pkg placed as root. It removes
#   /usr/local/bin/taskbox                         only while it is taskbox's link into Taskbox.app
#   /Library/Application Support/Taskbox/network   Softnet, root's and setuid, and its licence
#   /Library/Application Support/Taskbox/          the account record, the note about v3, then the folder
# and the installer's record of the pkg. Root acts only in folders that are root's alone and follows no symlink:
# a path that isn't as the pkg left it is named and left. Each line it prints is "removed: WHAT" or "left: WHAT (why)".
set -u
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
CDPATH=
# Run as root, always. TASKBOX_UNINSTALL_TEST=ROOT, and only when not root: a made-up Mac in ROOT, owned by the
# test's user, with pkgutil a stand-in there (test/uninstall.test.ts).
if [ "$(/usr/bin/id -u)" = 0 ]; then
  R="" OWNER=0 PKGUTIL=/usr/sbin/pkgutil
else
  R=${TASKBOX_UNINSTALL_TEST:-}
  [ -n "$R" ] || { echo "failed: only Taskbox's Remove runs this, with an admin's approval"; exit 1; }
  OWNER=$(/usr/bin/id -u) PKGUTIL=$R/pkgutil
fi
# --- root's own (the same in the preinstall and the postinstall: test/root-files.test.ts checks)
# enter DIR: DIR is a real folder (no symlink) that OWNER owns and no one else may write, and the shell is now in
# it, the same folder by device and inode: what follows names things relative to it, so a swap of DIR's path
# after the check reaches nothing. 1 if not, and then nothing may be done in the folder the shell is in.
enter() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  want=$(/usr/bin/stat -f %d:%i "$1") && cd -P -- "$1" || return 1
  [ "$(/usr/bin/stat -f %d:%i .)" = "$want" ] && [ "$(/usr/bin/stat -f %u .)" = "$OWNER" ] && [ $((0$(/usr/bin/stat -f %Lp .) & 022)) -eq 0 ]
}
# --- end
BIN="$R/usr/local/bin"
DIR="$R/Library/Application Support/Taskbox"
gone() { ! [ -e "$1" ] && ! [ -L "$1" ]; }

# The CLI: only taskbox's own link, never a file or a link someone else made, and only from a folder of root's.
if [ -L "$BIN/taskbox" ]; then
  case "$(/usr/bin/readlink "$BIN/taskbox")" in
    */Taskbox.app/Contents/Helpers/taskbox)
      if (enter "$BIN"); then
        (enter "$BIN" && [ -L taskbox ] && /bin/rm -f taskbox) && echo "removed: the taskbox command ($BIN/taskbox)"
      else
        echo "left: $BIN/taskbox (its folder isn't root's alone: delete it yourself with rm $BIN/taskbox)"
      fi ;;
    *) echo "left: $BIN/taskbox (it links to $(/usr/bin/readlink "$BIN/taskbox"), not to Taskbox)" ;;
  esac
elif [ -e "$BIN/taskbox" ]; then
  echo "left: $BIN/taskbox (a file, not taskbox's link)"
fi

# Taskbox's folder is root's alone, so nothing in it can be swapped while this runs. Softnet's folder goes whole
# (rm follows no link): network, and softnet from before v4.0.0-rc.6, which was the account's own.
if [ -L "$DIR" ]; then
  echo "left: $DIR (a symlink, not taskbox's folder)"
elif [ -d "$DIR" ]; then
  if ! (enter "$DIR"); then
    echo "left: $DIR (it isn't root's alone, as the pkg left it)"
  else
    (
      enter "$DIR" || exit 1
      for d in network softnet; do
        if [ -L "$d" ]; then
          /bin/rm -f "$d" && echo "removed: a symlink at $DIR/$d"
        elif [ -e "$d" ]; then
          /bin/rm -rf "$d"
          if gone "$d"; then echo "removed: Softnet, the VMs' network filter ($DIR/$d)"; else echo "left: $DIR/$d (it couldn't be removed)"; fi
        fi
      done
      for f in binding.json moved-from-v3.txt; do
        gone "$f" && continue
        /bin/rm -f "$f"
        if ! gone "$f"; then echo "left: $DIR/$f (it couldn't be removed)"
        elif [ "$f" = binding.json ]; then echo "removed: the record of this Mac's taskbox account ($DIR/$f)"
        else echo "removed: the note about taskbox v3 ($DIR/$f)"; fi
      done
    )
    if /bin/rmdir "$DIR" 2> /dev/null; then
      echo "removed: $DIR"
    else
      echo "left: $DIR (it holds files taskbox didn't put there: $(/bin/ls -A "$DIR" | /usr/bin/tr '\n' ' '))"
    fi
  fi
fi

if "$PKGUTIL" --pkg-info is.seams.taskbox > /dev/null 2>&1; then
  if "$PKGUTIL" --forget is.seams.taskbox > /dev/null 2>&1; then echo "removed: the installer's record of taskbox (is.seams.taskbox)"; else echo "left: the installer's record of taskbox (pkgutil --forget failed)"; fi
fi
exit 0
"""#
}
