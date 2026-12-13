#!/bin/sh
# The network self-test of a Mac's VM work: release/selftest-net.sh MAC [--kind linux|macos]. It runs
# selftest-net-guest.sh as an ordinary job on MAC, through workshop run, in a Linux VM and then a macOS VM (or
# the one kind named), so it checks the rules MAC's own Workshop gives its VMs: the internet over IPv4 and
# nothing else, and DNS from a public resolver. MAC must be paired with this Mac and offer VM work. The job's
# VMs are deleted as every job's are; nothing else changes on MAC. Exit 0 means every check passed.
set -u
USAGE="Type release/selftest-net.sh MAC [--kind linux|macos], with MAC a paired Mac that offers VM work."
MAC=${1:-}
case "$MAC" in "" | -*) echo "$USAGE"; exit 2 ;; esac
KINDS="linux macos"
if [ $# -ge 3 ] && [ "$2" = --kind ]; then
  case "$3" in linux | macos) KINDS=$3 ;; *) echo "$USAGE"; exit 2 ;; esac
elif [ $# -ne 1 ]; then
  echo "$USAGE"
  exit 2
fi
WORKSHOP=$(command -v workshop) || { echo "failed: Workshop isn't on this Mac's PATH. Install Workshop here first."; exit 1; }
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)

# The Mac's tailnet address, which only its own Workshop knows; the guest finds the Mac's VM-side address itself.
ADDR=$("$WORKSHOP" about "$MAC" --json 2> /dev/null | /usr/bin/plutil -extract tailscale.address raw -o - - 2> /dev/null)
[ -n "$ADDR" ] || echo "note: $MAC didn't say its tailnet address (workshop about $MAC); the test goes on without it"

SRC=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/workshop-selftest-net.XXXXXX")
trap '/bin/rm -rf "$SRC"' EXIT
/bin/cp "$HERE/selftest-net-guest.sh" "$SRC/"
result=0
for kind in $KINDS; do
  echo "== a $kind job's VM on $MAC =="
  # shellcheck disable=SC2086
  "$WORKSHOP" run --kind "$kind" --on "$MAC" --source "$SRC" -- sh selftest-net-guest.sh $ADDR || result=1
done
if [ $result -eq 0 ]; then echo "network self-test on $MAC: passed"; else echo "network self-test on $MAC: failed: the failing checks are above"; fi
exit $result
