#!/bin/bash
# The owner's one-time setup of the release run, in the Terminal app: bash release/setup-github.sh
# bash release/setup-github.sh --check reads every secret's name and date and every setting, changes nothing and
# prints no secret: what is missing or different says so, and the exit status is 1.
# When every release secret is set already it keeps them and sets only the settings; --secrets asks for them again.
# It stores the release's signing secrets in the repo's release environment and sets the repo's release settings.
# Each secret goes from its file (or from a prompt that doesn't echo) straight to gh's stdin: nothing is printed,
# logged or written anywhere else. Run it again any time: it sets the same settings again.
#   DEVELOPER_ID_P12, DEVELOPER_ID_P12_PASSWORD  the Developer ID Application and Installer identities, one .p12
#   NOTARY_KEY, NOTARY_KEY_ID, NOTARY_ISSUER     the App Store Connect API key (.p8) that notarizes
#   DEVELOPER_ID_PROFILE                         the app's Developer ID provisioning profile, with Keychain Sharing:
#                                                in developer.apple.com, Identifiers: is.seams.taskbox with Keychain
#                                                Sharing on; Profiles: Developer ID, for it; download the .provisionprofile
# Sparkle's key is not here: it stays in your login Keychain, and you sign each release with release/publish.ts.
# Settings: the release environment runs only from main (release-on-merge.yml; no approval step: publishing the
# draft is the step);
# main takes changes only by PR, with CI passing, and is never force-pushed or deleted.
# A v* tag, once made, is never moved or deleted but by the repo's admins (the release tags ruleset). Anyone who may
# push may make one: a tag builds nothing, as release.yml runs only from release-on-merge.yml, on main.
set -euo pipefail
# The repo: release/appcast.ts REPO (test/sources.test.ts keeps them the same).
REPO=seams-is/taskbox
# What the release run needs, and the checks main takes changes only with: the one list of each.
SECRETS="DEVELOPER_ID_P12 DEVELOPER_ID_P12_PASSWORD NOTARY_KEY NOTARY_KEY_ID NOTARY_ISSUER DEVELOPER_ID_PROFILE"
REQUIRED_CHECKS="app compiled pr-check test typecheck"
# The tag ruleset: v* tags never moved or deleted but by the repo's admins; making one is not limited.
TAG_RULESET="release tags"
MODE=set
case "${1:-}" in
  "") ;;
  --check) MODE=check ;;
  --secrets) MODE=secrets ;;
  *) echo "usage: bash release/setup-github.sh [--check | --secrets]   (--secrets asks for the release secrets again)" >&2; exit 2 ;;
esac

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
ERRF=$(/usr/bin/mktemp)
OUTF=$(/usr/bin/mktemp)
trap 'on_exit; /bin/rm -f "$ERRF" "$OUTF"' EXIT
# gh_run gh ARGS...: gh as it is, its own error shown live (it never holds a secret) and kept for why_gh. On a failed
# call gh writes only "Validation Failed (HTTP 422)" and the like; GitHub's reason is in the body gh prints on stdout,
# so that is shown too (its message and errors), instead of going to the caller.
gh_run() {
  local c=0 said
  "$@" > "$OUTF" 2> "$ERRF" || c=$?
  if [ "$c" -eq 0 ]; then /bin/cat "$ERRF" >&2; /bin/cat "$OUTF"; return 0; fi
  if [ -s "$OUTF" ]; then
    said=$(jq -r 'if type == "object" then ([.message // empty] + [(.errors // [])[] | if type == "string" then . else (.message // .code // tostring) end] | join("; ")) else tostring end' "$OUTF" 2>&1) || said=$(/bin/cat "$OUTF")
    echo "GitHub said: $said" >> "$ERRF"
  fi
  /bin/cat "$ERRF" >&2
  return "$c"
}
# why_gh: what gh's last error means, so the fix is the right one (a 404 is not a missing permission).
why_gh() {
  case "$(/bin/cat "$ERRF")" in
    *"needs the"*"scope"*) echo "this gh login lacks a scope: run the gh auth refresh command above" ;;
    *"rate limit"*) echo "GitHub is rate-limiting this login: wait a few minutes (gh api rate_limit shows the reset), then run this again" ;;
    *"HTTP 401"*|*"Bad credentials"*) echo "GitHub rejected this gh login: run gh auth login" ;;
    *"HTTP 404"*|*"Not Found"*) echo "not found: that setting doesn't exist or is turned off on $REPO, or this login can't see the repo (gh repo view $REPO)" ;;
    *"HTTP 403"*) echo "this login isn't allowed to do that: it needs admin rights on $REPO (gh auth status)" ;;
    *"HTTP 422"*) echo "GitHub refused what this script sent, for the reason it gives above. Report this: it is a bug in release/setup-github.sh, or GitHub's rules changed" ;;
    *"error connecting"*|*"dial tcp"*|*"no such host"*|*"timeout"*) echo "gh couldn't reach GitHub: check the network" ;;
    *) echo "GitHub gave an answer this script doesn't know (above)" ;;
  esac
}
# try CMD ...: a failure adds why and what to do.
try() { gh_run "$@" || fail "the GitHub call didn't work (its message is above): $(why_gh); then run this again: it sets the same values."; }

