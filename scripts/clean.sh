#!/bin/bash
# scripts/clean.sh [--yes] [--all]: what developing and releasing Workshop leaves on this Mac, listed, and with --yes
# removed. Only what this repo's scripts make; never a VM, image, branch or file of anyone else's.
#   caches      ~/Library/Caches/workshop-build: downloads no pin in versions.json names any more, half-made ones, and
#               the layout before scripts/fetch.sh (--all: every download, fetched again when next needed)
#   builds      app/build.noindex (Workshop Dev's build) and app/build (an older layout); --all: node_modules/.cache's
#               workshop-* (the Swift probes' builds and the check script's timings)
#   temp        $TMPDIR/workshop-* folders the build, publish, rollback and self-test scripts left over a day ago
#   VMs         stopped self-test VMs (workshop-selftest-*, workshop-person-*), with Tart at TART or Workshop's own copy
#   git         worktrees whose folder is gone (git worktree prune), and local branches merged into origin/main
#               (git branch -d, which keeps any branch with work not on main)
# Without --yes it changes nothing.
set -euo pipefail
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
. "$(dirname "$0")/lib.sh"

yes="" all=""
for a in "$@"; do
  case "$a" in
    --yes) yes=1 ;;
    --all) all=1 ;;
    *) echo "usage: scripts/clean.sh [--yes] [--all]   (list what Workshop's scripts left on this Mac; --yes removes it)" >&2; exit 2 ;;
  esac
done
repo=$(cd "$(dirname "$0")/.." && pwd -P)
found=0
# gone WHAT PATH: list it, and remove it with --yes.
gone() {
  found=$((found + 1))
  if [ -n "$yes" ]; then /bin/rm -rf -- "$2" && echo "  removed $1: $2"; else echo "  $1: $2"; fi
}

step "looking at the download cache"
cache="${XDG_CACHE_HOME:-$HOME/Library/Caches}/workshop-build"
if [ -d "$cache" ]; then
  pinned=$(jq -r 'to_entries[] | select(.value.sha256) | "\(.key)-\(.value.sha256)"' "$repo/versions.json")
  for f in "$cache"/*; do
    [ -e "$f" ] || continue
    case "$(basename "$f")" in
      pins) ;;
      app-*) [ -z "$all" ] || gone "a cached app build" "$f" ;; # app/build.sh keeps these a week itself
      *) gone "a download from before scripts/fetch.sh" "$f" ;;
    esac
  done
  for f in "$cache"/pins/*; do
    [ -e "$f" ] || continue
    b=$(basename "$f")
    if [[ "$b" == *.part.* ]]; then gone "a half-made download" "$f"
    elif [ -n "$all" ] || ! grep -qxF "$b" <<< "$pinned"; then gone "a download no pin names" "$f"; fi
  done
fi

step "looking at this clone's builds"
for d in app/build.noindex app/build; do [ ! -e "$repo/$d" ] || gone "a build" "$repo/$d"; done
if [ -n "$all" ]; then
  for d in "$repo"/node_modules/.cache/workshop-*; do [ ! -e "$d" ] || gone "a test cache" "$d"; done
fi

step "looking for temp folders left over a day ago"
tmp=${TMPDIR:-/tmp}
while IFS= read -r d; do gone "a temp folder" "$d"; done < <(find "${tmp%/}" -maxdepth 1 -name 'workshop-*' -mmin +1440 2> /dev/null || true)

step "looking for stopped self-test VMs"
tart=${TART:-}
if [ -z "$tart" ]; then
  v=$(jq -r .tart.version "$repo/versions.json")
  own="$HOME/Library/Application Support/workshop/tools/tart-$v/tart.app/Contents/MacOS/tart"
  [ ! -x "$own" ] || tart=$own
fi
if [ -z "$tart" ]; then
  echo "  (no Tart here: set TART to its path to look for self-test VMs)"
else
  vms=$("$tart" list --format json | jq -r '.[] | select(.State == "stopped") | .Name | select(test("^workshop-(selftest|person)-"))')
  while IFS= read -r vm; do
    [ -n "$vm" ] || continue
    found=$((found + 1))
    if [ -n "$yes" ]; then "$tart" delete "$vm" && echo "  removed a self-test VM: $vm"; else echo "  a self-test VM: $vm"; fi
  done <<< "$vms"
fi

step "looking at git worktrees and merged branches"
if [ -n "$yes" ]; then git -C "$repo" worktree prune --verbose 2>&1 | sed 's/^/  /'; else git -C "$repo" worktree prune --dry-run --verbose 2>&1 | sed 's/^/  /'; fi
if git -C "$repo" rev-parse --verify --quiet origin/main > /dev/null; then
  current=$(git -C "$repo" branch --show-current)
  inuse=$(git -C "$repo" worktree list --porcelain | sed -n 's#^branch refs/heads/##p')
  merged=$(git -C "$repo" branch --format='%(refname:short)' --merged origin/main)
  while IFS= read -r b; do
    [ -n "$b" ] && [ "$b" != main ] && [ "$b" != "$current" ] || continue
    ! grep -qxF "$b" <<< "$inuse" || continue
    found=$((found + 1))
    if [ -n "$yes" ]; then git -C "$repo" branch -d "$b" | sed 's/^/  /'; else echo "  a branch merged into main: $b"; fi
  done <<< "$merged"
fi

if [ "$found" -eq 0 ]; then echo "nothing to clean"
elif [ -z "$yes" ]; then echo "$found to clean: scripts/clean.sh --yes${all:+ --all} removes them"
else echo "cleaned $found"; fi
