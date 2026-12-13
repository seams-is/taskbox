#!/bin/bash
# scripts/fetch.sh NAME: the download versions.json pins as NAME (its url and sha256), fetched once, checked by its
# SHA-256, unpacked into the cache and printed: the folder that holds it. Every download the builds, the checks, the
# release tools and CI make goes through here, so a pin is changed in versions.json alone.
#   bun, bunLinux, sparkle, softnet, gitleaks, ...   (any entry of versions.json with url and sha256)
# The cache is ${XDG_CACHE_HOME:-~/Library/Caches}/workshop-build/pins/NAME-SHA256, filled in a temp folder and
# renamed into place, so a ^C or a second build at the same time never leaves half of one. scripts/clean.sh
# removes the entries no pin names any more.
set -euo pipefail
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
. "$(dirname "$0")/lib.sh"

name=${1:-}
[ -n "$name" ] && [ $# -eq 1 ] || { echo "usage: scripts/fetch.sh NAME   (an entry of versions.json, such as bun or sparkle)" >&2; exit 2; }
repo=$(cd "$(dirname "$0")/.." && pwd -P)
curl=${WORKSHOP_FETCH_CURL:-/usr/bin/curl} # tests only: a stand-in that writes a known file

TB_STEP="reading the $name pin in versions.json" # quietly: a cache hit prints only its folder
url=$(jq -er --arg n "$name" '.[$n].url // empty' "$repo/versions.json") || fail "versions.json has no url for $name. Use one of: $(jq -r '[to_entries[] | select(.value.url) | .key] | join(", ")' "$repo/versions.json")."
sha=$(jq -er --arg n "$name" '.[$n].sha256 // empty' "$repo/versions.json") || fail "versions.json has no sha256 for $name: every download is pinned by hash. Add it by PR."
[[ "$sha" =~ ^[0-9a-f]{64}$ ]] || fail "the sha256 for $name in versions.json isn't 64 hex digits. Fix it by PR."

cache="${XDG_CACHE_HOME:-$HOME/Library/Caches}/workshop-build/pins"
dir="$cache/$name-$sha"
if [ -d "$dir" ]; then
  printf '%s\n' "$dir"
  exit 0
fi

mkdir -p "$cache"
work=$(mktemp -d "$dir.part.XXXXXX")
remove_at_exit "$work"
file="$work/download"
step "downloading $name from $url" "Check the network, then run this again."
"$curl" --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 2 -o "$file" "$url"
step "checking $name against its sha256 pin"
got=$(shasum -a 256 "$file" | cut -c1-64)
[ "$got" = "$sha" ] || fail "the download's sha256 is $got, not the $sha versions.json pins, so it wasn't used. Check versions.json is as on main (git pull); if it is, report it: the file at $url changed."
step "unpacking $name"
mkdir "$work/out"
case "$url" in
  *.zip) if [ "$(uname)" = Darwin ]; then ditto -x -k "$file" "$work/out"; else unzip -q "$file" -d "$work/out"; fi ;;
  *.tar.gz | *.tgz | *.tar.xz | *.tar) tar -xf "$file" -C "$work/out" ;;
  *) fail "$url isn't a .zip or a tarball, which is all this unpacks. Pin an archive, or teach scripts/fetch.sh the new kind." ;;
esac
# Into place in one rename. If another build got there first, mv puts this copy inside its folder (under this
# temp folder's unique name), and it is taken out again: the first one wins.
unique=$(basename "$work")
mv "$work/out" "$work/$unique"
[ -d "$dir" ] || mv "$work/$unique" "$dir"
/bin/rm -rf -- "$dir/$unique"
printf '%s\n' "$dir"
