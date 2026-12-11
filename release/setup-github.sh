#!/bin/bash
# The owner's one-time setup of the release run, in the Terminal app: bash release/setup-github.sh
# It stores the release's signing secrets in the repo's release environment and sets the repo's release settings.
# Each secret goes from its file (or from a prompt that doesn't echo) straight to gh's stdin: nothing is printed,
# logged or written anywhere else. Run it again any time: it sets the same values again.
#   DEVELOPER_ID_P12, DEVELOPER_ID_P12_PASSWORD  the Developer ID Application and Installer identities, one .p12
#   NOTARY_KEY, NOTARY_KEY_ID, NOTARY_ISSUER     the App Store Connect API key (.p8) that notarizes
#   DEVELOPER_ID_PROFILE                         the app's Developer ID provisioning profile, with Keychain Sharing:
#                                                in developer.apple.com, Identifiers: is.seams.taskbox with Keychain
#                                                Sharing on; Profiles: Developer ID, for it; download the .provisionprofile
# Sparkle's key is not here: it stays in your login Keychain, and you sign each release with release/publish.ts.
# Settings: the release environment runs only from v* tags (no approval step: publishing the draft is the step);
# GitHub Pages is published by pages.yml (the appcast), from v* tags; main takes changes only by PR, with CI
# passing, and is never force-pushed or deleted.
set -euo pipefail
# The repo, from the feed every Mac reads (app/Info.plist SUFeedURL: https://OWNER.github.io/REPO/appcast.xml).
FEED=$(/usr/bin/plutil -extract SUFeedURL raw -o - "$(dirname "$0")/../app/Info.plist")
REPO=$(printf '%s' "$FEED" | /usr/bin/sed -n -E 's#^https://([A-Za-z0-9-]+)\.github\.io/([A-Za-z0-9._-]+)/appcast\.xml$#\1/\2#p')
[ -n "$REPO" ] || { echo "app/Info.plist's SUFeedURL ($FEED) isn't https://OWNER.github.io/REPO/appcast.xml, which this reads the repo from." >&2; exit 1; }

# Every step says what it is doing before it does it. A failure says what happened and what to do; a stop the script
# didn't expect is a bug in it, and says so. Secret values are never printed and never put in a command's arguments.
CURRENT="starting"
REPORTED=0
step() { CURRENT=$1; echo "$1 ..."; }
fail() { REPORTED=1; printf 'FAILED while %s: %s\n' "$CURRENT" "$1" >&2; exit 1; }
on_exit() {
  local code=$?
  if [ "$code" -ne 0 ] && [ "$REPORTED" -eq 0 ]; then
    printf 'STOPPED while %s (exit %s). This is a bug in release/setup-github.sh: report it with the lines above.\n' "$CURRENT" "$code" >&2
  fi
}
trap on_exit EXIT
# try CMD ...: the command's own error shows live (it never holds a secret); a failure adds what to do.
try() { "$@" || fail "the GitHub call didn't work (its message is above). Check you can administer $REPO (gh auth status, then gh repo view $REPO), then run this again: it sets the same values."; }

command -v jq > /dev/null || { CURRENT="looking for jq"; fail "jq isn't on this Mac's PATH (macOS has it at /usr/bin/jq from macOS 15). Update macOS, then run this again."; }
step "checking gh is logged in"
gh auth status > /dev/null || fail "gh isn't logged in, or its login has expired (its message is above). Run gh auth login, then this again."

