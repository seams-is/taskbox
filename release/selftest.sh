#!/bin/sh
# The VM self-test of a release candidate: release/selftest.sh VERSION, from an up-to-date clone, once the release run
# has left the draft of vVERSION and before bun release/publish.ts VERSION. Exit 0 means the candidate passed.
# Here it collects the draft's pkg and the last published release's (selftest-kit.ts, with gh as publish.ts uses it:
# the pkgs the release run signed and notarized, nothing built or signed here), builds the approval probe from
# app/Sources and writes the proof text it signs. Then taskbox runs selftest-mac.sh as a host job on MAC, a paired
# Mac that offers host jobs and VM work: every scenario in fresh macOS VMs from the image macOS jobs use
# (versions.json), each VM deleted once its logs are copied out (selftest-guest.sh, selftest-sip.sh,
# selftest-person.sh). Back here, a real agent checks the approval (selftest-person.ts), and the logs are kept.
# Nothing is installed on MAC but the image's SIP-on copy, which it keeps as a local VM.
# MAC, the Mac's name as taskbox status shows it, is asked for once and kept in ~/.config/taskbox/selftest.
# CANDIDATE_PKG=FILE tries a local build's pkg (app/build.sh, release/pkg.sh) in the draft's place; unsigned, the
# Developer ID checks are left to a candidate's run. MODES picks some of fresh, upgrade, helper and person.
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
REPO=$(dirname "$HERE")
SETTINGS="${XDG_CONFIG_HOME:-$HOME/.config}/taskbox/selftest"
TASKBOX=$(command -v taskbox) || { echo "failed: taskbox isn't on this Mac's PATH. The self-test runs on another Mac through taskbox: install it here first."; exit 1; }

# MAC: read, else asked for at a terminal and kept; never guessed. Before, it was an ssh address (ACCOUNT@HOST).
MAC=""
[ -f "$SETTINGS" ] && MAC=$(/usr/bin/sed -n "s/^MAC='\(.*\)'\$/\1/p" "$SETTINGS" | /usr/bin/tail -n 1)
while ! printf '%s' "$MAC" | /usr/bin/grep -q -E '^[A-Za-z0-9][A-Za-z0-9._-]*$'; do
  if [ ! -t 0 ]; then echo "failed: MAC isn't set. Run release/selftest.sh $VERSION once at a terminal to set it, or put MAC='NAME' in $SETTINGS, with NAME the Mac's name in taskbox status."; exit 2; fi
  printf '%s\n%s: ' "The Mac that runs the self-test's VMs, by its name in taskbox status (paired, offering host jobs and VM work)." MAC
  read -r MAC
done
/bin/mkdir -p "$(dirname "$SETTINGS")"
printf "MAC='%s'\n" "$MAC" > "$SETTINGS"
IMAGE=$(/usr/bin/plutil -extract selftestImage.image raw -o - "$REPO/versions.json")

LOG_DIR="$HOME/Library/Logs/taskbox-selftest/v$VERSION-$(/bin/date +%Y%m%d-%H%M%S)"
/bin/mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/selftest.log"
WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/taskbox-selftest.XXXXXX")
trap '/bin/rm -rf "$WORK"' EXIT

{
  echo "release self-test of v$VERSION on $MAC, from $IMAGE"
  echo "collecting the pkgs ..."
  if ! (cd "$REPO" && bun --no-install "$HERE/selftest-kit.ts" "$VERSION" "$WORK/kit"); then
    echo "selftest v$VERSION: failed: the pkgs couldn't be collected (above)"
    exit 1
  fi
  if [ -n "${CANDIDATE_PKG:-}" ]; then
    case "$CANDIDATE_PKG" in */Taskbox-v"$VERSION".pkg) ;; *) echo "selftest v$VERSION: failed: CANDIDATE_PKG must be a Taskbox-v$VERSION.pkg"; exit 1 ;; esac
    /bin/rm -f "$WORK/kit/app/candidate/"*.pkg && /bin/cp "$CANDIDATE_PKG" "$WORK/kit/app/candidate/" || exit 1
    /usr/sbin/pkgutil --check-signature "$CANDIDATE_PKG" > /dev/null 2>&1 || : > "$WORK/kit/app/unsigned"
    echo "done: the candidate is the local build $CANDIDATE_PKG"
  fi
  # The approval probe: the app's own PersonKey.swift and what it uses, with the copy table's words (Copy.swift,
  # made as app/build.sh makes it), and the proof text it signs, for a fixed time the check later uses.
  echo "building the approval probe ..."
  /bin/mkdir -p "$WORK/kit/person" "$WORK/probe"
  /bin/cp "$HERE/person-probe.swift" "$WORK/probe/main.swift" # top-level code lives in main.swift
  S="$REPO/app/Sources"
  if ! { (cd "$REPO" && bun scripts/copy.ts --swift > /dev/null) &&
    /usr/bin/xcrun swiftc -O -swift-version 6 -target arm64-apple-macos26.0 -o "$WORK/kit/person/probe" "$WORK/probe/main.swift" \
      "$S/PersonKey.swift" "$S/SSHSig.swift" "$S/Agent.swift" "$S/Models.swift" "$S/Placement.swift" "$S/Plain.swift" "$S/Copy.swift" > "$WORK/probe/build.log" 2>&1 &&
    /usr/bin/codesign -s - -f "$WORK/kit/person/probe" > /dev/null 2>&1; }; then
    /bin/cat "$WORK/probe/build.log"
    echo "selftest v$VERSION: failed: the approval probe didn't build (above)"
    exit 1
  fi
  AT=$(($(/bin/date +%s) * 1000))
  (cd "$REPO" && bun --no-install "$HERE/selftest-person.ts" text "$AT") > "$WORK/kit/person/text" || { echo "selftest v$VERSION: failed: the proof text wasn't made"; exit 1; }
  /bin/cp "$HERE/selftest-mac.sh" "$HERE/selftest-guest.sh" "$HERE/selftest-sip.sh" "$HERE/selftest-person.sh" "$HERE/selftest-keys.swift" "$HERE/selftest-allow.swift" "$WORK/kit/"
  echo "done: the kit is ready; taskbox sends it to $MAC as a host job"
  "$TASKBOX" run --kind host --on "$MAC" --source "$WORK/kit" --out "$WORK/out" -- /bin/sh -c 'MODES=$1 exec /bin/sh selftest-mac.sh "$2"' sh "${MODES:-}" "$IMAGE"
  code=$?
  [ -d "$WORK/out" ] && /bin/cp -R "$WORK/out/." "$LOG_DIR/" && echo "the scenarios' logs, and what each VM knew about taskbox: $LOG_DIR"
  if [ -s "$WORK/out/person/sig" ]; then
    echo "checking the approval with a real agent ..."
    (cd "$REPO" && bun --no-install "$HERE/selftest-person.ts" check "$AT" "$(/bin/cat "$WORK/out/person/pub")" "$WORK/out/person/sig") || code=1
  elif [ $code -eq 0 ] && case " ${MODES:-person} " in *" person "*) true ;; *) false ;; esac; then
    echo "failed: no approval came back from $MAC"
    code=1
  fi
  if [ $code -eq 0 ]; then echo "selftest v$VERSION: passed"; else echo "selftest v$VERSION: failed: the failing step and its log are above"; fi
  exit $code
} 2>&1 | /usr/bin/tee "$LOG"
code=$(/usr/bin/tail -n 1 "$LOG" | /usr/bin/grep -c ': passed$')
echo "The whole log: $LOG"
[ "$code" = 1 ] && exit 0
exit 1