# Only from an up-to-date main (release/clone.ts); release/setup.ts checked it already when it runs this.
if [ "${TASKBOX_CLONE_CHECKED:-}" != 1 ]; then
  CURRENT="checking this clone"
  if command -v bun > /dev/null; then
    BUN=bun
  else
    BUN="$("$(dirname "$0")/../scripts/fetch.sh" bun)/bun-darwin-aarch64/bun" || fail "bun, which checks the clone, couldn't be fetched (its message is above). Check the network, then run this again."
  fi
  ARGS=()
  [ "$MODE" = check ] && ARGS=(--check)
  "$BUN" "$(dirname "$0")/clone.ts" ${ARGS[@]+"${ARGS[@]}"} || { REPORTED=1; exit 1; }
fi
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
  printf '%s' "$2" | gh_run gh secret set "$1" --env release --repo "$REPO" > /dev/null ||
    fail "GitHub didn't take the secret $1 (its message is above): $(why_gh); then run this again: it sets the same values."
  echo "set $1"
}

if [ "$MODE" = check ]; then
  PROBLEMS=0
  ok() { echo "  ok       $1"; }
  bad() { PROBLEMS=$((PROBLEMS + 1)); echo "  MISSING  $1"; }
  read_gh() { gh_run gh "$@" || fail "GitHub didn't answer gh $1 $2 (its message is above): $(why_gh); then run this again."; }
  step "reading the release environment's secrets (names and dates only)"
  have=$(read_gh secret list --env release --repo "$REPO" --json name,updatedAt --jq '.[] | "\(.name) \(.updatedAt[0:10])"')
  for s in $SECRETS; do
    if line=$(grep "^$s " <<< "$have"); then ok "$s, set ${line#* }"; else bad "$s in the release environment: bash release/setup-github.sh stores it"; fi
  done
  step "reading the repo's secrets (names only)"
  if grep -qx NAME_SEARCH <<< "$(read_gh secret list --repo "$REPO" --json name --jq '.[].name')"; then ok "NAME_SEARCH (private words the PR check blocks from this public repo)"; else bad "NAME_SEARCH, the private words the PR check blocks from this public repo: gh secret set NAME_SEARCH --repo $REPO < WORDS_FILE (one word a line)"; fi
  step "reading the release environment's rules"
  if [ "$(read_gh api "repos/$REPO/environments/release/deployment-branch-policies" --jq '.branch_policies[] | "\(.type) \(.name)"')" = "branch main" ]; then ok "the release environment takes main only"; else bad "the release environment's main-only rule: bash release/setup-github.sh sets it"; fi
  step "reading the workflows' default token"
  if [ "$(read_gh api "repos/$REPO/actions/permissions/workflow" --jq '"\(.default_workflow_permissions) \(.can_approve_pull_request_reviews)"')" = "read false" ]; then ok "workflow tokens read-only unless a workflow asks for more"; else bad "read-only workflow tokens: bash release/setup-github.sh sets them"; fi
  step "reading main's ruleset"
  id=$(read_gh api "repos/$REPO/rulesets" --jq '[.[] | select(.target == "branch") | .id][0] // empty')
  want="active deletion,non_fast_forward,pull_request,required_status_checks $(tr ' ' ',' <<< "$REQUIRED_CHECKS")"
  got=""
  [ -z "$id" ] || got=$(read_gh api "repos/$REPO/rulesets/$id" --jq '"\(.enforcement) \([.rules[].type] | sort | join(",")) \([.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context] | sort | join(","))"')
  if [ "$got" = "$want" ]; then ok "main: PRs only, $REQUIRED_CHECKS passing, no force-push or deletion"; else bad "main's ruleset (${got:-none}; want $want): bash release/setup-github.sh sets it"; fi
  step "reading the $TAG_RULESET ruleset"
  tid=$(read_gh api "repos/$REPO/rulesets" --jq "[.[] | select(.target == \"tag\" and .name == \"$TAG_RULESET\") | .id][0] // empty")
  got=""
  [ -z "$tid" ] || got=$(read_gh api "repos/$REPO/rulesets/$tid" --jq '"\(.enforcement) \([.rules[].type] | sort | join(","))"')
  rules=",${got#* },"
  if [[ "$got" == active\ * ]] && [[ "$rules" == *,update,* ]] && [[ "$rules" == *,deletion,* ]] && [[ "$rules" == *,non_fast_forward,* ]] && [[ "$rules" != *,creation,* ]]; then ok "v* tags: anyone who may push makes one; only admins move or delete it"; else bad "the $TAG_RULESET ruleset (${got:-none}; want active, update, deletion and non_fast_forward of v* tags limited, creation not): bash release/setup-github.sh sets it"; fi
  if [ "$PROBLEMS" -eq 0 ]; then echo "GitHub: everything the release run needs is there."; exit 0; fi
  REPORTED=1
  echo "GitHub: $PROBLEMS missing or different (above). Nothing was changed." >&2
  exit 1