# ask_file VAR PROMPT: the path of a file that exists and isn't empty.
ask_file() {
  local f
  CURRENT="asking: $2"
  read -r -p "$2: " f || fail "no answer was typed. Run this in a Terminal window and answer each question."
  f=${f/#\~/$HOME}
  [ -n "$f" ] || fail "no path was typed. Run this again and type the path of the file."
  [ -f "$f" ] || fail "there is no file at $f. Check the path (drag the file into the Terminal window to type it), then run this again."
  [ -s "$f" ] || fail "the file at $f is empty. Download it again, then run this again."
  printf -v "$1" '%s' "$f"
}
# ask_text VAR PROMPT: a line that isn't empty, shown as it's typed.
ask_text() {
  local v
  CURRENT="asking: $2"
  read -r -p "$2: " v || fail "no answer was typed. Run this in a Terminal window and answer each question."
  [ -n "$v" ] || fail "nothing was typed for \"$2\". Run this again and type it (App Store Connect shows it on the key's page)."
  printf -v "$1" '%s' "$v"
}
# ask_secret VAR PROMPT: a line that isn't empty, not shown as it's typed.
ask_secret() {
  local v
  CURRENT="asking: $2"
  read -r -s -p "$2 (not shown): " v || fail "no answer was typed. Run this in a Terminal window and answer each question."
  echo >&2
  [ -n "$v" ] || fail "nothing was typed for \"$2\". Run this again and type it."
  printf -v "$1" '%s' "$v"
}
# b64 VAR FILE: the file's contents in base64, in a variable.
b64() {
  local out
  CURRENT="reading $2"
  out=$(/usr/bin/base64 -i "$2") || fail "base64 couldn't read $2. Check you can read the file, then run this again."
  [ -n "$out" ] || fail "$2 gave nothing to store. Download it again, then run this again."
  printf -v "$1" '%s' "$out"
}
# put NAME VALUE: the value goes to gh on its standard input (printf is part of the shell: no process shows it).
put() {
  step "storing the release secret $1"
  printf '%s' "$2" | gh secret set "$1" --env release --repo "$REPO" > /dev/null ||
    fail "GitHub didn't take the secret $1 (its message is above). Check you can administer $REPO (gh auth status, then gh repo view $REPO), then run this again: it sets the same values."
  echo "set $1"
}

echo "The release environment's secrets for $REPO."
ask_file p12 "Path to the .p12 holding both Developer ID identities (Application and Installer)"
ask_secret p12pass "The .p12's password"
ask_file p8 "Path to the App Store Connect API key (AuthKey_XXXX.p8)"
ask_text kid "Its Key ID"
ask_text iss "Its Issuer ID"
ask_file prof "Path to the app's Developer ID provisioning profile (is.seams.taskbox, Keychain Sharing; a .provisionprofile)"

# Everything is read and checked before anything is stored: a mistake costs nothing.
b64 p12b64 "$p12"
b64 profb64 "$prof"
p8text=$(/bin/cat "$p8"; printf x) || fail "$p8 couldn't be read. Check you can read the file, then run this again."
p8text=${p8text%x} # the file as it is, trailing newline and all
put DEVELOPER_ID_P12 "$p12b64"
put DEVELOPER_ID_P12_PASSWORD "$p12pass"
put NOTARY_KEY "$p8text"
put NOTARY_KEY_ID "$kid"
put NOTARY_ISSUER "$iss"
put DEVELOPER_ID_PROFILE "$profb64"
unset p12b64 p12pass p8text profb64

echo "Settings."
# The release environment: only from v* tags. No approval: the release run only leaves a draft, and publishing it
# needs the Sparkle key on your Mac.
step "setting the release environment: v* tags only, no approval step"
try gh api -X PUT "repos/$REPO/environments/release" --input - > /dev/null <<EOF
{"wait_timer":0,"reviewers":[],"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
tag_only() {
  local ids
  step "making the $1 environment take v* tags only"
  ids=$(gh api "repos/$REPO/environments/$1/deployment-branch-policies" --jq '.branch_policies[] | select(.type == "tag" and .name == "v*") | .id') ||
    fail "GitHub wouldn't list the $1 environment's tag rules (its message is above). Check you can administer $REPO, then run this again."
  if [ -n "$ids" ]; then echo "the $1 environment takes v* tags already"; else try gh api -X POST "repos/$REPO/environments/$1/deployment-branch-policies" -f name='v*' -f type=tag > /dev/null; fi
}
tag_only release
echo "set the release environment: v* tags only, no approval step"
# GitHub Pages, published by pages.yml when a release is published: the appcast at $FEED.
step "setting GitHub Pages: published by a workflow"
if err=$(gh api "repos/$REPO/pages" 2>&1 > /dev/null); then
  echo "GitHub Pages is on already"
elif printf '%s' "$err" | grep -q -E 'Not Found|404'; then
  echo "GitHub Pages is off: turning it on"
  try gh api -X POST "repos/$REPO/pages" -f build_type=workflow > /dev/null
else
  fail "GitHub wouldn't say whether Pages is on: $err. Check you can administer $REPO, then run this again."
fi
try gh api -X PUT "repos/$REPO/pages" -f build_type=workflow > /dev/null
try gh api -X PUT "repos/$REPO/environments/github-pages" --input - > /dev/null <<EOF
{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
tag_only github-pages
echo "set GitHub Pages: published when a release is published, from v* tags"
# main: PRs only, the CI checks passing, no force-push, no deletion.
step "reading the repo's branch ruleset"
id=$(gh api "repos/$REPO/rulesets" --jq '[.[] | select(.target == "branch") | .id][0] // empty') ||
  fail "GitHub wouldn't list the repo's rulesets (its message is above). Check you can administer $REPO, then run this again."
checks='[{"context":"test"},{"context":"typecheck"},{"context":"compiled"},{"context":"app"}]'
rules=$(jq -n --argjson checks "$checks" '[{type:"deletion"},{type:"non_fast_forward"},{type:"pull_request",parameters:{allowed_merge_methods:["merge","squash","rebase"],dismiss_stale_reviews_on_push:false,require_code_owner_review:false,require_last_push_approval:false,required_approving_review_count:0,required_review_thread_resolution:false}},{type:"required_status_checks",parameters:{strict_required_status_checks_policy:false,required_status_checks:$checks}}]')
# The branch ruleset there is keeps its name and branches; with none, a new one covers main.
conds='{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}}' name=main
if [ -n "$id" ]; then
  conds=$(gh api "repos/$REPO/rulesets/$id" --jq .conditions) || fail "GitHub wouldn't show ruleset $id (its message is above). Run this again."
  name=$(gh api "repos/$REPO/rulesets/$id" --jq .name) || fail "GitHub wouldn't show ruleset $id (its message is above). Run this again."
fi
body=$(jq -n --arg name "$name" --argjson conds "$conds" --argjson rules "$rules" '{name:$name,target:"branch",enforcement:"active",bypass_actors:[],conditions:$conds,rules:$rules}') ||
  fail "the ruleset's JSON couldn't be built from what GitHub returned. Report this: it is a bug in release/setup-github.sh, or GitHub's answer changed."
if [ -n "$id" ]; then
  step "updating the branch ruleset $id ($name)"
  try gh api -X PUT "repos/$REPO/rulesets/$id" --input - <<< "$body" > /dev/null
else
  step "creating a branch ruleset for main"
  try gh api -X POST "repos/$REPO/rulesets" --input - <<< "$body" > /dev/null
fi
echo "set main: PRs only, test, typecheck, compiled and app passing, no force-push or deletion"
echo "Done. Delete the .p12 and the .p8, or keep them offline: GitHub holds what the release run needs."
