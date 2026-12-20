#!/bin/sh
# The VM self-test of a release candidate: release/selftest.sh VERSION, from an up-to-date clone, once the release run
# has left the draft of vVERSION and before bun release/publish.ts VERSION. Exit 0 means the candidate passed.
# It downloads the draft's pkg and the last published release's pkg (selftest-kit.ts, with gh as publish.ts uses it:
# the pkgs the release run signed and notarized, nothing built or signed here), sends them over ssh to the Mac
# with selftest-mac.sh, which runs them in fresh macOS VMs from the pinned image (selftest-guest.sh) and always
# deletes the VMs. The host helper's scenario runs in a copy of that image with SIP on, which the Mac keeps as a
# local VM (selftest-sip.sh). Nothing is installed on the Mac.
# Settings, asked for once and kept in ~/.config/taskbox/selftest:
#   MAC    the ssh address of the account that runs the Mac's VMs, as ACCOUNT@HOST
#   IMAGE  the pinned macOS image, NAME@sha256:DIGEST, which that account has pulled
#   TART   Tart's path on the Mac
set -u
USAGE="Type release/selftest.sh VERSION, with VERSION the candidate's, like 4.0.0-rc.7."
VERSION=${1:-}
case "$VERSION" in
  v*) VERSION=${VERSION#v} ;;
esac
if ! printf '%s' "$VERSION" | /usr/bin/grep -q -E '^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})(-rc\.[1-9][0-9]{0,3})?$'; then
  echo "$USAGE"
  exit 2
fi
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
SETTINGS="${XDG_CONFIG_HOME:-$HOME/.config}/taskbox/selftest"

# Settings: read, else asked for at a terminal and kept; never guessed.
MAC="" IMAGE="" TART=""
[ -f "$SETTINGS" ] && . "$SETTINGS"
# An earlier run kept the address as BOX.
[ -n "$MAC" ] || MAC=${BOX:-}
ask() {
  key=$1 what=$2 check=$3
  eval "val=\${$key}"
  while ! printf '%s' "$val" | /usr/bin/grep -q -E "$check"; do
    if [ ! -t 0 ]; then echo "failed: $key isn't set. Run release/selftest.sh $VERSION once at a terminal to set it, or add $key=... to $SETTINGS: $what"; exit 2; fi
    printf '%s\n%s: ' "$what" "$key"
    read -r val
  done
  eval "$key=\$val"
  /bin/mkdir -p "$(dirname "$SETTINGS")"
  { /usr/bin/grep -v "^$key=" "$SETTINGS" 2>/dev/null; printf "%s='%s'\n" "$key" "$val"; } > "$SETTINGS.new" && /bin/mv "$SETTINGS.new" "$SETTINGS"
}
ask MAC "The ssh address of the Mac account that runs its VMs (it has Tart and the macOS image), as ACCOUNT@HOST." '^[a-z_][a-z0-9_.-]*@[A-Za-z0-9.-]+$'
ask IMAGE "The macOS image the VMs start from, pinned by digest, as NAME@sha256:DIGEST. On the Mac, taskbox settings show names the Mac's own." '^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$'
ask TART "Tart's path on the Mac, as the Mac's account runs it." '^/[A-Za-z0-9._/-]+$'

LOG_DIR="$HOME/Library/Logs/taskbox-selftest"
/bin/mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/v$VERSION-$(/bin/date +%Y%m%d-%H%M%S).log"
WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/taskbox-selftest.XXXXXX")
trap '/bin/rm -rf "$WORK"' EXIT

{
  echo "release self-test of v$VERSION on $MAC, from $IMAGE"
  echo "collecting the pkgs ..."
  if ! (cd "$HERE/.." && bun --no-install "$HERE/selftest-kit.ts" "$VERSION" "$WORK/kit"); then
    echo "selftest v$VERSION: failed: the pkgs couldn't be collected (above)"
    exit 1
  fi
  /bin/cp "$HERE/selftest-mac.sh" "$HERE/selftest-guest.sh" "$HERE/selftest-sip.sh" "$HERE/selftest-keys.swift" "$HERE/selftest-allow.swift" "$WORK/kit/"
  echo "sending the kit to $MAC ..."
  RUN="taskbox-selftest-kit-$(/bin/date +%s)-$$"
  if ! /usr/bin/tar -C "$WORK/kit" -czf - . | /usr/bin/ssh -o BatchMode=yes "$MAC" "/bin/mkdir -m 700 \"\$HOME/$RUN\" && /usr/bin/tar -xzf - -C \"\$HOME/$RUN\""; then
    echo "selftest v$VERSION: failed: the kit couldn't be sent. Check that ssh $MAC works without a password prompt."
    exit 1
  fi
  echo "done: the kit is on the Mac"
  # -tt: a dropped connection hangs up the Mac's side, which then deletes its VM and resumes the Mac.
  /usr/bin/ssh -tt -o BatchMode=yes -o ServerAliveInterval=30 "$MAC" "cd \"\$HOME/$RUN\" && /bin/sh selftest-mac.sh '$IMAGE' '$TART'" < /dev/null
  code=$?
  if [ $code -eq 0 ]; then echo "selftest v$VERSION: passed"; else echo "selftest v$VERSION: failed: the failing step and its log are above"; fi
  exit $code
} 2>&1 | /usr/bin/tee "$LOG"
code=$(/usr/bin/tail -n 1 "$LOG" | /usr/bin/grep -c ': passed$')
echo "The whole log: $LOG"
[ "$code" = 1 ] && exit 0
exit 1