fi

# Every secret set already: kept, unless --secrets asks for them again (a new .p12 or key).
kept=""
if [ "$MODE" = set ]; then
  step "reading the release environment's secrets (names and dates only)"
  if have=$(gh secret list --env release --repo "$REPO" --json name,updatedAt --jq '.[] | "\(.name) \(.updatedAt[0:10])"'); then
    for s in $SECRETS; do
      line=$(grep "^$s " <<< "$have") || { kept=""; break; }
      [[ "${line#* }" < "$kept" ]] || kept=${line#* }
    done
  else
    echo "the release environment's secrets couldn't be listed (above): asking for them"
  fi
fi
if [ -n "$kept" ]; then
  echo "release secrets: all set on $kept, keeping them (bash release/setup-github.sh --secrets asks for them again)"
else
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
fi

echo "Settings."
# The release environment: only from main, where release-on-merge.yml runs. No approval: the release run only
# leaves a draft, and publishing it needs the Sparkle key on your Mac.
step "setting the release environment: main only, no approval step"
try gh api -X PUT "repos/$REPO/environments/release" --input - > /dev/null <<EOF
{"wait_timer":0,"reviewers":[],"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
main_only() {
  local rules id type name
  step "making the $1 environment take main only"
  rules=$(gh_run gh api "repos/$REPO/environments/$1/deployment-branch-policies" --jq '.branch_policies[] | "\(.id) \(.type) \(.name)"') ||
    fail "GitHub wouldn't list the $1 environment's rules (its message is above): $(why_gh); then run this again."
  if grep -q ' branch main$' <<< "$rules"; then echo "the $1 environment takes main already"; else try gh api -X POST "repos/$REPO/environments/$1/deployment-branch-policies" -f name=main -f type=branch > /dev/null; fi
  # Any other rule (the v* tags the release ran from before) goes.
  while read -r id type name; do
    [ -n "$id" ] && [ "$type $name" != "branch main" ] || continue
    step "removing the $1 environment's $type rule $name"
    try gh api -X DELETE "repos/$REPO/environments/$1/deployment-branch-policies/$id" > /dev/null
  done <<< "$rules"
}
main_only release
echo "set the release environment: main only, no approval step"
# main: PRs only, the CI checks passing, no force-push, no deletion.
step "reading the repo's branch ruleset"
id=$(gh_run gh api "repos/$REPO/rulesets" --jq '[.[] | select(.target == "branch") | .id][0] // empty') ||
  fail "GitHub wouldn't list the repo's rulesets (its message is above): $(why_gh); then run this again."
checks=$(jq -n --arg c "$REQUIRED_CHECKS" '[$c | split(" ")[] | {context: .}]')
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
echo "set main: PRs only, $REQUIRED_CHECKS passing, no force-push or deletion"
step "reading the $TAG_RULESET ruleset"
tid=$(gh_run gh api "repos/$REPO/rulesets" --jq "[.[] | select(.target == \"tag\" and .name == \"$TAG_RULESET\") | .id][0] // empty") ||
  fail "GitHub wouldn't list the repo's rulesets (its message is above): $(why_gh); then run this again."
# A new one: the repo admin role (5) may bypass it, as GitHub's own form makes it. One there keeps its tags, bypass list
# and other rules, gains what is missing, and loses a creation rule: release-on-merge.yml makes the tag with the
# workflow token. (update takes no parameters here: they are optional, and only for branches.)
current='{"rules":[],"bypass_actors":[{"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"always"}]}'
if [ -n "$tid" ]; then current=$(gh_run gh api "repos/$REPO/rulesets/$tid") || fail "GitHub wouldn't show ruleset $tid (its message is above): $(why_gh); then run this again."; fi
body=$(jq --arg name "$TAG_RULESET" '
  [{type:"update"},{type:"deletion"},{type:"non_fast_forward"}] as $want
  | [(.rules // [])[] | select(.type != "creation")] as $have
  | {name:$name, target:"tag", enforcement:"active",
     conditions:{ref_name:{include:(((.conditions.ref_name.include // []) + ["refs/tags/v*"]) | unique), exclude:(.conditions.ref_name.exclude // [])}},
     rules:($have + [$want[] | select(.type as $t | ($have | map(.type) | index($t)) == null)]),
     bypass_actors:[(.bypass_actors // [])[] | {actor_id, actor_type, bypass_mode}]}' <<< "$current") ||
  fail "the tag ruleset's JSON couldn't be built from what GitHub returned. Report this: it is a bug in release/setup-github.sh, or GitHub's answer changed."
if [ -z "$tid" ]; then
  step "creating the $TAG_RULESET ruleset"
  try gh api -X POST "repos/$REPO/rulesets" --input - <<< "$body" > /dev/null
elif jq -e --argjson b "$body" '{enforcement, conditions, rules, bypass_actors: [.bypass_actors[] | {actor_id, actor_type, bypass_mode}]} == ($b | {enforcement, conditions, rules, bypass_actors})' <<< "$current" > /dev/null; then
  echo "the $TAG_RULESET ruleset is set already"
else
  if jq -e 'any(.rules[]?; .type == "creation")' <<< "$current" > /dev/null; then
    step "updating the $TAG_RULESET ruleset $tid: removing its creation rule, so release-on-merge.yml can make v* tags"
  else
    step "updating the $TAG_RULESET ruleset $tid: v* tags never moved or deleted but by admins"
  fi
  try gh api -X PUT "repos/$REPO/rulesets/$tid" --input - <<< "$body" > /dev/null
fi
echo "set v* tags: anyone who may push makes one; only admins move or delete it"
step "making the workflows' default token read-only"
try gh api -X PUT "repos/$REPO/actions/permissions/workflow" -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false > /dev/null
echo "set workflow tokens: read-only unless a workflow asks for more"
[ -n "$kept" ] && echo "Done." || echo "Done. Delete the .p12 and the .p8, or keep them offline: GitHub holds what the release run needs."
